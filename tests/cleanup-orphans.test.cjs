const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { removeTempDir } = require('./helpers/temp-dir-cleanup.cjs');

const {
  cleanupOrphans,
  detectOrphans,
  getTableStats,
  resolveDbPath,
  runCli,
} = require('../scripts/cleanup-orphans.js');

const SCRIPT_PATH = path.resolve(__dirname, '..', 'scripts', 'cleanup-orphans.js');

function createSilentLogger() {
  const logs = [];
  const errors = [];
  return {
    logs,
    errors,
    log: (...args) => logs.push(args.join(' ')),
    error: (...args) => errors.push(args.join(' ')),
  };
}

function createSchema(db, options = {}) {
  const {
    includeFts = true,
    includeTrigram = true,
    includeFtsTriggers = true,
    restrictiveForeignKeys = false,
  } = options;

  const onDeleteClause = restrictiveForeignKeys ? '' : ' ON DELETE CASCADE';

  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE characters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );

    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL REFERENCES characters(id)${onDeleteClause},
      title TEXT NOT NULL DEFAULT '',
      parent_id TEXT REFERENCES conversations(id),
      parent_seq_end INTEGER
    );

    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id)${onDeleteClause},
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
      seq INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE memories (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL REFERENCES characters(id)${onDeleteClause},
      category TEXT NOT NULL DEFAULT 'general',
      content TEXT NOT NULL
    );

    CREATE TABLE memory_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      message_ids TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending'
    );
  `);

  if (includeFts) {
    db.exec(`
      CREATE VIRTUAL TABLE messages_fts USING fts5(
        id UNINDEXED,
        content,
        role UNINDEXED,
        conversation_id UNINDEXED,
        created_at UNINDEXED,
        seq UNINDEXED,
        tokenize = 'unicode61'
      );
    `);
    if (includeFtsTriggers) {
      db.exec(`
        CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages BEGIN
          INSERT INTO messages_fts(rowid, id, content, role, conversation_id, created_at, seq)
          VALUES (new.rowid, new.id, new.content, new.role, new.conversation_id, new.created_at, new.seq);
        END;
        CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
          DELETE FROM messages_fts WHERE rowid = old.rowid;
        END;
      `);
    }
  }

  if (includeTrigram) {
    db.exec(`
      CREATE VIRTUAL TABLE messages_fts_trigram USING fts5(
        id UNINDEXED,
        content,
        role UNINDEXED,
        conversation_id UNINDEXED,
        created_at UNINDEXED,
        seq UNINDEXED,
        tokenize = 'trigram'
      );
    `);
    if (includeFtsTriggers) {
      db.exec(`
        CREATE TRIGGER messages_fts_trigram_ai AFTER INSERT ON messages BEGIN
          INSERT INTO messages_fts_trigram(rowid, id, content, role, conversation_id, created_at, seq)
          VALUES (new.rowid, new.id, new.content, new.role, new.conversation_id, new.created_at, new.seq);
        END;
        CREATE TRIGGER messages_fts_trigram_ad AFTER DELETE ON messages BEGIN
          DELETE FROM messages_fts_trigram WHERE rowid = old.rowid;
        END;
      `);
    }
  }
}

function seedValidData(db) {
  db.prepare('INSERT INTO characters (id, name) VALUES (?, ?)').run('char-1', 'Alice');
  db.prepare('INSERT INTO conversations (id, character_id, title) VALUES (?, ?, ?)').run('conv-1', 'char-1', 'Valid Chat');
  db.prepare('INSERT INTO messages (id, conversation_id, role, content, seq) VALUES (?, ?, ?, ?, ?)').run(
    'msg-1', 'conv-1', 'user', 'Hello valid world', 1,
  );
  db.prepare('INSERT INTO memories (id, character_id, content) VALUES (?, ?, ?)').run(
    'mem-1', 'char-1', 'Valid memory',
  );
  db.prepare('INSERT INTO memory_tasks (character_id, conversation_id, status) VALUES (?, ?, ?)').run(
    'char-1', 'conv-1', 'done',
  );
}

function seedOrphanData(db, options = {}) {
  const { includeFts = true, includeTrigram = true } = options;

  db.pragma('foreign_keys = OFF');
  try {
    // 1. Orphan message (conversation_id does not exist)
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, seq) VALUES (?, ?, ?, ?, ?)').run(
      'msg-orphan-direct', 'conv-missing', 'user', 'Orphan direct message', 1,
    );

    // 2. Orphan conversations (character_id does not exist), including a linked parent->child chain
    db.prepare('INSERT INTO conversations (id, character_id, title) VALUES (?, ?, ?)').run(
      'conv-orphan-parent', 'char-missing', 'Orphan Parent Chat',
    );
    db.prepare('INSERT INTO conversations (id, character_id, title, parent_id, parent_seq_end) VALUES (?, ?, ?, ?, ?)').run(
      'conv-orphan-child', 'char-missing', 'Orphan Child Chat', 'conv-orphan-parent', 1,
    );
    // Message and memory_task under orphan conversations (must be deleted before conversations)
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, seq) VALUES (?, ?, ?, ?, ?)').run(
      'msg-under-orphan-conv', 'conv-orphan-parent', 'assistant', 'Message under orphan conv', 1,
    );
    db.prepare('INSERT INTO memory_tasks (character_id, conversation_id, status) VALUES (?, ?, ?)').run(
      'char-missing', 'conv-orphan-parent', 'pending',
    );

    // 3. Orphan memory (character_id does not exist)
    db.prepare('INSERT INTO memories (id, character_id, content) VALUES (?, ?, ?)').run(
      'mem-orphan', 'char-missing', 'Orphan memory',
    );

    // 4. Orphan memory task (conversation_id does not exist)
    db.prepare('INSERT INTO memory_tasks (character_id, conversation_id, status) VALUES (?, ?, ?)').run(
      'char-1', 'conv-missing', 'pending',
    );

    // 5. Orphan FTS rows (id does not exist in messages)
    if (includeFts) {
      db.prepare(`
        INSERT INTO messages_fts (id, content, role, conversation_id, created_at, seq)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run('msg-fts-orphan', 'Ghost FTS content', 'user', 'conv-missing', '2026-01-01T00:00:00.000Z', 1);
    }

    if (includeTrigram) {
      db.prepare(`
        INSERT INTO messages_fts_trigram (id, content, role, conversation_id, created_at, seq)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run('msg-trigram-orphan', 'Ghost trigram content', 'user', 'conv-missing', '2026-01-01T00:00:00.000Z', 1);
    }
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function snapshotDatabase(db, options = {}) {
  const { includeFts = true, includeTrigram = true } = options;
  return JSON.stringify({
    characters: db.prepare('SELECT id, name FROM characters ORDER BY id').all(),
    conversations: db.prepare('SELECT id, character_id, title, parent_id FROM conversations ORDER BY id').all(),
    messages: db.prepare('SELECT id, conversation_id, content FROM messages ORDER BY id').all(),
    memories: db.prepare('SELECT id, character_id, content FROM memories ORDER BY id').all(),
    memory_tasks: db.prepare('SELECT character_id, conversation_id, status FROM memory_tasks ORDER BY id').all(),
    fts: includeFts
      ? db.prepare('SELECT id, content FROM messages_fts ORDER BY id').all()
      : null,
    ftsTrigram: includeTrigram
      ? db.prepare('SELECT id, content FROM messages_fts_trigram ORDER BY id').all()
      : null,
  });
}

test('clean database reports zero orphans and leaves all rows untouched', () => {
  const db = new Database(':memory:');
  try {
    createSchema(db);
    seedValidData(db);

    const before = snapshotDatabase(db);
    const logger = createSilentLogger();
    const result = cleanupOrphans(db, { logger });

    assert.equal(result.orphans.total, 0);
    assert.equal(result.deleted.total, 0);
    assert.deepEqual(result.beforeStats, {
      characters: 1,
      conversations: 1,
      messages: 1,
      memories: 1,
      memory_tasks: 1,
    });
    assert.deepEqual(result.afterStats, result.beforeStats);
    assert.equal(snapshotDatabase(db), before);
    assert.ok(logger.logs.some(line => line.includes('数据库干净')));
  } finally {
    db.close();
  }
});

test('--dry-run mode reports orphan counts across all tables including messages_fts_trigram without mutating data', () => {
  const db = new Database(':memory:');
  try {
    createSchema(db);
    seedValidData(db);
    seedOrphanData(db);

    const before = snapshotDatabase(db);
    const logger = createSilentLogger();
    const result = cleanupOrphans(db, { dryRun: true, logger });

    assert.equal(result.dryRun, true);
    assert.deepEqual(result.orphans, {
      messages: 1,
      conversations: 2,
      memories: 1,
      memoryTasks: 1,
      fts: 1,
      ftsTrigram: 1,
      total: 7,
    });
    assert.equal(result.deleted.total, 0);
    assert.equal(snapshotDatabase(db), before);
    assert.ok(logger.logs.some(line => line.includes('FTS Trigram')));
    assert.ok(logger.logs.some(line => line.includes('预览：共发现 7 条孤儿数据')));
  } finally {
    db.close();
  }
});

test('cleanup deletes orphans across all tables in foreign-key-safe order and preserves valid rows', () => {
  const db = new Database(':memory:');
  try {
    // Use restrictive FKs (without ON DELETE CASCADE) to prove explicit deletion order works under foreign_keys = ON.
    createSchema(db, { restrictiveForeignKeys: true });
    seedValidData(db);
    seedOrphanData(db);

    const logger = createSilentLogger();
    const result = cleanupOrphans(db, { logger });

    assert.equal(result.orphans.total, 7);
    assert.equal(result.deleted.messages, 1);
    assert.equal(result.deleted.conversationMessages, 1);
    assert.equal(result.deleted.conversationMemoryTasks, 1);
    assert.equal(result.deleted.conversations, 2);
    assert.equal(result.deleted.memories, 1);
    assert.equal(result.deleted.memoryTasks, 1);
    assert.equal(result.deleted.fts, 1);
    assert.equal(result.deleted.ftsTrigram, 1);
    assert.equal(result.deleted.total, 7);

    // Verify only valid rows remain
    assert.deepEqual(getTableStats(db), {
      characters: 1,
      conversations: 1,
      messages: 1,
      memories: 1,
      memory_tasks: 1,
    });
    assert.deepEqual(
      db.prepare('SELECT id FROM messages_fts').all().map(r => r.id),
      ['msg-1'],
    );
    assert.deepEqual(
      db.prepare('SELECT id FROM messages_fts_trigram').all().map(r => r.id),
      ['msg-1'],
    );
    assert.deepEqual(db.pragma('foreign_key_check'), []);
  } finally {
    db.close();
  }
});

test('cleanup is idempotent on repeat runs', () => {
  const db = new Database(':memory:');
  try {
    createSchema(db);
    seedValidData(db);
    seedOrphanData(db);

    const first = cleanupOrphans(db, { logger: createSilentLogger() });
    assert.equal(first.deleted.total, 7);

    const afterFirst = snapshotDatabase(db);
    const second = cleanupOrphans(db, { logger: createSilentLogger() });

    assert.equal(second.orphans.total, 0);
    assert.equal(second.deleted.total, 0);
    assert.equal(snapshotDatabase(db), afterFirst);
  } finally {
    db.close();
  }
});

test('cleanup skips missing messages_fts or messages_fts_trigram tables gracefully', () => {
  for (const combo of [
    { includeFts: false, includeTrigram: true },
    { includeFts: true, includeTrigram: false },
    { includeFts: false, includeTrigram: false },
  ]) {
    const db = new Database(':memory:');
    try {
      createSchema(db, combo);
      seedValidData(db);
      seedOrphanData(db, combo);

      const detected = detectOrphans(db);
      assert.equal(detected.fts, combo.includeFts ? 1 : 0);
      assert.equal(detected.ftsTrigram, combo.includeTrigram ? 1 : 0);

      const result = cleanupOrphans(db, { logger: createSilentLogger() });
      assert.equal(result.deleted.fts, combo.includeFts ? 1 : 0);
      assert.equal(result.deleted.ftsTrigram, combo.includeTrigram ? 1 : 0);
      assert.equal(detectOrphans(db).total, 0);
    } finally {
      db.close();
    }
  }
});

test('cleanup handles more than 1,000 orphan conversations without hitting SQLite parameter limits', () => {
  const db = new Database(':memory:');
  try {
    createSchema(db, { restrictiveForeignKeys: true });
    seedValidData(db);

    const ORPHAN_CONV_COUNT = 1200;
    db.pragma('foreign_keys = OFF');
    const insertConv = db.prepare('INSERT INTO conversations (id, character_id, title) VALUES (?, ?, ?)');
    const insertMsg = db.prepare('INSERT INTO messages (id, conversation_id, role, content, seq) VALUES (?, ?, ?, ?, ?)');
    const insertTask = db.prepare('INSERT INTO memory_tasks (character_id, conversation_id, status) VALUES (?, ?, ?)');

    db.transaction(() => {
      for (let i = 0; i < ORPHAN_CONV_COUNT; i += 1) {
        const convId = `orphan-conv-${i}`;
        insertConv.run(convId, 'char-missing', `Orphan ${i}`);
        insertMsg.run(`orphan-msg-${i}`, convId, 'user', `Orphan message ${i}`, 1);
        insertTask.run('char-missing', convId, 'pending');
      }
    })();
    db.pragma('foreign_keys = ON');

    const result = cleanupOrphans(db, { logger: createSilentLogger() });
    assert.equal(result.orphans.conversations, ORPHAN_CONV_COUNT);
    assert.equal(result.deleted.conversations, ORPHAN_CONV_COUNT);
    assert.equal(result.deleted.conversationMessages, ORPHAN_CONV_COUNT);
    assert.equal(result.deleted.conversationMemoryTasks, ORPHAN_CONV_COUNT);
    assert.deepEqual(getTableStats(db), {
      characters: 1,
      conversations: 1,
      messages: 1,
      memories: 1,
      memory_tasks: 1,
    });
    assert.equal(db.prepare('SELECT COUNT(*) as n FROM messages_fts').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) as n FROM messages_fts_trigram').get().n, 1);
  } finally {
    db.close();
  }
});

test('cleanup transaction rolls back atomically on failure', () => {
  const db = new Database(':memory:');
  try {
    createSchema(db);
    seedValidData(db);
    seedOrphanData(db);

    db.exec(`
      CREATE TRIGGER fail_on_orphan_memory_delete
      BEFORE DELETE ON memories
      WHEN old.id = 'mem-orphan'
      BEGIN
        SELECT RAISE(ABORT, 'injected cleanup failure');
      END;
    `);

    const before = snapshotDatabase(db);
    assert.throws(
      () => cleanupOrphans(db, { logger: createSilentLogger() }),
      /injected cleanup failure/,
    );
    assert.equal(snapshotDatabase(db), before);
  } finally {
    db.close();
  }
});

test('CLI exits non-zero without creating data/lumimuse.db when database file is missing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumimuse-cleanup-missing-'));
  try {
    const expectedDbPath = resolveDbPath(tmpDir);
    assert.equal(fs.existsSync(expectedDbPath), false);

    // Direct runCli check
    const logger = createSilentLogger();
    const exitCode = runCli([], { cwd: tmpDir, logger });
    assert.equal(exitCode, 1);
    assert.equal(fs.existsSync(expectedDbPath), false);
    assert.ok(logger.errors.some(line => line.includes(expectedDbPath)));

    // Subprocess CLI check
    const proc = spawnSync(process.execPath, [SCRIPT_PATH], {
      cwd: tmpDir,
      encoding: 'utf8',
    });
    assert.notEqual(proc.status, 0);
    assert.equal(fs.existsSync(expectedDbPath), false);
    assert.match(proc.stderr, /数据库文件不存在/);
  } finally {
    removeTempDir(tmpDir);
  }
});

test('CLI executes --dry-run and actual cleanup against a temporary database file', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumimuse-cleanup-cli-'));
  try {
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = resolveDbPath(tmpDir);

    const seedDb = new Database(dbPath);
    try {
      createSchema(seedDb);
      seedValidData(seedDb);
      seedOrphanData(seedDb);
    } finally {
      seedDb.close();
    }

    // 1. --dry-run should exit 0 and preserve orphans
    const dryRunProc = spawnSync(process.execPath, [SCRIPT_PATH, '--dry-run'], {
      cwd: tmpDir,
      encoding: 'utf8',
    });
    assert.equal(dryRunProc.status, 0, dryRunProc.stderr);
    assert.match(dryRunProc.stdout, /预览：共发现 7 条孤儿数据/);
    assert.match(dryRunProc.stdout, /孤儿 FTS Trigram 索引：1 条/);

    const afterDryRunDb = new Database(dbPath, { readonly: true });
    try {
      assert.equal(detectOrphans(afterDryRunDb).total, 7);
    } finally {
      afterDryRunDb.close();
    }

    // 2. Actual cleanup should exit 0 and remove all orphans
    const cleanupProc = spawnSync(process.execPath, [SCRIPT_PATH], {
      cwd: tmpDir,
      encoding: 'utf8',
    });
    assert.equal(cleanupProc.status, 0, cleanupProc.stderr);
    assert.match(cleanupProc.stdout, /清理完成，共删除 7 条孤儿数据/);

    const afterCleanupDb = new Database(dbPath, { readonly: true });
    try {
      assert.equal(detectOrphans(afterCleanupDb).total, 0);
      assert.deepEqual(getTableStats(afterCleanupDb), {
        characters: 1,
        conversations: 1,
        messages: 1,
        memories: 1,
        memory_tasks: 1,
      });
    } finally {
      afterCleanupDb.close();
    }

    // 3. Repeat run via CLI should report clean database
    const repeatProc = spawnSync(process.execPath, [SCRIPT_PATH], {
      cwd: tmpDir,
      encoding: 'utf8',
    });
    assert.equal(repeatProc.status, 0, repeatProc.stderr);
    assert.match(repeatProc.stdout, /数据库干净，没有孤儿数据/);
  } finally {
    removeTempDir(tmpDir);
  }
});
