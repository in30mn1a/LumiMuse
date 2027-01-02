const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const Database = require('better-sqlite3');
const { removeTempDir } = require('./helpers/temp-dir-cleanup.cjs');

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
        return {
          status: init.status ?? 200,
          async json() {
            return body;
          },
        };
      },
    },
  };
}

function createCharacterDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  require('../src/lib/db.ts').__migrateForTests(db);

  const sourceCreatedAt = '2026-08-01T00:00:00.000Z';
  const sourceUpdatedAt = '2026-08-02T00:00:00.000Z';
  db.prepare(`
    INSERT INTO characters (
      id, name, avatar_url, basic_info, personality, scenario, greeting,
      example_dialogue, system_prompt, other_info, image_tags, user_image_tags,
      active_preset_id, memory_chat_injection_mode, sort_order, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'char-source',
    '艾莉丝',
    '/api/files/avatars/source.png',
    '角色基本信息',
    '温柔可靠',
    '长期陪伴',
    '欢迎回来，主人。',
    '<START>\n示例',
    '始终保持角色表现',
    '补充信息',
    '1girl, blue eyes',
    '1boy, black hair',
    'preset-source',
    'vector',
    7,
    sourceCreatedAt,
    sourceUpdatedAt,
  );
  db.prepare('UPDATE characters SET image_prompt_other_requirements = ?, reply_suggestions_enabled = 1 WHERE id = ?')
    .run('使用柔和逆光。\n背景保留雨夜氛围。', 'char-source');

  db.prepare(`
    INSERT INTO conversations (id, character_id, title, ignore_memory, created_at, updated_at)
    VALUES ('conv-source', 'char-source', '共同回忆', 1, ?, ?)
  `).run(sourceCreatedAt, sourceUpdatedAt);

  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, 'conv-source', ?, ?, ?, ?, ?, ?)
  `).run(
    'msg-user',
    'user',
    '主人喜欢雨夜。',
    8,
    '2026-08-01T00:00:01.000Z',
    1,
    JSON.stringify({ marker: 'source-user' }),
  );
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, 'conv-source', ?, ?, ?, ?, ?, ?)
  `).run(
    'msg-assistant',
    'assistant',
    [
      '艾莉丝会一直记得。',
      '本地生成图 ![](/api/files/generated/source-image.png?view=1)',
      '本地附件 /api/files/attachments/source-note.txt#download',
      '本地头像 /api/files/avatars/source.png',
      '外链 https://cdn.example.com/generated/source-image.png',
      '外链查询 https://cdn.example.com/proxy?src=/api/files/generated/source-image.png',
    ].join('\n'),
    9,
    '2026-08-01T00:00:02.000Z',
    2,
    JSON.stringify({
      generatedImages: [{ id: 'image-1', url: '/api/files/generated/source-image.png', prompt: 'rainy night' }],
      summarizedIds: ['msg-user', 'missing-msg'],
      lineage: {
        messageId: 'msg-assistant',
        memoryId: 'mem-source',
        refs: ['msg-user', 'mem-result'],
      },
    }),
  );

  const insertMemory = db.prepare(`
    INSERT INTO memories (
      id, character_id, category, content, confidence, tags, source_msg_ids,
      memory_kind, importance, emotional_weight, status, pinned, last_used_at,
      usage_count, metadata, created_at, updated_at
    ) VALUES (?, 'char-source', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertMemory.run(
    'mem-source',
    '偏好习惯',
    '主人喜欢雨夜听轻音乐。',
    0.91,
    JSON.stringify(['雨夜', '音乐']),
    JSON.stringify(['msg-user', 'msg-assistant', 'missing-msg']),
    'preference',
    0.87,
    0.33,
    'archived',
    1,
    '2026-08-03T00:00:00.000Z',
    7,
    JSON.stringify({
      archiveBatchId: 'archive-batch',
      mergeBatchId: 'merge-batch',
      summarizedBy: 'mem-result',
      coveredMemoryIds: ['mem-source', 'mem-result'],
      supersededBy: { memoryId: 'mem-result', sourceMsgIds: ['msg-user'] },
      sourceInvalidation: { messageId: 'msg-user', replacementMessageId: 'msg-assistant' },
      lookup: { 'mem-result': { 'msg-user': 'mem-source' } },
    }),
    sourceCreatedAt,
    sourceUpdatedAt,
  );
  insertMemory.run(
    'mem-result',
    '基础信息',
    '雨夜是两人的重要共同回忆。',
    0.95,
    JSON.stringify(['共同回忆']),
    JSON.stringify(['msg-assistant']),
    'event',
    0.92,
    0.71,
    'active',
    0,
    null,
    2,
    JSON.stringify({ mergeBatchId: 'merge-batch', mergeRole: 'result', mergedFromIds: ['mem-source'] }),
    sourceCreatedAt,
    sourceUpdatedAt,
  );

  const insertEmbedding = db.prepare(`
    INSERT INTO memory_embeddings (
      memory_id, character_id, provider, model, dimension, embedding_blob,
      normalized, embedding_text_hash, status, error_message, created_at, updated_at
    ) VALUES (?, 'char-source', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertEmbedding.run(
    'mem-source',
    'openai-compatible',
    'embed-model',
    4,
    Buffer.from([1, 2, 3, 4]),
    0,
    'hash-ready',
    'ready',
    null,
    sourceCreatedAt,
    sourceUpdatedAt,
  );
  insertEmbedding.run(
    'mem-result',
    'openai-compatible',
    'embed-model',
    4,
    Buffer.from([9, 9, 9, 9]),
    1,
    'hash-failed',
    'failed',
    'old failure',
    sourceCreatedAt,
    sourceUpdatedAt,
  );

  db.prepare(`
    INSERT INTO character_memory_profiles (
      character_id, profile_name, relationship_state, recent_story_state,
      emotional_baseline, open_threads, user_profile_summary, pinned_summary, updated_at, source_time
    ) VALUES ('char-source', ?, ?, ?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z')
  `).run(
    '陪伴画像',
    '彼此信任',
    '正在回忆雨夜',
    '平静温柔',
    JSON.stringify(['一起听歌', '准备旅行']),
    '主人喜欢安静的陪伴',
    '优先安抚主人',
    sourceUpdatedAt,
  );

  const profileSnapshot = {
    character_id: 'char-source',
    profile_name: '陪伴画像',
    relationship_state: '彼此信任',
    recent_story_state: '正在回忆雨夜',
    emotional_baseline: '平静温柔',
    open_threads: ['一起听歌'],
    user_profile_summary: '主人喜欢安静的陪伴',
    pinned_summary: '优先安抚主人',
    updated_at: sourceUpdatedAt,
  };
  db.prepare(`
    INSERT INTO character_memory_profile_versions (
      character_id, version_number, snapshot_json, reason, task_id, created_at
    ) VALUES ('char-source', ?, ?, ?, ?, ?)
  `).run(1, JSON.stringify(profileSnapshot), 'memory_extraction', 41, sourceCreatedAt);
  db.prepare(`
    INSERT INTO character_memory_profile_versions (
      character_id, version_number, snapshot_json, reason, task_id, created_at, source_time, superseded
    ) VALUES ('char-source', ?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z', 1)
  `).run(2, JSON.stringify({ ...profileSnapshot, relationship_state: '更加亲密' }), 'manual_edit', 42, sourceUpdatedAt);

  db.prepare(`
    INSERT INTO character_model_preset_bindings (
      character_id, model, preset_id, sort_order, created_at, updated_at
    ) VALUES ('char-source', 'claude-sonnet-4', 'preset-model', 0, ?, ?);
  `).run(sourceCreatedAt, sourceUpdatedAt);

  db.prepare(`
    INSERT INTO character_memory_configs (
      character_id, enabled, memory_package_token_budget, profile_token_budget,
      pinned_token_budget, open_threads_token_budget, retrieval_token_budget,
      memory_max_inject_override, vector_enabled_override, reranker_enabled_override,
      vector_top_k_override, reranker_top_k_override, embedding_model_override,
      reranker_model_override, updated_at
    ) VALUES ('char-source', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(1, 20000, 3000, 4000, 2500, 9000, null, 1, 0, 88, 44, 'embed-override', 'rerank-override', sourceUpdatedAt);

  db.prepare(`
    INSERT INTO memory_tasks (character_id, conversation_id, message_ids, status)
    VALUES ('char-source', 'conv-source', '["msg-user"]', 'done')
  `).run();
  db.prepare(`
    INSERT INTO memory_embedding_tasks (
      memory_id, character_id, reason, status, claim_token, lease_expires_at,
      retry_count, error_message, created_at, updated_at
    ) VALUES ('mem-result', 'char-source', 'updated', 'processing', 'source-claim', ?, 3, 'source retry', ?, ?)
  `).run('2026-08-02T00:05:00.000Z', sourceCreatedAt, sourceUpdatedAt);
  db.prepare(`
    INSERT INTO character_memory_profile_update_tasks (character_id, reason, patch_json, status)
    VALUES ('char-source', 'memory_extraction', '{}', 'pending')
  `).run();
  db.prepare(`
    INSERT INTO memory_extraction_candidates (
      task_id, character_id, conversation_id, raw_candidate_json, raw_response,
      status, error_reason, created_at, updated_at
    ) VALUES (1, 'char-source', 'conv-source', '{}', '{}', 'repairable', NULL, ?, ?)
  `).run(sourceCreatedAt, sourceUpdatedAt);

  return db;
}

// 每例都在工作区内的临时 public 目录运行，检查真正复制和清理的文件。
const originals = { avatars: 'source.png', generated: 'source-image.png', attachments: 'source-note.txt' };

let publicRoot;
test.beforeEach(t => {
  const testRoot = path.join(root, '.tmp-tests');
  fs.mkdirSync(testRoot, { recursive: true });
  publicRoot = fs.mkdtempSync(path.join(testRoot, 'duplicate-'));
  t.after(() => removeTempDir(publicRoot));
  for (const [dir, file] of Object.entries(originals)) {
    fs.mkdirSync(path.join(publicRoot, dir), { recursive: true });
    fs.writeFileSync(path.join(publicRoot, dir, file), file);
  }
});

function assertNoCopies() {
  for (const [dir, file] of Object.entries(originals)) {
    assert.deepEqual(fs.readdirSync(path.join(publicRoot, dir)), [file]);
  }
}

function copiedFiles(characterId) {
  const result = {};
  for (const [dir, original] of Object.entries(originals)) {
    const subdir = dir === 'generated' ? dir + '/' + characterId : dir;
    const files = fs.readdirSync(path.join(publicRoot, subdir)).filter(name => name !== original);
    assert.equal(files.length, 1, subdir);
    const filename = subdir + '/' + files[0];
    assert.equal(fs.readFileSync(path.join(publicRoot, filename), 'utf8'), original);
    result[dir] = '/api/files/' + filename;
  }
  return result;
}

function failFinalCharacterRead(storage) {
  let characterReadCount = 0;
  return {
    exec(sql) {
      return storage.exec(sql);
    },
    prepare(sql) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      const statement = storage.prepare(sql);

      if (normalized === 'SELECT * FROM characters WHERE id = ?') {
        return {
          get(...args) {
            characterReadCount += 1;
            if (characterReadCount === 2) throw new Error('injected final response read failure');
            return statement.get(...args);
          },
        };
      }

      return statement;
    },
    transaction(fn) {
      return storage.transaction(fn);
    },
  };
}

function loadDuplicateRoute(db, model = 'embed-model') {
  const indexTriggerCalls = [];
  delete require.cache[path.join(root, 'src/lib/character-portability/duplicate.ts')];
  delete require.cache[path.join(root, 'src/lib/memory-index.ts')];
  const deps = {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
    '@/lib/memory-index/worker': {
      resolveMemoryIndexTarget: () => ({ provider: 'openai-compatible', model, dimension: 4 }),
      triggerMemoryIndexProcessing() {
        indexTriggerCalls.push('triggered');
        return true;
      },
    },
  };
  const service = requireFreshWithMocks('../src/lib/character-portability/duplicate.ts', deps);
  const duplicateCharacter = (storage, id) => service.duplicateCharacter(storage, id, publicRoot);
  const route = requireFreshWithMocks('../src/app/api/characters/[id]/duplicate/route.ts', {
    ...deps,
    '@/lib/character-portability/duplicate': { duplicateCharacter },
  });
  return { ...route, indexTriggerCalls, duplicateCharacter };
}

function countForCharacter(db, table, characterId) {
  return db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE character_id = ?`).get(characterId).count;
}

test('/api/characters/[id]/duplicate copies committed memory authority and remaps nested ids', async () => {
  const db = createCharacterDb();
  const route = loadDuplicateRoute(db);

  try {
    const { created_at: sourceTime } = db.prepare("SELECT created_at FROM messages WHERE id = 'msg-assistant'").get();
    db.prepare(`
      UPDATE character_memory_profiles
      SET source_time = ?, source_msg_ids = '["msg-assistant"]', rollback_revision = 3
      WHERE character_id = 'char-source'
    `).run(sourceTime);
    const updateProfileVersion = db.prepare(`
      UPDATE character_memory_profile_versions SET source_time = ?, source_msg_ids = ?
      WHERE character_id = 'char-source' AND version_number = ?
    `);
    updateProfileVersion.run(sourceTime, '["msg-assistant","missing-message"]', 1);
    updateProfileVersion.run(sourceTime, '["msg-assistant"]', 2);

    const response = await route.POST({}, { params: Promise.resolve({ id: 'char-source' }) });
    const payload = await response.json();

    assert.equal(response.status, 201);
    assert.notEqual(payload.id, 'char-source');
    assert.equal(payload.name, '艾莉丝（副本）');
    assert.equal(payload.active_preset_id, 'preset-source');
    assert.equal(payload.memory_chat_injection_mode, 'vector');
    assert.equal(payload.reply_suggestions_enabled, true);
    assert.deepEqual(payload.model_preset_bindings, [
      { model: 'claude-sonnet-4', preset_id: 'preset-model' },
    ]);
    assert.equal(payload.basic_info, '角色基本信息');
    assert.equal(payload.user_image_tags, '1boy, black hair');
    assert.equal(payload.image_prompt_other_requirements, '使用柔和逆光。\n背景保留雨夜氛围。');

    const files = copiedFiles(payload.id);
    assert.equal(payload.avatar_url, files.avatars);

    const copiedConversation = db.prepare(
      'SELECT * FROM conversations WHERE character_id = ?'
    ).get(payload.id);
    assert.equal(copiedConversation.title, '共同回忆');
    assert.equal(copiedConversation.ignore_memory, 1);

    const copiedMessages = db.prepare(
      'SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq ASC'
    ).all(copiedConversation.id);
    assert.equal(copiedMessages[0].content, '主人喜欢雨夜。');
    assert.equal(copiedMessages[1].content, [
      '艾莉丝会一直记得。',
      `本地生成图 ![](${files.generated}?view=1)`,
      `本地附件 ${files.attachments}#download`,
      `本地头像 ${files.avatars}`,
      '外链 https://cdn.example.com/generated/source-image.png',
      '外链查询 https://cdn.example.com/proxy?src=/api/files/generated/source-image.png',
    ].join('\n'));
    assert.deepEqual(copiedMessages.map(row => row.seq), [1, 2]);
    const copiedUser = copiedMessages[0];
    const copiedAssistant = copiedMessages[1];
    const assistantMetadata = JSON.parse(copiedAssistant.metadata);
    const { resolveMessageTokenCount } = require('../src/lib/message-token-provenance.ts');
    const resolvedTokenCount = resolveMessageTokenCount({
      ...copiedAssistant,
      metadata: assistantMetadata,
    });
    assert.equal(resolvedTokenCount.reused, true);
    assert.equal(resolvedTokenCount.tokenCount, copiedAssistant.token_count);
    assert.notEqual(copiedAssistant.token_count, 9);
    assert.equal(
      assistantMetadata.generatedImages[0].url,
      files.generated,
    );
    assert.deepEqual(assistantMetadata.summarizedIds, [copiedUser.id]);
    assert.equal(assistantMetadata.lineage.messageId, copiedAssistant.id);

    const copiedMemories = db.prepare(
      'SELECT * FROM memories WHERE character_id = ? ORDER BY content ASC'
    ).all(payload.id);
    assert.equal(copiedMemories.length, 2);
    const copiedSource = copiedMemories.find(row => row.content === '主人喜欢雨夜听轻音乐。');
    const copiedResult = copiedMemories.find(row => row.content === '雨夜是两人的重要共同回忆。');
    assert.ok(copiedSource);
    assert.ok(copiedResult);
    assert.notEqual(copiedSource.id, 'mem-source');
    assert.notEqual(copiedResult.id, 'mem-result');
    assert.equal(copiedSource.memory_kind, 'preference');
    assert.equal(copiedSource.importance, 0.87);
    assert.equal(copiedSource.emotional_weight, 0.33);
    assert.equal(copiedSource.status, 'archived');
    assert.equal(copiedSource.pinned, 1);
    assert.equal(copiedSource.last_used_at, '2026-08-03T00:00:00.000Z');
    assert.equal(copiedSource.usage_count, 7);
    assert.deepEqual(JSON.parse(copiedSource.source_msg_ids), [copiedUser.id, copiedAssistant.id]);

    const sourceMetadata = JSON.parse(copiedSource.metadata);
    assert.equal(sourceMetadata.summarizedBy, copiedResult.id);
    assert.deepEqual(sourceMetadata.coveredMemoryIds, [copiedSource.id, copiedResult.id]);
    assert.equal(sourceMetadata.supersededBy.memoryId, copiedResult.id);
    assert.deepEqual(sourceMetadata.supersededBy.sourceMsgIds, [copiedUser.id]);
    assert.equal(sourceMetadata.sourceInvalidation.messageId, copiedUser.id);
    assert.equal(sourceMetadata.sourceInvalidation.replacementMessageId, copiedAssistant.id);
    assert.equal(sourceMetadata.lookup[copiedResult.id][copiedUser.id], copiedSource.id);
    const resultMetadata = JSON.parse(copiedResult.metadata);
    assert.deepEqual(resultMetadata.mergedFromIds, [copiedSource.id]);
    assert.ok(sourceMetadata.archiveBatchId && sourceMetadata.archiveBatchId !== 'archive-batch');
    assert.ok(sourceMetadata.mergeBatchId && sourceMetadata.mergeBatchId !== 'merge-batch');
    assert.equal(sourceMetadata.mergeBatchId, resultMetadata.mergeBatchId);
    assert.equal(assistantMetadata.lineage.memoryId, copiedSource.id);
    assert.deepEqual(assistantMetadata.lineage.refs, [copiedUser.id, copiedResult.id]);

    const copiedEmbedding = db.prepare(
      'SELECT * FROM memory_embeddings WHERE character_id = ?'
    ).get(payload.id);
    assert.equal(countForCharacter(db, 'memory_embeddings', payload.id), 1);
    assert.equal(copiedEmbedding.memory_id, copiedSource.id);
    assert.equal(copiedEmbedding.provider, 'openai-compatible');
    assert.equal(copiedEmbedding.model, 'embed-model');
    assert.equal(copiedEmbedding.dimension, 4);
    assert.equal(copiedEmbedding.normalized, 0);
    assert.equal(copiedEmbedding.embedding_text_hash, 'hash-ready');
    assert.equal(copiedEmbedding.status, 'ready');
    assert.deepEqual([...copiedEmbedding.embedding_blob], [1, 2, 3, 4]);

    const copiedProfile = db.prepare(
      'SELECT * FROM character_memory_profiles WHERE character_id = ?'
    ).get(payload.id);
    assert.equal(copiedProfile.profile_name, '陪伴画像');
    assert.equal(copiedProfile.relationship_state, '彼此信任');
    assert.equal(copiedProfile.open_threads, JSON.stringify(['一起听歌', '准备旅行']));
    assert.equal(copiedProfile.source_time, sourceTime);
    assert.deepEqual(JSON.parse(copiedProfile.source_msg_ids), [copiedAssistant.id]);
    assert.equal(copiedProfile.rollback_revision, 0);

    const copiedVersions = db.prepare(`
      SELECT version_number, snapshot_json, reason, task_id, created_at, source_time, source_msg_ids, superseded
      FROM character_memory_profile_versions
      WHERE character_id = ?
      ORDER BY version_number ASC
    `).all(payload.id);
    assert.equal(copiedVersions.length, 2);
    assert.deepEqual(copiedVersions.map(row => row.version_number), [1, 2]);
    assert.deepEqual(copiedVersions.map(row => row.reason), ['memory_extraction', 'manual_edit']);
    assert.ok(copiedVersions.every(row => row.task_id === null));
    assert.ok(copiedVersions.every(row => JSON.parse(row.snapshot_json).character_id === payload.id));
    // 副本按时间挑历史画像的依据要与原角色一致
    assert.deepEqual(copiedVersions.map(row => [row.source_time, row.superseded]), [
      [sourceTime, 0],
      [sourceTime, 1],
    ]);
    assert.equal(copiedVersions[0].source_msg_ids, null);
    assert.deepEqual(JSON.parse(copiedVersions[1].source_msg_ids), [copiedAssistant.id]);

    const copiedConfig = db.prepare(
      'SELECT * FROM character_memory_configs WHERE character_id = ?'
    ).get(payload.id);
    assert.equal(copiedConfig.enabled, 1);
    assert.equal(copiedConfig.memory_package_token_budget, 20000);
    assert.equal(copiedConfig.vector_top_k_override, 88);
    assert.equal(copiedConfig.embedding_model_override, 'embed-override');

    const copiedBindings = db.prepare(
      'SELECT model, preset_id FROM character_model_preset_bindings WHERE character_id = ?',
    ).all(payload.id);
    assert.deepEqual(copiedBindings, [
      { model: 'claude-sonnet-4', preset_id: 'preset-model' },
    ]);

    for (const table of [
      'memory_tasks',
      'character_memory_profile_update_tasks',
      'memory_extraction_candidates',
    ]) {
      assert.equal(countForCharacter(db, table, payload.id), 0, table);
    }
  } finally {
    db.close();
  }
});

test('/api/characters/[id]/duplicate copies the works catalog with evidence remapped into the copy', async () => {
  const db = createCharacterDb();
  const insertWork = db.prepare(`
    INSERT INTO character_works (
      id, character_id, work_type, title, aliases, status, rating, progress, note,
      source_memory_ids, source_msg_ids, first_seen_at, dismissed_at, created_at, updated_at
    ) VALUES (?, 'char-source', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // 依据里混入原角色已删除的记忆/消息 id：复制后必须丢掉，而不是指回原角色。
  insertWork.run(
    'work-movie', 'movie', '千与千寻', JSON.stringify(['神隐少女']), 'watched', '9.5', '', '雨夜一起看的',
    JSON.stringify(['mem-source', 'mem-deleted', 'mem-result']), JSON.stringify(['msg-user', 'msg-deleted']),
    '2026-08-01T00:00:01.000Z', null, '2026-08-01T00:00:03.000Z', '2026-08-02T00:00:03.000Z',
  );
  insertWork.run(
    'work-dismissed', 'series', '葬送的芙莉莲', '[]', 'watching', '', '第二季第 2 集', '',
    JSON.stringify(['mem-result']), JSON.stringify(['msg-assistant']),
    '2026-08-01T00:00:02.000Z', '2026-08-04T00:00:00.000Z', '2026-08-01T00:00:04.000Z', '2026-08-04T00:00:00.000Z',
  );
  const originalRows = db.prepare('SELECT * FROM character_works ORDER BY id').all();
  const route = loadDuplicateRoute(db);

  try {
    const response = await route.POST({}, { params: Promise.resolve({ id: 'char-source' }) });
    const payload = await response.json();
    assert.equal(response.status, 201);

    const copiedMemoryIdByContent = new Map(db.prepare(
      'SELECT id, content FROM memories WHERE character_id = ?',
    ).all(payload.id).map(row => [row.content, row.id]));
    const copiedSourceMemory = copiedMemoryIdByContent.get('主人喜欢雨夜听轻音乐。');
    const copiedResultMemory = copiedMemoryIdByContent.get('雨夜是两人的重要共同回忆。');
    const copiedMessageIdByContent = new Map(db.prepare(`
      SELECT m.id, m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.character_id = ?
    `).all(payload.id).map(row => [row.content.split('\n')[0], row.id]));
    const copiedUserMessage = copiedMessageIdByContent.get('主人喜欢雨夜。');
    const copiedAssistantMessage = copiedMessageIdByContent.get('艾莉丝会一直记得。');
    assert.ok(copiedSourceMemory && copiedResultMemory && copiedUserMessage && copiedAssistantMessage);

    const copied = db.prepare(
      'SELECT * FROM character_works WHERE character_id = ? ORDER BY first_seen_at',
    ).all(payload.id);
    assert.equal(copied.length, 2);
    const [movie, series] = copied;
    assert.ok(!['work-movie', 'work-dismissed'].includes(movie.id));
    assert.ok(!['work-movie', 'work-dismissed'].includes(series.id));
    assert.notEqual(movie.id, series.id);

    assert.deepEqual(
      { ...movie, id: undefined, character_id: undefined, source_memory_ids: undefined, source_msg_ids: undefined },
      { ...originalRows.find(row => row.id === 'work-movie'), id: undefined, character_id: undefined, source_memory_ids: undefined, source_msg_ids: undefined },
    );
    assert.deepEqual(JSON.parse(movie.source_memory_ids), [copiedSourceMemory, copiedResultMemory]);
    assert.deepEqual(JSON.parse(movie.source_msg_ids), [copiedUserMessage]);

    // 已移除条目连同墓碑一起复制，副本的自动更新同样不会把它加回来。
    assert.equal(series.dismissed_at, '2026-08-04T00:00:00.000Z');
    assert.equal(series.progress, '第二季第 2 集');
    assert.equal(series.first_seen_at, '2026-08-01T00:00:02.000Z');
    assert.deepEqual(JSON.parse(series.source_memory_ids), [copiedResultMemory]);
    assert.deepEqual(JSON.parse(series.source_msg_ids), [copiedAssistantMessage]);

    // 原角色的片单一个字节都不变。
    assert.deepEqual(
      db.prepare("SELECT * FROM character_works WHERE character_id = 'char-source' ORDER BY id").all(),
      originalRows,
    );
  } finally {
    db.close();
  }
});

test('/api/characters/[id]/duplicate creates fresh index work for active memories without a ready embedding', async () => {
  const db = createCharacterDb();
  // 同时保留一个已有 ready embedding 的 active memory，确保只给真正缺索引者排新任务。
  db.prepare("UPDATE memories SET status = 'active' WHERE id = 'mem-source'").run();
  const route = loadDuplicateRoute(db);

  try {
    const response = await route.POST({}, { params: Promise.resolve({ id: 'char-source' }) });
    const payload = await response.json();

    assert.equal(response.status, 201);
    const copiedResult = db.prepare(`
      SELECT id FROM memories
      WHERE character_id = ? AND content = '雨夜是两人的重要共同回忆。'
    `).get(payload.id);
    const copiedEmbeddingTask = db.prepare(`
      SELECT memory_id, reason, status, claim_token, lease_expires_at,
             retry_count, error_message
      FROM memory_embedding_tasks
      WHERE character_id = ?
    `).get(payload.id);
    assert.equal(countForCharacter(db, 'memory_embedding_tasks', payload.id), 1);
    assert.deepEqual(copiedEmbeddingTask, {
      memory_id: copiedResult.id,
      reason: 'rebuild',
      status: 'pending',
      claim_token: null,
      lease_expires_at: null,
      retry_count: 0,
      error_message: null,
    });
    assert.deepEqual(route.indexTriggerCalls, ['triggered']);
  } finally {
    db.close();
  }
});

test('duplicateCharacter places a bounded copy name above groups and reads more than 999 conversations', async t => {
  const db = createCharacterDb();
  t.after(() => db.close());
  const { duplicateCharacter } = loadDuplicateRoute(db);
  const { MAX_NAME } = require('../src/lib/schemas.ts');
  const prefix = '名'.repeat(MAX_NAME - '（副本）'.length - 1);
  db.prepare("INSERT INTO character_groups (id, name, sort_order) VALUES ('g1', '组', -21)").run();
  db.prepare("UPDATE characters SET group_id = 'g1', sort_order = -77, name = ? WHERE id = 'char-source'")
    .run(prefix + '🌙末尾');
  db.exec(`
    WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM seq WHERE i < 1000)
    INSERT INTO conversations (id, character_id, title, created_at, updated_at)
      SELECT 'extra-' || i, 'char-source', '对话' || i, '2026-08-03', '2026-08-03' FROM seq;
    INSERT INTO messages (id, conversation_id, role, content, created_at, seq)
      SELECT 'msg-' || id, id, 'user', title, '2026-08-03', 5 FROM conversations WHERE id LIKE 'extra-%';
  `);
  const copied = await duplicateCharacter(db, 'char-source');
  assert.equal(copied.name, prefix + '（副本）');
  assert.equal(copied.group_id, null);
  assert.equal(copied.sort_order, -22);
  assert.equal(countForCharacter(db, 'conversations', copied.id), 1001);
  assert.equal(db.prepare(`
    SELECT COUNT(*) FROM messages m INNER JOIN conversations c ON c.id = m.conversation_id
    WHERE c.character_id = ? AND c.title = m.content AND m.seq = 1
  `).pluck().get(copied.id), 1000);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

test('duplicateCharacter rebuilds active memory indexes when only an outdated model is ready', async t => {
  const db = createCharacterDb();
  t.after(() => db.close());
  const { duplicateCharacter, indexTriggerCalls } = loadDuplicateRoute(db, 'current-model');
  db.prepare("UPDATE memories SET status = 'active' WHERE id = 'mem-source'").run();
  const copied = await duplicateCharacter(db, 'char-source');
  assert.equal(countForCharacter(db, 'memory_embedding_tasks', copied.id), 2);
  assert.deepEqual(indexTriggerCalls, ['triggered']);
});

test('duplicateCharacter copies version assets once across aliases and leaves external links untouched', async t => {
  const db = createCharacterDb();
  t.after(() => db.close());
  const { duplicateCharacter } = loadDuplicateRoute(db);
  const external = 'https://example.test/view?src=/avatars/source.png www.example.org/avatars/source.png';
  const content = '/avatars/source.png /api/files/avatars/source.png?x=1 ' + external;
  fs.writeFileSync(path.join(publicRoot, 'generated/history.png'), 'history');
  db.prepare("UPDATE messages SET content = ?, metadata = ? WHERE id = 'msg-user'").run(content, JSON.stringify({
    versions: [
      {
        content: content + ' /generated/history.png',
        attachments: [{ url: '/attachments/source-note.txt#past' }],
        summarizedIds: ['msg-user', 'missing-msg'],
      },
      { content: 'msg-user' },
    ],
    extension: { ids: ['msg-user'] },
  }));
  const copied = await duplicateCharacter(db, 'char-source');
  const message = db.prepare(`
    SELECT m.* FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE c.character_id = ? AND m.role = 'user'
  `).get(copied.id);
  const metadata = JSON.parse(message.metadata);
  const expected = copied.avatar_url + ' ' + copied.avatar_url + '?x=1 ' + external;
  assert.equal(message.content, expected);
  assert.equal(fs.readdirSync(path.join(publicRoot, 'avatars')).length, 2);
  assert.equal(fs.readdirSync(path.join(publicRoot, 'attachments')).length, 2);
  assert.match(metadata.versions[0].attachments[0].url, /^\/api\/files\/attachments\/[a-f0-9-]+\.txt#past$/);
  const history = metadata.versions[0].content.slice(expected.length + 1);
  assert.equal(metadata.versions[0].content, expected + ' ' + history);
  assert.ok(history.startsWith('/api/files/generated/' + copied.id + '/'));
  assert.equal(fs.readFileSync(path.join(publicRoot, history.slice('/api/files/'.length)), 'utf8'), 'history');
  assert.deepEqual(metadata.versions[0].summarizedIds, [message.id]);
  assert.deepEqual(metadata.extension.ids, [message.id]);
  assert.equal(metadata.versions[1].content, 'msg-user');
});

test('deleting a copy collects version-only files but preserves the original and shared references', async t => {
  const db = createCharacterDb();
  t.after(() => db.close());
  const { duplicateCharacter } = loadDuplicateRoute(db);
  const {
    collectCharacterLocalAssetUrls, collectConversationLocalAssetUrls,
    deleteUnreferencedLocalAssets,
  } = require('../src/lib/local-asset-store.ts');
  const { resolveLocalAssetUrl } = require('../src/lib/character-file-utils.ts');
  const version = { content: '/generated/history.png', attachments: [{ url: '/attachments/history.txt' }] };
  fs.writeFileSync(path.join(publicRoot, 'generated/history.png'), 'history');
  fs.writeFileSync(path.join(publicRoot, 'attachments/history.txt'), 'attachment');
  db.prepare("UPDATE messages SET metadata = ? WHERE id = 'msg-user'").run(JSON.stringify({ versions: [version] }));
  const copied = await duplicateCharacter(db, 'char-source');
  const message = db.prepare(`
    SELECT m.* FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE c.character_id = ? AND m.role = 'user'
  `).get(copied.id);
  const history = JSON.parse(message.metadata).versions[0];
  const image = history.content;
  const attachment = history.attachments[0].url;
  const characterFiles = collectCharacterLocalAssetUrls(db, copied.id);
  const conversationFiles = collectConversationLocalAssetUrls(db, message.conversation_id);
  for (const urls of [characterFiles, conversationFiles]) {
    assert.ok(urls.has(image));
    assert.ok(urls.has(attachment));
    assert.ok(!urls.has(version.content));
  }
  // 另一条消息引用副本附件的短路径，删除副本时不可误删共享文件。
  db.prepare("UPDATE messages SET content = ? WHERE id = 'msg-user'").run(attachment.replace('/api/files/', '/'));
  db.prepare('DELETE FROM characters WHERE id = ?').run(copied.id);
  await deleteUnreferencedLocalAssets(db, characterFiles, publicRoot);
  assert.equal(fs.existsSync(resolveLocalAssetUrl(image, publicRoot).filePath), false);
  for (const url of [version.content, version.attachments[0].url, attachment]) {
    assert.ok(fs.existsSync(resolveLocalAssetUrl(url, publicRoot).filePath));
  }
});

test('duplicateCharacter keeps missing file references without leaving an empty generated folder', async t => {
  const db = createCharacterDb();
  t.after(() => db.close());
  const { duplicateCharacter } = loadDuplicateRoute(db);
  fs.renameSync(path.join(publicRoot, 'generated/source-image.png'), path.join(publicRoot, 'generated/other.png'));
  db.prepare("UPDATE characters SET avatar_url = '/avatars/absent.png' WHERE id = 'char-source'").run();
  const copied = await duplicateCharacter(db, 'char-source');
  assert.equal(copied.avatar_url, '/avatars/absent.png');
  const message = db.prepare(`
    SELECT m.* FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE c.character_id = ? AND m.role = 'assistant'
  `).get(copied.id);
  assert.ok(message.content.includes('![](/api/files/generated/source-image.png?view=1)'));
  assert.equal(JSON.parse(message.metadata).generatedImages[0].url, '/api/files/generated/source-image.png');
  assert.deepEqual(fs.readdirSync(path.join(publicRoot, 'generated')), ['other.png']);
});

test('/api/characters/[id]/duplicate compensates files when pre-transaction asset copying fails', async () => {
  const db = createCharacterDb();
  // 读取目录当作附件必须失败，此时头像和生成图已复制。
  fs.mkdirSync(path.join(publicRoot, 'attachments/source-directory.txt'));
  db.prepare("UPDATE messages SET content = content || ' /attachments/source-directory.txt' WHERE id = 'msg-assistant'").run();
  const route = loadDuplicateRoute(db);

  try {
    const response = await route.POST({}, { params: Promise.resolve({ id: 'char-source' }) });
    const payload = await response.json();

    assert.equal(response.status, 500);
    assert.equal(payload.error, '复制角色失败');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM characters WHERE id <> 'char-source'").get().count, 0);
    fs.rmdirSync(path.join(publicRoot, 'attachments/source-directory.txt'));
    assertNoCopies();
    assert.deepEqual(route.indexTriggerCalls, []);
  } finally {
    db.close();
  }
});

test('/api/characters/[id]/duplicate rolls back all rows and compensates files when a late insert fails', async () => {
  const db = createCharacterDb();
  db.exec(`
    CREATE TRIGGER fail_embedding BEFORE INSERT ON memory_embeddings
    BEGIN
      SELECT RAISE(ABORT, 'injected embedding insert failure');
    END;
  `);
  const route = loadDuplicateRoute(db);

  try {
    const response = await route.POST({}, { params: Promise.resolve({ id: 'char-source' }) });
    const payload = await response.json();

    assert.equal(response.status, 500);
    assert.equal(payload.error, '复制角色失败');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM characters WHERE id <> 'char-source'").get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM conversations WHERE character_id <> 'char-source'").get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories WHERE character_id <> 'char-source'").get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM character_memory_profiles WHERE character_id <> 'char-source'").get().count, 0);
    assertNoCopies();
    assert.deepEqual(route.indexTriggerCalls, []);
  } finally {
    db.close();
  }
});

test('/api/characters/[id]/duplicate does not delete committed files when the final response read fails', async () => {
  const storage = createCharacterDb();
  const db = failFinalCharacterRead(storage);
  const route = loadDuplicateRoute(db);

  try {
    const response = await route.POST({}, { params: Promise.resolve({ id: 'char-source' }) });
    const payload = await response.json();

    assert.equal(response.status, 500);
    assert.match(payload.error, /injected final response read failure/);
    assert.equal(storage.prepare("SELECT COUNT(*) AS count FROM characters WHERE id <> 'char-source'").get().count, 1);
    copiedFiles(storage.prepare("SELECT id FROM characters WHERE id <> 'char-source'").get().id);
    assert.deepEqual(route.indexTriggerCalls, ['triggered']);
  } finally {
    storage.close();
  }
});

test('/api/characters/[id]/duplicate preserves a linked snapshot when its parent later grows', async () => {
  const db = createCharacterDb();
  // 在源角色上补一段「仅索引」子对话：自身只有 1 条消息，历史继承自 conv-source
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, ignore_memory, created_at, updated_at, parent_id, parent_seq_end)
    VALUES ('conv-linked', 'char-source', '续篇', 0, '2026-08-02T00:00:00.000Z', '2026-08-02T00:00:00.000Z', 'conv-source', 2)
  `).run();
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES ('msg-linked', 'conv-linked', 'user', '续篇第一句', 5, '2026-08-02T00:00:01.000Z', 3, '{}')
  `).run();
  // 子对话只继承到 seq=2；之后父对话继续追加的 seq=3 不属于子对话快照。
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES ('msg-root-later', 'conv-source', 'assistant', '父对话后来追加', 6, '2026-08-03T00:00:01.000Z', 3, '{}')
  `).run();

  const route = loadDuplicateRoute(db);

  try {
    const response = await route.POST({}, { params: Promise.resolve({ id: 'char-source' }) });
    const payload = await response.json();
    assert.equal(response.status, 201);

    const copied = db.prepare(
      'SELECT * FROM conversations WHERE character_id = ? ORDER BY created_at ASC',
    ).all(payload.id);
    assert.equal(copied.length, 2);

    const [copiedRoot, copiedChild] = copied;
    assert.equal(copiedRoot.parent_id, null);
    assert.equal(copiedRoot.parent_seq_end, null);
    // 子对话必须指向复制后的新父对话，而不是原角色的对话
    assert.equal(copiedChild.parent_id, copiedRoot.id);
    assert.equal(copiedChild.parent_seq_end, 2);

    // 父对话副本包含后续追加的消息，但子对话仍只继承前两条。
    assert.deepEqual(
      db.prepare('SELECT seq FROM messages WHERE conversation_id = ? ORDER BY seq ASC').all(copiedRoot.id).map(r => r.seq),
      [1, 2, 3],
    );
    assert.deepEqual(
      db.prepare('SELECT seq, content FROM messages WHERE conversation_id = ? ORDER BY seq ASC').all(copiedChild.id),
      [{ seq: 3, content: '续篇第一句' }],
    );

    // 副本的子对话沿链能看到完整历史
    const { resolveConversationChain, buildChainMessageScope } = require('../src/lib/conversation-chain.ts');
    const scope = buildChainMessageScope(resolveConversationChain(db, copiedChild.id));
    const visible = db.prepare(
      `SELECT seq, content FROM messages WHERE ${scope.sql} ORDER BY seq ASC`,
    ).all(...scope.params);
    assert.deepEqual(visible.map(r => r.seq), [1, 2, 3]);
    assert.equal(visible.at(-1).content, '续篇第一句');
    assert.equal(visible.some(r => r.content === '父对话后来追加'), false);
  } finally {
    db.close();
  }
});

test('/api/characters/[id]/duplicate preserves inserted child messages inside inherited seq order', async () => {
  const db = createCharacterDb();
  // 模拟在根消息 seq=1 后通过子分支插入回复：原根 seq=2 被右移到 3，
  // 子对话边界同步右移到 3，而插入回复物理属于子对话、seq 保持为 2。
  db.prepare(`UPDATE messages SET seq = 3 WHERE id = 'msg-assistant'`).run();
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, ignore_memory, created_at, updated_at, parent_id, parent_seq_end)
    VALUES ('conv-inserted-child', 'char-source', '插入式续篇', 0, '2026-08-02T00:00:00.000Z', '2026-08-02T00:00:00.000Z', 'conv-source', 3)
  `).run();
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES
      ('msg-child-inserted', 'conv-inserted-child', 'assistant', '插在祖先回复之前', 6, '2026-08-01T00:00:01.500Z', 2, '{}'),
      ('msg-child-tail', 'conv-inserted-child', 'user', '子对话继续', 5, '2026-08-02T00:00:01.000Z', 4, '{}'),
      ('msg-root-suffix', 'conv-source', 'assistant', '父对话分支后的追加', 7, '2026-08-03T00:00:01.000Z', 4, '{}')
  `).run();

  const { resolveConversationChain, buildChainMessageScope } = require('../src/lib/conversation-chain.ts');
  const visibleContents = conversationId => {
    const scope = buildChainMessageScope(resolveConversationChain(db, conversationId));
    return db.prepare(
      `SELECT content FROM messages WHERE ${scope.sql} ORDER BY seq ASC`,
    ).all(...scope.params).map(row => row.content);
  };
  const sourceVisible = visibleContents('conv-inserted-child');
  const firstLines = contents => contents.map(content => content.split('\n')[0]);
  assert.deepEqual(firstLines(sourceVisible), [
    '主人喜欢雨夜。',
    '插在祖先回复之前',
    '艾莉丝会一直记得。',
    '子对话继续',
  ]);

  const route = loadDuplicateRoute(db);

  try {
    const response = await route.POST({}, { params: Promise.resolve({ id: 'char-source' }) });
    const payload = await response.json();
    assert.equal(response.status, 201);

    const copied = db.prepare(`
      SELECT * FROM conversations
      WHERE character_id = ?
      ORDER BY created_at ASC
    `).all(payload.id);
    const copiedRoot = copied.find(row => row.parent_id === null);
    const copiedChild = copied.find(row => row.parent_id === copiedRoot?.id);
    assert.ok(copiedRoot);
    assert.ok(copiedChild);
    assert.equal(copiedChild.parent_seq_end, 3);
    assert.deepEqual(
      db.prepare('SELECT seq FROM messages WHERE conversation_id = ? ORDER BY seq ASC').all(copiedRoot.id).map(row => row.seq),
      [1, 3, 4],
    );
    assert.deepEqual(
      db.prepare('SELECT seq FROM messages WHERE conversation_id = ? ORDER BY seq ASC').all(copiedChild.id).map(row => row.seq),
      [2, 4],
    );

    const copiedVisible = visibleContents(copiedChild.id);
    assert.deepEqual(firstLines(copiedVisible), firstLines(sourceVisible));
    assert.equal(copiedVisible.includes('父对话分支后的追加'), false);
  } finally {
    db.close();
  }
});

test('/api/characters/[id]/duplicate fails fast instead of silently dropping broken linked history', async () => {
  for (const scenario of [
    {
      name: 'missing parent',
      setup(db) {
        db.pragma('foreign_keys = OFF');
        db.prepare(`
          INSERT INTO conversations (
            id, character_id, title, ignore_memory, created_at, updated_at, parent_id, parent_seq_end
          ) VALUES (
            'conv-broken', 'char-source', '坏链', 0,
            '2026-08-02T00:00:00.000Z', '2026-08-02T00:00:00.000Z',
            'conv-missing', 2
          )
        `).run();
        db.pragma('foreign_keys = ON');
      },
      error: /parent not found/,
    },
    {
      name: 'cycle',
      setup(db) {
        db.prepare(`
          INSERT INTO conversations (
            id, character_id, title, ignore_memory, created_at, updated_at, parent_id, parent_seq_end
          ) VALUES (
            'conv-cycle', 'char-source', '环链', 0,
            '2026-08-02T00:00:00.000Z', '2026-08-02T00:00:00.000Z',
            'conv-source', 2
          )
        `).run();
        db.prepare(`
          UPDATE conversations
          SET parent_id = 'conv-cycle', parent_seq_end = 2
          WHERE id = 'conv-source'
        `).run();
      },
      error: /cycle detected/,
    },
  ]) {
    const db = createCharacterDb();
    scenario.setup(db);
    const route = loadDuplicateRoute(db);

    try {
      const response = await route.POST({}, { params: Promise.resolve({ id: 'char-source' }) });
      const payload = await response.json();
      assert.equal(response.status, 500, scenario.name);
      assert.match(payload.error, scenario.error, scenario.name);
      assert.equal(
        db.prepare("SELECT COUNT(*) AS count FROM characters WHERE id <> 'char-source'").get().count,
        0,
        scenario.name,
      );
      assert.equal(
        db.prepare("SELECT COUNT(*) AS count FROM conversations WHERE character_id <> 'char-source'").get().count,
        0,
        scenario.name,
      );
      assertNoCopies();
    } finally {
      db.close();
    }
  }
});
