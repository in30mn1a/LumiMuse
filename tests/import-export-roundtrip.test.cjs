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

function importRequest(payload, query = '') {
  const raw = JSON.stringify(payload);
  const suffix = query ? `?${query}` : '';
  return {
    headers: {
      get(name) {
        return name.toLowerCase() === 'content-length' ? String(Buffer.byteLength(raw)) : null;
      },
    },
    nextUrl: new URL(`http://test.local/api/import${suffix}`),
    async text() {
      return raw;
    },
  };
}

function rawImportRequest(raw, query = '') {
  const suffix = query ? `?${query}` : '';
  return {
    headers: {
      get() {
        return null;
      },
    },
    nextUrl: new URL(`http://test.local/api/import${suffix}`),
    async text() {
      return raw;
    },
  };
}

function createImportDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE characters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      active_preset_id TEXT,
      avatar_url TEXT,
      basic_info TEXT NOT NULL DEFAULT '',
      personality TEXT NOT NULL DEFAULT '',
      scenario TEXT NOT NULL DEFAULT '',
      greeting TEXT NOT NULL DEFAULT '',
      example_dialogue TEXT NOT NULL DEFAULT '',
      system_prompt TEXT NOT NULL DEFAULT '',
      other_info TEXT NOT NULL DEFAULT '',
      image_tags TEXT NOT NULL DEFAULT '',
      user_image_tags TEXT NOT NULL DEFAULT '',
      image_prompt_other_requirements TEXT NOT NULL DEFAULT '',
      memory_chat_injection_mode TEXT NOT NULL DEFAULT 'full'
        CHECK (memory_chat_injection_mode IN ('full', 'local', 'hybrid', 'vector')),
      background_model TEXT NOT NULL DEFAULT '',
      image_prompt_model TEXT NOT NULL DEFAULT '',
      background_provider_id TEXT NOT NULL DEFAULT '',
      background_reasoning_by_model TEXT NOT NULL DEFAULT '{}',
      image_prompt_reasoning_by_model TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      ignore_memory INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      parent_id TEXT,
      parent_seq_end INTEGER,
      sort_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      token_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      metadata TEXT NOT NULL DEFAULT '{}',
      seq INTEGER NOT NULL DEFAULT 0
    );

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

    CREATE TABLE character_memory_profiles (
      character_id TEXT PRIMARY KEY,
      profile_name TEXT NOT NULL DEFAULT '',
      relationship_state TEXT NOT NULL DEFAULT '',
      recent_story_state TEXT NOT NULL DEFAULT '',
      emotional_baseline TEXT NOT NULL DEFAULT '',
      open_threads TEXT NOT NULL DEFAULT '[]',
      user_profile_summary TEXT NOT NULL DEFAULT '',
      pinned_summary TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      source_time TEXT,
      source_msg_ids TEXT,
      rollback_revision INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE character_memory_profile_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id TEXT NOT NULL,
      version_number INTEGER NOT NULL,
      snapshot_json TEXT NOT NULL,
      reason TEXT NOT NULL,
      task_id INTEGER,
      created_at TEXT NOT NULL,
      source_time TEXT,
      source_msg_ids TEXT,
      superseded INTEGER NOT NULL DEFAULT 0
    );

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
    CREATE UNIQUE INDEX idx_memory_embeddings_unique_model
      ON memory_embeddings(memory_id, provider, model, dimension);

    CREATE TABLE character_model_preset_bindings (
      character_id TEXT NOT NULL,
      model TEXT NOT NULL,
      preset_id TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (character_id, model)
    );

    CREATE TABLE character_memory_configs (
      character_id TEXT PRIMARY KEY,
      enabled INTEGER,
      memory_package_token_budget INTEGER,
      profile_token_budget INTEGER,
      pinned_token_budget INTEGER,
      open_threads_token_budget INTEGER,
      retrieval_token_budget INTEGER,
      memory_max_inject_override INTEGER,
      vector_enabled_override INTEGER,
      reranker_enabled_override INTEGER,
      vector_top_k_override INTEGER,
      reranker_top_k_override INTEGER,
      embedding_model_override TEXT,
      reranker_model_override TEXT,
      updated_at TEXT NOT NULL
    );
  `);
  db.prepare('INSERT INTO characters (id, name) VALUES (?, ?)').run('target-char', '目标角色');
  return db;
}

function createPresetRoundtripDb() {
  const db = new Database(':memory:');
  const dbModule = require('../src/lib/db.ts');
  dbModule.__migrateForTests(db);
  return db;
}

test('/api/export and /api/import preserve preset warnings and trigger with binding remaps but ignore legacy sampling', async (t) => {
  for (const type of ['all', 'character']) {
    await t.test(type, async () => {
      const source = createPresetRoundtripDb();
      const target = createPresetRoundtripDb();
      try {
        source.prepare('INSERT INTO characters (id, name, active_preset_id) VALUES (?, ?, ?)')
          .run('preset-char', '往返角色', 'preset-source');
        const warnings = ['未执行工具 story_content', '<script>不执行</script>'];
        source.prepare(`INSERT INTO prompt_presets (id, name, import_warnings)
          VALUES (?, ?, ?)`).run('preset-source', '标准预设', JSON.stringify(warnings));
        source.prepare(`INSERT INTO prompt_preset_entries
          (id, preset_id, name, role, content, injection_trigger) VALUES (?, ?, ?, ?, ?, ?)`)
          .run('entry-source', 'preset-source', '普通聊天', 'user', '完整正文', '["normal","future-scene"]');
        source.prepare(`INSERT INTO character_model_preset_bindings (character_id, model, preset_id, created_at, updated_at)
          VALUES (?, ?, ?, datetime('now'), datetime('now'))`).run('preset-char', 'test-model', 'preset-source');
        const response = await loadExportRoute(source).GET({
          nextUrl: new URL(`http://test.local/api/export?type=${type}${type === 'character' ? '&id=preset-char' : ''}`),
        });
        const payload = await response.json();
        assert.equal(Object.hasOwn(payload.prompt_presets[0], 'sampling_params'), false);
        payload.prompt_presets[0].sampling_params = '{broken-legacy-sampling';
        const imported = await loadImportRoute(target).POST(importRequest(payload));
        assert.equal(imported.status, 200);
        const preset = target.prepare('SELECT * FROM prompt_presets').get();
        const entry = target.prepare('SELECT * FROM prompt_preset_entries').get();
        const character = target.prepare('SELECT * FROM characters').get();
        const binding = target.prepare('SELECT * FROM character_model_preset_bindings').get();
        assert.notEqual(preset.id, 'preset-source');
        assert.equal(Object.hasOwn(preset, 'sampling_params'), false);
        assert.deepEqual(JSON.parse(preset.import_warnings), warnings);
        assert.deepEqual(JSON.parse(entry.injection_trigger), ['normal', 'future-scene']);
        assert.equal(entry.preset_id, preset.id);
        assert.equal(character.active_preset_id, preset.id);
        assert.equal(binding.preset_id, preset.id);
        assert.equal(binding.character_id, character.id);
      } finally {
        source.close();
        target.close();
      }
    });
  }
});

test('/api/import rejects malformed preset JSON fields before writing any preset or character', async () => {
  const target = createPresetRoundtripDb();
  try {
    const payload = {
      version: 3,
      characters: [{ id: 'source-char', name: '非法预设角色', active_preset_id: 'source-preset' }],
      prompt_presets: [{ id: 'source-preset', name: '非法预设' }],
      prompt_preset_entries: [{ id: 'source-entry', preset_id: 'source-preset', name: '正文', role: 'user', content: '正文' }],
    };
    for (const [collection, key, value] of [
      ['prompt_presets', 'import_warnings', [false]],
      ['prompt_preset_entries', 'injection_trigger', null],
    ]) {
      const invalid = structuredClone(payload);
      invalid[collection][0][key] = value;
      const response = await loadImportRoute(target).POST(importRequest(invalid));
      assert.equal(response.status, 400);
      assert.equal(target.prepare('SELECT COUNT(*) AS count FROM prompt_presets').get().count, 0);
      assert.equal(target.prepare('SELECT COUNT(*) AS count FROM characters').get().count, 0);
    }
    const legacy = await loadImportRoute(target).POST(importRequest(payload));
    assert.equal(legacy.status, 200);
    assert.deepEqual(target.prepare('SELECT import_warnings FROM prompt_presets').get(), {
      import_warnings: '[]',
    });
    assert.equal(target.prepare('SELECT injection_trigger FROM prompt_preset_entries').get().injection_trigger, '[]');
  } finally {
    target.close();
  }
});

test('/api/import ignores old backup sampling values without clearing existing unused columns or data', async (t) => {
  for (const sampling of ['{broken', null, { api_key: 'must-not-overwrite', model: 'other', max_tokens: -1 }]) {
    await t.test(JSON.stringify(sampling), async () => {
      const target = createPresetRoundtripDb();
      try {
        target.exec("ALTER TABLE prompt_presets ADD COLUMN sampling_params TEXT NOT NULL DEFAULT '{}'");
        target.prepare('INSERT INTO prompt_presets (id, name, sampling_params) VALUES (?, ?, ?)')
          .run('existing-preset', '保留原记录', 'keep-original-sampling');
        const payload = {
          version: 3,
          prompt_presets: [{ id: 'source-preset', name: '旧预设备份', sampling_params: sampling, import_warnings: ['保留说明'] }],
          prompt_preset_entries: [{ id: 'source-entry', preset_id: 'source-preset', name: '正文', role: 'user', content: '完整正文', injection_trigger: ['regenerate'] }],
        };
        const response = await loadImportRoute(target).POST(importRequest(payload));
        assert.equal(response.status, 200);
        assert.equal(target.prepare('SELECT sampling_params FROM prompt_presets WHERE id = ?').get('existing-preset').sampling_params, 'keep-original-sampling');
        const imported = target.prepare('SELECT * FROM prompt_presets WHERE id != ?').get('existing-preset');
        assert.equal(imported.sampling_params, '{}');
        assert.deepEqual(JSON.parse(imported.import_warnings), ['保留说明']);
        const entry = target.prepare('SELECT * FROM prompt_preset_entries').get();
        assert.equal(entry.content, '完整正文');
        assert.equal(entry.preset_id, imported.id);
        assert.deepEqual(JSON.parse(entry.injection_trigger), ['regenerate']);
      } finally {
        target.close();
      }
    });
  }
});

// 导入成功后排了索引任务才会触发 drain；记录调用，不启动真实的后台索引。
const indexTriggerCalls = [];
const DEFAULT_INDEX_TARGET = { provider: 'openai-compatible', model: 'fake-model', dimension: 2 };
let indexTarget = DEFAULT_INDEX_TARGET;

function loadImportRoute(db, useRealCardNormalizer = false) {
  const mocks = {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
    '@/lib/memory-index-trigger': {
      triggerMemoryIndexProcessing: () => { indexTriggerCalls.push(Date.now()); return true; },
      resolveMemoryIndexTarget: () => indexTarget,
    },
  };
  if (!useRealCardNormalizer) {
    mocks['@/lib/character-card-import'] = { normalizeCharacterCard: () => null };
  }
  return requireFreshWithMocks('../src/app/api/import/route.ts', mocks);
}

function loadExportRoute(db) {
  return requireFreshWithMocks('../src/app/api/export/route.ts', {
    'next/server': jsonResponseMock(),
    '@/lib/db': { getDb: () => db },
    '@/lib/route-auth': { requireAuth: async () => null },
  });
}

function parseJson(value) {
  return JSON.parse(value);
}

function assertImportTablesEmpty(db) {
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM characters WHERE id <> 'target-char'").get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM conversations').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM memories').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM character_memory_profiles').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM character_memory_profile_versions').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM memory_embeddings').get().count, 0);
}

test('/api/import accepts a real SillyTavern v2 character card fixture', async () => {
  const db = createImportDb();
  const route = loadImportRoute(db, true);
  const card = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: '露米',
      description: '来自月光图书馆的记录员。',
      creator: 'fixture-author',
      character_version: '1.2',
      personality: '安静、敏锐',
      scenario: '深夜图书馆',
      first_mes: '你终于来了。',
      mes_example: '<START>\n用户：还没睡吗？\n露米：在等你。',
      system_prompt: '保持角色口吻。',
      post_history_instructions: '不要跳出角色。',
      creator_notes: '真实 v2 fixture',
      tags: ['librarian', '', 'moonlight'],
      avatar: '/cards/lumi.png',
    },
  };

  const response = await route.POST(importRequest(card));
  const payload = await response.json();
  const imported = db.prepare('SELECT * FROM characters WHERE name = ?').get('露米');

  assert.equal(response.status, 200);
  assert.equal(payload.imported, 1);
  assert.ok(imported);
  assert.equal(imported.avatar_url, '/cards/lumi.png');
  assert.equal(imported.personality, '安静、敏锐');
  assert.equal(imported.greeting, '你终于来了。');
  assert.equal(imported.image_tags, 'librarian, moonlight');
  assert.equal(imported.image_prompt_other_requirements, '');
  assert.equal(imported.memory_chat_injection_mode, 'full');
  assert.match(imported.basic_info, /【角色描述】\n来自月光图书馆的记录员。/);
  assert.match(imported.basic_info, /【创作者】\nfixture-author/);
  assert.match(imported.other_info, /【历史后置指令】\n不要跳出角色。/);
});

test('/api/import preserves valid character memory modes and defaults missing or invalid values', async () => {
  const db = createImportDb();
  const route = loadImportRoute(db);
  const response = await route.POST(importRequest({
    characters: [
      { id: 'old-vector', name: '向量角色', memory_chat_injection_mode: 'vector' },
      { id: 'old-missing', name: '旧版角色' },
      { id: 'old-invalid', name: '损坏角色', memory_chat_injection_mode: 'semantic' },
    ],
  }));
  const body = await response.json();

  assert.equal(response.status, 200, body.error);
  assert.equal(body.imported, 3);
  const rows = db.prepare(`
    SELECT name, memory_chat_injection_mode
    FROM characters
    WHERE name IN ('向量角色', '旧版角色', '损坏角色')
    ORDER BY name ASC
  `).all();
  assert.deepEqual(Object.fromEntries(rows.map(row => [row.name, row.memory_chat_injection_mode])), {
    向量角色: 'vector',
    旧版角色: 'full',
    损坏角色: 'full',
  });
});

test('/api/import exposes the normalized character memory mode in target overlay drafts', async () => {
  const db = createImportDb();
  const route = loadImportRoute(db, true);
  const response = await route.POST(importRequest(
    {
      character: {
        name: '覆盖草稿',
        memory_chat_injection_mode: 'hybrid',
      },
    },
    'target_character_id=target-char',
  ));
  const body = await response.json();

  assert.equal(response.status, 200, body.error);
  assert.equal(body.characterDraft.memory_chat_injection_mode, 'hybrid');
  assert.equal(
    db.prepare('SELECT memory_chat_injection_mode FROM characters WHERE id = ?').get('target-char')
      .memory_chat_injection_mode,
    'full',
  );
});

test('/api/import round-trips memory v2 fields, source message ids, ignore_memory, and rebuilds continuous seq', async () => {
  const db = createImportDb();
  const route = loadImportRoute(db);
  const archivedMetadata = {
    previousStatus: 'active',
    archived_at: '2026-06-06T08:00:00.000Z',
    reason: 'manual',
  };

  const payload = {
    version: 2,
    memories: [
      {
        id: 'old-mem-archived',
        character_id: 'old-char',
        category: '重要事件',
        content: '钉选归档记忆',
        confidence: 0.93,
        tags: ['承诺', '重要'],
        source_msg_ids: ['old-user-msg', 'missing-msg', 'old-assistant-msg'],
        memory_kind: 'relationship_event',
        importance: 0.91,
        emotional_weight: 0.72,
        status: 'archived',
        pinned: 1,
        last_used_at: '2026-06-06T10:00:00.000Z',
        usage_count: 5,
        metadata: JSON.stringify(archivedMetadata),
        created_at: '2026-06-05T10:00:00.000Z',
        updated_at: '2026-06-06T11:00:00.000Z',
      },
      {
        id: 'old-mem-summarized',
        character_id: 'old-char',
        category: '话题历史',
        content: '已摘要覆盖记忆',
        status: 'summarized',
        metadata: { summary_id: 'summary-1' },
        created_at: '2026-06-05T12:00:00.000Z',
        updated_at: '2026-06-06T12:00:00.000Z',
      },
    ],
    conversations: [
      {
        id: 'old-conv',
        character_id: 'old-char',
        title: '导出的对话',
        ignore_memory: 1,
        created_at: '2026-06-05T09:00:00.000Z',
        updated_at: '2026-06-05T09:10:00.000Z',
        messages: [
          {
            id: 'old-user-msg',
            role: 'user',
            content: '用户原消息',
            token_count: 7,
            created_at: '2026-06-05T09:01:00.000Z',
            metadata: { mood: 'curious' },
            seq: 10,
          },
          {
            id: 'old-assistant-msg',
            role: 'assistant',
            content: '助手原回复',
            token_count: 9,
            created_at: '2026-06-05T09:02:00.000Z',
            metadata: '{"tone":"warm"}',
            seq: 42,
          },
        ],
      },
    ],
  };

  const response = await route.POST(importRequest(
    payload,
    'target_character_id=target-char&include_character=0',
  ));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.memoriesImported, 2);
  assert.equal(body.conversationsImported, 1);
  assert.equal(body.messagesImported, 2);

  const conversation = db.prepare('SELECT * FROM conversations WHERE title = ?').get('导出的对话');
  assert.equal(conversation.ignore_memory, 1);

  const userMessage = db.prepare('SELECT * FROM messages WHERE content = ?').get('用户原消息');
  const assistantMessage = db.prepare('SELECT * FROM messages WHERE content = ?').get('助手原回复');
  const { estimateTokens } = require('../src/lib/token-counter.ts');
  // 外部稀疏/非连续 seq 必须重建为会话内 1..N，保证游标分页不漏消息。
  assert.equal(userMessage.seq, 1);
  assert.equal(assistantMessage.seq, 2);
  assert.notEqual(userMessage.id, 'old-user-msg');
  assert.notEqual(assistantMessage.id, 'old-assistant-msg');
  assert.equal(userMessage.token_count, estimateTokens('用户原消息'));
  assert.equal(assistantMessage.token_count, estimateTokens('助手原回复'));
  assert.equal(parseJson(userMessage.metadata).token_count_provenance.source, 'server');
  assert.equal(parseJson(assistantMessage.metadata).token_count_provenance.source, 'server');

  const archivedMemory = db.prepare('SELECT * FROM memories WHERE content = ?').get('钉选归档记忆');
  assert.equal(archivedMemory.memory_kind, 'relationship_event');
  assert.equal(archivedMemory.importance, 0.91);
  assert.equal(archivedMemory.emotional_weight, 0.72);
  assert.equal(archivedMemory.status, 'archived');
  assert.equal(archivedMemory.pinned, 1);
  assert.equal(archivedMemory.last_used_at, '2026-06-06T10:00:00.000Z');
  assert.equal(archivedMemory.usage_count, 5);
  assert.deepEqual(parseJson(archivedMemory.metadata), archivedMetadata);
  assert.deepEqual(parseJson(archivedMemory.tags), ['承诺', '重要']);
  assert.deepEqual(parseJson(archivedMemory.source_msg_ids), [userMessage.id, assistantMessage.id]);

  const summarizedMemory = db.prepare('SELECT * FROM memories WHERE content = ?').get('已摘要覆盖记忆');
  assert.equal(summarizedMemory.status, 'summarized');
  assert.deepEqual(parseJson(summarizedMemory.metadata), { summary_id: 'summary-1' });
});

test('/api/import remaps memory, message and batch references inside memory metadata', async () => {
  const db = createImportDb();
  const route = loadImportRoute(db);
  const { listUndoableMemoryArchiveBatches, undoMemorySummaryArchiveBatch } = require('../src/lib/memory-archive.ts');

  // 摘要排在被覆盖条目之前：coveredMemoryIds 是前向引用，验证导入在全部插入后才改写
  const payload = {
    version: 2,
    memories: [
      {
        id: 'old-summary', character_id: 'old-char', category: '四季日常', content: '归档摘要',
        status: 'active',
        metadata: { archiveRole: 'summary', archiveBatchId: 'old-archive-batch', coveredMemoryIds: ['old-covered-a', 'old-covered-b', 'not-in-package'] },
      },
      ...['a', 'b'].map(key => ({
        id: `old-covered-${key}`, character_id: 'old-char', category: '四季日常', content: `被归档的条目${key}`,
        status: 'archived',
        metadata: { archiveBatchId: 'old-archive-batch', summarizedBy: 'old-summary', previousStatus: 'active' },
      })),
      {
        id: 'old-merge-result', character_id: 'old-char', category: '偏好习惯', content: '合并结果',
        status: 'active',
        metadata: { mergeRole: 'result', mergeBatchId: 'old-merge-batch', mergedFromIds: ['old-merge-source'] },
      },
      {
        id: 'old-merge-source', character_id: 'old-char', category: '偏好习惯', content: '合并来源',
        status: 'superseded',
        metadata: {
          mergeBatchId: 'old-merge-batch', mergedInto: 'old-merge-result', previousStatus: 'active',
          supersededBy: { action: 'memory_merge', memoryId: 'old-merge-result', sourceMsgIds: ['old-msg'], supersededAt: '2026-06-01T00:00:00.000Z' },
          sourceInvalidation: { messageId: 'old-msg', reason: 'regenerated', replacementMessageId: 'old-msg', invalidatedAt: '2026-06-01T00:00:00.000Z' },
        },
      },
    ],
    conversations: [{
      id: 'old-conv', character_id: 'old-char', title: '引用对话',
      messages: [{ id: 'old-msg', role: 'user', content: '来源消息', created_at: '2026-06-01T00:00:00.000Z' }],
    }],
  };

  const importOnce = async () => {
    const response = await route.POST(importRequest(payload, 'target_character_id=target-char&include_character=0'));
    assert.equal(response.status, 200);
    const memoryIds = new Set(db.prepare('SELECT id FROM memories').all().map(row => row.id));
    return memoryIds;
  };
  const rowsByContent = ids => Object.fromEntries(db.prepare('SELECT * FROM memories').all()
    .filter(row => ids.has(row.id))
    .map(row => [row.content, { ...row, metadata: parseJson(row.metadata) }]));

  const firstIds = await importOnce();
  const first = rowsByContent(firstIds);
  const messageId = db.prepare('SELECT id FROM messages WHERE content = ?').get('来源消息').id;

  const summary = first['归档摘要'];
  assert.deepEqual(summary.metadata.coveredMemoryIds, [first['被归档的条目a'].id, first['被归档的条目b'].id, 'not-in-package']);
  for (const key of ['a', 'b']) {
    const covered = first[`被归档的条目${key}`];
    assert.equal(covered.metadata.summarizedBy, summary.id);
    assert.equal(covered.metadata.archiveBatchId, summary.metadata.archiveBatchId);
  }
  assert.notEqual(summary.metadata.archiveBatchId, 'old-archive-batch');

  const result = first['合并结果'];
  const source = first['合并来源'];
  assert.deepEqual(result.metadata.mergedFromIds, [source.id]);
  assert.equal(source.metadata.mergedInto, result.id);
  assert.equal(source.metadata.mergeBatchId, result.metadata.mergeBatchId);
  assert.notEqual(result.metadata.mergeBatchId, 'old-merge-batch');
  assert.equal(source.metadata.supersededBy.memoryId, result.id);
  assert.deepEqual(source.metadata.supersededBy.sourceMsgIds, [messageId]);
  assert.equal(source.metadata.supersededBy.action, 'memory_merge');
  assert.equal(source.metadata.sourceInvalidation.messageId, messageId);
  assert.equal(source.metadata.sourceInvalidation.replacementMessageId, messageId);
  assert.equal(source.metadata.sourceInvalidation.reason, 'regenerated');

  // 归档列表能连上摘要正文（修复前 summarizedBy 指向旧 id，summary_content 为空）
  const batches = listUndoableMemoryArchiveBatches(db, 'target-char');
  assert.equal(batches.length, 1);
  assert.equal(batches[0].summary_content, '归档摘要');

  // 同一份数据再导入同一角色：两份不共享批次，撤销第一份不碰第二份
  const allIds = await importOnce();
  const secondIds = new Set([...allIds].filter(id => !firstIds.has(id)));
  const second = rowsByContent(secondIds);
  assert.notEqual(second['归档摘要'].metadata.archiveBatchId, summary.metadata.archiveBatchId);
  assert.notEqual(second['合并结果'].metadata.mergeBatchId, result.metadata.mergeBatchId);
  assert.equal(listUndoableMemoryArchiveBatches(db, 'target-char').length, 2);

  undoMemorySummaryArchiveBatch(db, { batchId: summary.metadata.archiveBatchId, characterId: 'target-char', now: '2026-06-02T00:00:00.000Z' });
  const statusOf = id => db.prepare('SELECT status FROM memories WHERE id = ?').get(id)?.status;
  assert.equal(statusOf(first['被归档的条目a'].id), 'active');
  assert.equal(statusOf(second['被归档的条目a'].id), 'archived');
  assert.equal(statusOf(second['被归档的条目b'].id), 'archived');
});

test('/api/import fills v2 defaults for old packages without those fields', async () => {
  const db = createImportDb();
  const route = loadImportRoute(db);
  const payload = {
    memories: [
      {
        id: 'old-mem-legacy',
        character_id: 'old-char',
        category: '偏好习惯',
        content: '旧包偏好记忆',
        confidence: 0.77,
        tags: ['旧包'],
        created_at: '2026-06-04T10:00:00.000Z',
        updated_at: '2026-06-04T10:00:00.000Z',
      },
    ],
  };

  const response = await route.POST(importRequest(
    payload,
    'target_character_id=target-char&include_character=0',
  ));

  assert.equal(response.status, 200);
  const memory = db.prepare('SELECT * FROM memories WHERE content = ?').get('旧包偏好记忆');
  assert.equal(memory.memory_kind, 'user_preference');
  assert.equal(memory.importance, 0.65);
  assert.equal(memory.emotional_weight, 0);
  assert.equal(memory.status, 'active');
  assert.equal(memory.pinned, 0);
  assert.equal(memory.usage_count, 0);
  assert.equal(memory.last_used_at, null);
  assert.deepEqual(parseJson(memory.metadata), {});
});

test('/api/import rejects explicit invalid role/status/memory_kind with record location before any writes', async (t) => {
  const basePayload = {
    version: 2,
    character: {
      id: 'invalid-enum-char',
      name: '非法枚举不应导入',
    },
    conversations: [
      {
        id: 'invalid-enum-conv',
        character_id: 'invalid-enum-char',
        title: '非法枚举测试',
        messages: [
          { id: 'valid-message', role: 'user', content: '有效前置消息' },
          { id: 'invalid-message', role: 'assistant', content: '待替换枚举值' },
        ],
      },
    ],
    memories: [
      {
        id: 'valid-memory',
        character_id: 'invalid-enum-char',
        category: '重要事件',
        content: '有效前置记忆',
        memory_kind: 'relationship_event',
        status: 'active',
      },
      {
        id: 'invalid-memory',
        character_id: 'invalid-enum-char',
        category: '偏好习惯',
        content: '待替换枚举值',
        memory_kind: 'user_preference',
        status: 'active',
      },
    ],
  };

  const cases = [
    {
      name: 'message role',
      mutate(payload) {
        payload.conversations[0].messages[1].role = 'tool';
      },
      expected: {
        error: '导入数据包含非法枚举值',
        collection: 'conversations[0].messages',
        index: 1,
        field: 'role',
        value: 'tool',
      },
    },
    {
      name: 'memory status',
      mutate(payload) {
        payload.memories[1].status = 'ACTIVE';
      },
      expected: {
        error: '导入数据包含非法枚举值',
        collection: 'memories',
        index: 1,
        field: 'status',
        value: 'ACTIVE',
      },
    },
    {
      name: 'memory kind',
      mutate(payload) {
        payload.memories[1].memory_kind = 'personal_fact';
      },
      expected: {
        error: '导入数据包含非法枚举值',
        collection: 'memories',
        index: 1,
        field: 'memory_kind',
        value: 'personal_fact',
      },
    },
  ];

  for (const testCase of cases) {
    await t.test(testCase.name, async () => {
      const db = createImportDb();
      const route = loadImportRoute(db);
      const payload = structuredClone(basePayload);
      testCase.mutate(payload);

      const response = await route.POST(importRequest(payload));
      const body = await response.json();

      assert.equal(response.status, 400);
      assert.deepEqual(body, testCase.expected);
      assertImportTablesEmpty(db);
    });
  }
});

test('/api/import prepares repeated insert and lookup statements once while preserving id remapping', async () => {
  const db = createImportDb();
  const originalPrepare = db.prepare.bind(db);
  const prepareCounts = new Map();
  db.prepare = function countedPrepare(sql) {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    prepareCounts.set(normalized, (prepareCounts.get(normalized) || 0) + 1);
    return originalPrepare(sql);
  };
  const route = loadImportRoute(db);
  const payload = {
    version: 2,
    conversations: [
      {
        id: 'prepare-conv-1',
        character_id: 'ignored-for-target',
        title: '第一段',
        messages: [
          { id: 'prepare-user-1', role: 'user', content: '第一条', seq: 1 },
          { id: 'prepare-assistant-1', role: 'assistant', content: '第二条', seq: 2 },
        ],
      },
      {
        id: 'prepare-conv-2',
        character_id: 'ignored-for-target',
        title: '第二段',
        messages: [
          { id: 'prepare-user-2', role: 'user', content: '第三条', seq: 1 },
          { id: 'prepare-assistant-2', role: 'assistant', content: '第四条', seq: 2 },
        ],
      },
    ],
    memories: [
      {
        id: 'prepare-memory-1',
        character_id: 'ignored-for-target',
        category: '重要事件',
        content: '第一段完整引用',
        source_msg_ids: ['prepare-user-1', 'prepare-assistant-1'],
      },
      {
        id: 'prepare-memory-2',
        character_id: 'ignored-for-target',
        category: '重要事件',
        content: '第二段完整引用',
        source_msg_ids: ['prepare-user-2', 'prepare-assistant-2'],
      },
    ],
  };

  const response = await route.POST(importRequest(
    payload,
    'target_character_id=target-char&include_character=0',
  ));

  assert.equal(response.status, 200);
  for (const [sql, count] of prepareCounts) {
    // 索引任务走共享队列 helper（与复制角色、提取同一入口），它每次入队自己 prepare，不在本断言范围。
    if (sql.includes('memory_embedding_tasks')) continue;
    if (/^(INSERT INTO|SELECT id FROM characters WHERE id = \?)/.test(sql)) {
      assert.equal(count, 1, `statement should be prepared once: ${sql}`);
    }
  }

  const memories = db.prepare('SELECT content, source_msg_ids FROM memories ORDER BY content').all();
  assert.equal(memories.length, 2);
  for (const memory of memories) {
    const sourceIds = parseJson(memory.source_msg_ids);
    assert.equal(sourceIds.length, 2);
    for (const sourceId of sourceIds) {
      assert.ok(db.prepare('SELECT 1 FROM messages WHERE id = ?').get(sourceId));
    }
  }
});

test('/api/import enforces the secondary size limit by UTF-8 bytes, not UTF-16 string length', async () => {
  const db = createImportDb();
  const route = loadImportRoute(db);
  // 70M 个「界」字：UTF-16 长度 70M < 200MB，但 UTF-8 字节数 210MB > 200MB
  const raw = `"${'界'.repeat(70_000_000)}"`;

  assert.ok(raw.length < 200 * 1024 * 1024);
  assert.ok(Buffer.byteLength(raw, 'utf8') > 200 * 1024 * 1024);

  const response = await route.POST(rawImportRequest(raw));
  const body = await response.json();

  assert.equal(response.status, 413);
  assert.deepEqual(body, { error: '导入文件过大' });
});

test('/api/export downgrades malformed memory JSON arrays instead of blocking export', async () => {
  const db = {
    prepare(sql) {
      if (sql.includes('SELECT 1 AS exists_flag FROM sqlite_master')) {
        return { get: () => undefined }; // 所有表都不存在
      }
      if (sql.includes('SELECT * FROM characters ORDER BY updated_at DESC')) {
        return { all: () => [] };
      }
      if (sql.includes('FROM character_groups')) {
        return { all: () => [] };
      }
      if (sql.includes('SELECT * FROM memories ORDER BY character_id, updated_at DESC')) {
        return {
          all: () => [
            {
              id: 'bad-memory',
              character_id: 'char-1',
              category: '话题历史',
              content: '旧历史记忆',
              tags: '{',
              source_msg_ids: 'not json',
              updated_at: '2026-06-08T00:00:00.000Z',
            },
          ],
        };
      }
      if (sql.includes('SELECT * FROM conversations ORDER BY character_id, updated_at DESC')) {
        return { all: () => [] };
      }
      throw new Error(`unexpected sql: ${sql}`);
    },
  };
  const route = loadExportRoute(db);
  const request = {
    nextUrl: new URL('http://test.local/api/export?type=all'),
  };

  const response = await route.GET(request);
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload.memories[0].tags, []);
  assert.deepEqual(payload.memories[0].source_msg_ids, []);
});

test('/api/import round-trips memory profile, profile versions, and embeddings with id remapping', async () => {
  const db = createImportDb();
  const route = loadImportRoute(db);

  // 构造一个 embedding blob：4 个 float32 (16 字节)
  const embeddingBuffer = Buffer.alloc(16);
  embeddingBuffer.writeFloatLE(0.1, 0);
  embeddingBuffer.writeFloatLE(0.2, 4);
  embeddingBuffer.writeFloatLE(0.3, 8);
  embeddingBuffer.writeFloatLE(0.4, 12);

  const profileSnapshot = {
    character_id: 'old-char',
    profile_name: '旧画像名',
    relationship_state: '信任',
    recent_story_state: '一起冒险',
    emotional_baseline: '开心',
    open_threads: ['未完成约定'],
    user_profile_summary: '主人喜欢猫',
    pinned_summary: '承诺养猫',
    updated_at: '2026-06-01T00:00:00.000Z',
  };

  const payload = {
    version: 2,
    memories: [
      {
        id: 'old-mem-1',
        character_id: 'old-char',
        category: '重要事件',
        content: '一起养了猫',
        created_at: '2026-06-01T00:00:00.000Z',
        updated_at: '2026-06-01T00:00:00.000Z',
      },
    ],
    memory_profile: {
      character_id: 'old-char',
      profile_name: '旧画像名',
      relationship_state: '信任',
      recent_story_state: '一起冒险',
      emotional_baseline: '开心',
      open_threads: JSON.stringify(['未完成约定']),
      user_profile_summary: '主人喜欢猫',
      pinned_summary: '承诺养猫',
      updated_at: '2026-06-01T00:00:00.000Z',
      source_time: '2026-05-31T23:00:00.000Z',
    },
    memory_profile_versions: [
      {
        character_id: 'old-char',
        version_number: 1,
        snapshot_json: JSON.stringify(profileSnapshot),
        reason: 'initial',
        task_id: null,
        created_at: '2026-06-01T00:00:00.000Z',
      },
      {
        character_id: 'old-char',
        version_number: 2,
        snapshot_json: JSON.stringify({ ...profileSnapshot, relationship_state: '深厚信任' }),
        reason: 'profile_update',
        task_id: 42,
        created_at: '2026-06-02T00:00:00.000Z',
        source_time: '2026-06-01T23:00:00.000Z',
        superseded: 1,
      },
    ],
    memory_embeddings: [
      {
        memory_id: 'old-mem-1',
        character_id: 'old-char',
        provider: 'openai-compatible',
        model: 'text-embedding-3-small',
        dimension: 4,
        embedding_blob: embeddingBuffer,
        normalized: 1,
        embedding_text_hash: 'hash-abc',
        status: 'ready',
        error_message: null,
        created_at: '2026-06-01T00:00:00.000Z',
        updated_at: '2026-06-01T00:00:00.000Z',
      },
    ],
  };

  const response = await route.POST(importRequest(
    payload,
    'target_character_id=target-char&include_character=0&include_embeddings=1',
  ));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.memoriesImported, 1);
  assert.equal(body.profilesImported, 1);
  assert.equal(body.profileVersionsImported, 2);
  assert.equal(body.embeddingsImported, 1);

  // 验证画像写入：character_id 重映射到 target-char，open_threads 保持 JSON 字符串
  const profile = db.prepare('SELECT * FROM character_memory_profiles WHERE character_id = ?').get('target-char');
  assert.equal(profile.profile_name, '旧画像名');
  assert.equal(profile.relationship_state, '信任');
  assert.equal(profile.user_profile_summary, '主人喜欢猫');
  assert.deepEqual(parseJson(profile.open_threads), ['未完成约定']);
  assert.equal(profile.source_time, '2026-05-31T23:00:00.000Z');
  assert.equal(profile.source_msg_ids, null);
  assert.equal(profile.rollback_revision, 0);

  // 验证画像版本历史：character_id 重映射，version_number 保留，snapshot_json 透传
  const versions = db.prepare(
    'SELECT * FROM character_memory_profile_versions WHERE character_id = ? ORDER BY version_number ASC',
  ).all('target-char');
  assert.equal(versions.length, 2);
  assert.equal(versions[0].version_number, 1);
  assert.equal(versions[0].reason, 'initial');
  assert.equal(versions[1].version_number, 2);
  assert.equal(versions[1].reason, 'profile_update');
  assert.equal(versions[1].task_id, 42);
  assert.deepEqual(parseJson(versions[1].snapshot_json), { ...profileSnapshot, relationship_state: '深厚信任' });
  // 画像信息时刻与回滚标记跟着迁移；旧备份没有这两个字段时留空 / 0，读取端退回写入时刻
  assert.equal(versions[0].source_time, null);
  assert.equal(versions[0].superseded, 0);
  assert.equal(versions[1].source_time, '2026-06-01T23:00:00.000Z');
  assert.equal(versions[1].superseded, 1);
  assert.deepEqual(versions.map(row => row.source_msg_ids), [null, null]);

  // 验证 embedding：memory_id 重映射到新记忆 id，character_id 重映射到 target-char
  const newMemory = db.prepare('SELECT * FROM memories WHERE content = ?').get('一起养了猫');
  const embedding = db.prepare('SELECT * FROM memory_embeddings WHERE memory_id = ?').get(newMemory.id);
  assert.equal(embedding.character_id, 'target-char');
  assert.equal(embedding.provider, 'openai-compatible');
  assert.equal(embedding.model, 'text-embedding-3-small');
  assert.equal(embedding.dimension, 4);
  assert.equal(embedding.embedding_text_hash, 'hash-abc');
  assert.equal(embedding.status, 'ready');
  // 验证 blob 内容还原正确（Float32 有精度损失，用近似比较）
  const restoredBuffer = embedding.embedding_blob;
  assert.ok(Math.abs(restoredBuffer.readFloatLE(0) - 0.1) < 1e-6);
  assert.ok(Math.abs(restoredBuffer.readFloatLE(4) - 0.2) < 1e-6);
  assert.ok(Math.abs(restoredBuffer.readFloatLE(8) - 0.3) < 1e-6);
  assert.ok(Math.abs(restoredBuffer.readFloatLE(12) - 0.4) < 1e-6);
});

test('/api/import clears incomplete profile source IDs and preserves the local rollback revision', async () => {
  const db = createImportDb();
  try {
    const sourceTime = '2026-06-01T00:00:00.000Z';
    db.prepare(`
      INSERT INTO character_memory_profiles (character_id, source_time, source_msg_ids, updated_at, rollback_revision)
      VALUES ('target-char', ?, '["local-message"]', ?, 7)
    `).run(sourceTime, sourceTime);

    const payload = {
      conversations: [{
        character_id: 'backup-char',
        messages: [{ id: 'backup-message', role: 'user', content: 'Imported source', created_at: sourceTime }],
      }, {
        character_id: 'different-char',
        messages: [{ id: 'backup-message', role: 'user', content: 'Source of a different character', created_at: sourceTime }],
      }],
      memory_profile: {
        character_id: 'backup-char',
        relationship_state: 'Imported profile',
        source_time: sourceTime,
        source_msg_ids: ['backup-message', 'missing-message'],
        rollback_revision: 99,
      },
      memory_profile_versions: [
        ['backup-message', 'missing-message'],
        ['backup-message', 17],
        ['backup-message', '   '],
        '[]',
        '[',
        '["backup-message"]',
        [['backup-message', 'missing-copy']],
        [['missing-source', 'missing-copy'], 'backup-message'],
        [['backup-message', 17]],
      ].map((source_msg_ids, index) => ({
        character_id: 'backup-char',
        version_number: index + 1,
        source_time: sourceTime,
        source_msg_ids,
      })),
    };
    const response = await loadImportRoute(db).POST(importRequest(payload, 'target_character_id=target-char&include_character=0'));
    assert.equal(response.status, 200);
    const profile = db.prepare(`
      SELECT relationship_state, source_time, source_msg_ids, rollback_revision FROM character_memory_profiles
      WHERE character_id = 'target-char'
    `).get();
    assert.deepEqual(profile, {
      relationship_state: 'Imported profile',
      source_time: sourceTime,
      source_msg_ids: null,
      rollback_revision: 7,
    });
    const { id } = db.prepare('SELECT id FROM messages WHERE content = ?').get('Imported source');
    const versions = db.prepare('SELECT source_time, source_msg_ids FROM character_memory_profile_versions ORDER BY version_number').all();
    assert.deepEqual(versions.map(row => row.source_time), Array(9).fill(sourceTime));
    assert.deepEqual(versions.map(row => row.source_msg_ids), [
      null, null, null, null, null, JSON.stringify([id]), JSON.stringify([id]), null, null,
    ]);
  } finally {
    db.close();
  }
});

test('/api/import preserves explicit embedding normalized=0', async () => {
  const db = createImportDb();
  const route = loadImportRoute(db);
  const embeddingBuffer = Buffer.alloc(8);
  embeddingBuffer.writeFloatLE(1, 0);
  embeddingBuffer.writeFloatLE(0, 4);

  const response = await route.POST(importRequest(
    {
      version: 2,
      memories: [{
        id: 'mem-unnorm',
        character_id: 'old-char',
        category: '话题历史',
        content: '未归一化向量的记忆',
        created_at: '2026-06-01T00:00:00.000Z',
        updated_at: '2026-06-01T00:00:00.000Z',
      }],
      memory_embeddings: [{
        memory_id: 'mem-unnorm',
        character_id: 'old-char',
        provider: 'openai-compatible',
        model: 'raw-vec',
        dimension: 2,
        embedding_blob: embeddingBuffer,
        normalized: 0,
        embedding_text_hash: 'hash-unnorm',
        status: 'ready',
        created_at: '2026-06-01T00:00:00.000Z',
        updated_at: '2026-06-01T00:00:00.000Z',
      }],
    },
    'target_character_id=target-char&include_character=0&include_embeddings=1',
  ));
  const body = await response.json();
  assert.equal(response.status, 200, body.error);
  assert.equal(body.embeddingsImported, 1);

  const mem = db.prepare("SELECT id FROM memories WHERE content = ?").get('未归一化向量的记忆');
  const emb = db.prepare('SELECT normalized FROM memory_embeddings WHERE memory_id = ?').get(mem.id);
  assert.equal(emb.normalized, 0);
});

test('/api/import preserves none bindings and warns instead of restoring dangling preset bindings', async () => {
  const exportDb = createImportDb();
  exportDb.prepare(`
    INSERT INTO characters (id, name, avatar_url, basic_info, personality, scenario, greeting, example_dialogue, system_prompt, other_info, image_tags, user_image_tags, created_at, updated_at)
    VALUES (?, ?, NULL, '', '', '', '', '', '', '', '[]', '[]', ?, ?)
  `).run('char-bind', '绑定角色', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z');
  exportDb.prepare(`
    INSERT INTO character_model_preset_bindings (
      character_id, model, preset_id, sort_order, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?)
  `).run('char-bind', 'claude-sonnet-4', 'preset-claude', 0, '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z');
  exportDb.prepare(`
    INSERT INTO character_model_preset_bindings (
      character_id, model, preset_id, sort_order, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?)
  `).run('char-bind', 'gpt-4o', '__none__', 1, '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z');

  const exportRoute = loadExportRoute(exportDb);
  const exportResponse = await exportRoute.GET({
    nextUrl: new URL('http://test.local/api/export?type=character&id=char-bind'),
  });
  assert.equal(exportResponse.status, 200);
  const exportPayload = JSON.parse(await exportResponse.text());
  assert.equal(exportPayload.model_preset_bindings.length, 2);
  assert.equal(exportPayload.model_preset_bindings[0].model, 'claude-sonnet-4');
  assert.equal(exportPayload.model_preset_bindings[0].preset_id, 'preset-claude');
  assert.equal(exportPayload.model_preset_bindings[1].preset_id, '__none__');

  const importDb = createImportDb();
  const importRoute = loadImportRoute(importDb);
  const importResponse = await importRoute.POST(importRequest(
    exportPayload,
    'target_character_id=target-char&include_character=0',
  ));
  const importBody = await importResponse.json();
  assert.equal(importResponse.status, 200, importBody.error);
  assert.equal(importBody.modelPresetBindingsImported, 1);
  assert.equal(importBody.warnings[0].type, 'preset_missing');
  assert.equal(importBody.warnings[0].presetId, 'preset-claude');

  const rows = importDb.prepare(
    'SELECT model, preset_id FROM character_model_preset_bindings WHERE character_id = ? ORDER BY sort_order ASC, model ASC',
  ).all('target-char');
  assert.deepEqual(rows, [
    { model: 'gpt-4o', preset_id: '__none__' },
  ]);
});

test('/api/export and /api/import round-trip character_memory_configs with id remapping', async () => {
  const exportDb = createImportDb();
  exportDb.prepare(`
    INSERT INTO characters (id, name, avatar_url, basic_info, personality, scenario, greeting, example_dialogue, system_prompt, other_info, image_tags, user_image_tags, created_at, updated_at)
    VALUES (?, ?, NULL, '', '', '', '', '', '', '', '[]', '[]', ?, ?)
  `).run('char-cfg', '配置角色', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z');
  exportDb.prepare(`
    INSERT INTO character_memory_configs (
      character_id, enabled, memory_package_token_budget, profile_token_budget,
      pinned_token_budget, open_threads_token_budget, retrieval_token_budget,
      memory_max_inject_override, vector_enabled_override, reranker_enabled_override,
      vector_top_k_override, reranker_top_k_override, embedding_model_override,
      reranker_model_override, updated_at
    ) VALUES (?, 1, 30000, 2000, 1000, 500, 8000, 40, 1, 1, 20, 10, 'emb-model', 'rr-model', ?)
  `).run('char-cfg', '2026-06-01T00:00:00.000Z');

  const exportRoute = loadExportRoute(exportDb);
  const exportResponse = await exportRoute.GET({
    nextUrl: new URL('http://test.local/api/export?type=character&id=char-cfg'),
  });
  assert.equal(exportResponse.status, 200);
  const exportPayload = JSON.parse(await exportResponse.text());
  assert.ok(exportPayload.character_memory_config);
  assert.equal(exportPayload.character_memory_config.memory_package_token_budget, 30000);
  assert.equal(exportPayload.character_memory_config.reranker_enabled_override, 1);

  const importDb = createImportDb();
  const importRoute = loadImportRoute(importDb);
  const importResponse = await importRoute.POST(importRequest(
    exportPayload,
    'target_character_id=target-char&include_character=0',
  ));
  const importBody = await importResponse.json();
  assert.equal(importResponse.status, 200, importBody.error);
  assert.equal(importBody.memoryConfigsImported, 1);

  const config = importDb.prepare(
    'SELECT * FROM character_memory_configs WHERE character_id = ?',
  ).get('target-char');
  assert.ok(config);
  assert.equal(config.memory_package_token_budget, 30000);
  assert.equal(config.profile_token_budget, 2000);
  assert.equal(config.vector_enabled_override, 1);
  assert.equal(config.reranker_enabled_override, 1);
  assert.equal(config.embedding_model_override, 'emb-model');
  assert.equal(config.reranker_model_override, 'rr-model');
});

test('/api/import rebuilds duplicate/non-integer seq into continuous 1..N order', async () => {
  const db = createImportDb();
  const route = loadImportRoute(db);
  const payload = {
    version: 2,
    conversations: [
      {
        id: 'seq-conv',
        character_id: 'old-char',
        title: 'seq 重建',
        messages: [
          { id: 'm1', role: 'user', content: '第一条', created_at: '2026-06-05T09:01:00.000Z', seq: 7 },
          { id: 'm2', role: 'assistant', content: '重复 seq', created_at: '2026-06-05T09:02:00.000Z', seq: 7 },
          { id: 'm3', role: 'user', content: '非整数', created_at: '2026-06-05T09:03:00.000Z', seq: 3.5 },
          { id: 'm4', role: 'assistant', content: '缺失 seq', created_at: '2026-06-05T09:04:00.000Z' },
        ],
      },
    ],
  };

  const response = await route.POST(importRequest(
    payload,
    'target_character_id=target-char&include_character=0',
  ));
  assert.equal(response.status, 200);

  const rows = db.prepare(
    'SELECT content, seq FROM messages ORDER BY seq ASC',
  ).all();
  assert.deepEqual(rows.map(r => r.seq), [1, 2, 3, 4]);
  // 稳定顺序：合法整数 seq 优先，其次 created_at / 原下标
  assert.deepEqual(rows.map(r => r.content), ['第一条', '重复 seq', '非整数', '缺失 seq']);
});

test('/api/import rejects invalid profile snapshot_json before any writes', async () => {
  const db = createImportDb();
  const route = loadImportRoute(db);
  const payload = {
    version: 2,
    character: {
      id: 'snap-char',
      name: '快照非法角色',
    },
    memory_profile_versions: [
      {
        character_id: 'snap-char',
        version_number: 1,
        snapshot_json: '{not-json',
        reason: 'broken',
        created_at: '2026-06-01T00:00:00.000Z',
      },
    ],
  };

  const response = await route.POST(importRequest(payload));
  const body = await response.json();
  assert.equal(response.status, 400);
  assert.equal(body.error, '导入数据包含非法画像快照');
  assert.equal(body.collection, 'memory_profile_versions');
  assert.equal(body.index, 0);
  assert.equal(body.field, 'snapshot_json');
  assertImportTablesEmpty(db);
});

test('/api/export rejects invalid type and character export without id', async () => {
  const db = createImportDb();
  db.prepare(`
    INSERT INTO characters (id, name, created_at, updated_at)
    VALUES ('char-export', '导出角色', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')
  `).run();
  const route = loadExportRoute(db);

  const badType = await route.GET({
    nextUrl: new URL('http://test.local/api/export?type=everything'),
  });
  assert.equal(badType.status, 400);
  assert.match((await badType.json()).error, /Invalid type/);

  const missingId = await route.GET({
    nextUrl: new URL('http://test.local/api/export?type=character'),
  });
  assert.equal(missingId.status, 400);
  assert.match((await missingId.json()).error, /Missing id/);

  // 合法单角色导出仍应成功，不得误伤
  const ok = await route.GET({
    nextUrl: new URL('http://test.local/api/export?type=character&id=char-export'),
  });
  assert.equal(ok.status ?? 200, 200);
});

test('/api/import skips embeddings whose memory was not imported (orphan vector)', async () => {
  const db = createImportDb();
  const route = loadImportRoute(db);

  const embeddingBuffer = Buffer.alloc(8);
  embeddingBuffer.writeFloatLE(0.5, 0);
  embeddingBuffer.writeFloatLE(0.6, 4);

  const payload = {
    version: 2,
    // 导入一条真实记忆，但 embedding 指向不存在的 memory id → 应该跳过
    memories: [
      {
        id: 'real-mem-1',
        character_id: 'old-char',
        category: '重要事件',
        content: '真实存在的记忆',
        created_at: '2026-06-01T00:00:00.000Z',
        updated_at: '2026-06-01T00:00:00.000Z',
      },
    ],
    memory_embeddings: [
      {
        memory_id: 'nonexistent-mem', // 这条 memory id 没有对应的记忆
        character_id: 'old-char',
        provider: 'openai-compatible',
        model: 'fake-model',
        dimension: 2,
        embedding_blob: embeddingBuffer,
        normalized: 1,
        embedding_text_hash: 'hash-orphan',
        status: 'ready',
        error_message: null,
        created_at: '2026-06-01T00:00:00.000Z',
        updated_at: '2026-06-01T00:00:00.000Z',
      },
    ],
  };

  const response = await route.POST(importRequest(
    payload,
    'target_character_id=target-char&include_character=0&include_embeddings=1',
  ));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.memoriesImported, 1);
  assert.equal(body.embeddingsImported, 0); // 孤儿向量被跳过
  // 确认没有写入任何 embedding
  const count = db.prepare('SELECT COUNT(*) as count FROM memory_embeddings').get().count;
  assert.equal(count, 0);
});

test('/api/import queues index work for active memories that arrive without a ready vector', async () => {
  const db = createImportDb();
  const route = loadImportRoute(db);
  indexTriggerCalls.length = 0;

  const embeddingBuffer = Buffer.alloc(8);
  embeddingBuffer.writeFloatLE(0.5, 0);
  embeddingBuffer.writeFloatLE(0.6, 4);
  const memory = (id, content, extra = {}) => ({
    id,
    character_id: 'old-char',
    category: '重要事件',
    content,
    created_at: '2026-06-01T00:00:00.000Z',
    updated_at: '2026-06-01T00:00:00.000Z',
    ...extra,
  });

  const response = await route.POST(importRequest({
    version: 2,
    memories: [
      memory('mem-no-vector', '没有向量的活跃记忆'),
      memory('mem-with-vector', '自带向量的活跃记忆'),
      memory('mem-archived', '已归档的记忆', { status: 'archived' }),
    ],
    memory_embeddings: [{
      memory_id: 'mem-with-vector',
      character_id: 'old-char',
      provider: 'openai-compatible',
      model: 'fake-model',
      dimension: 2,
      embedding_blob: embeddingBuffer,
      embedding_text_hash: 'hash-with-vector',
      status: 'ready',
    }],
  }, 'target_character_id=target-char&include_character=0&include_embeddings=1'));

  assert.equal(response.status, 200);
  const tasks = db.prepare(`
    SELECT m.content, t.character_id, t.reason, t.status
    FROM memory_embedding_tasks t JOIN memories m ON m.id = t.memory_id
  `).all();
  assert.deepEqual(tasks, [{
    content: '没有向量的活跃记忆',
    character_id: 'target-char',
    reason: 'imported',
    status: 'pending',
  }]);
  assert.equal(indexTriggerCalls.length, 1);
});

async function importOneMemoryWithVector(vectorModel, t) {
  const db = createImportDb();
  const route = loadImportRoute(db);
  t.after(() => db.close());
  const embeddingBuffer = Buffer.alloc(8);
  embeddingBuffer.writeFloatLE(0.5, 0);
  embeddingBuffer.writeFloatLE(0.6, 4);
  const response = await route.POST(importRequest({
    version: 2,
    memories: [{ id: 'mem-vector', character_id: 'old-char', category: '重要事件', content: '带向量的记忆' }],
    memory_embeddings: [{
      memory_id: 'mem-vector',
      character_id: 'old-char',
      provider: 'openai-compatible',
      model: vectorModel,
      dimension: 2,
      embedding_blob: embeddingBuffer,
      embedding_text_hash: 'hash-vector',
      status: 'ready',
    }],
  }, 'target_character_id=target-char&include_character=0&include_embeddings=1'));
  assert.equal(response.status, 200);
  return db.prepare('SELECT reason FROM memory_embedding_tasks').all().map(row => row.reason);
}

test('/api/import reuses a backed-up vector only when it matches the current index model', async t => {
  indexTarget = DEFAULT_INDEX_TARGET;
  t.after(() => { indexTarget = DEFAULT_INDEX_TARGET; });
  // 同模型：直接复用导入的向量
  assert.deepEqual(await importOneMemoryWithVector('fake-model', t), []);
  // 备份来自别的嵌入模型：检索按当前模型过滤看不到它，必须重新索引
  assert.deepEqual(await importOneMemoryWithVector('another-model', t), ['imported']);
  // 同模型但维度不同，同样用不了
  indexTarget = { ...DEFAULT_INDEX_TARGET, dimension: 1024 };
  assert.deepEqual(await importOneMemoryWithVector('fake-model', t), ['imported']);
});

test('/api/import queues every active memory when no embedding model is configured yet', async t => {
  indexTarget = null;
  t.after(() => { indexTarget = DEFAULT_INDEX_TARGET; });
  assert.deepEqual(await importOneMemoryWithVector('fake-model', t), ['imported']);
});

test('/api/import does not start index processing when every imported memory already has a vector', async () => {
  const db = createImportDb();
  const route = loadImportRoute(db);
  indexTriggerCalls.length = 0;

  const response = await route.POST(importRequest({
    version: 2,
    memories: [{ id: 'mem-archived-only', character_id: 'old-char', category: '重要事件', content: '归档', status: 'archived' }],
  }, 'target_character_id=target-char&include_character=0'));

  assert.equal(response.status, 200);
  assert.equal(indexTriggerCalls.length, 0);
});

test('/api/import puts imported characters ahead of existing ones in their backed-up drag order', async () => {
  const db = createImportDb();
  db.prepare('UPDATE characters SET sort_order = 5 WHERE id = ?').run('target-char');
  const route = loadImportRoute(db);

  const response = await route.POST(importRequest({
    version: 2,
    characters: [
      { id: 'c-third', name: '第三', sort_order: 2 },
      { id: 'c-first', name: '第一', sort_order: 0 },
      { id: 'c-second', name: '第二', sort_order: 1 },
    ],
  }, 'include_memories=0&include_conversations=0'));

  assert.equal(response.status, 200);
  const names = db.prepare('SELECT name FROM characters ORDER BY sort_order ASC, updated_at DESC').all()
    .map(row => row.name);
  assert.deepEqual(names, ['第一', '第二', '第三', '目标角色']);
});

test('/api/import puts imported characters above a sidebar group sitting at the top', async () => {
  const db = createPresetRoundtripDb();
  db.prepare("INSERT INTO character_groups (id, name, sort_order) VALUES ('g1', '分组', 0)").run();
  db.prepare("INSERT INTO characters (id, name, sort_order) VALUES ('top', '顶层', 2)").run();
  // 组内序号是组内顺序：只看角色表的最小值（2）会把导入的角色排到 1，落在分组（0）下面
  db.prepare("INSERT INTO characters (id, name, group_id, sort_order) VALUES ('member', '成员', 'g1', 3)").run();

  const response = await loadImportRoute(db).POST(importRequest({
    version: 2,
    characters: [{ id: 'incoming', name: '新导入' }],
  }, 'include_memories=0&include_conversations=0'));

  assert.equal(response.status, 200);
  const imported = db.prepare("SELECT group_id, sort_order FROM characters WHERE name = '新导入'").get();
  assert.equal(imported.group_id, null);
  assert.ok(imported.sort_order < 0, `sort_order ${imported.sort_order} should be above the group (0)`);
});

test('/api/export writes sidebar positions as sort_order so grouped members re-import where the group was', async () => {
  const source = createPresetRoundtripDb();
  source.prepare("INSERT INTO character_groups (id, name, sort_order) VALUES ('g1', '分组', 0)").run();
  const insert = source.prepare('INSERT INTO characters (id, name, group_id, sort_order) VALUES (?, ?, ?, ?)');
  insert.run('x', '成员一', 'g1', 0);
  insert.run('y', '成员二', 'g1', 1);
  insert.run('z', '成员三', 'g1', 2);
  insert.run('a', '顶层一', null, 1);
  insert.run('b', '顶层二', null, 2);

  const response = await loadExportRoute(source).GET({ nextUrl: new URL('http://test.local/api/export?type=all') });
  const payload = await response.json();
  assert.deepEqual(
    Object.fromEntries(payload.characters.map(character => [character.id, character.sort_order])),
    { x: 0, y: 1, z: 2, a: 3, b: 4 },
  );

  // 原样导出时 a(1) 会排到 z(2) 前面，成员和顶层条目混在一起
  const target = createPresetRoundtripDb();
  const imported = await loadImportRoute(target).POST(importRequest(payload, 'include_memories=0&include_conversations=0'));
  assert.equal(imported.status, 200);
  const names = target.prepare('SELECT name FROM characters ORDER BY sort_order ASC, updated_at DESC').all()
    .map(row => row.name);
  assert.deepEqual(names, ['成员一', '成员二', '成员三', '顶层一', '顶层二']);
});

test('/api/import keeps export order for old backups whose characters have no sort_order', async () => {
  const db = createImportDb();
  const route = loadImportRoute(db);

  const response = await route.POST(importRequest({
    version: 2,
    characters: [
      { id: 'old-a', name: '最近更新' },
      { id: 'old-b', name: '较早更新' },
    ],
  }, 'include_memories=0&include_conversations=0'));

  assert.equal(response.status, 200);
  const rows = db.prepare('SELECT name, sort_order FROM characters ORDER BY sort_order ASC, updated_at DESC').all();
  assert.deepEqual(rows.map(row => row.name), ['最近更新', '较早更新', '目标角色']);
  assert.equal(new Set(rows.map(row => row.sort_order)).size, 3);
});

test('/api/import handles open_threads as array or JSON string', async () => {
  const db = createImportDb();
  const route = loadImportRoute(db);

  // 测试 open_threads 以数组形式提供（某些导出工具可能这样序列化）
  const payload = {
    version: 2,
    memory_profile: {
      character_id: 'old-char',
      profile_name: '数组格式画像',
      relationship_state: '',
      recent_story_state: '',
      emotional_baseline: '',
      open_threads: ['待办1', '待办2'],
      user_profile_summary: '',
      pinned_summary: '',
      updated_at: '2026-06-01T00:00:00.000Z',
    },
  };

  const response = await route.POST(importRequest(
    payload,
    'target_character_id=target-char&include_character=0',
  ));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.profilesImported, 1);

  const profile = db.prepare('SELECT * FROM character_memory_profiles WHERE character_id = ?').get('target-char');
  assert.equal(profile.profile_name, '数组格式画像');
  assert.deepEqual(parseJson(profile.open_threads), ['待办1', '待办2']);
});

test('/api/import skips profile versions with duplicate version_number', async () => {
  const db = createImportDb();
  const route = loadImportRoute(db);

  // 先导入一次，建立 version 1
  const firstPayload = {
    version: 2,
    memory_profile_versions: [
      {
        character_id: 'old-char',
        version_number: 1,
        snapshot_json: JSON.stringify({ character_id: 'old-char', profile_name: 'v1' }),
        reason: 'initial',
        created_at: '2026-06-01T00:00:00.000Z',
      },
    ],
  };
  await route.POST(importRequest(firstPayload, 'target_character_id=target-char&include_character=0'));

  // 再导入一次，version 1 应该被跳过，version 2 应该写入
  const secondPayload = {
    version: 2,
    memory_profile_versions: [
      {
        character_id: 'old-char',
        version_number: 1,
        snapshot_json: JSON.stringify({ character_id: 'old-char', profile_name: 'v1-duplicate' }),
        reason: 'should-skip',
        created_at: '2026-06-02T00:00:00.000Z',
      },
      {
        character_id: 'old-char',
        version_number: 2,
        snapshot_json: JSON.stringify({ character_id: 'old-char', profile_name: 'v2' }),
        reason: 'should-import',
        created_at: '2026-06-02T00:00:00.000Z',
      },
    ],
  };
  const response = await route.POST(importRequest(secondPayload, 'target_character_id=target-char&include_character=0'));
  const body = await response.json();

  assert.equal(response.status, 200);
  // 第二次导入：version 1 冲突跳过，version 2 写入
  assert.equal(body.profileVersionsImported, 1);

  const versions = db.prepare(
    'SELECT * FROM character_memory_profile_versions WHERE character_id = ? ORDER BY version_number ASC',
  ).all('target-char');
  assert.equal(versions.length, 2);
  assert.equal(versions[0].version_number, 1);
  assert.equal(versions[0].reason, 'initial'); // 第一次的保留
  assert.equal(versions[1].version_number, 2);
  assert.equal(versions[1].reason, 'should-import');
});

test('/api/export includes memory profiles, profile versions, and embeddings for single character', async () => {
  const db = createImportDb();
  // 先插入一条画像 + 版本 + embedding，再导出
  db.prepare(`
    INSERT INTO character_memory_profiles (
      character_id, profile_name, relationship_state, recent_story_state,
      emotional_baseline, open_threads, user_profile_summary, pinned_summary, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('target-char', '导出测试画像', '信任', '冒险', '开心', JSON.stringify(['线程1']), '用户摘要', '钉选摘要', '2026-06-01T00:00:00.000Z');

  db.prepare(`
    INSERT INTO character_memory_profile_versions (
      character_id, version_number, snapshot_json, reason, task_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?)
  `).run('target-char', 1, JSON.stringify({ character_id: 'target-char', profile_name: 'v1' }), 'initial', null, '2026-06-01T00:00:00.000Z');

  // 插入一条记忆 + embedding
  db.prepare(`
    INSERT INTO memories (id, character_id, category, content, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('mem-export-1', 'target-char', '重要事件', '导出测试记忆', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z');

  const embeddingBuffer = Buffer.alloc(8);
  embeddingBuffer.writeFloatLE(0.7, 0);
  embeddingBuffer.writeFloatLE(0.8, 4);
  db.prepare(`
    INSERT INTO memory_embeddings (
      memory_id, character_id, provider, model, dimension, embedding_blob,
      normalized, embedding_text_hash, status, error_message, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'mem-export-1', 'target-char', 'openai-compatible', 'test-model', 2, embeddingBuffer,
    1, 'export-hash', 'ready', null, '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z',
  );

  const route = loadExportRoute(db);
  const request = {
    nextUrl: new URL('http://test.local/api/export?type=character&id=target-char&include_embeddings=1'),
  };

  const response = await route.GET(request);
  const payload = await response.json();

  assert.equal(response.status, 200);
  // 验证画像导出
  assert.ok(payload.memory_profile);
  assert.equal(payload.memory_profile.profile_name, '导出测试画像');
  assert.equal(payload.memory_profile.relationship_state, '信任');

  // 验证画像版本导出
  assert.ok(Array.isArray(payload.memory_profile_versions));
  assert.equal(payload.memory_profile_versions.length, 1);
  assert.equal(payload.memory_profile_versions[0].version_number, 1);
  assert.equal(payload.memory_profile_versions[0].reason, 'initial');

  // 验证 embedding 导出
  assert.ok(Array.isArray(payload.memory_embeddings));
  assert.equal(payload.memory_embeddings.length, 1);
  assert.equal(payload.memory_embeddings[0].memory_id, 'mem-export-1');
  assert.equal(payload.memory_embeddings[0].model, 'test-model');
  assert.equal(payload.memory_embeddings[0].dimension, 2);
  // embedding_blob 应该是 { type: 'Buffer', data: [...] } 格式
  assert.ok(payload.memory_embeddings[0].embedding_blob);
  assert.equal(payload.memory_embeddings[0].embedding_blob.type, 'Buffer');
  assert.ok(Array.isArray(payload.memory_embeddings[0].embedding_blob.data));
  assert.equal(payload.memory_embeddings[0].embedding_blob.data.length, 8);
});

test('/api/export response imports unchanged into a second database with stable semantics and closed references', async () => {
  const sourceDb = createImportDb();
  const targetDb = createImportDb();
  const sourceCharacterId = 'source-char';
  const sourceConversationId = 'source-conv';
  const sourceUserMessageId = 'source-user-msg';
  const sourceAssistantMessageId = 'source-assistant-msg';
  const sourceMemoryId = 'source-memory';
  const profileSourceTime = '2026-07-03T00:02:00.000Z';

  sourceDb.prepare(`
    INSERT INTO characters (
      id, name, avatar_url, basic_info, personality, scenario, greeting,
      example_dialogue, system_prompt, other_info, image_tags, user_image_tags,
      memory_chat_injection_mode, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    sourceCharacterId,
    '串联测试角色',
    '/api/files/avatars/source.png',
    '角色基本信息',
    '温柔而坚定',
    '雨夜咖啡馆',
    '欢迎回来',
    '用户：你好\n角色：晚上好',
    '始终保持角色表现',
    '稳定语义字段',
    'cat_ears, blue_hair',
    'black_hair',
    'vector',
    '2026-07-01T00:00:00.000Z',
    '2026-07-02T00:00:00.000Z',
  );
  const imagePromptRequirements = '使用柔和逆光。\n背景保留雨夜氛围。';
  sourceDb.prepare('UPDATE characters SET image_prompt_other_requirements = ? WHERE id = ?')
    .run(imagePromptRequirements, sourceCharacterId);
  sourceDb.prepare(`
    INSERT INTO conversations (id, character_id, title, ignore_memory, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    sourceConversationId,
    sourceCharacterId,
    '需要完整迁移的对话',
    1,
    '2026-07-03T00:00:00.000Z',
    '2026-07-03T00:02:00.000Z',
  );
  sourceDb.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, metadata, seq)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    sourceUserMessageId,
    sourceConversationId,
    'user',
    '请记住我们的约定',
    8,
    profileSourceTime,
    JSON.stringify({ mood: 'hopeful', memory_extracted: true }),
    7,
  );
  sourceDb.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, metadata, seq)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    sourceAssistantMessageId,
    sourceConversationId,
    'assistant',
    '我会一直记得',
    6,
    profileSourceTime,
    JSON.stringify({ tone: 'warm' }),
    19,
  );
  sourceDb.prepare(`
    INSERT INTO memories (
      id, character_id, category, content, confidence, tags, source_msg_ids,
      memory_kind, importance, emotional_weight, status, pinned, last_used_at,
      usage_count, metadata, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    sourceMemoryId,
    sourceCharacterId,
    '重要事件',
    '我们约定不会忘记彼此',
    0.96,
    JSON.stringify(['约定', '关系']),
    JSON.stringify([sourceUserMessageId, 'missing-message', sourceAssistantMessageId]),
    'relationship_event',
    0.92,
    0.81,
    'active',
    1,
    '2026-07-04T00:00:00.000Z',
    3,
    JSON.stringify({ origin: 'roundtrip' }),
    '2026-07-03T00:03:00.000Z',
    '2026-07-04T00:00:00.000Z',
  );
  sourceDb.prepare(`
    INSERT INTO character_memory_profiles (
      character_id, profile_name, relationship_state, recent_story_state,
      emotional_baseline, open_threads, user_profile_summary, pinned_summary, updated_at,
      source_time, source_msg_ids, rollback_revision
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 4)
  `).run(
    sourceCharacterId,
    '长期陪伴画像',
    '彼此信任',
    '刚刚确认约定',
    '安心',
    JSON.stringify(['下次继续咖啡馆的话题']),
    '用户重视长期连续性',
    '不能忘记约定',
    '2026-07-04T00:00:00.000Z',
    profileSourceTime,
    JSON.stringify([sourceUserMessageId, sourceAssistantMessageId]),
  );
  const profileSnapshot = {
    character_id: sourceCharacterId,
    profile_name: '长期陪伴画像',
    relationship_state: '彼此信任',
  };
  sourceDb.prepare(`
    INSERT INTO character_memory_profile_versions (
      character_id, version_number, snapshot_json, reason, task_id, created_at, source_time, source_msg_ids
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    sourceCharacterId,
    4,
    JSON.stringify(profileSnapshot),
    'profile_update',
    27,
    '2026-07-04T00:00:00.000Z',
    profileSourceTime,
    JSON.stringify([sourceAssistantMessageId, sourceUserMessageId]),
  );
  const embeddingBuffer = Buffer.alloc(12);
  embeddingBuffer.writeFloatLE(0.25, 0);
  embeddingBuffer.writeFloatLE(-0.5, 4);
  embeddingBuffer.writeFloatLE(0.75, 8);
  sourceDb.prepare(`
    INSERT INTO memory_embeddings (
      memory_id, character_id, provider, model, dimension, embedding_blob,
      normalized, embedding_text_hash, status, error_message, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    sourceMemoryId,
    sourceCharacterId,
    'openai-compatible',
    'roundtrip-embedding',
    3,
    embeddingBuffer,
    1,
    'roundtrip-hash',
    'ready',
    null,
    '2026-07-04T00:00:00.000Z',
    '2026-07-04T00:00:00.000Z',
  );

  const exportRoute = loadExportRoute(sourceDb);
  const exportResponse = await exportRoute.GET({
    nextUrl: new URL(`http://test.local/api/export?type=character&id=${sourceCharacterId}&include_embeddings=1`),
  });
  assert.equal(exportResponse.status, 200);
  const exportedResponseText = await exportResponse.text();
  const exportedPayload = JSON.parse(exportedResponseText);
  assert.equal(exportedResponseText, JSON.stringify(exportedPayload));
  assert.match(
    exportResponse.headers.get('content-disposition') || '',
    new RegExp(`filename="lumimuse-character-${sourceCharacterId}\\.json"`),
  );
  assert.equal(exportedPayload.character.name, '串联测试角色');
  assert.equal(exportedPayload.character.memory_chat_injection_mode, 'vector');
  assert.equal(exportedPayload.character.image_prompt_other_requirements, imagePromptRequirements);
  assert.equal(Object.hasOwn(exportedPayload.memory_profile, 'rollback_revision'), false);
  assert.deepEqual(exportedPayload.memory_profile.source_msg_ids, [sourceUserMessageId, sourceAssistantMessageId]);
  assert.deepEqual(exportedPayload.memory_profile_versions[0].source_msg_ids, [sourceAssistantMessageId, sourceUserMessageId]);
  const allExport = await exportRoute.GET({ nextUrl: new URL('http://test.local/api/export?type=all') });
  const allExportPayload = JSON.parse(await allExport.text());
  assert.deepEqual(allExportPayload.memory_profiles.find(row => row.character_id === sourceCharacterId), exportedPayload.memory_profile);
  assert.deepEqual(allExportPayload.memory_profile_versions, exportedPayload.memory_profile_versions);

  const importRoute = loadImportRoute(targetDb);
  const importResponse = await importRoute.POST(rawImportRequest(
    exportedResponseText,
    'include_embeddings=1',
  ));
  const importResult = await importResponse.json();

  assert.equal(importResponse.status, 200);
  assert.equal(importResult.imported, 1);
  assert.equal(importResult.conversationsImported, 1);
  assert.equal(importResult.messagesImported, 2);
  assert.equal(importResult.memoriesImported, 1);
  assert.equal(importResult.profilesImported, 1);
  assert.equal(importResult.profileVersionsImported, 1);
  assert.equal(importResult.embeddingsImported, 1);

  const importedCharacter = targetDb.prepare('SELECT * FROM characters WHERE name = ?').get('串联测试角色');
  assert.ok(importedCharacter);
  assert.notEqual(importedCharacter.id, sourceCharacterId);
  assert.equal(importedCharacter.personality, '温柔而坚定');
  assert.equal(importedCharacter.system_prompt, '始终保持角色表现');
  assert.equal(importedCharacter.image_tags, 'cat_ears, blue_hair');
  assert.equal(importedCharacter.image_prompt_other_requirements, imagePromptRequirements);
  assert.equal(importedCharacter.memory_chat_injection_mode, 'vector');
  assert.equal(importedCharacter.created_at, '2026-07-01T00:00:00.000Z');

  const importedConversation = targetDb.prepare(
    'SELECT * FROM conversations WHERE character_id = ? AND title = ?',
  ).get(importedCharacter.id, '需要完整迁移的对话');
  assert.ok(importedConversation);
  assert.notEqual(importedConversation.id, sourceConversationId);
  assert.equal(importedConversation.ignore_memory, 1);
  assert.equal(importedConversation.created_at, '2026-07-03T00:00:00.000Z');
  assert.equal(importedConversation.updated_at, '2026-07-03T00:02:00.000Z');

  const importedMessages = targetDb.prepare(
    'SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq ASC',
  ).all(importedConversation.id);
  assert.equal(importedMessages.length, 2);
  assert.deepEqual(importedMessages.map(message => message.role), ['user', 'assistant']);
  assert.deepEqual(importedMessages.map(message => message.content), ['请记住我们的约定', '我会一直记得']);
  const { estimateTokens } = require('../src/lib/token-counter.ts');
  assert.deepEqual(importedMessages.map(message => message.token_count), [
    estimateTokens('请记住我们的约定'),
    estimateTokens('我会一直记得'),
  ]);
  // 导入端会把稀疏/导出 seq 重建为会话内连续 1..N，保证游标分页稳定。
  assert.deepEqual(importedMessages.map(message => message.seq), [1, 2]);
  assert.notEqual(importedMessages[0].id, sourceUserMessageId);
  assert.notEqual(importedMessages[1].id, sourceAssistantMessageId);
  assert.deepEqual(
    {
      mood: parseJson(importedMessages[0].metadata).mood,
      memory_extracted: parseJson(importedMessages[0].metadata).memory_extracted,
    },
    { mood: 'hopeful', memory_extracted: true },
  );
  assert.equal(parseJson(importedMessages[0].metadata).token_count_provenance.source, 'server');
  assert.equal(parseJson(importedMessages[1].metadata).tone, 'warm');
  assert.equal(parseJson(importedMessages[1].metadata).token_count_provenance.source, 'server');

  const importedMemory = targetDb.prepare(
    'SELECT * FROM memories WHERE character_id = ? AND content = ?',
  ).get(importedCharacter.id, '我们约定不会忘记彼此');
  assert.ok(importedMemory);
  assert.notEqual(importedMemory.id, sourceMemoryId);
  assert.equal(importedMemory.memory_kind, 'relationship_event');
  assert.equal(importedMemory.importance, 0.92);
  assert.equal(importedMemory.emotional_weight, 0.81);
  assert.equal(importedMemory.pinned, 1);
  assert.deepEqual(parseJson(importedMemory.tags), ['约定', '关系']);
  assert.deepEqual(parseJson(importedMemory.metadata), { origin: 'roundtrip' });
  assert.deepEqual(
    parseJson(importedMemory.source_msg_ids),
    importedMessages.map(message => message.id),
    'known message references should remap and missing references should be dropped',
  );

  const importedProfile = targetDb.prepare(
    'SELECT * FROM character_memory_profiles WHERE character_id = ?',
  ).get(importedCharacter.id);
  assert.equal(importedProfile.profile_name, '长期陪伴画像');
  assert.equal(importedProfile.relationship_state, '彼此信任');
  assert.deepEqual(parseJson(importedProfile.open_threads), ['下次继续咖啡馆的话题']);
  assert.equal(importedProfile.source_time, profileSourceTime);
  assert.deepEqual(parseJson(importedProfile.source_msg_ids), importedMessages.map(message => message.id));
  assert.equal(importedProfile.rollback_revision, 0);

  const importedVersion = targetDb.prepare(
    'SELECT * FROM character_memory_profile_versions WHERE character_id = ? AND version_number = ?',
  ).get(importedCharacter.id, 4);
  assert.equal(importedVersion.reason, 'profile_update');
  assert.equal(importedVersion.task_id, 27);
  assert.deepEqual(parseJson(importedVersion.snapshot_json), profileSnapshot);
  assert.equal(importedVersion.source_time, profileSourceTime);
  assert.deepEqual(parseJson(importedVersion.source_msg_ids), [importedMessages[1].id, importedMessages[0].id]);

  const importedEmbedding = targetDb.prepare(
    'SELECT * FROM memory_embeddings WHERE memory_id = ?',
  ).get(importedMemory.id);
  assert.equal(importedEmbedding.character_id, importedCharacter.id);
  assert.equal(importedEmbedding.provider, 'openai-compatible');
  assert.equal(importedEmbedding.model, 'roundtrip-embedding');
  assert.equal(importedEmbedding.dimension, 3);
  assert.equal(importedEmbedding.embedding_text_hash, 'roundtrip-hash');
  assert.deepEqual([...importedEmbedding.embedding_blob], [...embeddingBuffer]);

  for (const messageId of parseJson(importedMemory.source_msg_ids)) {
    assert.ok(targetDb.prepare('SELECT 1 FROM messages WHERE id = ?').get(messageId));
  }
  assert.equal(targetDb.prepare(`
    SELECT COUNT(*) AS count
    FROM conversations c
    LEFT JOIN characters ch ON ch.id = c.character_id
    WHERE ch.id IS NULL
  `).get().count, 0);
  assert.equal(targetDb.prepare(`
    SELECT COUNT(*) AS count
    FROM messages m
    LEFT JOIN conversations c ON c.id = m.conversation_id
    WHERE c.id IS NULL
  `).get().count, 0);
  assert.equal(targetDb.prepare(`
    SELECT COUNT(*) AS count
    FROM memories m
    LEFT JOIN characters ch ON ch.id = m.character_id
    WHERE ch.id IS NULL
  `).get().count, 0);
  assert.equal(targetDb.prepare(`
    SELECT COUNT(*) AS count
    FROM memory_embeddings e
    LEFT JOIN memories m ON m.id = e.memory_id
    LEFT JOIN characters ch ON ch.id = e.character_id
    WHERE m.id IS NULL OR ch.id IS NULL
  `).get().count, 0);
});

test('/api/import rolls back every related table when a deterministic mid-import write fails', async () => {
  const db = createImportDb();
  db.exec(`
    CREATE TRIGGER fail_second_memory_import
    BEFORE INSERT ON memories
    WHEN NEW.content = '__force_import_failure__'
    BEGIN
      SELECT RAISE(ABORT, 'forced import failure');
    END;
  `);
  const route = loadImportRoute(db);
  const embeddingBuffer = Buffer.alloc(8);
  embeddingBuffer.writeFloatLE(0.4, 0);
  embeddingBuffer.writeFloatLE(0.6, 4);
  const payload = {
    version: 2,
    character: {
      id: 'rollback-char',
      name: '不应残留的角色',
      personality: '用于事务回滚测试',
      created_at: '2026-07-05T00:00:00.000Z',
      updated_at: '2026-07-05T00:00:00.000Z',
    },
    conversations: [
      {
        id: 'rollback-conv',
        character_id: 'rollback-char',
        title: '不应残留的对话',
        created_at: '2026-07-05T00:00:00.000Z',
        updated_at: '2026-07-05T00:01:00.000Z',
        messages: [
          {
            id: 'rollback-user',
            role: 'user',
            content: '这条消息应被回滚',
            token_count: 5,
            created_at: '2026-07-05T00:00:30.000Z',
            metadata: {},
            seq: 1,
          },
          {
            id: 'rollback-assistant',
            role: 'assistant',
            content: '这条回复也应被回滚',
            token_count: 6,
            created_at: '2026-07-05T00:01:00.000Z',
            metadata: {},
            seq: 2,
          },
        ],
      },
    ],
    memories: [
      {
        id: 'rollback-memory-before-failure',
        character_id: 'rollback-char',
        category: '重要事件',
        content: '这条记忆会先成功写入再被回滚',
        source_msg_ids: ['rollback-user', 'rollback-assistant'],
        created_at: '2026-07-05T00:01:30.000Z',
        updated_at: '2026-07-05T00:01:30.000Z',
      },
      {
        id: 'rollback-memory-failure',
        character_id: 'rollback-char',
        category: '重要事件',
        content: '__force_import_failure__',
        created_at: '2026-07-05T00:02:00.000Z',
        updated_at: '2026-07-05T00:02:00.000Z',
      },
    ],
    memory_profile: {
      character_id: 'rollback-char',
      profile_name: '不应残留的画像',
      open_threads: ['不应残留'],
      updated_at: '2026-07-05T00:02:30.000Z',
    },
    memory_profile_versions: [
      {
        character_id: 'rollback-char',
        version_number: 1,
        snapshot_json: JSON.stringify({ character_id: 'rollback-char', profile_name: '不应残留的画像' }),
        reason: 'initial',
        created_at: '2026-07-05T00:02:30.000Z',
      },
    ],
    memory_embeddings: [
      {
        memory_id: 'rollback-memory-before-failure',
        character_id: 'rollback-char',
        provider: 'openai-compatible',
        model: 'rollback-model',
        dimension: 2,
        embedding_blob: embeddingBuffer,
        normalized: 1,
        embedding_text_hash: 'rollback-hash',
        status: 'ready',
        created_at: '2026-07-05T00:02:30.000Z',
        updated_at: '2026-07-05T00:02:30.000Z',
      },
    ],
  };

  await assert.rejects(
    route.POST(importRequest(payload, 'include_embeddings=1')),
    /forced import failure/,
  );

  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM characters WHERE id <> 'target-char'").get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM conversations').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM memories').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM character_memory_profiles').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM character_memory_profile_versions').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM memory_embeddings').get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM characters WHERE id = 'target-char'").get().count, 1);
});

test('/api/export omits embeddings by default and respects include_profiles=0', async () => {
  const db = createImportDb();
  db.prepare(`
    INSERT INTO character_memory_profiles (character_id, profile_name, updated_at)
    VALUES (?, ?, ?)
  `).run('target-char', '不应导出', '2026-06-01T00:00:00.000Z');

  const route = loadExportRoute(db);
  // 不传 include_embeddings，默认应跳过 embedding（体积大且可重建）
  const request = {
    nextUrl: new URL('http://test.local/api/export?type=character&id=target-char&include_profiles=0'),
  };

  const response = await route.GET(request);
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.memory_profile, null);
  assert.deepEqual(payload.memory_profile_versions, []);
  assert.deepEqual(payload.memory_embeddings, []);
});

test('/api/export skips embeddings when include_memories=0', async () => {
  const db = createImportDb();
  const route = loadExportRoute(db);
  // include_memories=0 时，即使显式传 include_embeddings=1，也应该跳过 embedding
  const request = {
    nextUrl: new URL('http://test.local/api/export?type=character&id=target-char&include_memories=0&include_embeddings=1'),
  };

  const response = await route.GET(request);
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload.memories, []);
  assert.deepEqual(payload.memory_embeddings, []);
});

test('/api/export materialises linked conversation chains on both export paths', async () => {
  const db = createImportDb();
  db.prepare(`
    INSERT INTO characters (id, name, avatar_url, basic_info, personality, scenario, greeting, example_dialogue, system_prompt, other_info, image_tags, user_image_tags, created_at, updated_at)
    VALUES ('char-chain', '链式角色', NULL, '', '', '', '', '', '', '', '[]', '[]', '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z')
  `).run();
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, ignore_memory, created_at, updated_at, parent_id, parent_seq_end)
    VALUES ('conv-root', 'char-chain', '第一段', 0, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z', NULL, NULL)
  `).run();
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, ignore_memory, created_at, updated_at, parent_id, parent_seq_end)
    VALUES ('conv-next', 'char-chain', '第二段', 0, '2026-08-02T00:00:00.000Z', '2026-08-04T00:00:00.000Z', 'conv-root', 3)
  `).run();
  const insertMessage = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, ?, ?, ?, 1, ?, ?, '{}')
  `);
  insertMessage.run('m1', 'conv-root', 'user', '第一句', '2026-08-01T00:00:01.000Z', 1);
  insertMessage.run('m2', 'conv-root', 'assistant', '第二句', '2026-08-01T00:00:02.000Z', 3);
  // 插入回复生成得更晚，但 seq 位于祖先历史中间；链式可见顺序以 seq 为准。
  insertMessage.run('m-inserted', 'conv-next', 'assistant', '插入句', '2026-08-03T00:00:01.000Z', 2);
  insertMessage.run('m3', 'conv-next', 'user', '第三句', '2026-08-04T00:00:01.000Z', 4);

  const route = loadExportRoute(db);

  // 单角色导出
  const perCharacter = JSON.parse(await (await route.GET({
    nextUrl: new URL('http://test.local/api/export?type=character&id=char-chain'),
  })).text());
  const linkedFromCharacter = perCharacter.conversations.find(c => c.id === 'conv-next');
  assert.deepEqual(linkedFromCharacter.messages.map(m => m.content), ['第一句', '插入句', '第二句', '第三句']);
  // 链关系被剥离，导出包对不认识 parent_id 的旧版本也自洽
  assert.equal('parent_id' in linkedFromCharacter, false);
  assert.equal('parent_seq_end' in linkedFromCharacter, false);

  // 全量导出走的是另一条批量分桶路径，必须给出同样的结果
  const all = JSON.parse(await (await route.GET({
    nextUrl: new URL('http://test.local/api/export?type=all'),
  })).text());
  const linkedFromAll = all.conversations.find(c => c.id === 'conv-next');
  assert.deepEqual(linkedFromAll.messages.map(m => m.content), ['第一句', '插入句', '第二句', '第三句']);
  assert.equal('parent_id' in linkedFromAll, false);

  // 父对话本身不受影响，仍只导出自己的消息
  const rootFromAll = all.conversations.find(c => c.id === 'conv-root');
  assert.deepEqual(rootFromAll.messages.map(m => m.content), ['第一句', '第二句']);

  db.close();
});

// ── 作品片单（works）导出 / 导入 ─────────────────────────────────

const WORKS_T0 = '2026-07-01T00:00:00.000Z';

function seedWorksSource(db) {
  db.prepare("INSERT INTO characters (id, name) VALUES ('works-char', '片单角色')").run();
  db.prepare(`INSERT INTO conversations (id, character_id, title, created_at, updated_at)
    VALUES ('works-conv', 'works-char', '一起看片', ?, ?)`).run(WORKS_T0, WORKS_T0);
  const insertMessage = db.prepare(`INSERT INTO messages (id, conversation_id, role, content, created_at, seq)
    VALUES (?, 'works-conv', ?, ?, ?, ?)`);
  insertMessage.run('works-msg-user', 'user', '昨晚看完了千与千寻', '2026-07-01T00:00:01.000Z', 1);
  insertMessage.run('works-msg-assistant', 'assistant', '芙莉莲追到第二季第 2 集了吗', '2026-07-01T00:00:02.000Z', 2);
  const insertMemory = db.prepare(`INSERT INTO memories (id, character_id, category, content, created_at, updated_at)
    VALUES (?, 'works-char', '偏好习惯', ?, ?, ?)`);
  insertMemory.run('works-mem-movie', '用户看完了千与千寻，打了 9 分以上', WORKS_T0, WORKS_T0);
  insertMemory.run('works-mem-series', '用户在追葬送的芙莉莲', WORKS_T0, WORKS_T0);
  const insertWork = db.prepare(`
    INSERT INTO character_works (
      id, character_id, work_type, title, aliases, status, rating, progress, note,
      source_memory_ids, source_msg_ids, first_seen_at, dismissed_at, created_at, updated_at
    ) VALUES (?, 'works-char', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // 依据里混入备份之外的 id（源库里已删除的记忆/消息）：导入时映射不到，必须丢掉。
  insertWork.run(
    'work-movie', 'movie', '千与千寻', JSON.stringify(['神隐少女']), 'watched', '9.0–9.5', '', '雨夜一起看的',
    JSON.stringify(['works-mem-movie', 'mem-gone', 'works-mem-series']),
    JSON.stringify(['works-msg-user', 'msg-gone']),
    '2026-07-01T00:00:01.000Z', null, '2026-07-01T00:00:03.000Z', '2026-07-02T00:00:03.000Z',
  );
  insertWork.run(
    'work-dismissed', 'series', '葬送的芙莉莲', '[]', 'watching', '', '第二季第 2 集', '',
    JSON.stringify(['works-mem-series']), JSON.stringify(['works-msg-assistant']),
    '2026-07-01T00:00:02.000Z', '2026-07-05T00:00:00.000Z', '2026-07-01T00:00:04.000Z', '2026-07-05T00:00:00.000Z',
  );
}

function worksExportRequest(type, query = '') {
  const base = `http://test.local/api/export?type=${type}${type === 'character' ? '&id=works-char' : ''}`;
  return { nextUrl: new URL(query ? `${base}&${query}` : base) };
}

test('/api/export and /api/import round-trip the works catalog with dismissed state and remapped evidence', async (t) => {
  for (const type of ['all', 'character']) {
    await t.test(type, async () => {
      const source = createPresetRoundtripDb();
      const target = createPresetRoundtripDb();
      try {
        seedWorksSource(source);
        const payload = await (await loadExportRoute(source).GET(worksExportRequest(type))).json();

        assert.equal(payload.version, 4);
        assert.equal(payload.works.length, 2);
        const exportedMovie = payload.works.find(work => work.id === 'work-movie');
        assert.equal(exportedMovie.character_id, 'works-char');
        assert.deepEqual(exportedMovie.aliases, ['神隐少女']);
        assert.deepEqual(exportedMovie.source_memory_ids, ['works-mem-movie', 'mem-gone', 'works-mem-series']);
        assert.equal(payload.works.find(work => work.id === 'work-dismissed').dismissed_at, '2026-07-05T00:00:00.000Z');

        // 损坏的行只跳过自己，不影响其他条目，也不让整次导入失败。
        payload.works.push(
          null,
          { ...exportedMovie, id: 'bad-type', title: '坏类型', work_type: 'music' },
          { ...exportedMovie, id: 'bad-status', title: '坏状态', status: 'dropped' },
          { ...exportedMovie, id: 'bad-title', title: '《》' },
          { ...exportedMovie, id: 'orphan', title: '别的角色', character_id: 'missing-char' },
        );
        const response = await loadImportRoute(target).POST(importRequest(payload));
        assert.equal(response.status, 200, JSON.stringify(response.body));
        assert.equal(response.body.worksImported, 2);

        const character = target.prepare("SELECT id FROM characters WHERE name = '片单角色'").get();
        const memoryId = content => target.prepare('SELECT id FROM memories WHERE content = ?').get(content).id;
        const messageId = content => target.prepare('SELECT id FROM messages WHERE content = ?').get(content).id;
        const rows = target.prepare('SELECT * FROM character_works ORDER BY first_seen_at').all();
        assert.equal(rows.length, 2);
        const [movie, series] = rows;
        assert.ok(rows.every(row => row.character_id === character.id));
        assert.ok(rows.every(row => !['work-movie', 'work-dismissed'].includes(row.id)));

        assert.deepEqual(
          { ...movie, id: undefined, character_id: undefined },
          {
            id: undefined,
            character_id: undefined,
            work_type: 'movie',
            title: '千与千寻',
            aliases: JSON.stringify(['神隐少女']),
            status: 'watched',
            rating: '9.0–9.5',
            progress: '',
            note: '雨夜一起看的',
            // 依据改写到导入后的新记忆 / 新消息，备份之外的 id 被丢掉。
            source_memory_ids: JSON.stringify([memoryId('用户看完了千与千寻，打了 9 分以上'), memoryId('用户在追葬送的芙莉莲')]),
            source_msg_ids: JSON.stringify([messageId('昨晚看完了千与千寻')]),
            first_seen_at: '2026-07-01T00:00:01.000Z',
            dismissed_at: null,
            created_at: '2026-07-01T00:00:03.000Z',
            updated_at: '2026-07-02T00:00:03.000Z',
          },
        );
        assert.equal(series.dismissed_at, '2026-07-05T00:00:00.000Z');
        assert.equal(series.status, 'watching');
        assert.equal(series.progress, '第二季第 2 集');
        assert.deepEqual(JSON.parse(series.source_memory_ids), [memoryId('用户在追葬送的芙莉莲')]);
        assert.deepEqual(JSON.parse(series.source_msg_ids), [messageId('芙莉莲追到第二季第 2 集了吗')]);
      } finally {
        source.close();
        target.close();
      }
    });
  }
});

test('/api/export leaves works out when memories are not exported, and /api/import follows include_memories', async () => {
  const source = createPresetRoundtripDb();
  const target = createPresetRoundtripDb();
  try {
    seedWorksSource(source);
    for (const type of ['all', 'character']) {
      const payload = await (await loadExportRoute(source).GET(worksExportRequest(type, 'include_memories=0'))).json();
      assert.deepEqual(payload.works, [], type);
    }

    const full = await (await loadExportRoute(source).GET(worksExportRequest('character'))).json();
    const skipped = await loadImportRoute(target).POST(importRequest(full, 'include_memories=0'));
    assert.equal(skipped.status, 200);
    assert.equal(skipped.body.worksImported, 0);
    assert.equal(target.prepare('SELECT COUNT(*) AS count FROM character_works').get().count, 0);

    // 叠加导入到已有角色：片单跟记忆一起挂到目标角色上，依据指向目标角色里新导入的记忆。
    target.prepare("INSERT INTO characters (id, name) VALUES ('overlay-target', '目标角色')").run();
    const overlay = await loadImportRoute(target).POST(importRequest(full, 'target_character_id=overlay-target'));
    assert.equal(overlay.status, 200, JSON.stringify(overlay.body));
    assert.equal(overlay.body.worksImported, 2);
    const overlayRows = target.prepare("SELECT * FROM character_works WHERE character_id = 'overlay-target'").all();
    assert.equal(overlayRows.length, 2);
    const overlayMemoryIds = new Set(target.prepare(
      "SELECT id FROM memories WHERE character_id = 'overlay-target'",
    ).all().map(row => row.id));
    for (const row of overlayRows) {
      const ids = JSON.parse(row.source_memory_ids);
      assert.ok(ids.length > 0 && ids.every(id => overlayMemoryIds.has(id)), row.title);
    }

    // 同一份备份再叠加一次：目标角色已有这些作品（含已移除的），不再新建重复条目
    const again = await loadImportRoute(target).POST(importRequest(full, 'target_character_id=overlay-target'));
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.worksImported, 0);
    const afterAgain = target.prepare("SELECT id FROM character_works WHERE character_id = 'overlay-target'").all();
    assert.deepEqual(afterAgain.map(row => row.id).sort(), overlayRows.map(row => row.id).sort());
  } finally {
    source.close();
    target.close();
  }
});

/** 最小的全量格式备份：一个角色 + 若干片单行，未给的字段取空值。 */
function worksBackup(works) {
  return {
    version: 4,
    characters: [{ id: 'works-src', name: '片单备份角色' }],
    memories: [],
    conversations: [],
    works: works.map((work, index) => ({
      id: `backup-work-${index}`,
      character_id: 'works-src',
      aliases: [],
      rating: '',
      progress: '',
      note: '',
      source_memory_ids: [],
      source_msg_ids: [],
      first_seen_at: WORKS_T0,
      dismissed_at: null,
      created_at: WORKS_T0,
      updated_at: WORKS_T0,
      ...work,
    })),
  };
}

function insertTargetWork(db, { id, characterId, type, title, aliases = [], status = 'watched', note = '', dismissedAt = null }) {
  db.prepare(`
    INSERT INTO character_works (
      id, character_id, work_type, title, aliases, status, rating, progress, note,
      source_memory_ids, source_msg_ids, first_seen_at, dismissed_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, '', '', ?, '[]', '[]', ?, ?, ?, ?)
  `).run(id, characterId, type, title, JSON.stringify(aliases), status, note, WORKS_T0, dismissedAt, WORKS_T0, WORKS_T0);
}

test('/api/import keeps a dismissed entry and an active entry that share a name within one backup', async () => {
  const target = createPresetRoundtripDb();
  try {
    // 源库里两条并存：已移除的《Her》在前，在看的《她》（别名 Her）在后。
    // 去重若把本次刚写入的墓碑也算进去，《她》会被挡掉，片单里只剩一条已移除的。
    const backup = worksBackup([
      { work_type: 'movie', title: 'Her', status: 'watched', dismissed_at: '2026-07-05T00:00:00.000Z' },
      { work_type: 'movie', title: '她', aliases: ['Her'], status: 'watching' },
    ]);
    const response = await loadImportRoute(target).POST(importRequest(backup));
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.worksImported, 2);
    const rows = target.prepare('SELECT title, aliases, status, dismissed_at FROM character_works ORDER BY title').all();
    assert.deepEqual(rows, [
      { title: 'Her', aliases: '[]', status: 'watched', dismissed_at: '2026-07-05T00:00:00.000Z' },
      { title: '她', aliases: JSON.stringify(['Her']), status: 'watching', dismissed_at: null },
    ]);
  } finally {
    target.close();
  }
});

test('/api/import onto an existing character skips only rows that match entries the target already had', async () => {
  const target = createPresetRoundtripDb();
  try {
    target.prepare("INSERT INTO characters (id, name) VALUES ('works-overlay', '叠加目标')").run();
    insertTargetWork(target, { id: 'target-her', characterId: 'works-overlay', type: 'movie', title: '她', note: '目标原有' });
    insertTargetWork(target, {
      id: 'target-spirited', characterId: 'works-overlay', type: 'movie', title: '千与千寻',
      aliases: ['神隐少女'], dismissedAt: '2026-07-03T00:00:00.000Z',
    });
    const backup = worksBackup([
      // 规范名命中目标已有的《她》：跳过，目标原条目不动
      { work_type: 'movie', title: '她', aliases: ['Her'], status: 'watching', note: '备份里的' },
      // 目标的《她》没有别名 Her，不算同一条：照常写入（源库里它也是单独的墓碑）
      { work_type: 'movie', title: 'Her', status: 'watched', dismissed_at: '2026-07-05T00:00:00.000Z' },
      // 同名不同类型：不是同一部作品
      { work_type: 'book', title: '她', status: 'want' },
      // 命中目标里已移除条目的别名：保留目标的墓碑，不把主人移除的作品加回来
      { work_type: 'movie', title: '《神隐少女》', status: 'watched' },
      { work_type: 'movie', title: '星际穿越', status: 'want' },
    ]);
    const route = loadImportRoute(target);
    const response = await route.POST(importRequest(backup, 'target_character_id=works-overlay'));
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.worksImported, 3);

    const rows = target.prepare(
      "SELECT id, work_type, title, status, note, dismissed_at FROM character_works WHERE character_id = 'works-overlay'",
    ).all();
    assert.equal(rows.length, 5);
    assert.deepEqual(
      rows.filter(row => !row.id.startsWith('target-')).map(row => `${row.work_type}:${row.title}`).sort(),
      ['book:她', 'movie:Her', 'movie:星际穿越'],
    );
    const original = rows.find(row => row.id === 'target-her');
    assert.equal(original.status, 'watched');
    assert.equal(original.note, '目标原有');
    assert.equal(rows.find(row => row.id === 'target-spirited').dismissed_at, '2026-07-03T00:00:00.000Z');

    // 同一份备份再叠加一次：每行都已在目标里，不再新建
    const again = await route.POST(importRequest(backup, 'target_character_id=works-overlay'));
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.worksImported, 0);
    assert.equal(target.prepare("SELECT COUNT(*) AS count FROM character_works WHERE character_id = 'works-overlay'").get().count, 5);
  } finally {
    target.close();
  }
});

test('/api/import clips over-long works fields and keeps at most the alias limit', async () => {
  const target = createPresetRoundtripDb();
  try {
    const longAlias = 'B'.repeat(120);
    const aliases = [longAlias, ...Array.from({ length: 9 }, (_, index) => `别名${index + 1}`)];
    const backup = worksBackup([{
      work_type: 'game',
      title: `《${'长'.repeat(150)}》`,
      aliases,
      status: 'watching',
      rating: '9'.repeat(30),
      progress: '进'.repeat(50),
      // 按字符截断：emoji 是代理对，不能切成半个
      note: '🎬'.repeat(70),
    }]);
    const response = await loadImportRoute(target).POST(importRequest(backup));
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.worksImported, 1);
    const row = target.prepare('SELECT * FROM character_works').get();
    assert.equal(row.title, '长'.repeat(100));
    assert.deepEqual(JSON.parse(row.aliases), ['B'.repeat(100), ...aliases.slice(1, 8)]);
    assert.equal(row.rating, '9'.repeat(16));
    assert.equal(row.progress, '进'.repeat(40));
    assert.equal(row.note, '🎬'.repeat(60));
  } finally {
    target.close();
  }
});

test('/api/import stores parseable works timestamps as ISO', async () => {
  const target = createPresetRoundtripDb();
  try {
    const backup = worksBackup([{
      work_type: 'movie',
      title: '千与千寻',
      status: 'watched',
      // SQLite CURRENT_TIMESTAMP 格式：UTC、空格分隔、无时区
      first_seen_at: '2026-07-01 08:30:00',
      dismissed_at: '2026-07-05 09:00:00',
      created_at: '2026-07-01 08:31:00',
      updated_at: undefined,
    }]);
    const response = await loadImportRoute(target).POST(importRequest(backup));
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const row = target.prepare('SELECT first_seen_at, dismissed_at, created_at, updated_at FROM character_works').get();
    assert.deepEqual(row, {
      first_seen_at: '2026-07-01T08:30:00.000Z',
      dismissed_at: '2026-07-05T09:00:00.000Z',
      created_at: '2026-07-01T08:31:00.000Z',
      // 缺失时回退到 created_at
      updated_at: '2026-07-01T08:31:00.000Z',
    });
  } finally {
    target.close();
  }
});

test('/api/import de-duplicates a large works backup in linear time', async () => {
  const target = createPresetRoundtripDb();
  try {
    const backup = worksBackup(Array.from({ length: 2000 }, (_, index) => ({
      work_type: 'movie',
      title: `作品 ${index}`,
      aliases: [`Work ${index}`],
      status: 'watched',
    })));
    target.prepare("INSERT INTO characters (id, name) VALUES ('works-bulk', '大片单')").run();
    const route = loadImportRoute(target);
    const first = await route.POST(importRequest(backup, 'target_character_id=works-bulk'));
    assert.equal(first.body.worksImported, 2000);
    // 第二次每行都要和目标已有的 2000 条比对：逐行查表 + 解析 + 排序是平方级，会慢一个数量级以上
    const startedAt = Date.now();
    const second = await route.POST(importRequest(backup, 'target_character_id=works-bulk'));
    const elapsed = Date.now() - startedAt;
    assert.equal(second.body.worksImported, 0);
    assert.ok(elapsed < 3000, `second import took ${elapsed}ms`);
  } finally {
    target.close();
  }
});

test('/api/import accepts an old backup without works and leaves the catalog empty', async () => {
  const target = createPresetRoundtripDb();
  try {
    const response = await loadImportRoute(target).POST(importRequest({
      version: 3,
      characters: [{ id: 'old-char', name: '旧备份角色' }],
      memories: [{ id: 'old-mem', character_id: 'old-char', category: '偏好习惯', content: '用户喜欢宫崎骏的电影' }],
      conversations: [],
    }));
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.imported, 1);
    assert.equal(response.body.memoriesImported, 1);
    assert.equal(response.body.worksImported, 0);
    assert.equal(target.prepare('SELECT COUNT(*) AS count FROM character_works').get().count, 0);
  } finally {
    target.close();
  }
});

// ── 全局按模型任务系统提示词（task_model_prompts）导出 / 导入 ───────

test('/api/export single character includes only models used by that character and /api/import merges safely', async () => {
  const { loadAllTaskModelPrompts, setTaskModelPrompt } = require('../src/lib/task-model-prompts.ts');
  const source = createPresetRoundtripDb();
  const target = createPresetRoundtripDb();
  try {
    source.prepare("INSERT INTO settings (key, value) VALUES ('model', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify('main-chat'));
    source.prepare(`
      INSERT INTO characters (id, name, background_model, image_prompt_model)
      VALUES ('c-export', '导出角色', 'char-bg', 'char-img')
    `).run();

    setTaskModelPrompt(source, 'background', 'char-bg', 'char-bg-prompt');
    setTaskModelPrompt(source, 'background', 'other-bg', 'unrelated-bg-secret');
    setTaskModelPrompt(source, 'image_prompt', 'char-img', 'char-img-prompt');
    setTaskModelPrompt(source, 'image_prompt', 'other-img', 'unrelated-img-secret');

    // 1. 单角色导出：只带该角色实际所用模型的提示词，且 character 对象不再含已删除的旧提示词列
    const singleRes = await loadExportRoute(source).GET({
      nextUrl: new URL('http://test.local/api/export?type=character&id=c-export'),
    });
    const singleBackup = JSON.parse(await singleRes.text());
    assert.equal(Object.hasOwn(singleBackup.character, 'background_system_prompt_by_model'), false);
    assert.equal(Object.hasOwn(singleBackup.character, 'image_prompt_system_prompt_by_model'), false);
    assert.deepEqual(singleBackup.task_model_prompts, {
      background: { 'char-bg': 'char-bg-prompt' },
      image_prompt: { 'char-img': 'char-img-prompt' },
    });

    // 2. 全量导出：带全量全局提示词；include_characters=0 时为空
    const allRes = await loadExportRoute(source).GET({
      nextUrl: new URL('http://test.local/api/export?type=all'),
    });
    const allBackup = JSON.parse(await allRes.text());
    assert.deepEqual(allBackup.task_model_prompts, {
      background: { 'char-bg': 'char-bg-prompt', 'other-bg': 'unrelated-bg-secret' },
      image_prompt: { 'char-img': 'char-img-prompt', 'other-img': 'unrelated-img-secret' },
    });

    const noCharRes = await loadExportRoute(source).GET({
      nextUrl: new URL('http://test.local/api/export?type=all&include_characters=0'),
    });
    assert.deepEqual(JSON.parse(await noCharRes.text()).task_model_prompts, {
      background: {},
      image_prompt: {},
    });

    // 3. 导入时：include_character=0 不得改动全局提示词
    setTaskModelPrompt(target, 'background', 'char-bg', 'target-existing-bg');
    target.prepare("INSERT INTO characters (id, name) VALUES ('target-c', '目标角色')").run();
    const skipCharRes = await loadImportRoute(target).POST(
      importRequest(
        { ...singleBackup, memories: [{ id: 'm1', character_id: 'c-export', category: '事实', content: '测试记忆' }] },
        'target_character_id=target-c&include_character=0&include_memories=1',
      ),
    );
    assert.equal(skipCharRes.status, 200);
    assert.deepEqual(loadAllTaskModelPrompts(target), {
      background: { 'char-bg': 'target-existing-bg' },
      image_prompt: {},
    });

    // 4. 正常导入新备份（即使手工夹带旧列字段）：不覆盖本地已有非空提示词、补入缺失提示词、且绝不复活旧列死数据
    const importedRes = await loadImportRoute(target).POST(importRequest({
      ...singleBackup,
      character: {
        ...singleBackup.character,
        background_system_prompt_by_model: JSON.stringify({ 'zombie-model': 'must-not-revive' }),
      },
    }));
    assert.equal(importedRes.status, 200);
    assert.deepEqual(loadAllTaskModelPrompts(target), {
      background: { 'char-bg': 'target-existing-bg' },
      image_prompt: { 'char-img': 'char-img-prompt' },
    });

    // 5. 导入不含 task_model_prompts 的旧备份：尽力从角色旧列补入缺失模型，同样不覆盖已有值
    const legacyRes = await loadImportRoute(target).POST(importRequest({
      version: 3,
      characters: [
        {
          id: 'legacy-c',
          name: '老备份角色',
          updated_at: '2026-05-01T00:00:00.000Z',
          background_system_prompt_by_model: JSON.stringify({ 'char-bg': 'ignored', 'legacy-m': 'from-legacy' }),
        },
      ],
    }));
    assert.equal(legacyRes.status, 200);
    assert.deepEqual(loadAllTaskModelPrompts(target), {
      background: { 'char-bg': 'target-existing-bg', 'legacy-m': 'from-legacy' },
      image_prompt: { 'char-img': 'char-img-prompt' },
    });
  } finally {
    source.close();
    target.close();
  }
});
