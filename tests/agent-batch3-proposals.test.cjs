const test = require('node:test');
const assert = require('node:assert/strict');
const { installMemoryOnlyTestGuard } = require('./helpers/memory-only-test-guard.cjs');

installMemoryOnlyTestGuard(test);

const Database = require('better-sqlite3');
require('./helpers/register-ts-loader.cjs').registerTsLoader();

const { __migrateForTests, __setDbForTests } = require('../src/lib/db.ts');
const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
const { MAX_NAME, MAX_MESSAGE_CONTENT } = require('../src/lib/schemas.ts');
const { AGENT_TOOLS, AGENT_WRITE_TOOLS } = require('../src/lib/agent/tools/index.ts');
const { parseToolArguments, toolDefinitions } = require('../src/lib/agent/tools/registry.ts');
const { getProposalView, listProposalViews } = require('../src/lib/agent/proposals.ts');
const { applyProposalDecision, undoProposalItem } = require('../src/lib/agent/proposal-apply.ts');
const { createAgentSession, appendAgentMessage } = require('../src/lib/agent/store.ts');
const {
  createMemoryProfileVersion,
  getMemoryProfileVersions,
  patchMemoryProfile,
  readMemoryProfile,
} = require('../src/lib/memory-profile.ts');
const { PROPOSAL_TOOL_NAMES } = require('../src/lib/agent/proposal-descriptor.ts');
const { MAX_PROFILE_TEXT, MAX_OPEN_THREADS, MAX_OPEN_THREAD_LENGTH } = require('../src/lib/agent/proposal-targets/memory-profile.ts');
const { MAX_CREATIVE_TAGS } = require('../src/lib/agent/proposal-targets/creative-config.ts');

const T0 = '2027-01-02T00:00:00.000Z';
const T1 = '2027-01-02T01:00:00.000Z';
const T2 = '2027-01-02T02:00:00.000Z';
const T3 = '2027-01-02T03:00:00.000Z';

const OWNER_PROMPT = '请帮我调整角色记忆画像并管理行为药丸与画师串预设';

function insertRow(db, table, row) {
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .run(...keys.map(key => row[key]));
}

function writeSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}

function readSettingRaw(db, key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : undefined;
}

function setup(t) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  __migrateForTests(db);
  __setDbForTests(db);
  t.after(() => { __setDbForTests(null); db.close(); });

  insertRow(db, 'characters', { id: 'char-alpha-0001', name: '星野', sort_order: 0, created_at: T0, updated_at: T0 });
  insertRow(db, 'characters', { id: 'char-beta-0002', name: '白砂', sort_order: 1, created_at: T0, updated_at: T0 });
  insertRow(db, 'characters', { id: 'char-gamma-0003', name: '青岚', sort_order: 2, created_at: T0, updated_at: T0 });

  insertRow(db, 'conversations', { id: 'conv-alpha-0001', character_id: 'char-alpha-0001', title: '茶会', ignore_memory: 0, created_at: T0, updated_at: T0 });
  insertRow(db, 'conversations', { id: 'conv-beta-00001', character_id: 'char-beta-0002', title: '夜谈', ignore_memory: 0, created_at: T0, updated_at: T0 });

  insertRow(db, 'messages', { id: 'msg-alpha-0001abcd', conversation_id: 'conv-alpha-0001', role: 'user', content: '我们最近亲近多了', created_at: T0 });
  insertRow(db, 'messages', { id: 'msg-alpha-0002abcd', conversation_id: 'conv-alpha-0001', role: 'user', content: '我喜欢喝乌龙茶', created_at: T0 });
  insertRow(db, 'messages', { id: 'msg-beta-000001abcd', conversation_id: 'conv-beta-00001', role: 'user', content: '白砂的依据消息', created_at: T0 });

  const session = createAgentSession(db, { character_id: 'char-alpha-0001', conversation_id: 'conv-alpha-0001' }, T0);
  appendAgentMessage(db, session.id, { role: 'user', content: OWNER_PROMPT }, T0);
  return { db, sessionId: session.id, settings: DEFAULT_SETTINGS };
}

function tool(name) {
  const found = AGENT_TOOLS.find(entry => entry.name === name);
  assert.ok(found, `缺少工具 ${name}`);
  return found;
}

function callTool(ctx, name, rawArgs) {
  const t = tool(name);
  const parsed = parseToolArguments(t, JSON.stringify(rawArgs));
  if (!parsed.ok) return { parseError: parsed.error };
  return t.execute(parsed.args, ctx);
}

async function callReadTool(ctx, name, rawArgs) {
  const t = tool(name);
  const parsed = parseToolArguments(t, JSON.stringify(rawArgs));
  assert.ok(parsed.ok, `${name} schema 解析失败：${parsed.error}`);
  return t.execute(parsed.args, ctx);
}

function proposeOk(ctx, name, args) {
  const outcome = callTool(ctx, name, args);
  assert.equal(outcome.parseError, undefined, `${name} schema 解析失败：${outcome.parseError}`);
  assert.equal(outcome.result.ok, true, `${name} 创建失败：${outcome.result.error}`);
  assert.equal(outcome.terminate, true);
  const view = getProposalView(ctx.db, outcome.result.proposal_id);
  assert.ok(view);
  return view;
}

function proposeFail(ctx, name, args, pattern) {
  const outcome = callTool(ctx, name, args);
  assert.equal(outcome.parseError, undefined, `期望业务拒绝而非 schema 拒绝：${outcome.parseError}`);
  assert.equal(outcome.result.ok, false, `期望拒绝但成功：${JSON.stringify(args)}`);
  if (pattern) assert.match(outcome.result.error, pattern, `错误信息不匹配：${outcome.result.error}`);
  return outcome.result.error;
}

function approve(ctx, proposalId, ids, now = T1) {
  const view = getProposalView(ctx.db, proposalId);
  const targetIds = ids ?? view.items.filter(i => i.state === 'pending').map(i => i.id);
  return applyProposalDecision(ctx.db, proposalId, { action: 'apply', approved_item_ids: targetIds, rejected_items: [] }, now);
}

function approveAll(ctx, proposalId, now = T1) {
  const result = approve(ctx, proposalId, undefined, now);
  assert.equal(result.ok, true, result.error);
  for (const item of result.items) assert.equal(item.state, 'applied', `项应批准成功：${JSON.stringify(item)}`);
  return result;
}

function undo(ctx, proposalId, itemId, now = T2) {
  return undoProposalItem(ctx.db, proposalId, itemId, now);
}

function businessFields(profile) {
  if (!profile) return null;
  const { updated_at, source_time, ...rest } = profile;
  void updated_at; void source_time;
  return rest;
}

function profileSourceRow(db, characterId) {
  return db.prepare('SELECT source_time, source_msg_ids, rollback_revision FROM character_memory_profiles WHERE character_id = ?')
    .get(characterId);
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. get_memory_profile include_versions 只读增强
// ─────────────────────────────────────────────────────────────────────────────

test('get_memory_profile：默认返回逐字节形状不变；include_versions 返回布尔 superseded 且不建空白行', async t => {
  const ctx = setup(t);
  const alphaBefore = readMemoryProfile('char-alpha-0001', ctx.db);
  const defaultRead = await callReadTool(ctx, 'get_memory_profile', { character_id: 'char-alpha-0001' });
  assert.deepEqual(Object.keys(defaultRead).sort(), ['character_id', 'exists', 'ok', 'profile']);
  assert.deepEqual(defaultRead, { ok: true, character_id: 'char-alpha-0001', exists: false, profile: null });

  const explicitFalse = await callReadTool(ctx, 'get_memory_profile', { character_id: 'char-alpha-0001', include_versions: false, versions_limit: 3 });
  assert.deepEqual(explicitFalse, defaultRead, 'include_versions:false 时不得返回 versions');

  // 尚无画像：include_versions:true 也不建空白画像行
  const empty = await callReadTool(ctx, 'get_memory_profile', { character_id: 'char-beta-0002', include_versions: true });
  assert.equal(empty.exists, false);
  assert.equal(empty.profile, null);
  assert.deepEqual(empty.versions, []);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM character_memory_profiles WHERE character_id = 'char-beta-0002'").get().n, 0);

  // 构造多版本历史与 superseded 状态
  patchMemoryProfile('char-alpha-0001', { relationship_state: '初识' }, ctx.db);
  ctx.db.prepare("UPDATE character_memory_profiles SET source_time = ?, source_msg_ids = ? WHERE character_id = ?")
    .run('2027-01-01T08:00:00.000Z', JSON.stringify(['msg-alpha-0001abcd']), 'char-alpha-0001');
  const v1 = createMemoryProfileVersion('char-alpha-0001', 'seed-v1', undefined, ctx.db);
  patchMemoryProfile('char-alpha-0001', { relationship_state: '朋友' }, ctx.db);
  const v2 = createMemoryProfileVersion('char-alpha-0001', 'seed-v2', undefined, ctx.db);
  patchMemoryProfile('char-alpha-0001', { relationship_state: '恋人' }, ctx.db);
  createMemoryProfileVersion('char-alpha-0001', 'seed-v3', undefined, ctx.db);
  const { rollbackMemoryProfile } = require('../src/lib/memory-profile.ts');
  rollbackMemoryProfile('char-alpha-0001', v2.id, ctx.db);

  const res = await callReadTool(ctx, 'get_memory_profile', { character_id: 'char-alpha-0001', include_versions: true, versions_limit: 2 });
  assert.equal(res.versions.length, 2);
  assert.deepEqual(res.versions.map(v => v.version_number), [3, 2]);
  for (const v of res.versions) {
    assert.deepEqual(Object.keys(v).sort(), ['created_at', 'id', 'reason', 'snapshot', 'source_time', 'superseded', 'version_number'].sort());
    assert.equal(typeof v.superseded, 'boolean');
    assert.ok(v.snapshot.character_id === 'char-alpha-0001');
  }
  const all = await callReadTool(ctx, 'get_memory_profile', { character_id: 'char-alpha-0001', include_versions: true });
  assert.equal(all.versions.length, 3, '默认 versions_limit 为 10，未超限时返回全部 3 个');
  const v2InList = all.versions.find(v => v.id === v2.id);
  assert.equal(v2InList.superseded, false);
  assert.equal(all.versions.find(v => v.id === v1.id).superseded, false);
  assert.ok(alphaBefore === null);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. 记忆画像 update（编辑 + 初始化）提案：创建校验、批准、stale、无损撤销
// ─────────────────────────────────────────────────────────────────────────────

test('画像 update：规范化文本与 open_threads、拒绝无变化/重复角色/错误字段/evidence 非法', t => {
  const ctx = setup(t);
  patchMemoryProfile('char-alpha-0001', { relationship_state: '朋友', open_threads: ['爬山', '看展'], pinned_summary: '旧摘要' }, ctx.db);

  const base = {
    op: 'update', character_id: 'char-alpha-0001',
    reason: '调整画像', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT },
  };
  proposeFail(ctx, 'create_memory_profile_proposal', { summary: '空 fields', items: [{ ...base, fields: {} }] }, /没有实际改动/);
  proposeFail(ctx, 'create_memory_profile_proposal', { summary: '全同值', items: [{ ...base, fields: { relationship_state: '  朋友 ', open_threads: ['爬山', '看展'] } }] }, /没有实际改动/);
  proposeFail(ctx, 'create_memory_profile_proposal', { summary: '带 version_id', items: [{ ...base, fields: { relationship_state: '恋人' }, version_id: 1 }] }, /version_id/);
  proposeFail(ctx, 'create_memory_profile_proposal', {
    summary: '重复角色',
    items: [
      { ...base, fields: { relationship_state: '恋人' } },
      { ...base, fields: { pinned_summary: '新摘要' } },
    ],
  }, /只能出现一次/);
  proposeFail(ctx, 'create_memory_profile_proposal', { summary: '超长文本', items: [{ ...base, fields: { user_profile_summary: 'x'.repeat(MAX_PROFILE_TEXT + 1) } }] }, /16384/);
  proposeFail(ctx, 'create_memory_profile_proposal', { summary: '超长话题项', items: [{ ...base, fields: { open_threads: ['x'.repeat(MAX_OPEN_THREAD_LENGTH + 1)] } }] }, /500/);
  proposeFail(ctx, 'create_memory_profile_proposal', {
    summary: '话题太多', items: [{ ...base, fields: { open_threads: Array.from({ length: MAX_OPEN_THREADS + 1 }, (_, i) => `话题${i}`) } }],
  }, /100/);
  proposeFail(ctx, 'create_memory_profile_proposal', { summary: '无依据', items: [{ ...base, evidence: { message_ids: [] }, fields: { relationship_state: '恋人' } }] }, /缺少依据/);
  proposeFail(ctx, 'create_memory_profile_proposal', { summary: '跨角色消息依据', items: [{ ...base, evidence: { message_ids: ['msg-beta-000001abcd'] }, fields: { relationship_state: '恋人' } }] }, /不属于该角色/);
  proposeFail(ctx, 'create_memory_profile_proposal', {
    summary: '角色不存在', items: [{ ...base, character_id: 'char-missing', fields: { relationship_state: '恋人' } }],
  }, /角色不存在/);

  // 消息前缀补全与 open_threads 去空去重
  const ok = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '规范化测试',
    items: [{
      ...base,
      fields: { open_threads: ['  爬山 ', '', '看展', '爬山', ' 喝茶  '], relationship_state: ' 朋友 ' },
      evidence: { message_ids: ['msg-alpha-0001'] },
    }],
  });
  assert.deepEqual(ok.items[0].after, { open_threads: ['爬山', '看展', '喝茶'] }, 'trim 后与旧值相同的关系状态不应进 after');
  assert.deepEqual(ok.items[0].evidence.message_ids, ['msg-alpha-0001abcd']);
  assert.equal(ok.character_id, 'char-alpha-0001');

  // 尚无画像角色全空字段报没有实际改动
  proposeFail(ctx, 'create_memory_profile_proposal', {
    summary: '空初始化',
    items: [{ ...base, character_id: 'char-beta-0002', fields: { profile_name: '   ', open_threads: [] } }],
  }, /没有实际改动/);
});

test('画像 update：批准只改稀疏字段、设置 source_time 并建版本；撤销原样还原原 source_time/source_msg_ids 并删除幽灵版本', t => {
  const ctx = setup(t);
  patchMemoryProfile('char-alpha-0001', { relationship_state: '朋友', open_threads: ['爬山'], pinned_summary: '保留我' }, ctx.db);
  ctx.db.prepare('UPDATE character_memory_profiles SET source_time = ?, source_msg_ids = ?, rollback_revision = 7 WHERE character_id = ?')
    .run('2026-12-01T00:00:00.000Z', JSON.stringify(['msg-alpha-0002abcd']), 'char-alpha-0001');
  createMemoryProfileVersion('char-alpha-0001', 'before', undefined, ctx.db);
  const versionsBefore = ctx.db.prepare("SELECT COUNT(*) AS n FROM character_memory_profile_versions WHERE character_id = 'char-alpha-0001'").get().n;

  const p = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '改两个字段',
    items: [{
      op: 'update', character_id: 'char-alpha-0001',
      fields: { relationship_state: '  恋人  ', open_threads: ['看电影'] },
      reason: '关系升级', confidence: 0.95, evidence: { message_ids: ['msg-alpha-0001'] },
    }],
  });
  assert.deepEqual(p.items[0].after, { relationship_state: '恋人', open_threads: ['看电影'] });
  assert.equal(p.items[0].before.memory_profile.existed, true);
  assert.equal(readMemoryProfile('char-alpha-0001', ctx.db).relationship_state, '朋友', '提案未批准前不改画像');

  approveAll(ctx, p.id, T1);
  const after = readMemoryProfile('char-alpha-0001', ctx.db);
  assert.equal(after.relationship_state, '恋人');
  assert.deepEqual(after.open_threads, ['看电影']);
  assert.equal(after.pinned_summary, '保留我', '未改动字段保持不变');
  assert.equal(after.profile_name, '');
  const srcAfter = profileSourceRow(ctx.db, 'char-alpha-0001');
  assert.equal(srcAfter.source_time, T1);
  assert.equal(srcAfter.source_msg_ids, null);
  assert.equal(srcAfter.rollback_revision, 7, '批准编辑不递增 rollback_revision');

  const itemResult = getProposalView(ctx.db, p.id).items[0].result;
  assert.equal(itemResult.memory_profile.existed_before, true);
  assert.equal(typeof itemResult.memory_profile.created_version_id, 'number');
  assert.equal(itemResult.memory_profile.previous_source_time, '2026-12-01T00:00:00.000Z');
  assert.equal(itemResult.memory_profile.previous_source_msg_ids, JSON.stringify(['msg-alpha-0002abcd']));

  const u = undo(ctx, p.id, p.items[0].id, T2);
  assert.equal(u.ok, true, u.error);
  const restored = readMemoryProfile('char-alpha-0001', ctx.db);
  assert.equal(restored.relationship_state, '朋友');
  assert.deepEqual(restored.open_threads, ['爬山']);
  assert.equal(restored.pinned_summary, '保留我');
  const srcRestored = profileSourceRow(ctx.db, 'char-alpha-0001');
  assert.equal(srcRestored.source_time, '2026-12-01T00:00:00.000Z');
  assert.equal(srcRestored.source_msg_ids, JSON.stringify(['msg-alpha-0002abcd']));
  assert.equal(srcRestored.rollback_revision, 8, '撤销编辑须递增 rollback_revision');
  assert.equal(
    ctx.db.prepare("SELECT COUNT(*) AS n FROM character_memory_profile_versions WHERE character_id = 'char-alpha-0001'").get().n,
    versionsBefore,
    '撤销后不得残留幽灵版本记录',
  );

  // 清空文本与 open_threads 也走同一套无损还原
  const clearP = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '清空摘要与话题',
    items: [{
      op: 'update', character_id: 'char-alpha-0001', fields: { pinned_summary: '', open_threads: [] },
      reason: '主人要求清空', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT },
    }],
  });
  approveAll(ctx, clearP.id, T2);
  assert.equal(readMemoryProfile('char-alpha-0001', ctx.db).pinned_summary, '');
  assert.deepEqual(readMemoryProfile('char-alpha-0001', ctx.db).open_threads, []);
  assert.equal(undo(ctx, clearP.id, clearP.items[0].id, T3).ok, true);
  assert.equal(readMemoryProfile('char-alpha-0001', ctx.db).pinned_summary, '保留我');
  assert.deepEqual(readMemoryProfile('char-alpha-0001', ctx.db).open_threads, ['爬山']);
});

test('画像 update：无画像初始化撤销删除新建行与新建版本；批准后外部改动触发 409 冲突；批准前改动判 stale', t => {
  const ctx = setup(t);
  const initP = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '给白砂初始化画像',
    items: [{
      op: 'update', character_id: 'char-beta-0002',
      fields: { relationship_state: '初识的朋友', open_threads: ['下次看海'], profile_name: '白砂画像' },
      reason: '初始化', confidence: 0.9, evidence: { message_ids: ['msg-beta-000001'] },
    }],
  });
  assert.equal(initP.items[0].before.memory_profile.existed, false);
  assert.equal(initP.items[0].before.memory_profile.snapshot, null);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM character_memory_profiles WHERE character_id = 'char-beta-0002'").get().n, 0);

  approveAll(ctx, initP.id, T1);
  assert.equal(readMemoryProfile('char-beta-0002', ctx.db).relationship_state, '初识的朋友');
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM character_memory_profile_versions WHERE character_id = 'char-beta-0002'").get().n, 1);

  const u = undo(ctx, initP.id, initP.items[0].id, T2);
  assert.equal(u.ok, true, u.error);
  assert.equal(readMemoryProfile('char-beta-0002', ctx.db), null, '初始化撤销后画像行必须删除');
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM character_memory_profile_versions WHERE character_id = 'char-beta-0002'").get().n, 0);

  // 再测：无画像初始化但数据库原本存在「空白画像行」（全空字段）不会被误判为 existed:false
  patchMemoryProfile('char-beta-0002', {}, ctx.db); // 产生空行
  assert.ok(readMemoryProfile('char-beta-0002', ctx.db));
  const editBlank = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '编辑空白画像行',
    items: [{ op: 'update', character_id: 'char-beta-0002', fields: { profile_name: '只有名字' }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, editBlank.id, T1);
  assert.equal(undo(ctx, editBlank.id, editBlank.items[0].id, T2).ok, true);
  assert.ok(readMemoryProfile('char-beta-0002', ctx.db), '原本存在画像行时撤销不能把整行删掉');
  assert.equal(readMemoryProfile('char-beta-0002', ctx.db).profile_name, '');

  // stale：批准前画像字段被外部改动
  const staleP = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: 'stale 测试',
    items: [{ op: 'update', character_id: 'char-beta-0002', fields: { relationship_state: '挚友' }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  patchMemoryProfile('char-beta-0002', { relationship_state: '别人改过' }, ctx.db);
  const staleRes = approve(ctx, staleP.id);
  assert.equal(staleRes.ok, true);
  assert.equal(staleRes.items[0].state, 'stale');
  assert.equal(readMemoryProfile('char-beta-0002', ctx.db).relationship_state, '别人改过');

  // stale：原本不存在画像，批准前外部创建了画像
  const staleCreateP = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: 'stale 新建测试',
    items: [{ op: 'update', character_id: 'char-gamma-0003', fields: { relationship_state: '初识' }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  patchMemoryProfile('char-gamma-0003', { relationship_state: '外部初始化' }, ctx.db);
  assert.equal(approve(ctx, staleCreateP.id).items[0].state, 'stale');
  assert.equal(readMemoryProfile('char-gamma-0003', ctx.db).relationship_state, '外部初始化');

  // 409：批准后外部再改画像，撤销拒绝且数据不变
  const conflictP = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '冲突测试',
    items: [{ op: 'update', character_id: 'char-beta-0002', fields: { pinned_summary: 'Agent 写的置顶' }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, conflictP.id, T1);
  patchMemoryProfile('char-beta-0002', { pinned_summary: '主人后来改的置顶' }, ctx.db);
  const beforeConflict = businessFields(readMemoryProfile('char-beta-0002', ctx.db));
  const cu = undo(ctx, conflictP.id, conflictP.items[0].id, T2);
  assert.equal(cu.ok, false);
  assert.equal(cu.status, 409);
  assert.deepEqual(businessFields(readMemoryProfile('char-beta-0002', ctx.db)), beforeConflict);

  // 409：初始化撤销前主人又改了字段，绝不误删整行
  const initConflict = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '初始化冲突',
    items: [{ op: 'update', character_id: 'char-gamma-0003', fields: { relationship_state: '熟人' }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, initConflict.id, T1);
  patchMemoryProfile('char-gamma-0003', { user_profile_summary: '外部补充' }, ctx.db);
  assert.equal(undo(ctx, initConflict.id, initConflict.items[0].id, T2).status, 409);
  assert.ok(readMemoryProfile('char-gamma-0003', ctx.db));
});

test('画像 update 提案归属：同角色绑定 character_id；跨角色为 null 且能按角色查出与汇总 evidence_messages', t => {
  const ctx = setup(t);
  const mixed = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '两个角色分别编辑',
    items: [
      { op: 'update', character_id: 'char-alpha-0001', fields: { relationship_state: '恋人' }, reason: 'r1', confidence: 0.9, evidence: { message_ids: ['msg-alpha-0001'] } },
      { op: 'update', character_id: 'char-beta-0002', fields: { relationship_state: '朋友' }, reason: 'r2', confidence: 0.9, evidence: { message_ids: ['msg-beta-000001'] } },
    ],
  });
  assert.equal(mixed.character_id, null);
  approveAll(ctx, mixed.id, T1);

  const inAlpha = listProposalViews(ctx.db, 'char-alpha-0001', 20, 0).proposals.find(p => p.id === mixed.id);
  const inBeta = listProposalViews(ctx.db, 'char-beta-0002', 20, 0).proposals.find(p => p.id === mixed.id);
  assert.ok(inAlpha && inBeta);
  assert.deepEqual(inAlpha.evidence_messages.map(m => m.id).sort(), ['msg-alpha-0001abcd', 'msg-beta-000001abcd']);
  assert.deepEqual(inBeta.evidence_messages.map(m => m.id).sort(), ['msg-alpha-0001abcd', 'msg-beta-000001abcd']);

  // 同一提案内先 update A 再回滚 B（不同角色）混合 target 归属
  patchMemoryProfile('char-beta-0002', { relationship_state: '点头之交' }, ctx.db);
  const vSeed = createMemoryProfileVersion('char-beta-0002', 'seed', undefined, ctx.db);
  const vid = vSeed.id;
  patchMemoryProfile('char-beta-0002', { relationship_state: '熟人' }, ctx.db);
  const mixedOps = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '编辑 A + 回滚 B',
    items: [
      { op: 'update', character_id: 'char-alpha-0001', fields: { pinned_summary: 'X' }, reason: 'r1', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
      { op: 'rollback', character_id: 'char-beta-0002', version_id: vid, reason: 'r2', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
    ],
  });
  assert.equal(mixedOps.character_id, null);
  approveAll(ctx, mixedOps.id, T1);
  assert.equal(readMemoryProfile('char-alpha-0001', ctx.db).pinned_summary, 'X');
  assert.equal(readMemoryProfile('char-beta-0002', ctx.db).relationship_state, '点头之交');
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. 记忆画像 rollback（回滚到历史版本）：创建校验、批准 superseded、撤销精准还原
// ─────────────────────────────────────────────────────────────────────────────

test('画像 rollback：拒绝不存在画像/跨角色版本/空内容版本/同内容版本/带 fields；批准后 superseded 与 source_time 正确且撤销精确还原', async t => {
  const ctx = setup(t);
  const base = { op: 'rollback', character_id: 'char-alpha-0001', reason: '回滚试试', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } };
  proposeFail(ctx, 'create_memory_profile_proposal', { summary: '无画像', items: [{ ...base, version_id: 1 }] }, /尚无记忆画像/);

  patchMemoryProfile('char-alpha-0001', { relationship_state: '初识', open_threads: ['爬山'], pinned_summary: 'v1摘要' }, ctx.db);
  ctx.db.prepare('UPDATE character_memory_profiles SET source_time = ?, source_msg_ids = ? WHERE character_id = ?')
    .run('2026-11-01T00:00:00.000Z', JSON.stringify(['msg-alpha-0001abcd']), 'char-alpha-0001');
  const v1 = createMemoryProfileVersion('char-alpha-0001', 'v1-reason', undefined, ctx.db);

  patchMemoryProfile('char-alpha-0001', { relationship_state: '朋友', open_threads: ['爬山', '看展'], pinned_summary: 'v2摘要' }, ctx.db);
  ctx.db.prepare('UPDATE character_memory_profiles SET source_time = ?, source_msg_ids = ? WHERE character_id = ?')
    .run('2026-11-15T00:00:00.000Z', JSON.stringify(['msg-alpha-0002abcd']), 'char-alpha-0001');
  const v2 = createMemoryProfileVersion('char-alpha-0001', 'v2-reason', undefined, ctx.db);

  // v3 与 v2 内容相同：若当前为 v3，则 v2 与当前一致会拒绝
  patchMemoryProfile('char-alpha-0001', { relationship_state: '恋人', open_threads: ['旅行'], pinned_summary: '当前摘要' }, ctx.db);
  ctx.db.prepare('UPDATE character_memory_profiles SET source_time = ?, source_msg_ids = ?, rollback_revision = 4 WHERE character_id = ?')
    .run('2026-12-20T12:00:00.000Z', JSON.stringify(['msg-alpha-0002abcd', 'msg-alpha-0001abcd']), 'char-alpha-0001');
  const v3 = createMemoryProfileVersion('char-alpha-0001', 'v3-reason', undefined, ctx.db);
  const v4 = createMemoryProfileVersion('char-alpha-0001', 'v4-same-as-current', undefined, ctx.db);

  // 跨角色版本
  patchMemoryProfile('char-beta-0002', { relationship_state: '白砂专属' }, ctx.db);
  const betaV = createMemoryProfileVersion('char-beta-0002', 'beta', undefined, ctx.db);
  proposeFail(ctx, 'create_memory_profile_proposal', { summary: '跨角色版本', items: [{ ...base, version_id: betaV.id }] }, /不属于角色/);
  proposeFail(ctx, 'create_memory_profile_proposal', { summary: '禁传 fields', items: [{ ...base, version_id: v1.id, fields: { profile_name: 'x' } }] }, /fields/);
  proposeFail(ctx, 'create_memory_profile_proposal', { summary: '与当前一致', items: [{ ...base, version_id: v4.id }] }, /一致，没有实际改动/);
  proposeFail(ctx, 'create_memory_profile_proposal', { summary: '无依据', items: [{ ...base, version_id: v1.id, evidence: {} }] }, /缺少依据/);

  // 空内容版本（DB 里造一个只有 profile_name 的快照，hasProfileContent 为 false）
  ctx.db.prepare(`
    INSERT INTO character_memory_profile_versions (character_id, version_number, snapshot_json, reason, created_at, superseded)
    VALUES (?, 99, ?, 'empty-version', '2026-01-01 00:00:00', 0)
  `).run('char-alpha-0001', JSON.stringify({ profile_name: '只有名字', open_threads: [] }));
  const emptyVer = ctx.db.prepare("SELECT id FROM character_memory_profile_versions WHERE reason = 'empty-version'").get();
  proposeFail(ctx, 'create_memory_profile_proposal', { summary: '空版本', items: [{ ...base, version_id: emptyVer.id }] }, /内容为空/);

  // 同提案包含同一角色 update + rollback 也拦截
  proposeFail(ctx, 'create_memory_profile_proposal', {
    summary: '同角色两项',
    items: [
      { ...base, op: 'update', fields: { pinned_summary: 'new' } },
      { ...base, version_id: v1.id },
    ],
  }, /只能出现一次/);

  // 先把 v3 标为 superseded=1（模拟曾被回滚跳过），而 v4 原本 superseded=0
  ctx.db.prepare('UPDATE character_memory_profile_versions SET superseded = 1 WHERE id = ?').run(v3.id);
  const supersededSnapshotBefore = Object.fromEntries(
    ctx.db.prepare('SELECT id, superseded FROM character_memory_profile_versions WHERE character_id = ?')
      .all('char-alpha-0001').map(r => [r.id, r.superseded]),
  );

  const rb = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '回滚到 v1',
    items: [{ ...base, version_id: v1.id }],
  });
  assert.equal(rb.character_id, 'char-alpha-0001');
  assert.equal(rb.items[0].op, 'update');
  assert.deepEqual(rb.items[0].after, { version_id: v1.id });
  assert.equal(rb.items[0].before.memory_profile_rollback.target_version.id, v1.id);
  assert.equal(rb.items[0].before.memory_profile_rollback.target_version.version_number, v1.version_number);
  assert.equal(rb.items[0].before.memory_profile_rollback.target_version.reason, 'v1-reason');
  assert.equal(rb.items[0].before.memory_profile_rollback.current.relationship_state, '恋人');

  approveAll(ctx, rb.id, T1);
  const rolled = readMemoryProfile('char-alpha-0001', ctx.db);
  assert.equal(rolled.relationship_state, '初识');
  assert.deepEqual(rolled.open_threads, ['爬山']);
  assert.equal(rolled.pinned_summary, 'v1摘要');
  assert.equal(profileSourceRow(ctx.db, 'char-alpha-0001').source_time, '2026-11-01T00:00:00.000Z');
  assert.equal(profileSourceRow(ctx.db, 'char-alpha-0001').source_msg_ids, JSON.stringify(['msg-alpha-0001abcd']));
  assert.equal(profileSourceRow(ctx.db, 'char-alpha-0001').rollback_revision, 5);

  const afterSuperseded = Object.fromEntries(
    ctx.db.prepare('SELECT id, superseded FROM character_memory_profile_versions WHERE character_id = ?')
      .all('char-alpha-0001').map(r => [r.id, r.superseded]),
  );
  assert.equal(afterSuperseded[v1.id], 0);
  assert.equal(afterSuperseded[v2.id], 1, '晚于目标版本的版本被标为 superseded');
  assert.equal(afterSuperseded[v3.id], 1);
  assert.equal(afterSuperseded[v4.id], 1);

  const rbResult = getProposalView(ctx.db, rb.id).items[0].result;
  assert.equal(rbResult.memory_profile_rollback.previous_source_time, '2026-12-20T12:00:00.000Z');
  assert.deepEqual(rbResult.memory_profile_rollback.previous_superseded[String(v3.id)], 1);
  assert.deepEqual(rbResult.memory_profile_rollback.previous_superseded[String(v4.id)], 0);

  // 撤销：精确还原画像、source_time / source_msg_ids 与每个版本的 superseded
  const u = undo(ctx, rb.id, rb.items[0].id, T2);
  assert.equal(u.ok, true, u.error);
  assert.deepEqual(businessFields(readMemoryProfile('char-alpha-0001', ctx.db)), {
    character_id: 'char-alpha-0001',
    profile_name: '',
    relationship_state: '恋人',
    recent_story_state: '',
    emotional_baseline: '',
    open_threads: ['旅行'],
    user_profile_summary: '',
    pinned_summary: '当前摘要',
  });
  assert.equal(profileSourceRow(ctx.db, 'char-alpha-0001').source_time, '2026-12-20T12:00:00.000Z');
  assert.equal(profileSourceRow(ctx.db, 'char-alpha-0001').source_msg_ids, JSON.stringify(['msg-alpha-0002abcd', 'msg-alpha-0001abcd']));
  assert.equal(profileSourceRow(ctx.db, 'char-alpha-0001').rollback_revision, 6, '撤销回滚须递增 rollback_revision');
  const restoredSuperseded = Object.fromEntries(
    ctx.db.prepare('SELECT id, superseded FROM character_memory_profile_versions WHERE character_id = ?')
      .all('char-alpha-0001').map(r => [r.id, r.superseded]),
  );
  assert.deepEqual(restoredSuperseded, supersededSnapshotBefore, '所有历史版本 superseded 必须逐一还原（含原本已是 1 的 v3）');

  // 409：回滚批准后外部改动画像，撤销拒绝且 superseded 不被改动
  const rb2 = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '回滚到 v2',
    items: [{ ...base, version_id: v2.id }],
  });
  approveAll(ctx, rb2.id, T2);
  // O3：明确断言回滚到 v2 后 superseded 布尔值（v3 及更晚版本为 true，v1、v2 为 false）
  const profileVersionsAfterRb2 = (await callReadTool(ctx, 'get_memory_profile', {
    character_id: 'char-alpha-0001', include_versions: true, versions_limit: 50,
  })).versions;
  const v3AfterRb2 = profileVersionsAfterRb2.find(v => v.id === v3.id);
  assert.equal(v3AfterRb2.superseded, true, 'v3 晚于回滚目标 v2，必须 superseded === true');
  assert.equal(profileVersionsAfterRb2.find(v => v.id === v1.id).superseded, false, 'v1 早于回滚目标 v2，必须 superseded === false');
  assert.equal(profileVersionsAfterRb2.find(v => v.id === v2.id).superseded, false, 'v2 为回滚目标，必须 superseded === false');
  patchMemoryProfile('char-alpha-0001', { relationship_state: '外部修改' }, ctx.db);
  const snapshotBeforeUndo = businessFields(readMemoryProfile('char-alpha-0001', ctx.db));
  const u2 = undo(ctx, rb2.id, rb2.items[0].id, T3);
  assert.equal(u2.ok, false);
  assert.equal(u2.status, 409);
  assert.deepEqual(businessFields(readMemoryProfile('char-alpha-0001', ctx.db)), snapshotBeforeUndo);
});

test('画像 rollback：批准前当前画像或目标版本发生变化均判 stale', t => {
  const ctx = setup(t);
  patchMemoryProfile('char-alpha-0001', { relationship_state: '初识' }, ctx.db);
  const v1 = createMemoryProfileVersion('char-alpha-0001', 'v1', undefined, ctx.db);
  patchMemoryProfile('char-alpha-0001', { relationship_state: '恋人' }, ctx.db);

  const p1 = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '回滚1',
    items: [{ op: 'rollback', character_id: 'char-alpha-0001', version_id: v1.id, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  patchMemoryProfile('char-alpha-0001', { relationship_state: '外部改为挚友' }, ctx.db);
  assert.equal(approve(ctx, p1.id).items[0].state, 'stale');
  assert.equal(readMemoryProfile('char-alpha-0001', ctx.db).relationship_state, '外部改为挚友');

  patchMemoryProfile('char-alpha-0001', { relationship_state: '恋人' }, ctx.db);
  const p2 = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '回滚2',
    items: [{ op: 'rollback', character_id: 'char-alpha-0001', version_id: v1.id, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  ctx.db.prepare('DELETE FROM character_memory_profile_versions WHERE id = ?').run(v1.id);
  assert.equal(approve(ctx, p2.id).items[0].state, 'stale');
  assert.equal(readMemoryProfile('char-alpha-0001', ctx.db).relationship_state, '恋人');
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. 行为药丸与画师串 create_creative_config_proposal
// ─────────────────────────────────────────────────────────────────────────────

test('creative_config：跨 kind 字段、create 带 id、delete 带字段、无变化、前缀歧义与 evidence 严格拦截', t => {
  const ctx = setup(t);
  writeSetting(ctx.db, 'behavior_pills', [
    { id: 'shared-prefix-aaaa', name: '药丸甲', content: '内容甲' },
    { id: 'shared-prefix-bbbb', name: '药丸乙', content: '内容乙' },
  ]);
  writeSetting(ctx.db, 'artist_strings', [{ id: 'artist-prefix-0001', name: '厚涂', tags: 'oil painting' }]);

  const base = { kind: 'behavior_pill', reason: '理由', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } };
  proposeFail(ctx, 'create_creative_config_proposal', { summary: 'create 带 id', items: [{ ...base, op: 'create', id: 'custom-id', name: 'A', content: 'B' }] }, /不能包含字段.*id/);
  proposeFail(ctx, 'create_creative_config_proposal', { summary: '药丸传 tags', items: [{ ...base, op: 'create', name: 'A', content: 'B', tags: 'bad' }] }, /tags/);
  proposeFail(ctx, 'create_creative_config_proposal', {
    summary: '画师串传 content', items: [{ ...base, kind: 'artist_string', op: 'create', name: 'A', content: 'B', tags: 'x' }],
  }, /content/);
  proposeFail(ctx, 'create_creative_config_proposal', {
    summary: 'delete 传 name', items: [{ ...base, op: 'delete', id: 'shared-prefix-aaaa', name: 'x' }],
  }, /name/);
  proposeFail(ctx, 'create_creative_config_proposal', {
    summary: 'delete 传 content', items: [{ ...base, op: 'delete', id: 'shared-prefix-aaaa', content: 'x' }],
  }, /content/);
  proposeFail(ctx, 'create_creative_config_proposal', { summary: 'update 无变化', items: [{ ...base, op: 'update', id: 'shared-prefix-aaaa', name: '药丸甲', content: '内容甲' }] }, /没有实际改动/);
  proposeFail(ctx, 'create_creative_config_proposal', { summary: '空白药丸内容', items: [{ ...base, op: 'create', name: 'A', content: '   ' }] }, /不能为空/);
  proposeFail(ctx, 'create_creative_config_proposal', { summary: '超长名字', items: [{ ...base, op: 'create', name: 'x'.repeat(MAX_NAME + 1), content: 'ok' }] }, /100/);
  proposeFail(ctx, 'create_creative_config_proposal', { summary: '超长 tags', items: [{ ...base, kind: 'artist_string', op: 'create', name: 'A', tags: 'x'.repeat(MAX_CREATIVE_TAGS + 1) }] }, /16384/);
  proposeFail(ctx, 'create_creative_config_proposal', { summary: '超长 content', items: [{ ...base, op: 'create', name: 'A', content: 'x'.repeat(MAX_MESSAGE_CONTENT + 1) }] }, /102400/);
  proposeFail(ctx, 'create_creative_config_proposal', { summary: '歧义前缀', items: [{ ...base, op: 'update', id: 'shared-prefix', name: '新名' }] }, /对应多条/);
  proposeFail(ctx, 'create_creative_config_proposal', { summary: '短前缀', items: [{ ...base, op: 'update', id: 'short', name: '新名' }] }, /前缀不足 8 位/);
  proposeFail(ctx, 'create_creative_config_proposal', { summary: '跨 kind 用同 id', items: [{ ...base, kind: 'artist_string', op: 'update', id: 'shared-prefix-aaaa', name: '新名' }] }, /不存在/);
  proposeFail(ctx, 'create_creative_config_proposal', { summary: '重复目标', items: [{ ...base, op: 'delete', id: 'shared-prefix-aaaa' }, { ...base, op: 'update', id: 'shared-prefix-aaaa', name: '新名' }] }, /只能出现一次/);
  proposeFail(ctx, 'create_creative_config_proposal', { summary: 'message_ids 禁止', items: [{ ...base, op: 'create', name: 'A', content: 'B', evidence: { message_ids: ['msg-alpha-0001abcd'] } }] }, /message_ids/);
  proposeFail(ctx, 'create_creative_config_proposal', { summary: '无 evidence', items: [{ ...base, op: 'create', name: 'A', content: 'B', evidence: { note: '有原因但没以无原文依据开头' } }] }, /缺少依据/);

  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM agent_proposals').get().n, 0, '任何一项失败时整份不落库');
  assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills').map(i => i.name), ['药丸甲', '药丸乙'], '创建阶段绝不写 settings');
});

test('creative_config：同提案对同一列表混合增/改/删互不 stale，单条原子快照与撤销原位插回全部验证', t => {
  const ctx = setup(t);
  writeSetting(ctx.db, 'behavior_pills', [
    { id: 'pill-0001-aaaaaaaa', name: '药丸一', content: '内容一' },
    { id: 'pill-0002-bbbbbbbb', name: '药丸二', content: '内容二' },
    { id: 'pill-0003-cccccccc', name: '药丸三', content: '内容三' },
  ]);
  writeSetting(ctx.db, 'artist_strings', [
    { id: 'artist-0001-aaaaaa', name: '画师一', tags: 'tags one' },
    { id: 'artist-0002-bbbbbb', name: '画师二', tags: 'tags two' },
  ]);
  writeSetting(ctx.db, 'api_key', 'super-secret-api-key-should-not-touch');
  writeSetting(ctx.db, 'model', 'keep-model-name');

  const p = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '同提案混合增删改',
    items: [
      { kind: 'behavior_pill', op: 'delete', id: 'pill-0001', reason: '删第一个', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
      { kind: 'behavior_pill', op: 'create', name: '  新药丸  ', content: '  新内容正文  ', reason: '加一个', confidence: 0.9, evidence: { note: '无原文依据：尝试新风格' } },
      { kind: 'behavior_pill', op: 'update', id: 'pill-0003', content: '  药丸三新内容  ', reason: '改第三个', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
      { kind: 'artist_string', op: 'delete', id: 'artist-0001-aaaaaa', reason: '删画师一', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
      { kind: 'artist_string', op: 'update', id: 'artist-0002', name: '  画师二改  ', tags: '  tags two new  ', reason: '改画师二', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
      { kind: 'artist_string', op: 'create', name: '画师三', tags: 'tags three', reason: '加画师三', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
    ],
  });

  assert.equal(p.character_id, null);
  assert.deepEqual(p.items.map(i => i.op), ['retire', 'create', 'update', 'retire', 'update', 'create']);
  const newPillId = p.items[1].before.creative_item_creation.id;
  assert.equal(newPillId.length, 12);
  const newArtistId = p.items[5].before.creative_item_creation.id;
  assert.equal(newArtistId.length, 12);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM agent_proposal_items WHERE state = ?').get('pending').n, 6);

  approveAll(ctx, p.id, T1);

  const pillsAfter = readSettingRaw(ctx.db, 'behavior_pills');
  assert.deepEqual(pillsAfter.map(x => x.id), ['pill-0002-bbbbbbbb', 'pill-0003-cccccccc', newPillId]);
  assert.deepEqual(pillsAfter[2], { id: newPillId, name: '新药丸', content: '新内容正文' });
  assert.deepEqual(pillsAfter[1], { id: 'pill-0003-cccccccc', name: '药丸三', content: '药丸三新内容' });

  const artistsAfter = readSettingRaw(ctx.db, 'artist_strings');
  assert.deepEqual(artistsAfter.map(x => x.id), ['artist-0002-bbbbbb', newArtistId]);
  assert.deepEqual(artistsAfter[0], { id: 'artist-0002-bbbbbb', name: '画师二改', tags: 'tags two new' });

  assert.equal(readSettingRaw(ctx.db, 'api_key'), 'super-secret-api-key-should-not-touch');
  assert.equal(readSettingRaw(ctx.db, 'model'), 'keep-model-name');

  // 逆序逐项撤销（模拟主人在卡片上逐个撤销），全部回到原数组逐字节一致
  const originalPills = [
    { id: 'pill-0001-aaaaaaaa', name: '药丸一', content: '内容一' },
    { id: 'pill-0002-bbbbbbbb', name: '药丸二', content: '内容二' },
    { id: 'pill-0003-cccccccc', name: '药丸三', content: '内容三' },
  ];
  const originalArtists = [
    { id: 'artist-0001-aaaaaa', name: '画师一', tags: 'tags one' },
    { id: 'artist-0002-bbbbbb', name: '画师二', tags: 'tags two' },
  ];

  // 先撤 update 与 create，再撤 delete（倒序撤销）
  for (const idx of [5, 4, 3, 2, 1, 0]) {
    const u = undo(ctx, p.id, p.items[idx].id, T2);
    assert.equal(u.ok, true, `撤销第 ${idx + 1} 项失败：${u.error}`);
  }
  assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills'), originalPills);
  assert.deepEqual(readSettingRaw(ctx.db, 'artist_strings'), originalArtists);
});

test('creative_config：delete 撤销原位插回（即使批准期间其它条目被删也不越界），create/update/delete 均有 409 冲突与 stale 保护', t => {
  const ctx = setup(t);
  const initial = [
    { id: 'pill-a-11111111', name: 'A', content: 'a' },
    { id: 'pill-b-22222222', name: 'B', content: 'b' },
    { id: 'pill-c-33333333', name: 'C', content: 'c' },
  ];
  writeSetting(ctx.db, 'behavior_pills', initial);

  const delP = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '删除 B',
    items: [{ kind: 'behavior_pill', op: 'delete', id: 'pill-b-22222222', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, delP.id, T1);
  assert.equal(getProposalView(ctx.db, delP.id).items[0].result.creative_item_deletion.deleted_index, 1);

  // 主人随后删掉了前面的 A：B 的前驱锚点 A 已不在，但后继锚点 C 仍在，撤销 B 时插回 C 前面保持原相对顺序
  writeSetting(ctx.db, 'behavior_pills', [{ id: 'pill-c-33333333', name: 'C', content: 'c' }]);
  assert.equal(undo(ctx, delP.id, delP.items[0].id, T2).ok, true);
  assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills').map(x => x.id), ['pill-b-22222222', 'pill-c-33333333']);

  // 409：删除撤销前 id 被重新占用
  writeSetting(ctx.db, 'behavior_pills', initial);
  const delP2 = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '删除 A',
    items: [{ kind: 'behavior_pill', op: 'delete', id: 'pill-a-11111111', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, delP2.id, T1);
  writeSetting(ctx.db, 'behavior_pills', [...readSettingRaw(ctx.db, 'behavior_pills'), { id: 'pill-a-11111111', name: '占用者', content: 'x' }]);
  assert.equal(undo(ctx, delP2.id, delP2.items[0].id, T2).status, 409);
  assert.equal(readSettingRaw(ctx.db, 'behavior_pills').find(x => x.id === 'pill-a-11111111').name, '占用者');

  // 409：create 批准后条目被改
  writeSetting(ctx.db, 'behavior_pills', initial);
  const cP = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '新建 D',
    items: [{ kind: 'behavior_pill', op: 'create', name: 'D', content: 'd', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, cP.id, T1);
  const newId = cP.items[0].before.creative_item_creation.id;
  writeSetting(ctx.db, 'behavior_pills', readSettingRaw(ctx.db, 'behavior_pills').map(x => x.id === newId ? { ...x, content: '主人改过' } : x));
  assert.equal(undo(ctx, cP.id, cP.items[0].id, T2).status, 409);
  assert.ok(readSettingRaw(ctx.db, 'behavior_pills').some(x => x.id === newId));

  // 409：update 批准后又被改
  const uP = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '改 C',
    items: [{ kind: 'behavior_pill', op: 'update', id: 'pill-c-33333333', content: 'cc', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, uP.id, T1);
  writeSetting(ctx.db, 'behavior_pills', readSettingRaw(ctx.db, 'behavior_pills').map(x => x.id === 'pill-c-33333333' ? { ...x, name: '外部改名' } : x));
  assert.equal(undo(ctx, uP.id, uP.items[0].id, T2).status, 409);
  assert.equal(readSettingRaw(ctx.db, 'behavior_pills').find(x => x.id === 'pill-c-33333333').name, '外部改名');

  // stale：批准前目标条目被外部改动；但同列表其它条目变动不影响本条（单条原子快照）
  const sP = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '改 A 名',
    items: [{ kind: 'behavior_pill', op: 'update', id: 'pill-a-11111111', name: 'A2', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  writeSetting(ctx.db, 'behavior_pills', [...readSettingRaw(ctx.db, 'behavior_pills'), { id: 'pill-d-44444444', name: '外部新增D', content: 'd' }]);
  assert.equal(approve(ctx, sP.id).items[0].state, 'applied', '仅同列表追加其他条目不应导致本项 stale');

  const sP2 = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '改 C 名',
    items: [{ kind: 'behavior_pill', op: 'update', id: 'pill-c-33333333', name: 'C2', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  writeSetting(ctx.db, 'behavior_pills', readSettingRaw(ctx.db, 'behavior_pills').map(x => x.id === 'pill-c-33333333' ? { ...x, content: '外部改内容' } : x));
  assert.equal(approve(ctx, sP2.id).items[0].state, 'stale');
});

test('creative_config（C2）：损坏 JSON / 非数组设置值绝不静默覆盖（创建拒绝、批准 stale、撤销 409）；非目标脏元素原样保留', t => {
  const ctx = setup(t);
  const rawNonArray = '{"not":"an array"}';
  const rawBrokenJson = '{broken json';
  ctx.db.prepare("INSERT INTO settings (key, value) VALUES ('behavior_pills', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(rawNonArray);
  ctx.db.prepare("INSERT INTO settings (key, value) VALUES ('artist_strings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(rawBrokenJson);
  writeSetting(ctx.db, 'temperature', 0.77);

  const rawValue = key => ctx.db.prepare('SELECT value FROM settings WHERE key = ?').get(key).value;

  proposeFail(ctx, 'create_creative_config_proposal', {
    summary: '在非数组上新建',
    items: [{ kind: 'behavior_pill', op: 'create', name: '恢复药丸', content: '内容', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  }, /不是数组/);
  proposeFail(ctx, 'create_creative_config_proposal', {
    summary: '在坏 JSON 上新建',
    items: [{ kind: 'artist_string', op: 'create', name: '恢复画师', tags: 'tags', reason: 'r', confidence: 0.9, evidence: { note: '无原文依据' } }],
  }, /不是合法 JSON/);
  assert.equal(rawValue('behavior_pills'), rawNonArray, '创建失败绝不覆盖原字符串');
  assert.equal(rawValue('artist_strings'), rawBrokenJson);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM agent_proposals').get().n, 0);

  // 提案生成后存储才损坏：create / update / delete 批准均判 stale，原字符串不变
  for (const badRaw of ['{"not":"an array"}', '{broken json', '123', '"str"']) {
    writeSetting(ctx.db, 'behavior_pills', [{ id: 'pill-ok-12345678', name: '原本药丸', content: '原本内容' }]);
    const pCreate = proposeOk(ctx, 'create_creative_config_proposal', {
      summary: '新建', items: [{ kind: 'behavior_pill', op: 'create', name: '新丸', content: '新内容', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
    });
    const pUpdate = proposeOk(ctx, 'create_creative_config_proposal', {
      summary: '改', items: [{ kind: 'behavior_pill', op: 'update', id: 'pill-ok-12345678', content: '改后', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
    });
    const pDelete = proposeOk(ctx, 'create_creative_config_proposal', {
      summary: '删', items: [{ kind: 'behavior_pill', op: 'delete', id: 'pill-ok-12345678', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
    });
    ctx.db.prepare("UPDATE settings SET value = ? WHERE key = 'behavior_pills'").run(badRaw);
    assert.equal(approve(ctx, pCreate.id).items[0].state, 'stale');
    assert.equal(approve(ctx, pUpdate.id).items[0].state, 'stale');
    assert.equal(approve(ctx, pDelete.id).items[0].state, 'stale');
    assert.equal(rawValue('behavior_pills'), badRaw, '批准 stale 时绝不覆盖损坏原文');
  }

  // 批准成功后存储再损坏：撤销抛冲突（409）且不覆盖损坏原文
  writeSetting(ctx.db, 'behavior_pills', [{ id: 'pill-ok-12345678', name: '原本药丸', content: '原本内容' }]);
  const pApplied = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '先改好再损坏', items: [{ kind: 'behavior_pill', op: 'update', id: 'pill-ok-12345678', content: '批准后内容', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, pApplied.id, T1);
  ctx.db.prepare("UPDATE settings SET value = '{corrupt after apply' WHERE key = 'behavior_pills'").run();
  const uCorrupt = undo(ctx, pApplied.id, pApplied.items[0].id, T2);
  assert.equal(uCorrupt.ok, false);
  assert.equal(uCorrupt.status, 409);
  assert.equal(rawValue('behavior_pills'), '{corrupt after apply');
  assert.equal(readSettingRaw(ctx.db, 'temperature'), 0.77, '其它 settings 键不受影响');

  // 数组里混入 null / 数字 / 字符串 / 无 id 残留对象：不崩溃且写回时原样保留这些非目标元素
  const dirtyList = [null, 123, 'bad', { note: '无 id 扩展残留', weight: 0.5 }, { id: 'ok-12345678', name: '好的', content: 'ok' }];
  writeSetting(ctx.db, 'behavior_pills', dirtyList);
  const p2 = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '在脏数组上改',
    items: [{ kind: 'behavior_pill', op: 'update', id: 'ok-12345678', name: '更好', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, p2.id, T2);
  assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills'), [null, 123, 'bad', { note: '无 id 扩展残留', weight: 0.5 }, { id: 'ok-12345678', name: '更好', content: 'ok' }]);
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. JSON Schema 兼容性、工具注册、凭据隔离与显式 db 隔离
// ─────────────────────────────────────────────────────────────────────────────

test('Schema 与注册：两个新提案工具均注册进写工具与 PROPOSAL_TOOL_NAMES，位于 remember 之前，Schema 无禁用关键字', () => {
  const expectedNew = ['create_memory_profile_proposal', 'create_creative_config_proposal'];
  for (const name of expectedNew) {
    assert.ok(PROPOSAL_TOOL_NAMES.has(name), `${name} 必须在 PROPOSAL_TOOL_NAMES 中`);
    assert.equal(tool(name).kind, 'write');
  }
  const writeNames = AGENT_WRITE_TOOLS.map(t => t.name);
  const rememberIdx = writeNames.indexOf('remember');
  assert.ok(rememberIdx > 0);
  for (const name of expectedNew) {
    assert.ok(writeNames.indexOf(name) < rememberIdx, `${name} 必须注册在 remember 之前`);
  }

  const defs = toolDefinitions(AGENT_TOOLS.filter(t => expectedNew.includes(t.name) || t.name === 'get_memory_profile'));
  assert.equal(defs.length, 3);
  for (const def of defs) {
    const params = def.function.parameters;
    assert.equal(params.type, 'object');
    assert.equal(params.$schema, undefined);
    assert.equal(params.anyOf, undefined);
    const raw = JSON.stringify(params);
    assert.ok(!raw.includes('propertyNames'), `${def.function.name} 不得含 propertyNames`);
    assert.ok(!raw.includes('$schema'), `${def.function.name} 内嵌字段不得含 $schema`);
  }
});

test('画像目标与提案表只使用显式传入的 db，不读写全局单例', t => {
  const ctx = setup(t);
  const other = new Database(':memory:');
  __migrateForTests(other);
  __setDbForTests(other);
  other.prepare("INSERT INTO characters (id, name) VALUES ('char-alpha-0001', '另一个库')").run();
  t.after(() => other.close());

  const p = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '显式 db 隔离测试',
    items: [{ op: 'update', character_id: 'char-alpha-0001', fields: { relationship_state: '密友' }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  assert.equal(other.prepare('SELECT COUNT(*) AS n FROM agent_proposals').get().n, 0);
  assert.equal(other.prepare('SELECT COUNT(*) AS n FROM character_memory_profiles').get().n, 0);

  approveAll(ctx, p.id, T1);
  assert.equal(readMemoryProfile('char-alpha-0001', ctx.db).relationship_state, '密友');
  assert.equal(other.prepare('SELECT COUNT(*) AS n FROM character_memory_profiles').get().n, 0);
});

test('画像与创作配置工具端到端走 Agent loop：提案工具返回提案卡片结果且不直接写库', async t => {
  const { runAgentTurn } = require('../src/lib/agent/loop.ts');
  const ctx = setup(t);
  writeSetting(ctx.db, 'behavior_pills', [{ id: 'pill-keep-123456', name: '原有', content: '原有内容' }]);

  let step = 0;
  const requests = [];
  const complete = async (_settings, body) => {
    requests.push(body);
    step += 1;
    if (step === 1) {
      return {
        text: '', toolCalls: [
          { id: 'c1', name: 'get_memory_profile', arguments: JSON.stringify({ character_id: 'char-alpha-0001', include_versions: true }) },
        ],
      };
    }
    if (step === 2) {
      return {
        text: '', toolCalls: [
          { id: 'c2', name: 'create_memory_profile_proposal', arguments: JSON.stringify({ summary: 'loop 画像提案', items: [{ op: 'update', character_id: 'char-alpha-0001', fields: { relationship_state: '恋人' }, reason: '主人要求', confidence: 0.95, evidence: { owner_quote: OWNER_PROMPT } }] }) },
          { id: 'c3', name: 'create_creative_config_proposal', arguments: JSON.stringify({ summary: 'loop 药丸提案', items: [{ kind: 'behavior_pill', op: 'create', name: '温柔', content: '温柔一点', reason: '主人要求', confidence: 0.95, evidence: { owner_quote: OWNER_PROMPT } }] }) },
        ],
      };
    }
    throw new Error(`unexpected request #${step}`);
  };

  const result = await runAgentTurn({
    db: ctx.db, sessionId: ctx.sessionId, userContent: OWNER_PROMPT, tools: AGENT_TOOLS,
    settings: { ...DEFAULT_SETTINGS, api_base: 'http://upstream.test/v1', api_key: 'k', model: 'm' },
    complete, now: () => new Date().toISOString(),
  });
  assert.equal(result.status, 'terminated');
  assert.equal(readMemoryProfile('char-alpha-0001', ctx.db), null, 'loop 结束后未经批准画像不得落库');
  assert.equal(readSettingRaw(ctx.db, 'behavior_pills').length, 1, 'loop 结束后未经批准药丸不得落库');
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM agent_proposals WHERE status = ?').get('pending').n, 2);
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. 评审修复回归测试（C1, C2, R1–R6, O2）：每个测试都包含能区分错误实现的反例
// ─────────────────────────────────────────────────────────────────────────────

const {
  enqueueMemoryProfilePatchExtraction,
  processMemoryProfileUpdateTasks,
  readMemoryProfileAsOf,
  rollbackMemoryProfile,
} = require('../src/lib/memory-profile.ts');

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function versionRowsRaw(db, characterId) {
  return db.prepare('SELECT * FROM character_memory_profile_versions WHERE character_id = ? ORDER BY version_number ASC, id ASC').all(characterId);
}

test('C1：初始化批准 → 后台 source_text 任务读到 seed 在途生成 → 撤销初始化 → 释放旧 Promise 后不重建画像、不写版本', async t => {
  const ctx = setup(t);
  const initP = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '初始化画像',
    items: [{
      op: 'update', character_id: 'char-gamma-0003',
      fields: { relationship_state: 'seed', pinned_summary: 'seed-summary' },
      reason: '初始化', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT },
    }],
  });
  approveAll(ctx, initP.id, T1);
  assert.equal(readMemoryProfile('char-gamma-0003', ctx.db).relationship_state, 'seed');

  const task = enqueueMemoryProfilePatchExtraction('char-gamma-0003', '旧对话信号：关系变得更亲密', 'memory_extraction', ctx.db, { sourceTime: T2 });
  const started = deferred();
  const gate = deferred();
  let seenSeed = null;
  const running = processMemoryProfileUpdateTasks({
    db: ctx.db,
    taskId: task.id,
    characterId: 'char-gamma-0003',
    generatePatch: async (_task, currentProfile) => {
      seenSeed = currentProfile.relationship_state;
      started.resolve();
      await gate.promise;
      return { pinned_summary: 'derived-from-seed', relationship_state: 'derived-from-seed-rel' };
    },
  });
  await started.promise;
  assert.equal(seenSeed, 'seed', '后台任务确实读到了初始化画像作为生成基准');
  assert.equal(getMemoryProfileUpdateTasksRow(ctx.db, task.id).status, 'processing');

  // 在 LLM 生成期间主人撤销了初始化提案：此时不动任务 claim_token（避免误杀同批未开始任务），只递增初始化撤销代数
  const u = undo(ctx, initP.id, initP.items[0].id, T3);
  assert.equal(u.ok, true, u.error);
  assert.equal(readMemoryProfile('char-gamma-0003', ctx.db), null);
  assert.equal(versionRowsRaw(ctx.db, 'char-gamma-0003').length, 0);

  // 旧 Promise 此刻才 resolve：提交事务检测撤销代数变化，标记跳过
  gate.resolve();
  const result = await running;
  assert.equal(result.processed, 0, '已撤销初始化后读 seed 的任务不得计入 processed');
  assert.deepEqual(result.profiles, [], '画像已不存在时 profiles 不得塞入空画像');
  const invalidatedTask = getMemoryProfileUpdateTasksRow(ctx.db, task.id);
  assert.equal(invalidatedTask.status, 'done');
  assert.equal(invalidatedTask.claim_token, null);
  assert.equal(invalidatedTask.error_message, 'profile init undone during generation; generated patch skipped');
  assert.equal(readMemoryProfile('char-gamma-0003', ctx.db), null, '画像不得被在途任务重新建出来');
  assert.equal(versionRowsRaw(ctx.db, 'char-gamma-0003').length, 0, '不得产生派生版本');
});

function getMemoryProfileUpdateTasksRow(db, id) {
  return db.prepare('SELECT * FROM character_memory_profile_update_tasks WHERE id = ?').get(id);
}

test('C1：撤销初始化 → 重新初始化新内容 → 旧 Promise resolve 不污染新画像；外部删行后任务完成也不重建空白行', async t => {
  const ctx = setup(t);
  const charId = 'char-gamma-0003';
  const makeInit = (rel, pin) => proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '初始化',
    items: [{ op: 'update', character_id: charId, fields: { relationship_state: rel, pinned_summary: pin }, reason: 'init', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });

  const p1 = makeInit('初代关系', '初代摘要');
  approveAll(ctx, p1.id, T1);

  const task = enqueueMemoryProfilePatchExtraction(charId, '初代信号', 'memory_extraction', ctx.db, { sourceTime: T2 });
  const started = deferred();
  const gate = deferred();
  const running = processMemoryProfileUpdateTasks({
    db: ctx.db,
    taskId: task.id,
    characterId: charId,
    generatePatch: async () => {
      started.resolve();
      await gate.promise;
      return { pinned_summary: 'derived-from-seed', relationship_state: '旧派生关系' };
    },
  });
  await started.promise;

  assert.equal(undo(ctx, p1.id, p1.items[0].id, T2).ok, true);
  const p2 = makeInit('重新认识的挚友', '新主人认可的新摘要');
  approveAll(ctx, p2.id, T3);

  gate.resolve();
  const result = await running;
  assert.equal(result.processed, 0);
  const current = readMemoryProfile(charId, ctx.db);
  assert.equal(current.relationship_state, '重新认识的挚友');
  assert.equal(current.pinned_summary, '新主人认可的新摘要', '旧任务派生的 pinned_summary 绝不能污染重新初始化的画像');
  assert.equal(versionRowsRaw(ctx.db, charId).length, 1, '只保留新初始化的那一个版本');

  // 额外覆盖防御分支：任务 claim_token 仍有效（未经撤销 SQL 清理），但画像行在生成期间被外部删除
  const task2 = enqueueMemoryProfilePatchExtraction(charId, '另一段信号', 'memory_extraction', ctx.db, { sourceTime: T3 });
  const started2 = deferred();
  const gate2 = deferred();
  const running2 = processMemoryProfileUpdateTasks({
    db: ctx.db,
    taskId: task2.id,
    characterId: charId,
    generatePatch: async () => {
      started2.resolve();
      await gate2.promise;
      return { pinned_summary: 'late-patch', relationship_state: 'late-rel' };
    },
  });
  await started2.promise;
  ctx.db.prepare('DELETE FROM character_memory_profile_versions WHERE character_id = ?').run(charId);
  ctx.db.prepare('DELETE FROM character_memory_profiles WHERE character_id = ?').run(charId);
  gate2.resolve();
  const result2 = await running2;
  assert.equal(result2.processed, 0);
  assert.equal(result2.profiles.length, 0);
  assert.equal(readMemoryProfile(charId, ctx.db), null, '画像行在生成期间被删时不得重建');
  assert.match(getMemoryProfileUpdateTasksRow(ctx.db, task2.id).error_message, /profile deleted during generation/);
});

test('R1：Case A 初始化后外部写入「同内容新版本」→ 撤销 409 且画像与版本全部保留；仅删除本提案自建版本本身不阻塞撤销', t => {
  const ctx = setup(t);
  const initP = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '初始化',
    items: [{ op: 'update', character_id: 'char-beta-0002', fields: { relationship_state: '初识的朋友' }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, initP.id, T1);
  const createdId = getProposalView(ctx.db, initP.id).items[0].result.memory_profile.created_version_id;

  // 外部只追加了一个业务快照完全相同的版本（业务 7 字段一字不差，传统快照比对看不出来）
  const externalVersion = createMemoryProfileVersion('char-beta-0002', 'background-same-body', undefined, ctx.db);
  assert.notEqual(externalVersion.id, createdId);

  const u = undo(ctx, initP.id, initP.items[0].id, T2);
  assert.equal(u.ok, false);
  assert.equal(u.status, 409);
  assert.equal(readMemoryProfile('char-beta-0002', ctx.db).relationship_state, '初识的朋友');
  assert.ok(versionRowsRaw(ctx.db, 'char-beta-0002').some(v => v.id === createdId));
  assert.ok(versionRowsRaw(ctx.db, 'char-beta-0002').some(v => v.id === externalVersion.id));

  // 反例对照：非初始化更新后，外部只删掉本提案自建的那一个版本（无其它新版本），撤销更新本身应当成功
  const baseP = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '非初始化更新',
    items: [{ op: 'update', character_id: 'char-beta-0002', fields: { pinned_summary: '提案写的摘要' }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, baseP.id, T1);
  const ownVersionId = getProposalView(ctx.db, baseP.id).items[0].result.memory_profile.created_version_id;
  ctx.db.prepare('DELETE FROM character_memory_profile_versions WHERE id = ? AND character_id = ?').run(ownVersionId, 'char-beta-0002');
  const u2 = undo(ctx, baseP.id, baseP.items[0].id, T2);
  assert.equal(u2.ok, true, `仅删除本提案版本本身不应误报后续版本冲突：${u2.error}`);
  assert.equal(readMemoryProfile('char-beta-0002', ctx.db).pinned_summary, '');

  // source_msg_ids / source_time 被外部改动（即便业务字段未变）同样拒绝撤销
  const srcP = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '改关系',
    items: [{ op: 'update', character_id: 'char-beta-0002', fields: { relationship_state: '密友' }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, srcP.id, T1);
  ctx.db.prepare("UPDATE character_memory_profiles SET source_time = '2031-01-01T00:00:00.000Z' WHERE character_id = 'char-beta-0002'").run();
  assert.equal(undo(ctx, srcP.id, srcP.items[0].id, T2).status, 409);
});

test('R1：Case B v1/v2/v3/v4 内容为 A/B/A/D，Agent 回滚到 v1 后主人手动回滚到同正文的 v3 → Agent 撤销 409 且保留 v3 回滚状态', t => {
  const ctx = setup(t);
  const charId = 'char-alpha-0001';
  const seedVersion = (state, sourceTime) => {
    patchMemoryProfile(charId, { relationship_state: state }, ctx.db);
    ctx.db.prepare('UPDATE character_memory_profiles SET source_time = ?, source_msg_ids = NULL WHERE character_id = ?').run(sourceTime, charId);
    return createMemoryProfileVersion(charId, `reason-${state}-${sourceTime}`, undefined, ctx.db);
  };
  const v1 = seedVersion('关系A', '2026-10-01T00:00:00.000Z');
  seedVersion('关系B', '2026-10-02T00:00:00.000Z');
  const v3 = seedVersion('关系A', '2026-10-03T00:00:00.000Z');
  seedVersion('关系D', '2026-10-04T00:00:00.000Z');
  assert.deepEqual(
    ctx.db.prepare('SELECT version_number FROM character_memory_profile_versions WHERE character_id = ? ORDER BY version_number').all(charId).map(r => r.version_number),
    [1, 2, 3, 4],
  );

  // Agent 回滚到 v1
  const rb = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '回滚到 v1',
    items: [{ op: 'rollback', character_id: charId, version_id: v1.id, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, rb.id, T1);
  assert.equal(readMemoryProfile(charId, ctx.db).relationship_state, '关系A');
  const revAfterAgent = profileSourceRow(ctx.db, charId).rollback_revision;

  // 主人手动回滚到 v3（正文同样是「关系A」，7 个业务字段完全不变！只有 rollback_revision / source_time / superseded 变化）
  rollbackMemoryProfile(charId, v3.id, ctx.db);
  assert.equal(readMemoryProfile(charId, ctx.db).relationship_state, '关系A', '手动回滚后正文与 Agent 回滚后完全相同');
  assert.equal(profileSourceRow(ctx.db, charId).rollback_revision, revAfterAgent + 1);

  const supersededAfterManual = versionRowsRaw(ctx.db, charId).map(v => [v.id, v.superseded]);
  const v3RowAfterManual = versionRowsRaw(ctx.db, charId).find(v => v.id === v3.id);
  assert.equal(v3RowAfterManual.superseded, 0, '回滚到 v3 后 v3.superseded 必须为 0（Agent 回滚时它是 1）');

  const u = undo(ctx, rb.id, rb.items[0].id, T2);
  assert.equal(u.ok, false);
  assert.equal(u.status, 409);
  assert.equal(readMemoryProfile(charId, ctx.db).relationship_state, '关系A');
  assert.equal(profileSourceRow(ctx.db, charId).source_time, new Date('2026-10-03T00:00:00.000Z').toISOString());
  assert.deepEqual(versionRowsRaw(ctx.db, charId).map(v => [v.id, v.superseded]), supersededAfterManual, 'v1–v4 superseded 保持主人手动回滚后的状态');
});

test('R2：旧数据 source_time=NULL 时撤销 update / rollback 精确还原 updated_at，readMemoryProfileAsOf 表现逐字节一致；未来 source_time 不倒退', t => {
  const ctx = setup(t);
  const charId = 'char-alpha-0001';
  const cutoff = { cutoff: '2022-01-01T00:00:00.000Z', inclusive: true };

  // 1) update 路径：legacy 画像 source_time=NULL、updated_at='2020-01-01 00:00:00'
  patchMemoryProfile(charId, { relationship_state: 'legacy' }, ctx.db);
  ctx.db.prepare("UPDATE character_memory_profiles SET source_time = NULL, source_msg_ids = NULL, updated_at = '2020-01-01 00:00:00' WHERE character_id = ?").run(charId);
  assert.equal(readMemoryProfileAsOf(charId, cutoff, ctx.db).relationship_state, 'legacy');

  const pUpd = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '修改 legacy',
    items: [{ op: 'update', character_id: charId, fields: { relationship_state: 'modern' }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, pUpd.id, T1);
  const updatedAtAfterApply = ctx.db.prepare('SELECT updated_at FROM character_memory_profiles WHERE character_id = ?').get(charId).updated_at;
  assert.notEqual(updatedAtAfterApply, '2020-01-01 00:00:00');

  assert.equal(undo(ctx, pUpd.id, pUpd.items[0].id, T2).ok, true);
  const rawAfterUndoUpd = ctx.db.prepare('SELECT updated_at, source_time FROM character_memory_profiles WHERE character_id = ?').get(charId);
  assert.equal(rawAfterUndoUpd.updated_at, '2020-01-01 00:00:00', 'update 撤销必须精确还原原 updated_at');
  assert.equal(rawAfterUndoUpd.source_time, null);
  assert.equal(readMemoryProfileAsOf(charId, cutoff, ctx.db).relationship_state, 'legacy', 'AsOf 视图必须与修改前一致');

  // 2) rollback 路径：目标版本信息时刻晚于 cutoff（2025），撤销后须回到 legacy 的 2020 可见性
  patchMemoryProfile(charId, { relationship_state: 'modern-2025' }, ctx.db);
  const vNew = createMemoryProfileVersion(charId, 'modern-version', undefined, ctx.db);
  ctx.db.prepare('UPDATE character_memory_profile_versions SET source_time = ? WHERE id = ?').run('2025-01-01T00:00:00.000Z', vNew.id);
  ctx.db.prepare("UPDATE character_memory_profiles SET relationship_state = 'legacy', source_time = NULL, source_msg_ids = NULL, updated_at = '2020-01-01 00:00:00' WHERE character_id = ?").run(charId);

  const pRb = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '回滚到 2025 版本',
    items: [{ op: 'rollback', character_id: charId, version_id: vNew.id, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, pRb.id, T1);
  assert.equal(readMemoryProfileAsOf(charId, cutoff, ctx.db), null, '回滚到 2025 版本后 cutoff 之前尚无画像');
  assert.equal(undo(ctx, pRb.id, pRb.items[0].id, T2).ok, true);
  const rawAfterUndoRb = ctx.db.prepare('SELECT updated_at, source_time FROM character_memory_profiles WHERE character_id = ?').get(charId);
  assert.equal(rawAfterUndoRb.updated_at, '2020-01-01 00:00:00', 'rollback 撤销必须精确还原原 updated_at');
  assert.equal(rawAfterUndoRb.source_time, null);
  assert.equal(readMemoryProfileAsOf(charId, cutoff, ctx.db).relationship_state, 'legacy');

  // 3) 未来 source_time（例如导入的时钟偏差数据）批准更新时不倒退到 now（T1=2027），撤销也精确还原
  ctx.db.prepare("UPDATE character_memory_profiles SET source_time = '2030-01-01T00:00:00.000Z' WHERE character_id = ?").run(charId);
  const pFuture = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '未来时间画像编辑',
    items: [{ op: 'update', character_id: charId, fields: { pinned_summary: '新摘要' }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, pFuture.id, T1);
  assert.equal(profileSourceRow(ctx.db, charId).source_time, '2030-01-01T00:00:00.000Z', '未来 source_time 不得倒退为批准时刻 T1');
  assert.equal(undo(ctx, pFuture.id, pFuture.items[0].id, T2).ok, true);
  assert.equal(profileSourceRow(ctx.db, charId).source_time, '2030-01-01T00:00:00.000Z');
});

test('R3：满 100 版本上限批准 update 裁掉最旧版本后，撤销完整找回被裁版本且其余版本精确一致', t => {
  const ctx = setup(t);
  const charId = 'char-alpha-0001';
  for (let i = 1; i <= 100; i += 1) {
    patchMemoryProfile(charId, { relationship_state: `关系阶段-${i}`, pinned_summary: `摘要-${i}` }, ctx.db);
    createMemoryProfileVersion(charId, i === 1 ? 'oldest-special-reason' : `seed-v${i}`, undefined, ctx.db);
  }
  const oldestBefore = ctx.db.prepare('SELECT id FROM character_memory_profile_versions WHERE character_id = ? ORDER BY version_number ASC LIMIT 1').get(charId);
  ctx.db.prepare(`
    UPDATE character_memory_profile_versions
    SET task_id = 4242, created_at = '2020-05-06 07:08:09', source_time = '2020-05-06T07:08:09.000Z',
        source_msg_ids = ?, superseded = 1
    WHERE id = ?
  `).run(JSON.stringify(['msg-alpha-0001abcd']), oldestBefore.id);

  const snapshotBefore = versionRowsRaw(ctx.db, charId);
  assert.equal(snapshotBefore.length, 100);

  const p = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '第 101 次写入',
    items: [{ op: 'update', character_id: charId, fields: { pinned_summary: '第 101 次摘要' }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, p.id, T1);
  const afterApply = versionRowsRaw(ctx.db, charId);
  assert.equal(afterApply.length, 100);
  assert.ok(!afterApply.some(v => v.id === oldestBefore.id), '批准时最旧版本已被 100 上限裁剪');
  const itemResult = getProposalView(ctx.db, p.id).items[0].result.memory_profile;
  assert.equal(itemResult.pruned_versions.length, 1);
  assert.equal(itemResult.pruned_versions[0].id, oldestBefore.id);

  const u = undo(ctx, p.id, p.items[0].id, T2);
  assert.equal(u.ok, true, u.error);
  const afterUndo = versionRowsRaw(ctx.db, charId);
  assert.equal(afterUndo.length, 100);
  assert.deepEqual(afterUndo, snapshotBefore, '100 个版本的 id/version_number/snapshot/reason/task_id/created_at/source_time/source_msg_ids/superseded 全部精确还原');
});

test('R4：纯空白 id（含仅空白单项与混合合法项）在业务校验整份拒绝且不写提案表', t => {
  const ctx = setup(t);
  proposeFail(ctx, 'create_creative_config_proposal', {
    summary: '纯空白 update id',
    items: [{ kind: 'behavior_pill', op: 'update', id: '   ', name: '新名', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  }, /update 项的 id 不能为空或全为空白/);

  proposeFail(ctx, 'create_creative_config_proposal', {
    summary: '纯空白 delete id',
    items: [{ kind: 'artist_string', op: 'delete', id: ' \t\n ', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  }, /delete 项的 id 不能为空或全为空白/);

  proposeFail(ctx, 'create_creative_config_proposal', {
    summary: '空白 id 混一个合法 create',
    items: [
      { kind: 'behavior_pill', op: 'delete', id: '   ', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
      { kind: 'behavior_pill', op: 'create', name: '合法新药丸', content: '正文', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
    ],
  }, /id 不能为空或全为空白/);

  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM agent_proposals').get().n, 0, '混合项里只要一项 id 全空白整份不落库');
});

test('R5：脏历史快照（非字符串字段、带空白与空项 open_threads）的 before 预览、批准回滚写入与直接回滚三者逐字符一致', t => {
  const ctx = setup(t);
  const charId = 'char-alpha-0001';
  patchMemoryProfile(charId, { relationship_state: '当前关系', pinned_summary: '当前摘要' }, ctx.db);

  const dirtySnapshot = { relationship_state: 'target', pinned_summary: 123, open_threads: ['  test  ', ' '] };
  ctx.db.prepare(`
    INSERT INTO character_memory_profile_versions (character_id, version_number, snapshot_json, reason, created_at, superseded)
    VALUES (?, 1, ?, 'dirty-snapshot', '2026-01-01 00:00:00', 0)
  `).run(charId, JSON.stringify(dirtySnapshot));
  const versionId = ctx.db.prepare('SELECT id FROM character_memory_profile_versions WHERE character_id = ?').get(charId).id;

  const expectedBusiness = {
    profile_name: '',
    relationship_state: 'target',
    recent_story_state: '',
    emotional_baseline: '',
    open_threads: ['test'],
    user_profile_summary: '',
    pinned_summary: '123',
  };

  const rb = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '回滚到脏快照版本',
    items: [{ op: 'rollback', character_id: charId, version_id: versionId, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  const previewBeforeApproval = rb.items[0].before.memory_profile_rollback.target_version.snapshot;
  assert.deepEqual(previewBeforeApproval, expectedBusiness, '提案预览快照必须经过同一套规范化');
  assert.equal(readMemoryProfile(charId, ctx.db).relationship_state, '当前关系', '未批准前画像不变');

  approveAll(ctx, rb.id, T1);
  const { character_id: _cid, updated_at: _ua, source_time: _st, ...appliedBusiness } = readMemoryProfile(charId, ctx.db);
  void _cid; void _ua; void _st;
  assert.deepEqual(appliedBusiness, previewBeforeApproval, '批准写入 DB 的 7 个字段与预览逐字符一致');

  // 对照直接调 rollbackMemoryProfile 到同一版本的结果也完全相同
  patchMemoryProfile(charId, { relationship_state: '再次改乱' }, ctx.db);
  const direct = rollbackMemoryProfile(charId, versionId, ctx.db);
  const { character_id: _cid2, updated_at, source_time, ...directBusiness } = direct;
  void _cid2; void updated_at; void source_time;
  assert.deepEqual(directBusiness, expectedBusiness);
});

test('R6：同提案删除 A 和 B，正序撤销、逆序撤销均恢复 [A, B, C]；外部插入 D 后正序撤销仍保持相对顺序', t => {
  const ctx = setup(t);
  const items = [
    { id: 'pill-aaaa-00000001', name: 'A', content: 'ca', weight: 0.9 },
    { id: 'pill-bbbb-00000002', name: 'B', content: 'cb', weight: 0.8 },
    { id: 'pill-cccc-00000003', name: 'C', content: 'cc', weight: 0.7 },
  ];

  const runCase = (mode) => {
    writeSetting(ctx.db, 'behavior_pills', items);
    const p = proposeOk(ctx, 'create_creative_config_proposal', {
      summary: '同时删除 A 和 B',
      items: [
        { kind: 'behavior_pill', op: 'delete', id: items[0].id, reason: '删A', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
        { kind: 'behavior_pill', op: 'delete', id: items[1].id, reason: '删B', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
      ],
    });
    approveAll(ctx, p.id, T1);
    assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills'), [items[2]]);

    if (mode === 'external-insert') {
      const d = { id: 'pill-dddd-00000004', name: 'D', content: 'cd' };
      writeSetting(ctx.db, 'behavior_pills', [d, items[2]]);
      assert.equal(undo(ctx, p.id, p.items[0].id, T2).ok, true); // 正序先撤 A
      assert.equal(undo(ctx, p.id, p.items[1].id, T2).ok, true); // 再撤 B
      const ids = readSettingRaw(ctx.db, 'behavior_pills').map(x => x.id);
      assert.deepEqual(ids, [d.id, items[0].id, items[1].id, items[2].id], `外部插入 D 后顺序应为 [D, A, B, C]，实际 ${ids}`);
      return;
    }

    const order = mode === 'forward' ? [0, 1] : [1, 0];
    for (const idx of order) {
      const u = undo(ctx, p.id, p.items[idx].id, T2);
      assert.equal(u.ok, true, `${mode} 撤销第 ${idx} 项失败：${u.error}`);
    }
    assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills'), items, `${mode} 撤销后必须完整恢复 [A, B, C] 及扩展字段`);
  };

  runCase('forward');
  runCase('reverse');
  runCase('external-insert');
});

test('C2：目标与非目标条目的扩展字段（如 weight: 0.8）在 create/update/delete 及各自撤销中完整保留', t => {
  const ctx = setup(t);
  const initialPills = [
    { id: 'ext-pill-a-000001', name: '药丸A', content: '内容A', weight: 0.8, style_meta: { level: 3 } },
    { id: 'ext-pill-b-000002', name: '药丸B', content: '内容B', weight: 0.3, palette: 'warm' },
    { id: 'ext-pill-c-000003', name: '药丸C', content: '内容C', weight: 0.55 },
  ];
  writeSetting(ctx.db, 'behavior_pills', initialPills);
  writeSetting(ctx.db, 'artist_strings', [
    { id: 'ext-art-a-000001', name: '厚涂A', tags: 'oil', weight: 0.8, artist_ref: 'some-artist' },
  ]);

  const p = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '混合增改删带扩展字段',
    items: [
      { kind: 'behavior_pill', op: 'update', id: 'ext-pill-a-000001', content: '内容A-改', reason: '改A', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
      { kind: 'behavior_pill', op: 'delete', id: 'ext-pill-b-000002', reason: '删B', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
      { kind: 'behavior_pill', op: 'create', name: '药丸N', content: '内容N', reason: '加N', confidence: 0.9, evidence: { note: '无原文依据' } },
      { kind: 'artist_string', op: 'update', id: 'ext-art-a-000001', tags: 'watercolor', reason: '改画师', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
    ],
  });
  approveAll(ctx, p.id, T1);

  const pillsApplied = readSettingRaw(ctx.db, 'behavior_pills');
  assert.deepEqual(pillsApplied[0], { id: 'ext-pill-a-000001', name: '药丸A', content: '内容A-改', weight: 0.8, style_meta: { level: 3 } }, 'update 后目标条目扩展字段必须保留');
  assert.deepEqual(pillsApplied[1], initialPills[2], '未改动的非目标条目逐字段保留（含扩展字段）');
  assert.deepEqual(Object.keys(pillsApplied[2]).sort(), ['content', 'id', 'name']);
  assert.deepEqual(readSettingRaw(ctx.db, 'artist_strings'), [{ id: 'ext-art-a-000001', name: '厚涂A', tags: 'watercolor', weight: 0.8, artist_ref: 'some-artist' }]);

  // 正序逐项撤销（update 撤销本身也是反例之一），最终完全恢复原数组
  for (let i = 0; i < p.items.length; i += 1) {
    const u = undo(ctx, p.id, p.items[i].id, T2);
    assert.equal(u.ok, true, `第 ${i} 项撤销失败：${u.error}`);
  }
  assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills'), initialPills, '全部撤销后扩展字段与顺序完整复原');
  assert.deepEqual(readSettingRaw(ctx.db, 'artist_strings'), [{ id: 'ext-art-a-000001', name: '厚涂A', tags: 'oil', weight: 0.8, artist_ref: 'some-artist' }]);
});

test('C2：重复 ID 歧义在创建时拒绝、批准时判 stale、撤销时 409，绝不误删或误改其中一条', t => {
  const ctx = setup(t);
  const dupList = [
    { id: 'dup-pill-12345678', name: '第一份', content: '内容一' },
    { id: 'dup-pill-12345678', name: '第二份', content: '内容二' },
  ];
  writeSetting(ctx.db, 'behavior_pills', dupList);

  proposeFail(ctx, 'create_creative_config_proposal', {
    summary: '重复 ID update',
    items: [{ kind: 'behavior_pill', op: 'update', id: 'dup-pill-12345678', name: '改名', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  }, /重复 ID/);
  proposeFail(ctx, 'create_creative_config_proposal', {
    summary: '重复 ID delete',
    items: [{ kind: 'behavior_pill', op: 'delete', id: 'dup-pill-12345678', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  }, /重复 ID/);

  // 提案时唯一，批准前外部插入同 ID 第二份 → 批准 stale，两条都不动
  writeSetting(ctx.db, 'behavior_pills', [dupList[0]]);
  const pUpd = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '单份时提 update',
    items: [{ kind: 'behavior_pill', op: 'update', id: 'dup-pill-12345678', content: '改掉' , reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  const pDel = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '单份时提 delete',
    items: [{ kind: 'behavior_pill', op: 'delete', id: 'dup-pill-12345678', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  writeSetting(ctx.db, 'behavior_pills', dupList);
  assert.equal(approve(ctx, pUpd.id).items[0].state, 'stale');
  assert.equal(approve(ctx, pDel.id).items[0].state, 'stale');
  assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills'), dupList);

  // update / create 批准后外部复制出重复 ID → 撤销 409，绝不误删或误改任何一条
  writeSetting(ctx.db, 'behavior_pills', [dupList[0]]);
  const uP = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '批准后改',
    items: [{ kind: 'behavior_pill', op: 'update', id: 'dup-pill-12345678', content: 'Agent 改过' , reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, uP.id, T1);
  const modified = readSettingRaw(ctx.db, 'behavior_pills')[0];
  writeSetting(ctx.db, 'behavior_pills', [modified, { ...modified, name: '外部同名副本' }]);
  const uRes = undo(ctx, uP.id, uP.items[0].id, T2);
  assert.equal(uRes.status, 409);
  assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills').map(x => x.name), ['第一份', '外部同名副本']);

  writeSetting(ctx.db, 'behavior_pills', []);
  const cP = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '新建后被复制',
    items: [{ kind: 'behavior_pill', op: 'create', name: '独生子', content: '内容', reason: 'r', confidence: 0.9, evidence: { note: '无原文依据' } }],
  });
  approveAll(ctx, cP.id, T1);
  const created = readSettingRaw(ctx.db, 'behavior_pills')[0];
  writeSetting(ctx.db, 'behavior_pills', [created, { ...created }]);
  assert.equal(undo(ctx, cP.id, cP.items[0].id, T2).status, 409);
  assert.equal(readSettingRaw(ctx.db, 'behavior_pills').length, 2, '重复 ID 时 create 撤销绝不批量 filter 误删多条');
});

test('O2：画像与创作配置常量复用 MAX_MEDIUM_TEXT', () => {
  const { MAX_MEDIUM_TEXT } = require('../src/lib/schemas.ts');
  assert.equal(MAX_PROFILE_TEXT, MAX_MEDIUM_TEXT);
  assert.equal(MAX_CREATIVE_TAGS, MAX_MEDIUM_TEXT);
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. 第二轮复审回归测试（C1 批处理, C2 扩展/脏字段, R2 隐式未来 updated_at, R3 无画像裁剪, R5 原始话题串, R6 两层锚点）
// ─────────────────────────────────────────────────────────────────────────────

test('C1 批量认领（limit: 5）2 个任务：撤销初始化只跳过已读 seed 的 task1，不误杀 task2 的 claim_token 且 task2 读到空画像正常落库', async t => {
  const ctx = setup(t);
  const charId = 'char-gamma-0003';
  const initP = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '初始化 seed',
    items: [{ op: 'update', character_id: charId, fields: { relationship_state: 'seed' }, reason: 'init', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, initP.id, T1);

  const task1 = enqueueMemoryProfilePatchExtraction(charId, '信号一', 'memory_extraction', ctx.db, { sourceTime: T2 });
  const task2 = enqueueMemoryProfilePatchExtraction(charId, '信号二', 'memory_extraction', ctx.db, { sourceTime: T2 });

  const task1Started = deferred();
  const task1Gate = deferred();
  const calls = [];
  let task1SeenRel = null;
  let task2SeenRel = null;

  const running = processMemoryProfileUpdateTasks({
    db: ctx.db,
    limit: 5,
    characterId: charId,
    generatePatch: async (task, currentProfile) => {
      calls.push(task.id);
      if (task.id === task1.id) {
        task1SeenRel = currentProfile.relationship_state;
        task1Started.resolve();
        await task1Gate.promise;
        return { pinned_summary: 'derived-from-seed' };
      }
      task2SeenRel = currentProfile.relationship_state;
      return { recent_story_state: 'from-task-2' };
    },
  });

  await task1Started.promise;
  // 两个任务都已被同一批认领为 processing，且持有各自的 claim_token
  const t1Mid = getMemoryProfileUpdateTasksRow(ctx.db, task1.id);
  const t2Mid = getMemoryProfileUpdateTasksRow(ctx.db, task2.id);
  assert.equal(t1Mid.status, 'processing');
  assert.equal(t2Mid.status, 'processing');
  assert.ok(t1Mid.claim_token && t2Mid.claim_token, '两个任务均已被认领并持有 claim_token');

  // 主人撤销初始化：不能把尚未开始读画像的 task2 标 done 或清掉 claim_token
  assert.equal(undo(ctx, initP.id, initP.items[0].id, T3).ok, true);
  assert.equal(readMemoryProfile(charId, ctx.db), null);
  assert.equal(getMemoryProfileUpdateTasksRow(ctx.db, task2.id).status, 'processing', '未开始的 task2 不得被误杀为 done');
  assert.equal(getMemoryProfileUpdateTasksRow(ctx.db, task2.id).claim_token, t2Mid.claim_token, 'task2 的 claim_token 必须保持不变');

  task1Gate.resolve();
  const result = await running;
  assert.equal(task1SeenRel, 'seed', 'task1 在撤销前确实读到了 seed');
  assert.equal(task2SeenRel, '', `task2 在撤销后才读画像，必须读到空字符串而不是 seed，实际为 ${JSON.stringify(task2SeenRel)}`);
  assert.equal(result.processed, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.failed, 0);

  const finalT1 = getMemoryProfileUpdateTasksRow(ctx.db, task1.id);
  assert.equal(finalT1.status, 'done');
  assert.equal(finalT1.error_message, 'profile init undone during generation; generated patch skipped');

  const finalProfile = readMemoryProfile(charId, ctx.db);
  assert.ok(finalProfile, 'task2 正常生效后画像应存在');
  assert.equal(finalProfile.recent_story_state, 'from-task-2');
  assert.equal(finalProfile.pinned_summary, '', 'task1 的 derived-from-seed 绝不能写入');
  assert.equal(finalProfile.relationship_state, '', '画像关系状态不得残留 seed 或派生值');
  assert.equal(versionRowsRaw(ctx.db, charId).length, 1, '只有 task2 产生 1 个版本');
});

test('C1 批量认领 + task2 返回空 patch {}：不重建空画像行、版本为 0，两个任务均正常完成跳过', async t => {
  const ctx = setup(t);
  const charId = 'char-gamma-0003';
  const initP = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '初始化 seed',
    items: [{ op: 'update', character_id: charId, fields: { relationship_state: 'seed' }, reason: 'init', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, initP.id, T1);

  const task1 = enqueueMemoryProfilePatchExtraction(charId, '信号一', 'memory_extraction', ctx.db, { sourceTime: T2 });
  const task2 = enqueueMemoryProfilePatchExtraction(charId, '信号二', 'memory_extraction', ctx.db, { sourceTime: T2 });

  const task1Started = deferred();
  const task1Gate = deferred();
  const running = processMemoryProfileUpdateTasks({
    db: ctx.db,
    limit: 5,
    characterId: charId,
    generatePatch: async task => {
      if (task.id === task1.id) {
        task1Started.resolve();
        await task1Gate.promise;
        return { pinned_summary: 'derived-from-seed' };
      }
      return {};
    },
  });

  await task1Started.promise;
  assert.equal(undo(ctx, initP.id, initP.items[0].id, T3).ok, true);
  task1Gate.resolve();
  const result = await running;

  assert.equal(result.processed, 0);
  assert.equal(result.skipped, 2);
  assert.equal(result.failed, 0);
  assert.deepEqual(result.profiles, [], '两个任务都没建画像时 profiles 为空');
  assert.equal(readMemoryProfile(charId, ctx.db), null, 'task2 空 patch 绝不能重建空白画像行');
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM character_memory_profiles WHERE character_id = ?').get(charId).n, 0);
  assert.equal(versionRowsRaw(ctx.db, charId).length, 0);
  assert.equal(getMemoryProfileUpdateTasksRow(ctx.db, task1.id).error_message, 'profile init undone during generation; generated patch skipped');
  assert.equal(getMemoryProfileUpdateTasksRow(ctx.db, task2.id).error_message, 'empty profile patch skipped');
});

test('C2 反例 A：批准新建画师串后外部增加 weight: 0.8，撤销新建返回 409 且保留条目及扩展字段', t => {
  const ctx = setup(t);
  writeSetting(ctx.db, 'artist_strings', [{ id: 'artist-base-0001', name: '基础', tags: 'base tags' }]);
  const p = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '新建画师串',
    items: [{ kind: 'artist_string', op: 'create', name: '新画风', tags: 'new style', reason: 'r', confidence: 0.9, evidence: { note: '无原文依据' } }],
  });
  approveAll(ctx, p.id, T1);
  const createdId = p.items[0].before.creative_item_creation.id;

  writeSetting(ctx.db, 'artist_strings', readSettingRaw(ctx.db, 'artist_strings').map(item => item.id === createdId ? { ...item, weight: 0.8 } : item));
  const u = undo(ctx, p.id, p.items[0].id, T2);
  assert.equal(u.ok, false);
  assert.equal(u.status, 409);
  const list = readSettingRaw(ctx.db, 'artist_strings');
  assert.equal(list.length, 2);
  assert.deepEqual(list[1], { id: createdId, name: '新画风', tags: 'new style', weight: 0.8 });
});

test('C2 反例 B：生成删除画师串提案后批准前外部增加 weight: 0.9，批准返回 stale 且不删条目', t => {
  const ctx = setup(t);
  writeSetting(ctx.db, 'artist_strings', [{ id: 'artist-del-00001', name: '待删画师', tags: 'cel shading' }]);
  const p = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '删除画师串',
    items: [{ kind: 'artist_string', op: 'delete', id: 'artist-del-00001', reason: 'r', confidence: 0.9, evidence: { note: '无原文依据' } }],
  });
  assert.deepEqual(p.items[0].before.creative_item_deletion.raw_item, { id: 'artist-del-00001', name: '待删画师', tags: 'cel shading' });

  writeSetting(ctx.db, 'artist_strings', [{ id: 'artist-del-00001', name: '待删画师', tags: 'cel shading', weight: 0.9 }]);
  const res = approve(ctx, p.id);
  assert.equal(res.ok, true);
  assert.equal(res.items[0].state, 'stale', '扩展字段 weight 被修改后删除必须判 stale');
  assert.deepEqual(readSettingRaw(ctx.db, 'artist_strings'), [{ id: 'artist-del-00001', name: '待删画师', tags: 'cel shading', weight: 0.9 }]);
});

test('C2 反例 C：目标条目含非字符串脏字段（tags: 123 或 name: 42）时创建更新提案明确拒绝且原始存储字节不变；批准后变脏判 stale', t => {
  const ctx = setup(t);
  const dirtyList = [{ id: 'artist-dirty-12345', name: '示例', tags: 123 }];
  writeSetting(ctx.db, 'artist_strings', dirtyList);
  const rawBefore = ctx.db.prepare("SELECT value FROM settings WHERE key = 'artist_strings'").get().value;

  proposeFail(ctx, 'create_creative_config_proposal', {
    summary: '编辑脏 tags',
    items: [{ kind: 'artist_string', op: 'update', id: 'artist-dirty-12345', tags: 'oil painting', reason: 'r', confidence: 0.9, evidence: { note: '无原文依据' } }],
  }, /tags 不是字符串/);
  assert.equal(ctx.db.prepare("SELECT value FROM settings WHERE key = 'artist_strings'").get().value, rawBefore, '创建被拒绝时原始存储一个字节都不变');

  writeSetting(ctx.db, 'artist_strings', [{ id: 'artist-dirty-12345', name: 42, tags: 'oil' }]);
  proposeFail(ctx, 'create_creative_config_proposal', {
    summary: '编辑脏 name',
    items: [{ kind: 'artist_string', op: 'update', id: 'artist-dirty-12345', tags: 'watercolor', reason: 'r', confidence: 0.9, evidence: { note: '无原文依据' } }],
  }, /name 不是字符串/);

  // 创建时干净、批准前外部把 tags 改成 123 → 批准判 stale，绝不把 123 当 "" 处理
  writeSetting(ctx.db, 'artist_strings', [{ id: 'artist-dirty-12345', name: '示例', tags: 'clean' }]);
  const p = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '批准后变脏',
    items: [{ kind: 'artist_string', op: 'update', id: 'artist-dirty-12345', tags: 'changed', reason: 'r', confidence: 0.9, evidence: { note: '无原文依据' } }],
  });
  writeSetting(ctx.db, 'artist_strings', [{ id: 'artist-dirty-12345', name: '示例', tags: 123 }]);
  assert.equal(approve(ctx, p.id).items[0].state, 'stale');
  assert.deepEqual(readSettingRaw(ctx.db, 'artist_strings'), [{ id: 'artist-dirty-12345', name: '示例', tags: 123 }]);

  // 原对象缺失可选字段 name：批准新增、撤销后恢复为「缺失」而不是残留空字符串 ""
  writeSetting(ctx.db, 'behavior_pills', [{ id: 'pill-noname-00001', content: '只有正文', extra: 1 }]);
  const pName = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '补名字',
    items: [{ kind: 'behavior_pill', op: 'update', id: 'pill-noname-00001', name: '后来补的名', reason: 'r', confidence: 0.9, evidence: { note: '无原文依据' } }],
  });
  approveAll(ctx, pName.id, T1);
  assert.equal(readSettingRaw(ctx.db, 'behavior_pills')[0].name, '后来补的名');
  assert.equal(undo(ctx, pName.id, pName.items[0].id, T2).ok, true);
  assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills'), [{ id: 'pill-noname-00001', content: '只有正文', extra: 1 }], '原本缺失 name 的条目撤销后必须恢复缺失状态');

  // 原对象缺失可选字段 tags：同理恢复缺失
  writeSetting(ctx.db, 'artist_strings', [{ id: 'artist-notags-0001', name: '只有名字' }]);
  const pTags = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '补标签',
    items: [{ kind: 'artist_string', op: 'update', id: 'artist-notags-0001', tags: 'line art', reason: 'r', confidence: 0.9, evidence: { note: '无原文依据' } }],
  });
  approveAll(ctx, pTags.id, T1);
  assert.equal(undo(ctx, pTags.id, pTags.items[0].id, T2).ok, true);
  assert.deepEqual(readSettingRaw(ctx.db, 'artist_strings'), [{ id: 'artist-notags-0001', name: '只有名字' }]);
});

test('R2：legacy 画像 source_time=NULL 且 updated_at 为未来 2050 年，批准只改 profile_name 前后及撤销后 2040 截止的 AsOf 全部为 null', t => {
  const ctx = setup(t);
  const charId = 'char-alpha-0001';
  patchMemoryProfile(charId, { relationship_state: 'legacy' }, ctx.db);
  ctx.db.prepare("UPDATE character_memory_profiles SET source_time = NULL, source_msg_ids = NULL, updated_at = '2050-01-01 00:00:00' WHERE character_id = ?").run(charId);

  const cutoff = { cutoff: '2040-01-01T00:00:00.000Z', inclusive: true };
  assert.equal(readMemoryProfileAsOf(charId, cutoff, ctx.db), null, '修改前隐式信息时刻为 2050，晚于 2040 截止');

  const p = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '只改画像名',
    items: [{ op: 'update', character_id: charId, fields: { profile_name: '新画像名' }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  // 批准时刻 T1 是 2027 年，早于隐式信息时刻 2050 年：若先 patch 覆盖 updated_at 再算 source_time，就会错算成 2027 导致 2040 可见！
  approveAll(ctx, p.id, T1);
  assert.equal(profileSourceRow(ctx.db, charId).source_time, '2050-01-01T00:00:00.000Z', '必须基于 patch 前的旧 updated_at 计算 nextSource');
  assert.equal(readMemoryProfileAsOf(charId, cutoff, ctx.db), null, '批准后 2040 截止仍然看不到画像');

  assert.equal(undo(ctx, p.id, p.items[0].id, T2).ok, true);
  const rawAfter = ctx.db.prepare('SELECT updated_at, source_time, profile_name FROM character_memory_profiles WHERE character_id = ?').get(charId);
  assert.equal(rawAfter.updated_at, '2050-01-01 00:00:00');
  assert.equal(rawAfter.source_time, null);
  assert.equal(rawAfter.profile_name, '');
  assert.equal(readMemoryProfileAsOf(charId, cutoff, ctx.db), null, '撤销后 2040 截止仍然看不到画像');
});

test('R3：无画像行但已有 100 个历史版本时，批准初始化裁掉 v1 后撤销，画像回到 null 且完整 100 版含 v1 全列精确恢复', t => {
  const ctx = setup(t);
  const charId = 'char-alpha-0001';
  for (let i = 1; i <= 100; i += 1) {
    patchMemoryProfile(charId, { relationship_state: `历史关系-${i}` }, ctx.db);
    createMemoryProfileVersion(charId, `history-v${i}`, undefined, ctx.db);
  }
  // 把 v1 加上特殊列值以便确认逐列恢复，然后删除画像主行（保留 100 个历史版本）
  const v1Id = ctx.db.prepare('SELECT id FROM character_memory_profile_versions WHERE character_id = ? AND version_number = 1').get(charId).id;
  ctx.db.prepare(`
    UPDATE character_memory_profile_versions
    SET task_id = 8888, created_at = '2019-02-03 04:05:06', source_time = '2019-02-03T04:05:06.000Z',
        source_msg_ids = ?, superseded = 1, snapshot_json = ?
    WHERE id = ?
  `).run(JSON.stringify(['msg-alpha-0002abcd']), JSON.stringify({ relationship_state: '最初起点' }), v1Id);
  ctx.db.prepare('DELETE FROM character_memory_profiles WHERE character_id = ?').run(charId);

  assert.equal(readMemoryProfile(charId, ctx.db), null);
  const versionsBefore = versionRowsRaw(ctx.db, charId);
  assert.equal(versionsBefore.length, 100);

  const p = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '无画像行初始化',
    items: [{ op: 'update', character_id: charId, fields: { relationship_state: '新初始化关系' }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  assert.equal(p.items[0].before.memory_profile.existed, false);
  approveAll(ctx, p.id, T1);
  assert.equal(versionRowsRaw(ctx.db, charId).length, 100);
  assert.ok(!versionRowsRaw(ctx.db, charId).some(v => v.id === v1Id), '批准初始化后 v1 被 100 上限裁掉');
  const appliedMeta = getProposalView(ctx.db, p.id).items[0].result.memory_profile;
  assert.equal(appliedMeta.existed_before, false);
  assert.equal(appliedMeta.pruned_versions.length, 1);

  const u = undo(ctx, p.id, p.items[0].id, T2);
  assert.equal(u.ok, true, u.error);
  assert.equal(readMemoryProfile(charId, ctx.db), null, '初始化撤销后画像主行回到 null');
  assert.deepEqual(versionRowsRaw(ctx.db, charId), versionsBefore, '100 个历史版本（含 v1 全列）完整恢复');
});

test('R3-Test：真实满 100 版裁剪后另一角色占用被裁 v1 原 ID，撤销在 restorePrunedVersions 抛 409 且整事务回滚不留下半截修改', t => {
  const ctx = setup(t);
  const charA = 'char-alpha-0001';
  const charB = 'char-beta-0002';
  for (let i = 1; i <= 100; i += 1) {
    patchMemoryProfile(charA, { relationship_state: `阶段-${i}` }, ctx.db);
    createMemoryProfileVersion(charA, i === 1 ? 'v1-oldest' : `v${i}`, undefined, ctx.db);
  }
  const v1Row = ctx.db.prepare('SELECT id, version_number FROM character_memory_profile_versions WHERE character_id = ? ORDER BY version_number ASC LIMIT 1').get(charA);
  const prunedId = v1Row.id;
  assert.equal(v1Row.version_number, 1);

  // 角色 A 走正常非初始化 update，批准建 v101 并裁剪掉 v1
  const p = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '第 101 版修改',
    items: [{ op: 'update', character_id: charA, fields: { pinned_summary: '提案写入的摘要' }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, p.id, T1);
  const itemResultRaw = ctx.db.prepare('SELECT result_json FROM agent_proposal_items WHERE id = ?').get(p.items[0].id).result_json;
  const prunedList = JSON.parse(itemResultRaw).memory_profile.pruned_versions;
  assert.ok(Array.isArray(prunedList), 'result_json 中 pruned_versions 必须是真正的 JSON 数组');
  assert.ok(prunedList.some(v => v.id === prunedId), 'pruned_versions 必须包含真实被裁掉的 v1 id');
  assert.equal(versionRowsRaw(ctx.db, charA).length, 100);

  // 另一角色 B 显式插入一条 id = prunedId 的版本记录（主键跨表全局唯一，仅 character_id 不同）
  ctx.db.prepare(`
    INSERT INTO character_memory_profile_versions (id, character_id, version_number, snapshot_json, reason, created_at, superseded)
    VALUES (?, ?, 1, '{"relationship_state":"角色B占用记录"}', 'squatter-from-B', '2026-06-01 00:00:00', 0)
  `).run(prunedId, charB);

  const versionsABefore = versionRowsRaw(ctx.db, charA);
  const versionsBBefore = versionRowsRaw(ctx.db, charB);
  const profileABefore = readMemoryProfile(charA, ctx.db);

  const u = undo(ctx, p.id, p.items[0].id, T2);
  assert.equal(u.ok, false);
  assert.equal(u.status, 409);
  assert.match(u.error, /已被新记录占用|不能安全恢复被裁剪的旧版本/, `错误应来自 restorePrunedVersions 占用检查，实际：${u.error}`);
  assert.ok(!u.error.includes('又产生了新版本'), `绝不能误报成 laterVersion 冲突：${u.error}`);

  assert.deepEqual(versionRowsRaw(ctx.db, charA), versionsABefore, '事务整体回滚：角色 A 的版本列表完全未变');
  assert.deepEqual(versionRowsRaw(ctx.db, charB), versionsBBefore, '角色 B 的版本记录完全未变');
  assert.deepEqual(readMemoryProfile(charA, ctx.db), profileABefore, '事务整体回滚：角色 A 的画像内容未变');
});

test('R5：原始 open_threads 含未 trim 空格与空串时，回滚撤销与修改 open_threads 撤销都原样写回原始字符串', t => {
  const ctx = setup(t);
  const charId = 'char-alpha-0001';
  const rawThreads = '["  A  ", " ", "B"]';

  patchMemoryProfile(charId, { relationship_state: '目标版本关系', open_threads: ['目标话题'] }, ctx.db);
  const targetVer = createMemoryProfileVersion(charId, 'target-with-clean-threads', undefined, ctx.db);

  // 直接把原始列写成未规范化的 JSON 字符串
  ctx.db.prepare("UPDATE character_memory_profiles SET relationship_state = '当前关系', open_threads = ? WHERE character_id = ?").run(rawThreads, charId);
  const readRawThreads = () => ctx.db.prepare('SELECT open_threads FROM character_memory_profiles WHERE character_id = ?').get(charId).open_threads;
  assert.equal(readRawThreads(), rawThreads);

  // 1) 批准回滚再撤销
  const rb = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '回滚再撤销',
    items: [{ op: 'rollback', character_id: charId, version_id: targetVer.id, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, rb.id, T1);
  assert.deepEqual(JSON.parse(readRawThreads()), ['目标话题'], '批准回滚后话题变成目标版本内容');
  assert.equal(undo(ctx, rb.id, rb.items[0].id, T2).ok, true);
  assert.equal(readRawThreads(), rawThreads, '回滚撤销必须把原始 open_threads 字符串原样写回（含空格与空串）');

  // 2) 批准修改 open_threads 再撤销
  const up = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '改 open_threads 再撤销',
    items: [{ op: 'update', character_id: charId, fields: { open_threads: ['新话题一', '新话题二'] }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, up.id, T1);
  assert.equal(readRawThreads(), JSON.stringify(['新话题一', '新话题二']));
  assert.equal(undo(ctx, up.id, up.items[0].id, T2).ok, true);
  assert.equal(readRawThreads(), rawThreads, '修改 open_threads 撤销必须把原始字符串原样写回');
});

test('R6 两层锚点：批准前外部插入 D / 重排后批准删 B 再撤销，恢复批准时真实相对位置', t => {
  const ctx = setup(t);
  const A = { id: 'anchor-a-00000001', name: 'A', content: 'a' };
  const B = { id: 'anchor-b-00000002', name: 'B', content: 'b' };
  const C = { id: 'anchor-c-00000003', name: 'C', content: 'c' };
  const D = { id: 'anchor-d-00000004', name: 'D', content: 'd' };

  // Case 1：[A, B, C] 提案 → 批准前外部插入 D 得 [D, A, B, C] → 批准删 B → 撤销 B → [D, A, B, C]
  writeSetting(ctx.db, 'behavior_pills', [A, B, C]);
  const p1 = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '删 B',
    items: [{ kind: 'behavior_pill', op: 'delete', id: B.id, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  writeSetting(ctx.db, 'behavior_pills', [D, A, B, C]);
  approveAll(ctx, p1.id, T1);
  assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills').map(x => x.id), [D.id, A.id, C.id]);
  assert.equal(undo(ctx, p1.id, p1.items[0].id, T2).ok, true);
  assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills'), [D, A, B, C]);

  // Case 2：[A, B, C] 提案 → 批准前外部重排得 [B, A, C] → 批准删 B → 撤销 B → [B, A, C]（不得退回创建时的 A 之后）
  writeSetting(ctx.db, 'behavior_pills', [A, B, C]);
  const p2 = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '删重排后的 B',
    items: [{ kind: 'behavior_pill', op: 'delete', id: B.id, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  writeSetting(ctx.db, 'behavior_pills', [B, A, C]);
  approveAll(ctx, p2.id, T1);
  assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills').map(x => x.id), [A.id, C.id]);
  assert.equal(undo(ctx, p2.id, p2.items[0].id, T2).ok, true);
  assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills'), [B, A, C]);

  // Case 3：[A, B, C] 提案同批删 A 和 B → 批准前外部插入 D 得 [D, A, B, C] → 批准删 A、B → 正序撤 A 再撤 B → [D, A, B, C]
  writeSetting(ctx.db, 'behavior_pills', [A, B, C]);
  const p3 = proposeOk(ctx, 'create_creative_config_proposal', {
    summary: '删 A 和 B',
    items: [
      { kind: 'behavior_pill', op: 'delete', id: A.id, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
      { kind: 'behavior_pill', op: 'delete', id: B.id, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
    ],
  });
  writeSetting(ctx.db, 'behavior_pills', [D, A, B, C]);
  approveAll(ctx, p3.id, T1);
  assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills').map(x => x.id), [D.id, C.id]);
  assert.equal(undo(ctx, p3.id, p3.items[0].id, T2).ok, true, '先撤 A');
  assert.equal(undo(ctx, p3.id, p3.items[1].id, T2).ok, true, '再撤 B');
  assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills'), [D, A, B, C]);
});

test('R6 全删反例（[A, B] 无 C 后继锚点）：同批删 A 和 B 后正序撤销与逆序撤销都恢复 [A, B]', t => {
  const ctx = setup(t);
  const A = { id: 'only-ab-a-0000001', name: 'A', content: 'a' };
  const B = { id: 'only-ab-b-0000002', name: 'B', content: 'b' };

  for (const mode of ['forward', 'reverse']) {
    writeSetting(ctx.db, 'behavior_pills', [A, B]);
    const p = proposeOk(ctx, 'create_creative_config_proposal', {
      summary: '全删 A 和 B',
      items: [
        { kind: 'behavior_pill', op: 'delete', id: A.id, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
        { kind: 'behavior_pill', op: 'delete', id: B.id, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
      ],
    });
    approveAll(ctx, p.id, T1);
    assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills'), [], '两项全部删除后列表为空');

    const order = mode === 'forward' ? [0, 1] : [1, 0];
    for (const idx of order) {
      const u = undo(ctx, p.id, p.items[idx].id, T2);
      assert.equal(u.ok, true, `${mode} 撤销第 ${idx} 项失败：${u.error}`);
    }
    assert.deepEqual(readSettingRaw(ctx.db, 'behavior_pills'), [A, B], `[A, B] 全删 ${mode} 撤销后必须恢复 [A, B]，实际 ${JSON.stringify(readSettingRaw(ctx.db, 'behavior_pills'))}`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. 第三轮复审边缘收口回归测试（C1 修复A/B、R-C1-1、R-C1-2、R6 批次起始顺序）
// ─────────────────────────────────────────────────────────────────────────────

test('C1 反例 A：无画像起步任务读空画像期间经历「批准初始化 seed → 撤销初始化」，释放后不被代数误杀，正常写入 processed=1', async t => {
  const ctx = setup(t);
  const charId = 'char-gamma-0003';
  assert.equal(readMemoryProfile(charId, ctx.db), null);

  const task = enqueueMemoryProfilePatchExtraction(charId, '从零了解主人的信号', 'memory_extraction', ctx.db, { sourceTime: T3 });
  const started = deferred();
  const gate = deferred();
  let seenRelAtStart = null;
  const running = processMemoryProfileUpdateTasks({
    db: ctx.db,
    taskId: task.id,
    characterId: charId,
    generatePatch: async (_task, currentProfile) => {
      seenRelAtStart = currentProfile.relationship_state;
      started.resolve();
      await gate.promise;
      return { pinned_summary: 'valid-from-empty' };
    },
  });
  await started.promise;
  assert.equal(seenRelAtStart, '', '任务开始时无画像行，读到的是空画像而非 seed');

  // 中途 Agent 批准初始化 seed，随后主人撤销初始化
  const initP = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '中途初始化 seed',
    items: [{ op: 'update', character_id: charId, fields: { relationship_state: 'seed' }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, initP.id, T1);
  assert.equal(readMemoryProfile(charId, ctx.db).relationship_state, 'seed');
  assert.equal(undo(ctx, initP.id, initP.items[0].id, T2).ok, true);
  assert.equal(readMemoryProfile(charId, ctx.db), null);

  // 释放任务：它从未读过 seed，不应被撤销代数跳过
  gate.resolve();
  const result = await running;
  assert.equal(result.processed, 1, `无画像起步任务不应被跳过：${JSON.stringify(result)}`);
  assert.equal(result.skipped, 0);
  const finalProfile = readMemoryProfile(charId, ctx.db);
  assert.ok(finalProfile);
  assert.equal(finalProfile.pinned_summary, 'valid-from-empty');
  assert.equal(getMemoryProfileUpdateTasksRow(ctx.db, task.id).status, 'done');
});

test('C1 反例 B：撤销初始化因 prunedId 被他角色占用返回 409 回滚时，提交后回调不执行，内存代数不脏增，在途读 seed 任务照常写入成功', async t => {
  const ctx = setup(t);
  const charA = 'char-alpha-0001';
  const charB = 'char-beta-0002';

  // 角色 A 造满 100 个历史版本后删除画像主行（处于「无画像主行但有 100 版历史」状态）
  for (let i = 1; i <= 100; i += 1) {
    patchMemoryProfile(charA, { relationship_state: `历史-${i}` }, ctx.db);
    createMemoryProfileVersion(charA, `hist-${i}`, undefined, ctx.db);
  }
  ctx.db.prepare('DELETE FROM character_memory_profiles WHERE character_id = ?').run(charA);
  const prunedId = ctx.db.prepare('SELECT id FROM character_memory_profile_versions WHERE character_id = ? ORDER BY version_number ASC LIMIT 1').get(charA).id;

  // 批准初始化 seed：裁剪掉 v1
  const initP = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '初始化 seed',
    items: [{ op: 'update', character_id: charA, fields: { relationship_state: 'seed', pinned_summary: 'seed-pin' }, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, initP.id, T1);
  assert.equal(readMemoryProfile(charA, ctx.db).relationship_state, 'seed');

  // 启动后台 source_text 任务读到 seed 并暂停
  const task = enqueueMemoryProfilePatchExtraction(charA, '基于 seed 的正常信号', 'memory_extraction', ctx.db, { sourceTime: T3 });
  const started = deferred();
  const gate = deferred();
  let seenPin = null;
  const running = processMemoryProfileUpdateTasks({
    db: ctx.db,
    taskId: task.id,
    characterId: charA,
    generatePatch: async (_task, currentProfile) => {
      seenPin = currentProfile.pinned_summary;
      started.resolve();
      await gate.promise;
      return { pinned_summary: 'derived-from-seed-legit' };
    },
  });
  await started.promise;
  assert.equal(seenPin, 'seed-pin', '后台任务确实在撤销前读到了 seed');

  // 角色 B 抢占被裁 v1 的原 ID，使撤销初始化在 restorePrunedVersions 冲突失败
  ctx.db.prepare(`
    INSERT INTO character_memory_profile_versions (id, character_id, version_number, snapshot_json, reason, created_at, superseded)
    VALUES (?, ?, 1, '{"relationship_state":"B的记录"}', 'squatter', '2026-06-01 00:00:00', 0)
  `).run(prunedId, charB);

  const u = undo(ctx, initP.id, initP.items[0].id, T2);
  assert.equal(u.ok, false);
  assert.equal(u.status, 409);
  assert.match(u.error, /已被新记录占用|不能安全恢复被裁剪的旧版本/);
  // 撤销事务回滚：角色 A 的初始化画像 seed 与 v101 均还在
  assert.equal(readMemoryProfile(charA, ctx.db).relationship_state, 'seed');

  // 释放后台任务：撤销失败回滚时内存代数必须保持未变，因此该任务视为正常继续执行（修改 pinned_summary 与当前一致不冲突）
  gate.resolve();
  const result = await running;
  assert.equal(result.processed, 1, `撤销失败回滚时代数绝不能脏增导致误杀：${JSON.stringify(result)}`);
  assert.equal(result.skipped, 0);
  assert.equal(readMemoryProfile(charA, ctx.db).pinned_summary, 'derived-from-seed-legit');
});

test('R-C1-1：无画像主行起步的后台任务在生成期间用户执行手动回滚（rollback_revision 0 → 1）时正确跳过且不覆盖、不增版本', async t => {
  const ctx = setup(t);
  const charId = 'char-alpha-0001';
  // 先有历史版本，再删掉画像主行
  patchMemoryProfile(charId, { relationship_state: '历史关系', pinned_summary: '历史摘要' }, ctx.db);
  const ver = createMemoryProfileVersion(charId, 'history-v1', undefined, ctx.db);
  ctx.db.prepare('DELETE FROM character_memory_profiles WHERE character_id = ?').run(charId);
  assert.equal(readMemoryProfile(charId, ctx.db), null);

  const task = enqueueMemoryProfilePatchExtraction(charId, '无画像起步信号', 'memory_extraction', ctx.db, { sourceTime: T2 });
  const started = deferred();
  const gate = deferred();
  const running = processMemoryProfileUpdateTasks({
    db: ctx.db,
    taskId: task.id,
    characterId: charId,
    generatePatch: async () => {
      started.resolve();
      await gate.promise;
      return { pinned_summary: 'from-task' };
    },
  });
  await started.promise;

  // 生成期间主人执行手动回滚，把画像恢复出来且 rollback_revision 变为 1
  const rolled = rollbackMemoryProfile(charId, ver.id, ctx.db);
  assert.equal(rolled.pinned_summary, '历史摘要');
  assert.equal(profileSourceRow(ctx.db, charId).rollback_revision, 1);
  const versionsAfterRollback = versionRowsRaw(ctx.db, charId).length;

  gate.resolve();
  const result = await running;
  assert.equal(result.processed, 0);
  assert.equal(result.skipped, 1);
  assert.equal(readMemoryProfile(charId, ctx.db).pinned_summary, '历史摘要', '手动回滚恢复的内容绝不能被无画像起步的旧任务覆盖');
  assert.equal(versionRowsRaw(ctx.db, charId).length, versionsAfterRollback, '版本数不得增加');
  assert.equal(getMemoryProfileUpdateTasksRow(ctx.db, task.id).error_message, 'profile rolled back during generation; generated patch skipped');
});

test('R-C1-2：撤销初始化后无画像时 task2 返回 { open_threads: [] } 也不建全空画像行与空版本；已有画像清空 open_threads 不受影响', async t => {
  const ctx = setup(t);
  const charId = 'char-gamma-0003';
  const initP = proposeOk(ctx, 'create_memory_profile_proposal', {
    summary: '初始化 seed',
    items: [{ op: 'update', character_id: charId, fields: { relationship_state: 'seed' }, reason: 'init', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, initP.id, T1);

  enqueueMemoryProfilePatchExtraction(charId, '信号一', 'memory_extraction', ctx.db, { sourceTime: T2 });
  const tasks = ctx.db.prepare('SELECT id FROM character_memory_profile_update_tasks WHERE character_id = ? ORDER BY id ASC').all(charId);
  const [task1Id, task2Id] = tasks.map(r => r.id);
  enqueueMemoryProfilePatchExtraction(charId, '信号二', 'memory_extraction', ctx.db, { sourceTime: T2 });
  const taskIds = ctx.db.prepare('SELECT id FROM character_memory_profile_update_tasks WHERE character_id = ? ORDER BY id ASC').all(charId).map(r => r.id);
  void task1Id; void task2Id;

  const started = deferred();
  const gate = deferred();
  const running = processMemoryProfileUpdateTasks({
    db: ctx.db,
    limit: 5,
    characterId: charId,
    generatePatch: async task => {
      if (task.id === taskIds[0]) {
        started.resolve();
        await gate.promise;
        return { pinned_summary: 'derived-from-seed' };
      }
      return { open_threads: [] };
    },
  });
  await started.promise;
  assert.equal(undo(ctx, initP.id, initP.items[0].id, T2).ok, true);
  gate.resolve();
  const result = await running;

  assert.equal(result.processed, 0);
  assert.equal(result.skipped, 2);
  assert.equal(readMemoryProfile(charId, ctx.db), null, 'open_threads: [] 对空画像无实质变化，不得创建全空画像行');
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM character_memory_profiles WHERE character_id = ?').get(charId).n, 0);
  assert.equal(versionRowsRaw(ctx.db, charId).length, 0, '不得产生空版本');
  assert.equal(getMemoryProfileUpdateTasksRow(ctx.db, taskIds[1]).error_message, 'empty profile patch skipped');

  // 对照：已有画像时 open_threads: ['旧话题'] → { open_threads: [] } 正常清空并建版本
  patchMemoryProfile(charId, { relationship_state: '已有关系', open_threads: ['旧话题'] }, ctx.db);
  const clearTask = enqueueMemoryProfilePatchExtraction(charId, '话题已结束', 'memory_extraction', ctx.db, { sourceTime: T3 });
  const clearRes = await processMemoryProfileUpdateTasks({
    db: ctx.db,
    taskId: clearTask.id,
    characterId: charId,
    generatePatch: async () => ({ open_threads: [] }),
  });
  assert.equal(clearRes.processed, 1);
  assert.deepEqual(readMemoryProfile(charId, ctx.db).open_threads, [], '已有画像的 open_threads: [] 仍应正常清空');
});

test('R6 批次起始顺序：[A, B] 重排为 [B, A] 或 [A, B, C] 重排为 [B, A, C] 后同批删 A、B，正序与逆序撤销均恢复批准时顺序', t => {
  const ctx = setup(t);
  const A = { id: 'batch-a-000000001', name: 'A', content: 'a' };
  const B = { id: 'batch-b-000000002', name: 'B', content: 'b' };
  const C = { id: 'batch-c-000000003', name: 'C', content: 'c' };

  const cases = [
    { initial: [A, B], reordered: [B, A], expected: [B, A] },
    { initial: [A, B, C], reordered: [B, A, C], expected: [B, A, C] },
  ];

  for (const { initial, reordered, expected } of cases) {
    for (const mode of ['forward', 'reverse']) {
      writeSetting(ctx.db, 'behavior_pills', initial);
      const p = proposeOk(ctx, 'create_creative_config_proposal', {
        summary: '同批删 A 和 B',
        items: [
          { kind: 'behavior_pill', op: 'delete', id: A.id, reason: '删A', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
          { kind: 'behavior_pill', op: 'delete', id: B.id, reason: '删B', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
        ],
      });
      writeSetting(ctx.db, 'behavior_pills', reordered);
      approveAll(ctx, p.id, T1);
      assert.deepEqual(
        readSettingRaw(ctx.db, 'behavior_pills').map(x => x.id),
        expected.filter(x => x.id !== A.id && x.id !== B.id).map(x => x.id),
      );

      const order = mode === 'forward' ? [0, 1] : [1, 0];
      for (const idx of order) {
        const u = undo(ctx, p.id, p.items[idx].id, T2);
        assert.equal(u.ok, true, `${mode} 撤销第 ${idx} 项失败：${u.error}`);
      }
      assert.deepEqual(
        readSettingRaw(ctx.db, 'behavior_pills'),
        expected,
        `重排为 ${JSON.stringify(reordered.map(x => x.name))} 后同批删 A、B 再 ${mode} 撤销必须恢复 ${JSON.stringify(expected.map(x => x.name))}，实际 ${JSON.stringify(readSettingRaw(ctx.db, 'behavior_pills').map(x => x.name))}`,
      );
    }
  }
});
