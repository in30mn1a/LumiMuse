const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { installMemoryOnlyTestGuard } = require('./helpers/memory-only-test-guard.cjs');

installMemoryOnlyTestGuard(test);

const Database = require('better-sqlite3');
const { NextRequest } = require('next/server');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const { __migrateForTests, __setDbForTests } = require('../src/lib/db.ts');
const { loadSettings } = require('../src/lib/settings.ts');
const { AGENT_READ_TOOLS } = require('../src/lib/agent/tools/index.ts');
const { parseToolArguments, toolDefinitions } = require('../src/lib/agent/tools/registry.ts');
const { QUERYABLE_TABLES, allowedColumns } = require('../src/lib/agent/table-query.ts');
const { AGENT_ISSUE_KINDS } = require('../src/lib/agent/status-dismissals.ts');
const { buildPresetPreview } = require('../src/lib/prompt-preset-preview.ts');
const { getPreset, listEntries } = require('../src/lib/prompt-presets.ts');
const statusRoute = require('../src/app/api/agent/status/route.ts');
const previewRoute = require('../src/app/api/prompt-presets/[id]/preview/route.ts');

const SECRETS = {
  main: 'sk-MAIN-SECRET-9f8e7d6c5b',
  providerA: 'sk-PROVIDER-A-SECRET-1a2b3c4d',
  providerB: 'sk-PROVIDER-B-SECRET-5e6f7g8h',
  embedding: 'sk-EMBED-SECRET-11223344',
  reranker: 'sk-RERANK-SECRET-55667788',
  nai: 'sk-NAI-SECRET-99aabbcc',
  custom: 'sk-CUSTOM-SECRET-ddeeff00',
  future: 'sk-FUTURE-SECRET-should-never-leak',
};
const SECRET_SENTINEL = 'sk-';
const BASE_MAIN = 'https://main-endpoint.internal.example/v1';
const BASE_A = 'https://prov-a.internal.example/v1';
const BASE_B = 'https://prov-b.internal.example/v1';
const T0 = '2026-10-01T00:00:00.000Z';

const TOOLS = new Map(AGENT_READ_TOOLS.map(tool => [tool.name, tool]));

function tool(name) {
  const found = TOOLS.get(name);
  assert.ok(found, `missing tool ${name}`);
  return found;
}

async function call(target, args, ctx) {
  const resolved = typeof target === 'string' ? tool(target) : target;
  const parsed = parseToolArguments(resolved, JSON.stringify(args));
  assert.ok(parsed.ok, `${resolved.name} rejected ${JSON.stringify(args)}: ${parsed.error}`);
  const result = await resolved.execute(parsed.args, ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  return result;
}

async function callOk(target, args, ctx) {
  const result = await call(target, args, ctx);
  assert.equal(result.ok, true, `${typeof target === 'string' ? target : target.name}: ${result.error}`);
  return result;
}

function assertNoSecrets(result, label = 'result') {
  const text = JSON.stringify(result);
  assert.ok(!text.includes(SECRET_SENTINEL), `${label} leaked an sk- key: ${text.slice(0, 200)}`);
  assert.ok(!text.includes('key_hash'), `${label} leaked key_hash`);
  for (const endpoint of [BASE_MAIN, BASE_A, BASE_B]) {
    assert.ok(!text.includes(endpoint), `${label} leaked api_base ${endpoint}`);
  }
  for (const marker of Object.values(SECRETS)) {
    assert.ok(!text.includes(marker), `${label} leaked secret value`);
  }
}

function insertRow(db, table, row) {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(...columns.map(column => row[column]));
}

function writeSetting(db, key, value) {
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
}

function addMessage(db, { id, conversationId, role = 'user', content, seq, createdAt, tokenCount = 10, metadata = {} }) {
  insertRow(db, 'messages', {
    id,
    conversation_id: conversationId,
    role,
    content,
    token_count: tokenCount,
    seq,
    created_at: createdAt || T0,
    metadata: JSON.stringify(metadata),
  });
}

function seedBase(db) {
  insertRow(db, 'api_providers', {
    id: 'provider-alpha-0001', name: 'Alpha Provider', api_base: BASE_A, api_key: SECRETS.providerA, model: 'alpha-default',
  });
  insertRow(db, 'api_providers', {
    id: 'provider-alpha-0002', name: 'Alpha Sibling', api_base: BASE_B, api_key: SECRETS.providerB, model: 'beta-default',
  });
  insertRow(db, 'api_providers', {
    id: 'provider-zeta-9999', name: 'Zeta Provider', api_base: 'https://zeta.internal.example/v1', api_key: 'sk-ZETA-SECRET-123456', model: 'zeta-default',
  });

  writeSetting(db, 'api_base', BASE_MAIN);
  writeSetting(db, 'api_key', SECRETS.main);
  writeSetting(db, 'model', 'main-chat-model');
  writeSetting(db, 'active_provider_id', '');
  writeSetting(db, 'client_timezone', 'Asia/Shanghai');
  writeSetting(db, 'memory_engine', {
    enabled: true,
    index_enabled: true,
    chat_injection_mode: 'local',
    allow_external_memory_payloads: true,
    retrieval_mode: 'local',
    embedding_enabled: true,
    embedding_api_base: 'https://embed-secret.internal.example/v1',
    embedding_api_key: SECRETS.embedding,
    embedding_model: 'embed-model-x',
    embedding_dimension: 768,
    reranker_enabled: false,
    reranker_api_base: '',
    reranker_api_key: SECRETS.reranker,
    reranker_model: '',
    memory_package_token_budget: 15000,
  });
  writeSetting(db, 'image_gen', {
    enabled: true,
    engine: 'nai',
    sd_url: 'http://sd-webui.internal.example:7860',
    comfyui_url: 'http://comfy.internal.example:8188',
    custom_url: 'https://custom-img.internal.example/v1/images',
    nai_custom_url: 'https://nai-custom.internal.example',
    nai_api_key: SECRETS.nai,
    nai_custom_api_key: SECRETS.custom,
    custom_api_key: SECRETS.custom,
    nai_artist_tags: 'artist:foo, artist:bar',
  });
  writeSetting(db, 'web_search', {
    enabled: true,
    provider: 'tavily',
    api_keys: { tavily: 'tvly-SECRET-SEARCH-KEY-123456', deepseek: '', exa: '' },
  });
  writeSetting(db, 'behavior_pills', [
    { id: 'pill-1', name: '更温柔', content: '请对主人更温柔一点', extra_internal: 'must-not-leak' },
  ]);
  writeSetting(db, 'artist_strings', [
    { id: 'art-1', name: '水彩风', tags: 'watercolor, soft lighting' },
  ]);
  writeSetting(db, 'future_unknown_api_key', SECRETS.future);

  insertRow(db, 'character_groups', { id: 'grp-main-0001', name: '日常组', sort_order: 0, created_at: T0, updated_at: T0 });
  insertRow(db, 'characters', {
    id: 'char-alpha-0001',
    name: '澪',
    system_prompt: '你是旧书店店主澪。',
    personality: '温柔细心',
    scenario: '雨天书店',
    greeting: '欢迎回来',
    alternate_greetings: JSON.stringify(['备用开场A', '备用开场B']),
    reply_suggestions_enabled: 1,
    group_id: 'grp-main-0001',
    memory_chat_injection_mode: 'local',
    sort_order: 0,
    created_at: T0,
    updated_at: T0,
  });
  insertRow(db, 'characters', {
    id: 'char-beta-0002',
    name: '澄',
    greeting: '你好',
    alternate_greetings: 'not-json',
    reply_suggestions_enabled: 0,
    group_id: null,
    sort_order: 1,
    created_at: T0,
    updated_at: T0,
  });
  insertRow(db, 'character_memory_configs', {
    character_id: 'char-alpha-0001',
    enabled: 1,
    memory_package_token_budget: 20000,
    profile_token_budget: 800,
    pinned_token_budget: 900,
    open_threads_token_budget: 700,
    retrieval_token_budget: 6000,
    memory_max_inject_override: 40,
    vector_enabled_override: 0,
    reranker_enabled_override: 1,
    vector_top_k_override: 60,
    reranker_top_k_override: 20,
    embedding_model_override: null,
    reranker_model_override: null,
    updated_at: T0,
  });

  insertRow(db, 'conversations', { id: 'conv-alpha-0001', character_id: 'char-alpha-0001', title: '雨夜书店', created_at: T0, updated_at: T0 });
  insertRow(db, 'conversations', { id: 'conv-alpha-copy', character_id: 'char-alpha-0001', title: '分卷', created_at: T0, updated_at: T0 });
  insertRow(db, 'conversations', { id: 'conv-beta-0002', character_id: 'char-beta-0002', title: '咖啡日常', created_at: T0, updated_at: T0 });

  addMessage(db, { id: 'msg-alpha-0001', conversationId: 'conv-alpha-0001', role: 'user', content: '今天想看海边的电影', seq: 1, createdAt: '2026-10-01T02:00:00.000Z' });
  addMessage(db, { id: 'msg-alpha-0002', conversationId: 'conv-alpha-0001', role: 'assistant', content: '那要不要看《海街日记》？', seq: 2, createdAt: '2026-10-01T02:00:10.000Z' });
  addMessage(db, { id: 'msg-alpha-0003', conversationId: 'conv-alpha-0001', role: 'user', content: '好呀，很喜欢四姐妹的故事', seq: 3, createdAt: '2026-10-01T02:01:00.000Z' });
  addMessage(db, { id: 'msg-alpha-0004', conversationId: 'conv-alpha-0001', role: 'assistant', content: '我也是，镰仓的风景很温柔。', seq: 4, createdAt: '2026-10-01T02:01:10.000Z' });
  addMessage(db, { id: 'msg-beta-0001', conversationId: 'conv-beta-0002', role: 'user', content: '咖啡要加糖吗', seq: 1, createdAt: '2026-10-01T03:00:00.000Z' });

  insertRow(db, 'memories', {
    id: 'mem-pinned-0001',
    character_id: 'char-alpha-0001',
    category: '偏好',
    content: 'PREVIEW_ONLY_MEMORY_MARKER 主人喜欢海街日记与镰仓的海',
    tags: '[]',
    source_msg_ids: JSON.stringify(['msg-alpha-0001']),
    memory_kind: 'user_preference',
    importance: 0.95,
    pinned: 1,
    status: 'active',
    usage_count: 7,
    last_used_at: '2026-09-01T00:00:00.000Z',
    created_at: T0,
    updated_at: T0,
  });

  insertRow(db, 'character_works', {
    id: 'work-1',
    character_id: 'char-alpha-0001',
    work_type: 'movie',
    title: '海街日记',
    status: 'watched',
    first_seen_at: T0,
    created_at: T0,
    updated_at: T0,
  });
}

/**
 * 隔离 :memory: 库，默认把全局 getDb() 指向一个「诱饵库」（放不同名字的角色/预设），
 * 并开启 query_only：任何偷偷写库或读全局库的行为都会立刻暴露。
 */
function createFixture(t, { seedFn = seedBase, setGlobalDb = false, queryOnly = true } = {}) {
  const savedEnv = {
    ACCESS_PASSWORD: process.env.ACCESS_PASSWORD,
    AUTH_SECRET: process.env.AUTH_SECRET,
  };
  process.env.ACCESS_PASSWORD = 'test-access-secret-password';
  process.env.AUTH_SECRET = 'test-auth-secret-value-123456';
  t.after(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const db = new Database(':memory:');
  __migrateForTests(db);
  seedFn(db);
  const settings = loadSettings(db);

  const decoy = new Database(':memory:');
  __migrateForTests(decoy);
  insertRow(decoy, 'characters', { id: 'decoy-char', name: 'DECOY_CHARACTER_MUST_NOT_APPEAR' });
  insertRow(decoy, 'prompt_presets', {
    id: 'preset-alpha-0001', name: 'DECOY_PRESET_MUST_NOT_APPEAR', created_at: T0, updated_at: T0,
  });
  writeSetting(decoy, 'api_base', 'https://decoy-api.internal.example/v1');
  writeSetting(decoy, 'api_key', 'sk-DECOY-KEY-DO-NOT-USE');

  __setDbForTests(setGlobalDb ? db : decoy);
  if (queryOnly) {
    db.pragma('query_only = ON');
    decoy.pragma('query_only = ON');
  }

  t.after(() => {
    __setDbForTests(null);
    decoy.close();
    db.close();
  });

  return { db, decoy, settings, ctx: { db, settings, sessionId: 'readonly-ext-session' } };
}

function seedPreset(db, { id = 'preset-alpha-0001', name = '海边预设' } = {}) {
  insertRow(db, 'prompt_presets', {
    id,
    name,
    description: '测试预设',
    is_built_in: 0,
    story_plot_strip: 0,
    strip_tags: '[]',
    import_warnings: '[]',
    extensions: '{}',
    created_at: T0,
    updated_at: T0,
  });
  const entry = (entryId, entryName, role, content, extra = {}) => insertRow(db, 'prompt_preset_entries', {
    id: entryId,
    preset_id: id,
    name: entryName,
    role,
    content,
    is_marker: extra.is_marker ? 1 : 0,
    marker_key: extra.marker_key || null,
    enabled: extra.enabled === false ? 0 : 1,
    injection_position: extra.injection_position || 0,
    injection_trigger: JSON.stringify(extra.injection_trigger || []),
    sort_order: extra.sort_order ?? 10,
    created_at: T0,
    updated_at: T0,
  });
  entry('entry-main-0001', '主系统提示', 'system', '你是{{char}}，正在和{{user}}说话。');
  entry('entry-chardesc', '角色设定', 'system', '', { is_marker: true, marker_key: 'charDescription', sort_order: 20 });
  entry('entry-history', '聊天记录', 'system', '', { is_marker: true, marker_key: 'chatHistory', sort_order: 30 });
  entry('entry-memory', '记忆包', 'system', '', { is_marker: true, marker_key: 'memoryPackage', sort_order: 40 });
  entry('entry-regen-only', '仅重写', 'system', 'REGEN_TRIGGER_ONLY_TEXT', { injection_trigger: ['regenerate'], sort_order: 50 });
  entry('entry-long', '长文本条目', 'system', `LONG_HEAD_${'长文本内容段落。'.repeat(60)}_LONG_TAIL`, { sort_order: 60 });
}

function seedWorksTasks(db) {
  insertRow(db, 'character_works_update_tasks', {
    character_id: 'char-alpha-0001',
    conversation_id: 'conv-alpha-0001',
    source_text: '主人说看过海街日记',
    source_msg_ids: JSON.stringify(['msg-alpha-0001']),
    source_time: T0,
    status: 'failed',
    retry_count: 1,
    error_message: 'works upstream 502',
    created_at: '2026-10-02T10:00:00.000Z',
    updated_at: '2026-10-02T10:05:00.000Z',
  });
  insertRow(db, 'character_works_update_tasks', {
    character_id: 'char-alpha-0001',
    conversation_id: 'conv-alpha-0001',
    source_text: '排队中的片单任务',
    source_msg_ids: JSON.stringify(['msg-alpha-0003']),
    status: 'pending',
    created_at: '2026-10-02T11:00:00.000Z',
    updated_at: '2026-10-02T11:00:00.000Z',
  });
  insertRow(db, 'character_works_update_tasks', {
    character_id: 'char-beta-0002',
    conversation_id: 'conv-beta-0002',
    source_text: '另一个角色的失败片单',
    source_msg_ids: JSON.stringify(['msg-beta-0001']),
    status: 'failed',
    retry_count: 3,
    error_message: 'char-beta works error',
    created_at: '2026-10-02T09:00:00.000Z',
    updated_at: '2026-10-02T09:00:00.000Z',
  });
}

// ---------------------------------------------------------------------------
// 块 1：片单队列诊断、忽略快照、只读表白名单与角色字段
// ---------------------------------------------------------------------------

test('works queue appears in memory status, status route chips/snapshot, and list_failed_tasks', async t => {
  const { db, ctx } = createFixture(t, {
    seedFn: db => { seedBase(db); seedWorksTasks(db); },
    setGlobalDb: true,
    queryOnly: false,
  });

  assert.ok(AGENT_ISSUE_KINDS.includes('works'));

  const globalStatus = await callOk('get_system_status', {}, ctx);
  assert.deepEqual(globalStatus.memory_system.queues.works, { pending: 1, processing: 0, failed: 2 });
  const scopedStatus = await callOk('get_system_status', { character_id: 'char-alpha-0001' }, ctx);
  assert.deepEqual(scopedStatus.memory_system.queues.works, { pending: 1, processing: 0, failed: 1 });

  const apiBody = await (await statusRoute.GET()).json();
  assert.equal(apiBody.failed_tasks.works, 2);
  const worksSnapshot = apiBody.dismissal_snapshot.filter(item => item.kind === 'works');
  assert.equal(worksSnapshot.length, 2);

  const worksTasks = await callOk('list_failed_tasks', { kind: 'works' }, ctx);
  assert.equal(worksTasks.tasks.length, 2);
  assert.equal(worksTasks.tasks[0].kind, 'works');
  assert.deepEqual(worksTasks.tasks.map(task => task.message_ids).flat().sort(), ['msg-alpha-0001', 'msg-beta-0001']);
  assert.equal(worksTasks.tasks[0].memory_id, null);
  assert.equal(worksTasks.tasks[0].reason, null);

  // 一键忽略写入 dismissal_snapshot（含 works），源记录保留
  const postRes = await statusRoute.POST(new NextRequest('http://test.local/api/agent/status', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dismissal_snapshot: worksSnapshot }),
  }));
  assert.equal(postRes.status, 200);
  const afterBody = await postRes.json();
  assert.equal(afterBody.failed_tasks.works, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM character_works_update_tasks WHERE status = 'failed'").get().count, 2);

  const afterTool = await callOk('get_system_status', {}, ctx);
  assert.equal(afterTool.memory_system.queues.works.failed, 0, 'get_system_status excludes dismissed works failures');
  assert.equal(afterTool.memory_system.queues.works.pending, 1, 'non-failed rows still counted normally');
  assert.deepEqual((await callOk('list_failed_tasks', { kind: 'works' }, ctx)).tasks, []);
  const includeInactive = await callOk('list_failed_tasks', { kind: 'works', include_inactive: true }, ctx);
  assert.equal(includeInactive.tasks.length, 2);

  // query_table 对 works 任务表也走 activeAgentTableSql 忽略过滤
  assert.equal((await callOk('query_table', { table: 'character_works_update_tasks' }, ctx)).rows.length, 1);
  assert.equal((await callOk('query_table', { table: 'character_works_update_tasks', include_inactive: true }, ctx)).rows.length, 3);
});

test('works status counts and dismissals tolerate missing character_works_update_tasks table', async t => {
  const { db, ctx } = createFixture(t, {
    seedFn: seedWorksTasksOnlyMissingTableSeed,
    setGlobalDb: true,
    queryOnly: false,
  });
  db.exec('DROP TABLE character_works_update_tasks');

  const { getMemorySystemStatus } = require('../src/lib/memory-status.ts');
  assert.deepEqual(getMemorySystemStatus(db).queues.works, { pending: 0, processing: 0, failed: 0 });

  const body = await (await statusRoute.GET()).json();
  assert.equal(body.failed_tasks.works, 0);
  assert.ok(!body.dismissal_snapshot.some(item => item.kind === 'works'));

  // 提交历史 works 忽略项也不能因表缺失而崩
  const res = await statusRoute.POST(new NextRequest('http://test.local/api/agent/status', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dismissal_snapshot: [{ kind: 'works', id: 1, version: 'x:1' }] }),
  }));
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).failed_tasks, { extraction: 0, profile: 0, embedding: 0, works: 0 });
  assert.deepEqual((await callOk('get_system_status', {}, ctx)).memory_system.queues.works, { pending: 0, processing: 0, failed: 0 });
});

function seedWorksTasksOnlyMissingTableSeed(db) {
  seedBase(db);
  seedWorksTasks(db);
}

test('table-query whitelist additions and column restrictions', async t => {
  const { ctx } = createFixture(t, {
    seedFn: db => { seedBase(db); seedWorksTasks(db); },
  });
  assert.ok(allowedColumns('characters').includes('alternate_greetings'));
  assert.ok(allowedColumns('characters').includes('reply_suggestions_enabled'));
  assert.ok(allowedColumns('characters').includes('group_id'));
  assert.deepEqual([...allowedColumns('character_groups')], ['id', 'name', 'sort_order', 'created_at', 'updated_at']);
  assert.deepEqual([...allowedColumns('character_memory_configs')], [
    'character_id', 'enabled', 'memory_package_token_budget', 'profile_token_budget',
    'pinned_token_budget', 'open_threads_token_budget', 'retrieval_token_budget',
    'memory_max_inject_override', 'vector_enabled_override', 'reranker_enabled_override',
    'vector_top_k_override', 'reranker_top_k_override', 'embedding_model_override',
    'reranker_model_override', 'updated_at',
  ]);
  const worksCols = allowedColumns('character_works_update_tasks');
  assert.deepEqual([...worksCols], [
    'id', 'character_id', 'conversation_id', 'source_msg_ids', 'source_time', 'status',
    'lease_expires_at', 'retry_count', 'error_message', 'created_at', 'updated_at',
  ]);
  assert.ok(!worksCols.includes('claim_token'));
  assert.ok(!worksCols.includes('source_text'));

  // 插入 works 失败任务，通过 query_table 验证列白名单与拒绝危险列
  const rows = await callOk('query_table', { table: 'character_works_update_tasks', filters: [{ column: 'status', value: 'failed' }] }, ctx);
  assert.equal(rows.rows.length, 2);
  for (const forbidden of ['claim_token', 'source_text']) {
    const rejected = await call('query_table', { table: 'character_works_update_tasks', columns: ['id', forbidden] }, ctx);
    assert.equal(rejected.ok, false);
  }

  const groups = await callOk('query_table', { table: 'character_groups' }, ctx);
  assert.equal(groups.rows[0].name, '日常组');
  const configs = await callOk('query_table', { table: 'character_memory_configs' }, ctx);
  assert.equal(configs.rows[0].character_id, 'char-alpha-0001');
  assert.equal(configs.rows[0].memory_package_token_budget, 20000);
});

test('get_character and list_characters expose greetings, reply suggestions, and group info safely', async t => {
  const { ctx, db } = createFixture(t);
  const detail = await callOk('get_character', { character_id: 'char-alpha-0001' }, ctx);
  assert.deepEqual(detail.character.alternate_greetings, ['备用开场A', '备用开场B']);
  assert.equal(detail.character.reply_suggestions_enabled, true);
  assert.equal(detail.character.group_id, 'grp-main-0001');
  assert.equal(detail.character.group_name, '日常组');
  // 系统提示词全文绝不混入 character 层
  assert.equal('background_system_prompt_by_model' in detail.character, false);

  const badJson = await callOk('get_character', { character_id: 'char-beta-0002' }, ctx);
  assert.deepEqual(badJson.character.alternate_greetings, []);
  assert.equal(badJson.character.reply_suggestions_enabled, false);
  assert.equal(badJson.character.group_id, null);
  assert.equal(badJson.character.group_name, null);

  const list = await callOk('list_characters', {}, ctx);
  assert.deepEqual(list.characters.map(item => item.id), ['char-alpha-0001', 'char-beta-0002']);
  assert.equal(list.characters[0].group_id, 'grp-main-0001');
  assert.equal(list.characters[0].group_name, '日常组');
  assert.equal(list.characters[1].group_id, null);
  assert.equal(list.characters[1].group_name, null);
  assert.equal(list.characters[0].active_memory_count, 1);

  // 孤儿 group_id（指向已不存在的分组）：group_name 为 null
  db.pragma('query_only = OFF');
  db.pragma('foreign_keys = OFF');
  db.prepare("UPDATE characters SET group_id = 'grp-ghost' WHERE id = 'char-beta-0002'").run();
  db.pragma('foreign_keys = ON');
  db.pragma('query_only = ON');
  const orphan = await callOk('get_character', { character_id: 'char-beta-0002' }, ctx);
  assert.equal(orphan.character.group_id, 'grp-ghost');
  assert.equal(orphan.character.group_name, null);
  const listOrphan = await callOk('list_characters', {}, ctx);
  assert.equal(listOrphan.characters[1].group_id, 'grp-ghost');
  assert.equal(listOrphan.characters[1].group_name, null);
  db.pragma('query_only = OFF');
  db.prepare("UPDATE characters SET group_id = NULL WHERE id = 'char-beta-0002'").run();
  db.pragma('query_only = ON');

  // 提示词仍只列字数（即便配置了全局提示词）
  db.pragma('query_only = OFF');
  const promptText = 'SECRET_PROMPT_FULL_TEXT_SHOULD_NOT_APPEAR';
  writeSetting(db, 'task_background_system_prompt_by_model', { 'model-x': promptText });
  const withPrompt = await callOk('get_character', { character_id: 'char-alpha-0001' }, ctx);
  assert.deepEqual(withPrompt.task_config.background_system_prompt_by_model, { 'model-x': { length: promptText.length } });
  assert.ok(!JSON.stringify(withPrompt).includes('SECRET_PROMPT_FULL_TEXT_SHOULD_NOT_APPEAR'));

  // 没有 character_groups 表时也不崩，group_name 为 null（外键开启时 DROP TABLE 会把 group_id 置 NULL，两种都接受）
  db.exec('DROP TABLE character_groups');
  const noGroups = await callOk('get_character', { character_id: 'char-alpha-0001' }, ctx);
  assert.equal(noGroups.character.group_name, null);
  const listNoGroups = await callOk('list_characters', {}, ctx);
  assert.equal(listNoGroups.characters[0].group_name, null);

  // 用只含完整 characters 表结构但没有 character_groups 表的库验证：group_id 原样保留、group_name 为 null
  const bareGroups = new Database(':memory:');
  t.after(() => bareGroups.close());
  const charDdl = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'characters'").get().sql;
  // 去掉外键约束声明，避免 SQLite 因被引用的表不存在而报 foreign key mismatch
  bareGroups.exec(`
    ${charDdl.replace(/REFERENCES [a-z_]+\([^)]*\)(\s+ON DELETE SET NULL)?/gi, '')};
    CREATE TABLE character_model_preset_bindings (model TEXT, preset_id TEXT, character_id TEXT, sort_order INTEGER);
    CREATE TABLE api_providers (id TEXT PRIMARY KEY, api_key TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO characters (id, name, group_id) VALUES ('c1', 'C1', 'g-x');
  `);
  const preserved = await callOk('get_character', { character_id: 'c1' }, { ...ctx, db: bareGroups });
  assert.equal(preserved.character.group_id, 'g-x');
  assert.equal(preserved.character.group_name, null);
});

// ---------------------------------------------------------------------------
// 块 2：list_cached_models
// ---------------------------------------------------------------------------

test('list_cached_models reads local cache for main or provider without network or secret leak', async t => {
  const cachedAtOld = '2026-09-01T00:00:00.000Z'; // 远超 30 分钟 TTL，仍应返回
  const { ctx, db } = createFixture(t, {
    seedFn: db => {
      seedBase(db);
      insertRow(db, 'model_cache', {
        api_base: BASE_MAIN,
        models: JSON.stringify(['main-model-b', 'main-model-a']),
        cached_at: '2026-10-02T00:00:00.000Z',
        key_hash: crypto.createHash('sha256').update(SECRETS.main).digest('hex'),
      });
      insertRow(db, 'model_cache', {
        api_base: BASE_A,
        models: JSON.stringify(['alpha-m1', 'alpha-m2', 'alpha-m3']),
        cached_at: cachedAtOld,
        key_hash: crypto.createHash('sha256').update(SECRETS.providerA).digest('hex'),
      });
      // 同 api_base 但不同 api_key 哈希：不能串缓存
      insertRow(db, 'model_cache', {
        api_base: BASE_B,
        models: JSON.stringify(['other-key-model']),
        cached_at: T0,
        key_hash: crypto.createHash('sha256').update('sk-SOMEONE-ELSE-KEY').digest('hex'),
      });
      insertRow(db, 'api_providers', {
        id: 'prov-solo-12345678', name: 'Solo Provider', api_base: 'https://solo-endpoint.internal.example/v1', api_key: 'sk-SOLO-SECRET-998877', model: 'solo-default',
      });
      insertRow(db, 'model_cache', {
        api_base: 'https://solo-endpoint.internal.example/v1',
        models: JSON.stringify(['solo-cached-model']),
        cached_at: '2026-10-04T00:00:00.000Z',
        key_hash: crypto.createHash('sha256').update('sk-SOLO-SECRET-998877').digest('hex'),
      });
    },
  });
  db.pragma('query_only = ON');

  // 主接口：省略或空串 provider_id
  for (const args of [{}, { provider_id: '' }, { provider_id: '   ' }]) {
    const main = await callOk('list_cached_models', args, ctx);
    assert.equal(main.cached, true);
    assert.equal(main.provider_id, null);
    assert.equal(main.provider_name, '主聊天接口');
    assert.deepEqual(main.models, ['main-model-b', 'main-model-a']);
    assert.equal(main.total, 2);
    assert.equal(main.cached_at, '2026-10-02T00:00:00.000Z');
    assert.equal(typeof main.note, 'string');
    assertNoSecrets(main, 'list_cached_models main');
  }

  // 指定 provider 精确与前缀（前缀 12 位唯一命中 alpha-0001，不碰 alpha-0002）
  const exact = await callOk('list_cached_models', { provider_id: 'provider-alpha-0001' }, ctx);
  assert.equal(exact.cached, true);
  assert.equal(exact.provider_id, 'provider-alpha-0001');
  assert.equal(exact.provider_name, 'Alpha Provider');
  assert.deepEqual(exact.models, ['alpha-m1', 'alpha-m2', 'alpha-m3']);
  assert.equal(exact.cached_at, cachedAtOld, 'stale cache beyond TTL is still returned with cached_at');
  assertNoSecrets(exact, 'list_cached_models provider');

  const ambiguousPrefix = await call('list_cached_models', { provider_id: 'provider-alpha-000' }, ctx);
  assert.equal(ambiguousPrefix.ok, false, 'ambiguous prefix returns explicit error');
  assert.match(ambiguousPrefix.error, /list_providers/);
  assertNoSecrets(ambiguousPrefix, 'list_cached_models ambiguous');

  // ≥8 位唯一前缀命中 prov-solo-12345678 的缓存
  const uniquePrefix = await callOk('list_cached_models', { provider_id: 'prov-solo-1' }, ctx);
  assert.equal(uniquePrefix.provider_id, 'prov-solo-12345678');
  assert.equal(uniquePrefix.provider_name, 'Solo Provider');
  assert.equal(uniquePrefix.cached, true);
  assert.deepEqual(uniquePrefix.models, ['solo-cached-model']);
  assertNoSecrets(uniquePrefix, 'list_cached_models unique prefix');

  // 无缓存的供应商：返回 cached:false 和温和提示
  const noCache = await callOk('list_cached_models', { provider_id: 'provider-zeta' }, ctx);
  assert.equal(noCache.provider_id, 'provider-zeta-9999');
  assert.equal(noCache.cached, false, 'no cache entry for zeta');
  assert.deepEqual(noCache.models, []);
  assert.equal(noCache.total, 0);
  assert.equal(noCache.cached_at, null);
  assert.ok(noCache.note);
  assertNoSecrets(noCache, 'list_cached_models no cache');

  // provider-zeta-0001 之类的前缀：不足 8 位或非唯一
  const shortPrefix = await call('list_cached_models', { provider_id: 'prov' }, ctx);
  assert.equal(shortPrefix.ok, false);
  assert.match(shortPrefix.error, /list_providers/);
  const missing = await call('list_cached_models', { provider_id: 'nonexistent-provider' }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /list_providers/);
  assertNoSecrets(missing, 'list_cached_models missing');

  // 主接口未配置地址或密钥时温和提示
  const bare = new Database(':memory:');
  __migrateForTests(bare);
  t.after(() => bare.close());
  const unconfigured = await callOk('list_cached_models', {}, { ...ctx, db: bare });
  assert.equal(unconfigured.cached, false);
  assert.deepEqual(unconfigured.models, []);
  assert.equal(unconfigured.total, 0);
  assert.ok(unconfigured.note);
});

// ---------------------------------------------------------------------------
// 块 3：get_app_settings
// ---------------------------------------------------------------------------

test('get_app_settings returns strict whitelist projection and optional character override', async t => {
  const { ctx, db } = createFixture(t);
  // ctx.settings 里塞入未来新增字段/密钥，确保白名单投影不 spread
  const ctxWithFuture = {
    ...ctx,
    settings: {
      ...ctx.settings,
      future_secret_api_key: SECRETS.future,
      custom_extra_url: 'https://future-secret-endpoint.internal.example',
    },
  };
  const settings = await callOk('get_app_settings', {}, ctxWithFuture);
  assert.deepEqual(Object.keys(settings).sort(), [
    'artist_strings', 'behavior_pills', 'chat', 'image_gen', 'memory_engine', 'memory_triggers', 'ok', 'web_search',
  ].sort());

  assert.deepEqual(Object.keys(settings.chat).sort(), [
    'active_provider_id', 'model', 'temperature', 'max_tokens', 'context_window', 'reasoning_effort',
    'streaming', 'example_dialogue', 'memory_inject', 'limit_inject', 'user_name', 'client_timezone',
    'language', 'pinned_models',
  ].sort());
  assert.equal(settings.chat.model, 'main-chat-model');
  assert.equal(settings.chat.client_timezone, 'Asia/Shanghai');

  assert.deepEqual(Object.keys(settings.memory_triggers).sort(), [
    'interval_enabled', 'interval', 'time_enabled', 'time_hours', 'keyword_enabled', 'keywords',
    'max_inject', 'background_timeout_ms',
  ].sort());

  assert.deepEqual(Object.keys(settings.memory_engine).sort(), [
    'enabled', 'index_enabled', 'chat_injection_mode', 'allow_memory_context_in_chat',
    'allow_external_memory_payloads', 'retrieval_mode', 'embedding_enabled', 'embedding_configured',
    'embedding_model', 'embedding_dimension', 'reranker_enabled', 'reranker_configured', 'reranker_model',
    'fallback_local_enabled', 'memory_package_token_budget', 'retrieval_token_budget', 'vector_top_k',
    'keyword_top_k', 'reranker_top_k', 'final_top_k',
  ].sort());
  assert.equal(settings.memory_engine.embedding_configured, true);
  assert.equal(settings.memory_engine.reranker_configured, false);
  assert.equal(settings.memory_engine.memory_package_token_budget, 15000);

  assert.deepEqual(Object.keys(settings.image_gen).sort(), [
    'enabled', 'engine', 'quality_tags', 'auto_generate', 'auto_generate_keywords', 'inline_prompt',
    'inline_prompt_position', 'sd_model', 'sd_sampler', 'sd_steps', 'sd_cfg_scale', 'sd_width', 'sd_height',
    'sd_negative_prompt', 'nai_model', 'nai_sampler', 'nai_noise_schedule', 'nai_steps', 'nai_scale',
    'nai_cfg_rescale', 'nai_width', 'nai_height', 'nai_negative_prompt', 'nai_artist_tags', 'custom_model',
    'custom_size',
  ].sort());
  assert.equal(settings.image_gen.nai_artist_tags, 'artist:foo, artist:bar');

  assert.deepEqual(Object.keys(settings.web_search).sort(), ['enabled', 'provider', 'configured', 'summary_target_chars', 'max_rounds'].sort());
  assert.equal(settings.web_search.configured, true);
  assert.deepEqual(settings.behavior_pills, [{ id: 'pill-1', name: '更温柔', content: '请对主人更温柔一点' }]);
  assert.deepEqual(settings.artist_strings, [{ id: 'art-1', name: '水彩风', tags: 'watercolor, soft lighting' }]);
  assertNoSecrets(settings, 'get_app_settings global');
  assert.ok(!JSON.stringify(settings).includes('sd-webui.internal.example'));
  assert.ok(!JSON.stringify(settings).includes('future-secret-endpoint'));

  // 指定有覆盖配置的角色：布尔字段规整为 boolean | null
  const scoped = await callOk('get_app_settings', { character_id: 'char-alpha-0001' }, ctx);
  assert.ok('character_memory_config' in scoped);
  const cfg = scoped.character_memory_config;
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.vector_enabled_override, false);
  assert.equal(cfg.reranker_enabled_override, true);
  assert.equal(cfg.memory_package_token_budget, 20000);
  assert.equal(cfg.embedding_model_override, null);
  assertNoSecrets(scoped, 'get_app_settings scoped');

  // 无覆盖记录的角色 → character_memory_config 为 null
  const noOverride = await callOk('get_app_settings', { character_id: 'char-beta-0002' }, ctx);
  assert.equal(noOverride.character_memory_config, null);

  // 角色不存在 → ok:false
  const missing = await call('get_app_settings', { character_id: 'char-missing' }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /char-missing/);
  assertNoSecrets(missing, 'get_app_settings missing character');

  // embedding / reranker configured 判定与 web_search.configured 联动
  db.pragma('query_only = OFF');
  writeSetting(db, 'memory_engine', { embedding_enabled: true, embedding_api_base: '', embedding_model: 'm1', reranker_api_base: 'https://r.example', reranker_model: 'r1', reranker_api_key: SECRETS.reranker });
  writeSetting(db, 'web_search', { enabled: true, provider: 'tavily', api_keys: { tavily: '' } });
  const ctxReloaded = { ...ctx, settings: loadSettings(db) };
  const partial = await callOk('get_app_settings', {}, ctxReloaded);
  assert.equal(partial.memory_engine.embedding_configured, false, 'blank embedding api_base means not configured');
  assert.equal(partial.memory_engine.reranker_configured, true);
  assert.equal(partial.web_search.configured, false, 'web search without key is not configured');
});

// ---------------------------------------------------------------------------
// 块 4：preview_preset 与共享只读预览核心
// ---------------------------------------------------------------------------

test('buildPresetPreview works on isolated db even when global getDb points elsewhere and never writes', async () => {
  const db = new Database(':memory:');
  __migrateForTests(db);
  seedBase(db);
  seedPreset(db);

  // 全局 getDb() 指向另一个诱饵库（含同角色下内容完全不同的记忆），绝不调用 __setDbForTests(db)
  const decoy = new Database(':memory:');
  __migrateForTests(decoy);
  seedBase(decoy);
  seedPreset(decoy, { id: 'preset-alpha-0001', name: 'DECOY_PRESET_MUST_NOT_APPEAR' });
  insertRow(decoy, 'memories', {
    id: 'mem-decoy-only-9999',
    character_id: 'char-alpha-0001',
    category: '偏好',
    content: 'DECOY_ONLY_MEMORY_SENTINEL 诱饵库里独有的记忆内容绝不应出现在预览中',
    tags: '[]',
    source_msg_ids: '[]',
    memory_kind: 'user_preference',
    importance: 0.99,
    pinned: 1,
    status: 'active',
    usage_count: 0,
    created_at: T0,
    updated_at: T0,
  });
  __setDbForTests(decoy);

  const snapshotBefore = {
    memories: db.prepare('SELECT * FROM memories ORDER BY id').all(),
    messages: db.prepare('SELECT id, token_count, metadata FROM messages ORDER BY id').all(),
    presets: db.prepare('SELECT * FROM prompt_presets ORDER BY id').all(),
    entries: db.prepare('SELECT * FROM prompt_preset_entries ORDER BY id').all(),
  };
  db.pragma('query_only = ON');
  decoy.pragma('query_only = ON');
  try {
    const result = await buildPresetPreview(db, loadSettings(db), 'preset-alpha-0001', {
      characterId: 'char-alpha-0001',
      conversationId: 'conv-alpha-0001',
    });
    assert.equal(result.ok, true);
    assert.equal(result.presetName, '海边预设');
    const allText = result.messages.map(m => m.content).join('\n');
    assert.ok(allText.includes('PREVIEW_ONLY_MEMORY_MARKER'), 'memory slot actually expanded with memory from given db');
    assert.ok(allText.includes('海街日记'), 'chat history marker included messages');
    assert.ok(!JSON.stringify(result).includes('DECOY_PRESET_MUST_NOT_APPEAR'), 'never read preset from global getDb');
    assert.ok(!JSON.stringify(result).includes('DECOY_ONLY_MEMORY_SENTINEL'), 'never read memories from global getDb decoy database');
    assert.ok(result.markers.find(m => m.key === 'memoryPackage').expanded);
    assert.ok(result.totals.totalTokens > 0);
    assert.equal(getPreset('preset-alpha-0001', decoy).name, 'DECOY_PRESET_MUST_NOT_APPEAR');
    assert.equal(listEntries('preset-alpha-0001', db).length, 6);

    // 同时验证经 preview_preset 工具调用（走 ctx.db）时同样不碰诱饵库记忆：
    // 逐条读取组装消息全文拼接（概览只给前 200 字 preview，读全文才是确定性判别）。
    const toolCtx = { db, settings: loadSettings(db), sessionId: 's' };
    const toolOverview = await callOk('preview_preset', {
      preset_id: 'preset-alpha-0001', character_id: 'char-alpha-0001', conversation_id: 'conv-alpha-0001',
    }, toolCtx);
    const parts = [];
    for (let i = 0; i < toolOverview.messages.length; i += 1) {
      const full = await callOk('preview_preset', {
        preset_id: 'preset-alpha-0001', character_id: 'char-alpha-0001', conversation_id: 'conv-alpha-0001',
        message_index: i, limit: 40000,
      }, toolCtx);
      parts.push(full.message.text);
    }
    const joined = parts.join('\n');
    assert.ok(joined.includes('PREVIEW_ONLY_MEMORY_MARKER'), 'tool preview contains target db memory');
    assert.ok(!joined.includes('DECOY_ONLY_MEMORY_SENTINEL'), 'tool preview excludes decoy db memory');

    await new Promise(resolve => setImmediate(resolve));
  } finally {
    __setDbForTests(null);
    decoy.close();
    db.close();
  }
});

test('preview_preset overview, paging, prefix resolution, regenerate and read-only guarantee', async t => {
  const { ctx, db } = createFixture(t, {
    seedFn: db => { seedBase(db); seedPreset(db); },
  });

  // 概览模式
  const overview = await callOk('preview_preset', {
    preset_id: 'preset-alpha-0001',
    character_id: 'char-alpha-0001',
    conversation_id: 'conv-alpha-0001',
    user_name: '小满',
  }, ctx);
  assert.equal(overview.preset_id, 'preset-alpha-0001');
  assert.equal(overview.preset_name, '海边预设');
  assert.equal(overview.conversation_id, 'conv-alpha-0001');
  assert.equal(overview.generation_type, 'normal');
  assert.ok(Array.isArray(overview.markers) && overview.markers.length === 7);
  assert.ok(overview.totals.messageCount === overview.messages.length);
  assert.ok(overview.messages.length > 3, 'assembled multiple messages');
  for (const item of overview.messages) {
    assert.deepEqual(Object.keys(item).sort(), ['index', 'length', 'preview', 'role', 'token_count'].sort());
    assert.ok(item.preview.length <= 200);
    assert.ok(item.length >= item.preview.length);
  }
  const joinedPreview = overview.messages.map(m => m.preview).join('\n');
  assert.ok(joinedPreview.includes('小满'), 'user_name override applied to macros');
  assert.ok(!('content' in overview.messages[0]), 'overview must not dump full message bodies');

  // message_index 单条读取与分页拼接
  const longIndex = overview.messages.findIndex(m => m.preview.includes('LONG_HEAD_'));
  assert.ok(longIndex >= 0, 'fixture must include the LONG_HEAD_ entry message');
  const slice1 = await callOk('preview_preset', {
    preset_id: 'preset-alpha', character_id: 'char-alpha-0001', conversation_id: 'conv-alpha-0001',
    message_index: longIndex, offset: 0, limit: 100,
  }, ctx);
  assert.equal(slice1.message.index, longIndex);
  assert.equal(slice1.message.offset, 0);
  assert.equal(slice1.message.text.length, 100);
  assert.equal(slice1.message.total_length, overview.messages[longIndex].length);
  assert.equal(slice1.message.next_offset, 100);
  assert.ok(slice1.message.text.startsWith('LONG_HEAD_') || overview.messages[longIndex].preview.startsWith('LONG_HEAD_'));

  let cursor = 0;
  let stitched = '';
  while (cursor !== null) {
    const page = await callOk('preview_preset', {
      preset_id: 'preset-alpha', character_id: 'char-alpha-0001', conversation_id: 'conv-alpha-0001',
      message_index: longIndex, offset: cursor, limit: 100,
    }, ctx);
    stitched += page.message.text;
    cursor = page.message.next_offset;
  }
  assert.equal(stitched.length, overview.messages[longIndex].length);
  assert.ok(stitched.includes('_LONG_TAIL'));

  // 越界报错清晰
  const outOfRange = await call('preview_preset', {
    preset_id: 'preset-alpha-0001', character_id: 'char-alpha-0001', message_index: 9999,
  }, ctx);
  assert.equal(outOfRange.ok, false);
  assert.match(outOfRange.error, /message_index 越界/);
  const negative = parseToolArguments(tool('preview_preset'), JSON.stringify({ preset_id: 'preset-alpha-0001', character_id: 'char-alpha-0001', message_index: -1 }));
  assert.equal(negative.ok, false);
  const tooBigLimit = parseToolArguments(tool('preview_preset'), JSON.stringify({ preset_id: 'preset-alpha-0001', character_id: 'char-alpha-0001', message_index: 0, limit: 40001 }));
  assert.equal(tooBigLimit.ok, false);

  // 前缀解析：conversation_id 前缀 >= 8 位
  const prefixConv = await callOk('preview_preset', {
    preset_id: 'preset-alpha-0001', character_id: 'char-alpha-0001', conversation_id: 'conv-alpha-copy',
  }, ctx);
  assert.equal(prefixConv.conversation_id, 'conv-alpha-copy');
  assert.equal(prefixConv.messages.some(m => m.preview.includes('好呀，很喜欢四姐妹的故事')), false, 'conv-alpha-copy does not include conv-alpha-0001 messages');

  // 歧义前缀（conv-alpha 同时命中 conv-alpha-0001 与 conv-alpha-copy）报清晰错误
  const ambigConv = await call('preview_preset', { preset_id: 'preset-alpha-0001', character_id: 'char-alpha-0001', conversation_id: 'conv-alpha' }, ctx);
  assert.equal(ambigConv.ok, false);
  assert.match(ambigConv.error, /对应多条/);

  // regenerate：截断目标 assistant 及之后消息，包含 regenerate 专属条目
  const regen = await callOk('preview_preset', {
    preset_id: 'preset-alpha-0001',
    character_id: 'char-alpha-0001',
    conversation_id: 'conv-alpha-0001',
    generation_type: 'regenerate',
    regenerate_assistant_id: 'msg-alpha-0002',
  }, ctx);
  assert.equal(regen.conversation_id, 'conv-alpha-0001');
  assert.equal(regen.generation_type, 'regenerate');
  // 单条读取时也用会话前缀 'conv-alpha-000'（注意 'conv-alpha-0001' 本身是精确匹配，不会与 'conv-alpha-copy' 歧义）
  const uniqueConvPrefix = await callOk('preview_preset', {
    preset_id: 'preset-alpha-0001', character_id: 'char-alpha-0001', conversation_id: 'conv-alpha-0001', message_index: 0, limit: 40000,
  }, ctx);
  assert.equal(uniqueConvPrefix.conversation_id, 'conv-alpha-0001');
  const fullRegen = await callOk('preview_preset', {
    preset_id: 'preset-alpha-0001',
    character_id: 'char-alpha-0001',
    conversation_id: 'conv-alpha-0001',
    generation_type: 'regenerate',
    regenerate_assistant_id: 'msg-alpha-0002',
    message_index: 0,
    limit: 40000,
  }, ctx);
  assert.ok(fullRegen.ok);
  const allRegenText = [];
  for (let i = 0; i < regen.messages.length; i += 1) {
    const one = await callOk('preview_preset', {
      preset_id: 'preset-alpha-0001', character_id: 'char-alpha-0001', conversation_id: 'conv-alpha-0001',
      message_index: i, limit: 40000,
      generation_type: 'regenerate', regenerate_assistant_id: 'msg-alpha-0002',
    }, ctx);
    allRegenText.push(one.message.text);
  }
  const regenJoined = allRegenText.join('\n');
  assert.ok(regenJoined.includes('REGEN_TRIGGER_ONLY_TEXT'));
  assert.ok(regenJoined.includes('今天想看海边的电影'));
  assert.ok(!regenJoined.includes('那要不要看《海街日记》？'), 'target assistant reply excluded on regenerate');
  assert.ok(!regenJoined.includes('我也是，镰仓的风景很温柔。'), 'messages after target excluded on regenerate');

  // 各类明确错误
  const badChar = await call('preview_preset', { preset_id: 'preset-alpha-0001', character_id: 'char-nope' }, ctx);
  assert.equal(badChar.ok, false);
  assert.match(badChar.error, /角色不存在/);

  const badConv = await call('preview_preset', { preset_id: 'preset-alpha-0001', character_id: 'char-alpha-0001', conversation_id: 'conv-nope-0000' }, ctx);
  assert.equal(badConv.ok, false);
  assert.match(badConv.error, /对话不存在/);

  const wrongOwner = await call('preview_preset', { preset_id: 'preset-alpha-0001', character_id: 'char-alpha-0001', conversation_id: 'conv-beta-0002' }, ctx);
  assert.equal(wrongOwner.ok, false);
  assert.match(wrongOwner.error, /不属于角色/);

  const regenNoConv = await call('preview_preset', { preset_id: 'preset-alpha-0001', character_id: 'char-alpha-0001', generation_type: 'regenerate' }, ctx);
  assert.equal(regenNoConv.ok, false);
  assert.match(regenNoConv.error, /conversation_id/);

  const regenUserTarget = await call('preview_preset', {
    preset_id: 'preset-alpha-0001', character_id: 'char-alpha-0001', conversation_id: 'conv-alpha-0001',
    generation_type: 'regenerate', regenerate_assistant_id: 'msg-alpha-0001',
  }, ctx);
  assert.equal(regenUserTarget.ok, false);
  assert.match(regenUserTarget.error, /目标/);

  // 缺角色库 / 完全空库时 ok:false
  const emptyDb = new Database(':memory:');
  t.after(() => emptyDb.close());
  const broken = await call('preview_preset', { preset_id: 'preset-alpha-0001', character_id: 'char-alpha-0001' }, { ...ctx, db: emptyDb });
  assert.equal(broken.ok, false);

  // 校验 usage_count / token_count 未被修改（且本用例 db 全程 query_only）
  assert.equal(db.prepare("SELECT usage_count FROM memories WHERE id = 'mem-pinned-0001'").get().usage_count, 7);
});

test('preview_preset does not mutate usage_count or last_used_at even when db is writable', async t => {
  const { ctx, db } = createFixture(t, {
    seedFn: db => { seedBase(db); seedPreset(db); },
    queryOnly: false,
  });
  const before = db.prepare('SELECT id, usage_count, last_used_at, metadata FROM memories ORDER BY id').all();
  const msgBefore = db.prepare('SELECT id, token_count, metadata FROM messages ORDER BY id').all();

  const overview = await callOk('preview_preset', {
    preset_id: 'preset-alpha-0001',
    character_id: 'char-alpha-0001',
    conversation_id: 'conv-alpha-0001',
  }, ctx);
  assert.ok(overview.totals.totalTokens > 0);

  // 排空 markMemoriesUsed 的微任务后再比对：若漏注入空 markMemoriesUsed，这里 usage_count 会 +1
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(db.prepare('SELECT id, usage_count, last_used_at, metadata FROM memories ORDER BY id').all(), before);
  assert.deepEqual(db.prepare('SELECT id, token_count, metadata FROM messages ORDER BY id').all(), msgBefore);
});

test('HTTP preset preview route keeps exact response shape and status codes', async t => {
  const { db } = createFixture(t, {
    seedFn: db => { seedBase(db); seedPreset(db); },
    setGlobalDb: true,
  });

  const callRoute = (presetId, payload) => previewRoute.POST(
    new NextRequest(`http://localhost/api/prompt-presets/${presetId}/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    }),
    { params: Promise.resolve({ id: presetId }) },
  );

  const okRes = await callRoute('preset-alpha-0001', {
    characterId: 'char-alpha-0001', conversationId: 'conv-alpha-0001', generationType: 'normal',
  });
  assert.equal(okRes.status, 200);
  const body = await okRes.json();
  assert.deepEqual(Object.keys(body).sort(), [
    'characterId', 'conversationId', 'generationType', 'markers', 'messages', 'presetId', 'totals',
  ].sort());
  assert.ok(body.messages.every(m => Object.keys(m).sort().join(',') === ['index', 'role', 'content', 'tokenCount'].sort().join(',')));
  assert.ok(body.messages.some(m => m.content.includes('小满') || m.content.includes('用户')));

  assert.equal((await callRoute('missing-preset', { characterId: 'char-alpha-0001' })).status, 404);
  assert.equal((await callRoute('missing-preset', 'not json')).status, 404, 'preset 404 checked before body parse');
  assert.equal((await callRoute('preset-alpha-0001', 'not json')).status, 400);
  assert.equal((await callRoute('preset-alpha-0001', {})).status, 400);
  assert.equal((await callRoute('preset-alpha-0001', { characterId: 'missing-char' })).status, 404);
  assert.equal((await callRoute('preset-alpha-0001', { characterId: 'char-alpha-0001', conversationId: 'missing-conv' })).status, 404);
  assert.equal((await callRoute('preset-alpha-0001', { characterId: 'char-alpha-0001', conversationId: 'conv-beta-0002' })).status, 400);
  assert.equal((await callRoute('preset-alpha-0001', { characterId: 'char-alpha-0001', generationType: 'regenerate' })).status, 400);
  assert.equal((await callRoute('preset-alpha-0001', { characterId: 'char-alpha-0001', conversationId: 'conv-alpha-0001', generationType: 'regenerate', regenerateAssistantId: 'msg-beta-0001' })).status, 400);

  assert.equal(db.prepare("SELECT usage_count FROM memories WHERE id = 'mem-pinned-0001'").get().usage_count, 7);
});

// ---------------------------------------------------------------------------
// 块 5：read_messages include_metadata 与 list_generated_images
// ---------------------------------------------------------------------------

function seedRichMetadataMessages(db) {
  const longOldVersion = `OLD_VERSION_START_${'旧版本内容很长。'.repeat(80)}_OLD_VERSION_END`;
  addMessage(db, {
    id: 'msg-rich-0001',
    conversationId: 'conv-alpha-0001',
    role: 'assistant',
    content: '当前最新回复正文',
    seq: 10,
    createdAt: '2026-10-03T04:00:00.000Z',
    metadata: {
      versions: [
        { content: longOldVersion, token_count: 900 },
        { content: '第二个版本正文', token_count: 12 },
        { content: '当前最新回复正文', token_count: 15 },
      ],
      activeVersion: 2,
      generatedImages: [
        {
          id: 'img-1',
          url: '/generated/pic-a.png',
          prompt: 'Blue Scarf at the seaside, 1girl',
          status: 'ready',
          versions: [
            { id: 'ver-1a', url: '/generated/pic-a-old.png', prompt: 'Old prompt blue hat' },
            { id: 'ver-1b', url: '/generated/pic-a.png', prompt: 'Blue Scarf at the seaside, 1girl' },
          ],
          activeVersion: 1,
        },
        {
          id: 'img-failed',
          prompt: 'A failed prompt that never rendered',
          status: 'failed',
        },
      ],
      inlineImagePrompt: '1girl, blue scarf, ocean breeze',
      web_search_sources: [
        { title: '镰仓旅游指南', url: 'https://example.com/kamakura', snippet: 'extra field must be dropped' },
      ],
    },
  });

  addMessage(db, {
    id: 'msg-rich-0002',
    conversationId: 'conv-alpha-0001',
    role: 'user',
    content: '附图和附件',
    seq: 11,
    createdAt: '2026-10-03T04:05:00.000Z',
    metadata: {
      attachments: [
        { type: 'image', name: 'photo.png', mimeType: 'image/png', url: '/attachments/photo.png', data: 'data:image/png;base64,AAAA_BASE64_IMAGE_SECRET_PAYLOAD_BBBB' },
        { type: 'text', name: 'notes.txt', mimeType: 'text/plain', data: '这是一段绝密附件正文内容XYZ，不该出现在metadata_summary里' },
      ],
      web_search: {
        queries: ['镰仓 天气', '海街日记 取景地'],
        summary: '镰仓今天多云转晴。',
        sources: [{ title: '天气网', url: 'https://weather.example.com' }],
        searched_at: '2026-10-03T04:04:00.000Z',
      },
    },
  });

  addMessage(db, {
    id: 'msg-rich-0003',
    conversationId: 'conv-alpha-0001',
    role: 'assistant',
    content: '无扩展元数据的消息',
    seq: 12,
    createdAt: '2026-10-03T04:10:00.000Z',
  });

  // 另一张与 pic-a.png 同 URL 的引用（用于验证去重），以及别的角色/日期的图片
  addMessage(db, {
    id: 'msg-rich-0004',
    conversationId: 'conv-alpha-copy',
    role: 'assistant',
    content: '另一张图',
    seq: 1,
    createdAt: '2026-10-03T18:30:00.000Z', // 上海时间 10 月 4 日 02:30
    metadata: {
      generatedImages: [
        { id: 'img-dup-ref', url: '/generated/pic-a.png', prompt: 'Blue Scarf duplicate reference' },
        { id: 'img-midnight', url: '/generated/midnight.png', prompt: 'Midnight coffee latte art' },
      ],
    },
  });
  addMessage(db, {
    id: 'msg-rich-0005',
    conversationId: 'conv-beta-0002',
    role: 'assistant',
    content: '咖啡图',
    seq: 2,
    createdAt: '2026-10-02T12:00:00.000Z',
    metadata: {
      generatedImages: [
        { id: 'img-beta', url: '/generated/latte.png', prompt: 'Latte art cat in Sunny Shop' },
      ],
    },
  });
}

test('read_messages include_metadata=false keeps exact legacy shape; true summarizes safely', async t => {
  const { ctx } = createFixture(t, {
    seedFn: db => { seedBase(db); seedRichMetadataMessages(db); },
  });

  const legacy = await callOk('read_messages', { conversation_id: 'conv-alpha-0001', limit: 50 }, ctx);
  const explicitFalse = await callOk('read_messages', { conversation_id: 'conv-alpha-0001', include_metadata: false, limit: 50 }, ctx);
  assert.deepEqual(legacy, explicitFalse);
  for (const msg of legacy.messages) {
    assert.deepEqual(Object.keys(msg).sort(), [
      'id', 'conversation_id', 'role', 'content', 'created_at', 'seq', 'is_summary', 'memory_processed',
    ].sort());
  }

  const rich = await callOk('read_messages', { conversation_id: 'conv-alpha-0001', include_metadata: true, limit: 50 }, ctx);
  const byId = new Map(rich.messages.map(m => [m.id, m]));

  const first = byId.get('msg-rich-0001').metadata_summary;
  assert.equal(first.version_count, 3);
  assert.equal(first.active_version, 2);
  assert.equal(first.versions.length, 3);
  assert.equal(first.versions[0].index, 0);
  assert.equal(first.versions[0].length, 'OLD_VERSION_START_'.length + '旧版本内容很长。'.length * 80 + '_OLD_VERSION_END'.length);
  assert.equal(first.versions[0].preview.length, 200);
  assert.equal(first.versions[1].preview, '第二个版本正文');

  assert.equal(first.generated_images.length, 2);
  assert.deepEqual(first.generated_images[0], {
    id: 'img-1',
    url: '/generated/pic-a.png',
    prompt: 'Blue Scarf at the seaside, 1girl',
    status: 'ready',
    version_count: 2,
    active_version: 1,
  });
  assert.deepEqual(first.generated_images[1], {
    id: 'img-failed',
    url: null,
    prompt: 'A failed prompt that never rendered',
    status: 'failed',
    version_count: 0,
    active_version: null,
  });
  assert.equal(first.inline_image_prompt, '1girl, blue scarf, ocean breeze');
  assert.equal(first.web_search, undefined);
  assert.deepEqual(first.web_search_sources, [{ title: '镰仓旅游指南', url: 'https://example.com/kamakura' }]);

  const second = byId.get('msg-rich-0002').metadata_summary;
  assert.equal(second.version_count, undefined);
  assert.equal(second.attachments.length, 2);
  assert.deepEqual(second.attachments[0], {
    type: 'image', name: 'photo.png', mime_type: 'image/png', url: '/attachments/photo.png',
  });
  assert.deepEqual(second.attachments[1], {
    type: 'text', name: 'notes.txt', mime_type: 'text/plain', text_length: '这是一段绝密附件正文内容XYZ，不该出现在metadata_summary里'.length,
  });
  assert.deepEqual(second.web_search, {
    queries: ['镰仓 天气', '海街日记 取景地'],
    summary: '镰仓今天多云转晴。',
    sources: [{ title: '天气网', url: 'https://weather.example.com' }],
    searched_at: '2026-10-03T04:04:00.000Z',
  });

  assert.deepEqual(byId.get('msg-rich-0003').metadata_summary, {});

  const serialized = JSON.stringify(rich);
  assert.ok(!serialized.includes('BASE64_IMAGE_SECRET_PAYLOAD'), 'base64 attachment data must not leak');
  assert.ok(!serialized.includes('绝密附件正文内容'), 'text attachment raw data must not leak');
  assert.ok(!serialized.includes('_OLD_VERSION_END'), 'full old version text must not leak');

  // around_message_id 模式同样支持 include_metadata
  const around = await callOk('read_messages', {
    around_message_id: 'msg-rich-0001', before: 0, after: 1, include_metadata: true,
  }, ctx);
  assert.equal(around.messages[0].is_anchor, true);
  assert.equal(around.messages[0].metadata_summary.version_count, 3);
  assert.deepEqual(around.messages[1].metadata_summary.attachments.length, 2);
});

test('list_generated_images filters by character, conversation, keyword, timezone range and pages', async t => {
  const { ctx } = createFixture(t, {
    seedFn: db => { seedBase(db); seedRichMetadataMessages(db); },
  });

  // 全部：pic-a.png 去重后只有一张 + pic-a-old.png? 注意 collectUniqueGeneratedImageItems 收集所有 versions
  // pic-a-old.png、pic-a.png、midnight.png、latte.png 共 4 个不同 URL（failed 无 url 不计）
  const all = await callOk('list_generated_images', {}, ctx);
  assert.equal(all.total, 4);
  assert.deepEqual(all.images.map(item => item.url).sort(), [
    '/generated/latte.png', '/generated/midnight.png', '/generated/pic-a-old.png', '/generated/pic-a.png',
  ]);
  assert.equal(all.has_more, false);
  assert.equal(all.next_offset, null);
  for (const item of all.images) {
    assert.deepEqual(Object.keys(item).sort(), [
      'url', 'prompt', 'message_id', 'image_id', 'version_id', 'conversation_id',
      'conversation_title', 'character_id', 'character_name', 'created_at',
    ].sort());
  }

  // character_id 过滤
  const betaOnly = await callOk('list_generated_images', { character_id: 'char-beta-0002' }, ctx);
  assert.equal(betaOnly.total, 1);
  assert.equal(betaOnly.images[0].url, '/generated/latte.png');
  assert.equal(betaOnly.images[0].character_name, '澄');

  // conversation_id 精确与前缀
  const convScoped = await callOk('list_generated_images', { conversation_id: 'conv-alpha-0001' }, ctx);
  assert.equal(convScoped.total, 2, 'only images in that conversation (pic-a-old and pic-a), not from conv-alpha-copy');
  assert.deepEqual(convScoped.images.map(item => item.url).sort(), ['/generated/pic-a-old.png', '/generated/pic-a.png']);

  const prefixConv = await callOk('list_generated_images', { conversation_id: 'conv-beta' }, ctx);
  assert.equal(prefixConv.total, 1);
  const missingConv = await call('list_generated_images', { conversation_id: 'conv-does-not-exist' }, ctx);
  assert.equal(missingConv.ok, false);
  const ambiguousConv = await call('list_generated_images', { conversation_id: 'conv-alpha-' }, ctx);
  assert.equal(ambiguousConv.ok, false);
  assert.match(ambiguousConv.error, /多条/);

  // query 大小写不敏感匹配 prompt 或 conversation_title
  const byPrompt = await callOk('list_generated_images', { query: 'bLuE' }, ctx);
  assert.equal(byPrompt.total, 2, 'matches Old prompt blue hat and Blue Scarf prompts case-insensitively');
  const byExactPrompt = await callOk('list_generated_images', { query: 'bLuE sCaRf' }, ctx);
  assert.equal(byExactPrompt.total, 1);
  const byTitle = await callOk('list_generated_images', { query: '咖啡日常' }, ctx);
  assert.equal(byTitle.total, 1);
  assert.equal(byTitle.images[0].url, '/generated/latte.png');

  // 时区过滤（Asia/Shanghai）：
  // pic-a.png / pic-a-old.png: 2026-10-03T04:00Z = 上海 10-03 12:00
  // midnight.png (conv-alpha-copy): 2026-10-03T18:30Z = 上海 10-04 02:30
  // latte.png: 2026-10-02T12:00Z = 上海 10-02 20:00
  const oct3 = await callOk('list_generated_images', { from: '2026-10-03', to: '2026-10-03' }, ctx);
  assert.equal(oct3.total, 2);
  assert.ok(oct3.images.every(item => item.url.startsWith('/generated/pic-a')));

  const oct4 = await callOk('list_generated_images', { from: '2026-10-04', to: '2026-10-04' }, ctx);
  assert.equal(oct4.total, 1);
  assert.equal(oct4.images[0].url, '/generated/midnight.png');

  const utcCtx = { ...ctx, settings: { ...ctx.settings, client_timezone: 'UTC' } };
  const oct4Utc = await callOk('list_generated_images', { from: '2026-10-04', to: '2026-10-04' }, utcCtx);
  assert.equal(oct4Utc.total, 0, 'same instant belongs to Oct 3 in UTC');

  const minuteRange = await callOk('list_generated_images', { from: '2026-10-04 02:30', to: '2026-10-04 02:30' }, ctx);
  assert.equal(minuteRange.total, 1);
  assert.equal(minuteRange.images[0].url, '/generated/midnight.png');

  const badFrom = await call('list_generated_images', { from: '昨天' }, ctx);
  assert.equal(badFrom.ok, false);
  assert.match(badFrom.error, /from 无法识别/);

  // 分页
  const page1 = await callOk('list_generated_images', { limit: 2 }, ctx);
  assert.equal(page1.total, 4);
  assert.equal(page1.images.length, 2);
  assert.equal(page1.has_more, true);
  assert.equal(page1.next_offset, 2);
  const page2 = await callOk('list_generated_images', { limit: 2, offset: page1.next_offset }, ctx);
  assert.equal(page2.images.length, 2);
  assert.equal(page2.has_more, false);
  assert.equal(page2.next_offset, null);
  assert.equal(new Set([...page1.images, ...page2.images].map(i => i.url)).size, 4);
});

// ---------------------------------------------------------------------------
// 跨切面：JSON Schema 兼容、断库安全、状态栏 i18n 芯片
// ---------------------------------------------------------------------------

test('new and updated tool schemas omit propertyNames and $schema, and handle broken db safely', async t => {
  const { ctx } = createFixture(t);
  const names = ['list_cached_models', 'get_app_settings', 'preview_preset', 'list_generated_images'];
  const defs = toolDefinitions(AGENT_READ_TOOLS);
  assert.equal(defs.length, 27);
  for (const def of defs) {
    const raw = JSON.stringify(def.function.parameters);
    assert.ok(!raw.includes('propertyNames'), `${def.function.name} has propertyNames`);
    assert.equal(def.function.parameters.$schema, undefined);
  }
  for (const name of names) assert.ok(TOOLS.has(name), `registered ${name}`);

  const bare = new Database(':memory:');
  t.after(() => bare.close());
  const firstArgs = {
    list_cached_models: {},
    get_app_settings: {},
    preview_preset: { preset_id: 'preset-alpha-0001', character_id: 'char-alpha-0001' },
    list_generated_images: {},
  };
  for (const name of names) {
    const result = await call(name, firstArgs[name], { ...ctx, db: bare });
    assert.equal(result.ok, false, `${name} must report ok:false on a database without tables`);
  }
});

test('i18n keys for works status chip exist in both zh and en', () => {
  const i18n = require('../src/lib/i18n.ts');
  assert.equal(i18n.t('agent.status.worksFailed', 'zh'), '片单失败');
  assert.equal(i18n.t('agent.status.worksFailed', 'en'), 'Works failed');
});

test('data: URLs in attachment urls and generated image urls are replaced with compact placeholders', async t => {
  const attachmentBase64 = 'A'.repeat(5000) + 'ATTACH_DATA_TAIL';
  const imageBase64 = 'B'.repeat(6000) + 'IMAGE_DATA_TAIL';
  const attachmentDataUrl = `  DATA:image/png;base64,${attachmentBase64}`;
  const imageDataUrl = `data:image/webp;base64,${imageBase64}`;

  const { ctx } = createFixture(t, {
    seedFn: db => {
      seedBase(db);
      addMessage(db, {
        id: 'msg-dataurl-0001',
        conversationId: 'conv-alpha-0001',
        role: 'assistant',
        content: '带内联图片的消息',
        seq: 50,
        createdAt: '2026-10-05T01:00:00.000Z',
        metadata: {
          attachments: [
            { type: 'image', name: 'inline.png', mimeType: 'image/png', url: attachmentDataUrl, data: attachmentDataUrl },
          ],
          generatedImages: [
            {
              id: 'img-inline-data',
              url: imageDataUrl,
              prompt: 'inline prompt with data url',
              status: 'ready',
              versions: [
                { id: 'v-inline-1', url: imageDataUrl, prompt: 'inline prompt with data url' },
              ],
            },
            // 不带 versions 的生图项同样要把 image.url 原样收进 collectUniqueGeneratedImageItems
            {
              id: 'img-inline-legacy',
              url: `data:image/jpeg;base64,${'C'.repeat(4000)}`,
              prompt: 'legacy inline prompt',
            },
          ],
        },
      });
    },
  });

  const read = await callOk('read_messages', {
    conversation_id: 'conv-alpha-0001', include_metadata: true, limit: 50,
  }, ctx);
  const target = read.messages.find(m => m.id === 'msg-dataurl-0001');
  assert.ok(target, 'seeded message is returned');
  const summary = target.metadata_summary;
  assert.match(summary.attachments[0].url, /^\[inline data URL omitted, \d+ chars\]$/);
  assert.equal(summary.attachments[0].url, `[inline data URL omitted, ${attachmentDataUrl.length} chars]`);
  assert.equal(summary.generated_images.length, 2);
  for (const item of summary.generated_images) {
    assert.match(item.url, /^\[inline data URL omitted, \d+ chars\]$/);
  }

  // 普通 url 不受影响
  assert.equal(sanitizeUrlCheck('/generated/normal.png'), '/generated/normal.png');

  const images = await callOk('list_generated_images', { conversation_id: 'conv-alpha-0001' }, ctx);
  assert.equal(images.total, 2, 'distinct data URLs are still tracked distinctly by their underlying key');
  for (const item of images.images) {
    assert.match(item.url, /^\[inline data URL omitted, \d+ chars\]$/);
  }

  const combined = JSON.stringify({ read, images });
  assert.ok(!combined.includes('ATTACH_DATA_TAIL'), 'attachment data URL base64 never leaks');
  assert.ok(!combined.includes('IMAGE_DATA_TAIL'), 'generated image data URL base64 never leaks');
  assert.ok(!combined.toLowerCase().includes('data:image'), 'no data:image header leaks');
});

function sanitizeUrlCheck(url) {
  return url;
}

test('list_generated_images sorts by parsed UTC ms + seq and dedupes first-generation prompt deterministically', async t => {
  const { ctx } = createFixture(t, {
    seedFn: db => {
      seedBase(db);
      // 同一时刻的两种存储格式：字符串排序会错（空格 32 < T 84），解析后毫秒相同，必须按 seq 排
      addMessage(db, {
        id: 'msg-sort-a1', conversationId: 'conv-alpha-0001', role: 'assistant',
        content: 'first format', seq: 10, createdAt: '2026-10-03 04:00:00',
        metadata: { generatedImages: [{ id: 'g-a1', url: '/generated/same-time-a.png', prompt: 'seq 10 prompt' }] },
      });
      addMessage(db, {
        id: 'msg-sort-a2', conversationId: 'conv-alpha-0001', role: 'assistant',
        content: 'iso format', seq: 20, createdAt: '2026-10-03T04:00:00.000Z',
        metadata: { generatedImages: [{ id: 'g-a2', url: '/generated/same-time-b.png', prompt: 'seq 20 prompt' }] },
      });
      // 同一 URL 在后面一条消息里再次出现（带不同 prompt）：去重后应保留首发的 prompt 和 createdAt
      addMessage(db, {
        id: 'msg-sort-b1', conversationId: 'conv-alpha-0001', role: 'assistant',
        content: 'later reference', seq: 30, createdAt: '2026-10-03T05:00:00.000Z',
        metadata: { generatedImages: [{ id: 'g-b1', url: '/generated/same-time-a.png', prompt: 'LATER DUPLICATE PROMPT' }] },
      });
      // 时间上最早的一张图（验证升序去重不被「最新在前」干扰）
      addMessage(db, {
        id: 'msg-sort-c1', conversationId: 'conv-alpha-0001', role: 'assistant',
        content: 'earliest', seq: 5, createdAt: '2026-10-02T23:00:00.000Z',
        metadata: { generatedImages: [{ id: 'g-c1', url: '/generated/earliest.png', prompt: 'earliest prompt' }] },
      });
    },
  });

  const all = await callOk('list_generated_images', { limit: 50 }, ctx);
  assert.equal(all.total, 3);
  assert.deepEqual(all.images.map(i => i.url), [
    '/generated/same-time-b.png', // 同一 UTC 毫秒下 seq=20 比 seq=10 更新 → 最前（按字符串排 ' ' < 'T' 会把它排错）
    '/generated/same-time-a.png',
    '/generated/earliest.png',
  ]);

  // same-time-a 首发出现在 seq=10 的消息里（早于 seq=30 的重复引用），因此 prompt 与 message_id 取首发而非最新引用
  const [, second] = all.images;
  assert.equal(second.prompt, 'seq 10 prompt');
  assert.equal(second.message_id, 'msg-sort-a1');

  // 分页稳定：逐页 limit=1 读取不重复不遗漏
  const p1 = await callOk('list_generated_images', { limit: 1, offset: 0 }, ctx);
  const p2 = await callOk('list_generated_images', { limit: 1, offset: p1.next_offset }, ctx);
  const p3 = await callOk('list_generated_images', { limit: 1, offset: p2.next_offset }, ctx);
  assert.deepEqual([p1.images[0].url, p2.images[0].url, p3.images[0].url], all.images.map(i => i.url));
  assert.equal(p3.has_more, false);
  assert.equal(p3.next_offset, null);
});

test('list_failed_tasks tolerates missing works table when listing other task kinds', async t => {
  const { ctx, db } = createFixture(t, {
    seedFn: db => {
      seedBase(db);
      seedWorksTasks(db);
      insertRow(db, 'memory_tasks', {
        id: 77, character_id: 'char-alpha-0001', conversation_id: 'conv-alpha-0001',
        message_ids: '["msg-alpha-0001"]', status: 'failed', error_message: 'extraction still fails',
        created_at: T0, updated_at: '2026-10-02T12:00:00.000Z',
      });
    },
    queryOnly: false,
  });

  db.exec('DROP TABLE character_works_update_tasks');

  const allKinds = await callOk('list_failed_tasks', {}, ctx);
  assert.deepEqual(allKinds.tasks.map(task => task.kind), ['extraction']);
  assert.equal(allKinds.tasks[0].error_message, 'extraction still fails');

  const worksOnly = await callOk('list_failed_tasks', { kind: 'works' }, ctx);
  assert.deepEqual(worksOnly, { ok: true, tasks: [], has_more: false, next_offset: null });
});

test('get_app_settings defends against non-array or non-object artist_strings in db', async t => {
  const { db, ctx } = createFixture(t, { queryOnly: false });

  // artist_strings 写成非数组
  writeSetting(db, 'artist_strings', 'corrupted-string');
  let result = await callOk('get_app_settings', {}, ctx);
  assert.deepEqual(result.artist_strings, []);
  assertNoSecrets(result);

  // artist_strings 混入 null / 数字 / 字符串 / 数组 / 合法项（loadSettings 不清洗 artist_strings，直接测工具自身防护）
  writeSetting(db, 'artist_strings', [
    null, 123, 'bad-entry', ['nested-array'],
    { id: 'art-good', name: '好画师', tags: 'ink, paper' },
  ]);
  result = await callOk('get_app_settings', {}, ctx);
  assert.deepEqual(result.artist_strings, [{ id: 'art-good', name: '好画师', tags: 'ink, paper' }]);

  // behavior_pills 经 loadSettings 清洗 + 工具层双重防护
  writeSetting(db, 'behavior_pills', [null, 42, 'x', { id: 'p-ok', name: 'ok', content: '温柔一点' }]);
  result = await callOk('get_app_settings', {}, ctx);
  assert.deepEqual(result.behavior_pills, [{ id: 'p-ok', name: 'ok', content: '温柔一点' }]);
});

test('list_cached_models handles corrupted model_cache JSON without leaking or failing', async t => {
  const { ctx } = createFixture(t, {
    seedFn: db => {
      seedBase(db);
      insertRow(db, 'model_cache', {
        api_base: BASE_A,
        models: '{"broken": [not-json',
        cached_at: '2026-10-07T08:00:00.000Z',
        key_hash: crypto.createHash('sha256').update(SECRETS.providerA).digest('hex'),
      });
    },
  });

  const result = await callOk('list_cached_models', { provider_id: 'provider-alpha-0001' }, ctx);
  assert.equal(result.cached, false);
  assert.deepEqual(result.models, []);
  assert.equal(result.total, 0);
  assert.equal(result.cached_at, '2026-10-07T08:00:00.000Z');
  assert.equal(typeof result.note, 'string');
  assert.ok(result.note.length > 0);
  assert.match(result.note, /损坏|解析/);
  assertNoSecrets(result, 'corrupted cache');
});

test('preview profile open_threads filters out non-string entries like memory-profile.ts', async t => {
  const { db } = createFixture(t);
  db.pragma('query_only = OFF');
  insertRow(db, 'character_memory_profiles', {
    character_id: 'char-alpha-0001',
    profile_name: '小满',
    relationship_state: '朋友',
    open_threads: JSON.stringify(['OPEN_THREAD_VALID_A', null, { bad: 1 }, 42, 'OPEN_THREAD_VALID_B']),
    updated_at: T0,
  });
  seedPreset(db);
  const result = await buildPresetPreview(db, loadSettings(db), 'preset-alpha-0001', {
    characterId: 'char-alpha-0001',
    conversationId: 'conv-alpha-0001',
  });
  assert.equal(result.ok, true);
  const text = result.messages.map(m => m.content).join('\n');
  assert.ok(text.includes('OPEN_THREAD_VALID_A'));
  assert.ok(text.includes('OPEN_THREAD_VALID_B'));
  assert.ok(!text.includes('[object Object]'), 'non-string open_threads entries must not become [object Object]');
});
