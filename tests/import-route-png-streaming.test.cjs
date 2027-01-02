const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { NextRequest } = require('next/server');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

const dbModule = require('../src/lib/db.ts');
const routeAuth = require('../src/lib/route-auth.ts');
const importModule = require('../src/lib/character-portability/import.ts');
const {
  createFallbackCardPng,
  embedPngCharacterCard,
} = require('../src/lib/character-portability/png-card.ts');
const { POST: importPost } = require('../src/app/api/import/route.ts');
const { removeTempDir } = require('./helpers/temp-dir-cleanup.cjs');

const MAX_PNG_IMPORT_BYTES = 10 * 1024 * 1024;
const AVATAR_URL_PATTERN = /^\/api\/files\/avatars\/([0-9a-f-]+\.png)$/;

function setupTestContext(t) {
  const prevAccessPassword = process.env.ACCESS_PASSWORD;
  delete process.env.ACCESS_PASSWORD;
  t.after(() => {
    if (prevAccessPassword === undefined) {
      delete process.env.ACCESS_PASSWORD;
    } else {
      process.env.ACCESS_PASSWORD = prevAccessPassword;
    }
  });

  const db = new Database(':memory:');
  t.after(() => db.close());
  db.pragma('foreign_keys = ON');
  dbModule.__migrateForTests(db);
  t.mock.method(dbModule, 'getDb', () => db);
  t.mock.method(routeAuth, 'requireAuth', async () => null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumimuse-import-stream-'));
  t.after(() => removeTempDir(tmpDir));
  t.mock.method(process, 'cwd', () => tmpDir);

  const avatarsDir = path.join(tmpDir, 'public', 'avatars');
  return { db, tmpDir, avatarsDir };
}

function listAvatarFiles(avatarsDir) {
  if (!fs.existsSync(avatarsDir)) return [];
  return fs.readdirSync(avatarsDir);
}

function makeEmbeddedPng(card) {
  return embedPngCharacterCard(createFallbackCardPng(), { chara: card, ccv3: card });
}

function splitIntoChunks(buffer, chunkSize) {
  const chunks = [];
  for (let offset = 0; offset < buffer.length; offset += chunkSize) {
    chunks.push(new Uint8Array(buffer.subarray(offset, Math.min(offset + chunkSize, buffer.length))));
  }
  return chunks;
}

function makeStreamRequest(url, stream, headers = {}) {
  return new NextRequest(url, {
    method: 'POST',
    headers: { 'content-type': 'image/png', ...headers },
    body: stream,
    duplex: 'half',
  });
}

// ── 1. readBufferWithLimit: ReadableStream multi-chunk, limits, truncation, and errors ──

test('POST /api/import streams multi-chunk PNG uploads via ReadableStream and attaches avatar', async t => {
  const { db, avatarsDir } = setupTestContext(t);
  const card = {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: 'StreamedChar',
      description: 'Delivered over multiple chunks',
      first_mes: 'Hello from a stream!',
      avatar: 'none',
    },
  };
  const pngBuffer = makeEmbeddedPng(card);
  const chunks = splitIntoChunks(pngBuffer, 64);
  // Include an empty chunk to exercise zero-byte chunk skipping in readBufferWithLimit.
  chunks.splice(1, 0, new Uint8Array(0));

  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

  const res = await importPost(
    makeStreamRequest('http://localhost/api/import', stream, {
      'content-length': String(pngBuffer.length),
      'x-request-id': 'req-stream-ok-1',
    }),
  );

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-request-id'), 'req-stream-ok-1');
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.imported, 1);

  const row = db.prepare('SELECT name, greeting, avatar_url FROM characters WHERE name = ?').get('StreamedChar');
  assert.ok(row);
  assert.equal(row.greeting, 'Hello from a stream!');
  const match = AVATAR_URL_PATTERN.exec(row.avatar_url || '');
  assert.ok(match, `expected saved avatar URL, got ${row.avatar_url}`);

  const savedFiles = listAvatarFiles(avatarsDir);
  assert.deepEqual(savedFiles, [match[1]]);
  assert.deepEqual(fs.readFileSync(path.join(avatarsDir, match[1])), pngBuffer);
});

test('POST /api/import rejects Content-Length over 10MB with 413 and cancels the stream', async t => {
  const { avatarsDir } = setupTestContext(t);
  let canceled = false;
  let pulled = false;

  const stream = new ReadableStream(
    {
      pull() {
        pulled = true;
      },
      cancel() {
        canceled = true;
      },
    },
    { highWaterMark: 0 },
  );

  const res = await importPost(
    makeStreamRequest('http://localhost/api/import', stream, {
      'content-length': String(MAX_PNG_IMPORT_BYTES + 1),
    }),
  );

  assert.equal(res.status, 413);
  const body = await res.json();
  assert.match(body.error, /10MB|过大/);
  assert.equal(canceled, true, 'oversized Content-Length should cancel the request stream');
  assert.equal(pulled, false, 'oversized Content-Length should abort before reading chunks');
  assert.deepEqual(listAvatarFiles(avatarsDir), []);
});

test('POST /api/import aborts streaming PNG payloads exceeding 10MB mid-stream with 413', async t => {
  const { avatarsDir } = setupTestContext(t);
  // Reuse one 1MB buffer across pulls so memory stays small while crossing the 10MB limit.
  const oneMbChunk = new Uint8Array(1024 * 1024);
  let chunksSent = 0;
  let canceled = false;

  const stream = new ReadableStream(
    {
      pull(controller) {
        chunksSent += 1;
        controller.enqueue(oneMbChunk);
        if (chunksSent >= 15) controller.close();
      },
      cancel() {
        canceled = true;
      },
    },
    { highWaterMark: 0 },
  );

  const res = await importPost(makeStreamRequest('http://localhost/api/import', stream));

  assert.equal(res.status, 413);
  const body = await res.json();
  assert.match(body.error, /10MB|过大/);
  assert.equal(canceled, true, 'mid-stream overflow should cancel the reader');
  assert.equal(chunksSent, 11, 'should stop immediately once cumulative bytes exceed 10MB');
  assert.deepEqual(listAvatarFiles(avatarsDir), []);
});

test('POST /api/import rejects truncated PNG streams shorter than Content-Length with 413', async t => {
  const { avatarsDir } = setupTestContext(t);
  const pngBuffer = makeEmbeddedPng({
    spec: 'chara_card_v2',
    data: { name: 'TruncatedChar', first_mes: 'Hi' },
  });
  const partial = pngBuffer.subarray(0, Math.floor(pngBuffer.length / 2));

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(partial));
      controller.close();
    },
  });

  const res = await importPost(
    makeStreamRequest('http://localhost/api/import', stream, {
      'content-length': String(pngBuffer.length),
    }),
  );

  assert.equal(res.status, 413);
  const body = await res.json();
  assert.match(body.error, /10MB|过大/);
  assert.deepEqual(listAvatarFiles(avatarsDir), []);
});

test('POST /api/import returns 400 when reading the PNG ReadableStream throws', async t => {
  const { avatarsDir } = setupTestContext(t);
  const stream = new ReadableStream({
    pull(controller) {
      controller.error(new Error('simulated stream disconnect'));
    },
  });

  const res = await importPost(makeStreamRequest('http://localhost/api/import', stream));

  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error, '读取请求体失败');
  assert.deepEqual(listAvatarFiles(avatarsDir), []);
});

// ── 2. Non-streaming arrayBuffer() fallbacks and image/png JSON fallback ──

test('POST /api/import handles non-streaming arrayBuffer() size limit, rejection, and missing body readers', async t => {
  const { avatarsDir } = setupTestContext(t);

  // 1) arrayBuffer() payload over 10MB without Content-Length -> HTTP 413
  {
    const oversized = new Uint8Array(MAX_PNG_IMPORT_BYTES + 1);
    const req = {
      headers: new Headers({ 'content-type': 'image/png' }),
      nextUrl: new URL('http://localhost/api/import'),
      async arrayBuffer() {
        return oversized.buffer;
      },
    };
    const res = await importPost(req);
    assert.equal(res.status, 413);
    assert.match((await res.json()).error, /10MB|过大/);
  }

  // 2) arrayBuffer() rejection -> HTTP 400
  {
    const req = {
      headers: new Headers({ 'content-type': 'image/png' }),
      nextUrl: new URL('http://localhost/api/import'),
      async arrayBuffer() {
        throw new Error('simulated arrayBuffer failure');
      },
    };
    const res = await importPost(req);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, '读取请求体失败');
  }

  // 3) Neither body nor arrayBuffer -> HTTP 400
  {
    const req = {
      headers: new Headers({ 'content-type': 'image/png' }),
      nextUrl: new URL('http://localhost/api/import'),
    };
    const res = await importPost(req);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, '读取请求体失败');
  }

  assert.deepEqual(listAvatarFiles(avatarsDir), []);
});

test('POST /api/import handles image/png requests containing valid JSON (with BOM) or invalid JSON', async t => {
  const { db, avatarsDir } = setupTestContext(t);

  // 1) Valid JSON text (with UTF-8 BOM) sent with Content-Type: image/png -> parsed as JSON, no avatar written
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const jsonBytes = Buffer.concat([
    bom,
    Buffer.from(JSON.stringify({
      spec: 'chara_card_v2',
      data: { name: 'JsonAsPngChar', first_mes: 'Hello from JSON' },
    }), 'utf8'),
  ]);
  const validStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(jsonBytes));
      controller.close();
    },
  });
  const okRes = await importPost(makeStreamRequest('http://localhost/api/import', validStream));
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.ok, true);
  assert.equal(okBody.imported, 1);

  const row = db.prepare('SELECT name, avatar_url FROM characters WHERE name = ?').get('JsonAsPngChar');
  assert.ok(row);
  assert.equal(row.avatar_url, null);
  assert.deepEqual(listAvatarFiles(avatarsDir), []);

  // 2) Non-PNG, invalid JSON text sent with Content-Type: image/png -> HTTP 400
  const invalidStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('not-a-png-and-not-json'));
      controller.close();
    },
  });
  const badRes = await importPost(makeStreamRequest('http://localhost/api/import', invalidStream));
  assert.equal(badRes.status, 400);
  assert.equal((await badRes.json()).error, '无效的 PNG 文件头');
  assert.deepEqual(listAvatarFiles(avatarsDir), []);
});

// ── 3. New-character PNG imports without target_character_id across card shapes ──

test('POST /api/import attaches saved PNG avatar across data, character, and top-level card shapes', async t => {
  const { db, avatarsDir } = setupTestContext(t);

  const cases = [
    {
      label: 'data shape (V2/V3)',
      expectedName: 'ShapeDataChar',
      card: {
        spec: 'chara_card_v3',
        spec_version: '3.0',
        data: {
          name: 'ShapeDataChar',
          first_mes: 'Data greeting',
          avatar: './avatar.png',
        },
      },
    },
    {
      label: 'character shape (LumiMuse single-character wrapper)',
      expectedName: 'ShapeCharacterChar',
      card: {
        // Top-level name satisfies extractPngCharacterCard while character object exercises the character branch.
        name: 'ShapeCharacterChar',
        character: {
          name: 'ShapeCharacterChar',
          greeting: 'Character wrapper greeting',
        },
      },
    },
    {
      label: 'top-level shape (V1 flat card)',
      expectedName: 'ShapeTopLevelChar',
      card: {
        name: 'ShapeTopLevelChar',
        description: 'Flat card description',
        first_mes: 'Top-level greeting',
      },
    },
  ];

  for (let i = 0; i < cases.length; i += 1) {
    const { label, expectedName, card } = cases[i];
    const pngBuffer = makeEmbeddedPng(card);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(pngBuffer));
        controller.close();
      },
    });

    const res = await importPost(makeStreamRequest('http://localhost/api/import', stream));
    assert.equal(res.status, 200, `${label}: expected HTTP 200`);
    const body = await res.json();
    assert.equal(body.ok, true, `${label}: expected ok=true`);
    assert.equal(body.imported, 1, `${label}: expected 1 character imported`);

    const row = db.prepare('SELECT name, avatar_url FROM characters WHERE name = ?').get(expectedName);
    assert.ok(row, `${label}: expected character row in DB`);
    const match = AVATAR_URL_PATTERN.exec(row.avatar_url || '');
    assert.ok(match, `${label}: expected saved avatar_url, got ${row.avatar_url}`);
    assert.equal(
      fs.existsSync(path.join(avatarsDir, match[1])),
      true,
      `${label}: expected avatar file on disk`,
    );
  }

  assert.equal(listAvatarFiles(avatarsDir).length, cases.length);

  // Explicit avatar_url on a new-character PNG card is preserved without writing an extra file.
  const explicitPng = makeEmbeddedPng({
    spec: 'chara_card_v2',
    data: {
      name: 'ExplicitAvatarChar',
      first_mes: 'Keep my avatar',
      avatar_url: 'https://example.com/custom-avatar.png',
    },
  });
  const explicitStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(explicitPng));
      controller.close();
    },
  });
  const explicitRes = await importPost(makeStreamRequest('http://localhost/api/import', explicitStream));
  assert.equal(explicitRes.status, 200);
  const explicitRow = db.prepare('SELECT avatar_url FROM characters WHERE name = ?').get('ExplicitAvatarChar');
  assert.equal(explicitRow.avatar_url, 'https://example.com/custom-avatar.png');
  assert.equal(listAvatarFiles(avatarsDir).length, cases.length);
});

// ── 4. New-character failure paths: prepareImport rejection & importBackup rollback ──

test('POST /api/import rejects invalid new-character PNG in prepareImport before writing any avatar file', async t => {
  const { db, avatarsDir } = setupTestContext(t);
  const futureVersionPng = makeEmbeddedPng({
    version: 999,
    data: {
      name: 'FutureCard',
      first_mes: 'From the future',
    },
  });

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(futureVersionPng));
      controller.close();
    },
  });

  const res = await importPost(makeStreamRequest('http://localhost/api/import', stream));
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.match(body.error, /版本/);
  assert.deepEqual(listAvatarFiles(avatarsDir), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM characters').get().count, 0);
});

test('POST /api/import rolls back saved PNG avatar when importBackup fails (400 and 404)', async t => {
  const { avatarsDir } = setupTestContext(t);
  const validPng = makeEmbeddedPng({
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: 'RollbackChar',
      first_mes: 'Will fail during DB import',
      avatar: 'none',
    },
  });

  const failureCases = [
    {
      label: 'general importBackup failure (400)',
      mockResult: { ok: false, missingTarget: false, details: { error: 'simulated import failure' } },
      expectedStatus: 400,
    },
    {
      label: 'missing target importBackup failure (404)',
      mockResult: { ok: false, missingTarget: true, details: { error: '目标角色不存在' } },
      expectedStatus: 404,
    },
  ];

  for (const { label, mockResult, expectedStatus } of failureCases) {
    let filesDuringImportBackup = -1;
    let attachedAvatarUrl = null;

    const mock = t.mock.method(importModule, 'importBackup', (_openDb, effectivePayload) => {
      filesDuringImportBackup = listAvatarFiles(avatarsDir).length;
      attachedAvatarUrl = effectivePayload?.data?.avatar_url ?? null;
      return mockResult;
    });

    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(validPng));
        controller.close();
      },
    });

    const res = await importPost(makeStreamRequest('http://localhost/api/import', stream));
    mock.mock.restore();

    assert.equal(res.status, expectedStatus, `${label}: unexpected HTTP status`);
    assert.deepEqual(await res.json(), mockResult.details, `${label}: unexpected error body`);
    assert.equal(
      filesDuringImportBackup,
      1,
      `${label}: avatar file must have been persisted before importBackup ran`,
    );
    assert.match(
      attachedAvatarUrl || '',
      AVATAR_URL_PATTERN,
      `${label}: persisted avatar_url must be attached before importBackup`,
    );
    assert.deepEqual(
      listAvatarFiles(avatarsDir),
      [],
      `${label}: rollback must unlink persisted avatar file and leave zero orphans`,
    );
  }
});

// ── 5. Localized English dropped-field warnings (lang=en) ──

test('POST /api/import formats dropped SillyTavern card field warnings in English when lang=en', async t => {
  const { avatarsDir } = setupTestContext(t);
  const pngWithDroppedFields = makeEmbeddedPng({
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: 'EnglishWarnChar',
      first_mes: 'Hello',
      character_book: { name: 'Worldbook', entries: [] },
      nickname: 'EngNick',
      group_only_greetings: ['Group hello'],
    },
  });

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(pngWithDroppedFields));
      controller.close();
    },
  });

  const res = await importPost(makeStreamRequest('http://localhost/api/import?lang=en', stream));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.deepEqual(body.droppedCardFields, ['character_book', 'nickname', 'group_only_greetings']);

  const warning = body.warnings.find(w => w.type === 'card_fields_dropped');
  assert.ok(warning, 'expected card_fields_dropped warning in response');
  assert.deepEqual(warning.droppedFields, ['character_book', 'nickname', 'group_only_greetings']);
  assert.equal(
    warning.message,
    'These character card fields were not imported: Embedded world book (character_book), Nickname (nickname), Group-only greetings (group_only_greetings).',
  );
  assert.equal(warning.message.includes('、'), false, 'English warning must use comma separator, not Chinese pause mark');
  assert.equal(listAvatarFiles(avatarsDir).length, 1);
});
