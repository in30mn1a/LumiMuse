const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { installMemoryOnlyTestGuard } = require('./helpers/memory-only-test-guard.cjs');

installMemoryOnlyTestGuard(test);

const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');
registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

const { __migrateForTests, __setDbForTests } = require('../src/lib/db.ts');
const { loadSettings } = require('../src/lib/settings.ts');
const memoryRetrieval = require('../src/lib/memory-retrieval.ts');
const memoryEngine = require('../src/lib/memory-engine.ts');
const ssrfGuard = require('../src/lib/ssrf-guard.ts');
const { runChat } = require('../src/lib/chat-engine.ts');

const CHAR_ID = 'char-snap';
const CONV_ID = 'conv-snap';

function seedDb(t, { mode = 'local', memories = [] } = {}) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  __migrateForTests(db);
  __setDbForTests(db);
  t.after(() => db.close());

  db.prepare(`
    INSERT INTO characters (id, name, basic_info, personality, memory_chat_injection_mode, created_at, updated_at)
    VALUES (?, '星野澪', '旧书店店主', '安静、细心', ?, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')
  `).run(CHAR_ID, mode);
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at)
    VALUES (?, ?, '快照测试', '2026-10-01T10:00:00.000Z', '2026-10-01T10:00:00.000Z')
  `).run(CONV_ID, CHAR_ID);

  const insertMemory = db.prepare(`
    INSERT INTO memories (id, character_id, category, content, memory_kind, importance, pinned, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'active', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')
  `);
  for (const m of memories) {
    insertMemory.run(
      m.id,
      CHAR_ID,
      m.category || '偏好习惯',
      m.content,
      m.memory_kind || 'user_preference',
      m.importance ?? 0.6,
      m.pinned ? 1 : 0,
    );
  }
  return db;
}

function mockLlm(t, reply = '好的，我记住了。') {
  t.mock.method(ssrfGuard, 'safeFetch', async () => new Response(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
}

function readLatestAssistantMeta(db) {
  const row = db.prepare("SELECT id, metadata FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY seq DESC LIMIT 1")
    .get(CONV_ID);
  assert.ok(row, 'expected assistant message');
  return { id: row.id, meta: JSON.parse(row.metadata) };
}

test('retrieveWorkingMemoryPackage returns selectedMemoryMeta with id, category, pinned, layer, score, and source', async (t) => {
  seedDb(t, {
    mode: 'local',
    memories: [
      { id: 'mem-pin', category: '基本档案', content: '用户叫林深，在海边开咖啡馆', memory_kind: 'user_fact', importance: 0.95, pinned: true },
      { id: 'mem-promise', category: '约定承诺', content: '答应周末一起去听音乐会', memory_kind: 'character_promise', importance: 0.8, pinned: false },
      { id: 'mem-pref', category: '偏好习惯', content: '用户喜欢手冲浅烘咖啡', memory_kind: 'user_preference', importance: 0.6, pinned: false },
    ],
  });

  const settings = {
    ...loadSettings(),
    memory_inject: true,
    limit_inject: true,
    memory_engine: {
      ...loadSettings().memory_engine,
      chat_injection_mode: 'local',
      retrieval_mode: 'local',
      embedding_enabled: false,
    },
  };

  const pkg = await memoryRetrieval.retrieveWorkingMemoryPackage({
    characterId: CHAR_ID,
    queryText: '周末喝咖啡听音乐会',
    settings,
  });

  assert.ok(Array.isArray(pkg.selectedMemoryMeta));
  assert.equal(pkg.selectedMemoryMeta.length, pkg.selectedMemories.length);
  const byId = new Map(pkg.selectedMemoryMeta.map(m => [m.id, m]));
  assert.equal(byId.get('mem-pin')?.layer, 'fixed');
  assert.equal(byId.get('mem-pin')?.pinned, true);
  assert.equal(byId.get('mem-pin')?.source, 'priority');
  assert.equal(typeof byId.get('mem-pin')?.score, 'number');

  assert.equal(byId.get('mem-promise')?.layer, 'promises');
  assert.equal(byId.get('mem-promise')?.pinned, false);
  assert.equal(byId.get('mem-pref')?.layer, 'user_context');
  assert.equal(byId.get('mem-pref')?.category, '偏好习惯');
});

test('runChat persists bounded recalled memory snapshots (120-char snippet, 30-item cap) while preserving full count', async (t) => {
  const longContent = `用户最喜欢的旅行回忆：${'海风与星光'.repeat(40)}`;
  const memories = Array.from({ length: 35 }, (_, idx) => ({
    id: `mem-${String(idx + 1).padStart(2, '0')}`,
    category: '偏好习惯',
    content: idx === 0 ? longContent : `记忆条目 ${idx + 1}`,
    memory_kind: idx === 0 ? 'user_preference' : 'general',
    importance: idx === 0 ? 0.95 : 0.5,
    pinned: idx === 0,
  }));
  const db = seedDb(t, { mode: 'full', memories });
  mockLlm(t);

  const errors = [];
  await runChat(CONV_ID, '聊聊旅行吧', {
    ...loadSettings(),
    api_base: 'https://example.test/v1',
    api_key: 'test-key',
    model: 'test-model',
    streaming: false,
    memory_inject: true,
    limit_inject: false,
  }, {
    onChunk() {},
    onDone() {},
    onError(err) { errors.push(err); },
  });

  assert.deepEqual(errors, []);
  const { meta } = readLatestAssistantMeta(db);
  const inj = meta.last_memory_injection;
  assert.ok(inj);
  assert.equal(inj.count, 35);
  assert.equal(inj.mode, 'full');
  assert.ok(Array.isArray(inj.items));
  assert.equal(inj.items.length, 30);
  const first = inj.items[0];
  assert.equal(first.id, 'mem-01');
  assert.equal(first.layer, 'fixed');
  assert.equal(first.pinned, true);
  assert.ok(Array.from(first.snippet).length <= 120, `expected snippet <= 120 chars, got ${Array.from(first.snippet).length}`);
  assert.ok(first.snippet.endsWith('…'));
});

test('runChat persists diagnostics & used_fallback on degraded retrieval, legacy-fallback, and failed paths', async (t) => {
  const db = seedDb(t, {
    mode: 'local',
    memories: [
      { id: 'mem-1', category: '偏好习惯', content: '喜欢喝热茶', memory_kind: 'user_preference', importance: 0.7, pinned: false },
    ],
  });
  mockLlm(t);

  // 1) Degraded workingMemoryPackage with embeddingFailed & rerankerFailed
  t.mock.method(memoryRetrieval, 'retrieveWorkingMemoryPackage', async () => ({
    text: '## 记忆\n- 喜欢喝热茶',
    selectedMemories: [{
      id: 'mem-1',
      character_id: CHAR_ID,
      category: '偏好习惯',
      content: '喜欢喝热茶',
      memory_kind: 'user_preference',
      importance: 0.7,
      emotional_weight: 0.5,
      confidence: 0.9,
      status: 'active',
      pinned: false,
      tags: [],
      usage_count: 0,
      last_used_at: null,
      source_msg_ids: [],
      created_at: '2026-09-01T00:00:00.000Z',
      updated_at: '2026-09-01T00:00:00.000Z',
    }],
    selectedMemoryMeta: [{
      id: 'mem-1',
      category: '偏好习惯',
      pinned: false,
      layer: 'user_context',
      score: 0.742,
      source: 'local',
    }],
    tokenCount: 42,
    mode: 'local',
    usedFallback: true,
    diagnostics: {
      embeddingFailed: 'embedding 503',
      rerankerFailed: 'reranker timeout',
      candidateCount: 1,
    },
  }));

  await runChat(CONV_ID, '泡茶吗', {
    ...loadSettings(),
    api_base: 'https://example.test/v1',
    api_key: 'test-key',
    model: 'test-model',
    streaming: false,
    memory_inject: true,
  }, { onChunk() {}, onDone() {}, onError(e) { throw e; } });

  let { meta } = readLatestAssistantMeta(db);
  assert.equal(meta.last_memory_injection.used_fallback, true);
  assert.equal(meta.last_memory_injection.diagnostics.embeddingFailed, 'embedding 503');
  assert.equal(meta.last_memory_injection.diagnostics.rerankerFailed, 'reranker timeout');
  assert.equal(meta.last_memory_injection.diagnostics.candidateCount, 1);
  assert.equal(meta.last_memory_injection.items.length, 1);
  assert.equal(meta.last_memory_injection.items[0].score, 0.742);

  // 2) legacy-fallback path when retrieveWorkingMemoryPackage throws
  t.mock.method(memoryRetrieval, 'retrieveWorkingMemoryPackage', async () => {
    throw new Error('boom');
  });
  await runChat(CONV_ID, '再来一杯热茶', {
    ...loadSettings(),
    api_base: 'https://example.test/v1',
    api_key: 'test-key',
    model: 'test-model',
    streaming: false,
    memory_inject: true,
  }, { onChunk() {}, onDone() {}, onError(e) { throw e; } });

  ({ meta } = readLatestAssistantMeta(db));
  assert.equal(meta.last_memory_injection.mode, 'legacy-fallback');
  assert.equal(meta.last_memory_injection.used_fallback, true);
  assert.ok(Array.isArray(meta.last_memory_injection.items));
  assert.equal(meta.last_memory_injection.items.length, 1);
  assert.equal(meta.last_memory_injection.items[0].id, 'mem-1');
  assert.equal(meta.last_memory_injection.items[0].source, 'local');

  // 3) failed path when both throw
  t.mock.method(memoryEngine, 'retrieveRelevantMemories', () => {
    throw new Error('legacy boom');
  });
  await runChat(CONV_ID, '第三杯', {
    ...loadSettings(),
    api_base: 'https://example.test/v1',
    api_key: 'test-key',
    model: 'test-model',
    streaming: false,
    memory_inject: true,
  }, { onChunk() {}, onDone() {}, onError(e) { throw e; } });

  ({ meta } = readLatestAssistantMeta(db));
  assert.equal(meta.last_memory_injection.mode, 'failed');
  assert.equal(meta.last_memory_injection.used_fallback, true);
  assert.deepEqual(meta.last_memory_injection.items, []);
});

test('runChat clears stale last_memory_injection during regeneration when memory_inject is disabled', async (t) => {
  const db = seedDb(t, {
    mode: 'full',
    memories: [
      { id: 'mem-a', category: '偏好习惯', content: '喜欢下雨天看书', memory_kind: 'user_preference', importance: 0.7, pinned: false },
    ],
  });
  mockLlm(t, '第一版回复');

  await runChat(CONV_ID, '今天下雨了', {
    ...loadSettings(),
    api_base: 'https://example.test/v1',
    api_key: 'test-key',
    model: 'test-model',
    streaming: false,
    memory_inject: true,
  }, { onChunk() {}, onDone() {}, onError(e) { throw e; } });

  const first = readLatestAssistantMeta(db);
  assert.equal(first.meta.last_memory_injection.count, 1);
  assert.equal(first.meta.last_memory_injection.items.length, 1);

  mockLlm(t, '第二版回复（关闭记忆）');
  await runChat(CONV_ID, '', {
    ...loadSettings(),
    api_base: 'https://example.test/v1',
    api_key: 'test-key',
    model: 'test-model',
    streaming: false,
    memory_inject: false,
  }, { onChunk() {}, onDone() {}, onError(e) { throw e; } }, {
    skipUserInsert: true,
    regenerateAssistantId: first.id,
  });

  const second = readLatestAssistantMeta(db);
  assert.equal(second.id, first.id);
  assert.equal(second.meta.last_memory_injection, undefined);
});
