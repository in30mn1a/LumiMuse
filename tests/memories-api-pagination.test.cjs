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

function insertMemory(db, overrides) {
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

test('/api/memories GET 支持管理选择器获取超过 100 条 active 记忆', async () => {
  const db = createMemoryDb();

  for (let i = 0; i < 125; i += 1) {
    insertMemory(db, {
      id: `active-${String(i).padStart(3, '0')}`,
      content: `可归档记忆 ${i}`,
      status: 'active',
      created_at: `2026-06-02T09:${String(i).padStart(2, '0')}:00.000Z`,
      updated_at: `2026-06-02T09:${String(i).padStart(2, '0')}:00.000Z`,
    });
  }
  for (let i = 0; i < 5; i += 1) {
    insertMemory(db, {
      id: `archived-${i}`,
      content: `已归档记忆 ${i}`,
      status: 'archived',
      created_at: `2026-06-02T10:${String(i).padStart(2, '0')}:00.000Z`,
      updated_at: `2026-06-02T10:${String(i).padStart(2, '0')}:00.000Z`,
    });
    insertMemory(db, {
      id: `summarized-${i}`,
      content: `已摘要覆盖记忆 ${i}`,
      status: 'summarized',
      created_at: `2026-06-02T11:${String(i).padStart(2, '0')}:00.000Z`,
      updated_at: `2026-06-02T11:${String(i).padStart(2, '0')}:00.000Z`,
    });
  }
  insertMemory(db, {
    id: 'other-character',
    character_id: 'char-b',
    content: '其它角色记忆',
    status: 'active',
  });

  const route = requireFreshWithMocks('../src/app/api/memories/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
  });

  const response = await route.GET(requestFor(
    'http://test.local/api/memories?character_id=char-a&status=active&limit=120&offset=0',
  ));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.total, 125);
  assert.equal(payload.memories.length, 120);
  assert.ok(payload.memories.every(memory => memory.character_id === 'char-a'));
  assert.ok(payload.memories.every(memory => memory.status === 'active'));
  assert.equal(payload.hasMore, true);
});

test('/api/memories GET 支持按多个 tag 精确同时筛选', async () => {
  const db = createMemoryDb();

  insertMemory(db, {
    id: 'matched',
    content: '真正带有午餐标签的记忆',
    tags: ['午餐', '饮食'],
  });
  insertMemory(db, {
    id: 'one-tag-only',
    content: '只带午餐标签，不应命中午餐+饮食组合筛选',
    tags: ['午餐'],
  });
  insertMemory(db, {
    id: 'partial-tag',
    content: '标签包含午餐会，但不应命中午餐',
    tags: ['午餐会', '饮食'],
  });

  const route = requireFreshWithMocks('../src/app/api/memories/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
  });

  const response = await route.GET(requestFor(
    'http://test.local/api/memories?character_id=char-a&tag=%E5%8D%88%E9%A4%90&tag=%E9%A5%AE%E9%A3%9F&limit=20&offset=0',
  ));
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.total, 1);
  assert.deepEqual(payload.memories.map(memory => memory.id), ['matched']);
  assert.equal(payload.hasMore, false);
});

test('/api/memories GET keyword search treats percent and underscore as literal characters', async () => {
  const db = createMemoryDb();

  insertMemory(db, {
    id: 'literal-percent',
    content: '用户喜欢 100% 黑巧克力',
  });
  insertMemory(db, {
    id: 'expanded-percent',
    content: '用户提到 100X 不是百分号',
  });
  insertMemory(db, {
    id: 'literal-underscore',
    content: '标签 A_B 是字面下划线',
  });
  insertMemory(db, {
    id: 'expanded-underscore',
    content: '标签 AXB 不应被下划线通配符命中',
  });

  const route = requireFreshWithMocks('../src/app/api/memories/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
  });

  const percentResponse = await route.GET(requestFor(
    'http://test.local/api/memories?character_id=char-a&keyword=100%25&limit=20&offset=0',
  ));
  const percentPayload = await percentResponse.json();
  const underscoreResponse = await route.GET(requestFor(
    'http://test.local/api/memories?character_id=char-a&keyword=A_B&limit=20&offset=0',
  ));
  const underscorePayload = await underscoreResponse.json();

  assert.equal(percentResponse.status, 200);
  assert.deepEqual(percentPayload.memories.map(memory => memory.id), ['literal-percent']);
  assert.equal(underscoreResponse.status, 200);
  assert.deepEqual(underscorePayload.memories.map(memory => memory.id), ['literal-underscore']);
});

test('/api/memories GET 按完整或部分编号搜索，并保留筛选和分页', async () => {
  const db = createMemoryDb();
  try {
    insertMemory(db, { id: 'ab123456-1111-4000-8000-000000000001' });
    insertMemory(db, { id: 'ab123456-2222-4000-8000-000000000002' });
    insertMemory(db, { id: 'ab123456-other-character', character_id: 'char-b' });
    insertMemory(db, { id: 'ab123456-archived', status: 'archived' });
    insertMemory(db, { id: 'unrelated' });
    const route = requireFreshWithMocks('../src/app/api/memories/route.ts', {
      'next/server': jsonResponseMock(),
      '@/lib/db': { getDb: () => db },
    });
    const search = async (keyword, extra = '') => (await route.GET(requestFor(
      `http://test.local/api/memories?character_id=char-a&keyword=${encodeURIComponent(keyword)}${extra}`,
    ))).json();

    const exact = await search('ab123456-1111-4000-8000-000000000001');
    assert.deepEqual(exact.map(memory => memory.id), ['ab123456-1111-4000-8000-000000000001']);
    const firstPage = await search('ab123456', '&limit=1&offset=0');
    const secondPage = await search('ab123456', '&limit=1&offset=1');
    assert.equal(firstPage.total, 2);
    assert.equal(firstPage.hasMore, true);
    assert.equal(secondPage.total, 2);
    assert.equal(secondPage.hasMore, false);
    assert.deepEqual([...firstPage.memories, ...secondPage.memories].map(memory => memory.id), [
      'ab123456-2222-4000-8000-000000000002',
      'ab123456-1111-4000-8000-000000000001',
    ]);
    const archived = await search('ab123456', '&status=archived');
    assert.deepEqual(archived.map(memory => memory.id), ['ab123456-archived']);
  } finally {
    db.close();
  }
});

test('/api/memories GET 编号搜索按字面匹配 SQL 通配符', async () => {
  const db = createMemoryDb();
  try {
    insertMemory(db, { id: 'id-100%_\\literal' });
    insertMemory(db, { id: 'id-100XYliteral' });
    const route = requireFreshWithMocks('../src/app/api/memories/route.ts', {
      'next/server': jsonResponseMock(),
      '@/lib/db': { getDb: () => db },
    });
    for (const keyword of ['100%', '%_', '_\\']) {
      const response = await route.GET(requestFor(
        `http://test.local/api/memories?character_id=char-a&keyword=${encodeURIComponent(keyword)}`,
      ));
      assert.deepEqual((await response.json()).map(memory => memory.id), ['id-100%_\\literal']);
    }
  } finally {
    db.close();
  }
});

test('/api/memories GET omit_sources=1 省掉 source_msg_ids，默认仍返回完整字段', async () => {
  const db = createMemoryDb();
  insertMemory(db, { id: 'with-sources', content: '有来源的记忆', source_msg_ids: ['m1', 'm2'] });
  const route = requireFreshWithMocks('../src/app/api/memories/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
  });

  const full = await (await route.GET(requestFor('http://test.local/api/memories?character_id=char-a'))).json();
  assert.deepEqual(full[0].source_msg_ids, ['m1', 'm2']);

  const slim = await (await route.GET(requestFor('http://test.local/api/memories?character_id=char-a&omit_sources=1'))).json();
  assert.equal(slim.length, 1);
  assert.equal(slim[0].content, '有来源的记忆');
  // 字段必须真的不存在，而不是 []：若有人把列表项整条写回，空数组会清掉真实来源
  assert.equal(Object.hasOwn(slim[0], 'source_msg_ids'), false);

  const slimPage = await (await route.GET(requestFor('http://test.local/api/memories?character_id=char-a&omit_sources=1&limit=20'))).json();
  assert.equal(Object.hasOwn(slimPage.memories[0], 'source_msg_ids'), false);
});

test('/api/memories GET 默认排除 superseded，与后端仅注入 active 对齐', async () => {
  const db = createMemoryDb();

  insertMemory(db, { id: 'active-1', content: '活跃记忆', status: 'active' });
  insertMemory(db, { id: 'superseded-1', content: '被取代记忆', status: 'superseded' });
  insertMemory(db, { id: 'archived-1', content: '已归档记忆', status: 'archived' });
  insertMemory(db, { id: 'summarized-1', content: '已总结记忆', status: 'summarized' });

  const route = requireFreshWithMocks('../src/app/api/memories/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
  });

  // 默认（无 status 参数）：只返回 active，排除 archived/summarized/superseded
  const defaultResponse = await route.GET(requestFor(
    'http://test.local/api/memories?character_id=char-a',
  ));
  const defaultPayload = await defaultResponse.json();
  assert.equal(defaultResponse.status, 200);
  assert.deepEqual(defaultPayload.map(memory => memory.id), ['active-1']);

  // 「显示已归档」开关：status=archived,summarized,superseded 只返回非 active 状态
  const archivedOnlyResponse = await route.GET(requestFor(
    'http://test.local/api/memories?character_id=char-a&status=archived,summarized,superseded',
  ));
  const archivedOnlyPayload = await archivedOnlyResponse.json();
  assert.equal(archivedOnlyResponse.status, 200);
  assert.equal(archivedOnlyPayload.length, 3);
  assert.ok(archivedOnlyPayload.every(memory => memory.status !== 'active'));
  assert.deepEqual(
    archivedOnlyPayload.map(memory => memory.id).sort(),
    ['archived-1', 'summarized-1', 'superseded-1'],
  );
});

test('/api/memories GET summary=1 returns count and tokenEstimate for active memories without parsing JSON columns', async () => {
  const db = createMemoryDb();
  const { estimateClientTokens } = require('../src/lib/token-counter-client.ts');

  try {
    insertMemory(db, { id: 'active-1', content: 'Likes matcha lattes', status: 'active' });
    insertMemory(db, { id: 'active-2', content: 'Lives near the harbor', status: 'active' });
    insertMemory(db, { id: 'archived-1', content: 'Old archived memory', status: 'archived' });
    insertMemory(db, { id: 'summarized-1', content: 'Old summarized memory', status: 'summarized' });
    insertMemory(db, { id: 'superseded-1', content: 'Old superseded memory', status: 'superseded' });
    insertMemory(db, { id: 'other-char', character_id: 'char-b', content: 'Other character memory', status: 'active' });

    // Corrupt JSON columns on active rows to verify summary=1 never reads or parses them.
    db.prepare(`
      UPDATE memories
      SET tags = '{bad-json', source_msg_ids = '[unclosed', metadata = 'not-json'
      WHERE id IN ('active-1', 'active-2')
    `).run();

    const route = requireFreshWithMocks('../src/app/api/memories/route.ts', {
      'next/server': jsonResponseMock(),
      '@/lib/db': { getDb: () => db },
    });

    const response = await route.GET(requestFor('http://test.local/api/memories?character_id=char-a&summary=1'));
    const payload = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(payload).sort(), ['count', 'tokenEstimate']);
    assert.equal(payload.count, 2);
    const expectedTokens = estimateClientTokens(
      '1. Likes matcha lattes\n2. Lives near the harbor',
    );
    assert.equal(payload.tokenEstimate, expectedTokens);

    // Empty character returns zero summary
    const emptyResponse = await route.GET(requestFor('http://test.local/api/memories?character_id=char-empty&summary=1'));
    assert.equal(emptyResponse.status, 200);
    assert.deepEqual(await emptyResponse.json(), { count: 0, tokenEstimate: 0 });
  } finally {
    db.close();
  }
});
