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
  return {
    nextUrl: new URL(url),
  };
}

function jsonRequest(body, url = 'http://test.local/api/memories') {
  return {
    nextUrl: new URL(url),
    async json() {
      return body;
    },
  };
}

function invalidJsonRequest(url = 'http://test.local/api/memories') {
  return {
    nextUrl: new URL(url),
    async json() {
      throw new SyntaxError('Unexpected token');
    },
  };
}

function failIfCalled(name) {
  return () => {
    throw new Error(`${name} should not be called`);
  };
}

async function withSilencedConsoleError(callback) {
  const originalError = console.error;
  console.error = () => {};
  try {
    return await callback();
  } finally {
    console.error = originalError;
  }
}

function createMemoryDb() {
  const db = new Database(':memory:');
  db.exec(`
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
    id: 'mem-default',
    character_id: 'char-a',
    category: '话题历史',
    content: '默认记忆',
    confidence: 0.8,
    tags: [],
    source_msg_ids: [],
    memory_kind: 'general',
    importance: 0.5,
    emotional_weight: 0,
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

function listMemoryIds(db) {
  return db.prepare('SELECT id FROM memories ORDER BY id ASC').all().map(row => row.id);
}

function makeSqliteError(message, code = 'SQLITE_ERROR') {
  const error = new Error(message);
  error.name = 'SqliteError';
  error.code = code;
  return error;
}

// ============================================================================
// /api/memories DELETE payload validation
// ============================================================================

test('/api/memories DELETE rejects invalid JSON and non-object bodies without touching db', async () => {
  const route = requireFreshWithMocks('../src/app/api/memories/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: failIfCalled('getDb') },
  });

  const invalidJson = await route.DELETE(invalidJsonRequest());
  assert.equal(invalidJson.status, 400);
  assert.deepEqual(await invalidJson.json(), { error: 'Invalid JSON body' });

  for (const body of [null, [], 'mem-1', 42]) {
    const response = await route.DELETE(jsonRequest(body));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'Body must be a JSON object' });
  }
});

test('/api/memories DELETE validates ids array, size limit, item types, and character_id type', async () => {
  const route = requireFreshWithMocks('../src/app/api/memories/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: failIfCalled('getDb') },
  });

  for (const body of [{}, { ids: 'mem-1' }, { ids: [] }]) {
    const response = await route.DELETE(jsonRequest(body));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'ids must be a non-empty array' });
  }

  const tooManyIds = Array.from({ length: 501 }, (_, index) => `mem-${index}`);
  const overLimitResponse = await route.DELETE(jsonRequest({ ids: tooManyIds }));
  assert.equal(overLimitResponse.status, 400);
  assert.deepEqual(await overLimitResponse.json(), { error: 'Too many ids (max 500)' });

  for (const badIds of [['mem-1', ''], ['mem-1', 123], [null]]) {
    const response = await route.DELETE(jsonRequest({ ids: badIds }));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'Each id must be a non-empty string' });
  }

  for (const badCharId of [123, null, {}, []]) {
    const response = await route.DELETE(jsonRequest({ ids: ['mem-1'], character_id: badCharId }));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'character_id must be a string' });
  }
});

test('/api/memories DELETE accepts exactly 500 ids and deletes matching rows', async t => {
  const db = createMemoryDb();
  t.after(() => db.close());

  const ids = Array.from({ length: 500 }, (_, index) => `mem-${String(index).padStart(3, '0')}`);
  for (const id of ids) {
    insertMemory(db, { id, character_id: 'char-a' });
  }
  insertMemory(db, { id: 'mem-keep', character_id: 'char-a' });

  const route = requireFreshWithMocks('../src/app/api/memories/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
  });

  const response = await route.DELETE(jsonRequest({ ids, character_id: 'char-a' }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, deleted: 500 });
  assert.deepEqual(listMemoryIds(db), ['mem-keep']);
});

// ============================================================================
// /api/memories DELETE ownership & archive-summary guards
// ============================================================================

test('/api/memories DELETE returns 403 and leaves rows untouched when body or query character_id mismatches', async t => {
  const db = createMemoryDb();
  t.after(() => db.close());

  insertMemory(db, { id: 'mem-a1', character_id: 'char-a' });
  insertMemory(db, { id: 'mem-b1', character_id: 'char-b' });

  const route = requireFreshWithMocks('../src/app/api/memories/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
  });

  // Body character_id mismatch (mixed batch containing another character's memory)
  const bodyMismatch = await route.DELETE(jsonRequest({
    ids: ['mem-a1', 'mem-b1'],
    character_id: 'char-a',
  }));
  assert.equal(bodyMismatch.status, 403);
  assert.deepEqual(await bodyMismatch.json(), { error: 'Forbidden' });
  assert.deepEqual(listMemoryIds(db), ['mem-a1', 'mem-b1']);

  // Query character_id mismatch
  const queryMismatch = await route.DELETE(jsonRequest(
    { ids: ['mem-a1'] },
    'http://test.local/api/memories?character_id=char-b',
  ));
  assert.equal(queryMismatch.status, 403);
  assert.deepEqual(await queryMismatch.json(), { error: 'Forbidden' });
  assert.deepEqual(listMemoryIds(db), ['mem-a1', 'mem-b1']);
});

test('/api/memories DELETE gives query character_id precedence over body character_id', async t => {
  const db = createMemoryDb();
  t.after(() => db.close());

  insertMemory(db, { id: 'mem-a1', character_id: 'char-a' });

  const route = requireFreshWithMocks('../src/app/api/memories/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
  });

  // Mismatched query overrides matching body -> 403, row untouched
  const queryOverridesToReject = await route.DELETE(jsonRequest(
    { ids: ['mem-a1'], character_id: 'char-a' },
    'http://test.local/api/memories?character_id=char-b',
  ));
  assert.equal(queryOverridesToReject.status, 403);
  assert.deepEqual(await queryOverridesToReject.json(), { error: 'Forbidden' });
  assert.deepEqual(listMemoryIds(db), ['mem-a1']);

  // Matching query overrides mismatched body -> 200, row deleted
  const queryOverridesToAllow = await route.DELETE(jsonRequest(
    { ids: ['mem-a1'], character_id: 'char-b' },
    'http://test.local/api/memories?character_id=char-a',
  ));
  assert.equal(queryOverridesToAllow.status, 200);
  assert.deepEqual(await queryOverridesToAllow.json(), { ok: true, deleted: 1 });
  assert.deepEqual(listMemoryIds(db), []);
});

test('/api/memories DELETE returns 409 with summaryIds for active archive summaries and leaves all rows untouched', async t => {
  const db = createMemoryDb();
  t.after(() => db.close());

  insertMemory(db, {
    id: 'sum-active-1',
    character_id: 'char-a',
    status: 'active',
    metadata: { archiveRole: 'summary' },
  });
  insertMemory(db, {
    id: 'sum-active-2',
    character_id: 'char-a',
    status: 'active',
    metadata: { archiveRole: 'summary' },
  });
  insertMemory(db, {
    id: 'mem-normal',
    character_id: 'char-a',
    status: 'active',
  });

  const route = requireFreshWithMocks('../src/app/api/memories/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
  });

  const response = await route.DELETE(jsonRequest({
    ids: ['mem-normal', 'sum-active-1', 'sum-active-2'],
    character_id: 'char-a',
  }));
  const payload = await response.json();

  assert.equal(response.status, 409);
  assert.equal(payload.error, 'Cannot delete an active archive summary; undo its archive batch first');
  assert.deepEqual([...payload.summaryIds].sort(), ['sum-active-1', 'sum-active-2']);
  assert.deepEqual(listMemoryIds(db), ['mem-normal', 'sum-active-1', 'sum-active-2']);
});

test('/api/memories DELETE allows deleting archived archive summaries and regular memories in a batch', async t => {
  const db = createMemoryDb();
  t.after(() => db.close());

  insertMemory(db, {
    id: 'sum-archived',
    character_id: 'char-a',
    status: 'archived',
    metadata: { archiveRole: 'summary' },
  });
  insertMemory(db, {
    id: 'mem-regular',
    character_id: 'char-a',
    status: 'active',
  });
  insertMemory(db, {
    id: 'mem-untouched',
    character_id: 'char-a',
    status: 'active',
  });

  const route = requireFreshWithMocks('../src/app/api/memories/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
  });

  const response = await route.DELETE(jsonRequest({
    ids: ['sum-archived', 'mem-regular'],
    character_id: 'char-a',
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, deleted: 2 });
  assert.deepEqual(listMemoryIds(db), ['mem-untouched']);
});

// ============================================================================
// /api/memories POST validation errors
// ============================================================================

test('/api/memories POST returns 400 for invalid JSON and schema errors without writing to db', async t => {
  const db = createMemoryDb();
  t.after(() => db.close());

  const route = requireFreshWithMocks('../src/app/api/memories/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
  });

  const invalidJsonResponse = await route.POST(invalidJsonRequest());
  assert.equal(invalidJsonResponse.status, 400);
  assert.deepEqual(await invalidJsonResponse.json(), { error: 'Invalid JSON body' });

  const invalidSchemaResponse = await route.POST(jsonRequest({
    character_id: '',
    content: '',
    importance: 2,
  }));
  const payload = await invalidSchemaResponse.json();
  assert.equal(invalidSchemaResponse.status, 400);
  assert.equal(payload.error, 'Invalid request body');
  assert.ok(Array.isArray(payload.fieldErrors.character_id) && payload.fieldErrors.character_id.length > 0);
  assert.ok(Array.isArray(payload.fieldErrors.category) && payload.fieldErrors.category.length > 0);
  assert.ok(Array.isArray(payload.fieldErrors.content) && payload.fieldErrors.content.length > 0);
  assert.ok(Array.isArray(payload.fieldErrors.importance) && payload.fieldErrors.importance.length > 0);
  assert.deepEqual(listMemoryIds(db), []);
});

// ============================================================================
// /api/memory-index GET error handling
// ============================================================================

test('/api/memory-index GET returns 200 emptyStatusResponse when tables are missing', async t => {
  const emptyDb = new Database(':memory:');
  t.after(() => emptyDb.close());

  const routeWithRealDb = requireFreshWithMocks('../src/app/api/memory-index/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => emptyDb },
  });

  const withCharResponse = await routeWithRealDb.GET(requestFor(
    'http://test.local/api/memory-index?character_id=%20char-1%20',
  ));
  assert.equal(withCharResponse.status, 200);
  assert.deepEqual(await withCharResponse.json(), {
    ok: false,
    character_id: 'char-1',
    total: 0,
    indexed: 0,
    ready: 0,
    pending: 0,
    queued: 0,
    processing: 0,
    failed: 0,
    embedding_rows: 0,
    other_target_ready: 0,
    target_provider: null,
    target_model: null,
    target_dimension: null,
    error: 'memory index tables are not ready',
  });

  // Also cover non-Error thrown value matching missing-table regex and omitted character_id
  const routeWithStringThrow = requireFreshWithMocks('../src/app/api/memory-index/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => ({}) },
    '@/lib/memory-index': {
      readMemoryIndexStatus() {
        throw 'no such table: memory_embeddings';
      },
      runMemoryIndexCommand: failIfCalled('runMemoryIndexCommand'),
    },
  });

  const withoutCharResponse = await routeWithStringThrow.GET(requestFor(
    'http://test.local/api/memory-index',
  ));
  assert.equal(withoutCharResponse.status, 200);
  const payload = await withoutCharResponse.json();
  assert.equal(payload.ok, false);
  assert.equal(payload.character_id, null);
  assert.equal(payload.error, 'memory index tables are not ready');
});

test('/api/memory-index GET redacts SqliteError and system errors on 500 while passing through plain Error', async () => {
  const sqliteRoute = requireFreshWithMocks('../src/app/api/memory-index/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => ({}) },
    '@/lib/memory-index': {
      readMemoryIndexStatus() {
        throw makeSqliteError('SQLITE_CORRUPT: /srv/data/lumimuse.db SELECT * FROM memory_embeddings', 'SQLITE_CORRUPT');
      },
      runMemoryIndexCommand: failIfCalled('runMemoryIndexCommand'),
    },
  });

  const sqliteResponse = await withSilencedConsoleError(() =>
    sqliteRoute.GET(requestFor('http://test.local/api/memory-index?character_id=char-1')),
  );
  assert.equal(sqliteResponse.status, 500);
  assert.deepEqual(await sqliteResponse.json(), {
    error: 'Failed to read memory index status',
    detail: 'internal error',
  });

  const plainErrorRoute = requireFreshWithMocks('../src/app/api/memory-index/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => ({}) },
    '@/lib/memory-index': {
      readMemoryIndexStatus() {
        throw new Error('embedding config invalid');
      },
      runMemoryIndexCommand: failIfCalled('runMemoryIndexCommand'),
    },
  });

  const plainResponse = await plainErrorRoute.GET(requestFor('http://test.local/api/memory-index'));
  assert.equal(plainResponse.status, 500);
  assert.deepEqual(await plainResponse.json(), {
    error: 'Failed to read memory index status',
    detail: 'embedding config invalid',
  });
});

// ============================================================================
// /api/memory-index POST validation, command result, 503, and 500 error handling
// ============================================================================

test('/api/memory-index POST rejects non-string and whitespace-only character_id in body or query', async () => {
  const route = requireFreshWithMocks('../src/app/api/memory-index/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: failIfCalled('getDb') },
    '@/lib/memory-index': {
      readMemoryIndexStatus: failIfCalled('readMemoryIndexStatus'),
      runMemoryIndexCommand: failIfCalled('runMemoryIndexCommand'),
    },
  });

  for (const badCharId of [123, null, {}, []]) {
    const response = await route.POST(jsonRequest(
      { action: 'rebuild', character_id: badCharId },
      'http://test.local/api/memory-index',
    ));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'character_id must be a string' });
  }

  for (const emptyBodyCharId of ['', '   ', '\t\n']) {
    const response = await route.POST(jsonRequest(
      { action: 'rebuild', character_id: emptyBodyCharId },
      'http://test.local/api/memory-index',
    ));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'character_id must not be empty' });
  }

  for (const queryUrl of [
    'http://test.local/api/memory-index?character_id=',
    'http://test.local/api/memory-index?character_id=%20%20%09',
  ]) {
    const response = await route.POST(jsonRequest({ action: 'rebuild' }, queryUrl));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'character_id must not be empty' });
  }

  // Even if body character_id is valid, whitespace-only query character_id is rejected
  const mixedEmptyQuery = await route.POST(jsonRequest(
    { action: 'rebuild', character_id: 'char-1' },
    'http://test.local/api/memory-index?character_id=%20%20',
  ));
  assert.equal(mixedEmptyQuery.status, 400);
  assert.deepEqual(await mixedEmptyQuery.json(), { error: 'character_id must not be empty' });
});

test('/api/memory-index POST returns 400 when runMemoryIndexCommand returns { ok: false }', async () => {
  const calls = [];
  const route = requireFreshWithMocks('../src/app/api/memory-index/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => ({ tag: 'mock-db' }) },
    '@/lib/memory-index': {
      readMemoryIndexStatus: failIfCalled('readMemoryIndexStatus'),
      runMemoryIndexCommand(db, action, characterId) {
        calls.push({ db, action, characterId });
        return { ok: false, queued: 0, error: 'embedding provider not configured' };
      },
    },
  });

  const response = await route.POST(jsonRequest(
    { action: '  rebuild  ', character_id: '  char-1  ' },
    'http://test.local/api/memory-index',
  ));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    ok: false,
    queued: 0,
    error: 'embedding provider not configured',
  });
  assert.deepEqual(calls, [{ db: { tag: 'mock-db' }, action: 'rebuild', characterId: 'char-1' }]);
});

test('/api/memory-index POST returns 503 on missing-table errors and redacted 500 on SqliteError', async () => {
  const missingTableRoute = requireFreshWithMocks('../src/app/api/memory-index/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => ({}) },
    '@/lib/memory-index': {
      readMemoryIndexStatus: failIfCalled('readMemoryIndexStatus'),
      runMemoryIndexCommand() {
        throw makeSqliteError('no such table: memories');
      },
    },
  });

  const missingResponse = await missingTableRoute.POST(jsonRequest(
    { action: 'rebuild', character_id: 'char-1' },
    'http://test.local/api/memory-index',
  ));
  assert.equal(missingResponse.status, 503);
  assert.deepEqual(await missingResponse.json(), {
    ok: false,
    queued: 0,
    error: 'memory tables are not ready',
  });

  const sqliteErrorRoute = requireFreshWithMocks('../src/app/api/memory-index/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => ({}) },
    '@/lib/memory-index': {
      readMemoryIndexStatus: failIfCalled('readMemoryIndexStatus'),
      runMemoryIndexCommand() {
        throw makeSqliteError('SQLITE_BUSY: database is locked at /srv/data/lumimuse.db', 'SQLITE_BUSY');
      },
    },
  });

  const sqliteResponse = await withSilencedConsoleError(() =>
    sqliteErrorRoute.POST(jsonRequest(
      { action: 'rebuild', character_id: 'char-1' },
      'http://test.local/api/memory-index',
    )),
  );
  assert.equal(sqliteResponse.status, 500);
  assert.deepEqual(await sqliteResponse.json(), {
    ok: false,
    queued: 0,
    error: 'Failed to queue memory index rebuild',
    detail: 'internal error',
  });

  const plainErrorRoute = requireFreshWithMocks('../src/app/api/memory-index/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => ({}) },
    '@/lib/memory-index': {
      readMemoryIndexStatus: failIfCalled('readMemoryIndexStatus'),
      runMemoryIndexCommand() {
        throw new Error('queue worker unavailable');
      },
    },
  });

  const plainResponse = await plainErrorRoute.POST(jsonRequest(
    { action: 'rebuild' },
    'http://test.local/api/memory-index?character_id=char-1',
  ));
  assert.equal(plainResponse.status, 500);
  assert.deepEqual(await plainResponse.json(), {
    ok: false,
    queued: 0,
    error: 'Failed to queue memory index rebuild',
    detail: 'queue worker unavailable',
  });
});
