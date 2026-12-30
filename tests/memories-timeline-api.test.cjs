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

function requireFreshWithMocks(modulePath, mocks) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve(modulePath);
    delete require.cache[resolved];
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

function jsonResponseMock() {
  return {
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
  };
}

function requestFor(url) {
  return { nextUrl: new URL(url) };
}

function createDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE memories (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL,
      category TEXT NOT NULL,
      content TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.8,
      tags TEXT NOT NULL DEFAULT '[]',
      source_msg_ids TEXT NOT NULL DEFAULT '[]',
      memory_kind TEXT NOT NULL DEFAULT 'general',
      importance REAL NOT NULL DEFAULT 0.5,
      emotional_weight REAL NOT NULL DEFAULT 0.0,
      status TEXT NOT NULL DEFAULT 'active',
      pinned INTEGER NOT NULL DEFAULT 0,
      last_used_at TEXT,
      usage_count INTEGER NOT NULL DEFAULT 0,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  return db;
}

function insertMemory(db, overrides = {}) {
  const memory = {
    id: 'mem-1',
    character_id: 'char-a',
    category: '话题历史',
    content: '默认记忆',
    confidence: 0.8,
    tags: [],
    source_msg_ids: [],
    memory_kind: 'general',
    importance: 0.5,
    emotional_weight: 0.2,
    status: 'active',
    pinned: false,
    last_used_at: null,
    usage_count: 0,
    metadata: {},
    created_at: '2026-06-02T09:00:00.000Z',
    updated_at: '2026-06-02T09:00:00.000Z',
    ...overrides,
  };

  db.prepare(`
    INSERT INTO memories (
      id, character_id, category, content, confidence, tags, source_msg_ids,
      memory_kind, importance, emotional_weight, status, pinned, last_used_at,
      usage_count, metadata, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    memory.id,
    memory.character_id,
    memory.category,
    memory.content,
    memory.confidence,
    JSON.stringify(memory.tags),
    JSON.stringify(memory.source_msg_ids),
    memory.memory_kind,
    memory.importance,
    memory.emotional_weight,
    memory.status,
    memory.pinned ? 1 : 0,
    memory.last_used_at,
    memory.usage_count,
    JSON.stringify(memory.metadata),
    memory.created_at,
    memory.updated_at,
  );
}

test('GET /api/memories filters by memory_kind, min_emotional_weight, pinned, and sorts by emotional_weight desc', async () => {
  const db = createDb();
  try {
    insertMemory(db, {
      id: 'rel-high',
      memory_kind: 'relationship_event',
      emotional_weight: 0.9,
      pinned: true,
      created_at: '2026-06-01T10:00:00.000Z',
    });
    insertMemory(db, {
      id: 'promise-mid',
      memory_kind: 'character_promise',
      emotional_weight: 0.65,
      pinned: false,
      created_at: '2026-06-02T10:00:00.000Z',
    });
    insertMemory(db, {
      id: 'thread-low',
      memory_kind: 'open_thread',
      emotional_weight: 0.3,
      pinned: false,
      created_at: '2026-06-03T10:00:00.000Z',
    });
    insertMemory(db, {
      id: 'general-pinned',
      memory_kind: 'general',
      emotional_weight: 0.1,
      pinned: true,
      created_at: '2026-06-04T10:00:00.000Z',
    });

    const route = requireFreshWithMocks('../src/app/api/memories/route.ts', {
      'next/server': jsonResponseMock(),
      '@/lib/db': { getDb: () => db },
    });

    // Comma-separated memory_kind
    const kindRes = await route.GET(requestFor(
      'http://test.local/api/memories?character_id=char-a&memory_kind=character_promise,open_thread',
    ));
    assert.equal(kindRes.status, 200);
    assert.deepEqual((await kindRes.json()).map(m => m.id), ['thread-low', 'promise-mid']);

    // min_emotional_weight
    const weightRes = await route.GET(requestFor(
      'http://test.local/api/memories?character_id=char-a&min_emotional_weight=0.6',
    ));
    assert.equal(weightRes.status, 200);
    assert.deepEqual((await weightRes.json()).map(m => m.id), ['promise-mid', 'rel-high']);

    // pinned=1 and pinned=0
    const pinnedRes = await route.GET(requestFor(
      'http://test.local/api/memories?character_id=char-a&pinned=1',
    ));
    assert.equal(pinnedRes.status, 200);
    assert.deepEqual((await pinnedRes.json()).map(m => m.id), ['general-pinned', 'rel-high']);

    const unpinnedRes = await route.GET(requestFor(
      'http://test.local/api/memories?character_id=char-a&pinned=0',
    ));
    assert.equal(unpinnedRes.status, 200);
    assert.deepEqual((await unpinnedRes.json()).map(m => m.id), ['thread-low', 'promise-mid']);

    // sort=emotional_weight desc
    const sortedRes = await route.GET(requestFor(
      'http://test.local/api/memories?character_id=char-a&sort=emotional_weight',
    ));
    assert.equal(sortedRes.status, 200);
    assert.deepEqual(
      (await sortedRes.json()).map(m => m.id),
      ['rel-high', 'promise-mid', 'thread-low', 'general-pinned'],
    );

    // Invalid filters rejected safely with 400
    for (const badUrl of [
      'http://test.local/api/memories?character_id=char-a&memory_kind=not_a_kind',
      'http://test.local/api/memories?character_id=char-a&memory_kind=relationship_event,bogus',
      'http://test.local/api/memories?character_id=char-a&min_emotional_weight=-0.1',
      'http://test.local/api/memories?character_id=char-a&min_emotional_weight=1.5',
      'http://test.local/api/memories?character_id=char-a&min_emotional_weight=abc',
      'http://test.local/api/memories?character_id=char-a&pinned=yes',
    ]) {
      const badRes = await route.GET(requestFor(badUrl));
      assert.equal(badRes.status, 400, `Expected 400 for ${badUrl}`);
    }
  } finally {
    db.close();
  }
});

test('GET /api/memories/[id] enforces character_id ownership and returns character-scoped ordered source excerpts', async () => {
  const db = createDb();
  try {
    db.prepare('INSERT INTO conversations (id, character_id) VALUES (?, ?)').run('conv-a', 'char-a');
    db.prepare('INSERT INTO conversations (id, character_id) VALUES (?, ?)').run('conv-b', 'char-b');
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('msg-1', 'conv-a', 'user', '我们周末一起去海边吧', '2026-06-01T12:00:00.000Z');
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('msg-2', 'conv-a', 'assistant', '好呀，我答应你周六带相机去！', '2026-06-01T12:01:00.000Z');
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('msg-other-char', 'conv-b', 'user', '别的角色的私密消息', '2026-06-01T12:02:00.000Z');

    insertMemory(db, {
      id: 'mem-promise',
      character_id: 'char-a',
      memory_kind: 'character_promise',
      emotional_weight: 0.85,
      content: '角色答应周六带相机一起去海边',
      source_msg_ids: ['msg-2', 'msg-other-char', 'msg-1', 'msg-deleted'],
    });

    const route = requireFreshWithMocks('../src/app/api/memories/[id]/route.ts', {
      'next/server': jsonResponseMock(),
      '@/lib/db': { getDb: () => db },
    });

    // Missing character_id -> 400
    const missingChar = await route.GET(
      requestFor('http://test.local/api/memories/mem-promise?include_sources=1'),
      { params: Promise.resolve({ id: 'mem-promise' }) },
    );
    assert.equal(missingChar.status, 400);

    // Not found -> 404
    const notFound = await route.GET(
      requestFor('http://test.local/api/memories/no-such-id?character_id=char-a&include_sources=1'),
      { params: Promise.resolve({ id: 'no-such-id' }) },
    );
    assert.equal(notFound.status, 404);

    // Mismatched character_id -> 403
    const forbidden = await route.GET(
      requestFor('http://test.local/api/memories/mem-promise?character_id=char-b&include_sources=1'),
      { params: Promise.resolve({ id: 'mem-promise' }) },
    );
    assert.equal(forbidden.status, 403);

    // Matching character_id + include_sources=1 -> ordered character-scoped messages only
    const okRes = await route.GET(
      requestFor('http://test.local/api/memories/mem-promise?character_id=char-a&include_sources=1'),
      { params: Promise.resolve({ id: 'mem-promise' }) },
    );
    assert.equal(okRes.status, 200);
    const payload = await okRes.json();
    assert.equal(payload.id, 'mem-promise');
    assert.deepEqual(payload.sources.messages.map(m => m.id), ['msg-2', 'msg-1']);
    assert.equal(payload.sources.messages[0].role, 'assistant');
    assert.match(payload.sources.messages[0].excerpt, /带相机/);
    assert.equal(payload.sources.messages[1].role, 'user');
    assert.match(payload.sources.messages[1].excerpt, /海边/);
  } finally {
    db.close();
  }
});
