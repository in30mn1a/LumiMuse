const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const Database = require('better-sqlite3');
const { NextRequest } = require('next/server');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');
const { removeTempDir } = require('./helpers/temp-dir-cleanup.cjs');

registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

const dbModule = require('../src/lib/db.ts');
const routeAuth = require('../src/lib/route-auth.ts');
const {
  MAX_CARD_TEXT_CHUNKS,
  MAX_TEXT_CHUNK_DECOMPRESSED_BYTES,
  MAX_TOTAL_TEXT_DECOMPRESSED_BYTES,
  PNG_SIGNATURE,
  PngCardError,
  createFallbackCardPng,
  embedPngCharacterCard,
  encodePngChunk,
  extractPngCharacterCard,
  parsePngChunks,
} = require('../src/lib/character-portability/png-card.ts');
const {
  buildSillyTavernCard,
  exportSillyTavernCardPng,
} = require('../src/lib/character-portability/export.ts');
const { normalizeCharacterCard } = require('../src/lib/character-portability/format.ts');
const { POST: importPost } = require('../src/app/api/import/route.ts');
const { GET: exportGet, POST: exportPost } = require('../src/app/api/export/route.ts');

function createDb(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.pragma('foreign_keys = ON');
  dbModule.__migrateForTests(db);
  return db;
}

function makeItxtChunk(keyword, text, compressed = false) {
  const payload = compressed ? zlib.deflateSync(Buffer.from(text, 'utf8')) : Buffer.from(text, 'utf8');
  const data = Buffer.concat([
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0x00, compressed ? 1 : 0, 0x00, 0x00, 0x00]),
    payload,
  ]);
  return encodePngChunk('iTXt', data);
}

function makeZtxtChunk(keyword, text) {
  const data = Buffer.concat([
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0x00, 0x00]),
    zlib.deflateSync(Buffer.from(text, 'utf8')),
  ]);
  return encodePngChunk('zTXt', data);
}

function makeTtextChunk(keyword, text) {
  return encodePngChunk('tEXt', Buffer.concat([
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0x00]),
    Buffer.from(text, 'latin1'),
  ]));
}

function insertRawBeforeIend(pngBuffer, rawChunks) {
  // parsePngChunks 会逐个校验 CRC，这里直接定位 IEND 偏移以便注入坏 CRC 的块
  let offset = PNG_SIGNATURE.length;
  let iendOffset = -1;
  while (offset + 12 <= pngBuffer.length) {
    const len = pngBuffer.readUInt32BE(offset);
    if (pngBuffer.subarray(offset + 4, offset + 8).toString('ascii') === 'IEND') {
      iendOffset = offset;
      break;
    }
    offset += 12 + len;
  }
  assert.ok(iendOffset > 0);
  return Buffer.concat([pngBuffer.subarray(0, iendOffset), ...rawChunks, pngBuffer.subarray(iendOffset)]);
}

// ── 1. 隐私：导出不带 user_image_tags；原 PNG 其他文本块不带出 ─────────────────

test('exported ST card never leaks user_image_tags and embedded PNG drops all pre-existing text chunks', () => {
  const row = {
    name: 'Aria',
    basic_info: '角色设定',
    personality: '温柔',
    scenario: '海边',
    greeting: '你好',
    example_dialogue: '示例',
    system_prompt: '系统提示',
    other_info: '其他备注',
    image_tags: '1girl, silver hair',
    user_image_tags: 'SECRET_USER_BODY_TAGS_1boy_owner',
    memory_chat_injection_mode: 'full',
    reply_suggestions_enabled: 0,
  };
  const card = buildSillyTavernCard(row, 'v3');
  assert.ok(!JSON.stringify(card).includes('SECRET_USER_BODY_TAGS_1boy_owner'), 'user_image_tags must never appear in exported card JSON');
  assert.equal(card.data.tags.join(', '), '1girl, silver hair');

  // 原 PNG 含第三方生图参数文本块（tEXt parameters、iTXt workflow）以及旧 chara
  const basePng = insertRawBeforeIend(createFallbackCardPng(), [
    makeTtextChunk('parameters', 'SECRET_COMFYUI_PROMPT workflow private info'),
    makeItxtChunk('workflow', 'SECRET_COMFYUI_JSON_GRAPH', true),
    makeTtextChunk('chara', Buffer.from('{"name":"OldLeakedName"}').toString('base64')),
  ]);
  const embedded = embedPngCharacterCard(basePng, { chara: card, ccv3: card });
  const textChunks = parsePngChunks(embedded).filter(c => c.type === 'tEXt' || c.type === 'iTXt' || c.type === 'zTXt');
  const keywords = textChunks.map(c => c.data.subarray(0, c.data.indexOf(0)).toString('latin1')).sort();
  assert.deepEqual(keywords, ['ccv3', 'chara'], 'only chara and ccv3 text chunks may exist in the exported PNG');
  assert.ok(!embedded.toString('latin1').includes('SECRET_COMFYUI'), 'raw bytes must not contain old text chunks');
  // 非文本块（图像数据）必须保留
  assert.ok(parsePngChunks(embedded).some(c => c.type === 'IDAT'));
});

// ── 2. 解压上限：iTXt 与 zTXt 压缩炸弹必须报错且不分配巨量内存 ──────────────────

test('compressed iTXt and zTXt bombs abort at the output limit with tiny test memory footprint', () => {
  // 80MB 全零数据压缩后只有约 80KB，测试本身只占 1MB 临时块，绝不先构造 80MB 字符串
  const zeros1m = Buffer.alloc(1024 * 1024, 0);
  const parts = [];
  for (let i = 0; i < 80; i++) parts.push(zeros1m);
  const bombPayload = zlib.deflateSync(Buffer.concat(parts));
  assert.ok(bombPayload.length < 200 * 1024, `bomb compressed payload should stay tiny, got ${bombPayload.length}`);

  const makeBombPng = chunk => insertRawBeforeIend(createFallbackCardPng(), [chunk]);

  // 1) 单独一个炸弹块：必须抛 PngCardError，错误信息明确指出超过上限
  const itxtPng = makeBombPng(encodePngChunk('iTXt', Buffer.concat([
    Buffer.from('chara\0', 'latin1'),
    Buffer.from([1, 0, 0, 0]),
    bombPayload,
  ])));
  assert.throws(() => extractPngCharacterCard(itxtPng), (err) => {
    assert.ok(err instanceof PngCardError);
    assert.match(err.message, /上限|大小|limit/i);
    return true;
  });

  // 2) 压缩的 zTXt 炸弹同样受限
  const ztxtPng = makeBombPng(encodePngChunk('zTXt', Buffer.concat([
    Buffer.from('chara\0\0', 'latin1'),
    bombPayload,
  ])));
  assert.throws(() => extractPngCharacterCard(ztxtPng), (err) => {
    assert.ok(err instanceof PngCardError);
    assert.match(err.message, /上限|大小|limit/i);
    return true;
  });

  // 3) 非角色卡关键字的文本块即使有炸弹也不解压、不影响正常角色卡导入
  const cardText = Buffer.from(JSON.stringify({ name: 'Safe', first_mes: 'hi' })).toString('base64');
  const safeWithBombBeside = insertRawBeforeIend(
    embedPngCharacterCard(createFallbackCardPng(), {
      chara: { name: 'Safe', first_mes: 'hi' },
      ccv3: { name: 'Safe', first_mes: 'hi' },
    }),
    [
      encodePngChunk('iTXt', Buffer.concat([
        Buffer.from('parameters\0', 'latin1'),
        Buffer.from([1, 0, 0, 0]),
        bombPayload,
      ])),
      makeItxtChunk('chara', cardText, true),
    ],
  );
  assert.equal(extractPngCharacterCard(safeWithBombBeside).name, 'Safe');
});

test('zTXt character card chunks are supported', () => {
  const v2 = { spec: 'chara_card_v2', data: { name: 'ZtxtName', first_mes: '来自 zTXt' } };
  const png = insertRawBeforeIend(createFallbackCardPng(), [
    makeZtxtChunk('chara', Buffer.from(JSON.stringify(v2), 'utf8').toString('base64')),
  ]);
  assert.equal(extractPngCharacterCard(png).data.name, 'ZtxtName');
});

// ── 3. 带 BOM 的 JSON 备份与角色卡导入（含跨 chunk、流读取与 arrayBuffer 兜底） ──

function streamRequest(url, byteChunks, headers = {}) {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of byteChunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new NextRequest(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
    duplex: 'half',
  });
}

test('import route accepts UTF-8 BOM JSON via shared readTextWithLimit and rejects truncated bodies', async t => {
  delete process.env.ACCESS_PASSWORD;
  const db = createDb(t);
  t.mock.method(dbModule, 'getDb', () => db);
  t.mock.method(routeAuth, 'requireAuth', async () => null);

  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const card = { spec: 'chara_card_v2', data: { name: 'BOM角色🌙', description: '月光描述', first_mes: '你好呀' } };
  const bytes = Buffer.concat([bom, Buffer.from(JSON.stringify(card), 'utf8')]);
  const byteChunks = Array.from(bytes, b => Uint8Array.of(b));

  const res = await importPost(streamRequest('http://localhost/api/import', byteChunks));
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
  const body = await res.json();
  assert.equal(body.imported, 1);

  // 非流式 arrayBuffer 请求带 BOM 也能导入
  const card2 = Buffer.concat([bom, Buffer.from(JSON.stringify({ name: 'BOM备份', basic_info: '简介' }), 'utf8')]);
  const res2 = await importPost(new NextRequest('http://localhost/api/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: card2,
    duplex: 'half',
  }));
  assert.equal(res2.status, 200);

  // 带 BOM 的 PNG 内嵌 JSON 同样可解析（decodeBase64CardJson 去 BOM）
  const bomCardB64 = Buffer.from('﻿' + JSON.stringify({ name: 'PngBom', first_mes: 'hi' }), 'utf8').toString('base64');
  const pngWithBom = insertRawBeforeIend(createFallbackCardPng(), [
    encodePngChunk('tEXt', Buffer.concat([Buffer.from('chara\0', 'latin1'), Buffer.from(bomCardB64, 'latin1')])),
  ]);
  assert.equal(extractPngCharacterCard(pngWithBom).name, 'PngBom');
});

// ── 4. 丢弃的世界书、昵称、群开场白等在导入结果与前端提示中明确告知（中英文） ──

test('ST card fields that are dropped are reported explicitly in import result and localized for UI', async t => {
  delete process.env.ACCESS_PASSWORD;
  const db = createDb(t);
  t.mock.method(dbModule, 'getDb', () => db);
  t.mock.method(routeAuth, 'requireAuth', async () => null);

  const card = {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: 'Crowley',
      description: '灵能学者',
      first_mes: '欢迎。',
      character_book: { name: '神秘学世界书', entries: [{ keys: ['灵能'], content: '灵能设定' }] },
      nickname: '老克',
      group_only_greetings: ['群聊里大家围坐一圈……'],
      creator_notes_multilingual: { zh: '多语作者注' },
    },
  };

  const res = await importPost(streamRequest('http://localhost/api/import', [
    new TextEncoder().encode(JSON.stringify(card)),
  ]));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.ok(Array.isArray(body.droppedCardFields), `expected droppedCardFields in response, got ${JSON.stringify(body)}`);
  for (const expected of ['character_book', 'nickname', 'group_only_greetings', 'creator_notes_multilingual']) {
    assert.ok(body.droppedCardFields.includes(expected), `expected ${expected} in droppedCardFields: ${JSON.stringify(body.droppedCardFields)}`);
  }

  // 前端 i18n 必须提供中英文案来展示被丢弃字段
  const zh = require('../src/lib/i18n.ts').default.zh;
  const en = require('../src/lib/i18n.ts').default.en;
  for (const key of [
    'import.droppedCardFieldsWarning',
    'import.droppedField.character_book',
    'import.droppedField.nickname',
    'import.droppedField.group_only_greetings',
    'import.droppedField.creator_notes_multilingual',
  ]) {
    assert.ok(zh[key] && typeof zh[key] === 'string', `missing zh i18n key ${key}`);
    assert.ok(en[key] && typeof en[key] === 'string', `missing en i18n key ${key}`);
  }
  assert.notEqual(zh['import.droppedField.character_book'], en['import.droppedField.character_book']);
});

test('V1 flat card description is imported into basic_info instead of being dropped', () => {
  const draft = normalizeCharacterCard({
    name: 'V1角色',
    description: 'V1 的描述内容',
    personality: '内向',
    first_mes: '初见',
    mes_example: '示例对话',
  });
  assert.ok(draft, 'V1 card should produce a draft');
  assert.equal(draft.basic_info, 'V1 的描述内容');
});

// ── 5. ccv3 块损坏时回退到完好的 chara 块 ─────────────────────────────────────

test('corrupt ccv3 chunk falls back to a valid chara chunk', () => {
  const goodChara = { spec: 'chara_card_v2', data: { name: 'FallbackChara', first_mes: 'chara 完好' } };
  const base64Chara = Buffer.from(JSON.stringify(goodChara)).toString('base64');

  // 场景 a：ccv3 是合法 base64 但不是 JSON
  const badJsonB64 = Buffer.from('not json at all').toString('base64');
  const pngA = insertRawBeforeIend(createFallbackCardPng(), [
    makeTtextChunk('chara', base64Chara),
    makeItxtChunk('ccv3', badJsonB64, true),
  ]);
  assert.equal(extractPngCharacterCard(pngA).data.name, 'FallbackChara');

  // 场景 b：ccv3 块本身 CRC 校验值被写坏，但 chara 文本块 CRC 完好 -> 跳过坏 ccv3 块回退到 chara
  const brokenCrcCcv3 = makeItxtChunk('ccv3', Buffer.from(JSON.stringify({ data: { name: 'Corrupted' } })).toString('base64'), true);
  brokenCrcCcv3[brokenCrcCcv3.length - 1] ^= 0xff; // 翻转 CRC 末字节
  const pngBadCrc = insertRawBeforeIend(createFallbackCardPng(), [
    brokenCrcCcv3,
    makeTtextChunk('chara', base64Chara),
  ]);
  assert.equal(extractPngCharacterCard(pngBadCrc).data.name, 'FallbackChara');

  // 非文本块（如 IDAT）CRC 损坏仍必须 fail-fast，不允许跳过图像数据块
  const badIdat = parsePngChunks(createFallbackCardPng()).find(c => c.type === 'IDAT');
  const brokenIdat = encodePngChunk('IDAT', badIdat.data);
  brokenIdat[brokenIdat.length - 1] ^= 0xff;
  const pngBadImage = insertRawBeforeIend(createFallbackCardPng(), [brokenIdat, makeTtextChunk('chara', base64Chara)]);
  assert.throws(() => extractPngCharacterCard(pngBadImage), /CRC-32/);
  // 场景 c：ccv3 不是合法 base64
  const pngB = insertRawBeforeIend(createFallbackCardPng(), [
    makeItxtChunk('ccv3', '!!!not-base64!!!', false),
    makeTtextChunk('chara', base64Chara),
  ]);
  assert.equal(extractPngCharacterCard(pngB).data.name, 'FallbackChara');

  // 场景 d：ccv3 是合法 JSON 但不是有效角色卡（没有 name / data.name），chara 完好
  const emptyObjB64 = Buffer.from(JSON.stringify({ foo: 'bar' })).toString('base64');
  const pngC = insertRawBeforeIend(createFallbackCardPng(), [
    makeItxtChunk('ccv3', emptyObjB64, true),
    makeTtextChunk('chara', base64Chara),
  ]);
  const picked = extractPngCharacterCard(pngC);
  assert.equal(picked.data ? picked.data.name : picked.name, 'FallbackChara');
});

// ── 6. 非 PNG 头像导出：不能悄悄换成灰色占位图；浏览器端转 PNG；失败明确提示 ─────

test('server export refuses to silently replace a non-PNG avatar with fallback art, but uses provided PNG or fallback when avatar-less', async t => {
  const db = createDb(t);
  t.mock.method(dbModule, 'getDb', () => db);
  t.mock.method(routeAuth, 'requireAuth', async () => null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumimuse-png-hardening-export-'));
  t.after(() => removeTempDir(tmpDir));
  t.mock.method(process, 'cwd', () => tmpDir);
  const avatarsDir = path.join(tmpDir, 'public', 'avatars');
  fs.mkdirSync(avatarsDir, { recursive: true });

  // 写一个最小合法 JPEG 头文件作为非 PNG 头像（服务端不解码它，只识别格式）
  fs.writeFileSync(path.join(avatarsDir, 'photo.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0, 0]));
  db.prepare("INSERT INTO characters (id, name, avatar_url) VALUES ('jpg-char', 'JpgChar', '/api/files/avatars/photo.jpg')").run();
  db.prepare("INSERT INTO characters (id, name, avatar_url) VALUES ('no-avatar', 'NoAvatar', NULL)").run();

  const direct = await exportGet({ nextUrl: new URL('http://localhost/api/export?type=character&id=jpg-char&format=st_png') });
  assert.notEqual(direct.status, 200, 'non-PNG avatar must not silently fall back to default placeholder image via plain GET');
  assert.notEqual(direct.headers.get('Content-Type'), 'image/png');

  // 无头像角色使用内置默认封面是合理的（明示 usedFallback=1）
  const noAvatarRes = await exportGet({ nextUrl: new URL('http://localhost/api/export?type=character&id=no-avatar&format=st_png') });
  assert.equal(noAvatarRes.status, 200);
  assert.equal(noAvatarRes.headers.get('X-LumiMuse-Avatar-Fallback'), '1');

  // 浏览器转换好的 PNG 通过 POST body 提交后，服务端用它作为卡面（保留像素内容、写入卡片）
  assert.equal(typeof exportPost, 'function', 'export route must support POST with converted PNG carrier');
  const convertedPng = createFallbackCardPng();
  const postRes = await exportPost(new NextRequest('http://localhost/api/export?type=character&id=jpg-char&format=st_png', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ avatar_png_base64: convertedPng.toString('base64') }),
    duplex: 'half',
  }));
  assert.equal(postRes.status, 200);
  assert.equal(postRes.headers.get('Content-Type'), 'image/png');
  assert.equal(postRes.headers.get('X-LumiMuse-Avatar-Fallback'), '0');
  const outPng = Buffer.from(await postRes.arrayBuffer());
  assert.equal(extractPngCharacterCard(outPng).data.name, 'JpgChar');

  // 非法 base64 或非 PNG 字节明确报错
  const badPost = await exportPost(new NextRequest('http://localhost/api/export?type=character&id=jpg-char&format=st_png', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ avatar_png_base64: 'not-a-valid-png' }),
    duplex: 'half',
  }));
  assert.ok(badPost.status >= 400);
});

test('browser helper converts non-PNG avatar to PNG via canvas and throws on conversion failure', async () => {
  const { convertAvatarToPngBlob } = require('../src/lib/avatar-to-png.ts');
  const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

  // 模拟浏览器 fetch + createImageBitmap + canvas 成功路径
  const originalFetch = global.fetch;
  const originalCreateImageBitmap = global.createImageBitmap;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const pngBytes = new Uint8Array(createFallbackCardPng());
  let drawn = false;

  try {
    global.fetch = async () => new Response(fakeJpeg, { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
    global.createImageBitmap = async () => ({ width: 4, height: 4, close() {} });
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage() { drawn = true; } }),
      toBlob: (cb) => cb(new Blob([pngBytes], { type: 'image/png' })),
    };
    const doc = global.document || { createElement: () => fakeCanvas };
    if (!global.document) global.document = doc;
    const origCreateElement = doc.createElement.bind(doc);
    const createElementStub = (tag) => (tag === 'canvas' ? fakeCanvas : origCreateElement(tag));
    doc.createElement = createElementStub;

    const blob = await convertAvatarToPngBlob('/api/files/avatars/photo.jpg');
    assert.equal(drawn, true, 'non-PNG image must be drawn to canvas');
    assert.equal(blob.type, 'image/png');
    assert.ok(blob.size > 0);

    // 转换失败路径：fetch 404 -> 明确抛错
    global.fetch = async () => new Response('not found', { status: 404 });
    await assert.rejects(() => convertAvatarToPngBlob('/api/files/avatars/missing.jpg'));

    // canvas.toBlob 返回 null -> 明确抛错
    global.fetch = async () => new Response(fakeJpeg, { status: 200 });
    fakeCanvas.toBlob = cb => cb(null);
    await assert.rejects(() => convertAvatarToPngBlob('/api/files/avatars/photo.jpg'));
    doc.createElement = origCreateElement;
  } finally {
    global.fetch = originalFetch;
    global.createImageBitmap = originalCreateImageBitmap;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  }
});

// ── 7. 审查补充：卡内 avatar 是相对占位符或外链时的处理 ───────────────────────

test('normalizeCharacterCard treats relative placeholder avatar paths as empty so PNG bytes become the avatar', () => {
  const draft = normalizeCharacterCard({
    data: { name: 'RelAvatar', description: 'd', avatar: './avatar.png' },
  });
  assert.equal(draft.avatar_url, '');
  const httpDraft = normalizeCharacterCard({
    data: { name: 'HttpAvatar', description: 'd', avatar: 'https://example.com/avatar.png' },
  });
  assert.equal(httpDraft.avatar_url, 'https://example.com/avatar.png');
});


// ── UI 接线验证：导入丢弃提示常驻且按界面语言渲染；导出转换失败显示错误且不下载 ──

test('editor renders dropped card fields warning in the active UI language and keeps it visible', async t => {
  const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
  const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
  const { installFakeTimers } = require('./helpers/fake-timers.cjs');
  const restore = installDomTestEnvironment();
  global.IS_REACT_ACT_ENVIRONMENT = true;
  t.after(() => cleanupReactDomTestEnvironment(restore));

  const React = require('react');
  const Module = require('node:module');
  const { render, fireEvent, act, cleanup } = require('@testing-library/react');
  const { ToastProvider } = require('../src/components/ui/Toast.tsx');
  const { I18nProvider } = require('../src/lib/i18n-context.tsx');

  let currentLang = 'zh';
  const origLoad = Module._load;
  t.mock.method(Module, '_load', function loadWithRouter(name, ...args) {
    if (name === 'next/navigation') {
      return { useRouter: () => ({ push() {}, replace() {}, back() {} }), usePathname: () => '/characters/c1' };
    }
    return origLoad.call(this, name, ...args);
  });

  const Editor = require('../src/app/characters/[id]/page.tsx').default;

  t.mock.method(global, 'fetch', async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('/api/import')) {
      return Response.json({
        ok: true,
        imported: 0,
        characterDraft: { name: 'Crowley' },
        droppedCardFields: ['character_book', 'nickname', 'group_only_greetings'],
        warnings: [{
          type: 'card_fields_dropped',
          droppedFields: ['character_book', 'nickname', 'group_only_greetings'],
          message: 'server-side text',
        }],
      });
    }
    if (u.includes('/api/settings')) {
      return Response.json({ language: currentLang });
    }
    if (u.includes('/api/characters/c1') && (!init.method || init.method === 'GET')) {
      return Response.json({
        id: 'c1', name: 'Crowley', avatar_url: null, basic_info: '', personality: '', scenario: '',
        greeting: 'hi', alternate_greetings: [], example_dialogue: '', system_prompt: '', other_info: '',
        image_tags: '', user_image_tags: '', active_preset_id: null, memory_chat_injection_mode: 'full',
        created_at: '2026-01-01', updated_at: '2026-01-01',
      });
    }
    return Response.json({});
  });

  async function renderInLang(lang, expectedParts, forbiddenParts) {
    currentLang = lang;
    const params = Object.assign(Promise.resolve({ id: 'c1' }), { status: 'fulfilled', value: { id: 'c1' } });
    const view = render(React.createElement(
      I18nProvider,
      null,
      React.createElement(ToastProvider, null, React.createElement(Editor, { params })),
    ));
    await view.findByText('Crowley');

    const fileInput = view.container.querySelector('input[type="file"][accept*=".png"]');
    assert.ok(fileInput, 'file input must accept .png cards');
    fireEvent.change(fileInput, {
      target: { files: [new window.File(['{}'], 'card.json', { type: 'application/json' })] },
    });

    // 打开 ImportDialog 后点击「应用」
    await view.findByRole('dialog');
    const fakeTimers = installFakeTimers(t);
    try {
      await act(async () => {
        const buttons = Array.from(document.querySelectorAll('[role="dialog"] button'));
        const expectedLabel = require('../src/lib/i18n.ts').t('import.apply', currentLang);
        const applyBtn = buttons.find(b => b.textContent && b.textContent.includes(expectedLabel));
        assert.ok(applyBtn, 'import apply button should be visible');
        applyBtn.click();
        await new Promise(resolve => setImmediate(resolve));
      });

      const banner = view.queryByTestId('import-dropped-fields-warning');
      assert.ok(banner, `expected dropped fields banner for lang=${lang}`);
      for (const part of expectedParts) assert.ok(banner.textContent.includes(part), `${lang}: expected "${part}" in "${banner.textContent}"`);
      for (const part of forbiddenParts) assert.ok(!banner.textContent.includes(part), `${lang}: did not expect "${part}" in "${banner.textContent}"`);

      // 推进虚拟时间 5.2s：原成功提示的 5s setTimeout 已触发清空，丢弃字段警告仍常驻
      act(() => {
        fakeTimers.tick(5200);
      });
      assert.ok(view.queryByTestId('import-dropped-fields-warning'), 'dropped-fields warning must persist past the 5s toast timeout');
    } finally {
      fakeTimers.restore();
      cleanup();
    }
  }

  await renderInLang('zh', ['内嵌世界书', '昵称', '群聊开场白'], ['Embedded world book']);
  await renderInLang('en', ['Embedded world book', 'Nickname', 'Group-only greetings'], ['内嵌世界书']);
});

test('CharacterExportDialog converts non-PNG avatar on client and shows an error without downloading fallback when conversion fails', async t => {
  const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
  const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
  const restore = installDomTestEnvironment();
  global.IS_REACT_ACT_ENVIRONMENT = true;
  t.after(() => cleanupReactDomTestEnvironment(restore));

  const React = require('react');
  const { render, fireEvent, within, act } = require('@testing-library/react');
  const { CharacterExportDialog } = require('../src/components/characters/CharacterExportDialog.tsx');

  let fetchCalls = 0;
  t.mock.method(global, 'fetch', async () => {
    fetchCalls += 1;
    return new Response('missing avatar', { status: 404 });
  });

  const originalCreateElement = document.createElement.bind(document);
  const clickedDownloads = [];
  t.mock.method(document, 'createElement', (tag, ...rest) => {
    const el = originalCreateElement(tag, ...rest);
    if (tag === 'a') {
      el.click = () => { clickedDownloads.push(el.getAttribute('href')); };
    }
    return el;
  });

  const view = render(React.createElement(CharacterExportDialog, {
    characterId: 'char-jpeg',
    avatarUrl: '/api/files/avatars/avatar.jpg',
    onClose() {},
  }));
  const dialog = within(view.getByRole('dialog'));
  fireEvent.change(dialog.getByLabelText('export.formatLabel'), { target: { value: 'st_png' } });

  await act(async () => {
    fireEvent.click(dialog.getByText('export.downloadCard'));
    await new Promise(resolve => setImmediate(resolve));
  });

  const alert = await dialog.findByRole('alert');
  assert.ok(fetchCalls >= 1, 'browser helper must attempt to fetch the avatar for PNG conversion');
  assert.equal(clickedDownloads.length, 0, 'must NOT download any card (especially not a grey fallback) when conversion fails');
  assert.ok(alert.textContent.includes('export.pngConvertFailed'), 'explicit conversion error must be shown to user');
});

// ── 候选块解压/解析失败时回退到其它候选块（含压缩损坏与解压超限） ─────────────

test('corrupt compressed ccv3 (bad zlib stream in iTXt and zTXt) falls back to intact chara', () => {
  const goodChara = { spec: 'chara_card_v2', data: { name: 'GoodChara', first_mes: 'chara 正常' } };
  const badZlib = Buffer.from('这不是合法的 zlib 压缩流，字节损坏', 'utf8');

  const pngItxt = insertRawBeforeIend(createFallbackCardPng(), [
    encodePngChunk('iTXt', Buffer.concat([
      Buffer.from('ccv3\0', 'latin1'),
      Buffer.from([1, 0, 0, 0]),
      badZlib,
    ])),
    makeTtextChunk('chara', Buffer.from(JSON.stringify(goodChara)).toString('base64')),
  ]);
  assert.equal(extractPngCharacterCard(pngItxt).data.name, 'GoodChara');

  const pngZtxt = insertRawBeforeIend(createFallbackCardPng(), [
    encodePngChunk('zTXt', Buffer.concat([
      Buffer.from('ccv3\0\0', 'latin1'),
      badZlib,
    ])),
    makeTtextChunk('chara', Buffer.from(JSON.stringify(goodChara)).toString('base64')),
  ]);
  assert.equal(extractPngCharacterCard(pngZtxt).data.name, 'GoodChara');
});

test('over-limit compressed ccv3 falls back to intact chara without allocating the full decompressed buffer', () => {
  // 40MB 全零压缩后仅约 40KB，但解压超过 32MiB 上限
  const bomb = zlib.deflateSync(Buffer.alloc(40 * 1024 * 1024, 0));
  const goodChara = { spec: 'chara_card_v2', data: { name: 'SurvivorChara', first_mes: '幸存' } };
  const png = insertRawBeforeIend(createFallbackCardPng(), [
    encodePngChunk('iTXt', Buffer.concat([
      Buffer.from('ccv3\0', 'latin1'),
      Buffer.from([1, 0, 0, 0]),
      bomb,
    ])),
    makeTtextChunk('chara', Buffer.from(JSON.stringify(goodChara)).toString('base64')),
  ]);

  const rssBefore = process.memoryUsage().rss;
  const extracted = extractPngCharacterCard(png);
  const rssGrowth = process.memoryUsage().rss - rssBefore;

  assert.equal(extracted.data.name, 'SurvivorChara');
  assert.ok(rssGrowth < 128 * 1024 * 1024, `RSS growth during bomb fallback should stay well below 128MB, got ${rssGrowth}`);
});

test('when only an over-limit ccv3 chunk exists, error preserves the size-limit reason instead of a generic message', () => {
  const bomb = zlib.deflateSync(Buffer.alloc(40 * 1024 * 1024, 0));
  const png = insertRawBeforeIend(createFallbackCardPng(), [
    encodePngChunk('zTXt', Buffer.concat([
      Buffer.from('ccv3\0\0', 'latin1'),
      bomb,
    ])),
  ]);

  assert.throws(() => extractPngCharacterCard(png), (err) => {
    assert.ok(err instanceof PngCardError);
    assert.match(err.message, /上限|limit/i, `expected size limit reason to be preserved, got: ${err.message}`);
    return true;
  });
});

test('cumulative decompression budget caps multiple compressed chunks below the per-chunk limit', t => {
  assert.equal(MAX_TOTAL_TEXT_DECOMPRESSED_BYTES, 32 * 1024 * 1024);
  assert.equal(MAX_TEXT_CHUNK_DECOMPRESSED_BYTES, 32 * 1024 * 1024);

  // 每个块解压 12 MiB（低于单块 32 MiB 上限），但 3 个块累计 36 MiB 超过总预算 32 MiB
  const chunk12MiB = zlib.deflateSync(Buffer.alloc(12 * 1024 * 1024, 0x21)); // '!' 非法 Base64
  const validCharaB64 = Buffer.from(JSON.stringify({ spec: 'chara_card_v2', data: { name: 'BlockedCompressed', first_mes: 'hi' } })).toString('base64');

  const inflateCalls = [];
  const origInflateSync = zlib.inflateSync;
  t.mock.method(zlib, 'inflateSync', (buf, opts) => {
    inflateCalls.push(opts?.maxOutputLength);
    return origInflateSync(buf, opts);
  });

  const png = insertRawBeforeIend(createFallbackCardPng(), [
    encodePngChunk('zTXt', Buffer.concat([Buffer.from('ccv3\0\0', 'latin1'), chunk12MiB])),
    encodePngChunk('iTXt', Buffer.concat([Buffer.from('ccv3\0', 'latin1'), Buffer.from([1, 0, 0, 0]), chunk12MiB])),
    encodePngChunk('zTXt', Buffer.concat([Buffer.from('ccv3\0\0', 'latin1'), chunk12MiB])),
    makeItxtChunk('chara', validCharaB64, true),
  ]);

  assert.throws(() => extractPngCharacterCard(png), (err) => {
    assert.ok(err instanceof PngCardError);
    assert.match(err.message, /上限|大小|limit/i);
    return true;
  });

  // 第 1 块用 32 MiB 上限解压 12 MiB -> 剩 20 MiB；
  // 第 2 块用 20 MiB 上限解压 12 MiB -> 剩 8 MiB；
  // 第 3 块用 8 MiB 上限触发 ERR_BUFFER_TOO_LARGE -> 扣完剩余 8 MiB，剩 0；
  // 第 4 块（压缩 chara）预算为 0，直接拒绝对不再调用 zlib.inflateSync。
  assert.deepEqual(inflateCalls, [
    32 * 1024 * 1024,
    20 * 1024 * 1024,
    8 * 1024 * 1024,
  ]);
});

test('repeated ERR_BUFFER_TOO_LARGE bomb chunks exhaust budget on the first bomb and skip further inflation', t => {
  const bomb = zlib.deflateSync(Buffer.alloc(40 * 1024 * 1024, 0));

  let inflateCount = 0;
  const origInflateSync = zlib.inflateSync;
  t.mock.method(zlib, 'inflateSync', (buf, opts) => {
    inflateCount += 1;
    return origInflateSync(buf, opts);
  });

  const chunks = [];
  for (let i = 0; i < 6; i++) {
    const keyword = i < 3 ? 'ccv3' : 'chara';
    chunks.push(encodePngChunk('zTXt', Buffer.concat([
      Buffer.from(`${keyword}\0\0`, 'latin1'),
      bomb,
    ])));
  }
  const png = insertRawBeforeIend(createFallbackCardPng(), chunks);

  assert.throws(() => extractPngCharacterCard(png), (err) => {
    assert.ok(err instanceof PngCardError);
    assert.match(err.message, /上限|大小|limit/i);
    return true;
  });
  assert.equal(inflateCount, 1, 'only the first bomb chunk should invoke zlib.inflateSync before budget reaches 0');
});

test('candidate card text chunks exceeding MAX_CARD_TEXT_CHUNKS are rejected before decompression while non-card chunks are ignored', t => {
  assert.equal(MAX_CARD_TEXT_CHUNKS, 16);

  const validCharaB64 = Buffer.from(JSON.stringify({ spec: 'chara_card_v2', data: { name: 'AtLimitCard', first_mes: 'ok' } })).toString('base64');
  let inflateCount = 0;
  const origInflateSync = zlib.inflateSync;
  t.mock.method(zlib, 'inflateSync', (buf, opts) => {
    inflateCount += 1;
    return origInflateSync(buf, opts);
  });

  // 17 个候选块（9 个 ccv3 + 8 个 chara）> MAX_CARD_TEXT_CHUNKS (16)：解压前即拒绝
  const tooManyChunks = [];
  for (let i = 0; i < 9; i++) {
    tooManyChunks.push(makeItxtChunk('ccv3', 'not-valid-base64!!!', true));
  }
  for (let i = 0; i < 7; i++) {
    tooManyChunks.push(makeZtxtChunk('chara', 'not-valid-base64!!!'));
  }
  tooManyChunks.push(makeItxtChunk('chara', validCharaB64, true));

  const tooManyPng = insertRawBeforeIend(createFallbackCardPng(), tooManyChunks);
  assert.throws(() => extractPngCharacterCard(tooManyPng), (err) => {
    assert.ok(err instanceof PngCardError);
    assert.match(err.message, /上限|limit/i);
    return true;
  });
  assert.equal(inflateCount, 0, 'exceeding MAX_CARD_TEXT_CHUNKS must reject before decompressing any chunk');

  // 恰好 16 个候选块 + 20 个非角色卡 parameters 块：非角色卡块不计入上限，最后一个有效 chara 可正常提取
  const atLimitChunks = [];
  for (let i = 0; i < 20; i++) {
    atLimitChunks.push(makeTtextChunk('parameters', `prompt-${i}`));
  }
  for (let i = 0; i < MAX_CARD_TEXT_CHUNKS - 1; i++) {
    atLimitChunks.push(makeTtextChunk('ccv3', '!!!invalid!!!'));
  }
  atLimitChunks.push(makeItxtChunk('chara', validCharaB64, true));

  const atLimitPng = insertRawBeforeIend(createFallbackCardPng(), atLimitChunks);
  assert.equal(extractPngCharacterCard(atLimitPng).data.name, 'AtLimitCard');
  assert.equal(inflateCount, 1);
});

// ── 3. 无头像提示与「非 PNG 头像」提示区分开 ──────────────────────────────────

test('CharacterExportDialog distinguishes missing avatar (default cover) from non-PNG avatar', () => {
  const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
  const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
  const restore = installDomTestEnvironment();
  global.IS_REACT_ACT_ENVIRONMENT = true;

  const React = require('react');
  const { render, fireEvent, within, cleanup } = require('@testing-library/react');
  const { CharacterExportDialog } = require('../src/components/characters/CharacterExportDialog.tsx');

  try {
    const noAvatar = render(React.createElement(CharacterExportDialog, {
      characterId: 'char-none',
      avatarUrl: null,
      onClose() {},
    }));
    const dialogNone = within(noAvatar.getByRole('dialog'));
    fireEvent.change(dialogNone.getByLabelText('export.formatLabel'), { target: { value: 'st_png' } });

    // 没有头像时：不能显示「当前角色头像不是 PNG 格式」，应显示「使用默认封面」文案
    assert.ok(dialogNone.queryByText('export.stPngFallbackNotice') === null);
    assert.ok(dialogNone.getByText('export.stPngDefaultAvatarNotice'), 'missing-avatar notice must be shown');
    cleanup();

    const jpgAvatar = render(React.createElement(CharacterExportDialog, {
      characterId: 'char-jpg',
      avatarUrl: '/api/files/avatars/a.jpg',
      onClose() {},
    }));
    const dialogJpg = within(jpgAvatar.getByRole('dialog'));
    fireEvent.change(dialogJpg.getByLabelText('export.formatLabel'), { target: { value: 'st_png' } });
    assert.ok(dialogJpg.getByText('export.stPngFallbackNotice'), 'non-PNG avatar notice must still show for jpeg avatars');
    assert.ok(dialogJpg.queryByText('export.stPngDefaultAvatarNotice') === null);
    cleanup();

    // 中英文 i18n 文案检查
    const zh = require('../src/lib/i18n.ts').default.zh;
    const en = require('../src/lib/i18n.ts').default.en;
    assert.ok(zh['export.stPngDefaultAvatarNotice'].includes('默认') || zh['export.stPngDefaultAvatarNotice'].includes('封面'));
    assert.ok(/default/i.test(en['export.stPngDefaultAvatarNotice']));
  } finally {
    cleanup();
    restore();
    delete global.IS_REACT_ACT_ENVIRONMENT;
  }
});

// ── 4. avatar-to-png 长边不超过 1536 像素，小图不放大 ─────────────────────────

test('convertAvatarToPngBlob scales long edge down to 1536 proportionally and never upscales small images', async () => {
  const { convertAvatarToPngBlob } = require('../src/lib/avatar-to-png.ts');
  const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const pngBytes = new Uint8Array(createFallbackCardPng());

  const originalFetch = global.fetch;
  const originalCreateImageBitmap = global.createImageBitmap;
  const hadDoc = typeof global.document !== 'undefined';
  const originalDoc = global.document;
  const origDocCreateElement = originalDoc?.createElement?.bind(originalDoc);

  try {
    global.fetch = async () => new Response(fakeJpeg, { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
    const fakeCanvas = {
      width: 0,
      height: 0,
      drawnArgs: null,
      getContext: () => ({
        drawImage(_img, _x, _y, w, h) { fakeCanvas.drawnArgs = [w, h]; },
      }),
      toBlob: cb => cb(new Blob([pngBytes], { type: 'image/png' })),
    };
    const doc = originalDoc || { createElement: () => fakeCanvas };
    global.document = doc;
    doc.createElement = tag => (tag === 'canvas' ? fakeCanvas : (origDocCreateElement ? origDocCreateElement(tag) : fakeCanvas));

    // 3072×1024 -> 1536×512
    global.createImageBitmap = async () => ({ width: 3072, height: 1024, close() {} });
    await convertAvatarToPngBlob('/api/files/avatars/wide.jpg');
    assert.equal(fakeCanvas.width, 1536);
    assert.equal(fakeCanvas.height, 512);
    assert.deepEqual(fakeCanvas.drawnArgs, [1536, 512]);

    // 1024×3072 -> 512×1536
    global.createImageBitmap = async () => ({ width: 1024, height: 3072, close() {} });
    await convertAvatarToPngBlob('/api/files/avatars/tall.jpg');
    assert.equal(fakeCanvas.width, 512);
    assert.equal(fakeCanvas.height, 1536);

    // 小图 512×256 不放大
    global.createImageBitmap = async () => ({ width: 512, height: 256, close() {} });
    await convertAvatarToPngBlob('/api/files/avatars/small.jpg');
    assert.equal(fakeCanvas.width, 512);
    assert.equal(fakeCanvas.height, 256);
  } finally {
    global.fetch = originalFetch;
    global.createImageBitmap = originalCreateImageBitmap;
    if (originalDoc) originalDoc.createElement = origDocCreateElement;
    if (!hadDoc) delete global.document;
  }
});
