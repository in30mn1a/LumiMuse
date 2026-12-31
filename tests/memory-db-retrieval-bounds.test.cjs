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

function requireFreshWithMocks(modulePath, mocks = {}) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve(modulePath);
    delete require.cache[resolved];
    for (const relativePath of [
      '../src/lib/memory-engine.ts',
      '../src/lib/memory-retrieval.ts',
      '../src/lib/memory-embeddings.ts',
      '../src/lib/db.ts',
      '../src/lib/memory-embedding-schema.ts',
    ]) {
      try {
        delete require.cache[require.resolve(relativePath)];
      } catch {
        // Optional module during red phase.
      }
    }
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

const { migrateMemoryEmbeddingTables } = require('../src/lib/memory-embedding-schema.ts');

function createCoreDb(options) {
  const db = new Database(':memory:', options);
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE characters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
      updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
    );

    CREATE TABLE memories (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      category TEXT NOT NULL,
      content TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.8,
      tags TEXT NOT NULL DEFAULT '[]',
      source_msg_ids TEXT NOT NULL DEFAULT '[]',
      memory_kind TEXT,
      importance REAL,
      emotional_weight REAL,
      status TEXT,
      pinned INTEGER,
      last_used_at TEXT,
      usage_count INTEGER,
      metadata TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    INSERT INTO characters (id, name) VALUES ('char-a', '艾莉丝');
  `);
  return db;
}

function createLegacyMigrationDb() {
  const db = createCoreDb();
  db.exec(`
    INSERT INTO characters (id, name, created_at, updated_at)
    VALUES ('char-b', '露米', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');

    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      title TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      token_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      metadata TEXT NOT NULL DEFAULT '{}'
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
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    INSERT INTO conversations (id, character_id, title, created_at, updated_at)
    VALUES ('conv-legacy', 'char-a', '旧会话', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

    INSERT INTO messages (id, conversation_id, role, content, created_at)
    VALUES
      ('msg-legacy-a', 'conv-legacy', 'user', '第一条', '2026-01-01T00:00:00.000Z'),
      ('msg-legacy-b', 'conv-legacy', 'assistant', '第二条', '2026-01-01T00:00:00.000Z');

    INSERT INTO memory_tasks (
      character_id, conversation_id, message_ids, status, created_at, updated_at
    ) VALUES (
      'char-a', 'conv-legacy', '[]', 'processing',
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z'
    );
  `);
  return db;
}

function injectMigrationFailure(db, marker) {
  let injected = false;
  return {
    exec(sql) {
      if (!injected && sql.includes(marker)) {
        injected = true;
        throw new Error(`injected migration failure: ${marker}`);
      }
      return db.exec(sql);
    },
    prepare: db.prepare.bind(db),
    pragma: db.pragma.bind(db),
    transaction(fn) {
      const tx = db.transaction((...args) => fn(...args));
      return (...args) => tx(...args);
    },
  };
}

function insertMemory(db, overrides = {}) {
  const row = {
    id: overrides.id || crypto.randomUUID().slice(0, 12),
    character_id: overrides.character_id || 'char-a',
    category: overrides.category || '话题历史',
    content: overrides.content || '普通记忆',
    confidence: overrides.confidence ?? 0.9,
    tags: JSON.stringify(overrides.tags || []),
    source_msg_ids: JSON.stringify(overrides.source_msg_ids || []),
    memory_kind: overrides.memory_kind || 'general',
    importance: overrides.importance ?? 0.5,
    emotional_weight: overrides.emotional_weight ?? 0,
    status: overrides.status || 'active',
    pinned: overrides.pinned ? 1 : 0,
    last_used_at: overrides.last_used_at ?? null,
    usage_count: overrides.usage_count ?? 0,
    metadata: JSON.stringify(overrides.metadata || {}),
    created_at: overrides.created_at || '2026-01-01T00:00:00.000Z',
    updated_at: overrides.updated_at || '2026-01-01T00:00:00.000Z',
  };
  db.prepare(`
    INSERT INTO memories (
      id, character_id, category, content, confidence, tags, source_msg_ids,
      memory_kind, importance, emotional_weight, status, pinned, last_used_at,
      usage_count, metadata, created_at, updated_at
    )
    VALUES (
      @id, @character_id, @category, @content, @confidence, @tags, @source_msg_ids,
      @memory_kind, @importance, @emotional_weight, @status, @pinned, @last_used_at,
      @usage_count, @metadata, @created_at, @updated_at
    )
  `).run(row);
}

function createTrackedDb(db) {
  const stats = { memorySelectRows: [], embeddingSelectRows: [] };
  const tracked = {
    exec: db.exec.bind(db),
    pragma: db.pragma.bind(db),
    transaction(fn) {
      const tx = db.transaction((...args) => fn(...args));
      return (...args) => tx(...args);
    },
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        all(...args) {
          const rows = stmt.all(...args);
          if (/SELECT\s+\*\s+FROM\s+memories/i.test(sql) && /status\s*=\s*'active'/i.test(sql)) {
            stats.memorySelectRows.push(rows.length);
          }
          if (/FROM\s+memory_embeddings/i.test(sql) && /status\s*=\s*'ready'/i.test(sql)) {
            stats.embeddingSelectRows.push(rows.length);
          }
          return rows;
        },
        get: stmt.get.bind(stmt),
        run: stmt.run.bind(stmt),
        iterate: stmt.iterate.bind(stmt),
        raw: stmt.raw.bind(stmt),
        columns: stmt.columns.bind(stmt),
        bind: stmt.bind.bind(stmt),
      };
    },
  };
  return { db: tracked, stats };
}

function seedManyMemories(db, total, specialId) {
  const insert = db.prepare(`
    INSERT INTO memories (
      id, character_id, category, content, confidence, tags, source_msg_ids,
      memory_kind, importance, emotional_weight, status, pinned, last_used_at,
      usage_count, metadata, created_at, updated_at
    )
    VALUES (?, 'char-a', '话题历史', ?, 0.9, ?, '[]', ?, ?, 0, 'active', ?, NULL, 0, '{}', ?, ?)
  `);
  const write = db.transaction(() => {
    for (let i = 0; i < total; i += 1) {
      const day = String((i % 28) + 1).padStart(2, '0');
      insert.run(
        `bulk-${i}`,
        `普通日常记录 ${i}，和目标饮品没有关系。`,
        '[]',
        'general',
        0.2,
        0,
        `2026-03-${day}T00:00:00.000Z`,
        `2026-03-${day}T00:00:00.000Z`,
      );
    }
    insert.run(
      specialId,
      '主人明确说过最重要的饮品偏好是 espresso tonic。',
      JSON.stringify(['espresso', 'drink']),
      'user_preference',
      0.99,
      1,
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    );
  });
  write();
}

function seedTailExactMemory(db, distractorCount, specialId) {
  const insert = db.prepare(`
    INSERT INTO memories (
      id, character_id, category, content, confidence, tags, source_msg_ids,
      memory_kind, importance, emotional_weight, status, pinned, last_used_at,
      usage_count, metadata, created_at, updated_at
    )
    VALUES (?, 'char-a', '话题历史', ?, 0.9, ?, '[]', ?, ?, 0, 'active', 0, NULL, 0, '{}', ?, ?)
  `);
  db.transaction(() => {
    for (let i = 0; i < distractorCount; i += 1) {
      insert.run(
        `tail-noise-${i}`,
        `高重要度但无关的日常记录 ${i}。`,
        '[]',
        'general',
        0.8,
        '2026-03-01T00:00:00.000Z',
        '2026-03-01T00:00:00.000Z',
      );
    }
    insert.run(
      specialId,
      '用户明确说过最喜欢的饮品是 espresso tonic。',
      JSON.stringify(['espresso', 'tonic']),
      'user_preference',
      0.1,
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    );
  })();
}

function seedLocalRetrievalCompletenessFixture(db) {
  const insert = db.prepare(`
    INSERT INTO memories (
      id, character_id, category, content, confidence, tags, source_msg_ids,
      memory_kind, importance, emotional_weight, status, pinned, last_used_at,
      usage_count, metadata, created_at, updated_at
    )
    VALUES (?, 'char-a', '话题历史', ?, 0.9, '[]', '[]', 'general', ?, 0,
      'active', 0, NULL, 0, '{}', ?, ?)
  `);
  const rows = [
    ['zero-high-new', '与当前查询完全无关的高重要度近况。', 0.9, '2026-04-01T00:00:00.000Z'],
    ['match-weak', 'espresso 以及一段很长很长的日常背景描述。', 0.1, '2026-03-01T00:00:00.000Z'],
    ['match-strong', 'espresso tonic', 0.1, '2026-02-01T00:00:00.000Z'],
    ['zero-low-old', '另一条与查询完全无关的旧记录。', 0.1, '2026-01-01T00:00:00.000Z'],
  ];
  db.transaction(() => {
    for (const [id, content, importance, timestamp] of rows) {
      insert.run(id, content, importance, timestamp, timestamp);
    }
  })();
}

function seedPriorityMemoriesPastLegacyCap(db, specialId) {
  const insert = db.prepare(`
    INSERT INTO memories (
      id, character_id, category, content, confidence, tags, source_msg_ids,
      memory_kind, importance, emotional_weight, status, pinned, last_used_at,
      usage_count, metadata, created_at, updated_at
    )
    VALUES (?, 'char-a', '关系动态', ?, 0.9, '[]', '[]', 'character_promise', ?, 0.8,
      'active', 0, NULL, 0, '{}', ?, ?)
  `);
  db.transaction(() => {
    for (let i = 0; i < 300; i += 1) {
      insert.run(
        `priority-noise-${i}`,
        `高分承诺 ${i}。`,
        0.95,
        '2026-03-01T00:00:00.000Z',
        '2026-03-01T00:00:00.000Z',
      );
    }
    insert.run(
      specialId,
      '较早但仍然有效的持续承诺。',
      0.85,
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    );
  })();
}

function seedManyReadyEmbeddings(db, total, specialId) {
  const blob = Buffer.from(new Float32Array([1, 0]).buffer);
  const insert = db.prepare(`
    INSERT INTO memory_embeddings (
      memory_id, character_id, provider, model, dimension, embedding_blob,
      normalized, embedding_text_hash, status, created_at, updated_at
    )
    VALUES (?, 'char-a', 'openai-compatible', 'embed', 2, ?, 1, ?, 'ready', ?, ?)
  `);
  const rows = db.prepare('SELECT id, updated_at FROM memories ORDER BY id ASC').all();
  const write = db.transaction(() => {
    for (const row of rows) {
      insert.run(row.id, blob, `hash-${row.id}`, row.updated_at, row.updated_at);
    }
  });
  write();

  assert.equal(rows.length, total + 1);
  assert.ok(rows.some(row => row.id === specialId));
}

function seedSemanticVectorRows(db, distractorCount = 500) {
  const insertMemoryRow = db.prepare(`
    INSERT INTO memories (
      id, character_id, category, content, confidence, tags, source_msg_ids,
      memory_kind, importance, emotional_weight, status, pinned, last_used_at,
      usage_count, metadata, created_at, updated_at
    )
    VALUES (
      ?, 'char-a', '话题历史', ?, 0.9, '[]', '[]',
      'general', ?, 0, 'active', 0, NULL,
      0, '{}', ?, ?
    )
  `);
  const insertEmbeddingRow = db.prepare(`
    INSERT INTO memory_embeddings (
      memory_id, character_id, provider, model, dimension, embedding_blob,
      normalized, embedding_text_hash, status, created_at, updated_at
    )
    VALUES (?, 'char-a', 'openai-compatible', 'embed', 2, ?, 1, ?, 'ready', ?, ?)
  `);
  const unrelatedBlob = Buffer.from(new Float32Array([-1, 0]).buffer);
  const exactBlob = Buffer.from(new Float32Array([1, 0]).buffer);

  db.transaction(() => {
    for (let i = 0; i < distractorCount; i += 1) {
      const id = `semantic-noise-${i}`;
      const day = String((i % 28) + 1).padStart(2, '0');
      const updatedAt = `2026-05-${day}T00:00:00.000Z`;
      insertMemoryRow.run(
        id,
        `高重要度但无关的向量记忆 ${i}。`,
        0.84,
        updatedAt,
        updatedAt,
      );
      insertEmbeddingRow.run(id, unrelatedBlob, `hash-${id}`, updatedAt, updatedAt);
    }

    insertMemoryRow.run(
      'semantic-exact',
      '主人精确说过语义检索目标是青柠气泡水。',
      0.1,
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    );
    insertEmbeddingRow.run(
      'semantic-exact',
      exactBlob,
      'hash-semantic-exact',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    );
  })();
}

test('向量索引迁移创建级联外键，删除角色会清理 embedding 与 task', () => {
  const db = createCoreDb();
  insertMemory(db, { id: 'mem-fk', content: '需要向量索引的记忆。' });
  migrateMemoryEmbeddingTables(db);

  const embeddingFks = db.prepare('PRAGMA foreign_key_list(memory_embeddings)').all();
  const taskFks = db.prepare('PRAGMA foreign_key_list(memory_embedding_tasks)').all();
  assert.ok(embeddingFks.some(row => row.table === 'memories' && row.from === 'memory_id' && row.on_delete === 'CASCADE'));
  assert.ok(embeddingFks.some(row => row.table === 'characters' && row.from === 'character_id' && row.on_delete === 'CASCADE'));
  assert.ok(taskFks.some(row => row.table === 'memories' && row.from === 'memory_id' && row.on_delete === 'CASCADE'));
  assert.ok(taskFks.some(row => row.table === 'characters' && row.from === 'character_id' && row.on_delete === 'CASCADE'));

  db.prepare(`
    INSERT INTO memory_embeddings (
      memory_id, character_id, provider, model, dimension, embedding_blob,
      normalized, embedding_text_hash, status, created_at, updated_at
    )
    VALUES ('mem-fk', 'char-a', 'mock', 'embed', 2, ?, 1, 'hash-a', 'ready', '2026-01-01', '2026-01-01')
  `).run(Buffer.from(new Float32Array([1, 0]).buffer));
  db.prepare(`
    INSERT INTO memory_embedding_tasks (memory_id, character_id, reason, status, created_at, updated_at)
    VALUES ('mem-fk', 'char-a', 'rebuild', 'pending', '2026-01-01', '2026-01-01')
  `).run();

  db.prepare("DELETE FROM characters WHERE id = 'char-a'").run();

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_embeddings').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_embedding_tasks').get().n, 0);
});

test('向量索引入队、处理、状态统计和检索均不在运行时执行 DDL 或 PRAGMA', async () => {
  const schemaQueries = [];
  const db = createCoreDb({
    verbose(sql) {
      if (/^\s*(?:CREATE|ALTER|DROP|PRAGMA)\b/i.test(sql)) schemaQueries.push(sql);
    },
  });
  const { __migrateForTests } = requireFreshWithMocks('../src/lib/db.ts');
  __migrateForTests(db);
  insertMemory(db, { id: 'indexed' });
  const index = requireFreshWithMocks('../src/lib/memory-embeddings.ts');
  const target = { provider: 'mock', model: 'embed', dimension: 2 };
  assert.ok(schemaQueries.length > 0);
  schemaQueries.length = 0;

  assert.equal(index.enqueueMemoryEmbeddingTask('indexed', 'char-a', 'created', db), true);
  const result = await index.processMemoryEmbeddingTasks(target, { db, embed: async () => [1, 0] });
  assert.deepEqual(result, { processed: 1, failed: 0 });
  assert.equal(index.getMemoryIndexStatus('char-a', db, target).ready, 1);
  assert.equal(index.loadReadyMemoryEmbeddings('char-a', { ...target, db }).length, 1);
  assert.deepEqual(schemaQueries, []);
});

test('embedding 去重与唯一索引迁移失败时回滚，成功后可幂等重跑', () => {
  const db = createCoreDb();
  insertMemory(db, { id: 'mem-dupe-a', content: '重复 embedding A。' });
  insertMemory(db, { id: 'mem-dupe-b', content: '重复 task B。' });
  db.exec(`
    CREATE TABLE memory_embeddings (
      memory_id TEXT NOT NULL,
      character_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      dimension INTEGER NOT NULL,
      embedding_blob BLOB NOT NULL,
      normalized INTEGER NOT NULL DEFAULT 1,
      embedding_text_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ready',
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE memory_embedding_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_id TEXT NOT NULL,
      character_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      retry_count INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  const blob = Buffer.from(new Float32Array([1, 0]).buffer);
  const insertEmbedding = db.prepare(`
    INSERT INTO memory_embeddings (
      memory_id, character_id, provider, model, dimension, embedding_blob,
      normalized, embedding_text_hash, status, created_at, updated_at
    )
    VALUES ('mem-dupe-a', 'char-a', 'mock', 'embed', 2, ?, 1, ?, 'ready', ?, ?)
  `);
  insertEmbedding.run(blob, 'old-hash', '2026-01-01', '2026-01-01');
  insertEmbedding.run(blob, 'new-hash', '2026-01-02', '2026-01-02');
  db.exec(`
    INSERT INTO memory_embedding_tasks (memory_id, character_id, reason, status, created_at, updated_at)
    VALUES
      ('mem-dupe-b', 'char-a', 'rebuild', 'pending', '2026-01-01', '2026-01-01'),
      ('mem-dupe-b', 'char-a', 'usage', 'processing', '2026-01-02', '2026-01-02');
  `);

  const { __migrateForTests } = requireFreshWithMocks('../src/lib/db.ts');
  let injectedFailure = false;
  const failingDb = {
    exec(sql) {
      const marker = 'CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_embeddings_unique_model';
      if (!injectedFailure && sql.includes(marker)) {
        injectedFailure = true;
        throw new Error('injected index failure');
      }
      return db.exec(sql);
    },
    prepare: db.prepare.bind(db),
    pragma: db.pragma.bind(db),
    transaction(fn) {
      const tx = db.transaction(() => fn());
      return () => tx();
    },
  };

  assert.throws(() => __migrateForTests(failingDb), /injected index failure/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_embeddings').get().n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_embedding_tasks WHERE status IN ('pending', 'processing')").get().n, 2);
  assert.deepEqual(db.pragma('foreign_key_list(memory_embeddings)'), []);
  assert.ok(!db.pragma('table_info(memory_embedding_tasks)').some(row => row.name === 'claim_token'));

  __migrateForTests(db);
  __migrateForTests(db);

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_embeddings').get().n, 1);
  assert.equal(db.prepare("SELECT embedding_text_hash FROM memory_embeddings WHERE memory_id = 'mem-dupe-a'").get().embedding_text_hash, 'new-hash');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_embedding_tasks WHERE status IN ('pending', 'processing')").get().n, 1);
  assert.equal(db.prepare("SELECT status FROM memory_embedding_tasks WHERE memory_id = 'mem-dupe-b'").get().status, 'processing');
});

test('seq/sort_order/started_at 迁移组在中途失败时回滚，重跑后完整回填', () => {
  const { __migrateForTests } = requireFreshWithMocks('../src/lib/db.ts');
  const scenarios = [
    {
      column: 'seq',
      table: 'messages',
      marker: 'CREATE INDEX IF NOT EXISTS idx_messages_seq',
      verify(db) {
        assert.deepEqual(
          db.prepare('SELECT seq FROM messages ORDER BY rowid').all().map(row => row.seq),
          [1, 2],
        );
        assert.ok(db.prepare("PRAGMA index_list(messages)").all().some(index => index.name === 'idx_messages_seq'));
      },
    },
    {
      column: 'sort_order',
      table: 'characters',
      marker: 'CREATE INDEX IF NOT EXISTS idx_characters_sort_order',
      verify(db) {
        assert.deepEqual(
          db.prepare('SELECT id, sort_order FROM characters ORDER BY sort_order').all(),
          [
            { id: 'char-b', sort_order: 1 },
            { id: 'char-a', sort_order: 2 },
          ],
        );
        assert.ok(db.prepare("PRAGMA index_list(characters)").all().some(index => index.name === 'idx_characters_sort_order'));
      },
    },
    {
      column: 'started_at',
      table: 'memory_tasks',
      marker: 'SET started_at = updated_at',
      verify(db) {
        assert.equal(
          db.prepare("SELECT started_at FROM memory_tasks WHERE conversation_id = 'conv-legacy'").get().started_at,
          '2026-01-01T00:01:00.000Z',
        );
      },
    },
  ];

  for (const scenario of scenarios) {
    const db = createLegacyMigrationDb();
    assert.throws(
      () => __migrateForTests(injectMigrationFailure(db, scenario.marker)),
      /injected migration failure/,
    );
    assert.ok(
      !db.prepare(`PRAGMA table_info(${scenario.table})`).all().some(column => column.name === scenario.column),
      `${scenario.column} should roll back with its migration group`,
    );

    __migrateForTests(db);
    __migrateForTests(db);
    scenario.verify(db);
  }
});

test('message history migration adds an index for created_at-first stable ordering', () => {
  const db = createLegacyMigrationDb();
  const { __migrateForTests } = requireFreshWithMocks('../src/lib/db.ts');
  __migrateForTests(db);
  db.exec(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at)
    VALUES ('conv-history', 'char-a', '历史索引', '2026-07-11T00:00:00.000Z', '2026-07-11T00:00:00.000Z');
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES
      ('msg-seq-late', 'conv-history', 'user', '同秒后序', 1, '2026-07-11T00:00:01.000Z', 9, '{}'),
      ('msg-created-late', 'conv-history', 'assistant', '创建时间更晚', 1, '2026-07-11T00:00:02.000Z', 1, '{}'),
      ('msg-seq-early', 'conv-history', 'assistant', '同秒前序', 1, '2026-07-11T00:00:01.000Z', 2, '{}');
  `);

  const plan = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT * FROM messages
    WHERE conversation_id = ?
    ORDER BY created_at ASC, seq ASC
  `).all('conv-history');
  const rows = db.prepare(`
    SELECT id FROM messages
    WHERE conversation_id = ?
    ORDER BY created_at ASC, seq ASC
  `).all('conv-history');

  assert.ok(plan.some(row => String(row.detail).includes('idx_messages_conversation_created_seq')));
  assert.equal(plan.some(row => String(row.detail).includes('USE TEMP B-TREE FOR ORDER BY')), false);
  assert.deepEqual(rows.map(row => row.id), ['msg-seq-early', 'msg-seq-late', 'msg-created-late']);
});

test('database migration records the current schema version and rejects future versions before writes', () => {
  const db = createLegacyMigrationDb();
  const { CURRENT_SCHEMA_VERSION, __migrateForTests } = requireFreshWithMocks('../src/lib/db.ts');

  assert.equal(db.pragma('user_version', { simple: true }), 0);
  __migrateForTests(db);
  assert.equal(db.pragma('user_version', { simple: true }), CURRENT_SCHEMA_VERSION);

  const futureDb = new Database(':memory:');
  futureDb.pragma(`user_version = ${CURRENT_SCHEMA_VERSION + 1}`);
  let execCalls = 0;
  let prepareCalls = 0;
  const guardedDb = {
    pragma: futureDb.pragma.bind(futureDb),
    exec(sql) {
      execCalls += 1;
      return futureDb.exec(sql);
    },
    prepare(sql) {
      prepareCalls += 1;
      return futureDb.prepare(sql);
    },
    transaction: futureDb.transaction.bind(futureDb),
  };

  assert.throws(
    () => __migrateForTests(guardedDb),
    new RegExp(`schema version ${CURRENT_SCHEMA_VERSION + 1}.*supports ${CURRENT_SCHEMA_VERSION}`, 'i'),
  );
  assert.equal(execCalls, 0);
  assert.equal(prepareCalls, 0);
});

test('character memory mode migration copies the legacy global mode once and defaults new characters to full', () => {
  const db = createLegacyMigrationDb();
  db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
    'memory_engine',
    JSON.stringify({
      enabled: true,
      embedding_enabled: true,
      fallback_local_enabled: false,
      chat_injection_mode: 'vector',
    }),
  );
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('limit_inject', 'false');

  const { __migrateForTests } = requireFreshWithMocks('../src/lib/db.ts');
  __migrateForTests(db);

  assert.deepEqual(
    db.prepare('SELECT id, memory_chat_injection_mode FROM characters ORDER BY id').all(),
    [
      { id: 'char-a', memory_chat_injection_mode: 'vector' },
      { id: 'char-b', memory_chat_injection_mode: 'vector' },
    ],
  );

  db.prepare("UPDATE settings SET value = ? WHERE key = 'memory_engine'").run(
    JSON.stringify({ chat_injection_mode: 'local' }),
  );
  __migrateForTests(db);
  assert.equal(
    db.prepare("SELECT memory_chat_injection_mode FROM characters WHERE id = 'char-a'").get().memory_chat_injection_mode,
    'vector',
  );

  db.prepare("INSERT INTO characters (id, name) VALUES ('char-new', '新角色')").run();
  assert.equal(
    db.prepare("SELECT memory_chat_injection_mode FROM characters WHERE id = 'char-new'").get().memory_chat_injection_mode,
    'full',
  );
});

test('message search migration keeps a trigram index synchronized and adds an indexed date path', () => {
  const db = createLegacyMigrationDb();
  const { __migrateForTests } = requireFreshWithMocks('../src/lib/db.ts');
  __migrateForTests(db);
  __migrateForTests(db);

  for (const triggerName of ['messages_fts_ad', 'messages_fts_trigram_ad']) {
    const trigger = db.prepare(`
      SELECT sql FROM sqlite_master
      WHERE type = 'trigger' AND name = ?
    `).get(triggerName);
    assert.match(trigger.sql, /DELETE FROM messages_fts(?:_trigram)? WHERE rowid = old\.rowid/);
  }

  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES ('msg-search-cjk', 'conv-legacy', 'user', '主人今天很开心', 1, '2026-07-11T00:00:00.000Z', 3, '{}')
  `).run();

  for (const table of ['messages_fts', 'messages_fts_trigram']) {
    assert.deepEqual(
      db.prepare(`
        SELECT m.id
        FROM messages m
        JOIN ${table} fts ON fts.id = m.id
        WHERE fts.rowid != m.rowid
      `).all(),
      [],
      `${table} rowid must stay aligned with messages.rowid`,
    );
    const deletePlan = db.prepare(`
      EXPLAIN QUERY PLAN DELETE FROM ${table} WHERE rowid = ?
    `).all(1);
    assert.ok(deletePlan.some(row => String(row.detail).includes('VIRTUAL TABLE INDEX 0:=')));
  }

  const trigramPlan = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT id FROM messages_fts_trigram
    WHERE messages_fts_trigram MATCH ?
  `).all('"主人今天"');
  const datePlan = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT id FROM messages
    WHERE created_at >= ? AND created_at <= ?
    ORDER BY created_at ASC
  `).all('2026-07-11T00:00:00.000Z', '2026-07-11T23:59:59.999Z');

  assert.ok(trigramPlan.some(row => /SCAN messages_fts_trigram VIRTUAL TABLE INDEX/.test(String(row.detail))));
  assert.deepEqual(
    db.prepare('SELECT id FROM messages_fts_trigram WHERE messages_fts_trigram MATCH ?').all('"主人今天"'),
    [{ id: 'msg-search-cjk' }],
  );
  assert.ok(datePlan.some(row => String(row.detail).includes('idx_messages_created_at')));
  assert.equal(datePlan.some(row => String(row.detail).includes('USE TEMP B-TREE FOR ORDER BY')), false);

  db.prepare("UPDATE messages SET content = '主人明天很开心' WHERE id = 'msg-search-cjk'").run();
  assert.deepEqual(
    db.prepare('SELECT id FROM messages_fts_trigram WHERE messages_fts_trigram MATCH ?').all('"主人今天"'),
    [],
  );
  assert.deepEqual(
    db.prepare('SELECT id FROM messages_fts_trigram WHERE messages_fts_trigram MATCH ?').all('"主人明天"'),
    [{ id: 'msg-search-cjk' }],
  );

  db.prepare("DELETE FROM messages WHERE id = 'msg-search-cjk'").run();
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages_fts').get().count, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages_fts_trigram').get().count, 2);
});

test('message search migration repairs equal-count FTS rows whose rowids are misaligned', () => {
  const db = createLegacyMigrationDb();
  const { __migrateForTests } = requireFreshWithMocks('../src/lib/db.ts');
  __migrateForTests(db);

  for (const table of ['messages_fts', 'messages_fts_trigram']) {
    db.exec(`
      DELETE FROM ${table};
      INSERT INTO ${table}(rowid, id, content, role, conversation_id, created_at, seq)
      SELECT rowid + 1000, id, content, role, conversation_id, created_at, seq
      FROM messages;
    `);
    assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count, 2);
  }
  db.exec(`
    DROP TRIGGER messages_fts_ad;
    CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
      DELETE FROM messages_fts WHERE id = old.id;
    END;
    DROP TRIGGER messages_fts_trigram_ad;
    CREATE TRIGGER messages_fts_trigram_ad AFTER DELETE ON messages BEGIN
      DELETE FROM messages_fts_trigram WHERE id = old.id;
    END;
  `);
  db.pragma('user_version = 1');

  __migrateForTests(db);

  for (const table of ['messages_fts', 'messages_fts_trigram']) {
    assert.deepEqual(
      db.prepare(`
        SELECT m.id
        FROM messages m
        JOIN ${table} fts ON fts.id = m.id
        WHERE fts.rowid != m.rowid
      `).all(),
      [],
      `${table} must be rebuilt even when its row count already matches messages`,
    );
  }
  for (const triggerName of ['messages_fts_ad', 'messages_fts_trigram_ad']) {
    const trigger = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(triggerName);
    assert.match(trigger.sql, /WHERE rowid = old\.rowid/);
  }
});

test('seq/sort_order/started_at 迁移会补完旧版本遗留的半迁移状态', () => {
  const db = createLegacyMigrationDb();
  db.exec(`
    ALTER TABLE messages ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE characters ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE memory_tasks ADD COLUMN started_at TEXT;
  `);

  const { __migrateForTests } = requireFreshWithMocks('../src/lib/db.ts');
  __migrateForTests(db);

  assert.deepEqual(
    db.prepare('SELECT seq FROM messages ORDER BY rowid').all().map(row => row.seq),
    [1, 2],
  );
  assert.ok(db.prepare("PRAGMA index_list(messages)").all().some(index => index.name === 'idx_messages_seq'));
  assert.deepEqual(
    db.prepare('SELECT id, sort_order FROM characters ORDER BY sort_order').all(),
    [
      { id: 'char-b', sort_order: 1 },
      { id: 'char-a', sort_order: 2 },
    ],
  );
  assert.ok(db.prepare("PRAGMA index_list(characters)").all().some(index => index.name === 'idx_characters_sort_order'));
  assert.equal(
    db.prepare("SELECT started_at FROM memory_tasks WHERE conversation_id = 'conv-legacy'").get().started_at,
    '2026-01-01T00:01:00.000Z',
  );
});

test('迁移旧无 FK embedding 表会保留认领与租约，重建约束后可级联清理', () => {
  const db = createCoreDb();
  insertMemory(db, { id: 'mem-legacy-fk', content: '旧表里已经存在的 embedding。' });
  db.exec(`
    CREATE TABLE memory_embeddings (
      memory_id TEXT NOT NULL,
      character_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      dimension INTEGER NOT NULL,
      embedding_blob BLOB NOT NULL,
      normalized INTEGER NOT NULL DEFAULT 1,
      embedding_text_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ready',
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE memory_embedding_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_id TEXT NOT NULL,
      character_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      claim_token TEXT,
      lease_expires_at TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.prepare(`
    INSERT INTO memory_embeddings (
      memory_id, character_id, provider, model, dimension, embedding_blob,
      normalized, embedding_text_hash, status, created_at, updated_at
    )
    VALUES ('mem-legacy-fk', 'char-a', 'mock', 'embed', 2, ?, 1, 'hash-a', 'ready', '2026-01-01', '2026-01-01')
  `).run(Buffer.from(new Float32Array([1, 0]).buffer));
  db.prepare(`
    INSERT INTO memory_embedding_tasks (
      memory_id, character_id, reason, status, claim_token, lease_expires_at, created_at, updated_at
    )
    VALUES ('mem-legacy-fk', 'char-a', 'rebuild', 'processing', 'claim-1', '2099-01-01', '2026-01-01', '2026-01-01')
  `).run();

  const { __migrateForTests } = requireFreshWithMocks('../src/lib/db.ts');
  __migrateForTests(db);
  __migrateForTests(db);

  const embeddingFks = db.prepare('PRAGMA foreign_key_list(memory_embeddings)').all();
  const taskFks = db.prepare('PRAGMA foreign_key_list(memory_embedding_tasks)').all();
  assert.ok(embeddingFks.some(row => row.table === 'memories' && row.from === 'memory_id' && row.on_delete === 'CASCADE'));
  assert.ok(embeddingFks.some(row => row.table === 'characters' && row.from === 'character_id' && row.on_delete === 'CASCADE'));
  assert.ok(taskFks.some(row => row.table === 'memories' && row.from === 'memory_id' && row.on_delete === 'CASCADE'));
  assert.ok(taskFks.some(row => row.table === 'characters' && row.from === 'character_id' && row.on_delete === 'CASCADE'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_embeddings').get().n, 1);
  assert.deepEqual(db.prepare('SELECT status, claim_token, lease_expires_at FROM memory_embedding_tasks').all(), [
    { status: 'processing', claim_token: 'claim-1', lease_expires_at: '2099-01-01' },
  ]);

  db.prepare("DELETE FROM characters WHERE id = 'char-a'").run();

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_embeddings').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_embedding_tasks').get().n, 0);
});

test('retrieveRelevantMemories 可召回第 500 条之后低 importance、较旧但精确相关的 active 记忆', () => {
  const db = createCoreDb();
  seedTailExactMemory(db, 600, 'tail-exact-match');
  const { retrieveRelevantMemories } = requireFreshWithMocks('../src/lib/memory-engine.ts', {
    '@/lib/db': { getDb: () => db },
  });

  const result = retrieveRelevantMemories('espresso tonic', 'char-a', 5);
  const unlimited = retrieveRelevantMemories('espresso tonic', 'char-a', Number.POSITIVE_INFINITY);

  assert.ok(result.some(memory => memory.id === 'tail-exact-match'));
  assert.equal(unlimited[0]?.id, 'tail-exact-match', '不限条数仍应按关键词相关性排序，而非数据库 importance 顺序');
  assert.equal(unlimited.length, 601, '不限条数时不能丢弃零关键词交集的 active 记忆');
  assert.equal(new Set(unlimited.map(memory => memory.id)).size, 601);
});

test('retrieveRelevantMemories 不限条数时相关项优先且保留全部零交集候选，有限语义不变', () => {
  const db = createCoreDb();
  seedLocalRetrievalCompletenessFixture(db);
  const { retrieveRelevantMemories } = requireFreshWithMocks('../src/lib/memory-engine.ts', {
    '@/lib/db': { getDb: () => db },
  });

  const unlimited = retrieveRelevantMemories('espresso tonic', 'char-a', Number.POSITIVE_INFINITY);
  assert.deepEqual(
    unlimited.map(memory => memory.id),
    ['match-strong', 'match-weak', 'zero-high-new', 'zero-low-old'],
  );
  assert.deepEqual(
    retrieveRelevantMemories('espresso tonic', 'char-a', 2).map(memory => memory.id),
    ['match-strong', 'match-weak'],
  );
  assert.deepEqual(
    retrieveRelevantMemories('espresso tonic', 'char-a', 10).map(memory => memory.id),
    ['zero-high-new', 'match-weak', 'match-strong', 'zero-low-old'],
  );
});

test('retrieveRelevantMemories 空查询或完全无命中时保持完整数据库顺序', () => {
  const db = createCoreDb();
  seedLocalRetrievalCompletenessFixture(db);
  const { retrieveRelevantMemories } = requireFreshWithMocks('../src/lib/memory-engine.ts', {
    '@/lib/db': { getDb: () => db },
  });
  const expectedAll = ['zero-high-new', 'match-weak', 'match-strong', 'zero-low-old'];

  for (const query of ['', 'completely absent query']) {
    assert.deepEqual(
      retrieveRelevantMemories(query, 'char-a', Number.POSITIVE_INFINITY).map(memory => memory.id),
      expectedAll,
    );
    assert.deepEqual(
      retrieveRelevantMemories(query, 'char-a', 2).map(memory => memory.id),
      expectedAll.slice(0, 2),
    );
  }
});

test('增强记忆的 priority 召回不会在 300 条处截断仍然有效的高优先级记忆', async () => {
  const db = createCoreDb();
  seedPriorityMemoriesPastLegacyCap(db, 'priority-after-300');
  const { retrieveWorkingMemoryPackage } = requireFreshWithMocks('../src/lib/memory-retrieval.ts', {
    '@/lib/db': { getDb: () => db },
  });

  const result = await retrieveWorkingMemoryPackage({
    characterId: 'char-a',
    queryText: '与目标承诺无关的当前消息',
    settings: {
      memory_inject: true,
      limit_inject: false,
      memory_max_inject: 30,
      memory_engine: {
        enabled: true,
        embedding_enabled: false,
        reranker_enabled: false,
        fallback_local_enabled: true,
        memory_package_token_budget: 50000,
        retrieval_token_budget: 1000,
        final_top_k: 30,
      },
    },
    deps: {
      localRetrieve: () => [],
      loadMemoryProfile: () => null,
      markMemoriesUsed: () => {},
      tokenCounter: text => Math.ceil(text.length / 100),
    },
  });

  assert.equal(result.diagnostics.candidateCount, 301);
  assert.ok(result.selectedMemories.some(memory => memory.id === 'priority-after-300'));
});

test('legacy fallback 在 limit_inject=false 时读取全部 active 记忆，并优先保留 pinned/high-importance/recent', async () => {
  const db = createCoreDb();
  seedManyMemories(db, 2000, 'legacy-pinned');
  const tracked = createTrackedDb(db);
  const { retrieveWorkingMemoryPackage } = requireFreshWithMocks('../src/lib/memory-retrieval.ts', {
    '@/lib/db': { getDb: () => tracked.db },
  });

  const result = await retrieveWorkingMemoryPackage({
    characterId: 'char-a',
    queryText: 'espresso tonic 饮品偏好',
    settings: {
      memory_inject: true,
      limit_inject: false,
      memory_max_inject: 30,
      memory_engine: {
        enabled: false,
        embedding_enabled: false,
        reranker_enabled: false,
        fallback_local_enabled: true,
        memory_package_token_budget: 5000,
        retrieval_token_budget: 1000,
        final_top_k: 30,
      },
    },
    deps: {
      loadMemoryProfile: () => null,
      tokenCounter: text => Math.ceil(text.length / 100),
    },
  });

  // 全量注入路径不再有 300 条候选上限:全部 active 记忆进入候选池,由 token 预算裁剪
  assert.ok(
    tracked.stats.memorySelectRows.some(count => count === 2001),
    `legacy full injection should load all active candidates, got ${tracked.stats.memorySelectRows.join(', ')}`,
  );
  assert.ok(result.selectedMemories.some(memory => memory.id === 'legacy-pinned'));
});

test('loadReadyMemoryEmbeddings 单次读取 scanLimit 内 ready rows，并优先排序 pinned/high-importance 候选', () => {
  const db = createCoreDb();
  seedManyMemories(db, 2000, 'vector-pinned');
  const { loadReadyMemoryEmbeddings } = requireFreshWithMocks('../src/lib/memory-embeddings.ts');
  migrateMemoryEmbeddingTables(db);
  seedManyReadyEmbeddings(db, 2000, 'vector-pinned');
  const tracked = createTrackedDb(db);

  const rows = loadReadyMemoryEmbeddings('char-a', {
    provider: 'openai-compatible',
    model: 'embed',
    dimension: 2,
    db: tracked.db,
  });

  assert.deepEqual(tracked.stats.embeddingSelectRows, [2001]);
  assert.equal(rows.length, 2001);
  assert.equal(rows[0].memory_id, 'vector-pinned');
});

test('vector retrieval 单次扫描等价候选集并召回低 importance 的精确语义记忆', async () => {
  const db = createCoreDb();
  migrateMemoryEmbeddingTables(db);
  seedSemanticVectorRows(db);
  const tracked = createTrackedDb(db);
  const { retrieveWorkingMemoryPackage } = requireFreshWithMocks('../src/lib/memory-retrieval.ts', {
    '@/lib/db': { getDb: () => tracked.db },
  });

  const result = await retrieveWorkingMemoryPackage({
    characterId: 'char-a',
    queryText: '青柠气泡水',
    settings: {
      memory_inject: true,
      limit_inject: true,
      memory_max_inject: 5,
      memory_engine: {
        enabled: true,
        embedding_enabled: true,
        embedding_api_base: 'https://example.com/v1',
        embedding_api_key: 'test-key',
        embedding_model: 'embed',
        embedding_dimension: 2,
        fallback_local_enabled: false,
        reranker_enabled: false,
        memory_package_token_budget: 5000,
        vector_top_k: 1,
        final_top_k: 5,
      },
    },
    deps: {
      embedText: async () => [1, 0],
      localRetrieve: () => {
        throw new Error('local fallback should stay disabled');
      },
      loadMemoryProfile: () => null,
      markMemoriesUsed: () => {},
      tokenCounter: text => Math.ceil(text.length / 100),
    },
  });

  assert.deepEqual(tracked.stats.embeddingSelectRows, [501]);
  assert.equal(result.mode, 'vector');
  assert.ok(result.selectedMemories.some(memory => memory.id === 'semantic-exact'));
  assert.match(result.text, /青柠气泡水/);
});

test('vector retrieval 可召回默认第 5000 条之后低 importance 但精确相关的向量记忆', async () => {
  const db = createCoreDb();
  migrateMemoryEmbeddingTables(db);
  seedSemanticVectorRows(db, 5000);
  const tracked = createTrackedDb(db);
  const { retrieveWorkingMemoryPackage } = requireFreshWithMocks('../src/lib/memory-retrieval.ts', {
    '@/lib/db': { getDb: () => tracked.db },
  });

  const result = await retrieveWorkingMemoryPackage({
    characterId: 'char-a',
    queryText: '青柠气泡水',
    settings: {
      memory_inject: true,
      limit_inject: true,
      memory_max_inject: 5,
      memory_engine: {
        enabled: true,
        embedding_enabled: true,
        embedding_api_base: 'https://example.com/v1',
        embedding_api_key: 'test-key',
        embedding_model: 'embed',
        embedding_dimension: 2,
        fallback_local_enabled: false,
        reranker_enabled: false,
        memory_package_token_budget: 5000,
        vector_top_k: 1,
        final_top_k: 5,
        total_retrieval_timeout_ms: 10_000,
      },
    },
    deps: {
      embedText: async () => [1, 0],
      localRetrieve: () => {
        throw new Error('local fallback should stay disabled');
      },
      loadMemoryProfile: () => null,
      markMemoriesUsed: () => {},
      tokenCounter: text => Math.ceil(text.length / 100),
    },
  });

  assert.deepEqual(tracked.stats.embeddingSelectRows, [5001]);
  assert.equal(result.mode, 'vector');
  assert.ok(result.selectedMemories.some(memory => memory.id === 'semantic-exact'));
  assert.match(result.text, /青柠气泡水/);
});

test('memories migration adds composite status/sort indexes used without temp B-tree sorts and upgrades legacy tables', () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE characters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
      updated_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
    );

    CREATE TABLE memories (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      category TEXT NOT NULL,
      content TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.8,
      tags TEXT NOT NULL DEFAULT '[]',
      source_msg_ids TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    INSERT INTO characters (id, name) VALUES ('char-a', '艾莉丝');
    INSERT INTO memories (id, character_id, category, content, created_at, updated_at)
    VALUES ('legacy-mem-1', 'char-a', '话题历史', '旧表遗留记忆', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  `);

  const { __migrateForTests } = requireFreshWithMocks('../src/lib/db.ts');
  __migrateForTests(db);
  __migrateForTests(db);

  const indexNames = db.prepare('PRAGMA index_list(memories)').all().map(row => row.name);
  assert.ok(indexNames.includes('idx_memories_character'));
  assert.ok(indexNames.includes('idx_memories_character_status_priority'));
  assert.ok(indexNames.includes('idx_memories_character_status_created'));

  const priorityPlan = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT * FROM memories
    WHERE character_id = ?
      AND status = 'active'
      AND (
        COALESCE(pinned, 0) > 0
        OR COALESCE(importance, 0) >= 0.85
        OR memory_kind = 'character_promise'
      )
    ORDER BY
      COALESCE(pinned, 0) DESC,
      COALESCE(importance, 0) DESC,
      updated_at DESC
  `).all('char-a');
  assert.ok(
    priorityPlan.some(row => String(row.detail).includes('idx_memories_character_status_priority')),
    `expected priority query to use idx_memories_character_status_priority, got ${JSON.stringify(priorityPlan)}`,
  );
  assert.equal(
    priorityPlan.some(row => String(row.detail).includes('USE TEMP B-TREE FOR ORDER BY')),
    false,
    `expected priority query to avoid temp B-tree sort, got ${JSON.stringify(priorityPlan)}`,
  );

  const activeRetrievalPlan = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT * FROM memories
    WHERE character_id = ? AND status = 'active'
    ORDER BY
      COALESCE(pinned, 0) DESC,
      COALESCE(importance, 0) DESC,
      updated_at DESC
  `).all('char-a');
  assert.ok(
    activeRetrievalPlan.some(row => String(row.detail).includes('idx_memories_character_status_priority')),
    `expected active retrieval query to use idx_memories_character_status_priority, got ${JSON.stringify(activeRetrievalPlan)}`,
  );
  assert.equal(
    activeRetrievalPlan.some(row => String(row.detail).includes('USE TEMP B-TREE FOR ORDER BY')),
    false,
    `expected active retrieval query to avoid temp B-tree sort, got ${JSON.stringify(activeRetrievalPlan)}`,
  );

  for (const orderClause of ['ORDER BY created_at DESC, rowid DESC', 'ORDER BY created_at ASC, rowid ASC']) {
    const listPlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT * FROM memories
      WHERE 1=1 AND character_id = ? AND status = ?
      ${orderClause}
      LIMIT ? OFFSET ?
    `).all('char-a', 'active', 20, 0);
    assert.ok(
      listPlan.some(row => String(row.detail).includes('idx_memories_character_status_created')),
      `expected list query (${orderClause}) to use idx_memories_character_status_created, got ${JSON.stringify(listPlan)}`,
    );
    assert.equal(
      listPlan.some(row => String(row.detail).includes('USE TEMP B-TREE FOR ORDER BY')),
      false,
      `expected list query (${orderClause}) to avoid temp B-tree sort, got ${JSON.stringify(listPlan)}`,
    );
  }
});

test('composite memories indexes eliminate temp B-tree sorts and preserve exact ordering on 5,000 rows with 4,000 archived records', () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  const { __migrateForTests } = requireFreshWithMocks('../src/lib/db.ts');
  __migrateForTests(db);
  db.prepare("INSERT INTO characters (id, name) VALUES ('char-bench', '基准角色')").run();

  const insert = db.prepare(`
    INSERT INTO memories (
      id, character_id, category, content, confidence, tags, source_msg_ids,
      memory_kind, importance, emotional_weight, status, pinned, last_used_at,
      usage_count, metadata, created_at, updated_at
    )
    VALUES (?, 'char-bench', '话题历史', ?, 0.9, '[]', '[]', 'general', ?, 0, ?, ?, NULL, 0, '{}', ?, ?)
  `);
  db.transaction(() => {
    for (let i = 0; i < 5000; i += 1) {
      const isArchived = i < 4000;
      const day = String((i % 28) + 1).padStart(2, '0');
      const hour = String(i % 24).padStart(2, '0');
      const minute = String(i % 60).padStart(2, '0');
      const tsValue = `2026-03-${day}T${hour}:${minute}:00.000Z`;
      insert.run(
        `bench-mem-${i}`,
        `基准测试记忆内容 ${i}，用于验证复合索引与排序性能。`,
        (i % 100) / 100,
        isArchived ? 'archived' : 'active',
        i % 50 === 0 ? 1 : 0,
        tsValue,
        tsValue,
      );
    }
  })();

  const priorityQuerySql = `
    SELECT * FROM memories
    WHERE character_id = ? AND status = 'active'
    ORDER BY
      COALESCE(pinned, 0) DESC,
      COALESCE(importance, 0) DESC,
      updated_at DESC
  `;
  const listQuerySql = `
    SELECT * FROM memories
    WHERE character_id = ? AND status = 'active'
    ORDER BY created_at DESC, rowid DESC
    LIMIT 20 OFFSET 0
  `;

  // Measure before-index plan and results (only idx_memories_character)
  db.exec(`
    DROP INDEX idx_memories_character_status_priority;
    DROP INDEX idx_memories_character_status_created;
  `);
  const beforePriorityPlan = db.prepare(`EXPLAIN QUERY PLAN ${priorityQuerySql}`).all('char-bench');
  assert.ok(beforePriorityPlan.some(row => String(row.detail).includes('USE TEMP B-TREE FOR ORDER BY')));
  const beforePriorityRows = db.prepare(priorityQuerySql).all('char-bench');
  assert.equal(beforePriorityRows.length, 1000);

  const beforeListPlan = db.prepare(`EXPLAIN QUERY PLAN ${listQuerySql}`).all('char-bench');
  assert.ok(beforeListPlan.some(row => String(row.detail).includes('USE TEMP B-TREE FOR ORDER BY')));
  const beforeListIds = db.prepare(listQuerySql).all('char-bench').map(row => row.id);
  assert.equal(beforeListIds.length, 20);

  // Re-run migration to restore composite indexes and verify plans + exact result equivalence
  __migrateForTests(db);
  const afterPriorityPlan = db.prepare(`EXPLAIN QUERY PLAN ${priorityQuerySql}`).all('char-bench');
  assert.ok(afterPriorityPlan.some(row => String(row.detail).includes('idx_memories_character_status_priority')));
  assert.equal(afterPriorityPlan.some(row => String(row.detail).includes('USE TEMP B-TREE FOR ORDER BY')), false);
  const afterPriorityRows = db.prepare(priorityQuerySql).all('char-bench');
  assert.equal(afterPriorityRows.length, 1000);
  // Compare sort keys (pinned, importance, updated_at) and exact set of IDs (ties on identical timestamps have unspecified row order)
  assert.deepEqual(
    afterPriorityRows.map(row => [row.pinned ?? 0, row.importance ?? 0, row.updated_at]),
    beforePriorityRows.map(row => [row.pinned ?? 0, row.importance ?? 0, row.updated_at]),
  );
  assert.deepEqual(
    afterPriorityRows.map(row => row.id).sort(),
    beforePriorityRows.map(row => row.id).sort(),
  );

  const afterListPlan = db.prepare(`EXPLAIN QUERY PLAN ${listQuerySql}`).all('char-bench');
  assert.ok(afterListPlan.some(row => String(row.detail).includes('idx_memories_character_status_created')));
  assert.equal(afterListPlan.some(row => String(row.detail).includes('USE TEMP B-TREE FOR ORDER BY')), false);
  const afterListIds = db.prepare(listQuerySql).all('char-bench').map(row => row.id);
  assert.deepEqual(afterListIds, beforeListIds);
});

// ── PR #60：复合索引引入后，排序键同值时的返回次序必须与 master（无新索引）一致 ──

function createTieOrderingDb({ withCompositeIndexes }) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  const { __migrateForTests } = requireFreshWithMocks('../src/lib/db.ts');
  __migrateForTests(db);
  if (!withCompositeIndexes) {
    // master 只有 idx_memories_character 与主键索引：去掉本 PR 新增的两个复合索引即复现 master 查询计划
    db.exec('DROP INDEX idx_memories_character_status_priority; DROP INDEX idx_memories_character_status_created;');
  }

  db.prepare("INSERT INTO characters (id, name) VALUES ('char-a', '艾莉丝')").run();
  const insert = db.prepare(`
    INSERT INTO memories (
      id, character_id, category, content, confidence, tags, source_msg_ids,
      memory_kind, importance, emotional_weight, status, pinned, last_used_at,
      usage_count, metadata, created_at, updated_at
    )
    VALUES (?, 'char-a', ?, ?, 0.9, '[]', '[]', 'general', ?, 0.5, ?, ?, NULL, 0, '{}', ?, ?)
  `);

  // 大量排序键同值但 created_at 不同的行：updated_at 只有 4 个取值，且 created_at 与 rowid 逆序交错
  for (let i = 0; i < 120; i += 1) {
    const group = i % 4;
    const updatedAt = `2026-06-0${group + 1}T12:00:00.000Z`;
    const createdDay = (120 - i) % 28 + 1;
    const createdAt = `2026-03-${String(createdDay).padStart(2, '0')}T08:00:00.000Z`;
    const importance = group % 2 === 0 ? 0.6 : 0.4;
    const status = i % 10 === 0 ? 'archived' : 'active';
    const pinned = i % 7 === 0 ? 1 : 0;
    insert.run(
      `tie-mem-${String(i).padStart(3, '0')}`,
      '话题历史',
      `同值次序测试记忆 ${i}`,
      importance,
      status,
      pinned,
      createdAt,
      updatedAt,
    );
  }
  return db;
}

function loadBackgroundLlmMock(capturePrompt, responseText) {
  const { prepareBackgroundTask } = require('../src/lib/background-llm.ts');
  const chatCompletion = async (_settings, messages) => {
    capturePrompt(messages.map(m => m.content).join('\n'));
    return responseText;
  };
  return {
    prepareBackgroundTask: input => prepareBackgroundTask(input, { chatCompletion }),
  };
}

test('memories ordering ties: retrieveRelevantMemories (engine hot path) keeps exact master order after composite indexes', () => {
  const masterDb = createTieOrderingDb({ withCompositeIndexes: false });
  const indexedDb = createTieOrderingDb({ withCompositeIndexes: true });
  let masterExpected;
  try {
    for (const [label, db] of [['master', masterDb], ['indexed', indexedDb]]) {
      const { retrieveRelevantMemories } = requireFreshWithMocks('../src/lib/memory-engine.ts', {
        '@/lib/db': { getDb: () => db },
      });
      const ids = retrieveRelevantMemories('', 'char-a', Number.POSITIVE_INFINITY).map(m => m.id);
      if (label === 'master') {
        masterExpected = ids;
      } else {
        assert.deepEqual(ids, masterExpected, 'retrieveRelevantMemories DB order changed');
      }
    }
  } finally {
    masterDb.close();
    indexedDb.close();
  }
});

test('memories ordering ties: extractMemories existing-memory prompt section keeps exact master order after composite indexes', async () => {
  const masterDb = createTieOrderingDb({ withCompositeIndexes: false });
  const indexedDb = createTieOrderingDb({ withCompositeIndexes: true });
  let masterExpected;
  try {
    for (const [label, db] of [['master', masterDb], ['indexed', indexedDb]]) {
      let captured = '';
      const engine = requireFreshWithMocks('../src/lib/memory-engine.ts', {
        '@/lib/db': { getDb: () => db },
        '@/lib/background-llm': loadBackgroundLlmMock(text => { captured = text; }, JSON.stringify({ memories: [] })),
        '@/lib/memory-index': { scheduleMemoryIndex: () => ({ queued: 0, processing_started: false }) },
      });
      await engine.extractMemories('char-a', '主人最近迷上了做手冲咖啡，每天下午都要磨豆子。', { api_base: 'https://llm.example/v1', api_key: 'k', model: 'm', limit_inject: false }, {});
      if (label === 'master') {
        masterExpected = captured;
      } else {
        assert.equal(captured, masterExpected, 'extractMemories priority section order changed');
      }
    }
  } finally {
    masterDb.close();
    indexedDb.close();
  }
});

test('memories ordering ties: memory-profile init_from_memories prompt keeps exact master order after composite indexes', async () => {
  const masterDb = createTieOrderingDb({ withCompositeIndexes: false });
  const indexedDb = createTieOrderingDb({ withCompositeIndexes: true });
  let masterExpected;
  try {
    for (const [label, db] of [['master', masterDb], ['indexed', indexedDb]]) {
      let captured = '';
      requireFreshWithMocks('../src/lib/memory-profile.ts', {
        '@/lib/db': { getDb: () => db, ensureMemoryProfileTables: () => {} },
        '@/lib/background-llm': loadBackgroundLlmMock(text => { captured = text; }, '{"patch":{"recent_story_state":"喝咖啡"}}'),
        '@/lib/settings': { loadSettings: () => ({ api_base: 'https://llm.example/v1', api_key: 'k', model: 'm', max_tokens: 1024, client_timezone: 'UTC' }) },
      });
      const route = requireFreshWithMocks('../src/app/api/memory-profile/route.ts', {
        'next/server': {
          NextResponse: { json: (body, init = {}) => ({ status: init.status ?? 200, async json() { return body; } }) },
        },
        '@/lib/db': { getDb: () => db, ensureMemoryProfileTables: () => {} },
        '@/lib/background-llm': loadBackgroundLlmMock(text => { captured = text; }, '{"patch":{"recent_story_state":"喝咖啡"}}'),
        '@/lib/settings': { loadSettings: () => ({ api_base: 'https://llm.example/v1', api_key: 'k', model: 'm', max_tokens: 1024, client_timezone: 'UTC' }) },
      });
      const res = await route.POST({
        nextUrl: new URL('http://test.local/api/memory-profile'),
        async json() { return { action: 'init_from_memories', character_id: 'char-a' }; },
      });
      const payload = await res.json();
      assert.equal(payload.ok, true, JSON.stringify(payload));
      const sectionStart = captured.indexOf('【活跃记忆');
      assert.ok(sectionStart > 0, 'active memories section missing from prompt');
      const section = captured.slice(sectionStart).split('\n\n当前画像')[0];
      if (label === 'master') {
        masterExpected = section;
      } else {
        assert.equal(section, masterExpected, 'profile rebuild memories order changed');
      }
    }
  } finally {
    masterDb.close();
    indexedDb.close();
  }
});

test('memories ordering ties: memory-archive ai_archive candidate prompt keeps exact master order after composite indexes', async () => {
  const masterDb = createTieOrderingDb({ withCompositeIndexes: false });
  const indexedDb = createTieOrderingDb({ withCompositeIndexes: true });
  let masterExpected;
  try {
    for (const [label, db] of [['master', masterDb], ['indexed', indexedDb]]) {
      let captured = '';
      const route = requireFreshWithMocks('../src/app/api/memory-archive/route.ts', {
        'next/server': {
          NextResponse: { json: (body, init = {}) => ({ status: init.status ?? 200, async json() { return body; } }) },
        },
        '@/lib/db': { getDb: () => db },
        '@/lib/background-llm': loadBackgroundLlmMock(text => { captured = text; }, '{"groups":[]}'),
        '@/lib/settings': { loadSettings: () => ({ api_base: 'https://llm.example/v1', api_key: 'k', model: 'm', max_tokens: 1024 }) },
        '@/lib/memory-index': { scheduleMemoryIndex: () => ({ queued: 0, processing_started: false }) },
      });
      const res = await route.POST({
        nextUrl: new URL('http://test.local/api/memory-archive'),
        async json() { return { action: 'ai_archive', character_id: 'char-a' }; },
      });
      const payload = await res.json();
      const idLines = [...captured.matchAll(/ID:(tie-mem-\d+)/g)].map(m => m[1]);
      assert.ok(payload.candidate_count > 50 && idLines.length === payload.candidate_count, JSON.stringify({ count: payload.candidate_count, lines: idLines.length }));
      if (label === 'master') {
        masterExpected = idLines;
      } else {
        assert.deepEqual(idLines, masterExpected, 'ai_archive candidate order changed');
      }
    }
  } finally {
    masterDb.close();
    indexedDb.close();
  }
});
