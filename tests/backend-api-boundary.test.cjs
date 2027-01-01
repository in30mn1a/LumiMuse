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
        const headers = new Headers(init.headers);
        return {
          status: init.status ?? 200,
          headers,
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

function jsonRequest(body) {
  return {
    signal: new AbortController().signal,
    async json() {
      return body;
    },
  };
}

function createConversationDb(options = {}) {
  const { count = 40, includeOtherCharacter = false } = options;
  const db = new Database(':memory:');
  db.exec(`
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
    CREATE TABLE characters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
  `);
  db.prepare("INSERT INTO characters (id, name) VALUES ('char-a', '艾莉丝')").run();
  if (includeOtherCharacter) {
    db.prepare("INSERT INTO characters (id, name) VALUES ('char-b', '未选角色')").run();
    db.prepare(`
      INSERT INTO conversations (id, character_id, title, created_at, updated_at)
      VALUES ('conv-other', 'char-b', '其它角色对话', '2026-06-08T00:00:00.000Z', '2026-06-08T00:00:00.000Z')
    `).run();
  }
  const insert = db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at)
    VALUES (?, 'char-a', ?, ?, ?)
  `);
  for (let i = 0; i < count; i += 1) {
    const ts = new Date(Date.UTC(2026, 5, 7, 0, 0, i)).toISOString();
    insert.run(`conv-${String(i).padStart(2, '0')}`, `对话 ${i}`, ts, ts);
  }
  return db;
}

function createConversationTieBreakerDb() {
  const db = new Database(':memory:');
  db.exec(`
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
  `);
  const insert = db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at)
    VALUES (?, 'char-a', ?, ?, '2026-06-07T12:00:00.000Z')
  `);
  insert.run('conv-b', '同更新时间 B', '2026-06-07T11:59:59.000Z');
  insert.run('conv-a', '同更新时间 A', '2026-06-07T11:59:58.000Z');
  insert.run('conv-c', '同更新时间 C', '2026-06-07T11:59:59.000Z');
  return db;
}

function createConversationMessagesDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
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
  `);
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at)
    VALUES ('conv-a', 'char-a', '消息边界测试', '2026-07-11T00:00:00.000Z', '2026-07-11T00:00:00.000Z')
  `).run();
  return db;
}

function createSearchDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE characters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      avatar_url TEXT
    );
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL,
      title TEXT NOT NULL,
      parent_id TEXT,
      parent_seq_end INTEGER,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE VIRTUAL TABLE messages_fts USING fts5(
      id UNINDEXED,
      content,
      role UNINDEXED,
      conversation_id UNINDEXED,
      created_at UNINDEXED,
      seq UNINDEXED
    );
    CREATE VIRTUAL TABLE messages_fts_trigram USING fts5(
      id UNINDEXED,
      content,
      role UNINDEXED,
      conversation_id UNINDEXED,
      created_at UNINDEXED,
      seq UNINDEXED,
      tokenize = 'trigram'
    );
    CREATE INDEX idx_messages_created_at ON messages(created_at);
  `);
  db.prepare("INSERT INTO characters (id, name, avatar_url) VALUES ('char-a', '艾莉丝', NULL)").run();
  db.prepare("INSERT INTO conversations (id, character_id, title) VALUES ('conv-a', 'char-a', '搜索测试')").run();
  const insert = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, created_at, seq)
    VALUES (?, 'conv-a', 'user', ?, ?, ?)
  `);
  insert.run('msg-literal-percent', '我真的输入了 100% 这个符号', '2026-06-07T00:00:00.000Z', 1);
  insert.run('msg-expanded-percent', '这里是 100X，被通配符误伤才会命中', '2026-06-07T00:01:00.000Z', 2);
  insert.run('msg-literal-underscore', '订单编号 A_B 是字面下划线', '2026-06-07T00:02:00.000Z', 3);
  insert.run('msg-expanded-underscore', '订单编号 AXB 不应被下划线通配符命中', '2026-06-07T00:03:00.000Z', 4);
  insert.run('msg-cjk-newest', '主人今天想吃拉面', '2026-06-07T00:07:00.000Z', 7);
  insert.run('msg-cjk-middle', '艾莉丝问主人今天开心吗', '2026-06-07T00:06:00.000Z', 6);
  insert.run('msg-cjk-oldest', '昨晚梦见主人今天来看我', '2026-06-07T00:06:00.000Z', 5);
  insert.run('msg-cjk-short-only', '主人明天再见', '2026-06-07T00:04:00.000Z', 8);
  insert.run('msg-system-cjk', '主人今天的系统备注', '2026-06-07T00:08:00.000Z', 9);
  insert.run('msg-diacritic', 'We met at café Lumi.', '2026-06-08T00:00:00.000Z', 10);
  insert.run('msg-phrase-punctuation', 'Please say hello, world today.', '2026-06-08T00:01:00.000Z', 11);
  insert.run('msg-prefix', 'The helper is ready.', '2026-06-08T00:02:00.000Z', 12);
  db.prepare("UPDATE messages SET role = 'system' WHERE id = 'msg-system-cjk'").run();
  db.exec(`
    INSERT INTO messages_fts(id, content, role, conversation_id, created_at, seq)
    SELECT id, content, role, conversation_id, created_at, seq FROM messages;
    INSERT INTO messages_fts_trigram(id, content, role, conversation_id, created_at, seq)
    SELECT id, content, role, conversation_id, created_at, seq FROM messages;
  `);
  return db;
}

function loadRoute(modulePath, db, assets) {
  return requireFreshWithMocks(modulePath, {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
    ...(assets && { '@/lib/local-asset-store': assets.store }),
    // 搜索路由按用户上报时区解析日期范围；这里的 db 是按 SQL 分派的手写 stub，
    // 不认识 settings 表查询。空时区 = 沿用服务器本地时区，与这些用例的既有断言一致。
    '@/lib/settings': { loadSettings: () => ({ client_timezone: '' }) },
  });
}

function loadHealthRoute(mocks = {}) {
  try {
    delete require.cache[require.resolve('../src/lib/readiness.ts')];
  } catch {
    // RED 阶段 readiness helper 尚不存在时，路由仍应可被加载并暴露缺失行为。
  }
  return requireFreshWithMocks('../src/app/api/health/route.ts', {
    'next/server': jsonResponseMock(),
    ...mocks,
  });
}

test('/api/conversations GET returns a bounded first page by default', async () => {
  const route = loadRoute('../src/app/api/conversations/route.ts', createConversationDb());

  const response = await route.GET(requestFor('http://test.local/api/conversations'));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.conversations.length, 20);
  assert.equal(payload.total, 40);
  assert.equal(payload.hasMore, true);
  assert.equal(payload.conversations[0].id, 'conv-39');
});

test('/api/conversations GET with character_id returns the default bounded array shape', async () => {
  const route = loadRoute('../src/app/api/conversations/route.ts', createConversationDb({ includeOtherCharacter: true }));

  const response = await route.GET(requestFor('http://test.local/api/conversations?character_id=char-a'));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(Array.isArray(payload), true);
  assert.equal(payload.length, 20);
  assert.equal(payload[0].id, 'conv-39');
  assert.equal(payload.at(-1).id, 'conv-20');
  assert.ok(payload.every(conversation => conversation.character_id === 'char-a'));
});

test('/api/conversations GET with character_id exposes pagination headers while preserving array compatibility', async () => {
  const route = loadRoute('../src/app/api/conversations/route.ts', createConversationDb({ count: 45 }));

  const response = await route.GET(requestFor('http://test.local/api/conversations?character_id=char-a&limit=10&offset=20'));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(Array.isArray(payload), true);
  assert.deepEqual(payload.map(conversation => conversation.id), [
    'conv-24',
    'conv-23',
    'conv-22',
    'conv-21',
    'conv-20',
    'conv-19',
    'conv-18',
    'conv-17',
    'conv-16',
    'conv-15',
  ]);
  assert.equal(response.headers.get('X-Total-Count'), '45');
  assert.equal(response.headers.get('X-Has-More'), 'true');
  assert.equal(response.headers.get('X-Page-Limit'), '10');
  assert.equal(response.headers.get('X-Page-Offset'), '20');
});

test('/api/conversations GET with character_id honors limit and offset while preserving newest-first order', async () => {
  const route = loadRoute('../src/app/api/conversations/route.ts', createConversationDb());

  const response = await route.GET(requestFor('http://test.local/api/conversations?character_id=char-a&limit=5&offset=3'));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload.map(conversation => conversation.id), ['conv-36', 'conv-35', 'conv-34', 'conv-33', 'conv-32']);
});

test('/api/conversations GET default page uses stable tie-breakers for same updated_at rows', async () => {
  const route = loadRoute('../src/app/api/conversations/route.ts', createConversationTieBreakerDb());

  const response = await route.GET(requestFor('http://test.local/api/conversations?limit=2'));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload.conversations.map(conversation => conversation.id), ['conv-c', 'conv-b']);
  assert.equal(payload.total, 3);
  assert.equal(payload.hasMore, true);
});

test('/api/conversations GET with character_id paginates same updated_at rows with stable tie-breakers', async () => {
  const route = loadRoute('../src/app/api/conversations/route.ts', createConversationTieBreakerDb());

  const response = await route.GET(requestFor('http://test.local/api/conversations?character_id=char-a&limit=2&offset=1'));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload.map(conversation => conversation.id), ['conv-b', 'conv-a']);
  assert.equal(response.headers.get('X-Total-Count'), '3');
  assert.equal(response.headers.get('X-Has-More'), 'false');
  assert.equal(response.headers.get('X-Page-Limit'), '2');
  assert.equal(response.headers.get('X-Page-Offset'), '1');
});

test('/api/conversations GET with character_id follows drag order before recency', async () => {
  const db = createConversationDb({ count: 3 });
  db.prepare("UPDATE conversations SET sort_order = CASE id WHEN 'conv-00' THEN 0 WHEN 'conv-02' THEN 1 ELSE 2 END").run();
  const route = loadRoute('../src/app/api/conversations/route.ts', db);

  const response = await route.GET(requestFor('http://test.local/api/conversations?character_id=char-a'));
  const payload = await response.json();

  assert.deepEqual(payload.map(conversation => conversation.id), ['conv-00', 'conv-02', 'conv-01']);
});

test('/api/conversations POST places the new conversation at the top of the drag order', async () => {
  const db = createConversationDb({ count: 2 });
  db.prepare("UPDATE conversations SET sort_order = CASE id WHEN 'conv-00' THEN 3 ELSE 5 END").run();
  const route = loadRoute('../src/app/api/conversations/route.ts', db);

  const response = await route.POST(jsonRequest({ character_id: 'char-a', title: '新对话' }));
  const created = await response.json();

  assert.equal(response.status, 201);
  assert.equal(created.sort_order, 2);
});

test('/api/conversations/reorder PUT rewrites sort_order and rejects foreign or duplicate ids', async () => {
  const db = createConversationDb({ count: 3, includeOtherCharacter: true });
  const route = loadRoute('../src/app/api/conversations/reorder/route.ts', db);
  const order = () => db.prepare("SELECT id FROM conversations WHERE character_id = 'char-a' ORDER BY sort_order").all().map(row => row.id);

  let response = await route.PUT(jsonRequest({ character_id: 'char-a', ids: ['conv-01', 'conv-02', 'conv-00'] }));
  assert.equal(response.status, 200);
  assert.deepEqual(order(), ['conv-01', 'conv-02', 'conv-00']);

  response = await route.PUT(jsonRequest({ character_id: 'char-a', ids: ['conv-00', 'conv-other'] }));
  assert.equal(response.status, 400);
  response = await route.PUT(jsonRequest({ character_id: 'char-a', ids: ['conv-00', 'conv-00'] }));
  assert.equal(response.status, 400);
  response = await route.PUT(jsonRequest({ ids: ['conv-00'] }));
  assert.equal(response.status, 400);
  assert.deepEqual(order(), ['conv-01', 'conv-02', 'conv-00'], 'rejected requests must not touch the order');
});

test('/api/conversations GET with character_id clamps limit to the maximum page size', async () => {
  const route = loadRoute('../src/app/api/conversations/route.ts', createConversationDb({ count: 125 }));

  const response = await route.GET(requestFor('http://test.local/api/conversations?character_id=char-a&limit=500'));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.length, 100);
  assert.equal(payload[0].id, 'conv-124');
  assert.equal(payload.at(-1).id, 'conv-25');
});

test('/api/conversations/[id] PUT writes ISO updated_at for title and ignore_memory changes', async () => {
  const db = createConversationDb({ count: 1 });
  const route = loadRoute('../src/app/api/conversations/[id]/route.ts', db);

  const titleResponse = await route.PUT(
    jsonRequest({ title: '重命名后的对话' }),
    { params: Promise.resolve({ id: 'conv-00' }) },
  );
  const titlePayload = await titleResponse.json();
  assert.equal(titleResponse.status, 200);
  assert.equal(titlePayload.title, '重命名后的对话');
  assert.match(titlePayload.updated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

  const ignoreResponse = await route.PUT(
    jsonRequest({ ignore_memory: true }),
    { params: Promise.resolve({ id: 'conv-00' }) },
  );
  const ignorePayload = await ignoreResponse.json();
  assert.equal(ignoreResponse.status, 200);
  assert.equal(ignorePayload.ignore_memory, 1);
  assert.match(ignorePayload.updated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test('/api/conversations/[id] DELETE reports only files no longer referenced after deletion', async t => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE characters (id TEXT PRIMARY KEY, avatar_url TEXT);
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT '2026-07-11T00:00:00.000Z',
      parent_id TEXT,
      parent_seq_end INTEGER,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      metadata TEXT NOT NULL DEFAULT '{}',
      content TEXT
    );
    CREATE TABLE agent_messages (session_id TEXT, attachments_json TEXT);
    CREATE TABLE memory_tasks (id INTEGER PRIMARY KEY, conversation_id TEXT NOT NULL);
    INSERT INTO characters VALUES ('char-a', NULL);
    INSERT INTO conversations (id, character_id) VALUES ('conv-delete', 'char-a'), ('conv-keep', 'char-a');
    INSERT INTO messages VALUES (
      'msg-delete',
      'conv-delete',
      '{"generatedImages":[{"url":"/api/files/generated/deleted.png"},{"url":"/api/files/generated/shared.png"}]}',
      NULL
    );
    INSERT INTO messages VALUES (
      'msg-keep',
      'conv-keep',
      '{"generatedImages":[{"url":"/api/files/generated/shared.png"}]}',
      NULL
    );
    INSERT INTO memory_tasks VALUES (1, 'conv-delete');
  `);
  const assets = createRouteAssets(t, db, ['deleted.png', 'shared.png']);
  const route = loadRoute('../src/app/api/conversations/[id]/route.ts', db, assets);

  try {
    const response = await route.DELETE({}, {
      params: Promise.resolve({ id: 'conv-delete' }),
    });

    assert.equal(response.status, 200);
    assert.equal(assets.exists('deleted.png'), false);
    assert.equal(assets.exists('shared.png'), true);
    assert.deepEqual(await response.json(), {
      ok: true,
      deletedUrls: [
        '/generated/deleted.png',
        '/api/files/generated/deleted.png',
      ],
    });
  } finally {
    db.close();
  }
});

test('/api/conversations/[id] GET returns 200 for an existing conversation and 404 when missing', async t => {
  const db = createConversationDb({ count: 1 });
  t.after(() => db.close());
  const route = loadRoute('../src/app/api/conversations/[id]/route.ts', db);

  const okResponse = await route.GET({}, {
    params: Promise.resolve({ id: 'conv-00' }),
  });
  const okPayload = await okResponse.json();
  assert.equal(okResponse.status, 200);
  assert.equal(okPayload.id, 'conv-00');
  assert.equal(okPayload.character_id, 'char-a');
  assert.equal(okPayload.title, '对话 0');

  const missingResponse = await route.GET({}, {
    params: Promise.resolve({ id: 'conv-missing' }),
  });
  assert.equal(missingResponse.status, 404);
  assert.deepEqual(await missingResponse.json(), { error: 'Not found' });
});

test('/api/conversations/[id] DELETE rejects linked parent with 409 HAS_LINKED_CHILDREN and returns 404 for missing id', async t => {
  const db = createConversationMessagesDb();
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE memory_tasks (id INTEGER PRIMARY KEY, conversation_id TEXT NOT NULL);
  `);
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at, parent_id, parent_seq_end)
    VALUES
      ('conv-child-late', 'char-a', '较晚子对话', '2026-07-11T00:05:00.000Z', '2026-07-11T00:05:00.000Z', 'conv-a', 1),
      ('conv-child-early', 'char-a', '较早子对话', '2026-07-11T00:02:00.000Z', '2026-07-11T00:02:00.000Z', 'conv-a', 1)
  `).run();
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES ('msg-parent', 'conv-a', 'user', '父对话消息', 3, '2026-07-11T00:01:00.000Z', 1, '{}')
  `).run();
  db.prepare("INSERT INTO memory_tasks VALUES (1, 'conv-a')").run();
  const route = loadRoute('../src/app/api/conversations/[id]/route.ts', db);

  const conflictResponse = await route.DELETE({}, {
    params: Promise.resolve({ id: 'conv-a' }),
  });
  const conflictPayload = await conflictResponse.json();
  assert.equal(conflictResponse.status, 409);
  assert.equal(conflictPayload.code, 'HAS_LINKED_CHILDREN');
  assert.equal(typeof conflictPayload.error, 'string');
  assert.deepEqual(conflictPayload.children, [
    { id: 'conv-child-early', title: '较早子对话' },
    { id: 'conv-child-late', title: '较晚子对话' },
  ]);
  assert.ok(db.prepare('SELECT id FROM conversations WHERE id = ?').get('conv-a'));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages WHERE conversation_id = ?').get('conv-a').count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM memory_tasks WHERE conversation_id = ?').get('conv-a').count, 1);

  const missingResponse = await route.DELETE({}, {
    params: Promise.resolve({ id: 'conv-missing' }),
  });
  assert.equal(missingResponse.status, 404);
  assert.deepEqual(await missingResponse.json(), { error: 'Not found' });
});

test('/api/conversations/[id] PUT returns 400 on invalid JSON, schema failures, and empty payloads', async t => {
  const db = createConversationDb({ count: 1 });
  t.after(() => db.close());
  const route = loadRoute('../src/app/api/conversations/[id]/route.ts', db);
  const before = db.prepare('SELECT * FROM conversations WHERE id = ?').get('conv-00');

  const invalidJsonResponse = await route.PUT(
    {
      async json() {
        throw new SyntaxError('Unexpected token');
      },
    },
    { params: Promise.resolve({ id: 'conv-00' }) },
  );
  assert.equal(invalidJsonResponse.status, 400);
  assert.deepEqual(await invalidJsonResponse.json(), { error: 'Invalid JSON body' });

  const invalidSchemaResponse = await route.PUT(
    jsonRequest({ title: 123, ignore_memory: 'yes' }),
    { params: Promise.resolve({ id: 'conv-00' }) },
  );
  const invalidSchemaPayload = await invalidSchemaResponse.json();
  assert.equal(invalidSchemaResponse.status, 400);
  assert.equal(invalidSchemaPayload.error, 'Invalid request body');
  assert.ok(invalidSchemaPayload.fieldErrors && Object.keys(invalidSchemaPayload.fieldErrors).length > 0);

  const emptyPayloadResponse = await route.PUT(
    jsonRequest({}),
    { params: Promise.resolve({ id: 'conv-00' }) },
  );
  assert.equal(emptyPayloadResponse.status, 400);
  assert.deepEqual(await emptyPayloadResponse.json(), { error: 'No fields to update' });

  assert.deepEqual(db.prepare('SELECT * FROM conversations WHERE id = ?').get('conv-00'), before);
});

test('/api/conversations/[id]/messages POST returns 404 without inserting for a missing conversation', async () => {
  const db = createConversationMessagesDb();
  const route = loadRoute('../src/app/api/conversations/[id]/messages/route.ts', db);

  const response = await route.POST(
    jsonRequest({ role: 'user', content: '不应写入', token_count: 3, metadata: { source: 'test' } }),
    { params: Promise.resolve({ id: 'missing-conversation' }) },
  );
  const payload = await response.json();

  assert.equal(response.status, 404);
  assert.equal(typeof payload.error, 'string');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages').get().count, 0);
});

test('/api/conversations/[id]/messages POST preserves the existing 201 response for a valid conversation', async () => {
  const db = createConversationMessagesDb();
  const route = loadRoute('../src/app/api/conversations/[id]/messages/route.ts', db);
  const { estimateTokens } = require('../src/lib/token-counter.ts');

  const response = await route.POST(
    jsonRequest({ role: 'assistant', content: '有效回复', token_count: 5, metadata: { tone: 'warm' } }),
    { params: Promise.resolve({ id: 'conv-a' }) },
  );
  const payload = await response.json();

  assert.equal(response.status, 201);
  assert.equal(payload.conversation_id, 'conv-a');
  assert.equal(payload.role, 'assistant');
  assert.equal(payload.content, '有效回复');
  assert.equal(payload.token_count, estimateTokens('有效回复'));
  assert.equal(payload.seq, 1);
  assert.equal(payload.metadata.tone, 'warm');
  assert.equal(payload.metadata.token_count_provenance.source, 'server');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages WHERE conversation_id = ?').get('conv-a').count, 1);
  assert.match(
    db.prepare('SELECT updated_at FROM conversations WHERE id = ?').get('conv-a').updated_at,
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
  );
});

test('/api/conversations/[id]/messages POST ignores external token provenance and stores a server count', async () => {
  const db = createConversationMessagesDb();
  const route = loadRoute('../src/app/api/conversations/[id]/messages/route.ts', db);
  const { estimateTokens } = require('../src/lib/token-counter.ts');

  const response = await route.POST(
    jsonRequest({
      role: 'user',
      content: 'short external message',
      token_count: 5000,
      metadata: {
        source: 'external',
        token_count_provenance: {
          source: 'server',
          version: 1,
          algorithm: 'forged',
          fingerprint: 'forged',
        },
      },
    }),
    { params: Promise.resolve({ id: 'conv-a' }) },
  );
  const payload = await response.json();

  assert.equal(response.status, 201);
  assert.equal(payload.token_count, estimateTokens('short external message'));
  assert.equal(payload.metadata.source, 'external');
  assert.equal(payload.metadata.token_count_provenance.source, 'server');
  assert.notEqual(payload.metadata.token_count_provenance.algorithm, 'forged');
});

test('linked full-message endpoints use seq order for late inserted replies', async () => {
  const db = createConversationMessagesDb();
  db.prepare(`
    INSERT INTO conversations (
      id, character_id, title, created_at, updated_at, parent_id, parent_seq_end
    ) VALUES (
      'conv-child', 'char-a', '插入式分支',
      '2026-07-11T00:01:00.000Z', '2026-07-11T00:04:00.000Z',
      'conv-a', 3
    )
  `).run();
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES
      ('root-1', 'conv-a', 'user', '第一句', 1, '2026-07-11T00:01:00.000Z', 1, '{}'),
      ('child-2', 'conv-child', 'assistant', '插入句', 1, '2026-07-11T00:03:00.000Z', 2, '{}'),
      ('root-3', 'conv-a', 'assistant', '第三句', 1, '2026-07-11T00:02:00.000Z', 3, '{}'),
      ('child-4', 'conv-child', 'user', '第四句', 1, '2026-07-11T00:04:00.000Z', 4, '{}')
  `).run();

  const messagesRoute = loadRoute('../src/app/api/messages/route.ts', db);
  const allResponse = await messagesRoute.GET(requestFor(
    'http://test.local/api/messages?conversation_id=conv-child&all=1',
  ));
  const allPayload = await allResponse.json();
  assert.deepEqual(allPayload.map(message => message.id), [
    'root-1',
    'child-2',
    'root-3',
    'child-4',
  ]);

  const conversationMessagesRoute = loadRoute(
    '../src/app/api/conversations/[id]/messages/route.ts',
    db,
  );
  const nestedResponse = await conversationMessagesRoute.GET({}, {
    params: Promise.resolve({ id: 'conv-child' }),
  });
  const nestedPayload = await nestedResponse.json();
  assert.deepEqual(nestedPayload.map(message => message.id), [
    'root-1',
    'child-2',
    'root-3',
    'child-4',
  ]);
});

test('/api/messages around_message_id returns the target through the latest message without loading the whole conversation', async () => {
  const db = createConversationMessagesDb();
  const insert = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, 'conv-a', ?, ?, 1, ?, ?, '{}')
  `);
  for (let seq = 1; seq <= 10; seq += 1) {
    insert.run(`m${seq}`, seq % 2 ? 'user' : 'assistant', `message ${seq}`, `2026-07-11T00:00:${String(seq).padStart(2, '0')}.000Z`, seq);
  }
  const route = loadRoute('../src/app/api/messages/route.ts', db);
  const page = async query => (await route.GET(requestFor(
    `http://test.local/api/messages?conversation_id=conv-a&${query}`,
  ))).json();
  const ids = payload => payload.messages.map(message => message.id);

  // 目标早于最新一页：从目标取到最新，还能继续往上翻
  const old = await page('limit=3&around_message_id=m2');
  assert.deepEqual(ids(old), ['m2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10']);
  assert.equal(old.hasMore, true);
  assert.equal(old.oldestSeq, 2);
  assert.equal(old.unextractedCount, 5, 'the first-page counters are still included');

  // 目标就在最新一页：只取一整页，不因定位多拉
  const recent = await page('limit=3&around_message_id=m9');
  assert.deepEqual(ids(recent), ['m8', 'm9', 'm10']);
  assert.equal(recent.hasMore, true);

  // 目标不在视图内：退回最新一页
  const missing = await page('limit=3&around_message_id=nope');
  assert.deepEqual(ids(missing), ['m8', 'm9', 'm10']);
  assert.equal(missing.hasMore, true);

  // 整段不足一页：最新一页即全部
  const small = await page('limit=20&around_message_id=m2');
  assert.equal(small.messages.length, 10);
  assert.equal(small.hasMore, false);
});

test('/api/messages/[id] PUT refreshes token provenance after content and attachment edits', async () => {
  const db = createConversationMessagesDb();
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES ('msg-edit', 'conv-a', 'user', 'old content', 5000, '2026-07-11T00:00:01.000Z', 1, '{}')
  `).run();
  const route = loadRoute('../src/app/api/messages/[id]/route.ts', db);
  const { estimateTokens } = require('../src/lib/token-counter.ts');
  const attachment = {
    type: 'text',
    name: 'note.txt',
    data: 'attachment text',
    mimeType: 'text/plain',
  };

  const response = await route.PUT(
    jsonRequest({ content: 'edited content', attachments: [attachment] }),
    { params: Promise.resolve({ id: 'msg-edit' }) },
  );
  const payload = await response.json();
  const expectedText = 'edited content\n\n[附件: note.txt]\nattachment text';

  assert.equal(response.status, 200);
  assert.equal(payload.token_count, estimateTokens(expectedText));
  assert.deepEqual(payload.metadata.attachments, [attachment]);
  assert.equal(payload.metadata.token_count_provenance.source, 'server');
});

test('/api/messages/[id] PUT metadata merge honors explicit empty values for one-shot image fields', async t => {
  const db = createConversationMessagesDb();
  t.after(() => db.close());
  // 该消息 metadata 带本地生成图 URL，PUT 后会走孤儿文件检查，需要 characters 与 agent_messages 表
  db.exec(`
    CREATE TABLE characters (id TEXT PRIMARY KEY, avatar_url TEXT);
    CREATE TABLE agent_messages (session_id TEXT, attachments_json TEXT);
  `);
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES ('msg-img', 'conv-a', 'assistant', 'reply', 3, '2026-07-11T00:00:01.000Z', 1, ?)
  `).run(JSON.stringify({
    inlineImagePrompt: '1girl, stale prompt',
    generatedImages: [{ id: 'img-1', url: '/api/files/generated/a.png', prompt: 'old' }],
  }));
  const assets = createRouteAssets(t, db, ['a.png']);
  const route = loadRoute('../src/app/api/messages/[id]/route.ts', db, assets);

  // 浅合并语义下缺失的 key 会保留旧值；客户端删光图片时必须发显式空值
  const response = await route.PUT(
    jsonRequest({ metadata: { generatedImages: [], inlineImagePrompt: '' } }),
    { params: Promise.resolve({ id: 'msg-img' }) },
  );

  assert.equal(response.status, 200);
  const stored = JSON.parse(
    db.prepare('SELECT metadata FROM messages WHERE id = ?').get('msg-img').metadata,
  );
  assert.deepEqual(stored.generatedImages, []);
  assert.equal(stored.inlineImagePrompt, '');
  assert.equal(assets.exists('a.png'), false);
  assert.deepEqual((await response.json()).deletedUrls, [
    '/generated/a.png',
    '/api/files/generated/a.png',
  ]);
});

test('/api/messages/[id] DELETE returns the owning conversation id for precise cache invalidation', async () => {
  const db = createConversationMessagesDb();
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES ('msg-delete', 'conv-a', 'assistant', 'delete me', 2, '2026-07-11T00:00:01.000Z', 1, '{}')
  `).run();
  const route = loadRoute('../src/app/api/messages/[id]/route.ts', db);

  const response = await route.DELETE(
    jsonRequest({}),
    { params: Promise.resolve({ id: 'msg-delete' }) },
  );
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload, {
    ok: true,
    deleted: 'message',
    conversation_id: 'conv-a',
    deletedUrls: [],
  });
});

test('/api/messages/[id] PUT switches valid activeVersion with token provenance and ignores out-of-range index', async t => {
  const db = createConversationMessagesDb();
  t.after(() => db.close());
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES ('msg-ver', 'conv-a', 'assistant', 'first reply', 999, '2026-07-11T00:00:01.000Z', 1, ?)
  `).run(JSON.stringify({
    activeVersion: 0,
    versions: [
      { content: 'first reply', token_count: 999 },
      { content: 'second assistant version with updated text', token_count: 888 },
    ],
  }));
  const route = loadRoute('../src/app/api/messages/[id]/route.ts', db);
  const { estimateTokens } = require('../src/lib/token-counter.ts');

  const switchResponse = await route.PUT(
    jsonRequest({ activeVersion: 1 }),
    { params: Promise.resolve({ id: 'msg-ver' }) },
  );
  const switchPayload = await switchResponse.json();
  const expectedTokens = estimateTokens('second assistant version with updated text');

  assert.equal(switchResponse.status, 200);
  assert.equal(switchPayload.content, 'second assistant version with updated text');
  assert.equal(switchPayload.token_count, expectedTokens);
  assert.equal(switchPayload.metadata.activeVersion, 1);
  assert.equal(switchPayload.metadata.versions[1].token_count, expectedTokens);
  assert.equal(switchPayload.metadata.token_count_provenance.source, 'server');

  const snapshotAfterValid = db.prepare('SELECT content, token_count, metadata FROM messages WHERE id = ?').get('msg-ver');

  const outOfRangeResponse = await route.PUT(
    jsonRequest({ activeVersion: 5 }),
    { params: Promise.resolve({ id: 'msg-ver' }) },
  );
  assert.equal(outOfRangeResponse.status, 200);
  assert.deepEqual(
    db.prepare('SELECT content, token_count, metadata FROM messages WHERE id = ?').get('msg-ver'),
    snapshotAfterValid,
  );
});

test('/api/messages/[id] PUT rejects imageUpdateIds additions exceeding MAX_MESSAGE_GENERATED_IMAGES with 400', async t => {
  const db = createConversationMessagesDb();
  t.after(() => db.close());
  const { MAX_MESSAGE_GENERATED_IMAGES } = require('../src/lib/schemas.ts');
  const existingImages = Array.from({ length: MAX_MESSAGE_GENERATED_IMAGES }, (_, index) => ({
    id: `img-${index}`,
    prompt: `prompt ${index}`,
    url: `/api/files/generated/img-${index}.png`,
  }));
  const initialMetadata = JSON.stringify({ generatedImages: existingImages });
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES ('msg-img-cap', 'conv-a', 'assistant', 'reply', 3, '2026-07-11T00:00:01.000Z', 1, ?)
  `).run(initialMetadata);
  const route = loadRoute('../src/app/api/messages/[id]/route.ts', db);

  const response = await route.PUT(
    jsonRequest({
      imageUpdateIds: ['img-overflow'],
      metadata: {
        generatedImages: [
          {
            id: 'img-overflow',
            prompt: 'overflow image',
            url: '/api/files/generated/img-overflow.png',
          },
        ],
      },
    }),
    { params: Promise.resolve({ id: 'msg-img-cap' }) },
  );
  const payload = await response.json();

  assert.equal(response.status, 400);
  assert.equal(
    payload.error,
    `A message can contain at most ${MAX_MESSAGE_GENERATED_IMAGES} generated images`,
  );
  assert.equal(
    db.prepare('SELECT metadata FROM messages WHERE id = ?').get('msg-img-cap').metadata,
    initialMetadata,
  );
});

test('/api/messages/[id] PUT metadata merge with attachments recomputes token_count and provenance from latest content', async t => {
  const db = createConversationMessagesDb();
  t.after(() => db.close());
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES ('msg-meta-attach', 'conv-a', 'user', 'initial message', 9999, '2026-07-11T00:00:01.000Z', 1, '{}')
  `).run();
  const route = loadRoute('../src/app/api/messages/[id]/route.ts', db);
  const { estimateTokens } = require('../src/lib/token-counter.ts');
  const firstAttachment = {
    type: 'text',
    name: 'memo.txt',
    data: 'attached text body',
    mimeType: 'text/plain',
  };

  const combinedResponse = await route.PUT(
    jsonRequest({
      content: 'latest user content',
      metadata: { attachments: [firstAttachment], tag: 'merged' },
    }),
    { params: Promise.resolve({ id: 'msg-meta-attach' }) },
  );
  const combinedPayload = await combinedResponse.json();
  const expectedCombined = 'latest user content\n\n[附件: memo.txt]\nattached text body';

  assert.equal(combinedResponse.status, 200);
  assert.equal(combinedPayload.content, 'latest user content');
  assert.equal(combinedPayload.token_count, estimateTokens(expectedCombined));
  assert.deepEqual(combinedPayload.metadata.attachments, [firstAttachment]);
  assert.equal(combinedPayload.metadata.tag, 'merged');
  assert.equal(combinedPayload.metadata.token_count_provenance.source, 'server');

  const secondAttachment = {
    type: 'text',
    name: 'second.txt',
    data: 'replacement attachment text',
    mimeType: 'text/plain',
  };
  const metadataOnlyResponse = await route.PUT(
    jsonRequest({ metadata: { attachments: [secondAttachment] } }),
    { params: Promise.resolve({ id: 'msg-meta-attach' }) },
  );
  const metadataOnlyPayload = await metadataOnlyResponse.json();
  const expectedMetadataOnly = 'latest user content\n\n[附件: second.txt]\nreplacement attachment text';

  assert.equal(metadataOnlyResponse.status, 200);
  assert.equal(metadataOnlyPayload.token_count, estimateTokens(expectedMetadataOnly));
  assert.deepEqual(metadataOnlyPayload.metadata.attachments, [secondAttachment]);
  assert.equal(metadataOnlyPayload.metadata.token_count_provenance.source, 'server');
});

test('/api/messages/[id] DELETE removes only the active version, clamps activeVersion, and preserves sibling assets', async t => {
  const db = createConversationMessagesDb();
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE characters (id TEXT PRIMARY KEY, avatar_url TEXT);
    CREATE TABLE agent_messages (session_id TEXT, attachments_json TEXT);
  `);
  const v0Content = 'version 0 ![shared](/api/files/generated/shared.png)';
  const v1Content = 'version 1 ![shared](/api/files/generated/shared.png) ![v1](/api/files/generated/v1-only.png)';
  const v2Content = 'version 2 ![v2](/api/files/generated/v2-only.png)';
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES ('msg-multi', 'conv-a', 'assistant', ?, 999, '2026-07-11T00:00:01.000Z', 1, ?)
  `).run(
    v2Content,
    JSON.stringify({
      activeVersion: 2,
      versions: [
        { content: v0Content, token_count: 100 },
        { content: v1Content, token_count: 200 },
        { content: v2Content, token_count: 300 },
      ],
    }),
  );
  const assets = createRouteAssets(t, db, ['shared.png', 'v1-only.png', 'v2-only.png']);
  const route = loadRoute('../src/app/api/messages/[id]/route.ts', db, assets);
  const { estimateTokens } = require('../src/lib/token-counter.ts');

  const firstDelete = await route.DELETE(
    jsonRequest({}),
    { params: Promise.resolve({ id: 'msg-multi' }) },
  );
  const firstPayload = await firstDelete.json();

  assert.equal(firstDelete.status, 200);
  assert.equal(firstPayload.ok, true);
  assert.equal(firstPayload.deleted, 'version');
  assert.equal(firstPayload.conversation_id, 'conv-a');
  assert.equal(firstPayload.message.content, v1Content);
  assert.equal(firstPayload.message.token_count, estimateTokens(v1Content));
  assert.equal(firstPayload.message.metadata.activeVersion, 1);
  assert.equal(firstPayload.message.metadata.versions.length, 2);
  assert.equal(firstPayload.message.metadata.versions[0].content, v0Content);
  assert.equal(firstPayload.message.metadata.versions[1].content, v1Content);
  assert.equal(firstPayload.message.metadata.versions[1].token_count, estimateTokens(v1Content));
  assert.equal(firstPayload.message.metadata.token_count_provenance.source, 'server');
  assert.deepEqual(firstPayload.deletedUrls, [
    '/generated/v2-only.png',
    '/api/files/generated/v2-only.png',
  ]);
  assert.equal(assets.exists('v2-only.png'), false);
  assert.equal(assets.exists('v1-only.png'), true);
  assert.equal(assets.exists('shared.png'), true);

  const secondDelete = await route.DELETE(
    jsonRequest({}),
    { params: Promise.resolve({ id: 'msg-multi' }) },
  );
  const secondPayload = await secondDelete.json();

  assert.equal(secondDelete.status, 200);
  assert.equal(secondPayload.ok, true);
  assert.equal(secondPayload.deleted, 'version');
  assert.equal(secondPayload.message.content, v0Content);
  assert.equal(secondPayload.message.token_count, estimateTokens(v0Content));
  assert.equal(secondPayload.message.metadata.activeVersion, 0);
  assert.equal(secondPayload.message.metadata.versions.length, 1);
  assert.equal(secondPayload.message.metadata.token_count_provenance.source, 'server');
  assert.deepEqual(secondPayload.deletedUrls, [
    '/generated/v1-only.png',
    '/api/files/generated/v1-only.png',
  ]);
  assert.equal(assets.exists('v1-only.png'), false);
  assert.equal(assets.exists('shared.png'), true);
});

test('/api/summarize uses one ISO timestamp for the summary message and conversation updated_at', async () => {
  let insertedAt;
  let updatedAt;
  let insertedSummary;
  const db = {
    prepare(sql) {
      if (sql.includes('SELECT * FROM conversations WHERE id = ?')) {
        return { get: () => ({ character_id: 'char-a', title: '测试对话' }) };
      }
      if (sql.includes('SELECT * FROM characters WHERE id = ?')) {
        return {
          get: () => ({
            id: 'char-a',
            name: '艾莉丝',
            basic_info: '',
            personality: '',
            scenario: '',
            other_info: '',
          }),
        };
      }
      if (sql.includes('SELECT * FROM messages WHERE conversation_id = ?')) {
        return {
          all: () => [
            { id: 'u-1', conversation_id: 'conv-a', role: 'user', content: '你好', token_count: 1, created_at: '2026-07-11T00:00:00.000Z', seq: 1, metadata: '{}' },
            { id: 'a-1', conversation_id: 'conv-a', role: 'assistant', content: '主人好', token_count: 1, created_at: '2026-07-11T00:00:01.000Z', seq: 2, metadata: '{}' },
          ],
        };
      }
      if (sql.includes('SELECT MAX(seq)')) {
        return { get: () => ({ m: 2 }) };
      }
      if (sql.includes('INSERT INTO messages')) {
        return {
          run(id, conversationId, content, tokenCount, createdAt, seq, metadata) {
            insertedAt = createdAt;
            insertedSummary = { id, conversationId, content, tokenCount, createdAt, seq, metadata };
          },
        };
      }
      if (sql.includes('UPDATE conversations SET updated_at')) {
        return {
          run(value, conversationId) {
            updatedAt = value;
            assert.equal(conversationId, 'conv-a');
          },
        };
      }
      // 链式对话解析：本用例都是无 parent 的普通对话
      if (sql.includes('parent_seq_end FROM conversations')) {
        return { get: () => ({ parent_id: null, parent_seq_end: null }) };
      }
      if (sql.includes('SELECT parent_seq_end AS m')) {
        return { get: () => ({ m: null }) };
      }
      if (sql.includes('SELECT MAX(parent_seq_end) AS m')) {
        return { get: () => ({ m: null }) };
      }
      if (sql.includes('FROM conversations WHERE parent_id = ?')) {
        return { all: () => [] };
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
    transaction(fn) {
      return (...args) => fn(...args);
    },
  };
  const route = requireFreshWithMocks('../src/app/api/summarize/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
    '@/lib/settings': {
      loadSettings: () => ({
        api_base: 'https://llm.example/v1', api_key: 'secret', model: 'model-a', max_tokens: 1024, temperature: 0.7,
      }),
    },
    '@/lib/api-client': {
      REASONING_SAFE_MAX_TOKENS: 1024,
      sanitizeUpstreamError: value => value,
      upstreamStreamError: require('../src/lib/api-client.ts').upstreamStreamError,
    },
    '@/lib/ssrf-guard': {
      safeFetch: async () => ({ ok: true, body: { getReader: () => ({ cancel: async () => {} }) } }),
    },
    '@/lib/sse-parser': {
      parseSseStream: async (_reader, onEvent) => onEvent({ text: '这是总结。' }),
    },
    '@/lib/memory-profile': {
      readMemoryProfile: () => null,
      renderMemoryProfile: () => '',
    },
  });

  const response = await route.POST(jsonRequest({ conversation_id: 'conv-a' }));
  const payload = await response.json();

  assert.equal(response.status, 200, payload.error);
  assert.equal(payload.ok, true);
  assert.match(insertedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(updatedAt, insertedAt);
  assert.equal(payload.summarizedCount, 2);
  assert.equal(payload.message.role, 'system');
  assert.equal(payload.message.content, '这是总结。');
  const { estimateTokens } = require('../src/lib/token-counter.ts');
  assert.equal(payload.message.token_count, estimateTokens('这是总结。'));
  assert.deepEqual(payload.message.metadata.summarizedIds, ['u-1', 'a-1']);
  assert.equal(payload.message.metadata.isSummary, true);
  assert.equal(payload.message.metadata.token_count_provenance.source, 'server');
  assert.equal(insertedSummary.conversationId, 'conv-a');
  assert.equal(insertedSummary.content, '这是总结。');
  assert.equal(insertedSummary.tokenCount, estimateTokens('这是总结。'));
  assert.equal(insertedSummary.seq, 3);
  assert.deepEqual(JSON.parse(insertedSummary.metadata), payload.message.metadata);
});

test('/api/messages/search LIKE fallback treats percent and underscore as literal characters', async () => {
  const route = loadRoute('../src/app/api/messages/search/route.ts', createSearchDb());

  const percentResponse = await route.GET(requestFor('http://test.local/api/messages/search?q=100%25&limit=10'));
  const percentPayload = await percentResponse.json();
  const underscoreResponse = await route.GET(requestFor('http://test.local/api/messages/search?q=A_B&limit=10'));
  const underscorePayload = await underscoreResponse.json();

  assert.equal(percentResponse.status, 200);
  assert.deepEqual(percentPayload.results.map(result => result.messageId), ['msg-literal-percent']);
  assert.equal(underscoreResponse.status, 200);
  assert.deepEqual(underscorePayload.results.map(result => result.messageId), ['msg-literal-underscore']);
});

test('/api/messages/search binds exact FTS highlight ranges to every result', async () => {
  const route = loadRoute('../src/app/api/messages/search/route.ts', createSearchDb());
  const cases = [
    ['cafe', 'msg-diacritic', [{ start: 10, end: 14, text: 'café' }]],
    ['hello%20world', 'msg-phrase-punctuation', [{ start: 11, end: 23, text: 'hello, world' }]],
    ['hel*', 'msg-prefix', [{ start: 4, end: 10, text: 'helper' }]],
  ];

  for (const [encodedQuery, expectedMessageId, expectedTerms] of cases) {
    const response = await route.GET(requestFor(
      `http://test.local/api/messages/search?q=${encodedQuery}&limit=10`,
    ));
    const payload = await response.json();

    assert.equal(response.status, 200);
    const result = payload.results.find(item => item.messageId === expectedMessageId);
    assert.ok(result, `expected ${expectedMessageId} to be returned for ${encodedQuery}`);
    assert.deepEqual(result.highlightRanges, expectedTerms);
  }
});

test('/api/messages/search marks date-only results as having no body highlight ranges', async () => {
  const route = loadRoute('../src/app/api/messages/search/route.ts', createSearchDb());

  const response = await route.GET(requestFor(
    'http://test.local/api/messages/search?q=2026-06-07&limit=20',
  ));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.ok(payload.results.length > 0);
  assert.ok(payload.results.every(result => Array.isArray(result.highlightRanges) && result.highlightRanges.length === 0));
});

test('/api/messages/search jumps to the first local message across the character’s chats', async t => {
  const db = createSearchDb();
  t.after(() => db.close());
  db.exec(`
    INSERT INTO characters (id, name) VALUES ('char-b', 'Other');
    INSERT INTO conversations (id, character_id, title)
      VALUES ('conv-b', 'char-b', 'Other'), ('conv-c', 'char-a', 'Earlier');
    INSERT INTO messages (id, conversation_id, role, content, created_at, seq) VALUES
      ('other', 'conv-b', 'user', 'other', '2026-06-06T16:00:00.000Z', 1),
      ('text', 'conv-a', 'user', '2026-06-07', '2026-06-06T15:59:59.999Z', 0),
      ('later', 'conv-c', 'assistant', 'later', '2026-06-06T16:00:01.000Z', 2),
      ('first', 'conv-c', 'user', 'first', '2026-06-06T16:00:01.000Z', 1);
  `);
  const route = loadRoute('../src/app/api/messages/search/route.ts', db);
  const response = await route.GET(requestFor(
    'http://test.local/api/messages/search?q=2026-06-07&limit=1&characterId=char-a&timeZone=Asia%2FShanghai',
  ));
  const payload = await response.json();
  assert.equal(payload.hasMore, true);
  assert.deepEqual(payload.results.map(item => [item.conversationId, item.messageId]), [['conv-c', 'first']]);
});

test('/api/messages/search 月历只列出当前角色按设备时区有可跳转消息的日期', async t => {
  const db = createSearchDb();
  t.after(() => db.close());
  db.exec(`
    INSERT INTO characters (id, name) VALUES ('char-b', 'Other');
    INSERT INTO conversations (id, character_id, title)
      VALUES ('conv-b', 'char-b', 'Other'), ('conv-c', 'char-a', 'Second');
    INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES
      ('outside', 'conv-a', 'user', '上月', '2024-01-31T15:59:59.999Z'),
      ('first', 'conv-c', 'assistant', '月初', '2024-01-31T16:00:00.000Z'),
      ('same', 'conv-a', 'user', '同一天', '2024-02-01T01:00:00.000Z'),
      ('note', 'conv-c', 'system', '备注', '2024-02-02T01:00:00.000Z'),
      ('other', 'conv-b', 'user', '其他角色', '2024-02-03T00:00:00.000Z'),
      ('last', 'conv-a', 'user', '闰日', '2024-02-29T15:59:59.999Z'),
      ('after', 'conv-a', 'assistant', '下月', '2024-02-29T16:00:00.000Z');
  `);
  const route = loadRoute('../src/app/api/messages/search/route.ts', db);
  const url = 'http://test.local/api/messages/search?characterId=char-a&timeZone=Asia%2FShanghai&month=';
  const response = await route.GET(requestFor(url + '2024-02'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { days: [1, 29] });
  assert.deepEqual(await (await route.GET(requestFor(url + '2024-04'))).json(), { days: [] });
});

test('/api/messages/search 月历与跳转按实际发送时间处理导入的时区偏移和 SQLite 时间戳', async t => {
  const db = createSearchDb();
  t.after(() => db.close());
  db.exec(`
    INSERT INTO messages (id, conversation_id, role, content, created_at, seq) VALUES
      ('west', 'conv-a', 'user', '上月跨日', '2024-01-31T19:00:00-05:00', 1),
      ('east', 'conv-a', 'assistant', '次日跨日', '2024-02-02T00:05:00.000+08:00', 2),
      ('utc', 'conv-a', 'user', '同一时刻', '2024-02-01T16:05:00.000Z', 3),
      ('last', 'conv-a', 'assistant', '当天最后', '2024-02-01T23:59:59.999Z', 4),
      ('sqlite', 'conv-a', 'user', '旧时间格式', '2024-02-03 00:05:00', 5);
  `);
  const route = loadRoute('../src/app/api/messages/search/route.ts', db);
  const url = 'http://test.local/api/messages/search?characterId=char-a&timeZone=UTC&';
  const month = await route.GET(requestFor(url + 'month=2024-02'));
  assert.deepEqual(await month.json(), { days: [1, 3] });
  const day = await route.GET(requestFor(url + 'q=2024-02-01'));
  assert.deepEqual((await day.json()).results.map(item => item.messageId), ['west', 'east', 'utc', 'last']);
  const legacy = await route.GET(requestFor(url + 'q=2024-02-03'));
  assert.deepEqual((await legacy.json()).results.map(item => item.messageId), ['sqlite']);
});

test('/api/messages/search 月历拒绝缺失角色或无效的年月', async t => {
  const db = createSearchDb();
  t.after(() => db.close());
  const route = loadRoute('../src/app/api/messages/search/route.ts', db);
  for (const query of ['month=2024-02', 'month=&characterId=a', 'month=2024-13&characterId=a', 'month=2024-00&characterId=a']) {
    const response = await route.GET(requestFor('http://test.local/api/messages/search?' + query));
    assert.equal(response.status, 400);
  }
});

test('/api/messages/search keeps 1-2 code point Chinese queries on LIKE', async () => {
  const db = createSearchDb();
  const preparedSql = [];
  const route = loadRoute('../src/app/api/messages/search/route.ts', {
    prepare(sql) {
      preparedSql.push(sql);
      return db.prepare(sql);
    },
  });

  const response = await route.GET(requestFor(
    'http://test.local/api/messages/search?q=%E4%B8%BB%E4%BA%BA&limit=10',
  ));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(
    payload.results.map(result => result.messageId),
    ['msg-cjk-newest', 'msg-cjk-middle', 'msg-cjk-oldest', 'msg-cjk-short-only'],
  );
  assert.equal(preparedSql.some(sql => sql.includes('messages_fts_trigram MATCH')), false);
  assert.ok(preparedSql.some(sql => sql.includes('m.content LIKE ?')));
});

test('/api/messages/search uses trigram for 3+ code point Chinese with LIKE-equivalent ordering and pagination', async () => {
  const db = createSearchDb();
  const preparedSql = [];
  const route = loadRoute('../src/app/api/messages/search/route.ts', {
    prepare(sql) {
      preparedSql.push(sql);
      return db.prepare(sql);
    },
  });
  const baseline = db.prepare(`
    SELECT m.id
    FROM messages m
    WHERE m.content LIKE ? ESCAPE '\\' AND m.role IN ('user', 'assistant')
    ORDER BY m.created_at DESC, m.seq DESC, m.id DESC
    LIMIT ? OFFSET ?
  `);

  for (const offset of [0, 1]) {
    const response = await route.GET(requestFor(
      `http://test.local/api/messages/search?q=%E4%B8%BB%E4%BA%BA%E4%BB%8A%E5%A4%A9&limit=2&offset=${offset}`,
    ));
    const payload = await response.json();
    const likeRows = baseline.all('%主人今天%', 3, offset);
    const expectedHasMore = likeRows.length > 2;

    assert.equal(response.status, 200);
    assert.deepEqual(
      payload.results.map(result => result.messageId),
      likeRows.slice(0, 2).map(row => row.id),
    );
    assert.equal(payload.hasMore, expectedHasMore);
  }

  assert.ok(preparedSql.some(sql => sql.includes('messages_fts_trigram MATCH')));
  assert.equal(preparedSql.some(sql => sql.includes('m.content LIKE ?')), false);
});

test('/api/messages/search indexed paths are visible to SQLite query planning', () => {
  const db = createSearchDb();
  const trigramPlan = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT m.id
    FROM messages_fts_trigram fts
    JOIN messages m ON m.id = fts.id
    WHERE messages_fts_trigram MATCH ? AND m.role IN ('user', 'assistant')
    ORDER BY m.created_at DESC
    LIMIT ? OFFSET ?
  `).all('"主人今天"', 3, 0);
  const datePlan = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT m.id
    FROM messages m
    WHERE m.created_at >= ? AND m.created_at <= ?
      AND m.role IN ('user', 'assistant')
    ORDER BY m.created_at ASC
    LIMIT ? OFFSET ?
  `).all('2026-06-07T00:00:00.000Z', '2026-06-07T23:59:59.999Z', 3, 0);

  assert.ok(trigramPlan.some(row => /SCAN fts VIRTUAL TABLE INDEX/.test(String(row.detail))));
  assert.ok(datePlan.some(row => String(row.detail).includes('idx_messages_created_at')));
  assert.equal(datePlan.some(row => String(row.detail).includes('USE TEMP B-TREE FOR ORDER BY')), false);
});

test('/api/messages GET floors a fractional page limit before binding it to SQLite', async () => {
  const db = createConversationMessagesDb();
  const insert = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, 'conv-a', 'user', ?, 1, ?, ?, '{}')
  `);
  insert.run('msg-1', '第一条', '2026-07-11T00:00:01.000Z', 1);
  insert.run('msg-2', '第二条', '2026-07-11T00:00:02.000Z', 2);
  insert.run('msg-3', '第三条', '2026-07-11T00:00:03.000Z', 3);
  const route = loadRoute('../src/app/api/messages/route.ts', db);

  const response = await route.GET(requestFor(
    'http://test.local/api/messages?conversation_id=conv-a&limit=1.9',
  ));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload.messages.map(message => message.id), ['msg-3']);
  assert.equal(payload.hasMore, true);
});

test('/api/messages GET counts unprocessed users across a linked view with extraction semantics', async () => {
  const db = createConversationMessagesDb();
  db.prepare(`
    INSERT INTO conversations (
      id, character_id, title, created_at, updated_at, parent_id, parent_seq_end
    ) VALUES (
      'conv-child', 'char-a', '链式子对话',
      '2026-07-11T00:01:00.000Z', '2026-07-11T00:01:00.000Z', 'conv-a', 3
    )
  `).run();
  const insert = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, ?, 'user', ?, 1, ?, ?, ?)
  `);
  insert.run('parent-noop', 'conv-a', '已完成但没有记忆', '2026-07-11T00:00:01.000Z', 1, '{"memory_noop_extracted_at":"2026-07-11T00:00:01.000Z"}');
  insert.run('parent-string-flag', 'conv-a', '兼容旧 truthy 标记', '2026-07-11T00:00:02.000Z', 2, '{"memory_extracted":"yes"}');
  insert.run('parent-pending', 'conv-a', '祖先待提取', '2026-07-11T00:00:03.000Z', 3, '{}');
  insert.run('child-pending', 'conv-child', '子对话待提取', '2026-07-11T00:01:01.000Z', 4, '{}');
  const route = loadRoute('../src/app/api/messages/route.ts', db);

  const response = await route.GET(requestFor(
    'http://test.local/api/messages?conversation_id=conv-child&limit=10',
  ));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.unextractedCount, 2);
});

test('/api/messages older-page GET skips conversation-wide aggregates', async () => {
  const db = createConversationMessagesDb();
  const insert = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, 'conv-a', 'user', ?, ?, ?, ?, '{}')
  `);
  insert.run('msg-1', '第一条', 1, '2026-07-11T00:00:01.000Z', 1);
  insert.run('msg-2', '第二条', 2, '2026-07-11T00:00:02.000Z', 2);
  insert.run('msg-3', '第三条', 3, '2026-07-11T00:00:03.000Z', 3);
  const preparedSql = [];
  const trackedDb = {
    prepare(sql) {
      preparedSql.push(sql);
      return db.prepare(sql);
    },
  };
  const route = loadRoute('../src/app/api/messages/route.ts', trackedDb);

  const response = await route.GET(requestFor(
    'http://test.local/api/messages?conversation_id=conv-a&limit=1&before_seq=3',
  ));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload.messages.map(message => message.id), ['msg-2']);
  assert.equal(payload.hasMore, true);
  assert.equal(Object.hasOwn(payload, 'unextractedCount'), false);
  assert.equal(Object.hasOwn(payload, 'totalTokens'), false);
  assert.equal(preparedSql.some(sql => /COUNT\(\*\)|SUM\(token_count\)|isSummary/.test(sql)), false);
});

test('/api/messages from_seq refresh returns the whole loaded range beyond the 200-row page cap', async () => {
  const db = createConversationMessagesDb();
  const insert = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, 'conv-a', 'user', ?, 1, ?, ?, '{}')
  `);
  for (let seq = 1; seq <= 260; seq += 1) {
    insert.run(`msg-${seq}`, `第${seq}条`, new Date(Date.UTC(2026, 6, 11, 0, 0, seq)).toISOString(), seq);
  }
  const route = loadRoute('../src/app/api/messages/route.ts', db);

  // 往上翻到 seq 21 后刷新：必须拿回 21..260 共 240 条，而不是被钳成最新 200 条
  let payload = await (await route.GET(requestFor(
    'http://test.local/api/messages?conversation_id=conv-a&from_seq=21',
  ))).json();
  assert.equal(payload.messages.length, 240);
  assert.equal(payload.messages[0].id, 'msg-21');
  assert.equal(payload.messages.at(-1).id, 'msg-260');
  assert.equal(payload.oldestSeq, 21);
  assert.equal(payload.hasMore, true);

  payload = await (await route.GET(requestFor(
    'http://test.local/api/messages?conversation_id=conv-a&from_seq=1',
  ))).json();
  assert.equal(payload.messages.length, 260);
  assert.equal(payload.hasMore, false);
});

test('/api/messages from_seq refresh falls back to a pageable latest page when the loaded range was deleted', async () => {
  const db = createConversationMessagesDb();
  const insert = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, 'conv-a', 'user', '', 1, ?, ?, '{}')
  `);
  for (let seq = 1; seq <= 240; seq += 1) {
    insert.run(`msg-${seq}`, new Date(Date.UTC(2026, 6, 11, 0, 0, seq)).toISOString(), seq);
  }
  const route = loadRoute('../src/app/api/messages/route.ts', db);
  const initial = await (await route.GET(requestFor(
    'http://test.local/api/messages?conversation_id=conv-a&limit=80',
  ))).json();
  db.prepare('DELETE FROM messages WHERE seq >= ?').run(initial.oldestSeq);

  const refreshed = await (await route.GET(requestFor(
    `http://test.local/api/messages?conversation_id=conv-a&from_seq=${initial.oldestSeq}`,
  ))).json();
  assert.equal(refreshed.messages.length, 80);
  assert.equal(refreshed.messages[0].id, 'msg-81');
  assert.equal(refreshed.messages.at(-1).id, 'msg-160');
  assert.equal(refreshed.oldestSeq, 81);
  assert.equal(refreshed.hasMore, true);
  assert.equal(refreshed.unextractedCount, 160);
  assert.equal(refreshed.totalTokens, 160);

  const older = await (await route.GET(requestFor(
    `http://test.local/api/messages?conversation_id=conv-a&limit=80&before_seq=${refreshed.oldestSeq}`,
  ))).json();
  assert.equal(older.messages.length, 80);
  assert.equal(older.messages[0].id, 'msg-1');
  assert.equal(older.messages.at(-1).id, 'msg-80');
  assert.equal(older.hasMore, false);
  db.close();
});

test('/api/messages from_seq refresh keeps a truly empty conversation empty', async () => {
  const db = createConversationMessagesDb();
  const route = loadRoute('../src/app/api/messages/route.ts', db);

  const payload = await (await route.GET(requestFor(
    'http://test.local/api/messages?conversation_id=conv-a&from_seq=1',
  ))).json();
  assert.deepEqual(payload.messages, []);
  assert.equal(payload.hasMore, false);
  assert.equal(payload.oldestSeq, null);
  assert.equal(payload.unextractedCount, 0);
  assert.equal(payload.totalTokens, 0);
  db.close();
});

test('/api/messages empty from_seq fallback preserves the linked conversation scope', async () => {
  const db = createConversationMessagesDb();
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at, parent_id, parent_seq_end)
    VALUES ('conv-child', 'char-a', '链式子对话', '2026-07-11T00:01:00.000Z', '2026-07-11T00:01:00.000Z', 'conv-a', 130)
  `).run();
  const insert = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, ?, 'user', '', 1, ?, ?, '{}')
  `);
  for (let seq = 1; seq <= 160; seq += 1) {
    insert.run(`parent-${seq}`, 'conv-a', new Date(Date.UTC(2026, 6, 11, 0, 0, seq)).toISOString(), seq);
  }
  for (let seq = 131; seq <= 150; seq += 1) {
    insert.run(`child-${seq}`, 'conv-child', new Date(Date.UTC(2026, 6, 11, 0, 0, seq)).toISOString(), seq);
  }
  const route = loadRoute('../src/app/api/messages/route.ts', db);
  const initial = await (await route.GET(requestFor(
    'http://test.local/api/messages?conversation_id=conv-child&limit=20',
  ))).json();
  assert.equal(initial.oldestSeq, 131);
  db.prepare("DELETE FROM messages WHERE conversation_id = 'conv-child'").run();

  const payload = await (await route.GET(requestFor(
    `http://test.local/api/messages?conversation_id=conv-child&from_seq=${initial.oldestSeq}`,
  ))).json();
  assert.equal(payload.messages.length, 80);
  assert.equal(payload.messages[0].id, 'parent-51');
  assert.equal(payload.messages.at(-1).id, 'parent-130');
  assert.equal(payload.oldestSeq, 51);
  assert.equal(payload.hasMore, true);
  assert.equal(payload.unextractedCount, 130);
  assert.equal(payload.totalTokens, 130);
  db.close();
});

test('/api/messages/search floors fractional limit and offset before SQLite pagination', async () => {
  const route = loadRoute('../src/app/api/messages/search/route.ts', createSearchDb());

  const response = await route.GET(requestFor(
    'http://test.local/api/messages/search?q=%E8%AE%A2%E5%8D%95&limit=1.9&offset=0.9',
  ));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.results.length, 1);
  assert.equal(payload.hasMore, true);
});

test('/api/memory-profile init_from_memories batches sampled messages instead of querying assistant replies per user message', async () => {
  let capturedSourceText = '';
  let assistantLookupCount = 0;
  const db = {
    prepare(sql) {
      if (sql.includes('SELECT * FROM characters WHERE id = ?')) {
        return {
          get(characterId) {
            assert.equal(characterId, 'char-a');
            return {
              name: '艾莉丝',
              basic_info: '',
              personality: '',
              scenario: '',
              other_info: '',
              system_prompt: '',
            };
          },
        };
      }
      if (sql.includes("FROM memories WHERE character_id = ? AND status = 'active'")) {
        return {
          all(characterId) {
            assert.equal(characterId, 'char-a');
            return [{ content: '主人正在整理画像', category: '话题历史', importance: 0.8 }];
          },
        };
      }
      if (sql.includes('SELECT id FROM conversations WHERE character_id = ?')) {
        return {
          all(characterId) {
            assert.equal(characterId, 'char-a');
            return [{ id: 'conv-a' }];
          },
        };
      }
      if (sql.includes("role = 'user'")) {
        return {
          all(conversationId) {
            assert.equal(conversationId, 'conv-a');
            return [
              { id: 'user-1', content: '用户消息 1', created_at: '2026-06-07T00:00:00.000Z', seq: 1 },
              { id: 'user-2', content: '用户消息 2', created_at: '2026-06-07T00:02:00.000Z', seq: 3 },
            ];
          },
        };
      }
      if (sql.includes("role = 'assistant' AND created_at > ?")) {
        assistantLookupCount += 1;
        return {
          get(_conversationId, userCreatedAt) {
            return {
              content: `逐条查询回复 ${userCreatedAt}`,
              created_at: '2026-06-07T00:03:00.000Z',
            };
          },
        };
      }
      if (sql.includes('WITH sampled_users')) {
        return {
          all(...args) {
            assert.equal(args.at(-1), 'conv-a');
            return [
              { user_id: 'user-1', content: '批量查询回复 1', created_at: '2026-06-07T00:01:00.000Z', seq: 2 },
              { user_id: 'user-2', content: '批量查询回复 2', created_at: '2026-06-07T00:03:00.000Z', seq: 4 },
            ];
          },
        };
      }
      if (sql.includes("role IN ('user','assistant')")) {
        return {
          all(conversationId) {
            assert.equal(conversationId, 'conv-a');
            return [
              { role: 'user', content: '用户消息 1', created_at: '2026-06-07T00:00:00.000Z', seq: 1 },
              { role: 'assistant', content: '批量查询回复 1', created_at: '2026-06-07T00:01:00.000Z', seq: 2 },
              { role: 'user', content: '用户消息 2', created_at: '2026-06-07T00:02:00.000Z', seq: 3 },
              { role: 'assistant', content: '批量查询回复 2', created_at: '2026-06-07T00:03:00.000Z', seq: 4 },
            ];
          },
        };
      }
      // 链式对话解析：本用例都是无 parent 的普通对话
      if (sql.includes('parent_seq_end FROM conversations')) {
        return { get: () => ({ parent_id: null, parent_seq_end: null }) };
      }
      if (sql.includes('FROM conversations WHERE parent_id = ?')) {
        return { all: () => [] };
      }
      throw new Error(`unexpected sql: ${sql}`);
    },
  };
  const route = requireFreshWithMocks('../src/app/api/memory-profile/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
    // 画像构建按用户上报时区渲染对话时间戳；这里的 db 是按 SQL 分派的手写 stub，
    // 不认识 settings 表查询，故直接 mock 掉。
    '@/lib/settings': { loadSettings: () => ({ client_timezone: 'Asia/Tokyo' }) },
    '@/lib/memory-profile': {
      deleteMemoryProfileVersion: () => 0,
      enqueueMemoryProfileUpdate: () => ({ id: 1 }),
      enqueueMemoryProfilePatchExtraction: (_characterId, sourceText) => {
        capturedSourceText = sourceText;
        return { id: 42 };
      },
      getMemoryProfileTaskSummaries: () => [],
      getMemoryProfileUpdateTasks: () => [{ id: 42, status: 'done' }],
      getMemoryProfileVersions: () => [],
      getOrCreateMemoryProfile: characterId => ({ character_id: characterId }),
      processMemoryProfileUpdateTasks: async () => ({ processed: 1, skipped: 0, failed: 0, remaining: 0 }),
      readMemoryProfile: characterId => ({ character_id: characterId }),
      rollbackMemoryProfile: characterId => ({ character_id: characterId }),
      triggerMemoryProfileQueue: () => {},
    },
  });

  const response = await route.POST({
    nextUrl: new URL('http://test.local/api/memory-profile'),
    async json() {
      return { action: 'init_from_memories', character_id: 'char-a' };
    },
  });
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.ok, true);
  assert.equal(assistantLookupCount, 0);
  assert.match(capturedSourceText, /批量查询回复 1/);
  assert.match(capturedSourceText, /批量查询回复 2/);
});

test('/api/health GET returns non-sensitive service liveness metadata', async () => {
  const previousBuildSha = process.env.LUMIMUSE_BUILD_SHA;
  delete process.env.LUMIMUSE_BUILD_SHA;
  let readinessCalls = 0;
  const route = loadHealthRoute({
    '@/lib/readiness': {
      async checkReadiness() {
        readinessCalls += 1;
        throw new Error('liveness must not run readiness checks');
      },
    },
  });

  try {
    const response = await route.GET(requestFor('http://test.local/api/health'));
    const payload = await response.json();

    assert.equal(response.status, 200);
    assert.equal(payload.ok, true);
    assert.equal(readinessCalls, 0);
    assert.equal(payload.build, 'local');
    assert.equal(Object.hasOwn(payload, 'version'), false);
    assert.ok(!('api_key' in payload));
    assert.ok(!('ACCESS_PASSWORD' in payload));
  } finally {
    if (previousBuildSha === undefined) delete process.env.LUMIMUSE_BUILD_SHA;
    else process.env.LUMIMUSE_BUILD_SHA = previousBuildSha;
  }
});

test('/api/health returns the same explicit safe build SHA for liveness and readiness', async () => {
  const previousBuildSha = process.env.LUMIMUSE_BUILD_SHA;
  const sha = '0123456789abcdef0123456789abcdef01234567';
  process.env.LUMIMUSE_BUILD_SHA = sha.toUpperCase();
  const route = loadHealthRoute({
    '@/lib/readiness': {
      async checkReadiness() {
        return { database: true, data: true, generated: true, avatars: true, attachments: true };
      },
      isReady: checks => Object.values(checks).every(Boolean),
    },
  });

  try {
    const liveness = await route.GET(requestFor('http://test.local/api/health'));
    const readiness = await route.GET(requestFor('http://test.local/api/health?ready=1'));
    const livePayload = await liveness.json();
    const readyPayload = await readiness.json();

    assert.equal(livePayload.build, sha);
    assert.equal(readyPayload.build, sha);
    assert.equal(readyPayload.ready, true);
  } finally {
    if (previousBuildSha === undefined) delete process.env.LUMIMUSE_BUILD_SHA;
    else process.env.LUMIMUSE_BUILD_SHA = previousBuildSha;
  }
});

test('/api/health?ready=1 checks SQLite and all persistent directories for writability', async () => {
  const preparedSql = [];
  const accessed = [];
  const route = loadHealthRoute({
    '@/lib/db': {
      getDb() {
        return {
          prepare(sql) {
            preparedSql.push(sql);
            return { get: () => ({ value: 1 }) };
          },
        };
      },
    },
    'node:fs/promises': {
      async access(target, mode) {
        accessed.push({ target, mode });
      },
    },
  });

  const response = await route.GET(requestFor('http://test.local/api/health?ready=1'));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.ready, true);
  assert.deepEqual(payload.checks, {
    database: true,
    data: true,
    generated: true,
    avatars: true,
    attachments: true,
  });
  assert.deepEqual(preparedSql, ['SELECT 1']);
  assert.equal(accessed.length, 4);
  assert.deepEqual(
    accessed.map(entry => path.relative(root, entry.target).split(path.sep).join('/')),
    ['data', 'public/generated', 'public/avatars', 'public/attachments'],
  );
  assert.ok(accessed.every(entry => entry.mode === fs.constants.W_OK));
});

test('/api/health?ready=1 returns a safe 503 when SQLite is unavailable', async () => {
  const secret = 'SQLITE_CANTOPEN: E:\\private\\lumimuse.db?token=secret';
  const route = loadHealthRoute({
    '@/lib/db': {
      getDb() {
        throw new Error(secret);
      },
    },
    'node:fs/promises': { access: async () => {} },
  });

  const response = await route.GET(requestFor('http://test.local/api/health?ready=1'));
  const payload = await response.json();
  const serialized = JSON.stringify(payload);

  assert.equal(response.status, 503);
  assert.equal(payload.ok, false);
  assert.equal(payload.ready, false);
  assert.equal(payload.checks.database, false);
  assert.doesNotMatch(serialized, /private|lumimuse\.db|token|secret|SQLITE_CANTOPEN/i);
});

test('/api/health?ready=1 returns a safe 503 when a persistent directory is not writable', async () => {
  const secret = 'EACCES: permission denied, access E:\\private\\generated';
  const route = loadHealthRoute({
    '@/lib/db': {
      getDb() {
        return { prepare: () => ({ get: () => ({ value: 1 }) }) };
      },
    },
    'node:fs/promises': {
      async access(target) {
        if (target.endsWith(path.join('public', 'generated'))) throw new Error(secret);
      },
    },
  });

  const response = await route.GET(requestFor('http://test.local/api/health?ready=1'));
  const payload = await response.json();
  const serialized = JSON.stringify(payload);

  assert.equal(response.status, 503);
  assert.equal(payload.ok, false);
  assert.equal(payload.ready, false);
  assert.equal(payload.checks.generated, false);
  assert.equal(payload.checks.database, true);
  assert.doesNotMatch(serialized, /private|permission denied|EACCES/i);
});

test('Docker HEALTHCHECK uses readiness rather than liveness', () => {
  const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');

  assert.match(dockerfile, /\/api\/health\?ready=1/);
});

test('PUT /api/conversations/reorder preserves relative order of unloaded conversations after partial prefix', async () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE conversations (
        id TEXT PRIMARY KEY,
        character_id TEXT NOT NULL,
        title TEXT,
        sort_order INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const insert = db.prepare(`
      INSERT INTO conversations (id, character_id, title, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    insert.run('conv-1', 'char-a', 'First', 0, '2026-07-01T00:00:00.000Z', '2026-07-05T00:00:00.000Z');
    insert.run('conv-2', 'char-a', 'Second', 1, '2026-07-01T00:00:00.000Z', '2026-07-04T00:00:00.000Z');
    insert.run('conv-3', 'char-a', 'Third', 2, '2026-07-01T00:00:00.000Z', '2026-07-03T00:00:00.000Z');
    insert.run('conv-4', 'char-a', 'Fourth (unloaded)', 3, '2026-07-01T00:00:00.000Z', '2026-07-02T00:00:00.000Z');
    insert.run('conv-5', 'char-a', 'Fifth (unloaded, tie-break)', 3, '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z');
    insert.run('conv-other', 'char-b', 'Other char', 0, '2026-07-01T00:00:00.000Z', '2026-07-06T00:00:00.000Z');

    const route = loadRoute('../src/app/api/conversations/reorder/route.ts', db);
    const response = await route.PUT(
      jsonRequest(
        { character_id: 'char-a', ids: ['conv-3', 'conv-1', 'conv-2'] },
        'http://test.local/api/conversations/reorder',
      ),
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });

    const { CONVERSATION_LIST_ORDER } = require('../src/lib/conversation-order.ts');
    const ordered = db.prepare(`
      SELECT id, sort_order FROM conversations WHERE character_id = ? ORDER BY ${CONVERSATION_LIST_ORDER}
    `).all('char-a');
    assert.deepEqual(ordered, [
      { id: 'conv-3', sort_order: 0 },
      { id: 'conv-1', sort_order: 1 },
      { id: 'conv-2', sort_order: 2 },
      { id: 'conv-4', sort_order: 3 },
      { id: 'conv-5', sort_order: 4 },
    ]);

    // Other character's conversation must remain untouched
    const other = db.prepare('SELECT id, sort_order FROM conversations WHERE id = ?').get('conv-other');
    assert.deepEqual(other, { id: 'conv-other', sort_order: 0 });
  } finally {
    db.close();
  }
});
