const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
require('./helpers/register-ts-loader.cjs').registerTsLoader();
const { __migrateForTests } = require('../src/lib/db.ts');
const { exportBackup } = require('../src/lib/character-portability/export.ts');
const { importBackup } = require('../src/lib/character-portability/import.ts');
const { duplicateCharacter } = require('../src/lib/character-portability/duplicate.ts');
const { WRITE_COLUMNS } = require('../src/lib/character-portability/write.ts');
const { loadWorksCatalogText } = require('../src/lib/works-catalog.ts');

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
  const result = await importBackup(() => db, backup, parts);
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

test('片单首次来源在展开的对话中保留所有副本，复制角色后只引用新消息', async t => {
  const db = database(t);
  const backup = {
    character: { id: 'a', name: '甲' },
    conversations: ['parent', 'branch'].map(id => ({
      id, character_id: 'a', messages: [{ id: 'same', role: 'user', content: '首次提及' }],
    })),
    works: [{
      character_id: 'a', title: '测试作品', work_type: 'movie', status: 'watched',
      source_msg_ids: ['same'], first_seen_msg_ids: ['same', 'missing'],
    }],
  };
  await importBackup(() => db, backup, parts);
  const restoredId = db.prepare('SELECT id FROM characters').pluck().get();
  const copy = await duplicateCharacter(db, restoredId);
  for (const id of [restoredId, copy.id]) {
    const exported = exportBackup(db, { id }, parts);
    const ids = exported.conversations.map(c => c.messages[0].id);
    assert.equal(new Set(ids).size, 2);
    assert.deepEqual(exported.works[0].first_seen_msg_ids.sort(), ids.sort());
  }
});

test('旧片单随父子对话导出再导入后，每个对话都按本地消息顺序隐藏后文作品', async t => {
  const source = database(t);
  source.exec(`
    INSERT INTO characters (id, name) VALUES ('a', '甲');
    INSERT INTO conversations (id, character_id) VALUES ('parent', 'a');
    INSERT INTO conversations (id, character_id, parent_id, parent_seq_end) VALUES ('branch', 'a', 'parent', 3);
    INSERT INTO messages (id, conversation_id, role, content, seq, created_at) VALUES
      ('start', 'parent', 'user', '开场', 1, '2026-05-01 09:00:00'),
      ('reply', 'parent', 'assistant', '旧回复', 2, '2026-05-01 11:00:00'),
      ('later', 'parent', 'user', '首次提及', 3, '2026-05-01 10:00:00');
    INSERT INTO character_works (id, character_id, work_type, title, status, source_msg_ids, first_seen_at, created_at, updated_at)
      VALUES ('work', 'a', 'movie', '后文作品', 'watched', '["later"]', '2026-05-01 10:00:00', '2026-05-02', '2026-05-02');
  `);
  const backup = exportBackup(source, { id: 'a' }, parts);
  assert.equal(backup.works[0].first_seen_msg_ids, undefined);
  const db = database(t);
  await importBackup(() => db, backup, parts);
  const conversations = db.prepare('SELECT id, character_id FROM conversations').all();
  assert.equal(conversations.length, 2);
  for (const conv of conversations) {
    const lookup = db.prepare('SELECT seq, created_at FROM messages WHERE id = ? AND conversation_id = ?');
    const options = {
      cutoff: '2026-05-01 11:00:00', seq: 2, inclusive: false, lookupSourceMessage: id => lookup.get(id, conv.id),
    };
    assert.equal(loadWorksCatalogText(db, conv.character_id, options).count, 0);
    assert.equal(loadWorksCatalogText(db, conv.character_id, { ...options, seq: 4 }).count, 1);
  }
});

test('导入和角色复制将历史版本与旧扩展指向本对话的副本，保留非引用字段', async t => {
  const db = database(t);
  const metadata = {
    summaryCoverageVersion: 1, summarizedIds: ['active', 'active', 'missing'],
    versions: [{ content: 'active', summarizedIds: ['active', 'missing'] }],
    extension: { ids: ['active', 'content'], label: 'active' },
    lineage: { messageId: 'active', memoryId: 'content', refs: ['active', 'content', 'later'] },
    generatedImages: [{ id: 'active', prompt: 'content' }], inlineImagePrompt: 'active',
    web_search: { summary: 'active', queries: ['content'] },
  };
  const backup = {
    character: { id: 'a', name: '甲' },
    conversations: ['parent', 'branch'].map(title => ({
      character_id: 'a', title, messages: [
        { id: 'summary', role: 'system', content: '总结', metadata },
        { id: 'active', role: 'user', content: title },
        ...(title === 'branch' ? [{ id: 'later', role: 'user', content: '后来' }] : []),
      ],
    })),
    memories: [{
      id: 'content', character_id: 'a', content: '旧记忆', status: 'archived',
      metadata: { previousStatus: 'active', lookup: {
        content: { later: 'content', content: 'active', prompt: 'content', inlineImagePrompt: 'active' },
      } },
    }],
  };
  assert.equal((await importBackup(() => db, backup, parts)).messagesImported, 5);
  const original = db.prepare('SELECT id FROM characters').pluck().get();
  const copy = await duplicateCharacter(db, original);
  for (const characterId of [original, copy.id]) {
    const memory = db.prepare('SELECT id, metadata FROM memories WHERE character_id = ?').get(characterId);
    const messages = db.prepare(`
      SELECT m.* FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.character_id = ?
    `).all(characterId);
    const later = messages.find(m => m.content === '后来').id;
    assert.deepEqual(JSON.parse(memory.metadata), { previousStatus: 'active', lookup: {
      [memory.id]: { [later]: memory.id, content: 'active', prompt: 'content', inlineImagePrompt: 'active' },
    } });
    const summaries = messages.filter(m => m.role === 'system');
    assert.equal(summaries.length, 2);
    for (const summary of summaries) {
      const local = messages.find(m => m.conversation_id === summary.conversation_id && m.role === 'user' && m.id !== later).id;
      const data = JSON.parse(summary.metadata);
      assert.deepEqual(data.summarizedIds, [local]);
      assert.deepEqual(data.versions, [{ content: 'active', summarizedIds: [local] }]);
      assert.deepEqual(data.extension, { ids: [local, memory.id], label: 'active' });
      assert.deepEqual(data.lineage, { messageId: local, memoryId: memory.id, refs: [local, memory.id, later] });
      assert.deepEqual(data.generatedImages, metadata.generatedImages);
      assert.equal(data.inlineImagePrompt, 'active');
      assert.deepEqual(data.web_search, metadata.web_search);
    }
  }
});

test('identical source IDs in different characters stay separate, even when importing into one character', async t => {
  const characters = ['a', 'b'].map(id => ({ id, name: id }));
  const backup = {
    characters,
    conversations: characters.map(({ id }) => ({
      character_id: id, messages: [{
        id: '1', role: 'user', content: id, metadata: { lineage: { messageId: '1', memoryId: '2' } },
      }],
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
      source_msg_ids: ['1'], source_memory_ids: ['2'], first_seen_msg_ids: ['1'],
    })),
  };
  for (const target of ['', 'existing']) {
    const db = database(t);
    if (target) db.prepare("INSERT INTO characters (id, name) VALUES (?, '目标')").run(target);
    const result = await importBackup(() => db, backup, parts, target);
    assert.equal(result.memoriesImported, 2);
    const batches = new Set();
    for (const { id } of characters) {
      const message = db.prepare('SELECT id, metadata FROM messages WHERE content = ?').get(id);
      const memory = db.prepare('SELECT * FROM memories WHERE content = ?').get(id);
      assert.deepEqual(JSON.parse(message.metadata).lineage, { messageId: message.id, memoryId: memory.id });
      assert.deepEqual(JSON.parse(memory.source_msg_ids), [message.id]);
      assert.deepEqual(JSON.parse(memory.metadata).coveredMemoryIds, [memory.id]);
      batches.add(JSON.parse(memory.metadata).archiveBatchId);
      const vector = db.prepare('SELECT * FROM memory_embeddings WHERE model = ?').get(id);
      assert.equal(vector.memory_id, memory.id);
      assert.equal(vector.character_id, memory.character_id);
      const work = db.prepare('SELECT * FROM character_works WHERE title = ?').get('作品' + id);
      assert.deepEqual(JSON.parse(work.source_msg_ids), [message.id]);
      assert.deepEqual(JSON.parse(work.first_seen_msg_ids), [message.id]);
      assert.deepEqual(JSON.parse(work.source_memory_ids), [memory.id]);
    }
    assert.equal(batches.size, 2);
  }
});

test('a skipped character cannot replace a same-ID memory vector in a partial backup', async t => {
  const db = database(t);
  db.exec("INSERT INTO characters (id, name) VALUES ('a', '保留')");
  const result = await importBackup(() => db, {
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

test('single-character overlay can recover sources when older records omit their owner', async t => {
  const db = database(t);
  db.exec("INSERT INTO characters (id, name) VALUES ('target', '保留')");
  const result = await importBackup(() => db, {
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
