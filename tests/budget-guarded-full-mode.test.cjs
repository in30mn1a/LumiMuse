const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { installMemoryOnlyTestGuard } = require('./helpers/memory-only-test-guard.cjs');

installMemoryOnlyTestGuard(test);
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
const { __migrateForTests, __setDbForTests } = require('../src/lib/db.ts');
const { retrieveWorkingMemoryPackage } = require('../src/lib/memory-retrieval.ts');
const { createWork, updateWork, capWorksCatalog, renderWorksCatalog } = require('../src/lib/works-catalog.ts');
const { computeStaticContextBudget, estimateBaseSystemPromptTokens } = require('../src/lib/chat-prompt.ts');
const { patchMemoryProfile, createMemoryProfileVersion } = require('../src/lib/memory-profile.ts');
const { estimateTokens } = require('../src/lib/token-counter.ts');
const ssrfGuard = require('../src/lib/ssrf-guard.ts');
const { runChat } = require('../src/lib/chat-engine.ts');

const CHAR_ID = 'char-budget-full';
const CONV_ID = 'conv-budget-full';
const NOW_ISO = '2026-11-10T12:00:00.000Z';

function makeMemory(overrides) {
  return {
    id: overrides.id || 'mem-1',
    character_id: CHAR_ID,
    category: overrides.category || '话题历史',
    content: overrides.content || '默认记忆内容',
    confidence: 0.9,
    tags: overrides.tags || [],
    source_msg_ids: overrides.source_msg_ids || [],
    created_at: overrides.created_at || '2026-09-01T00:00:00.000Z',
    updated_at: overrides.updated_at || '2026-09-01T00:00:00.000Z',
    memory_kind: overrides.memory_kind || 'general',
    importance: overrides.importance ?? 0.5,
    emotional_weight: overrides.emotional_weight ?? 0.3,
    pinned: overrides.pinned ?? 0,
    usage_count: overrides.usage_count ?? 0,
    status: 'active',
  };
}

function makeSettings(overrides = {}) {
  return {
    ...DEFAULT_SETTINGS,
    api_base: 'https://upstream.test/v1',
    api_key: 'test-key',
    model: 'test-model',
    streaming: false,
    memory_inject: true,
    ...overrides,
    memory_engine: {
      ...DEFAULT_SETTINGS.memory_engine,
      chat_injection_mode: 'full',
      ...(overrides.memory_engine || {}),
    },
  };
}

function saveProfileVersion(db, patch, sourceTime, reason = 'test-seed') {
  patchMemoryProfile(CHAR_ID, patch, db);
  db.prepare('UPDATE character_memory_profiles SET source_time = ?, updated_at = ? WHERE character_id = ?')
    .run(sourceTime, sourceTime, CHAR_ID);
  const version = createMemoryProfileVersion(CHAR_ID, reason, undefined, db);
  db.prepare('UPDATE character_memory_profile_versions SET source_time = ?, created_at = ? WHERE id = ?')
    .run(sourceTime, sourceTime, version.id);
}

function seedChatDb(t, {
  mode = 'full',
  memories = [],
  works = [],
  profile = null,
  history = [],
} = {}) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  __migrateForTests(db);
  __setDbForTests(db);
  t.after(() => db.close());

  db.prepare(`
    INSERT INTO characters (id, name, basic_info, personality, memory_chat_injection_mode, created_at, updated_at)
    VALUES (?, '林栖', '老街茶馆老板', '沉稳、细致', ?, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')
  `).run(CHAR_ID, mode);
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at)
    VALUES (?, ?, '长会话', '2026-10-01T10:00:00.000Z', '2026-11-01T10:00:00.000Z')
  `).run(CONV_ID, CHAR_ID);

  const insertMsg = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, ?, ?, ?, 0, ?, ?, '{}')
  `);
  history.forEach((msg, index) => {
    insertMsg.run(msg.id, CONV_ID, msg.role, msg.content, msg.created_at, index + 1);
  });

  const insertMem = db.prepare(`
    INSERT INTO memories (id, character_id, category, content, memory_kind, importance, pinned, status, source_msg_ids, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
  `);
  for (const mem of memories) {
    insertMem.run(
      mem.id,
      CHAR_ID,
      mem.category || '话题历史',
      mem.content,
      mem.memory_kind || 'general',
      mem.importance ?? 0.5,
      mem.pinned ? 1 : 0,
      JSON.stringify(mem.source_msg_ids || []),
      mem.created_at || '2026-09-10T00:00:00.000Z',
      mem.updated_at || mem.created_at || '2026-09-10T00:00:00.000Z',
    );
  }

  for (const work of works) {
    const created = createWork(db, { character_id: CHAR_ID, ...work }, work.first_seen_at || '2026-09-15T00:00:00.000Z');
    if (work.updated_at && work.updated_at !== created.updated_at) {
      updateWork(db, created.id, { note: work.note ?? created.note }, work.updated_at);
    }
  }

  if (profile) {
    const { source_time: sourceTime, ...patch } = profile;
    saveProfileVersion(db, patch, sourceTime ?? '2026-09-20T00:00:00.000Z');
  }

  return db;
}

async function runChatOnce(t, db, { settings = {}, userContent = '今晚喝点什么茶？', options } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(NOW_ISO) });
  const requests = [];
  t.mock.method(ssrfGuard, 'safeFetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: '来一壶陈年普洱吧。' }, finish_reason: 'stop' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });

  const errors = [];
  await runChat(CONV_ID, userContent, makeSettings(settings), {
    onChunk() {},
    onDone() {},
    onError(error) { errors.push(error.message); },
  }, options);

  t.mock.restoreAll();
  t.mock.timers.reset();
  assert.deepEqual(errors, []);
  assert.equal(requests.length, 1);

  const targetId = options?.regenerateAssistantId;
  const row = targetId
    ? db.prepare('SELECT metadata FROM messages WHERE id = ?').get(targetId)
    : db.prepare("SELECT metadata FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY seq DESC LIMIT 1").get(CONV_ID);
  return { body: requests[0], meta: JSON.parse(row.metadata) };
}

test('full mode injects Character Memory Profile honoring profile_token_budget and profileCutoff', async () => {
  let receivedCutoff;
  const result = await retrieveWorkingMemoryPackage({
    characterId: CHAR_ID,
    queryText: '我们最近怎么样',
    profileCutoff: { cutoff: '2026-10-01T00:00:00.000Z', seq: 3, inclusive: false },
    settings: makeSettings({
      memory_engine: {
        chat_injection_mode: 'full',
        profile_token_budget: 28,
        memory_package_token_budget: 10, // full mode should honor profile_token_budget, not tiny package budget
      },
    }),
    deps: {
      loadLegacyMemories: () => [
        makeMemory({ id: 'm1', content: '用户喜欢喝岩茶。' }),
      ],
      loadMemoryProfile: (_charId, cutoff) => {
        receivedCutoff = cutoff;
        return {
          character_id: CHAR_ID,
          profile_name: '林栖画像',
          relationship_state: '彼此信任的老友关系。',
          recent_story_state: '正在一起整理茶馆老账本。',
          emotional_baseline: '温和克制',
          open_threads: ['周末去山里采茶', '修复祖传紫砂壶', '整理旧信件与长篇回忆录'.repeat(10)],
          user_profile_summary: '偏爱清淡茶香，工作节奏快。',
          pinned_summary: '',
          updated_at: '2026-09-20T00:00:00.000Z',
        };
      },
      tokenCounter: text => Math.ceil(text.length / 4),
      markMemoriesUsed: () => {},
    },
  });

  assert.equal(result.mode, 'full');
  assert.equal(result.profileIncluded, true);
  assert.ok(result.profileTokens > 0);
  assert.equal(receivedCutoff?.cutoff, '2026-10-01T00:00:00.000Z');
  assert.match(result.text, /### 记忆画像/);
  assert.match(result.text, /彼此信任的老友关系/);
  assert.match(result.text, /用户喜欢喝岩茶/);
  assert.doesNotMatch(result.text, /整理旧信件与长篇回忆录/, 'profile_token_budget should trim overflow profile lines');
});

test('full mode does not fail if profile loading throws', async () => {
  const result = await retrieveWorkingMemoryPackage({
    characterId: CHAR_ID,
    queryText: '你好',
    settings: makeSettings({ memory_engine: { chat_injection_mode: 'full' } }),
    deps: {
      loadLegacyMemories: () => [makeMemory({ id: 'm1', content: '用户养了一只黑猫。' })],
      loadMemoryProfile: () => {
        throw new Error('simulated profile DB failure');
      },
      tokenCounter: text => Math.ceil(text.length / 4),
      markMemoriesUsed: () => {},
    },
  });

  assert.equal(result.mode, 'full');
  assert.equal(result.profileIncluded, false);
  assert.equal(result.profileTokens, 0);
  assert.match(result.text, /用户养了一只黑猫/);
});

test('capWorksCatalog prioritizes watching and recently updated works before truncating', () => {
  const entries = [
    {
      id: 'w-old-watched',
      character_id: CHAR_ID,
      work_type: 'movie',
      title: '很久以前看过的老片',
      aliases: [],
      status: 'watched',
      rating: '8',
      progress: '',
      note: '一段很长的旧影评备注'.repeat(6),
      source_memory_ids: [],
      source_msg_ids: [],
      first_seen_at: '2026-01-01T00:00:00.000Z',
      dismissed_at: null,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-02T00:00:00.000Z',
    },
    {
      id: 'w-active-watching',
      character_id: CHAR_ID,
      work_type: 'series',
      title: '正在追的剧',
      aliases: [],
      status: 'watching',
      rating: '',
      progress: '第 5 集',
      note: '',
      source_memory_ids: [],
      source_msg_ids: [],
      first_seen_at: '2026-05-01T00:00:00.000Z',
      dismissed_at: null,
      created_at: '2026-05-01T00:00:00.000Z',
      updated_at: '2026-06-01T00:00:00.000Z',
    },
    {
      id: 'w-recent-want',
      character_id: CHAR_ID,
      work_type: 'book',
      title: '刚加入想读的新书',
      aliases: [],
      status: 'want',
      rating: '',
      progress: '',
      note: '',
      source_memory_ids: [],
      source_msg_ids: [],
      first_seen_at: '2026-10-01T00:00:00.000Z',
      dismissed_at: null,
      created_at: '2026-10-01T00:00:00.000Z',
      updated_at: '2026-10-20T00:00:00.000Z',
    },
  ];

  // Uncapped budget returns byte-for-byte identical renderWorksCatalog output
  const full = capWorksCatalog(entries, 10000);
  assert.equal(full.truncated, false);
  assert.equal(full.count, 3);
  assert.equal(full.text, renderWorksCatalog(entries));

  // Tight budget keeps watching + most recently updated and drops old watched entry
  const watchingAndRecent = renderWorksCatalog([entries[1], entries[2]]);
  const tightBudget = estimateTokens(watchingAndRecent) + 12;
  const capped = capWorksCatalog(entries, tightBudget);
  assert.equal(capped.truncated, true);
  assert.equal(capped.totalCount, 3);
  assert.equal(capped.count, 2);
  assert.ok(capped.tokens <= tightBudget);
  assert.match(capped.text, /正在追的剧/);
  assert.match(capped.text, /刚加入想读的新书/);
  assert.doesNotMatch(capped.text, /很久以前看过的老片/);
});

test('small memory and works set stays in full mode inside system prompt with profile included', async t => {
  const db = seedChatDb(t, {
    mode: 'full',
    profile: {
      relationship_state: '彼此默契的老朋友。',
      recent_story_state: '正在准备秋茶品鉴会。',
    },
    memories: [
      makeMemory({ id: 'm1', content: '用户偏爱凤凰单丛。', importance: 0.9, pinned: 1 }),
      makeMemory({ id: 'm2', content: '用户每周五晚上来茶馆。' }),
    ],
    works: [
      { work_type: 'movie', title: '小森林', status: 'watched', rating: '9', first_seen_at: '2026-09-10T00:00:00.000Z' },
    ],
    history: [
      { id: 'h1', role: 'user', content: '我到了。', created_at: '2026-11-01T10:00:00.000Z' },
      { id: 'h2', role: 'assistant', content: '坐吧，水刚开。', created_at: '2026-11-01T10:01:00.000Z' },
    ],
  });

  const { body, meta } = await runChatOnce(t, db, {
    settings: { context_window: 32768, max_tokens: 2048 },
  });

  const systemContent = body.messages[0].content;
  assert.equal(body.messages[0].role, 'system');
  assert.match(systemContent, /### 记忆画像/);
  assert.match(systemContent, /彼此默契的老朋友/);
  assert.match(systemContent, /用户偏爱凤凰单丛/);
  assert.match(systemContent, /小森林/);
  assert.equal(meta.last_memory_injection.mode, 'full');
  assert.equal(meta.last_memory_injection.profile_included, true);
  assert.ok(meta.last_memory_injection.profile_tokens > 0);
  assert.equal(meta.last_memory_injection.spilled_over, undefined);
  assert.equal(meta.last_works_catalog_injection.count, 1);
  assert.equal(meta.last_works_catalog_injection.truncated, undefined);
});

test('oversized full memories and works spill over to layered packing, cap works, preserve history floor, and keep SQLite mode=full', async t => {
  const bigMemories = Array.from({ length: 30 }, (_, i) => makeMemory({
    id: `big-mem-${i}`,
    content: `长期记忆条目 ${i}：${'关于茶馆往事与旅行见闻的详细记录 '.repeat(14)}`,
    importance: i < 2 ? 0.95 : 0.3,
    pinned: i === 0 ? 1 : 0,
  }));
  const bigWorks = Array.from({ length: 20 }, (_, i) => ({
    work_type: i % 2 === 0 ? 'movie' : 'book',
    title: `作品标题 ${i}`,
    status: i === 0 ? 'watching' : 'watched',
    note: `详细观后感与笔记内容 ${i} `.repeat(6),
    first_seen_at: `2026-09-${String((i % 25) + 1).padStart(2, '0')}T00:00:00.000Z`,
    updated_at: i === 0 ? '2026-11-05T00:00:00.000Z' : `2026-09-${String((i % 25) + 1).padStart(2, '0')}T00:00:00.000Z`,
  }));
  const history = [
    { id: 'h1', role: 'user', content: '第一轮对话：我们聊聊秋天的桂花。', created_at: '2026-11-01T10:00:00.000Z' },
    { id: 'h2', role: 'assistant', content: '今年院子里的桂花开得特别早。', created_at: '2026-11-01T10:01:00.000Z' },
    { id: 'h3', role: 'user', content: '第二轮对话：上次留的龙井还有吗？', created_at: '2026-11-01T10:02:00.000Z' },
    { id: 'h4', role: 'assistant', content: '给你留了半罐，放在最里面。', created_at: '2026-11-01T10:03:00.000Z' },
    { id: 'h5', role: 'user', content: '第三轮对话：今晚外面起风了。', created_at: '2026-11-01T10:04:00.000Z' },
    { id: 'h6', role: 'assistant', content: '那进屋暖和一下，先喝杯热的。', created_at: '2026-11-01T10:05:00.000Z' },
  ];

  const db = seedChatDb(t, {
    mode: 'full',
    profile: {
      relationship_state: '彼此默契的老朋友。',
      recent_story_state: '刚一起收完秋茶。',
    },
    memories: bigMemories,
    works: bigWorks,
    history,
  });

  // Tight context window so combined full memories + works overflow staticContextBudget
  const settings = {
    context_window: 3600,
    max_tokens: 600,
    memory_engine: {
      allow_external_memory_payloads: false,
      profile_token_budget: 200,
    },
  };
  const { body, meta } = await runChatOnce(t, db, { settings, userContent: '今晚外面起风了，喝什么好？' });

  const systemContent = body.messages[0].content;
  const lastUser = body.messages.findLast(m => m.role === 'user');
  const lastUserText = typeof lastUser.content === 'string' ? lastUser.content : '';

  // Spillover moved memories out of system into tail block (memoryIsStable = false)
  assert.doesNotMatch(systemContent, /## 记忆上下文/, 'spilled-over memories must move out of system prompt');
  assert.match(lastUserText, /## 记忆上下文/, 'spilled-over memories must move to tail block');
  assert.match(lastUserText, /### 记忆画像/, 'Character Memory Profile must stay intact during spillover');
  assert.match(lastUserText, /彼此默契的老朋友/);

  // Works catalog was capped and prioritized active watching work
  assert.equal(meta.last_works_catalog_injection.truncated, true);
  assert.equal(meta.last_works_catalog_injection.total_count, 20);
  assert.ok(meta.last_works_catalog_injection.count < 20);
  assert.match(systemContent, /作品标题 0/, 'active watching work must be prioritized');

  // Metadata records spillover status, effective mode, and profile inclusion
  assert.equal(meta.last_memory_injection.mode, 'local');
  assert.equal(meta.last_memory_injection.spilled_over, true);
  assert.equal(meta.last_memory_injection.configured_mode, 'full');
  assert.equal(meta.last_memory_injection.profile_included, true);
  assert.ok(meta.last_memory_injection.profile_tokens > 0);
  assert.ok(meta.last_memory_injection.count < bigMemories.length);

  // History floor protected: multiple recent history turns survived (not collapsed to 1 message!)
  const nonSystemMessages = body.messages.slice(1);
  assert.ok(nonSystemMessages.length >= 5, `expected preserved conversation history, got ${nonSystemMessages.length} messages`);
  assert.ok(nonSystemMessages.some(m => typeof m.content === 'string' && m.content.includes('上次留的龙井还有吗')));

  // Reserved history floor math check
  const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(CHAR_ID);
  const fullSettings = makeSettings(settings);
  const availableBudget = fullSettings.context_window - fullSettings.max_tokens;
  const baseSystemTokens = estimateBaseSystemPromptTokens(character, fullSettings);
  const staticBudget = computeStaticContextBudget(availableBudget, baseSystemTokens);
  assert.ok(
    meta.last_memory_injection.tokens + meta.last_works_catalog_injection.tokens <= staticBudget.staticContextBudget,
    'combined spilled memory + capped works must stay within staticContextBudget',
  );

  // SQLite character setting must NOT be mutated
  const storedMode = db.prepare('SELECT memory_chat_injection_mode FROM characters WHERE id = ?').get(CHAR_ID).memory_chat_injection_mode;
  assert.equal(storedMode, 'full');
});

test('spillover respects allow_external_memory_payloads=false and falls back to local on embedding failure or timeout', async () => {
  const bigMemories = Array.from({ length: 20 }, (_, i) => makeMemory({
    id: `m-${i}`,
    content: `记忆条目 ${i}：${'一段很长的记忆描述内容 '.repeat(12)}`,
    importance: i === 0 ? 0.95 : 0.3,
    pinned: i === 0 ? 1 : 0,
  }));

  // Case 1: allow_external_memory_payloads = false -> never calls embedText or rerank
  let embedCalls = 0;
  let rerankCalls = 0;
  const noExternal = await retrieveWorkingMemoryPackage({
    characterId: CHAR_ID,
    queryText: '测试外发开关',
    settings: makeSettings({
      memory_engine: {
        chat_injection_mode: 'full',
        index_enabled: true,
        embedding_enabled: true,
        embedding_api_base: 'https://embed.test/v1',
        embedding_model: 'text-embedding-3-small',
        reranker_enabled: true,
        reranker_api_base: 'https://rerank.test/v1',
        reranker_model: 'rerank-v1',
        allow_external_memory_payloads: false,
      },
    }),
    fullModeBudget: {
      staticContextBudget: 400,
      worksCatalogTokens: 0,
    },
    deps: {
      loadLegacyMemories: () => bigMemories,
      loadPriorityMemories: () => bigMemories.slice(0, 2),
      localRetrieve: () => bigMemories,
      loadMemoryProfile: () => ({
        character_id: CHAR_ID,
        profile_name: '林栖',
        relationship_state: '老友',
        recent_story_state: '',
        emotional_baseline: '',
        open_threads: [],
        user_profile_summary: '',
        pinned_summary: '',
        updated_at: '2026-09-20T00:00:00.000Z',
      }),
      embedText: async () => { embedCalls += 1; return [1, 0]; },
      rerank: async () => { rerankCalls += 1; return []; },
      markMemoriesUsed: () => {},
    },
  });

  assert.equal(embedCalls, 0);
  assert.equal(rerankCalls, 0);
  assert.equal(noExternal.spilledOverFromFull, true);
  assert.equal(noExternal.mode, 'local');
  assert.equal(noExternal.profileIncluded, true);
  assert.ok(noExternal.tokenCount <= 400);

  // Case 2: embedding enabled & allowed, but embedding throws -> graceful fallback to local
  const embedFailed = await retrieveWorkingMemoryPackage({
    characterId: CHAR_ID,
    queryText: '向量服务宕机回退',
    settings: makeSettings({
      memory_engine: {
        chat_injection_mode: 'full',
        index_enabled: true,
        embedding_enabled: true,
        embedding_api_base: 'https://embed.test/v1',
        embedding_model: 'text-embedding-3-small',
        allow_external_memory_payloads: true,
      },
    }),
    fullModeBudget: {
      staticContextBudget: 400,
      worksCatalogTokens: 0,
    },
    deps: {
      loadLegacyMemories: () => bigMemories,
      loadPriorityMemories: () => bigMemories.slice(0, 2),
      localRetrieve: () => bigMemories,
      loadMemoryProfile: () => null,
      embedText: async () => {
        embedCalls += 1;
        throw new Error('embedding upstream unavailable');
      },
      markMemoriesUsed: () => {},
    },
  });

  assert.equal(embedCalls, 1);
  assert.equal(embedFailed.spilledOverFromFull, true);
  assert.equal(embedFailed.mode, 'local');
  assert.equal(embedFailed.usedFallback, true);
  assert.match(embedFailed.diagnostics.embeddingFailed || '', /unavailable/);
  assert.ok(embedFailed.tokenCount <= 400);
});

test('capping works catalog alone keeps full mode stable when full memories fit remaining budget', async t => {
  const bigWorks = Array.from({ length: 24 }, (_, i) => ({
    work_type: i % 2 === 0 ? 'movie' : 'series',
    title: `超长片单作品 ${i}`,
    status: i === 0 ? 'watching' : 'watched',
    note: `很长的作品评价记录 ${i} `.repeat(8),
    first_seen_at: `2026-09-${String((i % 25) + 1).padStart(2, '0')}T00:00:00.000Z`,
    updated_at: i === 0 ? '2026-11-08T00:00:00.000Z' : `2026-09-${String((i % 25) + 1).padStart(2, '0')}T00:00:00.000Z`,
  }));
  const db = seedChatDb(t, {
    mode: 'full',
    profile: { relationship_state: '常客老友。' },
    memories: [
      makeMemory({ id: 'small-m1', content: '用户喜欢喝热乌龙。', importance: 0.9, pinned: 1 }),
    ],
    works: bigWorks,
    history: [
      { id: 'h1', role: 'user', content: '推荐部电影吧。', created_at: '2026-11-01T10:00:00.000Z' },
    ],
  });

  const { body, meta } = await runChatOnce(t, db, {
    settings: { context_window: 3200, max_tokens: 400 },
  });

  assert.equal(meta.last_memory_injection.mode, 'full');
  assert.equal(meta.last_memory_injection.spilled_over, undefined);
  assert.equal(meta.last_memory_injection.profile_included, true);
  assert.equal(meta.last_works_catalog_injection.truncated, true);
  assert.equal(meta.last_works_catalog_injection.total_count, 24);
  assert.match(body.messages[0].content, /用户喜欢喝热乌龙/, 'full memories must stay in system when works capping resolves overflow');
  assert.match(body.messages[0].content, /超长片单作品 0/);
});

test('historical regeneration under spillover honors memoryCutoff for profile, memories, and works', async t => {
  const history = [
    { id: 'msg-1', role: 'user', content: '九月第一次见面。', created_at: '2026-09-01T10:00:00.000Z' },
    { id: 'msg-2', role: 'assistant', content: '欢迎光临茶馆。', created_at: '2026-09-01T10:01:00.000Z' },
    { id: 'msg-3', role: 'user', content: '十月再来喝茶。', created_at: '2026-10-15T10:00:00.000Z' },
    { id: 'msg-4', role: 'assistant', content: '今天泡了新茶。', created_at: '2026-10-15T10:01:00.000Z' },
  ];

  const pastMemories = Array.from({ length: 18 }, (_, i) => makeMemory({
    id: `past-${i}`,
    content: `九月早期记忆 ${i}：${'九月发生的茶馆日常记录 '.repeat(12)}`,
    created_at: '2026-08-20T00:00:00.000Z',
    updated_at: '2026-08-20T00:00:00.000Z',
  }));
  const futureMemory = makeMemory({
    id: 'future-secret',
    content: '未来秘密：十月才发生的关键事件，绝对不能泄露到九月回复里。',
    importance: 0.99,
    pinned: 1,
    created_at: '2026-10-10T00:00:00.000Z',
    updated_at: '2026-10-10T00:00:00.000Z',
  });

  const db = seedChatDb(t, {
    mode: 'full',
    memories: [...pastMemories, futureMemory],
    works: [
      { work_type: 'movie', title: '九月前看过的电影', status: 'watched', first_seen_at: '2026-08-15T00:00:00.000Z' },
      { work_type: 'series', title: '十月才看的未来剧集', status: 'watching', first_seen_at: '2026-10-12T00:00:00.000Z' },
    ],
    history,
  });

  // Save two profile versions: one before msg-2, one after msg-2
  saveProfileVersion(db, {
    relationship_state: '九月初识状态。',
  }, '2026-08-25T00:00:00.000Z', 'past-version');
  saveProfileVersion(db, {
    relationship_state: '十月未来画像状态_不可泄露。',
  }, '2026-10-12T00:00:00.000Z', 'future-version');

  const { body, meta } = await runChatOnce(t, db, {
    userContent: '',
    settings: {
      context_window: 2600,
      max_tokens: 400,
      memory_engine: { allow_external_memory_payloads: false, profile_token_budget: 200 },
    },
    options: { regenerateAssistantId: 'msg-2', skipUserInsert: true },
  });

  const serialized = JSON.stringify(body);
  assert.equal(meta.last_memory_injection.spilled_over, true);
  assert.match(serialized, /九月初识状态/, 'historical profile version should be used');
  assert.doesNotMatch(serialized, /十月未来画像状态_不可泄露/, 'future profile version must not leak');
  assert.doesNotMatch(serialized, /未来秘密/, 'future memory must not leak even when pinned');
  assert.match(serialized, /九月前看过的电影/);
  assert.doesNotMatch(serialized, /十月才看的未来剧集/, 'future work must not leak');
});
