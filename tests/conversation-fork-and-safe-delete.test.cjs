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
          async json() {
            return body;
          },
        };
      },
    },
  };
}

function createDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE characters (
      id TEXT PRIMARY KEY,
      avatar_url TEXT
    );
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL,
      title TEXT NOT NULL,
      ignore_memory INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      parent_id TEXT,
      parent_seq_end INTEGER,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      token_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      metadata TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE memory_tasks (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL
    );
    CREATE TABLE agent_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      attachments_json TEXT
    );
  `);
  db.prepare(`INSERT INTO characters (id, avatar_url) VALUES ('char-a', NULL)`).run();
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at)
    VALUES ('conv-root', 'char-a', 'Root Story', '2026-07-11T00:00:00.000Z', '2026-07-11T00:00:05.000Z')
  `).run();

  const insertMsg = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, 'conv-root', ?, ?, ?, ?, ?, ?)
  `);
  insertMsg.run('m1', 'user', 'Turn 1', 3, '2026-07-11T00:00:01.000Z', 1, '{}');
  insertMsg.run('m2', 'assistant', 'Turn 2', 4, '2026-07-11T00:00:02.000Z', 2, JSON.stringify({
    generatedImages: [{ id: 'img-shared', url: '/generated/shared.png', prompt: 'forest' }],
  }));
  insertMsg.run('m3', 'user', 'Turn 3', 5, '2026-07-11T00:00:03.000Z', 3, '{}');
  insertMsg.run('m4', 'assistant', 'Turn 4', 6, '2026-07-11T00:00:04.000Z', 4, JSON.stringify({
    generatedImages: [{ id: 'img-tail', url: '/generated/tail-only.png', prompt: 'castle' }],
  }));
  return db;
}

function loadDuplicateRoute(db) {
  return requireFreshWithMocks('../src/app/api/conversations/[id]/duplicate/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
  });
}

function loadDeleteRoute(db, assetStoreMock) {
  const mocks = {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
  };
  if (assetStoreMock) {
    mocks['@/lib/local-asset-store'] = assetStoreMock;
  }
  return requireFreshWithMocks('../src/app/api/conversations/[id]/route.ts', mocks);
}

const {
  buildChainMessageScope,
  resolveConversationChain,
} = require('../src/lib/conversation-chain.ts');

const {
  buildConversationTree,
  collectLocalDescendantIds,
} = require('../src/lib/conversation-tree.ts');

function visibleMessagesFor(db, convId) {
  const chain = resolveConversationChain(db, convId);
  const scope = buildChainMessageScope(chain);
  return db.prepare(`SELECT id, content, seq, metadata FROM messages WHERE ${scope.sql} ORDER BY seq ASC`).all(...scope.params);
}

test('POST /duplicate linked mode with up_to_message_id sets parent_seq_end and truncates visible history', async () => {
  const db = createDb();
  const route = loadDuplicateRoute(db);

  const res = await route.POST(
    { json: async () => ({ mode: 'linked', up_to_message_id: 'm2' }) },
    { params: Promise.resolve({ id: 'conv-root' }) },
  );
  const forked = await res.json();

  assert.equal(res.status, 201);
  assert.equal(forked.parent_id, 'conv-root');
  assert.equal(forked.parent_seq_end, 2);

  const visible = visibleMessagesFor(db, forked.id);
  assert.deepEqual(visible.map(m => m.id), ['m1', 'm2']);
});

test('POST /duplicate full mode with up_to_message_id copies only messages up to targetSeq', async () => {
  const db = createDb();
  const route = loadDuplicateRoute(db);

  const res = await route.POST(
    { json: async () => ({ mode: 'full', up_to_message_id: 'm2' }) },
    { params: Promise.resolve({ id: 'conv-root' }) },
  );
  const copied = await res.json();

  assert.equal(res.status, 201);
  assert.equal(copied.parent_id, null);
  const rows = db.prepare('SELECT content, seq FROM messages WHERE conversation_id = ? ORDER BY seq ASC').all(copied.id);
  assert.deepEqual(rows, [
    { content: 'Turn 1', seq: 1 },
    { content: 'Turn 2', seq: 2 },
  ]);
});

test('POST /duplicate rejects up_to_message_id outside the resolved conversation chain with 400/404 without creating a conversation', async () => {
  const db = createDb();
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at)
    VALUES ('conv-other', 'char-a', 'Other', '2026-07-11T00:00:00.000Z', '2026-07-11T00:00:00.000Z')
  `).run();
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES ('m-other', 'conv-other', 'user', 'Foreign', 1, '2026-07-11T00:00:01.000Z', 1, '{}')
  `).run();
  // Create a linked child ending at seq 2; m3/m4 are outside its chain scope
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at, parent_id, parent_seq_end)
    VALUES ('conv-child', 'char-a', 'Child', '2026-07-11T00:01:00.000Z', '2026-07-11T00:01:00.000Z', 'conv-root', 2)
  `).run();

  const route = loadDuplicateRoute(db);
  const countBefore = db.prepare('SELECT COUNT(*) AS c FROM conversations').get().c;

  // Message from another conversation -> 404
  const resOther = await route.POST(
    { json: async () => ({ mode: 'linked', up_to_message_id: 'm-other' }) },
    { params: Promise.resolve({ id: 'conv-root' }) },
  );
  assert.equal(resOther.status, 404);

  // Message beyond linked child's parent_seq_end -> 404
  const resBeyond = await route.POST(
    { json: async () => ({ mode: 'linked', up_to_message_id: 'm3' }) },
    { params: Promise.resolve({ id: 'conv-child' }) },
  );
  assert.equal(resBeyond.status, 404);

  // Empty up_to_message_id -> 400
  const resEmpty = await route.POST(
    { json: async () => ({ mode: 'linked', up_to_message_id: '   ' }) },
    { params: Promise.resolve({ id: 'conv-root' }) },
  );
  assert.equal(resEmpty.status, 400);

  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM conversations').get().c, countBefore);
});

test('DELETE /api/conversations/[id] defaults to 409 HAS_LINKED_CHILDREN and rejects invalid strategies', async () => {
  const db = createDb();
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at, parent_id, parent_seq_end)
    VALUES ('conv-child', 'char-a', 'Branch A', '2026-07-11T00:01:00.000Z', '2026-07-11T00:01:00.000Z', 'conv-root', 2)
  `).run();

  const route = loadDeleteRoute(db);

  const defaultRes = await route.DELETE(
    new Request('http://test.local/api/conversations/conv-root', { method: 'DELETE' }),
    { params: Promise.resolve({ id: 'conv-root' }) },
  );
  assert.equal(defaultRes.status, 409);
  const body = await defaultRes.json();
  assert.equal(body.code, 'HAS_LINKED_CHILDREN');
  assert.deepEqual(body.children, [{ id: 'conv-child', title: 'Branch A' }]);

  const emptyStreamRes = await route.DELETE(
    new Request('http://test.local/api/conversations/conv-root', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: new ReadableStream({ start(controller) { controller.close(); } }),
      duplex: 'half',
    }),
    { params: Promise.resolve({ id: 'conv-root' }) },
  );
  assert.equal(emptyStreamRes.status, 409);
  const emptyStreamBody = await emptyStreamRes.json();
  assert.equal(emptyStreamBody.code, 'HAS_LINKED_CHILDREN');

  const invalidRes = await route.DELETE(
    new Request('http://test.local/api/conversations/conv-root?strategy=explode', { method: 'DELETE' }),
    { params: Promise.resolve({ id: 'conv-root' }) },
  );
  assert.equal(invalidRes.status, 400);

  const invalidJsonBodyRes = await route.DELETE(
    new Request('http://test.local/api/conversations/conv-root', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ strategy: 'explode' }),
    }),
    { params: Promise.resolve({ id: 'conv-root' }) },
  );
  assert.equal(invalidJsonBodyRes.status, 400);
});

test('DELETE /api/conversations/[id]?strategy=cascade removes parent and all recursive descendants and cleans up unreferenced assets', async () => {
  const db = createDb();
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at, parent_id, parent_seq_end)
    VALUES
      ('conv-child', 'char-a', 'Branch A', '2026-07-11T00:01:00.000Z', '2026-07-11T00:01:00.000Z', 'conv-root', 2),
      ('conv-grandchild', 'char-a', 'Branch A-1', '2026-07-11T00:02:00.000Z', '2026-07-11T00:02:00.000Z', 'conv-child', 5),
      ('conv-unrelated', 'char-a', 'Unrelated', '2026-07-11T00:03:00.000Z', '2026-07-11T00:03:00.000Z', NULL, NULL)
  `).run();
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES
      ('mc-5', 'conv-child', 'user', 'Child turn', 2, '2026-07-11T00:01:05.000Z', 5, '{}'),
      ('mgc-6', 'conv-grandchild', 'assistant', 'Grandchild turn', 2, '2026-07-11T00:02:05.000Z', 6, ?),
      ('mu-1', 'conv-unrelated', 'user', 'Keep me', 2, '2026-07-11T00:03:05.000Z', 1, '{}')
  `).run(JSON.stringify({
    generatedImages: [{ id: 'img-gc', url: '/generated/grandchild.png', prompt: 'moon' }],
  }));
  db.prepare(`INSERT INTO memory_tasks (id, conversation_id) VALUES ('t1', 'conv-root'), ('t2', 'conv-grandchild')`).run();

  const realStore = require('../src/lib/local-asset-store.ts');
  let cleanedUrls = [];
  const route = loadDeleteRoute(db, {
    collectConversationLocalAssetUrls: realStore.collectConversationLocalAssetUrls,
    deleteUnreferencedLocalAssets: async (database, candidates) => {
      cleanedUrls = realStore.filterUnreferencedLocalAssetUrls(database, candidates);
      return cleanedUrls;
    },
  });

  const res = await route.DELETE(
    new Request('http://test.local/api/conversations/conv-root?strategy=cascade', { method: 'DELETE' }),
    { params: Promise.resolve({ id: 'conv-root' }) },
  );
  const payload = await res.json();

  assert.equal(res.status, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.strategy, 'cascade');
  assert.deepEqual(payload.deletedIds.sort(), ['conv-child', 'conv-grandchild', 'conv-root']);

  // Only unrelated conversation and its message survive
  const remainingConvs = db.prepare('SELECT id FROM conversations').all().map(r => r.id);
  assert.deepEqual(remainingConvs, ['conv-unrelated']);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM memory_tasks').get().c, 0);

  // All 3 local image assets from root + grandchild are now unreferenced and scheduled for cleanup
  assert.deepEqual(cleanedUrls.sort(), [
    '/generated/grandchild.png',
    '/generated/shared.png',
    '/generated/tail-only.png',
  ]);
});

test('DELETE /api/conversations/[id]?strategy=reparent materializes root history into children, preserves seq & grandchild history, and keeps shared assets', async () => {
  const db = createDb();
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at, parent_id, parent_seq_end)
    VALUES
      ('conv-child-a', 'char-a', 'Branch A', '2026-07-11T00:01:00.000Z', '2026-07-11T00:01:00.000Z', 'conv-root', 2),
      ('conv-grandchild', 'char-a', 'Grandchild A-1', '2026-07-11T00:02:00.000Z', '2026-07-11T00:02:00.000Z', 'conv-child-a', 5)
  `).run();
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES
      ('mc-5', 'conv-child-a', 'user', 'Branch A turn', 2, '2026-07-11T00:01:05.000Z', 5, ?),
      ('mgc-6', 'conv-grandchild', 'assistant', 'Grandchild turn', 2, '2026-07-11T00:02:05.000Z', 6, '{}')
  `).run(JSON.stringify({ isSummary: true, summarizedIds: ['m1', 'm2'] }));

  const realStore = require('../src/lib/local-asset-store.ts');
  let cleanedUrls = [];
  const route = loadDeleteRoute(db, {
    collectConversationLocalAssetUrls: realStore.collectConversationLocalAssetUrls,
    deleteUnreferencedLocalAssets: async (database, candidates) => {
      cleanedUrls = realStore.filterUnreferencedLocalAssetUrls(database, candidates);
      return cleanedUrls;
    },
  });

  const res = await route.DELETE(
    new Request('http://test.local/api/conversations/conv-root?strategy=reparent', { method: 'DELETE' }),
    { params: Promise.resolve({ id: 'conv-root' }) },
  );
  const payload = await res.json();

  assert.equal(res.status, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.strategy, 'reparent');
  assert.deepEqual(payload.deletedIds, ['conv-root']);
  assert.deepEqual(payload.reparentedChildIds, ['conv-child-a']);

  // Parent is gone, child is now a root conversation
  assert.equal(db.prepare('SELECT id FROM conversations WHERE id = ?').get('conv-root'), undefined);
  const childRow = db.prepare('SELECT parent_id, parent_seq_end FROM conversations WHERE id = ?').get('conv-child-a');
  assert.deepEqual(childRow, { parent_id: null, parent_seq_end: null });

  // Child preserves full history & seq ordering
  const childVisible = visibleMessagesFor(db, 'conv-child-a');
  assert.deepEqual(childVisible.map(m => ({ content: m.content, seq: m.seq })), [
    { content: 'Turn 1', seq: 1 },
    { content: 'Turn 2', seq: 2 },
    { content: 'Branch A turn', seq: 5 },
  ]);

  // Summary metadata in child was remapped to the new copied message IDs
  const summaryMeta = JSON.parse(childVisible[2].metadata);
  assert.deepEqual(summaryMeta.summarizedIds, [childVisible[0].id, childVisible[1].id]);

  // Grandchild still resolves its full history seamlessly through child!
  const gcVisible = visibleMessagesFor(db, 'conv-grandchild');
  assert.deepEqual(gcVisible.map(m => ({ content: m.content, seq: m.seq })), [
    { content: 'Turn 1', seq: 1 },
    { content: 'Turn 2', seq: 2 },
    { content: 'Branch A turn', seq: 5 },
    { content: 'Grandchild turn', seq: 6 },
  ]);

  // Only /generated/tail-only.png (seq 4, not inherited by child) is unreferenced; shared.png (seq 2) is preserved!
  assert.deepEqual(cleanedUrls, ['/generated/tail-only.png']);
});

test('DELETE /api/conversations/[id]?strategy=reparent re-links child to grandparent when deleting intermediate branch', async () => {
  const db = createDb();
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at, parent_id, parent_seq_end)
    VALUES
      ('conv-mid', 'char-a', 'Middle', '2026-07-11T00:01:00.000Z', '2026-07-11T00:01:00.000Z', 'conv-root', 3),
      ('conv-leaf', 'char-a', 'Leaf', '2026-07-11T00:02:00.000Z', '2026-07-11T00:02:00.000Z', 'conv-mid', 5)
  `).run();
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES
      ('mm-5', 'conv-mid', 'user', 'Mid turn 5', 2, '2026-07-11T00:01:05.000Z', 5, '{}'),
      ('mm-6', 'conv-mid', 'assistant', 'Mid turn 6 (after leaf fork)', 2, '2026-07-11T00:01:06.000Z', 6, '{}'),
      ('ml-7', 'conv-leaf', 'assistant', 'Leaf turn 7', 2, '2026-07-11T00:02:05.000Z', 7, '{}')
  `).run();

  const beforeHistory = visibleMessagesFor(db, 'conv-leaf').map(m => ({ content: m.content, seq: m.seq }));
  assert.deepEqual(beforeHistory, [
    { content: 'Turn 1', seq: 1 },
    { content: 'Turn 2', seq: 2 },
    { content: 'Turn 3', seq: 3 },
    { content: 'Mid turn 5', seq: 5 },
    { content: 'Leaf turn 7', seq: 7 },
  ]);

  const route = loadDeleteRoute(db, {
    collectConversationLocalAssetUrls: () => new Set(),
    deleteUnreferencedLocalAssets: async () => [],
  });

  const res = await route.DELETE(
    new Request('http://test.local/api/conversations/conv-mid?strategy=reparent', { method: 'DELETE' }),
    { params: Promise.resolve({ id: 'conv-mid' }) },
  );
  assert.equal(res.status, 200);

  // Leaf is now re-linked to conv-root with parent_seq_end = min(5, 3) = 3
  const leafRow = db.prepare('SELECT parent_id, parent_seq_end FROM conversations WHERE id = ?').get('conv-leaf');
  assert.deepEqual(leafRow, { parent_id: 'conv-root', parent_seq_end: 3 });

  // Visible history of conv-leaf is 100% identical before and after!
  const afterHistory = visibleMessagesFor(db, 'conv-leaf').map(m => ({ content: m.content, seq: m.seq }));
  assert.deepEqual(afterHistory, beforeHistory);
});

test('buildConversationTree builds nested tree, computes active lineage, flags missing parents, and guards cycles', () => {
  const convs = [
    { id: 'r1', character_id: 'c', title: 'Root 1', ignore_memory: 0, parent_id: null, parent_seq_end: null, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
    { id: 'r2', character_id: 'c', title: 'Root 2', ignore_memory: 0, parent_id: null, parent_seq_end: null, created_at: '2026-01-02T00:00:00Z', updated_at: '2026-01-02T00:00:00Z' },
    { id: 'c2', character_id: 'c', title: 'Child late', ignore_memory: 0, parent_id: 'r1', parent_seq_end: 6, created_at: '2026-01-03T00:00:00Z', updated_at: '2026-01-03T00:00:00Z' },
    { id: 'c1', character_id: 'c', title: 'Child early', ignore_memory: 0, parent_id: 'r1', parent_seq_end: 2, created_at: '2026-01-04T00:00:00Z', updated_at: '2026-01-04T00:00:00Z' },
    { id: 'gc1', character_id: 'c', title: 'Grandchild', ignore_memory: 0, parent_id: 'c1', parent_seq_end: 4, created_at: '2026-01-05T00:00:00Z', updated_at: '2026-01-05T00:00:00Z' },
    { id: 'orphan', character_id: 'c', title: 'Orphan', ignore_memory: 0, parent_id: 'not-loaded', parent_seq_end: 3, created_at: '2026-01-06T00:00:00Z', updated_at: '2026-01-06T00:00:00Z' },
  ];

  const { roots, byId } = buildConversationTree(convs, 'gc1');
  assert.deepEqual(roots.map(n => n.conversation.id), ['r1', 'r2', 'orphan']);
  assert.equal(byId.get('r1').descendantCount, 3);
  assert.deepEqual(byId.get('r1').children.map(n => n.conversation.id), ['c1', 'c2']);
  assert.equal(byId.get('r1').isInActiveLineage, true);
  assert.equal(byId.get('c1').isInActiveLineage, true);
  assert.equal(byId.get('gc1').isInActiveLineage, true);
  assert.equal(byId.get('c2').isInActiveLineage, false);
  assert.equal(byId.get('orphan').missingParent, true);

  assert.deepEqual(collectLocalDescendantIds(convs, 'r1').sort(), ['c1', 'c2', 'gc1']);

  // Cycle guard
  const cyclic = [
    { id: 'a', character_id: 'c', title: 'A', ignore_memory: 0, parent_id: 'b', parent_seq_end: 1, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
    { id: 'b', character_id: 'c', title: 'B', ignore_memory: 0, parent_id: 'a', parent_seq_end: 1, created_at: '2026-01-02T00:00:00Z', updated_at: '2026-01-02T00:00:00Z' },
  ];
  const cycleTree = buildConversationTree(cyclic, 'a');
  assert.equal(cycleTree.roots.length, 2);
});
