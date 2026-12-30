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

function createExtractionDb() {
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
      emotional_weight REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      pinned INTEGER NOT NULL DEFAULT 0,
      last_used_at TEXT,
      usage_count INTEGER NOT NULL DEFAULT 0,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE characters (id TEXT PRIMARY KEY);
    INSERT INTO characters (id) VALUES ('char-a');

    CREATE TABLE memory_extraction_candidates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER,
      character_id TEXT NOT NULL,
      conversation_id TEXT,
      raw_candidate_json TEXT,
      raw_response TEXT,
      status TEXT NOT NULL,
      error_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE memory_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      message_ids TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      merge_count INTEGER NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      claim_token TEXT,
      lease_expires_at TEXT,
      started_at TEXT,
      result_committed INTEGER NOT NULL DEFAULT 0,
      result_insert_count INTEGER NOT NULL DEFAULT 0,
      result_merge_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  require('../src/lib/memory-embedding-schema.ts').migrateMemoryEmbeddingTables(db);
  return db;
}

function settings() {
  return {
    api_base: 'https://llm.example/v1',
    model: 'extract-model',
    limit_inject: true,
    memory_max_inject: 30,
  };
}

function longConversation() {
  return '用户: 请记住我难过时希望先被安静陪伴，再慢慢分析问题。'.repeat(4);
}

function loadMemoryEngine(db, response, trigger = () => false) {
  const { prepareBackgroundTask } = require('../src/lib/background-llm.ts');
  const chatCompletion = typeof response === 'function' ? response : async () => response;
  const index = requireFreshWithMocks('../src/lib/memory-index.ts', {
    '@/lib/memory-index/worker': { triggerMemoryIndexProcessing: trigger },
  });
  delete require.cache[require.resolve('../src/lib/memory-index.ts')];
  return requireFreshWithMocks('../src/lib/memory-engine.ts', {
    '@/lib/db': { getDb: () => db },
    '@/lib/background-llm': {
      prepareBackgroundTask: input => prepareBackgroundTask(input, { chatCompletion }),
    },
    '@/lib/memory-index': index,
  });
}

function insertExisting(db, overrides = {}) {
  db.prepare(`
    INSERT INTO memories (
      id, character_id, category, content, confidence, tags, source_msg_ids,
      memory_kind, importance, emotional_weight, status, pinned, last_used_at,
      usage_count, metadata, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
  `).run(
    overrides.id || 'mem-existing',
    overrides.character_id || 'char-a',
    overrides.category || '关系动态',
    overrides.content || '角色承诺以后主人难过时，会先安静陪伴主人。',
    overrides.confidence ?? 0.8,
    JSON.stringify(overrides.tags || ['陪伴']),
    JSON.stringify(overrides.source_msg_ids || ['msg-old']),
    overrides.memory_kind || 'character_promise',
    overrides.importance ?? 0.85,
    overrides.emotional_weight ?? 0.8,
    overrides.status || 'active',
    overrides.pinned ? 1 : 0,
    overrides.usage_count ?? 0,
    JSON.stringify(overrides.metadata || {}),
    overrides.created_at || '2026-06-01T00:00:00.000Z',
    overrides.updated_at || '2026-06-01T00:00:00.000Z',
  );
}

test('retrieveRelevantMemories normalizes memory rows without mutating source objects', () => {
  const row = Object.freeze({
    id: 'mem-frozen-row',
    character_id: 'char-a',
    category: '',
    content: '主人难过时希望先安静陪伴。',
    confidence: 0.8,
    tags: JSON.stringify(['陪伴']),
    source_msg_ids: JSON.stringify(['msg-frozen']),
    memory_kind: 'invalid-kind',
    importance: 'bad-number',
    emotional_weight: 0.4,
    status: 'active',
    pinned: 0,
    last_used_at: null,
    usage_count: 0,
    metadata: '{}',
    created_at: '2026-06-01T00:00:00.000Z',
    updated_at: '2026-06-01T00:00:00.000Z',
  });
  const snapshot = { ...row };
  const { retrieveRelevantMemories } = loadMemoryEngine({
    prepare: () => ({
      all: () => [row],
    }),
  }, '');

  const [normalized] = retrieveRelevantMemories('陪伴', 'char-a', 5);

  assert.notEqual(normalized, row);
  assert.deepEqual(row, snapshot);
  assert.equal(normalized.category, '话题历史');
  assert.equal(normalized.memory_kind, 'general');
  assert.equal(normalized.importance, 0.45);
  assert.equal(normalized.emotional_weight, 0.4);
  assert.deepEqual(normalized.tags, ['陪伴']);
  assert.deepEqual(normalized.source_msg_ids, ['msg-frozen']);
});

test('retrieveRelevantMemories 的检索 token 缓存在只改 tags 时也会失效', () => {
  const makeRow = (id, content, tags) => ({
    id,
    character_id: 'char-a',
    category: '话题历史',
    content,
    confidence: 0.8,
    tags: JSON.stringify(tags),
    source_msg_ids: '[]',
    memory_kind: 'general',
    importance: 0.5,
    emotional_weight: 0,
    status: 'active',
    pinned: 0,
    last_used_at: null,
    usage_count: 0,
    metadata: '{}',
    created_at: '2026-06-01T00:00:00.000Z',
    updated_at: '2026-06-01T00:00:00.000Z',
  });
  let rows = [
    makeRow('mem-token-cache-a', 'alpha 的内容', ['cat']),
    makeRow('mem-token-cache-b', 'beta 的内容', ['bird']),
  ];
  const { retrieveRelevantMemories } = loadMemoryEngine({
    prepare: () => ({
      all: () => rows,
    }),
  }, '');

  assert.deepEqual(retrieveRelevantMemories('cat', 'char-a', 1).map(memory => memory.id), ['mem-token-cache-a']);

  // 只改标签（记忆管理页编辑 tags），content 一字不变
  rows = [
    makeRow('mem-token-cache-a', 'alpha 的内容', ['dog']),
    makeRow('mem-token-cache-b', 'beta 的内容', ['cat']),
  ];

  assert.deepEqual(retrieveRelevantMemories('cat', 'char-a', 1).map(memory => memory.id), ['mem-token-cache-b']);
});

test('extractMemories 将队列提供的 messageIds 写入 source_msg_ids', async () => {
  const db = createExtractionDb();
  const { extractMemories } = loadMemoryEngine(db, JSON.stringify({
    memories: [{
      category: '偏好习惯',
      memory_kind: 'user_preference',
      content: '主人难过时希望先被安静陪伴。',
      tags: ['陪伴'],
      importance: 0.8,
      emotional_weight: 0.6,
      lifecycle_action: 'insert',
    }],
  }));

  const result = await extractMemories('char-a', longConversation(), settings(), {
    messageIds: ['msg-user-1', 'msg-assistant-1'],
  });
  const memory = db.prepare('SELECT source_msg_ids, metadata FROM memories').get();

  assert.equal(result.insertCount, 1);
  assert.deepEqual(JSON.parse(memory.source_msg_ids), ['msg-user-1', 'msg-assistant-1']);
  assert.deepEqual(JSON.parse(memory.metadata).sourceAttribution, { granularity: 'batch', reason: 'missing_refs' });
});

test('extractMemories 为同批不同记忆保存逐条来源，并保留多消息支持', async t => {
  const db = createExtractionDb();
  t.after(() => db.close());
  const { extractMemories } = loadMemoryEngine(db, JSON.stringify({
    memories: [
      {
        category: '偏好习惯', memory_kind: 'user_preference',
        content: '用户喜欢不加糖的咖啡。', tags: ['咖啡'], lifecycle_action: 'insert',
        source_refs: ['M1', 'M3', 'M1'],
      },
      {
        category: '重要事件', memory_kind: 'user_fact',
        content: '用户下周要参加英语考试。', tags: ['考试'], lifecycle_action: 'insert',
        source_refs: ['M2'],
      },
    ],
  }));
  const result = await extractMemories('char-a', longConversation(), settings(), {
    messageIds: ['msg-exam', 'msg-coffee', 'msg-coffee-confirmation'],
    messageRefs: { M1: 'msg-coffee', M2: 'msg-exam', M3: 'msg-coffee-confirmation' },
  });
  const memories = db.prepare('SELECT content, source_msg_ids, metadata FROM memories').all();
  const coffee = memories.find(memory => memory.content.includes('咖啡'));
  const exam = memories.find(memory => memory.content.includes('考试'));

  assert.deepEqual(result, { insertCount: 2, mergeCount: 0 });
  assert.deepEqual(JSON.parse(coffee.source_msg_ids), ['msg-coffee', 'msg-coffee-confirmation']);
  assert.deepEqual(JSON.parse(exam.source_msg_ids), ['msg-exam']);
  assert.equal(JSON.parse(coffee.metadata).sourceAttribution.granularity, 'message');
  assert.equal(JSON.parse(exam.metadata).sourceAttribution.granularity, 'message');
});

test('extractMemories 来源缺失或非法时保留记忆并标记批次范围', async t => {
  const cases = [
    ['缺失', undefined, 'missing_refs'],
    ['空数组', [], 'missing_refs'],
    ['字符串', 'M1', 'invalid_refs'],
    ['null', null, 'invalid_refs'],
    ['未知编号与有效编号混合', ['M1', 'M999'], 'invalid_refs'],
    ['非字符串与有效编号混合', ['M1', false], 'invalid_refs'],
    ['真实 ID 不能冒充编号', ['msg-coffee'], 'invalid_refs'],
    ['零编号', ['M0'], 'invalid_refs'],
    ['其他任务的映射', ['M3'], 'invalid_refs'],
  ];
  for (const [name, sourceRefs, reason] of cases) {
    await t.test(name, async subtest => {
      const db = createExtractionDb();
      subtest.after(() => db.close());
      const { extractMemories } = loadMemoryEngine(db, JSON.stringify({
        memories: [{
          category: '偏好习惯', content: '用户喜欢不加糖的咖啡。', lifecycle_action: 'insert',
          source_refs: sourceRefs,
        }],
      }));
      const result = await extractMemories('char-a', longConversation(), settings(), {
        messageIds: ['msg-unrelated', 'msg-coffee', 'msg-empty', 'msg-deleted'],
        messageRefs: { M1: 'msg-coffee', M2: 'msg-unrelated', M3: 'msg-another-task' },
      });
      const memory = db.prepare('SELECT content, source_msg_ids, metadata FROM memories').get();

      assert.deepEqual(result, { insertCount: 1, mergeCount: 0 });
      assert.equal(memory.content, '用户喜欢不加糖的咖啡。');
      assert.deepEqual(JSON.parse(memory.source_msg_ids), ['msg-coffee', 'msg-unrelated']);
      assert.deepEqual(JSON.parse(memory.metadata).sourceAttribution, { granularity: 'batch', reason });
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM memory_extraction_candidates').get().count, 0);
    });
  }
});

test('extractMemories 没有输入映射时不把模型编号当作精确来源', async t => {
  const db = createExtractionDb();
  t.after(() => db.close());
  const { extractMemories } = loadMemoryEngine(db, JSON.stringify({
    memories: [{ category: '偏好习惯', content: '用户喜欢咖啡。', lifecycle_action: 'insert', source_refs: ['M1'] }],
  }));
  await extractMemories('char-a', longConversation(), settings(), { messageIds: ['msg-coffee', 'msg-other'] });
  const memory = db.prepare('SELECT source_msg_ids, metadata FROM memories').get();

  assert.deepEqual(JSON.parse(memory.source_msg_ids), ['msg-coffee', 'msg-other']);
  assert.deepEqual(JSON.parse(memory.metadata).sourceAttribution, { granularity: 'batch', reason: 'missing_mapping' });
});

test('extractMemories 完整保留超过一千条共同支持来源', async t => {
  const db = createExtractionDb();
  t.after(() => db.close());
  const messageIds = Array.from({ length: 1025 }, (_, index) => `msg-source-${index}`);
  const messageRefs = Object.fromEntries(messageIds.map((id, index) => [`M${index + 1}`, id]));
  const { extractMemories } = loadMemoryEngine(db, JSON.stringify({
    memories: [{
      category: '话题历史', content: '用户与我多次讨论同一个长期读书计划。', lifecycle_action: 'insert',
      source_refs: Object.keys(messageRefs),
    }],
  }));
  await extractMemories('char-a', longConversation(), settings(), { messageIds, messageRefs });
  const memory = db.prepare('SELECT source_msg_ids, metadata FROM memories').get();

  assert.deepEqual(JSON.parse(memory.source_msg_ids), messageIds);
  assert.equal(JSON.parse(memory.metadata).sourceAttribution.granularity, 'message');
});

test('extractMemories 合并来源保留历史 ID、标注精度，并保持重复提取幂等', async t => {
  for (const granularity of ['message', 'batch', 'mixed', 'unknown']) {
    await t.test(granularity, async subtest => {
      const db = createExtractionDb();
      subtest.after(() => db.close());
      const content = '用户喜欢不加糖的咖啡，学习前会喝一杯提神。';
      const metadata = { note: '保留用户的附注' };
      if (granularity !== 'unknown') metadata.sourceAttribution = { granularity };
      insertExisting(db, {
        category: '偏好习惯', memory_kind: 'user_preference', content, tags: ['咖啡'],
        importance: 0.8, emotional_weight: 0.5, source_msg_ids: ['msg-old-a', 'msg-old-b'], metadata,
      });
      const { extractMemories } = loadMemoryEngine(db, JSON.stringify({
        memories: [{
          category: '偏好习惯', memory_kind: 'user_preference', content, tags: ['咖啡'],
          importance: 0.8, emotional_weight: 0.5, lifecycle_action: 'upsert', source_refs: ['M2'],
        }],
      }));
      const options = {
        messageIds: ['msg-unrelated', 'msg-current'],
        messageRefs: { M1: 'msg-unrelated', M2: 'msg-current' },
      };
      const first = await extractMemories('char-a', longConversation(), settings(), options);
      const memory = db.prepare("SELECT source_msg_ids, metadata FROM memories WHERE id = 'mem-existing'").get();

      assert.deepEqual(first, { insertCount: 0, mergeCount: 1 });
      assert.deepEqual(JSON.parse(memory.source_msg_ids), ['msg-old-a', 'msg-old-b', 'msg-current']);
      assert.equal(JSON.parse(memory.metadata).note, metadata.note);
      assert.equal(JSON.parse(memory.metadata).sourceAttribution.granularity, granularity === 'message' ? 'message' : 'mixed');
      assert.deepEqual(await extractMemories('char-a', longConversation(), settings(), options), { insertCount: 0, mergeCount: 0 });
    });
  }
});

test('extractMemories 旧来源的无变化批次提取不改写记录', async t => {
  const db = createExtractionDb();
  t.after(() => db.close());
  const content = '用户喜欢不加糖的咖啡，学习前会喝一杯提神。';
  insertExisting(db, {
    category: '偏好习惯', memory_kind: 'user_preference', content, tags: ['咖啡'],
    importance: 0.8, emotional_weight: 0.5, source_msg_ids: ['msg-coffee'], metadata: { note: '原样保留' },
  });
  const before = db.prepare('SELECT * FROM memories').get();
  const { extractMemories } = loadMemoryEngine(db, JSON.stringify({
    memories: [{
      category: '偏好习惯', memory_kind: 'user_preference', content, tags: ['咖啡'],
      importance: 0.8, emotional_weight: 0.5, lifecycle_action: 'upsert',
    }],
  }));
  const result = await extractMemories('char-a', longConversation(), settings(), {
    messageIds: ['msg-coffee'], messageRefs: { M1: 'msg-coffee' },
  });

  assert.deepEqual(result, { insertCount: 0, mergeCount: 0 });
  assert.deepEqual(db.prepare('SELECT * FROM memories').get(), before);
});

test('extractMemories 逐条来源与批次兜底合并后标记 mixed，重复合并不改写', async t => {
  const db = createExtractionDb();
  t.after(() => db.close());
  const content = '用户喜欢不加糖的咖啡，学习前会喝一杯提神。';
  insertExisting(db, {
    category: '偏好习惯', memory_kind: 'user_preference', content, tags: ['咖啡'],
    importance: 0.8, emotional_weight: 0.5, source_msg_ids: ['msg-old'],
    metadata: { note: '保留原注释', sourceAttribution: { granularity: 'message' } },
  });
  const { extractMemories } = loadMemoryEngine(db, JSON.stringify({
    memories: [{
      category: '偏好习惯', memory_kind: 'user_preference', content, tags: ['咖啡'],
      importance: 0.8, emotional_weight: 0.5, lifecycle_action: 'upsert',
    }],
  }));
  const options = { messageIds: ['msg-current', 'msg-context'], messageRefs: { M1: 'msg-current', M2: 'msg-context' } };
  assert.deepEqual(await extractMemories('char-a', longConversation(), settings(), options), { insertCount: 0, mergeCount: 1 });
  const memory = db.prepare("SELECT * FROM memories WHERE id = 'mem-existing'").get();

  assert.deepEqual(JSON.parse(memory.source_msg_ids), ['msg-old', 'msg-current', 'msg-context']);
  assert.deepEqual(JSON.parse(memory.metadata), { note: '保留原注释', sourceAttribution: { granularity: 'mixed' } });
  assert.deepEqual(await extractMemories('char-a', longConversation(), settings(), options), { insertCount: 0, mergeCount: 0 });
  assert.deepEqual(db.prepare("SELECT * FROM memories WHERE id = 'mem-existing'").get(), memory);
});

test('extractMemories writes durable commit marker and skips re-apply when marker exists', async () => {
  const db = createExtractionDb();
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO memory_tasks (
      character_id, conversation_id, message_ids, status,
      result_committed, result_insert_count, result_merge_count, created_at, updated_at
    ) VALUES ('char-a', 'conv-a', '[]', 'processing', 0, 0, 0, ?, ?)
  `).run(now, now);

  let llmCalls = 0;
  const response = JSON.stringify({
    memories: [{
      category: '偏好习惯',
      memory_kind: 'user_preference',
      content: '主人难过时希望先被安静陪伴。',
      tags: ['陪伴'],
      importance: 0.8,
      emotional_weight: 0.6,
      lifecycle_action: 'insert',
    }],
  });
  const { extractMemories } = loadMemoryEngine(db, async () => {
    llmCalls += 1;
    return response;
  });

  const first = await extractMemories('char-a', longConversation(), settings(), {
    messageIds: ['msg-1'],
    taskId: 1,
    conversationId: 'conv-a',
  });
  assert.equal(first.insertCount, 1);
  assert.equal(llmCalls, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM memories').get().c, 1);

  const marker = db.prepare(
    'SELECT result_committed, result_insert_count, result_merge_count FROM memory_tasks WHERE id = 1',
  ).get();
  assert.equal(marker.result_committed, 1);
  assert.equal(marker.result_insert_count, 1);
  assert.equal(marker.result_merge_count, 0);

  // 模拟崩溃恢复后再次执行同一 task：不得再调 LLM，也不得重复插入记忆。
  const second = await extractMemories('char-a', longConversation(), settings(), {
    messageIds: ['msg-1'],
    taskId: 1,
    conversationId: 'conv-a',
  });
  assert.equal(second.insertCount, 1);
  assert.equal(llmCalls, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM memories').get().c, 1);
});

test('extractMemories 提交记忆后批量调度，新任务才启动索引，入队失败保留原文', async t => {
  for (const [mode, expectedPending, expectedStarts] of [
    ['new', 2, 1],
    ['duplicate', 2, 0],
    ['error', 0, 0],
    ['partial', 1, 1],
  ]) {
    await t.test(mode, async subtest => {
      const db = createExtractionDb();
      subtest.after(() => db.close());
      if (mode === 'duplicate') {
        db.exec(`
          CREATE TRIGGER pending_on_insert AFTER INSERT ON memories BEGIN
            INSERT INTO memory_embedding_tasks (memory_id, character_id, reason, created_at, updated_at)
            VALUES (NEW.id, NEW.character_id, 'created', NEW.created_at, NEW.updated_at);
          END;
        `);
      } else if (mode === 'error' || mode === 'partial') {
        db.exec(`
          CREATE TRIGGER fail_enqueue BEFORE INSERT ON memory_embedding_tasks
          WHEN ${mode === 'error' ? '1' : "(SELECT category FROM memories WHERE id = NEW.memory_id) = '偏好习惯'"}
          BEGIN
            SELECT RAISE(ABORT, 'enqueue failed');
          END;
        `);
        subtest.mock.method(console, 'error', () => {});
      }
      const trigger = subtest.mock.fn(storage => {
        assert.equal(storage, db);
        assert.equal(storage.inTransaction, false);
        return true;
      });
      const { extractMemories } = loadMemoryEngine(db, JSON.stringify({
        memories: [{
          category: '偏好习惯',
          memory_kind: 'user_preference',
          content: '主人难过时希望先被安静陪伴。',
          tags: ['陪伴'],
          importance: 0.8,
          emotional_weight: 0.6,
          lifecycle_action: 'insert',
        }, {
          category: '话题历史',
          memory_kind: 'general',
          content: '主人随口聊过今天午饭吃了面。',
          tags: ['午饭'],
          importance: 0.4,
          emotional_weight: 0.1,
          lifecycle_action: 'insert',
        }],
      }), trigger);
      const result = await extractMemories('char-a', longConversation(), settings(), {
        messageIds: ['msg-user-trigger'],
      });
      assert.deepEqual(result, { insertCount: 2, mergeCount: 0 });
      assert.equal(trigger.mock.callCount(), expectedStarts);
      assert.equal(db.prepare('SELECT COUNT(*) FROM memories').pluck().get(), 2);
      const pending = db.prepare("SELECT COUNT(*) FROM memory_embedding_tasks WHERE status = 'pending'").pluck().get();
      assert.equal(pending, expectedPending);
    });
  }
});

test('LLM 非空响应但无法形成正式记忆时写入候选隔离区', async () => {
  const db = createExtractionDb();
  const rawResponse = '模型返回了一段无法解析为 JSON 的候选内容';
  const { extractMemories } = loadMemoryEngine(db, rawResponse);

  const result = await extractMemories('char-a', longConversation(), settings(), {
    messageIds: ['msg-user-2'],
  });
  const candidates = db.prepare('SELECT * FROM memory_extraction_candidates').all();
  const memoryCount = db.prepare('SELECT COUNT(*) as count FROM memories').get();
  const taskCount = db.prepare('SELECT COUNT(*) as count FROM memory_embedding_tasks').get();

  assert.deepEqual(result, { insertCount: 0, mergeCount: 0 });
  assert.equal(memoryCount.count, 0);
  assert.equal(taskCount.count, 0);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].character_id, 'char-a');
  assert.equal(candidates[0].status, 'repairable');
  assert.equal(candidates[0].raw_response, rawResponse);
  assert.match(candidates[0].error_reason, /parse|valid/i);
});

test('lifecycle_action insert 跳过合并，supersede 会失效旧记忆后插入新记忆', async () => {
  const db = createExtractionDb();
  insertExisting(db, { id: 'mem-old-promise' });
  const { extractMemories } = loadMemoryEngine(db, JSON.stringify({
    memories: [
      {
        category: '关系动态',
        memory_kind: 'character_promise',
        content: '角色承诺以后主人难过时，会先安静陪伴主人。',
        tags: ['陪伴'],
        importance: 0.9,
        emotional_weight: 0.85,
        lifecycle_action: 'insert',
      },
      {
        category: '关系动态',
        memory_kind: 'character_promise',
        content: '角色承诺以后主人难过时，会先安静陪伴主人，再询问是否需要分析。',
        tags: ['陪伴'],
        importance: 0.9,
        emotional_weight: 0.85,
        lifecycle_action: 'supersede',
      },
    ],
  }));

  const result = await extractMemories('char-a', longConversation(), settings(), {
    messageIds: ['msg-user-3'],
  });
  const rows = db.prepare('SELECT id, status, metadata, content FROM memories ORDER BY created_at ASC, id ASC').all();
  const superseded = rows.find(row => row.id === 'mem-old-promise');
  const activeRows = rows.filter(row => row.status === 'active');

  assert.equal(result.insertCount, 2);
  assert.equal(result.mergeCount, 0);
  assert.equal(rows.length, 3);
  assert.equal(superseded.status, 'superseded');
  assert.equal(JSON.parse(superseded.metadata).supersededBy.action, 'memory_extraction_supersede');
  assert.equal(activeRows.length, 2);
  assert.ok(activeRows.some(row => row.content.includes('再询问是否需要分析')));
});

test('lifecycle_action supersede 只失效强匹配记忆，不因单个锚点或标签批量覆盖', async () => {
  const db = createExtractionDb();
  const weakAnchorIds = ['mem-weak-anchor-1', 'mem-weak-anchor-2', 'mem-weak-anchor-3'];
  const weakTagIds = ['mem-weak-tag-1', 'mem-weak-tag-2'];

  [
    {
      id: 'mem-strong-target',
      content: '主人难过时希望艾莉丝先安静陪伴，再温柔询问要不要分析。',
      tags: ['陪伴', '安抚'],
    },
    {
      id: 'mem-weak-anchor-1',
      content: '主人提到 project 是整理旧照片时用的临时代号。',
      tags: ['照片'],
    },
    {
      id: 'mem-weak-anchor-2',
      content: '主人说 project 里有一份健身鞋尺码记录。',
      tags: ['运动'],
    },
    {
      id: 'mem-weak-anchor-3',
      content: '主人把 project 当作周末采购清单的文件名。',
      tags: ['采购'],
    },
    {
      id: 'mem-weak-tag-1',
      content: '主人喜欢在雨天整理书架。',
      tags: ['routine'],
    },
    {
      id: 'mem-weak-tag-2',
      content: '主人晚上写计划前会先泡茶。',
      tags: ['routine'],
    },
    {
      id: 'mem-unrelated-1',
      content: '主人偏好把重要设置截图保存。',
      tags: ['设置'],
    },
    {
      id: 'mem-unrelated-2',
      content: '主人喜欢把角色卡命名得更短。',
      tags: ['角色卡'],
    },
    {
      id: 'mem-unrelated-3',
      content: '主人讨论过周末想听轻音乐。',
      tags: ['音乐'],
    },
    {
      id: 'mem-unrelated-4',
      content: '主人更喜欢深色主题下的低对比边框。',
      tags: ['主题'],
    },
  ].forEach((memory, index) => insertExisting(db, {
    ...memory,
    category: '偏好习惯',
    memory_kind: 'user_preference',
    importance: 0.7,
    emotional_weight: 0.4,
    created_at: `2026-06-01T00:00:${String(index).padStart(2, '0')}.000Z`,
    updated_at: `2026-06-01T00:00:${String(index).padStart(2, '0')}.000Z`,
  }));

  const { extractMemories } = loadMemoryEngine(db, JSON.stringify({
    memories: [{
      category: '偏好习惯',
      memory_kind: 'user_preference',
      content: '主人在 project 里记录：难过时希望艾莉丝先安静陪伴，再温柔询问要不要一起分析。',
      tags: ['陪伴', 'routine'],
      importance: 0.9,
      emotional_weight: 0.75,
      lifecycle_action: 'supersede',
    }],
  }));

  const result = await extractMemories('char-a', longConversation(), settings(), {
    messageIds: ['msg-user-supersede-tight'],
  });
  const rows = db.prepare('SELECT id, status, metadata, content FROM memories ORDER BY id ASC').all();
  const statuses = new Map(rows.map(row => [row.id, row.status]));
  const strongTarget = rows.find(row => row.id === 'mem-strong-target');
  const strongMetadata = JSON.parse(strongTarget.metadata);
  const activeReplacement = rows.find(row => row.status === 'active' && row.content.includes('一起分析'));

  assert.deepEqual(result, { insertCount: 1, mergeCount: 0 });
  assert.equal(statuses.get('mem-strong-target'), 'superseded');
  assert.equal(strongMetadata.previousStatus, 'active');
  assert.equal(strongMetadata.supersededBy.action, 'memory_extraction_supersede');
  assert.equal(strongMetadata.supersededBy.memoryId, activeReplacement.id);
  for (const id of [...weakAnchorIds, ...weakTagIds]) {
    assert.equal(statuses.get(id), 'active', `${id} should remain active`);
  }
  assert.equal(rows.filter(row => row.status === 'superseded').length, 1);
});

test('lifecycle_action supersede 不因两个泛英文锚点加泛标签覆盖不相似记忆', async () => {
  const db = createExtractionDb();
  insertExisting(db, {
    id: 'mem-generic-anchors',
    category: '偏好习惯',
    memory_kind: 'user_preference',
    content: '主人把 project daily 用来记录音频软件授权号、插件序列号和设备激活日期。',
    tags: ['routine'],
    importance: 0.7,
    emotional_weight: 0.3,
  });

  const { extractMemories } = loadMemoryEngine(db, JSON.stringify({
    memories: [{
      category: '偏好习惯',
      memory_kind: 'user_preference',
      content: '主人在 project daily 里记录咖啡豆烘焙曲线、手冲水温和不同杯型的风味差异。',
      tags: ['routine'],
      importance: 0.8,
      emotional_weight: 0.35,
      lifecycle_action: 'supersede',
    }],
  }));

  const result = await extractMemories('char-a', longConversation(), settings(), {
    messageIds: ['msg-user-supersede-generic-anchor'],
  });
  const oldMemory = db.prepare("SELECT status, metadata FROM memories WHERE id = 'mem-generic-anchors'").get();
  const activeCount = db.prepare("SELECT COUNT(*) AS n FROM memories WHERE status = 'active'").get();

  assert.deepEqual(result, { insertCount: 1, mergeCount: 0 });
  assert.equal(oldMemory.status, 'active');
  assert.equal(JSON.parse(oldMemory.metadata).supersededBy, undefined);
  assert.equal(activeCount.n, 2);
});

test('本地校正会抬升承诺权重，并避免把角色承诺写成用户事实', async () => {
  const db = createExtractionDb();
  const { extractMemories } = loadMemoryEngine(db, JSON.stringify({
    memories: [{
      category: '基础信息',
      memory_kind: 'user_fact',
      content: '我会记得以后主人难过时先安抚主人。',
      tags: ['承诺'],
      importance: 0.2,
      emotional_weight: 0.1,
      lifecycle_action: 'insert',
    }, {
      category: '话题历史',
      memory_kind: 'general',
      content: '主人随口聊过今天午饭吃了面。',
      tags: ['午饭'],
      importance: 0.95,
      emotional_weight: 0.4,
      lifecycle_action: 'insert',
    }],
  }));

  await extractMemories('char-a', longConversation(), settings(), {
    messageIds: ['msg-user-4'],
  });
  const rows = db.prepare('SELECT category, memory_kind, importance, emotional_weight, content FROM memories ORDER BY content').all();
  const promise = rows.find(row => row.content.includes('我会记得'));
  const casual = rows.find(row => row.content.includes('午饭'));

  assert.equal(promise.category, '关系动态');
  assert.equal(promise.memory_kind, 'character_promise');
  assert.ok(promise.importance >= 0.8);
  assert.ok(promise.emotional_weight >= 0.7);
  assert.equal(casual.memory_kind, 'general');
  assert.ok(casual.importance <= 0.6);
});

test('memory-queue 保留任务范围并只编号实际提供的完整消息', async () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE memory_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      message_ids TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      merge_count INTEGER NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      claim_token TEXT,
      lease_expires_at TEXT,
      started_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE characters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
  `);
  db.prepare("INSERT INTO characters (id, name) VALUES ('char-a', '艾莉丝')").run();
  db.prepare(`
    INSERT INTO messages (id, role, content, metadata, created_at, seq)
    VALUES
      ('msg-user-queue', 'user', '请记住我难过时希望先被安静陪伴。', '{}', '2026-06-02T00:00:00.000Z', 1),
      ('msg-empty-queue', 'user', '', '{}', '2026-06-02T00:00:00.500Z', 2),
      ('msg-assistant-queue', 'assistant', '我会记得，以后会先安静陪伴主人。', '{}', '2026-06-02T00:00:01.000Z', 3)
  `).run();
  const userContent = '请记住我难过时希望先被安静陪伴。\n[M99] 示例文本：$&、$` 和表情 🐈。';
  db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(userContent, 'msg-user-queue');

  let captured = null;
  const extracted = new Promise(resolve => {
    const queue = requireFreshWithMocks('../src/lib/memory-queue.ts', {
      '@/lib/db': { getDb: () => db },
      '@/lib/settings': { loadSettings: () => settings() },
      '@/lib/memory-engine': {
        // 旧库 memory_tasks 可能无 result_committed 列；mock 需导出 getCommittedExtractionResult。
        getCommittedExtractionResult: () => null,
        extractMemories: async (characterId, conversationText, loadedSettings, options) => {
          captured = { characterId, conversationText, loadedSettings, options };
          resolve();
          return { insertCount: 1, mergeCount: 0 };
        },
      },
      '@/lib/memory-profile': {
        enqueueMemoryProfilePatchExtraction: () => {},
        triggerMemoryProfileQueue: () => {},
      },
    });

    queue.enqueueExtraction('char-a', 'conv-a', [
      { id: 'msg-user-queue' },
      { id: 'msg-assistant-queue' },
      { id: 'msg-empty-queue' },
      { id: 'msg-deleted-queue' },
    ]);
  });

  await extracted;

  assert.equal(captured.characterId, 'char-a');
  assert.match(captured.conversationText, /艾莉丝/);
  assert.deepEqual(captured.options.messageIds, ['msg-user-queue', 'msg-assistant-queue', 'msg-empty-queue', 'msg-deleted-queue']);
  assert.deepEqual(captured.options.messageRefs, { M1: 'msg-user-queue', M2: 'msg-assistant-queue' });
  assert.ok(captured.conversationText.startsWith('[M1] 用户 ('));
  assert.ok(captured.conversationText.includes(userContent));
  assert.ok(captured.conversationText.includes('[M2] 艾莉丝 ('));
  assert.equal(captured.options.taskId, 1);
  assert.equal(captured.options.conversationId, 'conv-a');
  // 队列会注入两阶段提取所需的参考构建器；本测试库缺记忆相关表，
  // 构建过程内部降级但不得抛错，provider 仍应产出（overview 为空串）。
  assert.equal(typeof captured.options.reference.recallForLifecycle, 'function');
  assert.deepEqual(captured.options.reference.overview, { profileText: '', priorityText: '' });
});

test('提取配置缺失时不发请求，空对话仍然直接跳过', async t => {
  const db = createExtractionDb();
  t.after(() => db.close());
  const { extractMemories } = loadMemoryEngine(db, () => assert.fail('不应发出模型请求'));
  for (const patch of [{ model: ' ' }, { api_base: '' }]) {
    const invalid = { ...settings(), ...patch };
    await assert.rejects(
      extractMemories('char-a', longConversation(), invalid),
      /LLM provider is not configured for memory extraction/,
    );
    assert.deepEqual(await extractMemories('char-a', ' ', invalid), { insertCount: 0, mergeCount: 0 });
  }
});

test('extractMemories 为推理模型把 max_tokens 抬到安全下限', async () => {
  const db = createExtractionDb();
  let capturedMaxTokens = null;
  const { extractMemories } = loadMemoryEngine(db, async (passedSettings) => {
    capturedMaxTokens = passedSettings.max_tokens;
    return JSON.stringify({ memories: [] });
  });

  // 用户聊天 max_tokens 偏小（4096），提取请求应被抬到 >= 16384，避免推理模型思考耗尽 token
  await extractMemories('char-a', longConversation(), { ...settings(), max_tokens: 4096 }, {
    messageIds: ['msg-user-1'],
  });

  assert.equal(capturedMaxTokens, 16384);
});

test('memory-queue 标记已提取时保留 LLM 窗口内用户新增的 metadata 字段', async () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE memory_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      message_ids TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      merge_count INTEGER NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      claim_token TEXT,
      lease_expires_at TEXT,
      started_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE characters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
  `);
  db.prepare("INSERT INTO characters (id, name) VALUES ('char-a', '艾莉丝')").run();
  // content 足够长，保证 buildExtractionText 产出有效对话文本
  const longUser = '请记住我难过时希望先被安静陪伴，再慢慢分析问题。'.repeat(6);
  db.prepare(`
    INSERT INTO messages (id, role, content, metadata, created_at, seq)
    VALUES
      ('msg-user-meta', 'user', ?, '{}', '2026-06-02T00:00:00.000Z', 1),
      ('msg-assistant-meta', 'assistant', '我会记得，以后会先安静陪伴主人。', '{}', '2026-06-02T00:00:01.000Z', 2)
  `).run(longUser);

  let releaseExtract;
  const extractGate = new Promise(resolve => { releaseExtract = resolve; });
  let extractStarted;
  const started = new Promise(resolve => { extractStarted = resolve; });

  const done = new Promise((resolve, reject) => {
    const queue = requireFreshWithMocks('../src/lib/memory-queue.ts', {
      '@/lib/db': { getDb: () => db },
      '@/lib/settings': { loadSettings: () => settings() },
      '@/lib/memory-engine': {
        getCommittedExtractionResult: () => null,
        extractMemories: async () => {
          extractStarted();
          await extractGate;
          return { insertCount: 1, mergeCount: 0 };
        },
      },
      '@/lib/memory-profile': {
        enqueueMemoryProfilePatchExtraction: () => {},
        triggerMemoryProfileQueue: () => {},
      },
    });

    // 轮询任务完成
    const timer = setInterval(() => {
      const task = db.prepare('SELECT status FROM memory_tasks WHERE id = 1').get();
      if (task && task.status === 'done') {
        clearInterval(timer);
        resolve();
      } else if (task && task.status === 'failed') {
        clearInterval(timer);
        reject(new Error('task failed'));
      }
    }, 20);

    queue.enqueueExtraction('char-a', 'conv-meta', [
      { id: 'msg-user-meta' },
      { id: 'msg-assistant-meta' },
    ]);
  });

  await started;
  // 模拟提取 LLM 窗口内用户补了附件
  db.prepare(`
    UPDATE messages SET metadata = ?
    WHERE id = 'msg-user-meta'
  `).run(JSON.stringify({
    attachments: [{ id: 'att-1', name: 'note.txt' }],
    custom_flag: true,
  }));
  releaseExtract();
  await done;

  const row = db.prepare("SELECT metadata FROM messages WHERE id = 'msg-user-meta'").get();
  const meta = JSON.parse(row.metadata);
  assert.equal(meta.memory_extracted, true);
  assert.equal(meta.custom_flag, true);
  assert.deepEqual(meta.attachments, [{ id: 'att-1', name: 'note.txt' }]);
});

test('extractMemories upsert 遇用户并发编辑时不覆盖用户版本，改为插入新记忆', async () => {
  const db = createExtractionDb();
  const snapshotUpdatedAt = '2026-06-01T00:00:00.000Z';
  insertExisting(db, {
    id: 'mem-concurrent',
    content: '角色承诺以后主人难过时，会先安静陪伴主人。',
    updated_at: snapshotUpdatedAt,
    created_at: snapshotUpdatedAt,
  });

  let releaseLlm;
  const llmGate = new Promise(resolve => { releaseLlm = resolve; });
  let llmStarted;
  const started = new Promise(resolve => { llmStarted = resolve; });

  const { extractMemories } = loadMemoryEngine(db, async () => {
    llmStarted();
    await llmGate;
    // 与已有记忆高度相似且更长 → mergeMemories 走 upsert 合并到 mem-concurrent
    return JSON.stringify({
      memories: [{
        category: '关系动态',
        memory_kind: 'character_promise',
        content: '角色承诺以后主人难过时，会先安静陪伴主人，再询问是否需要分析。',
        tags: ['陪伴'],
        importance: 0.9,
        emotional_weight: 0.85,
        lifecycle_action: 'upsert',
      }],
    });
  });

  const pending = extractMemories('char-a', longConversation(), settings(), {
    messageIds: ['msg-user-concurrent'],
  });

  await started;
  // 用户在 LLM 窗口内手工修正该记忆
  const userEditedAt = '2026-06-02T12:00:00.000Z';
  db.prepare(`
    UPDATE memories SET content = ?, updated_at = ? WHERE id = 'mem-concurrent'
  `).run('用户手工修正：难过时先递纸巾再安静陪伴。', userEditedAt);
  releaseLlm();

  const result = await pending;
  const userRow = db.prepare("SELECT content, updated_at, status FROM memories WHERE id = 'mem-concurrent'").get();
  const activeRows = db.prepare("SELECT id, content, status FROM memories WHERE status = 'active' ORDER BY id").all();

  assert.equal(userRow.content, '用户手工修正：难过时先递纸巾再安静陪伴。');
  assert.equal(userRow.updated_at, userEditedAt);
  assert.equal(userRow.status, 'active');
  // 用户版保留 + 提取合并信息作为新 active 插入
  assert.ok(activeRows.length >= 2);
  assert.ok(activeRows.some(row => row.content.includes('再询问是否需要分析')));
  assert.ok(result.insertCount >= 1);
});

// 合并规则是「content 取更长的一方」。旧记忆比本轮条目长时，合并快照的 content 就是旧内容；
// 乐观锁落空后若插入合并快照，主人刚归档/改短的旧内容会换个新 id 复活成 active，新事实反而丢失。
test('extractMemories upsert 乐观锁落空时只插入本轮条目，不复活 LLM 前的旧内容', async t => {
  const oldContent = '角色承诺以后主人难过时，会先安静陪伴主人，再询问是否需要分析。';
  const freshContent = '角色承诺以后主人难过时，会先安静陪伴主人，再询问是否需要。';
  const concurrentChanges = {
    // 对照组：无并发修改时必须走合并（UPDATE 命中），证明这组样本确实进入了 upsert 合并路径
    none: () => {},
    archived: db => db.prepare(`
      UPDATE memories SET status = 'archived', updated_at = '2026-06-02T12:00:00.000Z' WHERE id = 'mem-long'
    `).run(),
    shortened: db => db.prepare(`
      UPDATE memories SET content = '主人难过时先递纸巾。', updated_at = '2026-06-02T12:00:00.000Z' WHERE id = 'mem-long'
    `).run(),
  };

  for (const [name, applyConcurrentChange] of Object.entries(concurrentChanges)) {
    await t.test(name, async () => {
      const db = createExtractionDb();
      insertExisting(db, { id: 'mem-long', content: oldContent, source_msg_ids: ['msg-old'], tags: ['陪伴'] });

      const { extractMemories } = loadMemoryEngine(db, async () => {
        applyConcurrentChange(db);
        return JSON.stringify({
          memories: [{
            category: '关系动态',
            memory_kind: 'character_promise',
            content: freshContent,
            tags: ['陪伴'],
            importance: 0.9,
            emotional_weight: 0.85,
            lifecycle_action: 'upsert',
          }],
        });
      });

      const result = await extractMemories('char-a', longConversation(), settings(), {
        messageIds: ['msg-new'],
      });

      const inserted = db.prepare("SELECT content, source_msg_ids, status FROM memories WHERE id != 'mem-long'").all();
      if (name === 'none') {
        assert.equal(result.mergeCount, 1);
        assert.equal(result.insertCount, 0);
        assert.equal(inserted.length, 0);
        const mergedRow = db.prepare("SELECT content, source_msg_ids FROM memories WHERE id = 'mem-long'").get();
        assert.equal(mergedRow.content, oldContent, '合并取更长的一方');
        assert.deepEqual(JSON.parse(mergedRow.source_msg_ids), ['msg-old', 'msg-new']);
        return;
      }
      assert.equal(result.insertCount, 1);
      assert.equal(inserted.length, 1);
      assert.equal(inserted[0].status, 'active');
      assert.equal(inserted[0].content, freshContent, '插入的应是本轮条目，而不是 LLM 前的旧内容');
      assert.deepEqual(JSON.parse(inserted[0].source_msg_ids), ['msg-new'], '旧记忆的来源不应带进新行');
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM memories WHERE status = ? AND content = ?').get('active', oldContent).n,
        0,
        '旧内容不得以 active 复活',
      );
    });
  }
});

test('记忆提取、生命周期判定与归档提示词统一要求角色自称我并称呼用户为你', () => {
  const { EXTRACTION_PROMPT, MEMORY_LIFECYCLE_PROMPT, AI_ARCHIVE_PROMPT } = require('../src/lib/prompt-templates.ts');

  // 提取 prompt：明确「我 / 你」视角并禁止用「用户 / 他 / 她 / TA」指代用户
  assert.match(EXTRACTION_PROMPT, /角色自称["「]我["」].*为["「]你["」]/u);
  assert.match(EXTRACTION_PROMPT, /禁止.*["「]用户["」].*["「]他["」].*指代用户/u);
  assert.match(EXTRACTION_PROMPT, /第三方人物.*不要误改成["「]你["」]/u, '应说明第三方人物不要误改');

  // 输出格式 JSON 示例本身不能残留「用户」或第三人称指代
  const outputMatch = EXTRACTION_PROMPT.match(/## 输出格式\n(\{[^\n]+\})/);
  assert.ok(outputMatch, '提取 prompt 应包含单行 JSON 输出示例');
  const samplePayload = JSON.parse(outputMatch[1]);
  assert.ok(Array.isArray(samplePayload.memories) && samplePayload.memories.length >= 3);
  for (const item of samplePayload.memories) {
    assert.ok(item.content.includes('你'), `输出示例应以「你」称呼用户: ${item.content}`);
    assert.equal(item.content.includes('用户'), false, `输出示例不应出现「用户」: ${item.content}`);
    assert.doesNotMatch(item.content, /[他她]|TA|对方/u, `输出示例不应出现第三人称代词: ${item.content}`);
  }

  // 阶段二生命周期判定：兼容旧记忆「用户/他/她」与新候选「你」的语义比对
  assert.ok(MEMORY_LIFECYCLE_PROMPT.includes('"你迷上做甜点"'));
  assert.match(MEMORY_LIFECYCLE_PROMPT, /["「]用户["」].*["「]你["」]指代同一人/u);

  // AI 归档摘要：统一写成角色自称「我」、称呼用户为「你」
  assert.ok(AI_ARCHIVE_PROMPT.includes('角色自称「我」，称呼用户为「你」'));
  assert.equal(AI_ARCHIVE_PROMPT.includes('沿用原记忆的人称与称呼方式'), false);
});

function createQueueConcurrencyDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE memory_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      message_ids TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      merge_count INTEGER NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      claim_token TEXT,
      lease_expires_at TEXT,
      started_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL,
      ignore_memory INTEGER NOT NULL DEFAULT 0,
      parent_id TEXT,
      parent_seq_end INTEGER
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE characters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
  `);
  db.prepare("INSERT INTO characters (id, name) VALUES ('char-a', '艾莉丝')").run();
  return db;
}

async function waitUntil(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('timed out waiting for condition');
}

test('memory-queue 跨对话并发提取，同对话仍严格串行且不搁浅后续任务', async t => {
  const db = createQueueConcurrencyDb();
  t.after(() => db.close());

  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, metadata, created_at, seq)
    VALUES
      ('msg-a1', 'conv-a', 'user', '对话 A 第一条待提取消息，内容足够长。', '{}', '2026-06-05T00:00:01.000Z', 1),
      ('msg-a2', 'conv-a', 'user', '对话 A 第二条待提取消息，内容足够长。', '{}', '2026-06-05T00:00:02.000Z', 2),
      ('msg-b1', 'conv-b', 'user', '对话 B 第一条待提取消息，内容足够长。', '{}', '2026-06-05T00:00:03.000Z', 1)
  `).run();

  const inFlightByConv = new Map();
  let activeTotal = 0;
  let maxConcurrentTotal = 0;
  const startedOrder = [];
  const gates = new Map();

  const queue = requireFreshWithMocks('../src/lib/memory-queue.ts', {
    '@/lib/db': { getDb: () => db },
    '@/lib/settings': { loadSettings: () => settings() },
    '@/lib/memory-engine': {
      getCommittedExtractionResult: () => null,
      extractMemories: async (_characterId, _convText, _settings, options) => {
        const key = `${options.conversationId}:${options.messageIds[0]}`;
        const convCount = (inFlightByConv.get(options.conversationId) || 0) + 1;
        inFlightByConv.set(options.conversationId, convCount);
        assert.equal(convCount, 1, `同对话 ${options.conversationId} 不得并发提取`);

        activeTotal += 1;
        maxConcurrentTotal = Math.max(maxConcurrentTotal, activeTotal);
        startedOrder.push(key);

        try {
          if (key === 'conv-a:msg-a1' || key === 'conv-b:msg-b1') {
            await new Promise(resolve => {
              gates.set(key, resolve);
            });
          }
          return { insertCount: 0, mergeCount: 0 };
        } finally {
          activeTotal -= 1;
          inFlightByConv.set(options.conversationId, (inFlightByConv.get(options.conversationId) || 1) - 1);
        }
      },
    },
    '@/lib/memory-profile': {
      enqueueMemoryProfilePatchExtraction: () => {},
      triggerMemoryProfileQueue: () => {},
    },
  });

  // 先入队 conv-a 的两条任务和 conv-b 的一条任务
  queue.enqueueExtraction('char-a', 'conv-a', [{ id: 'msg-a1' }]);
  queue.enqueueExtraction('char-a', 'conv-a', [{ id: 'msg-a2' }]);
  queue.enqueueExtraction('char-a', 'conv-b', [{ id: 'msg-b1' }]);

  // conv-a:msg-a1 与 conv-b:msg-b1 应并发在途；conv-a:msg-a2 必须等待
  await waitUntil(() => gates.has('conv-a:msg-a1') && gates.has('conv-b:msg-b1'));
  assert.equal(maxConcurrentTotal, 2);
  assert.equal(startedOrder.includes('conv-a:msg-a2'), false);
  assert.equal(queue.isProcessing(), true);

  // 先完成 conv-b，确认此时其他 worker 退出后 conv-a:msg-a2 仍未提前启动
  gates.get('conv-b:msg-b1')();
  await waitUntil(() => {
    const row = db.prepare("SELECT status FROM memory_tasks WHERE conversation_id = 'conv-b'").get();
    return row?.status === 'done';
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(startedOrder.includes('conv-a:msg-a2'), false);

  // 释放 conv-a:msg-a1，验证 conv-a:msg-a2 自动衔接执行，不会被搁浅
  gates.get('conv-a:msg-a1')();
  await waitUntil(() => {
    const pendingOrProcessing = db.prepare(
      "SELECT COUNT(*) AS count FROM memory_tasks WHERE status IN ('pending', 'processing')"
    ).get().count;
    return pendingOrProcessing === 0 && !queue.isProcessing();
  });

  assert.equal(startedOrder.includes('conv-a:msg-a2'), true);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memory_tasks WHERE status = 'done'").get().count, 3);
  assert.equal(queue.getQueueLength(), 0);
  assert.equal(queue.isProcessing(), false);
});

test('memory-queue 一个 300ms 慢对话不会阻塞两个 20ms 快对话提前完成', async t => {
  const db = createQueueConcurrencyDb();
  t.after(() => db.close());

  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, metadata, created_at, seq)
    VALUES
      ('msg-slow', 'conv-slow', 'user', '慢对话内容，用来模拟上游模型请求耗时较长。', '{}', '2026-06-05T00:00:01.000Z', 1),
      ('msg-fast-1', 'conv-fast-1', 'user', '快对话 1 内容，应在慢对话完成前结束。', '{}', '2026-06-05T00:00:02.000Z', 1),
      ('msg-fast-2', 'conv-fast-2', 'user', '快对话 2 内容，应在慢对话完成前结束。', '{}', '2026-06-05T00:00:03.000Z', 1)
  `).run();

  const delays = {
    'conv-slow': 300,
    'conv-fast-1': 20,
    'conv-fast-2': 20,
  };
  const finishedAt = new Map();
  const finishedOrder = [];
  const startedAt = performance.now();

  const queue = requireFreshWithMocks('../src/lib/memory-queue.ts', {
    '@/lib/db': { getDb: () => db },
    '@/lib/settings': { loadSettings: () => settings() },
    '@/lib/memory-engine': {
      getCommittedExtractionResult: () => null,
      extractMemories: async (_characterId, _convText, _settings, options) => {
        const delayMs = delays[options.conversationId] ?? 0;
        await new Promise(resolve => setTimeout(resolve, delayMs));
        finishedAt.set(options.conversationId, performance.now() - startedAt);
        finishedOrder.push(options.conversationId);
        return { insertCount: 0, mergeCount: 0 };
      },
    },
    '@/lib/memory-profile': {
      enqueueMemoryProfilePatchExtraction: () => {},
      triggerMemoryProfileQueue: () => {},
    },
  });

  queue.enqueueExtraction('char-a', 'conv-slow', [{ id: 'msg-slow' }]);
  queue.enqueueExtraction('char-a', 'conv-fast-1', [{ id: 'msg-fast-1' }]);
  queue.enqueueExtraction('char-a', 'conv-fast-2', [{ id: 'msg-fast-2' }]);

  await waitUntil(() => {
    const doneCount = db.prepare("SELECT COUNT(*) AS count FROM memory_tasks WHERE status = 'done'").get().count;
    return doneCount === 3 && !queue.isProcessing();
  });

  assert.equal(finishedOrder.at(-1), 'conv-slow', '慢对话应最后完成');
  assert.ok(
    finishedAt.get('conv-fast-1') < finishedAt.get('conv-slow'),
    `conv-fast-1 (${finishedAt.get('conv-fast-1')}ms) 应早于 conv-slow (${finishedAt.get('conv-slow')}ms) 完成`,
  );
  assert.ok(
    finishedAt.get('conv-fast-2') < finishedAt.get('conv-slow'),
    `conv-fast-2 (${finishedAt.get('conv-fast-2')}ms) 应早于 conv-slow (${finishedAt.get('conv-slow')}ms) 完成`,
  );
  assert.equal(queue.getQueueLength(), 0);
  assert.equal(queue.isProcessing(), false);
});
