const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');
const { createRouteAssets } = require('./helpers/route-assets.cjs');

registerTsLoader();

const originalLoad = Module._load;

function jsonRequest(body) {
  return new Request('http://localhost/api/characters/char-a/images', {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function loadRoute(db, assets) {
  const mocks = {
    'next/server': {
      NextResponse: {
        json: (body, init) => Response.json(body, init),
      },
    },
    '@/lib/db': { getDb: () => db },
    ...(assets ? { '@/lib/local-asset-store': assets.store } : {}),
  };

  const routePath = require.resolve('../src/app/api/characters/[id]/images/route.ts');
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.hasOwn(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[routePath];
    return require(routePath);
  } finally {
    Module._load = originalLoad;
    delete require.cache[routePath];
  }
}

function createDb(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE characters (
      id TEXT PRIMARY KEY,
      avatar_url TEXT
    );
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL,
      title TEXT NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      seq INTEGER NOT NULL,
      metadata TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE agent_messages (
      session_id TEXT,
      attachments_json TEXT
    );
  `);
  return db;
}

test('GET /api/characters/[id]/images filters by character and role, orders reverse chronologically, and deduplicates URLs', async t => {
  const db = createDb(t);

  db.prepare('INSERT INTO characters (id, avatar_url) VALUES (?, NULL), (?, NULL)')
    .run('char-a', 'char-b');
  db.prepare('INSERT INTO conversations (id, character_id, title) VALUES (?, ?, ?)')
    .run('conv-a1', 'char-a', 'Rainy Evening');
  db.prepare('INSERT INTO conversations (id, character_id, title) VALUES (?, ?, ?)')
    .run('conv-a2', 'char-a', 'Morning Cafe');
  db.prepare('INSERT INTO conversations (id, character_id, title) VALUES (?, ?, ?)')
    .run('conv-b1', 'char-b', 'Other Character Chat');

  const insertMessage = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, created_at, seq, metadata)
    VALUES (?, ?, ?, '', ?, ?, ?)
  `);

  // Older assistant message in conv-a1 with shared URL and unique older URL
  insertMessage.run(
    'msg-a1-old',
    'conv-a1',
    'assistant',
    '2026-08-01T10:00:00.000Z',
    1,
    JSON.stringify({
      generatedImages: [
        {
          id: 'img-old-shared',
          url: '/api/files/generated/shared.png',
          prompt: 'shared older prompt',
        },
        {
          id: 'img-old-unique',
          url: '/api/files/generated/old-only.png',
          prompt: 'old unique prompt',
        },
      ],
    }),
  );

  // User message for char-a containing generatedImages must be excluded
  insertMessage.run(
    'msg-a1-user',
    'conv-a1',
    'user',
    '2026-08-03T12:00:00.000Z',
    2,
    JSON.stringify({
      generatedImages: [
        {
          id: 'img-user',
          url: '/api/files/generated/user-ignored.png',
          prompt: 'should not appear',
        },
      ],
    }),
  );

  // Same timestamp as msg-a2-newer-seq, lower seq -> should appear after seq 2
  insertMessage.run(
    'msg-a2-first-seq',
    'conv-a2',
    'assistant',
    '2026-08-02T10:00:00.000Z',
    1,
    JSON.stringify({
      generatedImages: [
        {
          id: 'img-seq1',
          url: '/api/files/generated/seq1.png',
          prompt: 'seq 1 prompt',
        },
      ],
    }),
  );

  // Newer assistant message in conv-a2 (same created_at, higher seq) with versions and duplicate shared URL
  insertMessage.run(
    'msg-a2-second-seq',
    'conv-a2',
    'assistant',
    '2026-08-02T10:00:00.000Z',
    2,
    JSON.stringify({
      generatedImages: [
        {
          id: 'img-multi',
          url: '/api/files/generated/newest-v2.png',
          prompt: 'newest v2',
          activeVersion: 1,
          versions: [
            { id: 'ver-1', url: '/api/files/generated/shared.png', prompt: 'shared newer prompt' },
            { id: 'ver-2', url: '/api/files/generated/newest-v2.png', prompt: 'newest v2' },
          ],
        },
      ],
    }),
  );

  // Other character's assistant message must be excluded
  insertMessage.run(
    'msg-b1',
    'conv-b1',
    'assistant',
    '2026-08-04T10:00:00.000Z',
    1,
    JSON.stringify({
      generatedImages: [
        {
          id: 'img-other-char',
          url: '/api/files/generated/other-char.png',
          prompt: 'other character prompt',
        },
      ],
    }),
  );

  const route = loadRoute(db);
  const response = await route.GET(
    new Request('http://localhost/api/characters/char-a/images?page=1&pageSize=12'),
    { params: Promise.resolve({ id: 'char-a' }) },
  );
  const payload = await response.json();
  const items = payload.items;

  assert.equal(response.status, 200);
  assert.equal(payload.total, 4);
  assert.equal(payload.page, 1);
  assert.equal(payload.pageSize, 12);
  assert.equal(payload.totalPages, 1);
  assert.equal(payload.hasMore, false);
  assert.deepEqual(
    items.map(item => item.url),
    [
      '/api/files/generated/shared.png',
      '/api/files/generated/newest-v2.png',
      '/api/files/generated/seq1.png',
      '/api/files/generated/old-only.png',
    ],
  );

  // Deduplicated shared URL keeps newest reference metadata first and records both references
  const shared = items[0];
  assert.equal(shared.messageId, 'msg-a2-second-seq');
  assert.equal(shared.conversationId, 'conv-a2');
  assert.equal(shared.conversationTitle, 'Morning Cafe');
  assert.equal(shared.imageId, 'img-multi');
  assert.equal(shared.versionId, 'ver-1');
  assert.equal(shared.prompt, 'shared newer prompt');
  assert.equal(shared.referenceCount, 2);
  assert.deepEqual(
    shared.references.map(ref => ({
      messageId: ref.messageId,
      imageId: ref.imageId,
      versionId: ref.versionId,
    })),
    [
      { messageId: 'msg-a2-second-seq', imageId: 'img-multi', versionId: 'ver-1' },
      { messageId: 'msg-a1-old', imageId: 'img-old-shared', versionId: 'img-old-shared' },
    ],
  );

  // Verify SQLite-backed pagination with pageSize=2
  const page1Res = await route.GET(
    new Request('http://localhost/api/characters/char-a/images?page=1&pageSize=2'),
    { params: Promise.resolve({ id: 'char-a' }) },
  );
  const page1 = await page1Res.json();
  assert.equal(page1.total, 4);
  assert.equal(page1.page, 1);
  assert.equal(page1.pageSize, 2);
  assert.equal(page1.totalPages, 2);
  assert.equal(page1.hasMore, true);
  assert.deepEqual(page1.items.map(item => item.url), [
    '/api/files/generated/shared.png',
    '/api/files/generated/newest-v2.png',
  ]);

  const page2Res = await route.GET(
    new Request('http://localhost/api/characters/char-a/images?page=2&pageSize=2'),
    { params: Promise.resolve({ id: 'char-a' }) },
  );
  const page2 = await page2Res.json();
  assert.equal(page2.total, 4);
  assert.equal(page2.page, 2);
  assert.equal(page2.totalPages, 2);
  assert.equal(page2.hasMore, false);
  assert.deepEqual(page2.items.map(item => item.url), [
    '/api/files/generated/seq1.png',
    '/api/files/generated/old-only.png',
  ]);
});

test('DELETE /api/characters/[id]/images returns 400 when items are missing or empty', async t => {
  const db = createDb(t);
  const route = loadRoute(db);

  for (const body of [{ items: [] }, {}, { items: ['invalid', null, 42] }]) {
    const response = await route.DELETE(jsonRequest(body), {
      params: Promise.resolve({ id: 'char-a' }),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: '缺少待删除图片' });
  }
});

test('DELETE /api/characters/[id]/images targeted removal enforces character scope, skips incomplete targets, updates metadata, and deletes only unreferenced files', async t => {
  const db = createDb(t);
  const assets = createRouteAssets(t, db, [
    'unique-v1.png',
    'kept-v2.png',
    'shared-file.png',
    'sole-image.png',
    'other-char.png',
  ]);

  db.prepare('INSERT INTO characters (id, avatar_url) VALUES (?, NULL), (?, NULL)')
    .run('char-a', 'char-b');
  db.prepare('INSERT INTO conversations (id, character_id, title) VALUES (?, ?, ?)')
    .run('conv-a', 'char-a', 'Chat A');
  db.prepare('INSERT INTO conversations (id, character_id, title) VALUES (?, ?, ?)')
    .run('conv-b', 'char-b', 'Chat B');

  const insertMessage = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, created_at, seq, metadata)
    VALUES (?, ?, 'assistant', '', ?, ?, ?)
  `);

  // Message 1 (char-a): multi-version image + shared image
  insertMessage.run(
    'msg-a1',
    'conv-a',
    '2026-08-01T10:00:00.000Z',
    1,
    JSON.stringify({
      generatedImages: [
        {
          id: 'img-versions',
          url: '/api/files/generated/unique-v1.png',
          prompt: 'v1 prompt',
          activeVersion: 0,
          versions: [
            { id: 'v1', url: '/api/files/generated/unique-v1.png', prompt: 'v1 prompt' },
            { id: 'v2', url: '/api/files/generated/kept-v2.png', prompt: 'v2 prompt' },
          ],
        },
        {
          id: 'img-shared',
          url: '/api/files/generated/shared-file.png',
          prompt: 'shared prompt',
          versions: [
            { id: 'v-shared', url: '/api/files/generated/shared-file.png', prompt: 'shared prompt' },
          ],
        },
      ],
    }),
  );

  // Message 2 (char-a): sole image + inlineImagePrompt, which should both be cleared when deleted
  insertMessage.run(
    'msg-a2',
    'conv-a',
    '2026-08-01T11:00:00.000Z',
    2,
    JSON.stringify({
      inlineImagePrompt: 'cached inline prompt',
      generatedImages: [
        {
          id: 'img-sole',
          url: '/api/files/generated/sole-image.png',
          prompt: 'sole prompt',
          versions: [
            { id: 'v-sole', url: '/api/files/generated/sole-image.png', prompt: 'sole prompt' },
          ],
        },
      ],
    }),
  );

  // Message 3 (char-b): references both other-char.png and shared-file.png
  const charBMetadata = {
    generatedImages: [
      {
        id: 'img-b',
        url: '/api/files/generated/other-char.png',
        prompt: 'other char prompt',
        versions: [
          { id: 'v-b', url: '/api/files/generated/other-char.png', prompt: 'other char prompt' },
        ],
      },
      {
        id: 'img-b-shared',
        url: '/api/files/generated/shared-file.png',
        prompt: 'still referenced by char-b',
        versions: [
          { id: 'v-b-shared', url: '/api/files/generated/shared-file.png', prompt: 'still referenced by char-b' },
        ],
      },
    ],
  };
  insertMessage.run(
    'msg-b1',
    'conv-b',
    '2026-08-01T12:00:00.000Z',
    1,
    JSON.stringify(charBMetadata),
  );

  const route = loadRoute(db, assets);
  const response = await route.DELETE(
    jsonRequest({
      items: [
        // Incomplete targets must be skipped
        { messageId: 'msg-a1', imageId: 'img-versions' },
        { messageId: 'msg-a1', versionId: 'v2' },
        { imageId: 'img-versions', versionId: 'v2' },
        // Cross-character target must be ignored
        { messageId: 'msg-b1', imageId: 'img-b', versionId: 'v-b' },
        // Non-matching version on valid message must be a no-op
        { messageId: 'msg-a1', imageId: 'img-versions', versionId: 'v-missing' },
        // Valid targets on msg-a1 (two targets grouped for the same message)
        { messageId: 'msg-a1', imageId: 'img-versions', versionId: 'v1' },
        { messageId: 'msg-a1', imageId: 'img-shared', versionId: 'v-shared' },
        // Valid target on msg-a2 removing its only image
        { messageId: 'msg-a2', imageId: 'img-sole', versionId: 'v-sole' },
      ],
    }),
    { params: Promise.resolve({ id: 'char-a' }) },
  );

  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.deletedCount, 3);
  assert.deepEqual(
    [...payload.deletedUrls].sort(),
    [
      '/api/files/generated/sole-image.png',
      '/api/files/generated/unique-v1.png',
      '/generated/sole-image.png',
      '/generated/unique-v1.png',
    ],
  );

  // Unreferenced files are removed from disk; kept, shared, and other-character files remain
  assert.equal(assets.exists('unique-v1.png'), false);
  assert.equal(assets.exists('sole-image.png'), false);
  assert.equal(assets.exists('kept-v2.png'), true);
  assert.equal(assets.exists('shared-file.png'), true);
  assert.equal(assets.exists('other-char.png'), true);

  // msg-a1 retains only v2 as active version
  const msgA1Meta = JSON.parse(
    db.prepare('SELECT metadata FROM messages WHERE id = ?').get('msg-a1').metadata,
  );
  assert.deepEqual(msgA1Meta.generatedImages, [
    {
      id: 'img-versions',
      url: '/api/files/generated/kept-v2.png',
      prompt: 'v2 prompt',
      activeVersion: 0,
      versions: [
        { id: 'v2', url: '/api/files/generated/kept-v2.png', prompt: 'v2 prompt' },
      ],
    },
  ]);

  // msg-a2 clears generatedImages and inlineImagePrompt once empty
  const msgA2Meta = JSON.parse(
    db.prepare('SELECT metadata FROM messages WHERE id = ?').get('msg-a2').metadata,
  );
  assert.deepEqual(msgA2Meta, {});

  // msg-b1 is completely untouched
  const msgB1Meta = JSON.parse(
    db.prepare('SELECT metadata FROM messages WHERE id = ?').get('msg-b1').metadata,
  );
  assert.deepEqual(msgB1Meta, charBMetadata);
});
