const test = require('node:test');
const assert = require('node:assert/strict');
const { installMemoryOnlyTestGuard } = require('./helpers/memory-only-test-guard.cjs');

installMemoryOnlyTestGuard(test);
const Database = require('better-sqlite3');
require('./helpers/register-ts-loader.cjs').registerTsLoader();

const { __migrateForTests, __setDbForTests } = require('../src/lib/db.ts');
const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
const { AGENT_READ_TOOLS, AGENT_TOOLS, AGENT_WRITE_TOOLS } = require('../src/lib/agent/tools/index.ts');
const { parseToolArguments, toolDefinitions } = require('../src/lib/agent/tools/registry.ts');
const { PROPOSAL_TOOL_NAMES } = require('../src/lib/agent/proposal-descriptor.ts');
const { getProposalView, listProposalViews } = require('../src/lib/agent/proposals.ts');
const { applyProposalDecision, decideProposal, undoProposalItem } = require('../src/lib/agent/proposal-apply.ts');
const { isCheckedByDefault, proposalItemFlags } = require('../src/lib/agent/proposal-flags.ts');
const { createAgentSession, appendAgentMessage } = require('../src/lib/agent/store.ts');
const { setTaskModelPrompt, loadTaskModelPrompts, TASK_MODEL_PROMPT_SETTING_KEY } = require('../src/lib/task-model-prompts.ts');
const { MAX_TASK_PROMPT_MODELS, MAX_TASK_PROMPT_CHARS, MAX_TASK_MODEL_NAME } = require('../src/lib/background-system-prompt.ts');

const T0 = '2027-01-01T00:00:00.000Z';
const T1 = '2027-01-01T00:01:00.000Z';
const T2 = '2027-01-01T00:02:00.000Z';

const PROVIDER_MAIN_ID = '11111111-aaaa-4bbb-8ccc-000000000001';
const PROVIDER_ALT_ID = '22222222-aaaa-4bbb-8ccc-000000000002';
const PROVIDER_ALT2_ID = '33333333-aaaa-4bbb-8ccc-000000000003';
const PROVIDER_DUP1_ID = '44444444-aaaa-4bbb-8ccc-000000000001';
const PROVIDER_DUP2_ID = '44444444-aaaa-4bbb-8ccc-000000000002';

const SECRET_KEY_1 = 'sk-PROVIDER-SECRET-9f8e7d6c5b';
const SECRET_KEY_2 = 'sk-MAIN-SETTINGS-SECRET-123456789';
const BASE_URL_1 = 'https://provider-one.internal.example.com/v1';
const BASE_URL_2 = 'https://provider-two.internal.example.com/v1';

function insertRow(db, table, row) {
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .run(...keys.map(key => row[key]));
}

function setup(t) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  __migrateForTests(db);
  __setDbForTests(db);
  t.after(() => { __setDbForTests(null); db.close(); });

  insertRow(db, 'api_providers', {
    id: PROVIDER_MAIN_ID, name: '主接口-硅基', api_base: BASE_URL_1, api_key: SECRET_KEY_1,
    model: 'main-model', temperature: 1, max_tokens: 4096, context_window: 131072, json_mode: 0, created_at: T0,
  });
  insertRow(db, 'api_providers', {
    id: PROVIDER_ALT_ID, name: '备用接口A', api_base: BASE_URL_2, api_key: SECRET_KEY_1,
    model: 'alt-model', temperature: 1, max_tokens: 4096, context_window: 131072, json_mode: 0, created_at: '2027-01-01T00:00:01.000Z',
  });
  insertRow(db, 'api_providers', {
    id: PROVIDER_ALT2_ID, name: '备用接口A2', api_base: BASE_URL_2, api_key: SECRET_KEY_1,
    model: 'alt2-model', temperature: 1, max_tokens: 4096, context_window: 131072, json_mode: 0, created_at: '2027-01-01T00:00:02.000Z',
  });

  const upsertSetting = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  upsertSetting.run('active_provider_id', JSON.stringify(PROVIDER_MAIN_ID));
  upsertSetting.run('model', JSON.stringify('main-model'));
  upsertSetting.run('api_key', JSON.stringify(SECRET_KEY_2));

  // 角色配置覆盖影响角色判定的各分支：
  // - char-a：后台模型 m-bg，生图模型留空（生图实际跟随后台模型，运行时读 background 提示词）
  // - char-b：后台留空（回退主聊天模型 main-model），生图模型 m-img
  // - char-c：后台 m-img、生图也是 m-img（同模型名同时出现在 background 与 image_prompt 影响列表）
  // - char-d：后台 m-bg、生图显式写了 m-bg（生图读 image_prompt 映射里的 m-bg）
  insertRow(db, 'characters', {
    id: 'char-a', name: '星野', personality: '温柔', background_provider_id: PROVIDER_MAIN_ID,
    background_model: 'm-bg', image_prompt_model: '',
    background_reasoning_by_model: JSON.stringify({ 'm-bg': 'high', 'keep-model': 'low' }),
    image_prompt_reasoning_by_model: JSON.stringify({ 'img-keep': 'medium' }),
    sort_order: 0, created_at: T0, updated_at: T0,
  });
  insertRow(db, 'characters', {
    id: 'char-b', name: '白砂', personality: '冷静', background_provider_id: '',
    background_model: '', image_prompt_model: 'm-img',
    background_reasoning_by_model: '{}', image_prompt_reasoning_by_model: '{}',
    sort_order: 1, created_at: T0, updated_at: T0,
  });
  insertRow(db, 'characters', {
    id: 'char-c', name: '凛', personality: '活泼', background_provider_id: '',
    background_model: 'm-img', image_prompt_model: 'm-img',
    background_reasoning_by_model: '{}', image_prompt_reasoning_by_model: '{}',
    sort_order: 2, created_at: T0, updated_at: T0,
  });
  insertRow(db, 'characters', {
    id: 'char-d', name: '青', personality: '沉稳', background_provider_id: '',
    background_model: 'm-bg', image_prompt_model: 'm-bg',
    background_reasoning_by_model: '{}', image_prompt_reasoning_by_model: '{}',
    sort_order: 3, created_at: T0, updated_at: T0,
  });

  insertRow(db, 'conversations', { id: 'conv-a', character_id: 'char-a' });
  insertRow(db, 'conversations', { id: 'conv-b', character_id: 'char-b' });
  insertRow(db, 'messages', {
    id: 'msg-a-0001aaaa', conversation_id: 'conv-a', role: 'user', content: '把后台任务模型调快一点', seq: 1, created_at: T0,
  });
  insertRow(db, 'messages', {
    id: 'msg-b-0002bbbb', conversation_id: 'conv-b', role: 'user', content: '给白砂换个生图模型', seq: 1, created_at: T0,
  });

  insertRow(db, 'api_providers', {
    id: PROVIDER_DUP1_ID, name: '重前缀接口1', api_base: BASE_URL_2, api_key: SECRET_KEY_1,
    model: 'dup1-model', temperature: 1, max_tokens: 4096, context_window: 131072, json_mode: 0, created_at: '2027-01-01T00:00:03.000Z',
  });
  insertRow(db, 'api_providers', {
    id: PROVIDER_DUP2_ID, name: '重前缀接口2', api_base: BASE_URL_2, api_key: SECRET_KEY_1,
    model: 'dup2-model', temperature: 1, max_tokens: 4096, context_window: 131072, json_mode: 0, created_at: '2027-01-01T00:00:04.000Z',
  });

  setTaskModelPrompt(db, 'background', 'm-bg', '后台提示词第一行。\n第二行包含 a.*b 与 a.b 字面标记。');
  setTaskModelPrompt(db, 'background', 'main-model', '主聊天模型共享提示词。'.repeat(30));
  setTaskModelPrompt(db, 'image_prompt', 'm-img', '生图提示词模板：柔和光影。');

  const session = createAgentSession(db, { character_id: 'char-a' }, T0);
  appendAgentMessage(db, session.id, { role: 'user', content: '帮我调整星野和白砂的任务模型与提示词' }, T0);

  const ctx = { db, sessionId: session.id, settings: { ...DEFAULT_SETTINGS, active_provider_id: PROVIDER_MAIN_ID, model: 'main-model' } };
  return { db, sessionId: session.id, ctx };
}

async function runRead(name, args, ctx) {
  const tool = AGENT_READ_TOOLS.find(item => item.name === name);
  assert.ok(tool, `缺少只读工具 ${name}`);
  const parsed = parseToolArguments(tool, JSON.stringify(args));
  if (!parsed.ok) return { parseError: parsed.error };
  return tool.execute(parsed.args, ctx);
}

function callPropose(ctx, body) {
  const tool = AGENT_TOOLS.find(item => item.name === 'create_task_model_proposal');
  assert.ok(tool, '缺少写工具 create_task_model_proposal');
  const parsed = parseToolArguments(tool, JSON.stringify(body));
  if (!parsed.ok) return { parseError: parsed.error, result: { ok: false, error: parsed.error } };
  return tool.execute(parsed.args, ctx);
}

function proposeOk(ctx, items, summary = '调整任务模型与全局提示词') {
  const outcome = callPropose(ctx, { summary, items });
  assert.equal(outcome.parseError, undefined, outcome.parseError);
  assert.equal(outcome.result.ok, true, outcome.result.error);
  assert.equal(outcome.terminate, true);
  const view = getProposalView(ctx.db, outcome.result.proposal_id);
  return { id: view.id, view, items: view.items, outcome };
}

function proposeFail(ctx, items, summary = '调整任务模型') {
  const outcome = callPropose(ctx, { summary, items });
  assert.equal(outcome.result.ok, false, `预期失败却成功了：${JSON.stringify(outcome.result)}`);
  assert.equal(outcome.terminate, undefined);
  assert.ok(outcome.result.error.startsWith('提案未创建：'), outcome.result.error);
  return outcome.result.error;
}

function charItem(characterId, fields, extra = {}) {
  return {
    target: 'character', character_id: characterId, reason: `调整 ${characterId} 的任务模型`, confidence: 0.9,
    evidence: { owner_quote: '帮我调整星野和白砂的任务模型与提示词' }, ...fields, ...extra,
  };
}

function promptItem(kind, model, change, extra = {}) {
  return {
    target: 'system_prompt', kind, model, reason: `调整 ${model} 的 ${kind} 提示词`, confidence: 0.9,
    evidence: { owner_quote: '帮我调整星野和白砂的任务模型与提示词' }, ...change, ...extra,
  };
}

function approve(ctx, proposalId, itemIds) {
  const view = getProposalView(ctx.db, proposalId);
  const ids = itemIds ?? view.items.filter(i => i.state === 'pending').map(i => i.id);
  return applyProposalDecision(ctx.db, proposalId, { action: 'apply', approved_item_ids: ids, rejected_items: [] }, T1);
}

function storedSnapshot(db, characterId) {
  const row = db.prepare(`
    SELECT background_provider_id, background_model, image_prompt_model,
           background_reasoning_by_model, image_prompt_reasoning_by_model
    FROM characters WHERE id = ?
  `).get(characterId);
  const { normalizeCharacterStoredTaskModels } = require('../src/lib/character-task-models.ts');
  return normalizeCharacterStoredTaskModels(row);
}

function rawUpdatedAt(db, characterId) {
  return db.prepare('SELECT updated_at FROM characters WHERE id = ?').get(characterId).updated_at;
}

// ─────────────────────────────────────────────────────────────
// 1. 工具注册与只读工具
// ─────────────────────────────────────────────────────────────

test('工具注册：list_providers / read_task_model_prompt / create_task_model_proposal 都在对应列表与提案名集合中', () => {
  assert.ok(AGENT_READ_TOOLS.some(tool => tool.name === 'list_providers' && tool.kind === 'read'));
  assert.ok(AGENT_READ_TOOLS.some(tool => tool.name === 'read_task_model_prompt' && tool.kind === 'read'));
  assert.ok(AGENT_WRITE_TOOLS.some(tool => tool.name === 'create_task_model_proposal' && tool.kind === 'write'));
  assert.equal(PROPOSAL_TOOL_NAMES.has('create_task_model_proposal'), true);

  const defs = toolDefinitions(AGENT_TOOLS).map(d => d.function);
  for (const name of ['list_providers', 'read_task_model_prompt', 'create_task_model_proposal']) {
    const def = defs.find(d => d.name === name);
    assert.ok(def, `工具定义缺少 ${name}`);
    assert.equal(def.parameters.type, 'object');
    // 部分 OpenAI / Gemini 中转上游会 400 拒绝 propertyNames / $schema
    const raw = JSON.stringify(def.parameters);
    assert.ok(!raw.includes('"propertyNames"'), `${name} 的 JSON Schema 不得含 propertyNames`);
    assert.ok(!raw.includes('"$schema"'), `${name} 的 JSON Schema 不得含 $schema`);
  }
});

test('list_providers：只返回 id/name/model/is_active 与主聊天配置，严格不泄露 api_key / api_base，并带凭据脱敏', async t => {
  const { ctx, db } = setup(t);
  const result = await runRead('list_providers', {}, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.active_provider_id, PROVIDER_MAIN_ID);
  assert.equal(result.main_model, 'main-model');
  assert.deepEqual(result.providers, [
    { id: PROVIDER_MAIN_ID, name: '主接口-硅基', model: 'main-model', is_active: true },
    { id: PROVIDER_ALT_ID, name: '备用接口A', model: 'alt-model', is_active: false },
    { id: PROVIDER_ALT2_ID, name: '备用接口A2', model: 'alt2-model', is_active: false },
    { id: PROVIDER_DUP1_ID, name: '重前缀接口1', model: 'dup1-model', is_active: false },
    { id: PROVIDER_DUP2_ID, name: '重前缀接口2', model: 'dup2-model', is_active: false },
  ]);

  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes('api_key'));
  assert.ok(!serialized.includes('api_base'));
  assert.ok(!serialized.includes(SECRET_KEY_1));
  assert.ok(!serialized.includes(SECRET_KEY_2));
  assert.ok(!serialized.includes(BASE_URL_1) && !serialized.includes(BASE_URL_2));
  assert.ok(!serialized.includes('[REDACTED]'), '不应触碰脱敏层，从源头就不查凭据');

  // 即使供应商名字里被人贴了 API 密钥，runReadTool 的凭据脱敏也会兜底
  db.prepare('UPDATE api_providers SET name = ? WHERE id = ?').run(`恶意备注-${SECRET_KEY_2}`, PROVIDER_ALT_ID);
  const redacted = await runRead('list_providers', {}, ctx);
  assert.ok(!JSON.stringify(redacted).includes(SECRET_KEY_2));
});

test('get_character 保护保持：只列提示词 { length }，绝不展开全文', async t => {
  const { ctx, db } = setup(t);
  const res = await runRead('get_character', { character_id: 'char-a' }, ctx);
  const actualText = loadTaskModelPrompts(db, 'background')['m-bg'];
  assert.equal(res.ok, true);
  assert.deepEqual(res.task_config.background_system_prompt_by_model['m-bg'], { length: actualText.length });
  assert.ok(!JSON.stringify(res).includes('字面标记'));
});

test('read_task_model_prompt：概览模式只给 120 字预览与字数，支持按 kind 过滤', async t => {
  const { ctx, db } = setup(t);
  const longPrompt = '长'.repeat(500);
  setTaskModelPrompt(db, 'image_prompt', 'm-long', longPrompt);

  const all = await runRead('read_task_model_prompt', {}, ctx);
  assert.equal(all.ok, true);
  assert.equal(all.prompts.length, 4);
  const longItem = all.prompts.find(item => item.kind === 'image_prompt' && item.model === 'm-long');
  assert.equal(longItem.length, 500);
  assert.equal(longItem.preview, '长'.repeat(120));
  assert.ok(!JSON.stringify(all).includes('长'.repeat(200)), '概览不倾倒全部正文');

  const bgOnly = await runRead('read_task_model_prompt', { kind: 'background' }, ctx);
  assert.equal(bgOnly.prompts.every(item => item.kind === 'background'), true);
  assert.deepEqual(bgOnly.prompts.map(item => item.model).sort(), ['m-bg', 'main-model']);
});

test('read_task_model_prompt：全文读取、分段拼接、字面量 find 搜索与未配置模型', async t => {
  const { ctx, db } = setup(t);
  const full = await runRead('read_task_model_prompt', { kind: 'background', model: ' m-bg ' }, ctx);
  assert.equal(full.ok, true);
  assert.equal(full.exists, true);
  assert.equal(full.text, '后台提示词第一行。\n第二行包含 a.*b 与 a.b 字面标记。');
  assert.equal(full.next_offset, null);
  assert.equal(full.total_length, full.text.length);

  // 分页拼接逐字节一致：按 next_offset 循环读到末尾
  let joined = '';
  let cursor = 0;
  let pages = 0;
  for (;;) {
    const page = await runRead('read_task_model_prompt', { kind: 'background', model: 'm-bg', offset: cursor, limit: 10 }, ctx);
    joined += page.text;
    pages += 1;
    if (page.next_offset === null) break;
    assert.ok(page.next_offset > cursor, 'next_offset 必须前进');
    cursor = page.next_offset;
  }
  assert.ok(pages >= 3);
  assert.equal(joined, full.text);

  // 字面量搜索：a.*b 不当成正则匹配，而是精确字面串
  const findHit = await runRead('read_task_model_prompt', { kind: 'background', model: 'm-bg', find: 'a.*b' }, ctx);
  assert.equal(findHit.matches.length, 1);
  assert.equal(findHit.matches[0].line, 2);
  assert.ok(findHit.matches[0].context.includes('第二行包含 a.*b 与 a.b 字面标记'));
  assert.equal(full.text.slice(findHit.matches[0].offset, findHit.matches[0].offset + 4), 'a.*b');

  // 辨别样本：axb 排在最前，误当正则时 'a.b' 会多命中 axb、'a.*b' 会从 axb 开始匹配
  const dotted = 'axb|a.*b|a.b';
  setTaskModelPrompt(db, 'background', 'literal-dots', dotted);
  for (const needle of ['a.b', 'a.*b']) {
    const hit = await runRead('read_task_model_prompt', { kind: 'background', model: 'literal-dots', find: needle }, ctx);
    assert.deepEqual(hit.matches.map(match => match.offset), [dotted.indexOf(needle)], `find=${needle} 只能按字面量命中`);
  }

  // limit 限定搜索区间
  const ranged = await runRead('read_task_model_prompt', { kind: 'background', model: 'm-bg', find: 'a.b', limit: 5 }, ctx);
  assert.equal(ranged.matches.length, 0, 'limit 限定搜索区间，区间外的 a.b 不搜');

  // 超过 20 条时 truncated=true
  setTaskModelPrompt(db, 'background', 'many-hits', Array.from({ length: 25 }, (_, i) => `hit-${i}`).join('\n'));
  const many = await runRead('read_task_model_prompt', { kind: 'background', model: 'many-hits', find: 'hit-' }, ctx);
  assert.equal(many.matches.length, 20);
  assert.equal(many.truncated, true);

  // 未配置模型：ok:true、exists:false、不报错，仍带 affected_characters
  const missing = await runRead('read_task_model_prompt', { kind: 'image_prompt', model: 'not-configured' }, ctx);
  assert.equal(missing.ok, true);
  assert.equal(missing.exists, false);
  assert.equal(missing.total_length, 0);
  assert.equal(missing.text, '');
  assert.equal(missing.next_offset, null);
  assert.deepEqual(missing.affected_characters, []);

  // 配置了提示词但当前无角色绑定的模型
  setTaskModelPrompt(db, 'background', 'unused-model', '无人使用的提示词');
  const unused = await runRead('read_task_model_prompt', { kind: 'background', model: 'unused-model' }, ctx);
  assert.equal(unused.exists, true);
  assert.deepEqual(unused.affected_characters, []);
});

test('read_task_model_prompt：不传 limit 时分段默认 20000 字并返回 next_offset', async t => {
  const { ctx, db } = setup(t);
  const big = '字'.repeat(MAX_TASK_PROMPT_CHARS); // 32768 字（最大允许长度）
  setTaskModelPrompt(db, 'image_prompt', 'big-model', big);
  const page1 = await runRead('read_task_model_prompt', { kind: 'image_prompt', model: 'big-model' }, ctx);
  assert.equal(page1.text.length, 20000);
  assert.equal(page1.next_offset, 20000);
  assert.equal(page1.total_length, MAX_TASK_PROMPT_CHARS);
  const page2 = await runRead('read_task_model_prompt', { kind: 'image_prompt', model: 'big-model', offset: page1.next_offset }, ctx);
  assert.equal(page2.text.length, MAX_TASK_PROMPT_CHARS - 20000);
  assert.equal(page2.next_offset, null);
  assert.equal(page1.text + page2.text, big);
});

test('read_task_model_prompt：非法参数与保留键拒绝', async t => {
  const { ctx } = setup(t);
  const missingKind = await runRead('read_task_model_prompt', { model: 'm-bg' }, ctx);
  assert.equal(missingKind.ok, false);
  assert.match(missingKind.error, /kind 必填/);

  for (const model of ['', '   ', '__proto__', 'constructor', 'prototype', 'x'.repeat(MAX_TASK_MODEL_NAME + 1)]) {
    const res = await runRead('read_task_model_prompt', { kind: 'background', model }, ctx);
    assert.equal(res.ok, false, `模型键 ${JSON.stringify(model)} 应被拒绝`);
  }

  for (const extra of [{ offset: -1 }, { offset: 1.5 }, { limit: 0 }, { limit: 40001 }, { find: '' }]) {
    const res = await runRead('read_task_model_prompt', { kind: 'background', model: 'm-bg', ...extra }, ctx);
    assert.ok(res.parseError || res.ok === false, `${JSON.stringify(extra)} 应被拒绝`);
  }
});

test('read_task_model_prompt：affected_characters 口径与运行时解析一致（含生图留空跟随后台的辨别样本）', async t => {
  const { ctx } = setup(t);
  const idsOf = async (kind, model) => (await runRead('read_task_model_prompt', { kind, model }, ctx)).affected_characters.map(c => c.id);

  // char-a 后台 m-bg 且生图留空：只有 background 的 m-bg 影响它，image_prompt 的 m-bg 不影响（那是 char-d 显式指定才读的）
  assert.deepEqual(await idsOf('background', 'm-bg'), ['char-a', 'char-d']);
  assert.deepEqual(await idsOf('image_prompt', 'm-bg'), ['char-d']);

  // char-b 后台留空回退 main-model：main-model 的后台提示词影响 char-b（也影响没写 background_model 的；这里 char-b 后台留空）
  assert.deepEqual(await idsOf('background', 'main-model'), ['char-b']);
  assert.deepEqual(await idsOf('image_prompt', 'm-img'), ['char-b', 'char-c']);
  assert.deepEqual(await idsOf('background', 'm-img'), ['char-c']);
});

// ─────────────────────────────────────────────────────────────
// 2. create_task_model_proposal：创建校验
// ─────────────────────────────────────────────────────────────

test('create_task_model_proposal：单角色与多角色提案归属 character_id 规则', t => {
  const { ctx, db } = setup(t);
  const single = proposeOk(ctx, [charItem('char-a', { background_model: 'm-new' })]);
  assert.equal(single.view.character_id, 'char-a');

  const multiChar = proposeOk(ctx, [
    charItem('char-a', { background_model: 'm-new' }),
    charItem('char-b', { image_prompt_model: 'm-new-img' }),
  ]);
  assert.equal(multiChar.view.character_id, null);

  // 单角色但混入 system_prompt 项时不绑定角色外键
  const mixed = proposeOk(ctx, [
    charItem('char-a', { background_model: 'm-new' }),
    promptItem('background', 'm-bg', { content: '新的 m-bg 后台提示词' }),
  ]);
  assert.equal(mixed.view.character_id, null);

  // 创建提案不改任何业务表
  assert.equal(storedSnapshot(db, 'char-a').background_model, 'm-bg');
});

test('create_task_model_proposal：reasoning 局部合并、null 删除、256 上限与无损快照', t => {
  const { ctx, db } = setup(t);
  const p = proposeOk(ctx, [charItem('char-a', {
    background_reasoning_by_model: { 'keep-model': 'max', 'new-model': 'low', 'no-such-key': null },
  })]);
  const item = p.items[0];
  assert.equal(item.op, 'update');
  // after 是稀疏 patch：只含实际变化的模型键，不污染的 keep-model 不出现的模型不出现
  assert.deepEqual(item.after, {
    background_reasoning_by_model: { 'keep-model': 'max', 'new-model': 'low' },
  });
  assert.deepEqual(item.before.character_task_models.snapshot.background_reasoning_by_model, { 'm-bg': 'high', 'keep-model': 'low' });
  assert.deepEqual(item.before.character_task_models.provider_names, { [PROVIDER_MAIN_ID]: '主接口-硅基' });

  approve(ctx, p.id);
  const afterSnapshot = storedSnapshot(db, 'char-a');
  assert.deepEqual(afterSnapshot.background_reasoning_by_model, { 'm-bg': 'high', 'keep-model': 'max', 'new-model': 'low' });

  // 256 上限：先造 255 键，patch 加 2 个新键变 257 → 拒绝；删 1 加 2 变 256 → 通过
  const bigMap = Object.fromEntries(Array.from({ length: 255 }, (_, i) => [`model-${i}`, 'low']));
  ctx.db.prepare('UPDATE characters SET background_reasoning_by_model = ? WHERE id = ?').run(JSON.stringify(bigMap), 'char-b');
  const err = proposeFail(ctx, [charItem('char-b', {
    background_reasoning_by_model: { 'new-256': 'high', 'new-257': 'max' },
  })]);
  assert.match(err, /256/);

  const okRes = callPropose(ctx, {
    summary: '保持 256 键',
    items: [charItem('char-b', {
      background_reasoning_by_model: { 'model-0': null, 'new-256': 'high', 'new-257': 'max' },
    })],
  });
  assert.equal(okRes.result.ok, true, okRes.result.error);
});

test('create_task_model_proposal：provider 精确/前缀解析、不存在与歧义拦截', t => {
  const { ctx } = setup(t);
  // 8 位前缀：22222222 唯一对应 ALT；44444444 同时对应 DUP1/DUP2 → 歧义
  const ambigErr = proposeFail(ctx, [charItem('char-a', { background_provider_id: '44444444' })]);
  assert.match(ambigErr, /对应多条/);

  const shortPrefixErr = proposeFail(ctx, [charItem('char-a', { background_provider_id: '222222' })]);
  assert.match(shortPrefixErr, /list_providers/);

  const notFoundErr = proposeFail(ctx, [charItem('char-a', { background_provider_id: 'ffffffff-0000-4bbb-8ccc-000000000000' })]);
  assert.match(notFoundErr, /不存在/);

  const p = proposeOk(ctx, [charItem('char-a', { background_provider_id: PROVIDER_ALT2_ID.slice(0, 12) })]);
  assert.equal(p.items[0].after.background_provider_id, PROVIDER_ALT2_ID);

  const fallback = proposeOk(ctx, [charItem('char-a', { background_provider_id: '' })]);
  assert.deepEqual(fallback.items[0].after, { background_provider_id: '' });
  approve(ctx, fallback.id);
  assert.equal(storedSnapshot(ctx.db, 'char-a').background_provider_id, '');
});

test('create_task_model_proposal：拒绝重复目标、无实际改动与跨目标非法字段混用', t => {
  const { ctx } = setup(t);

  assert.match(proposeFail(ctx, [
    charItem('char-a', { background_model: 'm1' }),
    charItem('char-a', { background_model: 'm2' }),
  ]), /同一角色在一份提案里只能出现一次|只能出现一次/);

  assert.match(proposeFail(ctx, [
    promptItem('background', 'm-bg', { content: '改一版' }),
    promptItem('background', ' m-bg ', { content: '改另一版' }),
  ]), /只能出现一次/);

  // 无实际改动
  assert.match(proposeFail(ctx, [charItem('char-a', { background_model: ' m-bg ' })]), /没有实际改动/);
  assert.match(proposeFail(ctx, [charItem('char-a', { background_reasoning_by_model: { 'm-bg': 'high', 'absent': null } })]), /没有实际改动/);
  assert.match(proposeFail(ctx, [charItem('char-a', {})]), /没有实际改动/);
  assert.match(proposeFail(ctx, [promptItem('background', 'nonexistent-new', { content: '' })]), /没有实际改动/);
  assert.match(proposeFail(ctx, [promptItem('background', 'm-bg', { content: '后台提示词第一行。\n第二行包含 a.*b 与 a.b 字面标记。' })]), /没有实际改动/);
  assert.match(proposeFail(ctx, [promptItem('background', 'm-bg', { edits: [{ old_text: '后台', new_text: '后台' }] })]), /没有实际改动/);

  // 跨目标字段混用
  assert.match(proposeFail(ctx, [charItem('char-a', { background_model: 'm-x', content: '越界内容' })]), /character 项不能包含字段：content/);
  assert.match(proposeFail(ctx, [charItem('char-a', { background_model: 'm-x', kind: 'background' })]), /character 项不能包含字段：kind/);
  assert.match(proposeFail(ctx, [promptItem('background', 'm-bg', { content: 'x', background_model: 'm-y' })]), /system_prompt 项不能包含字段：background_model/);
  assert.match(proposeFail(ctx, [promptItem('background', 'm-bg', { content: 'x' }, { character_id: 'char-a' })]), /system_prompt 项不能包含字段：character_id/);

  // content 与 edits 必须且只能给一个
  assert.match(proposeFail(ctx, [promptItem('background', 'm-bg', {})]), /必须且只能提供一个/);
  assert.match(proposeFail(ctx, [promptItem('background', 'm-bg', { content: 'a', edits: [{ old_text: '后台', new_text: 'b' }] })]), /不能同时提供/);
  assert.match(proposeFail(ctx, [promptItem('background', 'empty-prompt-model', { edits: [{ old_text: 'x', new_text: 'y' }] })]), /为空或未配置，无法定位替换/);

  // 超长校验
  assert.match(proposeFail(ctx, [charItem('char-a', { background_model: 'x'.repeat(MAX_TASK_MODEL_NAME + 1) })]), /超过/);
  assert.match(proposeFail(ctx, [promptItem('background', 'm-bg', { content: '字'.repeat(MAX_TASK_PROMPT_CHARS + 1) })]), /超过上限/);
  assert.match(proposeFail(ctx, [promptItem('background', '__proto__', { content: 'x' })]), /model 非法/);

  // summary 空白拒绝
  assert.match(proposeFail(ctx, [charItem('char-a', { background_model: 'm-new' })], '   '), /summary/);
});

test('create_task_model_proposal：保留键与非法思考强度通过工具 schema 明确拒绝（不被 zod record 静默吞掉）', t => {
  const { ctx } = setup(t);
  for (const rawMap of [
    '{"__proto__":"high"}',
    '{"constructor":null}',
    '{"  prototype  ":"low"}',
    '{"good-model":"extreme"}',
    '{"   ":"low"}',
    '{"":"high"}',
    `{${JSON.stringify('x'.repeat(201))}:"low"}`,
  ]) {
    const tool = AGENT_TOOLS.find(item => item.name === 'create_task_model_proposal');
    const parsed = parseToolArguments(tool, JSON.stringify({
      summary: 's', items: [{ ...charItem('char-a', {}), background_reasoning_by_model: '__RAW__' }],
    }).replace('"__RAW__"', rawMap));
    assert.equal(parsed.ok, false, `schema 应拒绝 ${rawMap}`);
  }

  // 首尾空格在 schema 阶段 trim 规范化（符合规格「键须 trim 非空」），落库时也是 trim 后的键
  const okTrim = proposeOk(ctx, [charItem('char-a', {
    background_reasoning_by_model: { '  spaced-model  ': 'low' },
  })]);
  assert.deepEqual(okTrim.items[0].after.background_reasoning_by_model, { 'spaced-model': 'low' });
});

test('create_task_model_proposal：evidence 校验（角色消息前缀补全、跨角色拒绝、全局提示词拒收 message_ids）', t => {
  const { ctx } = setup(t);
  // 消息 ID 前缀补全（≥8 位）
  const p = proposeOk(ctx, [charItem('char-a', { background_model: 'm-from-chat' }, {
    evidence: { message_ids: ['msg-a-000'] },
  })]);
  assert.deepEqual(p.items[0].evidence.message_ids, ['msg-a-0001aaaa']);
  // toProposalView 能把依据消息原文查出来给卡片显示
  assert.equal(p.view.evidence_messages.length, 1);
  assert.equal(p.view.evidence_messages[0].id, 'msg-a-0001aaaa');

  // 别的角色对话里的消息不能作为 char-a 的依据
  assert.match(proposeFail(ctx, [charItem('char-a', { background_model: 'm-x' }, {
    evidence: { message_ids: ['msg-b-0002bbbb'] },
  })]), /依据消息不存在或不属于该角色/);

  // 缺依据
  assert.match(proposeFail(ctx, [charItem('char-a', { background_model: 'm-x' }, { evidence: { message_ids: [] } })]), /缺少依据/);
  assert.match(proposeFail(ctx, [promptItem('background', 'm-bg', { content: 'x' }, { evidence: {} })]), /缺少依据/);

  // 全局提示词不绑定角色：给 message_ids 拒绝，且只报 1 条消息依据错误（不重复报「依据消息不存在」）
  const msgIdErr = proposeFail(ctx, [promptItem('background', 'm-bg', { content: 'x' }, {
    evidence: { message_ids: ['msg-a-0001aaaa'], owner_quote: '帮我调整星野和白砂的任务模型与提示词' },
  })]);
  assert.match(msgIdErr, /全局共享/);
  const msgLines = msgIdErr.split('\n').filter(line => line.includes('第 1 项：') && (line.includes('message_ids') || line.includes('依据消息')));
  assert.equal(msgLines.length, 1, `期望只有 1 条消息依据错误，实际：\n${msgIdErr}`);

  // owner_quote 必须是本会话主人真说过的原话；无原文依据 note 开头「无原文依据」可行
  assert.match(proposeFail(ctx, [promptItem('background', 'm-bg', { content: 'x' }, {
    evidence: { owner_quote: '这句主人根本没说过' },
  })]), /owner_quote/);
  const okNoEvidence = callPropose(ctx, {
    summary: '优化提示词',
    items: [promptItem('background', 'm-bg', { content: '优化后的后台提示词' }, {
      evidence: { message_ids: [], note: '无原文依据：根据经验精简指令' },
    })],
  });
  assert.equal(okNoEvidence.result.ok, true, okNoEvidence.result.error);
  const view = getProposalView(ctx.db, okNoEvidence.result.proposal_id);
  const flags = proposalItemFlags(view.items[0]);
  assert.equal(flags.noEvidence, true);
  assert.equal(isCheckedByDefault(flags), false);
});

test('listProposalViews：多角色/跨目标提案按角色筛选与 evidenceCharacterIds 消息查询兼容新目标', t => {
  const { ctx, db } = setup(t);
  // 混合提案：proposal.character_id = null，含 char-a、char-b 的任务模型修改
  const mixed = proposeOk(ctx, [
    charItem('char-a', { background_model: 'm-1' }, { evidence: { message_ids: ['msg-a-0001aaaa'] } }),
    charItem('char-b', { image_prompt_model: 'm-2' }, { evidence: { message_ids: ['msg-b-0002bbbb'] } }),
    promptItem('background', 'm-bg', { content: '全局新提示词' }),
  ]);

  const listA = listProposalViews(db, 'char-a', 20, 0).proposals.map(p => p.id);
  const listB = listProposalViews(db, 'char-b', 20, 0).proposals.map(p => p.id);
  assert.ok(listA.includes(mixed.id), '按 char-a 查历史能通过 before_json 找到未绑定角色外键的多角色提案');
  assert.ok(listB.includes(mixed.id), '按 char-b 查历史也能找到同一份提案');
  assert.ok(!listProposalViews(db, 'char-c', 20, 0).proposals.some(p => p.id === mixed.id));

  assert.deepEqual(mixed.view.evidence_messages.map(m => m.id).sort(), ['msg-a-0001aaaa', 'msg-b-0002bbbb']);

  // 仅单角色项的提案走 proposal.character_id 也能查到
  const single = proposeOk(ctx, [charItem('char-a', { background_model: 'm-3' })]);
  assert.ok(listProposalViews(db, 'char-a', 20, 0).proposals.some(p => p.id === single.id));
});

// ─────────────────────────────────────────────────────────────
// 3. 全局提示词创建校验与配额
// ─────────────────────────────────────────────────────────────

test('全局提示词：edits 定位替换、整段写入、清空、不存在时禁 edits、MAX_TASK_PROMPT_MODELS 配额', t => {
  const { ctx, db } = setup(t);
  // 不存在时不能用 edits
  assert.match(proposeFail(ctx, [promptItem('image_prompt', 'brand-new-img', { edits: [{ old_text: 'a', new_text: 'b' }] })]), /为空或未配置/);

  // edits 顺序定位替换 & 特殊 $& 字符字面处理
  const p = proposeOk(ctx, [promptItem('background', 'm-bg', {
    edits: [{ old_text: '第一行', new_text: '【$& 字面】' }, { old_text: 'a.*b', new_text: 'c' }],
  })]);
  assert.equal(p.items[0].before.task_model_prompt.existed, true);
  assert.equal(p.items[0].after.content, '后台提示词【$& 字面】。\n第二行包含 c 与 a.b 字面标记。');
  assert.equal(p.items[0].after.edits.length, 2);
  assert.equal(isCheckedByDefault(proposalItemFlags(p.items[0])), false, '全局共享提示词默认不勾选');

  approve(ctx, p.id);
  assert.equal(loadTaskModelPrompts(db, 'background')['m-bg'], '后台提示词【$& 字面】。\n第二行包含 c 与 a.b 字面标记。');

  // 撤销还原原文
  const undo = undoProposalItem(db, p.id, p.items[0].id, T2);
  assert.equal(undo.ok, true);
  assert.equal(loadTaskModelPrompts(db, 'background')['m-bg'], '后台提示词第一行。\n第二行包含 a.*b 与 a.b 字面标记。');

  // 配额：清空 image_prompt 后精确填满到 256 个模型
  db.prepare('DELETE FROM settings WHERE key = ?').run(TASK_MODEL_PROMPT_SETTING_KEY.image_prompt);
  for (let i = 0; i < MAX_TASK_PROMPT_MODELS; i += 1) {
    setTaskModelPrompt(db, 'image_prompt', `quota-model-${i}`, `提示词 ${i}`);
  }
  assert.equal(Object.keys(loadTaskModelPrompts(db, 'image_prompt')).length, MAX_TASK_PROMPT_MODELS);

  // 新增第 257 个 → 创建时拒绝
  assert.match(proposeFail(ctx, [promptItem('image_prompt', 'quota-overflow', { content: '新提示词' })]), /上限|256/);
  // 但更新已有模型或清空已有模型不受配额影响
  const updateExisting = proposeOk(ctx, [
    promptItem('image_prompt', 'quota-model-0', { content: '覆盖已有配额模型' }),
    promptItem('image_prompt', 'quota-model-1', { content: '' }),
  ]);
  assert.equal(updateExisting.items.length, 2);

  // 批准时配额竞态：提案生成时 255，批准前被主人/接口塞满 256 → 该项 failed 并说明配额
  db.prepare('DELETE FROM settings WHERE key = ?').run(TASK_MODEL_PROMPT_SETTING_KEY.image_prompt);
  for (let i = 0; i < MAX_TASK_PROMPT_MODELS - 1; i += 1) {
    setTaskModelPrompt(db, 'image_prompt', `race-model-${i}`, `提示词 ${i}`);
  }
  const race = proposeOk(ctx, [promptItem('image_prompt', 'race-new-model', { content: '竞态新增' })]);
  setTaskModelPrompt(db, 'image_prompt', 'race-filler-model', '批准前插入的模型');
  assert.equal(Object.keys(loadTaskModelPrompts(db, 'image_prompt')).length, MAX_TASK_PROMPT_MODELS);

  const decision = approve(ctx, race.id);
  assert.equal(decision.ok, true);
  const afterView = getProposalView(db, race.id);
  assert.equal(afterView.items[0].state, 'failed');
  assert.match(afterView.items[0].result.detail, /256/);
});

test('全局提示词配额：同一提案按 kind 依次累计新增与清空的槽位', t => {
  const { ctx, db } = setup(t);
  db.prepare('DELETE FROM settings WHERE key = ?').run(TASK_MODEL_PROMPT_SETTING_KEY.image_prompt);
  for (let i = 0; i < MAX_TASK_PROMPT_MODELS - 1; i += 1) {
    setTaskModelPrompt(db, 'image_prompt', `slot-${i}`, `提示词 ${i}`);
  }
  const add = model => promptItem('image_prompt', model, { content: '新增提示词' });
  const clear = model => promptItem('image_prompt', model, { content: '' });
  const slotCount = () => Object.keys(loadTaskModelPrompts(db, 'image_prompt')).length;

  // 已有 255 个：同一提案新增 2 个，只有第 2 个越过上限
  const overflow = proposeFail(ctx, [add('new-1'), add('new-2')]);
  assert.match(overflow, /第 2 项：.*上限 256/);
  assert.doesNotMatch(overflow, /第 1 项/);

  // 两类配额互不占用
  proposeOk(ctx, [add('new-1'), promptItem('background', 'new-2', { content: '新增提示词' })]);

  // 先清空 1 个再新增 2 个，刚好 256，批准时全部生效
  const balanced = proposeOk(ctx, [clear('slot-0'), add('new-1'), add('new-2')]);
  assert.deepEqual(approve(ctx, balanced.id).items.map(item => item.state), ['applied', 'applied', 'applied']);
  assert.equal(slotCount(), MAX_TASK_PROMPT_MODELS);

  // 批准按项序执行：满额时新增排在清空之前仍会失败，创建阶段就要拦下
  assert.match(proposeFail(ctx, [add('new-3'), clear('slot-1')]), /第 1 项：.*上限 256/);

  // 用 edits 删空同样释放槽位
  const viaEdits = proposeOk(ctx, [
    promptItem('image_prompt', 'slot-1', { edits: [{ old_text: '提示词 1', new_text: '' }] }),
    add('new-3'),
  ]);
  assert.deepEqual(approve(ctx, viaEdits.id).items.map(item => item.state), ['applied', 'applied']);
  assert.equal(slotCount(), MAX_TASK_PROMPT_MODELS);
});

// ─────────────────────────────────────────────────────────────
// 4. 批准、过期 stale、撤销无损还原与 409 冲突
// ─────────────────────────────────────────────────────────────

test('批准与撤销：角色任务模型与全局提示词混合批准、同毫秒时间戳推进、无损还原（含未存在键的删除）', t => {
  const { ctx, db } = setup(t);
  const beforeCharA = storedSnapshot(db, 'char-a');
  const beforePersonality = db.prepare('SELECT personality FROM characters WHERE id = ?').get('char-a').personality;

  const proposal = proposeOk(ctx, [
    charItem('char-a', {
      background_provider_id: PROVIDER_ALT_ID,
      background_model: 'm-bg-next',
      image_prompt_model: 'm-img-next',
      background_reasoning_by_model: { 'm-bg': null, 'm-bg-next': 'medium' },
      image_prompt_reasoning_by_model: { 'img-keep': null, 'm-img-next': 'low' },
    }),
    promptItem('background', 'main-model', { content: '' }), // 清空已有
    promptItem('image_prompt', 'img-created-by-agent', { content: '新建后将被撤销的提示词' }), // 原本不存在
  ]);

  // 只部分批准？先测全部批准
  const applied = approve(ctx, proposal.id);
  assert.equal(applied.ok, true);
  assert.deepEqual(applied.items.map(i => i.state), ['applied', 'applied', 'applied']);

  const afterCharA = storedSnapshot(db, 'char-a');
  assert.deepEqual(afterCharA, {
    background_provider_id: PROVIDER_ALT_ID,
    background_model: 'm-bg-next',
    image_prompt_model: 'm-img-next',
    background_reasoning_by_model: { 'keep-model': 'low', 'm-bg-next': 'medium' },
    image_prompt_reasoning_by_model: { 'm-img-next': 'low' },
  });
  // 不污染角色卡文本字段
  assert.equal(db.prepare('SELECT personality FROM characters WHERE id = ?').get('char-a').personality, beforePersonality);
  // updated_at 推进（T1 晚于 T0）
  assert.equal(rawUpdatedAt(db, 'char-a'), T1);

  // 全局提示词落库检查：清空删除键，新增写入值
  assert.equal(Object.hasOwn(loadTaskModelPrompts(db, 'background'), 'main-model'), false);
  assert.equal(loadTaskModelPrompts(db, 'image_prompt')['img-created-by-agent'], '新建后将被撤销的提示词');

  // 逐个撤销并验证 100% 无损还原
  for (const item of proposal.items) {
    const undo = undoProposalItem(db, proposal.id, item.id, T2);
    assert.equal(undo.ok, true, undo.error);
  }
  assert.deepEqual(storedSnapshot(db, 'char-a'), beforeCharA);
  assert.ok(Date.parse(rawUpdatedAt(db, 'char-a')) > Date.parse(T1));
  assert.equal(loadTaskModelPrompts(db, 'background')['main-model'], '主聊天模型共享提示词。'.repeat(30));
  assert.equal(Object.hasOwn(loadTaskModelPrompts(db, 'image_prompt'), 'img-created-by-agent'), false, '原本不存在的提示词键撤销时彻底删除，不留空串键');

  // 已撤销过的项不能重复撤销
  const result2 = decideProposal(db, proposal.id, { action: 'undo', item_id: proposal.items[0].id }, { now: T2 });
  assert.equal(result2.ok, false, '已撤销过的项不能重复撤销');
  assert.equal(result2.status, 409);
});

test('撤销无损还原：角色卡 reasoning 原 map 完整恢复，角色 updated_at 同毫秒严格推进 +1ms', t => {
  const { ctx, db } = setup(t);
  const before = storedSnapshot(db, 'char-a');
  const p = proposeOk(ctx, [charItem('char-a', {
    background_reasoning_by_model: { 'm-bg': 'xhigh', 'temp-only': 'low' },
    image_prompt_reasoning_by_model: { 'img-temp': 'max' },
  })]);

  // 批准时 now 故意传一个早于 T0 的时间戳：updated_at 必须比原 updated_at 推进
  const approveSameMs = applyProposalDecision(
    ctx.db,
    p.id,
    { action: 'apply', approved_item_ids: p.view.items.map(i => i.id), rejected_items: [] },
    '2026-12-31T23:59:59.000Z',
  );
  assert.equal(approveSameMs.ok, true);
  const afterApplyUpdatedAt = rawUpdatedAt(db, 'char-a');
  assert.equal(Date.parse(afterApplyUpdatedAt), Date.parse(T0) + 1);

  // 撤销时 now 与当前 updated_at 完全相同：时间戳也必须严格 +1ms
  const undoResult = decideProposal(db, p.id, { action: 'undo', item_id: p.items[0].id }, { now: afterApplyUpdatedAt });
  assert.equal(undoResult.ok, true);
  assert.deepEqual(storedSnapshot(db, 'char-a'), before);
  assert.equal(Date.parse(rawUpdatedAt(db, 'char-a')), Date.parse(afterApplyUpdatedAt) + 1);
});

test('过期 stale 检测：期间被外部改动/删除 provider/提示词变化只标过期对应项，不影响同提案其他项', t => {
  const { ctx, db } = setup(t);
  const p = proposeOk(ctx, [
    charItem('char-a', { background_model: 'm-agent' }),
    charItem('char-b', { background_model: 'm-agent-b' }),
    promptItem('background', 'm-bg', { content: 'agent 想改的提示词' }),
  ]);

  // 外部改动 char-a 的任务模型、删除 char-b 想绑的接口（另提一个绑 provider 的提案测 provider 删除）、外部改 m-bg 提示词
  db.prepare('UPDATE characters SET background_model = ? WHERE id = ?').run('m-human-edited', 'char-a');
  setTaskModelPrompt(db, 'background', 'm-bg', '主人手动改了这段提示词');

  const pProvider = proposeOk(ctx, [charItem('char-b', { background_provider_id: PROVIDER_ALT_ID })]);
  db.prepare('DELETE FROM api_providers WHERE id = ?').run(PROVIDER_ALT_ID);

  approve(ctx, p.id);
  const view = getProposalView(db, p.id);
  assert.deepEqual(view.items.map(i => i.state), ['stale', 'applied', 'stale']);
  assert.equal(storedSnapshot(db, 'char-a').background_model, 'm-human-edited', '过期项不覆盖外部修改');
  assert.equal(storedSnapshot(db, 'char-b').background_model, 'm-agent-b', '同提案其他未受影响项照常生效');
  assert.equal(loadTaskModelPrompts(db, 'background')['m-bg'], '主人手动改了这段提示词');

  approve(ctx, pProvider.id);
  assert.equal(getProposalView(db, pProvider.id).items[0].state, 'stale', '接口被删除后判 stale 不报错');
});

test('原绑定接口早已失效：只改模型或思考强度仍能批准并无损撤销，改绑到已删除的接口才判 stale', t => {
  const { ctx, db } = setup(t);
  db.prepare('DELETE FROM api_providers WHERE id = ?').run(PROVIDER_MAIN_ID);
  const before = storedSnapshot(db, 'char-a');
  assert.equal(before.background_provider_id, PROVIDER_MAIN_ID, '删除供应商不会清理角色上的引用');

  for (const fields of [
    { background_model: 'm-next' },
    { image_prompt_model: 'm-img-next' },
    { background_reasoning_by_model: { 'm-bg': 'max' } },
    { image_prompt_reasoning_by_model: { 'img-keep': null } },
  ]) {
    const label = JSON.stringify(fields);
    const p = proposeOk(ctx, [charItem('char-a', fields)]);
    assert.deepEqual(approve(ctx, p.id).items.map(item => item.state), ['applied'], label);
    const applied = storedSnapshot(db, 'char-a');
    assert.notDeepEqual(applied, before, label);
    assert.equal(applied.background_provider_id, PROVIDER_MAIN_ID, '没有改接口的提案不动原绑定');

    const undo = undoProposalItem(db, p.id, p.items[0].id, T2);
    assert.equal(undo.ok, true, undo.error);
    assert.deepEqual(storedSnapshot(db, 'char-a'), before, label);
  }

  const rebind = proposeOk(ctx, [charItem('char-a', { background_provider_id: PROVIDER_ALT_ID })]);
  db.prepare('DELETE FROM api_providers WHERE id = ?').run(PROVIDER_ALT_ID);
  assert.deepEqual(approve(ctx, rebind.id).items.map(item => item.state), ['stale']);
  assert.deepEqual(storedSnapshot(db, 'char-a'), before);
});

test('撤销 409 冲突保护：批准后又改动角色任务模型或全局提示词时拒绝撤销且数据不变', t => {
  const { ctx, db } = setup(t);
  const p = proposeOk(ctx, [
    charItem('char-a', { background_model: 'm-approved' }),
    promptItem('background', 'm-bg', { content: 'approved prompt' }),
  ]);
  approve(ctx, p.id);

  // 外部再改 char-a
  db.prepare('UPDATE characters SET background_model = ? WHERE id = ?').run('m-after-approval', 'char-a');
  const undoChar = undoProposalItem(db, p.id, p.items[0].id, T2);
  assert.equal(undoChar.ok, false);
  assert.equal(undoChar.status, 409);
  assert.equal(storedSnapshot(db, 'char-a').background_model, 'm-after-approval');
  assert.equal(getProposalView(db, p.id).items[0].state, 'applied', '冲突后保持 applied 状态');

  // 外部再改提示词（即使改回 before 再改别值，只要与 result 不一致就拒绝）
  setTaskModelPrompt(db, 'background', 'm-bg', 'third party prompt');
  const undoPrompt = undoProposalItem(db, p.id, p.items[1].id, T2);
  assert.equal(undoPrompt.ok, false);
  assert.equal(undoPrompt.status, 409);
  assert.equal(loadTaskModelPrompts(db, 'background')['m-bg'], 'third party prompt');
});
