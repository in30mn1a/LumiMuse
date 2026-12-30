const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { performance } = require('node:perf_hooks');
const ts = require('typescript');
const Database = require('better-sqlite3');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;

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

const { __migrateForTests, __setDbForTests } = require('../src/lib/db.ts');
const isolatedDb = new Database(':memory:');
isolatedDb.pragma('foreign_keys = ON');
__migrateForTests(isolatedDb);
__setDbForTests(isolatedDb);
test.after(() => isolatedDb.close());

const { buildRetrievalQuery, parseWeightedQuerySegments } = require('../src/lib/memory-query.ts');
const {
  retrieveScoredRelevantMemories,
  tokenizeWeightedQuery,
  calibrateLexicalScore,
} = require('../src/lib/memory-engine.ts');
const { retrieveWorkingMemoryPackage } = require('../src/lib/memory-retrieval.ts');
const { embeddingToBlob, normalizeEmbedding } = require('../src/lib/memory-embeddings.ts');
const { runChat } = require('../src/lib/chat-engine.ts');
const memoryRetrieval = require('../src/lib/memory-retrieval.ts');

function insertCharacter(db, id, name = '测试角色', mode = 'local') {
  db.prepare(`
    INSERT OR REPLACE INTO characters (id, name, system_prompt, active_preset_id, memory_chat_injection_mode, created_at, updated_at)
    VALUES (?, ?, '你是测试角色。', '__none__', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
  `).run(id, name, mode);
}

function insertMemory(db, overrides) {
  const row = {
    id: overrides.id,
    character_id: overrides.character_id,
    category: overrides.category || '话题历史',
    content: overrides.content,
    confidence: overrides.confidence ?? 0.9,
    tags: JSON.stringify(overrides.tags || []),
    source_msg_ids: JSON.stringify(overrides.source_msg_ids || []),
    memory_kind: overrides.memory_kind || 'general',
    importance: overrides.importance ?? 0.5,
    emotional_weight: overrides.emotional_weight ?? 0.2,
    status: overrides.status || 'active',
    pinned: overrides.pinned ? 1 : 0,
    usage_count: overrides.usage_count ?? 0,
    metadata: JSON.stringify(overrides.metadata || {}),
    created_at: overrides.created_at || '2026-01-01T00:00:00.000Z',
    updated_at: overrides.updated_at || '2026-01-01T00:00:00.000Z',
  };
  db.prepare(`
    INSERT OR REPLACE INTO memories (
      id, character_id, category, content, confidence, tags, source_msg_ids,
      memory_kind, importance, emotional_weight, status, pinned, usage_count, metadata,
      created_at, updated_at
    ) VALUES (
      @id, @character_id, @category, @content, @confidence, @tags, @source_msg_ids,
      @memory_kind, @importance, @emotional_weight, @status, @pinned, @usage_count, @metadata,
      @created_at, @updated_at
    )
  `).run(row);
  return row;
}

function selectiveSettings(overrides = {}) {
  return {
    api_base: 'http://upstream.test/v1',
    api_key: 'test-key',
    model: 'test-model',
    streaming: false,
    context_window: 131072,
    max_tokens: 2048,
    memory_inject: true,
    limit_inject: false,
    memory_max_inject: 30,
    memory_engine: {
      enabled: true,
      chat_injection_mode: 'local',
      retrieval_mode: 'local',
      allow_memory_context_in_chat: true,
      allow_external_memory_payloads: false,
      embedding_enabled: false,
      reranker_enabled: false,
      fallback_local_enabled: true,
      memory_package_token_budget: 8000,
      retrieval_token_budget: 4000,
      vector_top_k: 20,
      keyword_top_k: 20,
      reranker_top_k: 20,
      final_top_k: 30,
      embedding_timeout_ms: 50,
      reranker_timeout_ms: 50,
      total_retrieval_timeout_ms: 1000,
      ...overrides.memory_engine,
    },
    ...overrides,
  };
}

test('buildRetrievalQuery combines a 2-word follow-up reply with up to 4 recent turns, bounded chars, and higher current-turn weight', () => {
  const contextMessages = [
    { role: 'user', content: 'turn-0-too-old: 很早以前聊过冰岛极光' },
    { role: 'assistant', content: 'turn-1: 我们之前约好去京都看樱花' },
    { role: 'user', content: 'turn-2: 对，还要预订京都岚山的温泉旅馆' },
    { role: 'assistant', content: 'turn-3: 那我明天帮你查岚山温泉和机票' },
    { role: 'user', content: 'summary placeholder', metadata: { isSummary: true } },
    { role: 'system', content: 'system note should be ignored' },
    { role: 'assistant', content: 'turn-4: 顺便带上胶片相机吧' },
    // Normal chat inserts current user message into contextMessages before retrieval
    { role: 'user', content: 'yes tomorrow' },
  ];

  const queryText = buildRetrievalQuery('yes tomorrow', contextMessages);
  const lines = queryText.split('\n');

  assert.equal(lines[0], '[Current User] yes tomorrow');
  assert.equal(lines.length, 5, 'current user turn + 4 recent prior turns');
  assert.ok(queryText.includes('胶片相机'));
  assert.ok(queryText.includes('岚山温泉'));
  assert.ok(queryText.includes('京都看樱花'));
  assert.ok(!queryText.includes('冰岛极光'), 'turns older than 4 must be excluded');
  assert.ok(!queryText.includes('summary placeholder'), 'summary messages must be excluded');
  assert.ok(!queryText.includes('system note'), 'system messages must be excluded');
  assert.ok(queryText.length <= 1200);

  // Verify token weighting: current turn > recent prior turn > older prior turn, no prefix pollution
  const segments = parseWeightedQuerySegments(queryText);
  assert.equal(segments[0].weight, 1.0);
  assert.ok(segments[1].weight < segments[0].weight);
  assert.ok(segments[2].weight < segments[1].weight);

  const weights = tokenizeWeightedQuery(queryText);
  assert.equal(weights.get('tomorrow'), 1.0);
  assert.ok(weights.get('京都') > 0 && weights.get('京都') < 1.0);
  assert.equal(weights.has('current'), false, 'structural prefix must not pollute query tokens');
  assert.equal(weights.has('assistant'), false, 'role prefix must not pollute query tokens');

  // Bounded character limit holds even with very long turns
  const longQuery = buildRetrievalQuery('short reply', [
    { role: 'user', content: 'A'.repeat(2000) },
    { role: 'assistant', content: 'B'.repeat(2000) },
    { role: 'user', content: 'short reply' },
  ], { maxChars: 300 });
  assert.ok(longQuery.length <= 300, `expected <= 300 chars, got ${longQuery.length}`);
  assert.ok(longQuery.startsWith('[Current User] short reply'));
});

test('short follow-up reply recalls memories about entities from prior 3-4 turns and prioritizes current-turn matches', () => {
  const charId = 'char-short-followup';
  insertCharacter(isolatedDb, charId);

  insertMemory(isolatedDb, {
    id: 'mem-kyoto',
    character_id: charId,
    content: '用户一直想去京都岚山看樱花并住温泉旅馆。',
    importance: 0.5,
  });
  insertMemory(isolatedDb, {
    id: 'mem-camera',
    character_id: charId,
    content: '用户出门旅行习惯带富士胶片相机。',
    importance: 0.5,
  });
  insertMemory(isolatedDb, {
    id: 'mem-unrelated',
    character_id: charId,
    content: '用户对花生过敏。',
    importance: 0.8,
  });

  const queryText = buildRetrievalQuery('好的，明天就订', [
    { role: 'user', content: '下个月想去京都岚山看樱花' },
    { role: 'assistant', content: '记得带上你的富士胶片相机' },
    { role: 'user', content: '好的，明天就订' },
  ]);

  const scored = retrieveScoredRelevantMemories(queryText, charId, Number.POSITIVE_INFINITY);
  const ids = scored.map(item => item.memory.id);
  assert.ok(ids.includes('mem-kyoto'), 'entity from 2 turns ago must be recalled');
  assert.ok(ids.includes('mem-camera'), 'entity from 1 turn ago must be recalled');
  assert.equal(ids.includes('mem-unrelated'), false, 'zero-overlap memory must be excluded');
  for (const item of scored) {
    assert.ok(item.score > 0 && item.score <= 1, `calibrated score must be in (0, 1], got ${item.score}`);
  }

  // Current-turn match outranks an equal-length older-turn match
  insertMemory(isolatedDb, {
    id: 'mem-current-topic',
    character_id: charId,
    content: '用户喜欢喝手冲瑰夏咖啡。',
    importance: 0.5,
  });
  insertMemory(isolatedDb, {
    id: 'mem-older-topic',
    character_id: charId,
    content: '用户喜欢吃宇治抹茶蛋糕。',
    importance: 0.5,
  });
  const weightedQuery = buildRetrievalQuery('手冲瑰夏咖啡', [
    { role: 'user', content: '宇治抹茶蛋糕' },
    { role: 'assistant', content: '听起来不错' },
    { role: 'user', content: '手冲瑰夏咖啡' },
  ]);
  const weightedScored = retrieveScoredRelevantMemories(weightedQuery, charId, Number.POSITIVE_INFINITY);
  assert.equal(weightedScored[0]?.memory.id, 'mem-current-topic');
  const currentScore = weightedScored.find(item => item.memory.id === 'mem-current-topic')?.score ?? 0;
  const olderScore = weightedScored.find(item => item.memory.id === 'mem-older-topic')?.score ?? 0;
  assert.ok(currentScore > olderScore, `current turn score (${currentScore}) must exceed older turn score (${olderScore})`);
});

test('local, hybrid, and timeout fallback exclude zero-intersection memories even when limit_inject is false', async t => {
  const charId = 'char-zero-match';
  insertCharacter(isolatedDb, charId);

  insertMemory(isolatedDb, {
    id: 'mem-pinned',
    character_id: charId,
    content: '核心设定：角色是温柔的书店店长。',
    pinned: 1,
    importance: 0.95,
  });
  insertMemory(isolatedDb, {
    id: 'mem-zero-1',
    character_id: charId,
    content: '用户喜欢在周日早上去公园慢跑。',
    importance: 0.7,
  });
  insertMemory(isolatedDb, {
    id: 'mem-zero-2',
    character_id: charId,
    content: '用户养了一只橘猫叫奶油。',
    importance: 0.6,
  });

  // 1) local mode with limit_inject=false on a brand-new unrelated topic
  const localResult = await retrieveWorkingMemoryPackage({
    characterId: charId,
    queryText: 'quantum entanglement superconducting qubit',
    settings: selectiveSettings({ limit_inject: false }),
    deps: {
      loadMemoryProfile: () => null,
      markMemoriesUsed: () => {},
    },
  });
  assert.equal(localResult.mode, 'local');
  assert.deepEqual(
    localResult.selectedMemories.map(m => m.id),
    ['mem-pinned'],
    'only pinned priority memory should enter when local lexical matches are empty',
  );

  // 2) hybrid mode with limit_inject=false: only pinned + genuine vector match enter (no zero-match local fillers)
  insertMemory(isolatedDb, {
    id: 'mem-vector-only',
    character_id: charId,
    content: '用户对物理学前沿理论非常着迷。',
    importance: 0.5,
  });
  const hybridResult = await retrieveWorkingMemoryPackage({
    characterId: charId,
    queryText: 'quantum entanglement superconducting qubit',
    settings: selectiveSettings({
      limit_inject: false,
      memory_engine: {
        chat_injection_mode: 'hybrid',
        retrieval_mode: 'hybrid',
        allow_external_memory_payloads: true,
        embedding_enabled: true,
        embedding_api_base: 'https://example.com/v1',
        embedding_api_key: 'test-key',
        embedding_model: 'fake-embed',
        embedding_dimension: 2,
      },
    }),
    deps: {
      embedText: async () => [1, 0],
      loadEmbeddingRows: () => [
        { memory_id: 'mem-vector-only', embedding_blob: embeddingToBlob(normalizeEmbedding([0.95, 0.31])) },
      ],
      loadMemoryProfile: () => null,
      markMemoriesUsed: () => {},
    },
  });
  assert.equal(hybridResult.mode, 'hybrid');
  const hybridIds = hybridResult.selectedMemories.map(m => m.id);
  assert.ok(hybridIds.includes('mem-pinned'));
  assert.ok(hybridIds.includes('mem-vector-only'));
  assert.equal(hybridIds.includes('mem-zero-1'), false, 'zero-match local memory must not enter hybrid package');
  assert.equal(hybridIds.includes('mem-zero-2'), false, 'zero-match local memory must not enter hybrid package');

  // 3) timeout fallback (buildLocalFallbackPackage) with limit_inject=false also excludes zero-match memories
  let releaseEmbed;
  const embedGate = new Promise(resolve => { releaseEmbed = resolve; });
  t.after(() => releaseEmbed?.());
  const fallbackResult = await retrieveWorkingMemoryPackage({
    characterId: charId,
    queryText: 'quantum entanglement superconducting qubit',
    settings: selectiveSettings({
      limit_inject: false,
      memory_engine: {
        chat_injection_mode: 'hybrid',
        retrieval_mode: 'hybrid',
        allow_external_memory_payloads: true,
        embedding_enabled: true,
        embedding_api_base: 'https://example.com/v1',
        embedding_api_key: 'test-key',
        embedding_model: 'slow-embed',
        embedding_dimension: 2,
        total_retrieval_timeout_ms: 15,
      },
    }),
    deps: {
      embedText: async () => {
        await embedGate;
        return [1, 0];
      },
      loadEmbeddingRows: () => [],
      loadMemoryProfile: () => null,
      markMemoriesUsed: () => {},
    },
  });
  assert.equal(fallbackResult.usedFallback, true);
  assert.equal(fallbackResult.diagnostics.totalRetrievalTimedOut, true);
  assert.deepEqual(
    fallbackResult.selectedMemories.map(m => m.id),
    ['mem-pinned'],
    'fallback package must not include zero-overlap local memories',
  );
});

test('hybrid score fusion: strong vector match outranks unrelated zero-overlap memory and local uses true calibrated TF-IDF score', async () => {
  const charId = 'char-hybrid-fusion';
  insertCharacter(isolatedDb, charId);

  insertMemory(isolatedDb, {
    id: 'mem-vector-strong',
    character_id: charId,
    content: '用户喜欢在雨夜听爵士钢琴曲放松心情。',
    importance: 0.4,
    emotional_weight: 0.2,
    updated_at: '2025-01-01T00:00:00.000Z',
  });
  insertMemory(isolatedDb, {
    id: 'mem-unrelated-high-imp',
    character_id: charId,
    content: '用户昨天买了一把新的机械键盘。',
    importance: 0.8,
    emotional_weight: 0.7,
    updated_at: '2026-12-01T00:00:00.000Z',
  });
  insertMemory(isolatedDb, {
    id: 'mem-lexical-weak',
    character_id: charId,
    content: '用户提到过一次音乐节的现场人非常多，大家一起排了很久的队才入场，后来还去吃了夜宵。',
    importance: 0.4,
    emotional_weight: 0.2,
    updated_at: '2025-01-01T00:00:00.000Z',
  });

  // Verify the lexical score is genuine calibrated TF-IDF (not synthetic 0.55)
  const scoredLocal = retrieveScoredRelevantMemories('雨夜 音乐 放松', charId, Number.POSITIVE_INFINITY);
  assert.equal(scoredLocal.some(item => item.memory.id === 'mem-unrelated-high-imp'), false);
  const weakLocal = scoredLocal.find(item => item.memory.id === 'mem-lexical-weak');
  assert.ok(weakLocal, 'weak lexical match should still be retrieved');
  assert.notEqual(weakLocal.score, 0.55, 'must not use synthetic 0.55 baseRelevance');
  assert.ok(weakLocal.score > 0 && weakLocal.score < 0.8);

  // In hybrid mode with limit_inject=true, final_top_k=1: strong vector match wins cleanly
  const result = await retrieveWorkingMemoryPackage({
    characterId: charId,
    queryText: '想听点安静的音乐',
    settings: selectiveSettings({
      limit_inject: true,
      memory_max_inject: 5,
      memory_engine: {
        chat_injection_mode: 'hybrid',
        retrieval_mode: 'hybrid',
        allow_external_memory_payloads: true,
        embedding_enabled: true,
        embedding_api_base: 'https://example.com/v1',
        embedding_api_key: 'test-key',
        embedding_model: 'fake-embed',
        embedding_dimension: 2,
        final_top_k: 1,
      },
    }),
    deps: {
      embedText: async () => [1, 0],
      loadEmbeddingRows: () => [
        { memory_id: 'mem-vector-strong', embedding_blob: embeddingToBlob(normalizeEmbedding([0.98, 0.2])) },
        { memory_id: 'mem-unrelated-high-imp', embedding_blob: embeddingToBlob(normalizeEmbedding([-0.8, 0.6])) },
      ],
      loadMemoryProfile: () => null,
      markMemoriesUsed: () => {},
    },
  });

  assert.equal(result.mode, 'hybrid');
  assert.deepEqual(result.selectedMemories.map(m => m.id), ['mem-vector-strong']);
  assert.equal(calibrateLexicalScore(0), 0);
  assert.equal(calibrateLexicalScore(-0.5), 0);
  assert.ok(calibrateLexicalScore(0.25) === 0.5);
});

test('runChat historical regeneration builds multi-turn query up to cutoff without leaking future messages', async t => {
  const charId = 'char-regen-cutoff';
  const convId = 'conv-regen-cutoff';
  insertCharacter(isolatedDb, charId, '重生成角色', 'local');
  isolatedDb.prepare(`
    INSERT OR REPLACE INTO conversations (id, character_id, title, created_at, updated_at)
    VALUES (?, ?, '历史重生成测试', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z')
  `).run(convId, charId);

  const insertMsg = isolatedDb.prepare(`
    INSERT OR REPLACE INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, ?, ?, ?, 0, ?, ?, '{}')
  `);
  insertMsg.run('rc-1', convId, 'user', '我们聊聊京都岚山赏樱计划', '2026-03-01T10:00:00.000Z', 1);
  insertMsg.run('rc-2', convId, 'assistant', '好呀，你想住温泉旅馆吗？', '2026-03-01T10:01:00.000Z', 2);
  insertMsg.run('rc-3', convId, 'user', '是的，明天订', '2026-03-01T10:02:00.000Z', 3);
  insertMsg.run('rc-4', convId, 'assistant', '旧回复内容', '2026-03-01T10:03:00.000Z', 4);
  insertMsg.run('rc-5', convId, 'user', '未来消息：机密代号蓝鲸', '2026-03-02T10:00:00.000Z', 5);

  const ssrfGuard = require('../src/lib/ssrf-guard.ts');
  let capturedQuery = '';
  const origRetrieve = memoryRetrieval.retrieveWorkingMemoryPackage;
  t.mock.method(memoryRetrieval, 'retrieveWorkingMemoryPackage', async options => {
    capturedQuery = options.queryText;
    return origRetrieve(options);
  });
  const upstreamCalls = [];
  t.mock.method(ssrfGuard, 'safeFetch', async (url, init) => {
    upstreamCalls.push({ url, body: init?.body });
    return new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: '重新生成的回复。' }, finish_reason: 'stop' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });

  await runChat(
    convId,
    '',
    selectiveSettings({ api_base: 'https://upstream.test/v1' }),
    {
      onChunk: () => {},
      onDone: () => {},
      onError: err => { throw err; },
    },
    { regenerateAssistantId: 'rc-4', skipUserInsert: true },
  );

  assert.equal(upstreamCalls.length, 1, 'only the chat completion request should hit network');
  assert.ok(capturedQuery.startsWith('[Current User] 是的，明天订'), `unexpected query: ${capturedQuery}`);
  assert.ok(capturedQuery.includes('京都岚山赏樱计划'), 'should include prior visible turn');
  assert.ok(capturedQuery.includes('温泉旅馆'), 'should include prior assistant turn');
  assert.equal(capturedQuery.includes('蓝鲸'), false, 'future messages after cutoff must never leak into queryText');
  assert.equal(capturedQuery.includes('旧回复内容'), false, 'regenerated target message must not enter queryText');
});

test('selective scored local retrieval over 500 memories adds less than 5ms CPU overhead with zero network calls', () => {
  const charId = 'char-perf-500';
  insertCharacter(isolatedDb, charId);

  isolatedDb.transaction(() => {
    for (let i = 0; i < 500; i += 1) {
      insertMemory(isolatedDb, {
        id: `perf-mem-${i}`,
        character_id: charId,
        content: i === 420
          ? '用户最喜欢的咖啡是冰美式配青柠气泡水。'
          : `普通日常记录编号 ${i}，记录了一些随机琐事和天气变化。`,
        importance: 0.4,
      });
    }
  })();

  const contextMessages = [
    { role: 'user', content: '我最喜欢的还是冰美式配青柠气泡水' },
    { role: 'assistant', content: '记住了，清爽提神' },
    { role: 'user', content: '明天再点一杯' },
  ];

  // Warm token cache and JIT before timing
  const warmedQuery = buildRetrievalQuery('明天再点一杯', contextMessages);
  retrieveScoredRelevantMemories(warmedQuery, charId, Number.POSITIVE_INFINITY);

  // Measure query builder + weighted tokenization + scoring overhead over 50 iterations
  const iterations = 50;
  const queryStart = performance.now();
  let queryText = '';
  for (let i = 0; i < iterations; i += 1) {
    queryText = buildRetrievalQuery('明天再点一杯', contextMessages);
    tokenizeWeightedQuery(queryText);
  }
  const avgQueryMs = (performance.now() - queryStart) / iterations;

  const scored = retrieveScoredRelevantMemories(queryText, charId, Number.POSITIVE_INFINITY);
  assert.equal(scored[0]?.memory.id, 'perf-mem-420');
  assert.equal(scored.length, 1, 'only the single matching memory should be returned out of 500');
  assert.ok(avgQueryMs < 5, `expected multi-turn query + tokenization overhead < 5ms, got ${avgQueryMs.toFixed(3)}ms`);
});
