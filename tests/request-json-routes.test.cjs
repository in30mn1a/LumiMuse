const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const Database = require('better-sqlite3');
const { NextRequest } = require('next/server');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

require.extensions['.ts'] = function loadTs(module, filename) {
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

// 与任务单核对后的 27 个迁移路由文件各自的请求体上限（字节）。
// key 为 "文件相对路径#方法"；未在表内单独列出的同文件其它写方法走默认 2 MiB。
const MiB = 1024 * 1024;
const EXPECTED_ROUTE_LIMITS = {
  // 原 readJsonObject 迁移来的 9 个路由：继续受 2 MiB 限制
  'src/app/api/agent/chat/route.ts#POST': 2 * MiB,
  'src/app/api/agent/documents/[key]/route.ts#PUT': 2 * MiB,
  'src/app/api/agent/proposals/[id]/route.ts#POST': 2 * MiB,
  'src/app/api/agent/sessions/[id]/compact/route.ts#DELETE': 2 * MiB,
  'src/app/api/agent/sessions/[id]/route.ts#PATCH': 2 * MiB,
  'src/app/api/agent/sessions/route.ts#POST': 2 * MiB,
  'src/app/api/image-gen/nai-account/route.ts#POST': 2 * MiB,
  'src/app/api/works/[id]/route.ts#PUT': 2 * MiB,
  'src/app/api/works/route.ts#POST': 2 * MiB,
  // 小体量路由：默认 2 MiB
  'src/app/api/conversations/[id]/route.ts#PUT': 2 * MiB,
  'src/app/api/conversations/route.ts#POST': 2 * MiB,
  'src/app/api/image-gen/prompt/route.ts#POST': 2 * MiB,
  'src/app/api/memories/[id]/route.ts#PUT': 2 * MiB,
  'src/app/api/memories/route.ts#POST': 2 * MiB,
  'src/app/api/messages/route.ts#DELETE': 2 * MiB,
  'src/app/api/prompt-presets/[id]/route.ts#PATCH': 2 * MiB,
  'src/app/api/prompt-presets/route.ts#POST': 2 * MiB,
  'src/app/api/providers/route.ts#POST': 2 * MiB,
  'src/app/api/providers/route.ts#PUT': 2 * MiB,
  'src/app/api/summarize/route.ts#POST': 2 * MiB,
  // 含未设长度/条数上限字段的路由：4 MiB
  'src/app/api/prompt-presets/[id]/entries/route.ts#POST': 4 * MiB,
  'src/app/api/prompt-presets/[id]/entries/[entryId]/route.ts#PATCH': 4 * MiB,
  'src/app/api/characters/route.ts#POST': 4 * MiB,
  'src/app/api/characters/[id]/route.ts#PUT': 4 * MiB,
  // 预设导入、消息写入、设置保存：11 MiB（低于 proxy 11 MiB 缓冲上限）
  'src/app/api/prompt-presets/import/route.ts#POST': 11 * MiB,
  'src/app/api/messages/route.ts#POST': 11 * MiB,
  'src/app/api/messages/[id]/route.ts#PUT': 11 * MiB,
  'src/app/api/conversations/[id]/messages/route.ts#POST': 11 * MiB,
  'src/app/api/settings/route.ts#PUT': 11 * MiB,
};

test('route limit table lists exactly the 29 parseJsonBody call sites across the 27 routes migrated to parseJsonBody', () => {
  const matched = [];
  const routeFiles = new Set();
  const visit = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.name === 'route.ts') {
        const source = fs.readFileSync(full, 'utf8');
        const rel = path.relative(root, full).split(path.sep).join('/');
        // 按函数块切分，匹配每个 handler 里的 parseJsonBody(...)
        for (const fnMatch of source.matchAll(/export async function (POST|PUT|PATCH|DELETE)\s*\([\s\S]*?\n\}/g)) {
          if (fnMatch[0].includes('parseJsonBody(')) {
            const count = (fnMatch[0].match(/parseJsonBody\(/g) || []).length;
            for (let i = 0; i < count; i += 1) matched.push(`${rel}#${fnMatch[1]}`);
            routeFiles.add(rel);
          }
        }
      }
    }
  };
  visit(path.join(root, 'src/app/api'));
  assert.equal(routeFiles.size, 27);
  assert.deepEqual(matched.sort(), Object.keys(EXPECTED_ROUTE_LIMITS).sort());
});

function withDbMocks() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  const dbModule = require('../src/lib/db.ts');
  dbModule.__migrateForTests(db);
  db.prepare("INSERT INTO characters (id, name) VALUES ('char-1', '测试角色')").run();
  db.prepare("INSERT INTO conversations (id, character_id, title) VALUES ('conv-1', 'char-1', '会话')").run();
  db.prepare("INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('msg-1', 'conv-1', 'user', '原文', '2026-01-01T00:00:00.000Z')").run();
  return { db, dbModule };
}

function post(routePath, body, method = 'POST', extraHeaders = {}, paramOverrides = {}) {
  const clean = routePath.replace(/^\.\.\/src/, '../src');
  const route = require(clean);
  const url = `http://test.local/api/test?character_id=char-1`;
  const params = {
    params: Promise.resolve({ id: 'conv-1', entryId: 'entry-1', key: 'memory', ...paramOverrides }),
  };
  const handler = method === 'POST' ? route.POST : method === 'PUT' ? route.PUT : method === 'PATCH' ? route.PATCH : route.DELETE;
  const request = body instanceof NextRequest ? body : new NextRequest(url, {
    method,
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return handler(request, params);
}

function jsonOfSize(fieldName, targetBytes, extra = {}) {
  const envelope = JSON.stringify({ ...extra, [fieldName]: '' });
  const padLength = targetBytes - envelope.length;
  return JSON.stringify({ ...extra, [fieldName]: 'x'.repeat(padLength) });
}

test('preset import and message writes accept bodies larger than 2 MiB and over-limit bodies get 413', async t => {
  const { db, dbModule } = withDbMocks();
  dbModule.__setDbForTests(db);
  t.after(() => {
    dbModule.__resetDbForTests();
    try { db.close(); } catch {}
  });

  // 1. 预设导入：4.5 MiB（大于默认 2 MiB，小于 11 MiB）且预设 JSON 本身超过 2 MiB
  const bigPresetJson = JSON.stringify({
    prompts: [{ identifier: 'p1', name: 'Main', role: 'system', content: '角色设定。'.repeat(600000), enabled: true }],
  });
  assert.ok(Buffer.byteLength(bigPresetJson) > 2 * MiB);
  assert.ok(Buffer.byteLength(bigPresetJson) < 11 * MiB);
  const presetImport = await post('../src/app/api/prompt-presets/import/route.ts', {
    name: '大预设',
    json: bigPresetJson,
  });
  assert.equal(presetImport.status, 201, JSON.stringify(await presetImport.clone().json().catch(() => ({}))));

  // 超过 11 MiB 上限的预设导入请求体返回 413
  const oversizedPresetImport = await post('../src/app/api/prompt-presets/import/route.ts',
    jsonOfSize('json', 11 * MiB + 1024, { name: '超大预设' }));
  assert.equal(oversizedPresetImport.status, 413);

  // 2. 消息写入 POST /api/messages：携带多附件时超过 2 MiB（schema 允许内联附件），不能被 2 MiB 误拒
  const largeAttachment = 'data:image/png;base64,' + 'A'.repeat(1.5 * 1024 * 1024);
  const msgCreated = await post('../src/app/api/messages/route.ts', {
    conversation_id: 'conv-1',
    role: 'user',
    content: '带附件的消息',
    metadata: {
      attachments: Array.from({ length: 4 }, (_, i) => ({
        type: 'image', name: `a${i}.png`, data: largeAttachment, mimeType: 'image/png',
      })),
    },
  });
  assert.equal(msgCreated.status, 201, JSON.stringify(await msgCreated.clone().json().catch(() => ({}))));

  // 超过 11 MiB 上限时返回 413
  const msgOver = await post('../src/app/api/messages/route.ts',
    jsonOfSize('content', 11 * MiB + 1024, { conversation_id: 'conv-1', role: 'user' }));
  assert.equal(msgOver.status, 413);

  // 3. 消息编辑 PUT /api/messages/[id]：正文 + 多个历史版本 + 附件，放宽到 11 MiB
  const msgUpdated = await post('../src/app/api/messages/[id]/route.ts', {
    content: '编辑后的正文',
    metadata: {
      attachments: Array.from({ length: 4 }, (_, i) => ({
        type: 'image', name: `a${i}.png`, data: largeAttachment, mimeType: 'image/png',
      })),
      versions: Array.from({ length: 30 }, (_, i) => ({ content: 'v'.repeat(100 * 1024), token_count: i + 1 })),
    },
  }, 'PUT', {}, { id: 'msg-1' });
  assert.equal(msgUpdated.status, 200, JSON.stringify(await msgUpdated.clone().json().catch(() => ({}))));

  // 4. 对话下写消息 POST /api/conversations/[id]/messages
  const convMsgCreated = await post('../src/app/api/conversations/[id]/messages/route.ts', {
    role: 'user',
    content: '带附件',
    metadata: { attachments: [{ type: 'image', name: 'a.png', data: largeAttachment, mimeType: 'image/png' }] },
  });
  assert.equal(convMsgCreated.status, 201);

  // 5. 预设条目编辑：content schema 上限 32K 字符，放宽到 4 MiB 以覆盖未设上限的 injection_trigger
  const presetRow = await (async () => {
    const res = await post('../src/app/api/prompt-presets/route.ts', { name: '预设A' });
    assert.equal(res.status, 201);
    return res.json();
  })();
  const entryRes = await post('../src/app/api/prompt-presets/[id]/entries/route.ts', {
    name: '长触发词列表',
    role: 'system',
    content: '正文',
    injection_trigger: Array.from({ length: 1000 }, (_, i) => `触发词_${i}_${'词'.repeat(80)}`),
  }, 'POST', {}, { id: presetRow.id });
  assert.equal(entryRes.status, 201, JSON.stringify(await entryRes.clone().json().catch(() => ({}))));
  assert.ok(presetRow.id);
});

test('parseJsonBody keeps schema error shape and batch memory delete keeps legacy error message', async t => {
  const { db, dbModule } = withDbMocks();
  dbModule.__setDbForTests(db);
  t.after(() => {
    dbModule.__resetDbForTests();
    try { db.close(); } catch {}
  });

  const emptyBody = await post('../src/app/api/conversations/route.ts', '');
  assert.equal(emptyBody.status, 400);
  assert.deepEqual(await emptyBody.json(), { error: 'Invalid JSON body' });

  const schemaError = await post('../src/app/api/conversations/route.ts', { title: 123 });
  assert.equal(schemaError.status, 400);
  const schemaPayload = await schemaError.json();
  assert.equal(schemaPayload.error, 'Invalid request body');
  assert.ok(Array.isArray(schemaPayload.fieldErrors.character_id));
  assert.ok(Array.isArray(schemaPayload.fieldErrors.title));

  for (const invalid of [null, [], '"hello"', '42']) {
    const batchDelete = await post('../src/app/api/memories/route.ts', invalid, 'DELETE');
    assert.equal(batchDelete.status, 400);
    assert.deepEqual(await batchDelete.json(), { error: 'Body must be a JSON object' });
  }

  const batchInvalidJson = await post('../src/app/api/memories/route.ts', '{bad', 'DELETE');
  assert.equal(batchInvalidJson.status, 400);
  assert.deepEqual(await batchInvalidJson.json(), { error: 'Invalid JSON body' });
});

test('every one of the 29 parseJsonBody call sites rejects bodies over its configured cap with 413', async t => {
  const { db, dbModule } = withDbMocks();
  dbModule.__setDbForTests(db);
  t.after(() => {
    dbModule.__resetDbForTests();
    try { db.close(); } catch {}
  });
  const preset = await (await post('../src/app/api/prompt-presets/route.ts', { name: '上限测试预设' })).json();
  const char = await (await post('../src/app/api/characters/route.ts', { name: '上限测试角色' })).json();
  const entry = await (await post('../src/app/api/prompt-presets/[id]/entries/route.ts', { name: 'e', role: 'system' }, 'POST', {}, { id: preset.id })).json();

  for (const [key, limit] of Object.entries(EXPECTED_ROUTE_LIMITS)) {
    const [routePath, method] = key.split('#');
    const overrides = { id: preset.id, entryId: entry.id, key: 'memory' };
    if (routePath === 'src/app/api/works/route.ts' || routePath === 'src/app/api/works/[id]/route.ts') {
      overrides.id = 'work-missing';
    }
    if (routePath === 'src/app/api/characters/[id]/route.ts') overrides.id = char.id;
    if (routePath === 'src/app/api/messages/[id]/route.ts') overrides.id = 'msg-1';
    if (routePath === 'src/app/api/conversations/[id]/route.ts' || routePath === 'src/app/api/conversations/[id]/messages/route.ts') {
      overrides.id = 'conv-1';
    }
    if (routePath === 'src/app/api/agent/proposals/[id]/route.ts') overrides.id = '1';

    const response = await post(`../${routePath}`, jsonOfSize('pad', limit + 1024), method, {}, overrides);
    assert.equal(response.status, 413, `${key} should return 413 above ${limit} bytes, got ${response.status}`);
  }
});

test('the 4 MiB tier accepts valid bodies between 2 MiB and 4 MiB', async t => {
  const { db, dbModule } = withDbMocks();
  dbModule.__setDbForTests(db);
  t.after(() => {
    dbModule.__resetDbForTests();
    try { db.close(); } catch {}
  });

  const charRes = await post('../src/app/api/characters/route.ts', {
    name: '长要求角色',
    image_prompt_other_requirements: 'a'.repeat(2.5 * 1024 * 1024),
  });
  assert.equal(charRes.status, 201, JSON.stringify(await charRes.clone().json().catch(() => ({}))));

  const charPut = await post('../src/app/api/characters/[id]/route.ts', {
    image_prompt_other_requirements: 'b'.repeat(2.5 * 1024 * 1024),
  }, 'PUT', {}, { id: 'char-1' });
  assert.equal(charPut.status, 200);
});
