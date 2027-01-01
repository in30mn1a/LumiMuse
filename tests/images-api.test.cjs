const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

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
      title TEXT NOT NULL,
      parent_id TEXT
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
    CREATE TABLE agent_messages (
      session_id TEXT,
      attachments_json TEXT
    );
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_generated_images
      ON messages(conversation_id, role, created_at DESC, seq DESC)
      WHERE role = 'assistant' AND metadata LIKE '%"generatedImages"%'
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

function loadRoute(db, options = {}) {
  const deletedAssetSpy = options.deletedAssetSpy ?? null;
  const localAssetStore = options.localAssetStore ?? {
    deleteUnreferencedLocalAssets: async (_db, urls) => {
      const list = [...urls];
      if (deletedAssetSpy) deletedAssetSpy.push(...list);
      return list;
    },
  };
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
    '@/lib/local-asset-store': localAssetStore,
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
  const { GET, DELETE } = loadRoute(db, { deletedAssetSpy: deletedAssets });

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

test('GET and DELETE /api/images use normalized generated_image_index without LIKE scans (EXPLAIN QUERY PLAN)', async () => {
  const db = createTestDb();
  try {
    seedTestDb(db);
    const prepared = [];
    const originalPrepare = db.prepare.bind(db);
    db.prepare = sql => {
      prepared.push(sql);
      return originalPrepare(sql);
    };

    const { GET, DELETE } = loadRoute(db);
    await GET(makeGetRequest('http://localhost/api/images'));
    await GET(makeGetRequest('http://localhost/api/images?characterId=char-alice'));
    await DELETE(makeDeleteRequest({ items: [{ url: '/api/files/generated/nonexistent.png' }] }));

    assert.equal(
      prepared.some(sql => sql.includes('%"generatedImages"%')),
      false,
      `SQL must not scan messages.metadata via LIKE '%"generatedImages"%': ${JSON.stringify(prepared)}`,
    );

    const indexQueries = prepared.filter(sql => sql.includes('FROM generated_image_index'));
    assert.ok(indexQueries.length >= 3, `expected generated_image_index SELECT queries, got: ${JSON.stringify(prepared)}`);
    for (const sql of indexQueries) {
      const bindCount = (sql.match(/\?/g) ?? []).length;
      const plan = originalPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(bindCount).fill('char-alice'));
      assert.ok(
        plan.some(row => String(row.detail).includes('idx_generated_image_index_')),
        `expected EXPLAIN QUERY PLAN to use a generated_image_index index, got: ${JSON.stringify(plan)} for SQL: ${sql}`,
      );
    }
  } finally {
    db.close();
  }
});

test('generated_image_index stays fast and accurate with 5,000+ unrelated messages and trigger updates', async () => {
  const db = createTestDb();
  try {
    seedTestDb(db);
    const insertMany = db.transaction(() => {
      const stmt = db.prepare(`
        INSERT INTO messages (id, conversation_id, role, content, created_at, seq, metadata)
        VALUES (?, 'conv-1', 'assistant', 'plain text message', '2026-01-01T00:00:00.000Z', ?, '{}')
      `);
      for (let i = 0; i < 5000; i += 1) {
        stmt.run(`bulk-msg-${i}`, 100 + i);
      }
    });
    insertMany();

    const { GET } = loadRoute(db);
    const res1 = await GET(makeGetRequest('http://localhost/api/images?page=1&pageSize=2'));
    assert.equal(res1.status, 200);
    assert.equal(res1.body.total, 3);
    assert.equal(res1.body.items.length, 2);

    // Insert a brand-new message with an image after migration -> trigger must index it immediately
    db.prepare(`
      INSERT INTO messages (id, conversation_id, role, content, created_at, seq, metadata)
      VALUES ('msg-new', 'conv-1', 'assistant', '', '2026-04-01T00:00:00.000Z', 9999, ?)
    `).run(JSON.stringify({
      generatedImages: [
        { id: 'img-new', url: '/api/files/generated/newest.png', prompt: 'freshly inserted' },
      ],
    }));

    const res2 = await GET(makeGetRequest('http://localhost/api/images?page=1&pageSize=2'));
    assert.equal(res2.body.total, 4);
    assert.equal(res2.body.items[0].url, '/api/files/generated/newest.png');

    // Delete that message -> trigger must remove it from generated_image_index
    db.prepare('DELETE FROM messages WHERE id = ?').run('msg-new');
    const res3 = await GET(makeGetRequest('http://localhost/api/images?page=1&pageSize=2'));
    assert.equal(res3.body.total, 3);
    assert.notEqual(res3.body.items[0].url, '/api/files/generated/newest.png');
  } finally {
    db.close();
  }
});

test('GET /api/images date filter splits days in user local timezone (UTC+8 midnight to 8am)', async t => {
  const previousTz = process.env.TZ;
  process.env.TZ = 'Asia/Shanghai';
  t.after(() => {
    if (previousTz === undefined) delete process.env.TZ;
    else process.env.TZ = previousTz;
  });

  const db = createTestDb();
  try {
    db.prepare('INSERT INTO characters (id, name) VALUES (?, ?)').run('char-tz', 'TZ');
    db.prepare('INSERT INTO conversations (id, character_id, title) VALUES (?, ?, ?)').run('conv-tz', 'char-tz', 'TZ chat');
    const insertMsg = db.prepare(`
      INSERT INTO messages (id, conversation_id, role, content, metadata, created_at, seq)
      VALUES (?, 'conv-tz', 'assistant', '', ?, ?, ?)
    `);
    const metaFor = name => JSON.stringify({
      generatedImages: [{ id: name, url: `/api/files/generated/${name}.png`, prompt: name }],
    });

    // 本地时间 2026-03-05 00:30（UTC 2026-03-04T16:30Z）与 07:59（UTC 2026-03-04T23:59Z）属于本地 3 月 5 日
    insertMsg.run('tz-0030', metaFor('tz-0030'), '2026-03-04T16:30:00.000Z', 1);
    insertMsg.run('tz-0759', metaFor('tz-0759'), '2026-03-04T23:59:00.000Z', 2);
    // SQLite datetime('now') 格式（无时区后缀，语义为 UTC）：本地 2026-03-05 02:15
    insertMsg.run('tz-sqlite', metaFor('tz-sqlite'), '2026-03-04 18:15:00', 3);
    // 边界外：本地 2026-03-04 23:59（UTC 15:59）与本地 2026-03-06 00:00（UTC 2026-03-05T16:00Z）
    insertMsg.run('tz-prev-2359', metaFor('tz-prev-2359'), '2026-03-04T15:59:00.000Z', 4);
    insertMsg.run('tz-next-0000', metaFor('tz-next-0000'), '2026-03-05T16:00:00.000Z', 5);

    const { GET } = loadRoute(db);
    const dayRes = await GET(makeGetRequest('http://localhost/api/images?from=2026-03-05&to=2026-03-05'));
    assert.equal(dayRes.status, 200);
    assert.deepEqual(
      dayRes.body.items.map(item => item.messageId).sort(),
      ['tz-0030', 'tz-0759', 'tz-sqlite'],
    );

    const prevRes = await GET(makeGetRequest('http://localhost/api/images?from=2026-03-04&to=2026-03-04'));
    assert.deepEqual(prevRes.body.items.map(item => item.messageId), ['tz-prev-2359']);

    const nextRes = await GET(makeGetRequest('http://localhost/api/images?from=2026-03-06&to=2026-03-06'));
    assert.deepEqual(nextRes.body.items.map(item => item.messageId), ['tz-next-0000']);

    // 只传 from 或只传 to 时同样按本地日界切分
    const fromOnly = await GET(makeGetRequest('http://localhost/api/images?from=2026-03-05'));
    assert.deepEqual(
      fromOnly.body.items.map(item => item.messageId).sort(),
      ['tz-0030', 'tz-0759', 'tz-next-0000', 'tz-sqlite'],
    );
    const toOnly = await GET(makeGetRequest('http://localhost/api/images?to=2026-03-04'));
    assert.deepEqual(toOnly.body.items.map(item => item.messageId), ['tz-prev-2359']);

    // 前端发送本地日界对应的 ISO 串：即使服务器时区是 UTC（如 Docker 默认），仍按用户东八区日界过滤
    const localDayFrom = new Date(2026, 2, 5, 0, 0, 0, 0).toISOString();
    const localDayTo = new Date(2026, 2, 5, 23, 59, 59, 999).toISOString();
    process.env.TZ = 'UTC';
    const isoRes = await GET(makeGetRequest(`http://localhost/api/images?from=${encodeURIComponent(localDayFrom)}&to=${encodeURIComponent(localDayTo)}`));
    assert.deepEqual(isoRes.body.items.map(item => item.messageId).sort(), ['tz-0030', 'tz-0759', 'tz-sqlite']);
  } finally {
    db.close();
  }
});

test('DELETE /api/images never deletes files still referenced by other messages, versions, branches, avatars or agent attachments', async t => {
  const db = createTestDb();
  try {
    db.prepare('INSERT INTO characters (id, name) VALUES (?, ?), (?, ?)').run('char-1', 'Alice', 'char-2', 'Bob');
    db.prepare('INSERT INTO conversations (id, character_id, title) VALUES (?, ?, ?), (?, ?, ?), (?, ?, ?)')
      .run('conv-main', 'char-1', 'Main', 'conv-branch', 'char-2', 'Branch', 'conv-parent', 'char-2', 'Parent');
    const insertMsg = db.prepare(`
      INSERT INTO messages (id, conversation_id, role, content, metadata, created_at, seq)
      VALUES (?, ?, ?, ?, ?, '2026-03-01T00:00:00.000Z', ?)
    `);
    const genMeta = (id, url) => JSON.stringify({ generatedImages: [{ id, url, prompt: id }] });

    // 从 conv-branch 派生的分支对话（parent_id 仅索引，共享父对话消息行）
    db.prepare('INSERT INTO conversations (id, character_id, title, parent_id) VALUES (?, ?, ?, ?)')
      .run('conv-child', 'char-2', 'Branch Child', 'conv-branch');

    // 1. 同一文件同时被 assistant 的 generatedImages 和 user 消息附件（跨角色分支对话）引用：
    //    图库删除只移除 generatedImages 引用，user 消息仍引用该文件，文件绝不能被删。
    const sharedUrl = '/api/files/generated/shared-across.png';
    insertMsg.run('msg-active-1', 'conv-main', 'assistant', '看这张', genMeta('g1', sharedUrl), 1);
    insertMsg.run('msg-active-2', 'conv-branch', 'assistant', '我也引用', genMeta('g2', sharedUrl), 1);
    insertMsg.run(
      'msg-user-attachment',
      'conv-child',
      'user',
      '把这张图发给你看',
      JSON.stringify({ attachments: [{ type: 'image', url: '/generated/shared-across.png' }] }),
      2,
    );

    // 2. 只在非激活消息版本（metadata.versions，且 JSON 里斜杠被转义）里引用的图
    const versionUrl = '/api/files/generated/version-only.png';
    const versionMetadata = JSON.stringify({
      generatedImages: [{ id: 'g-main', url: '/api/files/generated/active-in-same-msg.png', prompt: 'active' }],
      versions: [{ content: `旧版本图片 ${versionUrl}`, token_count: 5 }],
      activeVersion: 0,
    }).replaceAll('/', '\\/');
    // generatedImages 里的版本本身也放一张版本图，验证 removeGeneratedImageReferences 之外的字段引用
    insertMsg.run('msg-with-history', 'conv-main', 'assistant', '', versionMetadata, 2);

    // 3. 只在历史版本 generatedImages 里出现的图（没有当前 generatedImages 引用，初始消息 metadata 里作为 versions 里的字段）
    const historyImgUrl = '/api/files/generated/history-version-only.png';
    const pureHistoryMeta = JSON.stringify({
      versions: [{ content: '旧版回复', generatedImages: [{ id: 'old', url: historyImgUrl, prompt: 'old' }] }],
      activeVersion: 0,
    });
    insertMsg.run('msg-pure-history', 'conv-main', 'assistant', '', pureHistoryMeta, 3);

    // 4. 角色头像引用的图
    const avatarUrl = '/api/files/generated/avatar-shared.png';
    db.prepare('UPDATE characters SET avatar_url = ? WHERE id = ?').run(avatarUrl, 'char-1');
    insertMsg.run('msg-avatar', 'conv-main', 'assistant', '', genMeta('g-av', avatarUrl), 4);

    // 5. Agent 附件引用的图
    const agentUrl = '/api/files/generated/agent-shared.png';
    insertMsg.run('msg-agent', 'conv-main', 'assistant', '', genMeta('g-ag', agentUrl), 5);
    db.prepare('INSERT INTO agent_messages (session_id, attachments_json) VALUES (?, ?)')
      .run('sess-1', JSON.stringify([{ type: 'image', url: agentUrl }]));

    // 6. 真正没有任何其它引用的孤儿图
    const orphanUrl = '/api/files/generated/orphan-only.png';
    insertMsg.run('msg-orphan', 'conv-main', 'assistant', '', genMeta('g-orphan', orphanUrl), 6);

    // 准备真实临时目录文件，走 #89 真实的 deleteUnreferencedLocalAssets 流程
    const files = [
      'shared-across.png',
      'version-only.png',
      'active-in-same-msg.png',
      'history-version-only.png',
      'avatar-shared.png',
      'agent-shared.png',
      'orphan-only.png',
    ];
    // 重新建立一个带文件的临时目录并直接调用真实的 deleteUnreferencedLocalAssets（指定 publicRoot）
    const realStore = require('../src/lib/local-asset-store.ts');
    const scratchBase = path.resolve(__dirname, '../.tmp-tests');
    fs.mkdirSync(scratchBase, { recursive: true });
    const scratch = fs.mkdtempSync(path.join(scratchBase, 'gallery-api-'));
    t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
    fs.mkdirSync(path.join(scratch, 'generated'), { recursive: true });
    for (const name of files) {
      fs.writeFileSync(path.join(scratch, 'generated', name), `bytes-${name}`);
    }
    const existsFile = name => fs.existsSync(path.join(scratch, 'generated', name));

    const { DELETE } = loadRoute(db, {
      localAssetStore: {
        deleteUnreferencedLocalAssets: (actualDb, urls) => realStore.deleteUnreferencedLocalAssets(actualDb, urls, scratch),
      },
    });

    const targetUrls = [sharedUrl, versionUrl, avatarUrl, agentUrl, orphanUrl];
    const res = await DELETE(makeDeleteRequest({ items: targetUrls.map(url => ({ url })) }));
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);

    // 文件安全性：仍被引用的一律不删，孤儿才删
    const msgRow = id => JSON.parse(db.prepare('SELECT metadata FROM messages WHERE id = ?').get(id).metadata);
    assert.equal(existsFile('shared-across.png'), true, 'shared image still referenced by a user message attachment must stay on disk');
    assert.deepEqual(msgRow('msg-user-attachment').attachments.map(a => a.url), ['/generated/shared-across.png']);
    assert.equal(existsFile('version-only.png'), true, 'image referenced only by message history versions must stay on disk');
    assert.equal(existsFile('history-version-only.png'), true, 'image referenced only in versions generatedImages must stay on disk');
    assert.equal(existsFile('avatar-shared.png'), true, 'image used as character avatar must stay on disk');
    assert.equal(existsFile('agent-shared.png'), true, 'image used as agent attachment must stay on disk');
    assert.equal(existsFile('orphan-only.png'), false, 'orphan image with no remaining reference must be deleted');
    assert.equal(existsFile('active-in-same-msg.png'), true, 'unrelated image on a modified message must stay untouched');

    // 引用移除范围核对
    // sharedUrl 在所有 assistant 消息里都被请求删除，因此两条消息的 generatedImages 都应移除该 URL
    assert.deepEqual(msgRow('msg-active-1').generatedImages ?? [], []);
    assert.deepEqual(msgRow('msg-active-2').generatedImages ?? [], []);
    // 历史版本里的 versionUrl 不动
    const historyRow = msgRow('msg-with-history');
    assert.ok(JSON.stringify(historyRow).includes('version-only.png'));
    assert.deepEqual(historyRow.generatedImages.map(i => i.url), ['/api/files/generated/active-in-same-msg.png']);
    assert.deepEqual(msgRow('msg-pure-history').versions[0].generatedImages.map(i => i.url), [historyImgUrl]);
    assert.deepEqual(msgRow('msg-avatar').generatedImages ?? [], []);
    assert.deepEqual(msgRow('msg-agent').generatedImages ?? [], []);
    assert.deepEqual(msgRow('msg-orphan').generatedImages ?? [], []);

    // 通过 messageId/imageId/versionId 精确删除单个版本时，仍被其它消息引用的同一文件不能删；
    // 删除另一条只被该消息引用且也带非目标版本的记录时，非目标版本文件也不能删
    const perVersionUrl = '/api/files/generated/version-specific.png';
    insertMsg.run('msg-two-versions', 'conv-main', 'assistant', '', JSON.stringify({
      generatedImages: [{
        id: 'multi',
        url: perVersionUrl,
        prompt: 'v1',
        versions: [
          { id: 'ver-1', url: perVersionUrl, prompt: 'v1' },
          { id: 'ver-2', url: '/api/files/generated/other-ver.png', prompt: 'v2' },
        ],
        activeVersion: 0,
      }],
    }), 7);
    // 物理复制的分支对话（full branch）里另一条消息仍引用 perVersionUrl
    insertMsg.run('msg-branch-copy', 'conv-branch', 'assistant', '', genMeta('g-copy', perVersionUrl), 8);
    fs.writeFileSync(path.join(scratch, 'generated', 'version-specific.png'), 'shared-by-versions');
    fs.writeFileSync(path.join(scratch, 'generated', 'other-ver.png'), 'other');
    const verRes = await DELETE(makeDeleteRequest({
      items: [
        { messageId: 'msg-two-versions', imageId: 'multi', versionId: 'ver-1' },
        { messageId: 'msg-two-versions', imageId: 'multi', versionId: 'ver-2' },
      ],
    }));
    assert.equal(verRes.status, 200);
    assert.deepEqual(msgRow('msg-two-versions').generatedImages ?? [], []);
    assert.equal(existsFile('version-specific.png'), true, 'file still referenced by a copied branch message must not be unlinked');
    assert.equal(existsFile('other-ver.png'), false, 'file with no remaining reference after removing both versions should be unlinked');
  } finally {
    db.close();
  }
});
