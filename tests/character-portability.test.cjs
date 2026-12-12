const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
require('./helpers/register-ts-loader.cjs').registerTsLoader();
const { __migrateForTests } = require('../src/lib/db.ts');
const { exportBackup } = require('../src/lib/character-portability/export.ts');
const { importBackup } = require('../src/lib/character-portability/import.ts');
const { duplicateCharacter } = require('../src/lib/character-portability/duplicate.ts');
const { WRITE_COLUMNS } = require('../src/lib/character-portability/write.ts');

const parts = {
  includeCharacter: true, includeConversations: true, includeMemories: true,
  includeProfiles: true, includeEmbeddings: true,
};

function database(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.pragma('foreign_keys = ON');
  __migrateForTests(db);
  return db;
}

test('every migrated column in the character graph has a portability decision', t => {
  const db = database(t);
  const localOnly = {
    character_memory_profiles: ['rollback_revision'],
    character_memory_profile_versions: ['id'],
  };
  for (const [table, columns] of Object.entries(WRITE_COLUMNS)) {
    const schema = db.pragma(`table_info(${table})`).map(row => row.name);
    assert.deepEqual([...columns, ...(localOnly[table] || [])].sort(), schema.sort(), table);
  }
});

test('a backup and its local duplicate keep independent references and vector ownership', async t => {
  const source = database(t);
  source.exec(`
    INSERT INTO characters (id, name) VALUES ('a', '甲'), ('b', '乙');
    INSERT INTO conversations (id, character_id) VALUES ('conversation', 'a');
    INSERT INTO messages (id, conversation_id, role, content, seq) VALUES ('msg', 'conversation', 'user', '原话', 1);
    INSERT INTO memories (id, character_id, content, category, status, source_msg_ids, metadata, updated_at)
      VALUES ('mem', 'a', '旧事', '话题历史', 'archived', '["msg"]', '{"archiveBatchId":"batch"}', '2025-04-03');
    INSERT INTO memory_embeddings (memory_id, character_id, provider, model, dimension, embedding_blob, embedding_text_hash, created_at, updated_at)
      VALUES ('mem', 'a', 'provider', 'model', 1, X'00000000', 'hash', 'now', 'now');
    INSERT INTO character_memory_profile_versions (character_id, version_number, snapshot_json, reason, task_id, source_msg_ids)
      VALUES ('a', 1, '{"character_id":"a"}', 'test', 12, '["msg"]');
    INSERT INTO prompt_presets (id, name) VALUES ('p', '预设');
    INSERT INTO character_model_preset_bindings (character_id, model, preset_id, created_at, updated_at)
      VALUES ('a', 'model', 'p', 'now', 'now'), ('b', 'model', 'p', 'now', 'now');
  `);
  const backup = JSON.parse(JSON.stringify(exportBackup(source, 'all', parts)));
  // 模拟来源有误的向量和不含排序字段的旧备份。
  backup.memory_embeddings[0].character_id = 'b';
  for (const binding of backup.character_model_preset_bindings) delete binding.sort_order;
  const db = database(t);
  const result = importBackup(() => db, backup, parts);
  assert.equal(result.imported, 2);
  assert.deepEqual(db.prepare('SELECT sort_order FROM character_model_preset_bindings').pluck().all(), [0, 0]);
  const restoredId = db.prepare("SELECT id FROM characters WHERE name = '甲'").pluck().get();
  const copy = await duplicateCharacter(db, restoredId);
  const batches = new Set(['batch']);
  for (const id of [restoredId, copy.id]) {
    const exported = exportBackup(db, { id }, parts);
    const [memory] = exported.memories;
    const [message] = exported.conversations[0].messages;
    const [version] = exported.memory_profile_versions;
    assert.notEqual(message.id, 'msg');
    assert.deepEqual(memory.source_msg_ids, [message.id]);
    assert.equal(memory.updated_at, '2025-04-03');
    assert.equal(exported.memory_embeddings[0].memory_id, memory.id);
    assert.equal(exported.memory_embeddings[0].character_id, id);
    assert.equal(JSON.parse(version.snapshot_json).character_id, id);
    assert.equal(version.task_id, null);
    assert.deepEqual(version.source_msg_ids, [message.id]);
    const batch = JSON.parse(memory.metadata).archiveBatchId;
    assert.ok(batch);
    batches.add(batch);
  }
  assert.equal(batches.size, 3);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

test('identical source IDs in different characters stay separate, even when importing into one character', t => {
  const characters = ['a', 'b'].map(id => ({ id, name: id }));
  const backup = {
    characters,
    conversations: characters.map(({ id }) => ({
      character_id: id, messages: [{ id: '1', role: 'user', content: id }],
    })),
    memories: characters.map(({ id }) => ({
      id: '2', character_id: id, content: id, status: 'archived', source_msg_ids: ['1'],
      metadata: { archiveBatchId: 'same', coveredMemoryIds: ['2'] },
    })),
    memory_embeddings: characters.map(({ id }) => ({
      memory_id: '2', character_id: id, model: id, embedding_blob: [1, 2, 3, 4], dimension: 1,
    })),
    works: characters.map(({ id }) => ({
      character_id: id, title: '作品' + id, work_type: 'movie', status: 'watched',
      source_msg_ids: ['1'], source_memory_ids: ['2'],
    })),
  };
  for (const target of ['', 'existing']) {
    const db = database(t);
    if (target) db.prepare("INSERT INTO characters (id, name) VALUES (?, '目标')").run(target);
    const result = importBackup(() => db, backup, parts, target);
    assert.equal(result.memoriesImported, 2);
    const batches = new Set();
    for (const { id } of characters) {
      const message = db.prepare('SELECT id FROM messages WHERE content = ?').get(id);
      const memory = db.prepare('SELECT * FROM memories WHERE content = ?').get(id);
      assert.deepEqual(JSON.parse(memory.source_msg_ids), [message.id]);
      assert.deepEqual(JSON.parse(memory.metadata).coveredMemoryIds, [memory.id]);
      batches.add(JSON.parse(memory.metadata).archiveBatchId);
      const vector = db.prepare('SELECT * FROM memory_embeddings WHERE model = ?').get(id);
      assert.equal(vector.memory_id, memory.id);
      assert.equal(vector.character_id, memory.character_id);
      const work = db.prepare('SELECT * FROM character_works WHERE title = ?').get('作品' + id);
      assert.deepEqual(JSON.parse(work.source_msg_ids), [message.id]);
      assert.deepEqual(JSON.parse(work.source_memory_ids), [memory.id]);
    }
    assert.equal(batches.size, 2);
  }
});

test('a skipped character cannot replace a same-ID memory vector in a partial backup', t => {
  const db = database(t);
  db.exec("INSERT INTO characters (id, name) VALUES ('a', '保留')");
  const result = importBackup(() => db, {
    memories: ['a', 'b'].map(id => ({ id: 'shared', character_id: id, status: 'archived', content: id })),
    memory_embeddings: ['a', 'b'].map(id => ({
      memory_id: 'shared', character_id: id, model: 'same', embedding_blob: [1, 2, 3, 4],
      dimension: 1, embedding_text_hash: 'hash-' + id,
    })),
  }, parts);
  assert.equal(result.memoriesImported, 1);
  assert.equal(result.embeddingsImported, 1);
  assert.equal(db.prepare('SELECT embedding_text_hash FROM memory_embeddings').pluck().get(), 'hash-a');
});

test('single-character overlay can recover sources when older records omit their owner', t => {
  const db = database(t);
  db.exec("INSERT INTO characters (id, name) VALUES ('target', '保留')");
  const result = importBackup(() => db, {
    character: { id: 'a', name: '来源' },
    conversations: [{ character_id: 'a', messages: [{ id: 'source', role: 'user', content: '原话' }] }],
    memories: [{ status: 'archived', source_msg_ids: ['source'], content: '记忆' }],
    memory_profile: { source_msg_ids: ['source'] },
  }, parts, 'target');
  assert.equal(result.memoriesImported, 1);
  const message = db.prepare('SELECT id FROM messages').get();
  for (const table of ['memories', 'character_memory_profiles']) {
    const row = db.prepare(`SELECT character_id, source_msg_ids FROM ${table}`).get();
    assert.equal(row.character_id, 'target');
    assert.deepEqual(JSON.parse(row.source_msg_ids), [message.id]);
  }
});
