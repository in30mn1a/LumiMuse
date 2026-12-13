const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();
const { countOrphans, cleanOrphans, countRemainingRecords } = require('../src/lib/maintenance-records.ts');

function createDb(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE characters (id TEXT PRIMARY KEY);
    CREATE TABLE conversations (id TEXT PRIMARY KEY, character_id TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT);
    CREATE TABLE memories (id TEXT PRIMARY KEY, character_id TEXT);
    CREATE TABLE memory_tasks (conversation_id TEXT);
    INSERT INTO characters VALUES ('alive');
    INSERT INTO conversations VALUES ('chat', 'alive');
    INSERT INTO messages VALUES ('msg', 'chat');
    INSERT INTO memories VALUES ('memory', 'alive');
    INSERT INTO memory_tasks VALUES ('chat');
  `);
  return db;
}

test('preview and cleanup share all eleven orphan predicates and preserve live records', t => {
  const db = createDb(t);
  db.exec(`
    INSERT INTO conversations VALUES ('lost', 'absent');
    INSERT INTO messages VALUES ('missing-parent', 'absent'), ('child', 'lost');
    INSERT INTO memories VALUES ('missing-owner', 'absent');
    INSERT INTO memory_tasks VALUES ('absent'), ('lost');
    CREATE VIRTUAL TABLE messages_fts USING fts5(id UNINDEXED, content);
    INSERT INTO messages_fts VALUES ('msg', 'keep'), ('absent', 'delete');
    CREATE TABLE character_memory_configs (character_id TEXT);
    INSERT INTO character_memory_configs VALUES ('absent');
  `);
  const profiles = [
    'character_memory_profiles', 'character_memory_profile_versions',
    'character_memory_profile_update_tasks', 'memory_extraction_candidates',
  ];
  const embeddings = ['memory_embeddings', 'memory_embedding_tasks'];
  for (const table of profiles) {
    db.exec(`
      CREATE TABLE ${table} (character_id TEXT);
      INSERT INTO ${table} VALUES ('alive'), ('absent');
    `);
  }
  for (const table of embeddings) {
    db.exec(`
      CREATE TABLE ${table} (character_id TEXT, memory_id TEXT);
      INSERT INTO ${table} VALUES ('alive', 'memory'), ('absent', 'memory'),
        ('alive', 'absent'), ('absent', 'absent');
    `);
  }

  assert.deepEqual(countOrphans(db), {
    orphanMessages: 1,
    orphanConversations: 1,
    orphanMemories: 1,
    orphanMemoryTasks: 1,
    orphanFts: 1,
    orphanMemoryProfiles: 1,
    orphanMemoryProfileVersions: 1,
    orphanMemoryProfileUpdateTasks: 1,
    orphanMemoryEmbeddings: 3,
    orphanMemoryEmbeddingTasks: 3,
    orphanMemoryExtractionCandidates: 1,
    total: 15,
  });
  assert.equal(cleanOrphans(db), 15);
  assert.deepEqual(countRemainingRecords(db), { conversations: 1, messages: 1, memories: 1, memory_tasks: 1 });
  for (const table of [...profiles, ...embeddings]) {
    assert.deepEqual(db.prepare(`SELECT character_id FROM ${table}`).all(), [{ character_id: 'alive' }]);
  }
  assert.deepEqual(db.prepare('SELECT id FROM messages_fts').all(), [{ id: 'msg' }]);
  assert.deepEqual(db.prepare('SELECT * FROM character_memory_configs').all(), [{ character_id: 'absent' }]);
  assert.equal(countOrphans(db).total, 0);
  assert.equal(cleanOrphans(db), 0);
});

test('cleanup spans conversation batches without double counting children or requiring optional tables', t => {
  const db = createDb(t);
  db.exec(`
    WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i < 1001)
    INSERT INTO conversations SELECT i, 'absent' FROM ids;
    INSERT INTO messages SELECT id, id FROM conversations WHERE character_id = 'absent';
    INSERT INTO memory_tasks SELECT id FROM conversations WHERE character_id = 'absent';
  `);
  const preview = countOrphans(db);
  assert.equal(preview.total, 1001);
  assert.equal(preview.orphanFts, 0);
  assert.equal(preview.orphanMemoryProfiles, 0);
  assert.equal(cleanOrphans(db), 1001);
  assert.deepEqual(countRemainingRecords(db), { conversations: 1, messages: 1, memories: 1, memory_tasks: 1 });
});

test('a required-table failure rolls back prior cleanup including conversation children', t => {
  const db = createDb(t);
  db.exec(`
    INSERT INTO conversations VALUES ('lost', 'absent');
    INSERT INTO messages VALUES ('child', 'lost'), ('missing-parent', 'absent');
    INSERT INTO memory_tasks VALUES ('lost');
    INSERT INTO memories VALUES ('missing-owner', 'absent');
    CREATE TRIGGER stop_cleanup BEFORE DELETE ON memories BEGIN
      SELECT RAISE(ABORT, 'cleanup failed');
    END;
  `);
  const before = countRemainingRecords(db);
  assert.throws(() => cleanOrphans(db), /cleanup failed/);
  assert.deepEqual(countRemainingRecords(db), before);
  assert.equal(countOrphans(db).total, 3);
});
