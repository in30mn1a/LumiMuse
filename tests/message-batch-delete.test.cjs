const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const Database = require('better-sqlite3');
const { createRouteAssets } = require('./helpers/route-assets.cjs');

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
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

function loadRoute(db, assets) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === 'next/server') {
      return {
        NextResponse: {
          json(body, init = {}) {
            return { status: init.status ?? 200, async json() { return body; } };
          },
        },
      };
    }
    if (request === '@/lib/db') return { getDb: () => db };
    if (request === '@/lib/local-asset-store' && assets) return assets.store;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const resolved = require.resolve('../src/app/api/messages/route.ts');
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    Module._load = originalLoad;
  }
}

function jsonRequest(body) {
  return { async json() { return body; } };
}

function createDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE characters (id TEXT PRIMARY KEY, avatar_url TEXT);
    CREATE TABLE agent_messages (session_id TEXT, attachments_json TEXT);
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      parent_id TEXT,
      parent_seq_end INTEGER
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
  `);
  const insertConversation = db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at, parent_id, parent_seq_end)
    VALUES (?, 'char-a', ?, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', ?, ?)
  `);
  insertConversation.run('conv-a', '主对话', null, null);
  insertConversation.run('conv-b', '别的对话', null, null);
  // conv-child 从 conv-a 的 seq<=2 处分出：它能看到 conv-a 的前两条，看不到第三条
  insertConversation.run('conv-child', '子对话', 'conv-a', 2);
  return db;
}

function insertMessage(db, { id, conversationId, seq, content = id, metadata = {} }) {
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, ?, 'user', ?, 1, '2026-12-01T00:00:00.000Z', ?, ?)
  `).run(id, conversationId, content, seq, JSON.stringify(metadata));
}

function remainingIds(db) {
  return db.prepare('SELECT id FROM messages ORDER BY conversation_id, seq').all().map(row => row.id);
}

test.after(() => {
  Module._resolveFilename = originalResolveFilename;
});

test('DELETE /api/messages removes every selected message in one go, including all versions', async () => {
  const db = createDb();
  insertMessage(db, { id: 'a1', conversationId: 'conv-a', seq: 1 });
  insertMessage(db, {
    id: 'a2',
    conversationId: 'conv-a',
    seq: 2,
    content: 'v2',
    metadata: { versions: [{ content: 'v1', token_count: 1 }, { content: 'v2', token_count: 1 }], activeVersion: 1 },
  });
  insertMessage(db, { id: 'a3', conversationId: 'conv-a', seq: 3 });
  const route = loadRoute(db);

  const response = await route.DELETE(jsonRequest({ conversation_id: 'conv-a', ids: ['a1', 'a2', 'a2'] }));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.conversation_id, 'conv-a');
  assert.deepEqual([...payload.deleted].sort(), ['a1', 'a2']);
  assert.deepEqual(payload.deletedUrls, []);
  // 多版本消息不是只删当前版本，而是整条消失
  assert.deepEqual(remainingIds(db), ['a3']);
});

test('DELETE /api/messages only touches messages visible in the given conversation', async () => {
  const db = createDb();
  insertMessage(db, { id: 'a1', conversationId: 'conv-a', seq: 1 });
  insertMessage(db, { id: 'a2', conversationId: 'conv-a', seq: 2 });
  insertMessage(db, { id: 'a3', conversationId: 'conv-a', seq: 3 });
  insertMessage(db, { id: 'b1', conversationId: 'conv-b', seq: 1 });
  insertMessage(db, { id: 'c1', conversationId: 'conv-child', seq: 3 });
  const route = loadRoute(db);

  // 子对话视图：继承的 a2 和自己的 c1 可删；分叉点之后的 a3、别的对话的 b1、不存在的 id 都跳过
  const response = await route.DELETE(jsonRequest({
    conversation_id: 'conv-child',
    ids: ['a2', 'c1', 'a3', 'b1', 'missing'],
  }));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual([...payload.deleted].sort(), ['a2', 'c1']);
  assert.deepEqual(remainingIds(db), ['a1', 'a3', 'b1']);
});

test('DELETE /api/messages rejects bad bodies and unknown conversations without deleting', async () => {
  const db = createDb();
  insertMessage(db, { id: 'a1', conversationId: 'conv-a', seq: 1 });
  const route = loadRoute(db);

  const empty = await route.DELETE(jsonRequest({ conversation_id: 'conv-a', ids: [] }));
  assert.equal(empty.status, 400);

  const missingConversation = await route.DELETE(jsonRequest({ ids: ['a1'] }));
  assert.equal(missingConversation.status, 400);

  const invalidId = await route.DELETE(jsonRequest({
    conversation_id: 'conv-a',
    ids: ['a1', 'x'.repeat(65)],
  }));
  assert.equal(invalidId.status, 400);

  const unknown = await route.DELETE(jsonRequest({ conversation_id: 'nope', ids: ['a1'] }));
  assert.equal(unknown.status, 404);

  const invalidJson = await route.DELETE({ async json() { throw new SyntaxError('bad json'); } });
  assert.equal(invalidJson.status, 400);

  assert.deepEqual(remainingIds(db), ['a1']);
});

test('DELETE /api/messages removes more than 500 selected messages in the linked view', async () => {
  const db = createDb();
  try {
    insertMessage(db, { id: 'parent-shared', conversationId: 'conv-a', seq: 2 });
    insertMessage(db, { id: 'parent-hidden', conversationId: 'conv-a', seq: 3 });
    insertMessage(db, { id: 'unrelated', conversationId: 'conv-b', seq: 1 });
    const childIds = Array.from({ length: 501 }, (_, index) => `child-${index}`);
    childIds.forEach((id, index) => insertMessage(db, { id, conversationId: 'conv-child', seq: index + 3 }));
    const route = loadRoute(db);
    const response = await route.DELETE(jsonRequest({
      conversation_id: 'conv-child',
      ids: [...childIds, 'parent-shared', 'parent-hidden', 'unrelated', childIds[0]],
    }));
    assert.equal(response.status, 200);
    const { deleted } = await response.json();
    assert.equal(deleted.length, childIds.length + 1);
    assert.deepEqual(new Set(deleted), new Set([...childIds, 'parent-shared']));
    assert.deepEqual(remainingIds(db), ['parent-hidden', 'unrelated']);
  } finally {
    db.close();
  }
});

test('DELETE /api/messages cleans up images only the deleted messages still referenced', async t => {
  const db = createDb();
  t.after(() => db.close());
  const assets = createRouteAssets(t, db, ['batch-delete-own.png', 'batch-delete-shared.png']);
  insertMessage(db, {
    id: 'a1',
    conversationId: 'conv-a',
    seq: 1,
    metadata: {
      generatedImages: [
        { id: 'img-own', url: '/api/files/generated/batch-delete-own.png', prompt: 'own' },
        { id: 'img-shared', url: '/api/files/generated/batch-delete-shared.png', prompt: 'shared' },
      ],
    },
  });
  insertMessage(db, {
    id: 'a2',
    conversationId: 'conv-a',
    seq: 2,
    metadata: {
      generatedImages: [{ id: 'img-keep', url: '/api/files/generated/batch-delete-shared.png', prompt: 'shared' }],
    },
  });
  const route = loadRoute(db, assets);

  const response = await route.DELETE(jsonRequest({ conversation_id: 'conv-a', ids: ['a1'] }));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(assets.exists('batch-delete-own.png'), false);
  assert.equal(assets.exists('batch-delete-shared.png'), true);
  assert.deepEqual([...payload.deletedUrls].sort(), [
    '/api/files/generated/batch-delete-own.png',
    '/generated/batch-delete-own.png',
  ]);
});

test('single-message route keeps using the shared asset helpers', () => {
  const source = fs.readFileSync(path.join(root, 'src/app/api/messages/[id]/route.ts'), 'utf8');
  assert.match(source, /from '@\/lib\/local-asset-store'/);
  assert.doesNotMatch(source, /function collectMessageLocalAssetUrls/);
});

test('message selection helpers toggle, extend ranges with Shift and drop stale ids', () => {
  const {
    pruneSelectedIds,
    selectableMessageIds,
    toggleMessageSelection,
  } = require('../src/lib/message-selection.ts');

  const messages = ['m1', 'm2', 'm3', 'm4', 'temp-user'].map(id => ({ id }));
  const order = selectableMessageIds(messages);
  assert.deepEqual(order, ['m1', 'm2', 'm3', 'm4'], '乐观占位消息还没落库，不可选');

  let selection = { conversationId: 'conv-a', ids: new Set(), anchorId: null };
  selection = toggleMessageSelection(selection, 'm1', order);
  assert.deepEqual([...selection.ids], ['m1']);
  assert.equal(selection.anchorId, 'm1');

  // Shift+点击：锚点 m1 到 m3 整段选中
  selection = toggleMessageSelection(selection, 'm3', order, true);
  assert.deepEqual(pruneSelectedIds(selection.ids, order), ['m1', 'm2', 'm3']);

  // 普通点击已选项：取消这一条
  selection = toggleMessageSelection(selection, 'm2', order);
  assert.deepEqual(pruneSelectedIds(selection.ids, order), ['m1', 'm3']);

  // 反向 Shift 连选：锚点 m2 到 m1
  selection = toggleMessageSelection(selection, 'm1', order, true);
  assert.deepEqual(pruneSelectedIds(selection.ids, order), ['m1', 'm2', 'm3']);

  // 锚点已不在列表里：退回普通切换
  const stale = toggleMessageSelection({ ...selection, anchorId: 'gone' }, 'm4', order, true);
  assert.deepEqual(pruneSelectedIds(stale.ids, order), ['m1', 'm2', 'm3', 'm4']);

  // 列表里已没有的 id 不再算作已选，顺序跟随列表
  assert.deepEqual(pruneSelectedIds(new Set(['m4', 'deleted', 'm2']), order), ['m2', 'm4']);
});
