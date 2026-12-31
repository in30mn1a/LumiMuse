const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const Database = require('better-sqlite3');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;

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
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

function createTestDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE characters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      avatar_url TEXT DEFAULT ''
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
      content TEXT DEFAULT '',
      metadata TEXT DEFAULT '{}',
      created_at TEXT NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0
    );
  `);
  return db;
}

function seedTestDb(db) {
  db.prepare('INSERT INTO characters (id, name) VALUES (?, ?)').run('char-alice', 'Alice');
  db.prepare('INSERT INTO characters (id, name) VALUES (?, ?)').run('char-bob', 'Bob');

  db.prepare('INSERT INTO conversations (id, character_id, title) VALUES (?, ?, ?)').run('conv-1', 'char-alice', 'Starry Night Chat');
  db.prepare('INSERT INTO conversations (id, character_id, title) VALUES (?, ?, ?)').run('conv-2', 'char-alice', 'Morning Coffee');
  db.prepare('INSERT INTO conversations (id, character_id, title) VALUES (?, ?, ?)').run('conv-3', 'char-bob', 'Cyberpunk Alley');

  const insertMsg = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, metadata, created_at, seq)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  insertMsg.run(
    'msg-1',
    'conv-1',
    'assistant',
    'Here is a starry portrait.',
    JSON.stringify({
      generatedImages: [
        {
          id: 'img-1',
          url: '/api/files/generated/starry-1.png',
          prompt: 'portrait under starry night sky, oil painting',
          versions: [
            { id: 'v-1a', url: '/api/files/generated/starry-1.png', prompt: 'portrait under starry night sky, oil painting' },
            { id: 'v-1b', url: '/api/files/generated/starry-2.png', prompt: 'golden crescent moon portrait, watercolor' },
          ],
          activeVersion: 0,
        },
      ],
    }),
    '2026-03-01T10:00:00.000Z',
    1,
  );

  // Duplicate reference to starry-1.png in another conversation (should deduplicate by url)
  insertMsg.run(
    'msg-2',
    'conv-2',
    'assistant',
    'Reused starry portrait.',
    JSON.stringify({
      generatedImages: [
        {
          id: 'img-2',
          url: '/api/files/generated/starry-1.png',
          prompt: 'portrait under starry night sky, oil painting',
        },
      ],
    }),
    '2026-03-05 08:30:00',
    1,
  );

  insertMsg.run(
    'msg-3',
    'conv-3',
    'assistant',
    'Neon rain scene.',
    JSON.stringify({
      generatedImages: [
        {
          id: 'img-3',
          url: '/api/files/generated/neon-rain.png',
          prompt: 'cyberpunk neon rain street, cinematic lighting',
        },
      ],
    }),
    '2026-03-10T15:00:00.000Z',
    1,
  );

  // User message should be ignored
  insertMsg.run(
    'msg-user',
    'conv-3',
    'user',
    'Draw neon rain',
    JSON.stringify({
      generatedImages: [
        { id: 'img-user', url: '/api/files/generated/ignored.png', prompt: 'should not appear' },
      ],
    }),
    '2026-03-11T00:00:00.000Z',
    2,
  );
}

function loadRoute(db, deletedAssetSpy) {
  const mocks = {
    'next/server': {
      NextResponse: {
        json(body, init = {}) {
          return {
            status: init.status ?? 200,
            body,
            async json() {
              return body;
            },
          };
        },
      },
    },
    '@/lib/db': { getDb: () => db },
    '@/lib/local-asset-store': {
      deleteUnreferencedLocalAssets: async (_db, urls) => {
        const list = [...urls];
        if (deletedAssetSpy) deletedAssetSpy.push(...list);
        return list;
      },
    },
  };

  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve('../src/app/api/images/route.ts');
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    Module._load = originalLoad;
  }
}

function makeGetRequest(url) {
  return { nextUrl: new URL(url) };
}

function makeDeleteRequest(body) {
  return {
    async json() {
      return body;
    },
  };
}

test.after(() => {
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
});

test('GET /api/images returns cross-character deduplicated images enriched with characterId and characterName', async () => {
  const db = createTestDb();
  seedTestDb(db);
  const { GET } = loadRoute(db);

  const res = await GET(makeGetRequest('http://localhost/api/images'));
  assert.equal(res.status, 200);
  assert.equal(res.body.total, 3);
  assert.equal(res.body.page, 1);
  assert.equal(res.body.pageSize, 24);
  assert.equal(res.body.totalPages, 1);
  assert.equal(res.body.hasMore, false);

  assert.deepEqual(
    res.body.items.map(i => ({ url: i.url, characterId: i.characterId, characterName: i.characterName, refCount: i.referenceCount })),
    [
      { url: '/api/files/generated/neon-rain.png', characterId: 'char-bob', characterName: 'Bob', refCount: 1 },
      { url: '/api/files/generated/starry-1.png', characterId: 'char-alice', characterName: 'Alice', refCount: 2 },
      { url: '/api/files/generated/starry-2.png', characterId: 'char-alice', characterName: 'Alice', refCount: 1 },
    ],
  );
  db.close();
});

test('GET /api/images supports characterId, q (prompt + conversationTitle), from/to date range, and pagination', async () => {
  const db = createTestDb();
  seedTestDb(db);
  const { GET } = loadRoute(db);

  // Filter by characterId
  const byChar = await GET(makeGetRequest('http://localhost/api/images?characterId=char-bob'));
  assert.equal(byChar.body.total, 1);
  assert.equal(byChar.body.items[0].url, '/api/files/generated/neon-rain.png');

  // Filter by q matching prompt text (case-insensitive)
  const byPrompt = await GET(makeGetRequest('http://localhost/api/images?q=WATERCOLOR'));
  assert.equal(byPrompt.body.total, 1);
  assert.equal(byPrompt.body.items[0].url, '/api/files/generated/starry-2.png');

  // Filter by q matching conversationTitle
  const byTitle = await GET(makeGetRequest('http://localhost/api/images?q=morning+coffee'));
  assert.equal(byTitle.body.total, 1);
  assert.equal(byTitle.body.items[0].url, '/api/files/generated/starry-1.png');

  // Filter by date range (from/to YYYY-MM-DD inclusive)
  const byDate = await GET(makeGetRequest('http://localhost/api/images?from=2026-03-04&to=2026-03-06'));
  assert.equal(byDate.body.total, 1);
  assert.equal(byDate.body.items[0].url, '/api/files/generated/starry-1.png');

  // Pagination
  const page1 = await GET(makeGetRequest('http://localhost/api/images?page=1&pageSize=2'));
  assert.equal(page1.body.total, 3);
  assert.equal(page1.body.totalPages, 2);
  assert.equal(page1.body.hasMore, true);
  assert.equal(page1.body.items.length, 2);

  const page2 = await GET(makeGetRequest('http://localhost/api/images?page=2&pageSize=2'));
  assert.equal(page2.body.hasMore, false);
  assert.equal(page2.body.items.length, 1);
  assert.equal(page2.body.items[0].url, '/api/files/generated/starry-2.png');

  db.close();
});

test('DELETE /api/images removes references across characters and cleans up unreferenced local assets', async () => {
  const db = createTestDb();
  seedTestDb(db);
  const deletedAssets = [];
  const { GET, DELETE } = loadRoute(db, deletedAssets);

  // Empty items -> 400
  const badRes = await DELETE(makeDeleteRequest({ items: [] }));
  assert.equal(badRes.status, 400);

  // Delete images from both Alice and Bob in one call
  const delRes = await DELETE(makeDeleteRequest({
    items: [
      { url: '/api/files/generated/starry-1.png' },
      { url: '/api/files/generated/neon-rain.png' },
    ],
  }));
  assert.equal(delRes.status, 200);
  assert.equal(delRes.body.ok, true);
  assert.equal(delRes.body.deletedCount, 3); // starry-1 referenced in 2 messages + neon-rain in 1
  assert.deepEqual(deletedAssets.sort(), [
    '/api/files/generated/neon-rain.png',
    '/api/files/generated/starry-1.png',
  ]);

  // Only starry-2 should remain
  const after = await GET(makeGetRequest('http://localhost/api/images'));
  assert.equal(after.body.total, 1);
  assert.equal(after.body.items[0].url, '/api/files/generated/starry-2.png');

  db.close();
});
