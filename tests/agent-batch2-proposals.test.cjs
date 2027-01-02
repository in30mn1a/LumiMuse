const test = require('node:test');
const assert = require('node:assert/strict');
const { installMemoryOnlyTestGuard } = require('./helpers/memory-only-test-guard.cjs');

installMemoryOnlyTestGuard(test);

const Database = require('better-sqlite3');
require('./helpers/register-ts-loader.cjs').registerTsLoader();

const { __migrateForTests, __setDbForTests } = require('../src/lib/db.ts');
const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
const { MAX_NAME, MAX_LARGE_TEXT } = require('../src/lib/schemas.ts');
const { AGENT_TOOLS } = require('../src/lib/agent/tools/index.ts');
const { parseToolArguments, toolDefinitions } = require('../src/lib/agent/tools/registry.ts');
const { getProposalView, listProposalViews } = require('../src/lib/agent/proposals.ts');
const { applyProposalDecision, undoProposalItem } = require('../src/lib/agent/proposal-apply.ts');
const { createAgentSession, appendAgentMessage } = require('../src/lib/agent/store.ts');
const {
  characterCardUpdateSchema,
  characterCardCreateSchema,
  loadCharacterCard,
  matchesCharacterCardSnapshot,
} = require('../src/lib/agent/character-card.ts');
const { listCharacterGroups } = require('../src/lib/character-group-store.ts');
const { buildCharacterLayout } = require('../src/lib/character-groups.ts');
const { loadCharacterConfigSnapshot } = require('../src/lib/agent/proposal-targets/character-config.ts');
const { replaceCharacterModelPresetBindings } = require('../src/lib/prompt-presets.ts');
const { PROPOSAL_TOOL_NAMES } = require('../src/lib/agent/proposal-descriptor.ts');

const T0 = '2027-01-01T00:00:00.000Z';
const T1 = '2027-01-01T00:01:00.000Z';
const T2 = '2027-01-01T00:02:00.000Z';
const T3 = '2027-01-01T00:03:00.000Z';

const OWNER_PROMPT = '请帮我调整预设、角色分组、运行配置与备用开场白，新建一套夜间预设';

function insertRow(db, table, row) {
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .run(...keys.map(key => row[key]));
}

function insertPreset(db, id, name, description = '') {
  insertRow(db, 'prompt_presets', {
    id, name, description, is_built_in: 0, story_plot_strip: 0,
    strip_tags: '[]', import_warnings: '[]', extensions: '{}', created_at: T0, updated_at: T0,
  });
}

function setup(t) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  __migrateForTests(db);
  __setDbForTests(db);
  t.after(() => { __setDbForTests(null); db.close(); });

  insertRow(db, 'characters', {
    id: 'char-alpha-0001', name: '星野', personality: '温柔', greeting: '主开场A',
    alternate_greetings: JSON.stringify(['备用甲', '备用乙']), sort_order: 0,
    active_preset_id: null, memory_chat_injection_mode: 'full', reply_suggestions_enabled: 0,
    created_at: T0, updated_at: T0,
  });
  insertRow(db, 'characters', {
    id: 'char-beta-0002', name: '白砂', personality: '直率', greeting: '主开场B',
    alternate_greetings: '[]', sort_order: 1,
    active_preset_id: '__none__', memory_chat_injection_mode: 'local', reply_suggestions_enabled: 1,
    created_at: T0, updated_at: T0,
  });
  insertRow(db, 'characters', {
    id: 'char-gamma-0003', name: '青岚', sort_order: 2, created_at: T0, updated_at: T0,
  });
  insertRow(db, 'characters', {
    id: 'char-delta-0004', name: '暮星', sort_order: 3, created_at: T0, updated_at: T0,
  });

  insertRow(db, 'character_groups', { id: 'grp-main-0001', name: '日常组', sort_order: 0, created_at: T0, updated_at: T0 });
  insertRow(db, 'character_groups', { id: 'grp-sub-0002', name: '深夜组', sort_order: 1, created_at: T0, updated_at: T0 });
  db.prepare("UPDATE characters SET group_id = 'grp-main-0001' WHERE id IN ('char-alpha-0001', 'char-beta-0002')").run();
  db.prepare("UPDATE characters SET group_id = 'grp-sub-0002' WHERE id = 'char-gamma-0003'").run();

  insertRow(db, 'conversations', { id: 'conv-alpha-0001', character_id: 'char-alpha-0001', title: '午后茶会', ignore_memory: 0, created_at: T0, updated_at: T0 });
  insertRow(db, 'conversations', { id: 'conv-alpha-0002', character_id: 'char-alpha-0001', title: '夜间散步', ignore_memory: 1, created_at: T0, updated_at: T0 });
  insertRow(db, 'conversations', { id: 'conv-beta-00001', character_id: 'char-beta-0002', title: '白砂的夜谈', ignore_memory: 0, created_at: T0, updated_at: T0 });

  insertRow(db, 'messages', { id: 'msg-alpha-0001abcd', conversation_id: 'conv-alpha-0001', role: 'user', content: '今晚换个开场白吧', created_at: T0 });
  insertRow(db, 'messages', { id: 'msg-alpha-0002abcd', conversation_id: 'conv-alpha-0002', role: 'user', content: '这条先别记进记忆', created_at: T0 });
  insertRow(db, 'messages', { id: 'msg-beta-000001abcd', conversation_id: 'conv-beta-00001', role: 'user', content: '白砂的消息依据', created_at: T0 });

  insertPreset(db, 'preset-alpha-11111111', '星夜预设', '主用预设');
  insertPreset(db, 'preset-beta-22222222', '雨天预设', '雨天备用');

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

function proposeOk(ctx, name, args) {
  const outcome = callTool(ctx, name, args);
  assert.equal(outcome.parseError, undefined, `${name} schema 解析失败：${outcome.parseError}`);
  assert.equal(outcome.result.ok, true, `${name} 创建失败：${outcome.result.error}`);
  assert.equal(outcome.terminate, true);
  const view = getProposalView(ctx.db, outcome.result.proposal_id);
  assert.ok(view);
  return view;
}

function approve(ctx, proposalId, ids, now = T1) {
  const view = getProposalView(ctx.db, proposalId);
  const targetIds = ids ?? view.items.filter(i => i.state === 'pending').map(i => i.id);
  return applyProposalDecision(ctx.db, proposalId, { action: 'apply', approved_item_ids: targetIds, rejected_items: [] }, now);
}

function approveAll(ctx, proposalId, now = T1) {
  const result = approve(ctx, proposalId, undefined, now);
  assert.equal(result.ok, true, result.error);
  for (const item of result.items) {
    assert.equal(item.state, 'applied', `项应批准成功：${JSON.stringify(item)}`);
  }
  return result;
}

function undo(ctx, proposalId, itemId, now = T2) {
  return undoProposalItem(ctx.db, proposalId, itemId, now);
}

function currentLayout(db) {
  const chars = db.prepare('SELECT id, name, group_id, sort_order FROM characters ORDER BY sort_order ASC, updated_at DESC').all();
  return buildCharacterLayout(chars, listCharacterGroups(db));
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. 备用开场白 alternate_greetings
// ─────────────────────────────────────────────────────────────────────────────

test('备用开场白：schema 复用角色校验（最多 100 条、每条 ≤16KB）并写入 before/after 快照', t => {
  const ctx = setup(t);
  assert.equal(characterCardUpdateSchema.safeParse({ alternate_greetings: Array.from({ length: 101 }, (_, i) => String(i)) }).success, false);
  assert.equal(characterCardUpdateSchema.safeParse({ alternate_greetings: ['x'.repeat(16 * 1024 + 1)] }).success, false);
  assert.equal(characterCardCreateSchema.safeParse({ name: '测试', alternate_greetings: ['a'] }).success, true);

  const p = proposeOk(ctx, 'create_character_proposal', {
    character_id: 'char-alpha-0001', summary: '换备用开场',
    fields: { alternate_greetings: ['  新的开场一  ', '新的开场二'], personality: '温柔但更活泼' },
    reason: '主人想换一批备用开场白', confidence: 0.9,
    evidence: { message_ids: ['msg-alpha-0001abcd'] },
  });
  assert.equal(p.character_id, 'char-alpha-0001');
  assert.deepEqual(p.items[0].after, { alternate_greetings: ['  新的开场一  ', '新的开场二'], personality: '温柔但更活泼' });
  assert.deepEqual(p.items[0].before.character.snapshot.alternate_greetings, ['备用甲', '备用乙']);
  // 未批准前数据库不变
  assert.equal(ctx.db.prepare("SELECT alternate_greetings FROM characters WHERE id = 'char-alpha-0001'").get().alternate_greetings, '["备用甲","备用乙"]');
});

test('备用开场白：无变化/超长参数拦截，批准后精确写入 JSON 并撤销还原', t => {
  const ctx = setup(t);
  const same = callTool(ctx, 'create_character_proposal', {
    character_id: 'char-alpha-0001', summary: '相同', fields: { alternate_greetings: ['备用甲', '备用乙'] },
    reason: '相同值', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT },
  });
  assert.equal(same.result.ok, false);
  assert.match(same.result.error, /没有实际改动/);

  const tooMany = callTool(ctx, 'create_character_proposal', {
    character_id: 'char-alpha-0001', summary: '超长', fields: { alternate_greetings: Array.from({ length: 101 }, (_, i) => `g${i}`) },
    reason: '超100条', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT },
  });
  assert.ok(tooMany.parseError, '超过 100 条应被 schema 拦截');

  const p = proposeOk(ctx, 'create_character_proposal', {
    character_id: 'char-alpha-0001', summary: '清空备用开场', fields: { alternate_greetings: [] },
    reason: '先清空备用开场', confidence: 0.85, evidence: { note: '无原文依据：主人想试试单一开场' },
  });
  approveAll(ctx, p.id, T1);
  assert.equal(ctx.db.prepare("SELECT alternate_greetings FROM characters WHERE id = 'char-alpha-0001'").get().alternate_greetings, '[]');
  assert.equal(loadCharacterCard(ctx.db, 'char-alpha-0001').alternate_greetings.length, 0);

  const u = undo(ctx, p.id, p.items[0].id, T2);
  assert.equal(u.ok, true, u.error);
  assert.deepEqual(loadCharacterCard(ctx.db, 'char-alpha-0001').alternate_greetings, ['备用甲', '备用乙']);

  // 外部修改 alternate_greetings 会阻止撤销（409）
  const p2 = proposeOk(ctx, 'create_character_proposal', {
    character_id: 'char-alpha-0001', summary: '再加一条', fields: { alternate_greetings: ['备用甲', '备用乙', '备用丙'] },
    reason: '新增一条', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT },
  });
  approveAll(ctx, p2.id, T1);
  ctx.db.prepare("UPDATE characters SET alternate_greetings = ? WHERE id = ?").run('["外部改动"]', 'char-alpha-0001');
  const conflict = undo(ctx, p2.id, p2.items[0].id, T2);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 409);

  // 外部修改 alternate_greetings 也会让待批提案 stale
  const p3 = proposeOk(ctx, 'create_character_proposal', {
    character_id: 'char-alpha-0001', summary: '再改', fields: { alternate_greetings: ['甲'] },
    reason: '改', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT },
  });
  ctx.db.prepare("UPDATE characters SET alternate_greetings = ? WHERE id = ?").run('["外部抢先改"]', 'char-alpha-0001');
  const stale = approve(ctx, p3.id, [p3.items[0].id]);
  assert.equal(stale.items[0].state, 'stale');
});

test('备用开场白：旧版无该字段的快照不判 stale，外部改动备用开场白后批准与撤销均不抹掉外部值', t => {
  const ctx = setup(t);
  const legacySnapshot = loadCharacterCard(ctx.db, 'char-alpha-0001');
  delete legacySnapshot.alternate_greetings;
  assert.equal(matchesCharacterCardSnapshot(loadCharacterCard(ctx.db, 'char-alpha-0001'), legacySnapshot), true);

  ctx.db.prepare(`
    INSERT INTO agent_proposals (session_id, character_id, summary, status, created_at)
    VALUES (?, 'char-alpha-0001', '旧版角色卡提案', 'pending', ?)
  `).run(ctx.sessionId, T0);
  const legacyId = Number(ctx.db.prepare('SELECT last_insert_rowid() AS id').get().id);
  ctx.db.prepare(`
    INSERT INTO agent_proposal_items (proposal_id, seq, op, reason, evidence_json, confidence, before_json, after_json, state)
    VALUES (?, 1, 'update', '旧版修改性格', '{"message_ids":[]}', 0.9, ?, ?, 'pending')
  `).run(legacyId, JSON.stringify({ character: { id: 'char-alpha-0001', snapshot: legacySnapshot } }), JSON.stringify({ personality: '新版温柔' }));

  // 提案生成后、批准前，主人在编辑器里新增了备用开场白（旧快照不含此字段，不应误判 stale）
  ctx.db.prepare("UPDATE characters SET alternate_greetings = ? WHERE id = 'char-alpha-0001'").run('["主人后加的备用"]');

  approveAll(ctx, legacyId, T1);
  const afterApply = loadCharacterCard(ctx.db, 'char-alpha-0001');
  assert.equal(afterApply.personality, '新版温柔');
  assert.deepEqual(afterApply.alternate_greetings, ['主人后加的备用'], '旧快照批准不能抹掉后加的备用开场白');

  const itemId = getProposalView(ctx.db, legacyId).items[0].id;
  const u = undo(ctx, legacyId, itemId, T2);
  assert.equal(u.ok, true, u.error);
  const afterUndo = loadCharacterCard(ctx.db, 'char-alpha-0001');
  assert.equal(afterUndo.personality, '温柔');
  assert.deepEqual(afterUndo.alternate_greetings, ['主人后加的备用'], '撤销只还原 personality，不能把主人后加的备用开场白改没');

  assert.equal(matchesCharacterCardSnapshot(afterUndo, { ...legacySnapshot, alternate_greetings: ['不同'] }), false);
});

test('备用开场白：从零创建角色支持 alternate_greetings 并随角色卡撤销', t => {
  const ctx = setup(t);
  const p = proposeOk(ctx, 'create_character', {
    summary: '创建带备用开场的角色',
    fields: { name: '夜莺', greeting: '晚上好', alternate_greetings: ['备用一', '备用二'] },
    reason: '主人要求创建', confidence: 0.95,
    evidence: { owner_quote: OWNER_PROMPT },
  });
  assert.deepEqual(p.items[0].after.alternate_greetings, ['备用一', '备用二']);
  approveAll(ctx, p.id, T1);
  const newId = p.items[0].before.character_creation.id;
  assert.deepEqual(loadCharacterCard(ctx.db, newId).alternate_greetings, ['备用一', '备用二']);

  assert.equal(undo(ctx, p.id, p.items[0].id, T2).ok, true);
  assert.equal(loadCharacterCard(ctx.db, newId), null);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. 预设 info 修改与 create_preset 新建提案
// ─────────────────────────────────────────────────────────────────────────────

test('预设 info：校验名称/说明长度与变化、单提案唯一性、字段白名单', t => {
  const ctx = setup(t);
  const base = { preset_id: 'preset-alpha-11111111', summary: '改预设信息' };
  const evidence = { owner_quote: OWNER_PROMPT };

  const badCases = [
    [{ target: 'info', reason: 'r', confidence: 0.8 }, '没有实际改动'],
    [{ target: 'info', name: '星夜预设', description: '主用预设', reason: 'r', confidence: 0.8 }, '没有实际改动'],
    [{ target: 'info', name: '   ', reason: 'r', confidence: 0.8 }, '预设名称不能为空'],
    [{ target: 'info', name: 'x'.repeat(MAX_NAME + 1), reason: 'r', confidence: 0.8 }, '不能超过'],
    [{ target: 'info', description: 'd'.repeat(513), reason: 'r', confidence: 0.8 }, '不能超过 512'],
    [{ target: 'info', name: '新名', story_plot_strip: true, reason: 'r', confidence: 0.8 }, '不能包含字段'],
    [{ target: 'info', name: '新名', entry_id: 'e-1', reason: 'r', confidence: 0.8 }, '不能包含字段'],
    [
      { target: 'info', name: '新名', reason: 'r', confidence: 0.8 },
      { target: 'info', description: '另一个说明', reason: 'r', confidence: 0.8 },
    ],
  ];
  for (const entry of badCases) {
    const isMulti = typeof entry[1] !== 'string';
    const items = isMulti ? entry.map(e => ({ evidence, ...e })) : [{ evidence, ...entry[0] }];
    const res = callTool(ctx, 'create_preset_proposal', { ...base, items });
    assert.equal(res.result?.ok ?? false, false, JSON.stringify(entry));
    if (!isMulti && entry[1] && !res.parseError) assert.match(res.result.error, new RegExp(entry[1]));
  }

  const noEvidence = callTool(ctx, 'create_preset_proposal', {
    ...base, items: [{ target: 'info', name: '新名', reason: 'r', confidence: 0.8, evidence: { message_ids: ['msg-alpha-0001abcd'] } }],
  });
  assert.equal(noEvidence.result.ok, false);
  assert.match(noEvidence.result.error, /依据消息不存在|owner_quote|无原文依据/);
});

test('预设 info：批准推进 updated_at、stale 检测、409 冲突撤销与原样还原', t => {
  const ctx = setup(t);
  const p = proposeOk(ctx, 'create_preset_proposal', {
    preset_id: 'preset-alpha', summary: '改预设名称与说明',
    items: [{
      target: 'info', name: '  新·星夜预设  ', description: '新的说明', reason: '主人要求改名',
      confidence: 0.95, evidence: { owner_quote: OWNER_PROMPT },
    }],
  });
  assert.equal(p.character_id, null);
  const item = p.items[0];
  assert.deepEqual(item.before, {
    preset_info: { preset_id: 'preset-alpha-11111111', preset_name: '星夜预设', name: '星夜预设', description: '主用预设' },
  });
  assert.deepEqual(item.after, { name: '新·星夜预设', description: '新的说明' });

  approveAll(ctx, p.id, T1);
  const row = ctx.db.prepare('SELECT * FROM prompt_presets WHERE id = ?').get('preset-alpha-11111111');
  assert.equal(row.name, '新·星夜预设');
  assert.equal(row.description, '新的说明');
  assert.ok(Date.parse(row.updated_at) > Date.parse(T0));

  // 外部改动后撤销返回 409
  ctx.db.prepare('UPDATE prompt_presets SET description = ? WHERE id = ?').run('外部又改了', row.id);
  const conflict = undo(ctx, p.id, item.id, T2);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 409);

  // 干净撤销只还原本项改过的字段并推进 updated_at
  ctx.db.prepare('UPDATE prompt_presets SET description = ? WHERE id = ?').run('新的说明', row.id);
  const beforeUndoUpdatedAt = ctx.db.prepare('SELECT updated_at FROM prompt_presets WHERE id = ?').get(row.id).updated_at;
  assert.equal(undo(ctx, p.id, item.id, T2).ok, true);
  const restored = ctx.db.prepare('SELECT * FROM prompt_presets WHERE id = ?').get(row.id);
  assert.equal(restored.name, '星夜预设');
  assert.equal(restored.description, '主用预设', '本项同时改了 description，撤销时一并还原');
  assert.ok(Date.parse(restored.updated_at) > Date.parse(beforeUndoUpdatedAt));

  // stale 检测：name 或 description 任一被外部改动
  const p2 = proposeOk(ctx, 'create_preset_proposal', {
    preset_id: 'preset-beta-22222222', summary: '只改说明',
    items: [{ target: 'info', description: '新说明', reason: 'r', confidence: 0.9, evidence: { note: '无原文依据：测试' } }],
  });
  ctx.db.prepare('UPDATE prompt_presets SET name = ? WHERE id = ?').run('外部改名', 'preset-beta-22222222');
  assert.equal(approve(ctx, p2.id, [p2.items[0].id]).items[0].state, 'stale');
});

test('create_preset：参数默认值、sort_order 顺延、strip_tags 与条目校验、evidence 白名单', t => {
  const ctx = setup(t);
  const bad = [
    { name: '   ', reason: 'r', confidence: 0.9 },
    { name: 'x'.repeat(MAX_NAME + 1), reason: 'r', confidence: 0.9 },
    { name: '好预设', description: 'd'.repeat(513), reason: 'r', confidence: 0.9 },
    { name: '好预设', strip_tags: ['#bad tag!'], reason: 'r', confidence: 0.9 },
    { name: '好预设', strip_tags: ['tag', '#tag'], reason: 'r', confidence: 0.9 },
    { name: '好预设', entries: [{ name: '  ' }], reason: 'r', confidence: 0.9 },
    { name: '好预设', entries: [{ name: 'm', is_marker: true }], reason: 'r', confidence: 0.9 },
    { name: '好预设', entries: [{ name: 'm', is_marker: true, marker_key: 'chatHistory', content: '正文' }], reason: 'r', confidence: 0.9 },
    { name: '好预设', entries: [{ name: 'm', marker_key: 'chatHistory' }], reason: 'r', confidence: 0.9 },
    { name: '好预设', entries: [{ name: 'm', content: 'x'.repeat(MAX_LARGE_TEXT + 1) }], reason: 'r', confidence: 0.9 },
    { name: '好预设', entries: Array.from({ length: 101 }, (_, i) => ({ name: `e${i}` })), reason: 'r', confidence: 0.9 },
  ];
  for (const b of bad) {
    const res = callTool(ctx, 'create_preset', { summary: '新建预设', evidence: { owner_quote: OWNER_PROMPT }, ...b });
    assert.equal(res.result?.ok ?? false, false, JSON.stringify(b).slice(0, 120));
  }
  // message_ids 不可作为新建预设的依据
  const withMessages = callTool(ctx, 'create_preset', {
    summary: '新建预设', name: '夜间预设', reason: 'r', confidence: 0.9,
    evidence: { message_ids: ['msg-alpha-0001abcd'] },
  });
  assert.equal(withMessages.result.ok, false);

  const p = proposeOk(ctx, 'create_preset', {
    summary: '从零建夜间预设', name: '  夜间预设  ', reason: '主人想要夜间模式预设', confidence: 0.92,
    evidence: { owner_quote: OWNER_PROMPT },
    entries: [
      { name: '系统规则', content: '保持安静温柔' },
      { name: '历史占位', is_marker: true, marker_key: 'chatHistory', injection_position: 1, injection_depth: 2 },
      { name: '收尾规则', role: 'assistant', content: '晚安', sort_order: 99, enabled: false },
    ],
  });
  assert.equal(p.character_id, null);
  assert.equal(p.items[0].op, 'create');
  assert.ok(p.items[0].before.preset_creation.id.length >= 32, 'before.preset_creation.id 是 UUID');
  const after = p.items[0].after;
  assert.equal(after.name, '夜间预设');
  assert.equal(after.description, '');
  assert.equal(after.story_plot_strip, false);
  assert.deepEqual(after.strip_tags, []);
  assert.deepEqual(after.entries.map(e => e.sort_order), [10, 20, 99]);
  assert.equal(after.entries[0].role, 'system');
  assert.equal(after.entries[0].enabled, true);
  assert.equal(after.entries[1].content, '');
  assert.equal(after.entries[1].injection_depth, 2);

  // 批准前不写 prompt_presets / prompt_preset_entries
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM prompt_presets').get().n, 2);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM prompt_preset_entries').get().n, 0);
});

test('create_preset：批准用显式 db 写入预设与条目、ID 冲突判 stale、result 记录完整快照', t => {
  const ctx = setup(t);
  const decoy = new Database(':memory:');
  __migrateForTests(decoy);
  __setDbForTests(decoy); // 故意把全局单例切到诱饵库，验证提案只使用显式 db
  t.after(() => decoy.close());

  const p = proposeOk(ctx, 'create_preset', {
    summary: '带剥离设置的新预设', name: '剥离预设', description: '测试说明', story_plot_strip: true,
    strip_tags: ['thought', '#ooc'], reason: '主人要剥离标签', confidence: 0.9,
    evidence: { note: '无原文依据：主人手动挑选规则' },
    entries: [{ name: '规则A', content: '内容A' }],
  });
  const id = p.items[0].before.preset_creation.id;
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM prompt_presets').get().n, 2, 'ctx.db 才是目标库，批准前仍只有 2 个预设');

  approveAll(ctx, p.id, T1);
  assert.equal(decoy.prepare('SELECT COUNT(*) AS n FROM prompt_presets').get().n, 0, '诱饵库完全未被触碰');

  const row = ctx.db.prepare('SELECT * FROM prompt_presets WHERE id = ?').get(id);
  assert.equal(row.name, '剥离预设');
  assert.equal(row.is_built_in, 0);
  assert.equal(row.story_plot_strip, 1);
  assert.deepEqual(JSON.parse(row.strip_tags), ['thought', '#ooc']);

  const stored = getProposalView(ctx.db, p.id).items[0].result.preset_creation;
  assert.equal(stored.id, id);
  assert.equal(stored.name, '剥离预设');
  assert.equal(stored.story_plot_strip, true);
  assert.equal(stored.entries.length, 1);
  assert.equal(stored.entries[0].content, '内容A');
  assert.equal(stored.entries[0].preset_id, id);

  // 干净撤销：连同初始条目一并删除，预设表与条目表回到原状
  assert.equal(undo(ctx, p.id, p.items[0].id, T2).ok, true);
  assert.equal(ctx.db.prepare('SELECT 1 FROM prompt_presets WHERE id = ?').get(id), undefined);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM prompt_preset_entries').get().n, 0);

  // ID 被占用判 stale
  const p2 = proposeOk(ctx, 'create_preset', {
    summary: 'ID占用测试', name: '会撞ID', reason: 'r', confidence: 0.8, evidence: { owner_quote: OWNER_PROMPT },
  });
  const id2 = p2.items[0].before.preset_creation.id;
  insertPreset(ctx.db, id2, '抢注预设');
  assert.equal(approve(ctx, p2.id, [p2.items[0].id]).items[0].state, 'stale');
  assert.equal(ctx.db.prepare('SELECT name FROM prompt_presets WHERE id = ?').get(id2).name, '抢注预设');
});

test('create_preset：预设或条目被改动、或已被默认/按模型绑定角色时阻断撤销（409）', t => {
  const ctx = setup(t);
  function makeApplied(label) {
    const p = proposeOk(ctx, 'create_preset', {
      summary: label, name: label, description: 'desc', reason: 'r', confidence: 0.9,
      evidence: { owner_quote: OWNER_PROMPT },
      entries: [{ name: '条目1', content: '原文' }, { name: '条目2', content: '保留' }],
    });
    approveAll(ctx, p.id, T1);
    return { p, id: p.items[0].before.preset_creation.id };
  }

  // 1. 预设名称被外部改动
  {
    const { p, id } = makeApplied('外部改预设名');
    ctx.db.prepare('UPDATE prompt_presets SET name = ? WHERE id = ?').run('改名了', id);
    assert.equal(undo(ctx, p.id, p.items[0].id, T2).status, 409);
    assert.ok(ctx.db.prepare('SELECT 1 FROM prompt_presets WHERE id = ?').get(id));
  }
  // 2. 条目正文被外部改动
  {
    const { p, id } = makeApplied('外部改条目');
    ctx.db.prepare("UPDATE prompt_preset_entries SET content = '改过' WHERE preset_id = ? AND name = '条目1'").run(id);
    assert.equal(undo(ctx, p.id, p.items[0].id, T2).status, 409);
  }
  // 3. 新增额外条目
  {
    const { p, id } = makeApplied('外部加条目');
    insertRow(ctx.db, 'prompt_preset_entries', {
      id: 'extra-entry-1', preset_id: id, name: '额外条目', role: 'system', content: 'x',
      is_marker: 0, marker_key: null, is_system_prompt: 0, injection_position: 0, injection_depth: 4,
      injection_order: 100, forbid_overrides: 0, injection_trigger: '[]', enabled: 1, sort_order: 50,
      created_at: T1, updated_at: T1,
    });
    assert.equal(undo(ctx, p.id, p.items[0].id, T2).status, 409);
  }
  // 4. characters.active_preset_id 绑定阻断撤销，且不删预设、不动绑定
  {
    const { p, id } = makeApplied('被默认绑定');
    ctx.db.prepare('UPDATE characters SET active_preset_id = ? WHERE id = ?').run(id, 'char-alpha-0001');
    const res = undo(ctx, p.id, p.items[0].id, T2);
    assert.equal(res.status, 409);
    assert.match(res.error, /绑定/);
    assert.ok(ctx.db.prepare('SELECT 1 FROM prompt_presets WHERE id = ?').get(id));
    assert.equal(ctx.db.prepare('SELECT active_preset_id FROM characters WHERE id = ?').get('char-alpha-0001').active_preset_id, id);
    // 解绑后可以撤销
    ctx.db.prepare('UPDATE characters SET active_preset_id = NULL WHERE id = ?').run('char-alpha-0001');
    assert.equal(undo(ctx, p.id, p.items[0].id, T2).ok, true);
  }
  // 5. character_model_preset_bindings.preset_id 绑定阻断撤销
  {
    const { p, id } = makeApplied('被模型绑定');
    replaceCharacterModelPresetBindings('char-beta-0002', [{ model: 'gpt-test', preset_id: id }], ctx.db);
    const res = undo(ctx, p.id, p.items[0].id, T2);
    assert.equal(res.status, 409);
    assert.match(res.error, /绑定/);
    assert.ok(ctx.db.prepare('SELECT 1 FROM prompt_presets WHERE id = ?').get(id));
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. 角色运行配置、预设绑定与分组提案（create_character_config_proposal）
// ─────────────────────────────────────────────────────────────────────────────

test('list_characters 附带 groups 且不破坏角色字段与分页', async t => {
  const ctx = setup(t);
  const res = await tool('list_characters').execute({ limit: 2, offset: 0 }, ctx);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.characters.length, 2);
  assert.equal(res.has_more, true);
  assert.equal(res.next_offset, 2);
  assert.deepEqual(res.groups.map(g => [g.id, g.name, g.member_ids]), [
    ['grp-main-0001', '日常组', ['char-alpha-0001', 'char-beta-0002']],
    ['grp-sub-0002', '深夜组', ['char-gamma-0003']],
  ]);
});

test('character_config：预设 ID 前缀解析、__none__ 归一化、绑定整表替换与字段校验', t => {
  const ctx = setup(t);
  const evidence = { message_ids: ['msg-alpha-0001ab'] }; // 前缀补全测试

  const bad = [
    [{ active_preset_id: null }, '没有实际改动'], // DB 中为 null，规范化为 __none__，传 null 同值无变化
    [{ group_name: '禁止混入' }, '不能包含'],
    [{ character_ids: ['char-alpha-0001'] }, '不能包含'],
    [{ model_preset_bindings: [{ model: '  ', preset_id: '__none__' }] }, 'model trim'],
    [{ model_preset_bindings: [{ model: 'gpt-x', preset_id: '' }] }, '不能为空字符串'],
    [{ model_preset_bindings: [{ model: 'm', preset_id: '__none__' }, { model: ' m ', preset_id: '__none__' }] }, '重复出现'],
    [{ model_preset_bindings: Array.from({ length: 65 }, (_, i) => ({ model: `m${i}`, preset_id: '__none__' })) }, null], // 65 条 schema 拦截
    [{ active_preset_id: 'nonexistent-preset-id' }, '不存在'],
  ];
  for (const [fields, expectedError] of bad) {
    const res = callTool(ctx, 'create_character_config_proposal', {
      summary: '测试配置校验',
      items: [{ target: 'character_config', character_id: 'char-alpha-0001', reason: 'r', confidence: 0.9, evidence, ...fields }],
    });
    assert.equal(res.result?.ok ?? false, false, JSON.stringify(fields));
    if (expectedError && !res.parseError) assert.match(res.result.error, new RegExp(expectedError));
  }

  // 相同 active_preset_id='__none__' 对 DB 为 null 的角色不算变化
  const noChangeNone = callTool(ctx, 'create_character_config_proposal', {
    summary: '无变化', items: [{
      target: 'character_config', character_id: 'char-alpha-0001', active_preset_id: '__none__',
      reason: 'r', confidence: 0.9, evidence,
    }],
  });
  assert.equal(noChangeNone.result.ok, false);
  assert.match(noChangeNone.result.error, /没有实际改动/);

  // 同一角色出现两次拒绝
  const dup = callTool(ctx, 'create_character_config_proposal', {
    summary: '重复角色', items: [
      { target: 'character_config', character_id: 'char-alpha-0001', reply_suggestions_enabled: true, reason: 'r', confidence: 0.9, evidence },
      { target: 'character_config', character_id: 'char-alpha-0001', memory_chat_injection_mode: 'hybrid', reason: 'r', confidence: 0.9, evidence },
    ],
  });
  assert.equal(dup.result.ok, false);
  assert.match(dup.result.error, /只能出现一次/);

  // 正常提案：预设前缀解析 + null 归一 __none__ + 绑定替换 + 记忆模式 + 回复建议
  ctx.db.prepare("UPDATE characters SET active_preset_id = 'preset-beta-22222222' WHERE id = 'char-alpha-0001'").run();
  const p = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '配置星野预设与运行参数',
    items: [{
      target: 'character_config', character_id: 'char-alpha-0001',
      active_preset_id: 'preset-alpha-1111', // ≥8 位前缀
      model_preset_bindings: [
        { model: '  gpt-5  ', preset_id: 'preset-beta' }, // 前缀不足 8 位！preset-beta 是 10 位，足够
        { model: 'claude-x', preset_id: '__none__' },
      ],
      memory_chat_injection_mode: 'hybrid',
      reply_suggestions_enabled: true,
      reason: '主人要求调整运行配置', confidence: 0.95, evidence,
    }],
  });
  assert.equal(p.character_id, 'char-alpha-0001', '整份提案全是同一角色配置时绑定该角色');
  assert.deepEqual(p.items[0].evidence.message_ids, ['msg-alpha-0001abcd']);
  assert.deepEqual(p.items[0].after, {
    active_preset_id: 'preset-alpha-11111111',
    model_preset_bindings: [{ model: 'gpt-5', preset_id: 'preset-beta-22222222' }, { model: 'claude-x', preset_id: '__none__' }],
    memory_chat_injection_mode: 'hybrid',
    reply_suggestions_enabled: true,
  });
  const beforeSnap = p.items[0].before.character_config.snapshot;
  assert.equal(beforeSnap.active_preset_id, 'preset-beta-22222222');
  assert.equal(beforeSnap.reply_suggestions_enabled, false);
  assert.equal(p.items[0].before.character_config.preset_names['preset-alpha-11111111'], '星夜预设');
  assert.equal(p.items[0].before.character_config.preset_names['preset-beta-22222222'], '雨天预设');

  // 同毫秒 now 与 row.updated_at 相同时也推进 +1ms
  approveAll(ctx, p.id, T0);
  const row = ctx.db.prepare("SELECT * FROM characters WHERE id = 'char-alpha-0001'").get();
  assert.equal(row.active_preset_id, 'preset-alpha-11111111');
  assert.equal(row.memory_chat_injection_mode, 'hybrid');
  assert.equal(row.reply_suggestions_enabled, 1);
  assert.equal(row.updated_at, new Date(Date.parse(T0) + 1).toISOString());
  assert.equal(row.personality, '温柔', '不改角色卡文本字段');

  const bindings = ctx.db.prepare("SELECT model, preset_id, sort_order FROM character_model_preset_bindings WHERE character_id = 'char-alpha-0001' ORDER BY sort_order").all();
  assert.deepEqual(bindings.map(b => [b.model, b.preset_id, b.sort_order]), [
    ['gpt-5', 'preset-beta-22222222', 0], ['claude-x', '__none__', 1],
  ]);

  // 撤销完整恢复 before.snapshot（含 bindings 与 active_preset_id）
  assert.equal(undo(ctx, p.id, p.items[0].id, T2).ok, true);
  assert.deepEqual(loadCharacterConfigSnapshot(ctx.db, 'char-alpha-0001'), beforeSnap);
});

test('character_config：失效的旧预设引用不阻断修改其他字段，且撤销精确还原失效引用；新绑定预设已删除判 stale', t => {
  const ctx = setup(t);
  // 构造历史失效引用：active_preset_id 和模型绑定都指向已被删除的预设
  ctx.db.prepare("UPDATE characters SET active_preset_id = 'preset-deleted-old' WHERE id = 'char-alpha-0001'").run();
  replaceCharacterModelPresetBindings('char-alpha-0001', [
    { model: 'old-model', preset_id: 'preset-deleted-binding' },
    { model: 'keep-model', preset_id: 'preset-beta-22222222' },
  ], ctx.db);

  const p = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '只开回复建议，不动预设',
    items: [{
      target: 'character_config', character_id: 'char-alpha-0001',
      reply_suggestions_enabled: true, reason: '只改开关', confidence: 0.9,
      evidence: { note: '无原文依据：开关调整' },
    }],
  });
  approveAll(ctx, p.id, T1);
  assert.equal(loadCharacterConfigSnapshot(ctx.db, 'char-alpha-0001').reply_suggestions_enabled, true);
  assert.equal(loadCharacterConfigSnapshot(ctx.db, 'char-alpha-0001').active_preset_id, 'preset-deleted-old');

  // 撤销时即使旧预设早已不存在，也能无损还原
  assert.equal(undo(ctx, p.id, p.items[0].id, T2).ok, true);
  assert.equal(loadCharacterConfigSnapshot(ctx.db, 'char-alpha-0001').reply_suggestions_enabled, false);
  assert.deepEqual(loadCharacterConfigSnapshot(ctx.db, 'char-alpha-0001').model_preset_bindings, [
    { model: 'old-model', preset_id: 'preset-deleted-binding' },
    { model: 'keep-model', preset_id: 'preset-beta-22222222' },
  ]);

  // 批准时外部改动当前配置（哪怕只是回复建议开关）判 stale
  const p2 = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '改记忆注入模式',
    items: [{
      target: 'character_config', character_id: 'char-alpha-0001', memory_chat_injection_mode: 'vector',
      reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT },
    }],
  });
  ctx.db.prepare("UPDATE characters SET memory_chat_injection_mode = 'local' WHERE id = 'char-alpha-0001'").run();
  assert.equal(approve(ctx, p2.id, [p2.items[0].id]).items[0].state, 'stale');

  // 本次要新绑定的预设被删除 → 判 stale
  const p3 = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '绑定雨天预设',
    items: [{
      target: 'character_config', character_id: 'char-alpha-0001', active_preset_id: 'preset-beta-22222222',
      reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT },
    }],
  });
  ctx.db.prepare("DELETE FROM prompt_presets WHERE id = 'preset-beta-22222222'").run();
  assert.equal(approve(ctx, p3.id, [p3.items[0].id]).items[0].state, 'stale');

  // model_preset_bindings 中新绑定的预设被删除 → 判 stale
  const p4 = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '按模型绑定星夜预设',
    items: [{
      target: 'character_config', character_id: 'char-alpha-0001',
      model_preset_bindings: [{ model: 'gpt-6', preset_id: 'preset-alpha-11111111' }],
      reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT },
    }],
  });
  ctx.db.prepare("DELETE FROM prompt_presets WHERE id = 'preset-alpha-11111111'").run();
  assert.equal(approve(ctx, p4.id, [p4.items[0].id]).items[0].state, 'stale');

  // 应用后外部修改绑定，撤销返回 409
  const p5 = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '改回复建议',
    items: [{
      target: 'character_config', character_id: 'char-alpha-0001', reply_suggestions_enabled: true,
      reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT },
    }],
  });
  approveAll(ctx, p5.id, T1);
  ctx.db.prepare('UPDATE characters SET reply_suggestions_enabled = 0 WHERE id = ?').run('char-alpha-0001');
  assert.equal(undo(ctx, p5.id, p5.items[0].id, T2).status, 409);
});

test('rename_group：非空分组校验、名称规范化、无变化/重复/证据限制与批准撤销', t => {
  const ctx = setup(t);
  // 插入一个空分组（character_groups 表里有行但无角色引用）
  insertRow(ctx.db, 'character_groups', { id: 'grp-empty-000', name: '空分组', sort_order: 9, created_at: T0, updated_at: T0 });

  const bad = [
    { group_id: 'grp-main-0001', name: '日常组' }, // 与原名相同
    { group_id: 'grp-main-0001', name: '   ' },
    { group_id: 'grp-main-0001', name: '长'.repeat(41) },
    { group_id: 'grp-empty-000', name: '非空新名' }, // 空分组
    { group_id: 'grp-missing', name: '新名' },
  ];
  for (const b of bad) {
    const res = callTool(ctx, 'create_character_config_proposal', {
      summary: '重命名', items: [{ target: 'rename_group', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT }, ...b }],
    });
    assert.equal(res.result.ok, false, JSON.stringify(b));
  }

  // message_ids 不允许用于不绑定单角色的 rename_group
  const withMsg = callTool(ctx, 'create_character_config_proposal', {
    summary: '重命名', items: [{ target: 'rename_group', group_id: 'grp-main-0001', name: '新组', reason: 'r', confidence: 0.9, evidence: { message_ids: ['msg-alpha-0001abcd'] } }],
  });
  assert.equal(withMsg.result.ok, false);

  // 同一 group_id 出现两次拒绝
  const dup = callTool(ctx, 'create_character_config_proposal', {
    summary: '重命名两次', items: [
      { target: 'rename_group', group_id: 'grp-main-0001', name: '组A', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
      { target: 'rename_group', group_id: 'grp-main-0001', name: '组B', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
    ],
  });
  assert.equal(dup.result.ok, false);
  assert.match(dup.result.error, /不能重复修改|只能出现一次/);

  // 控制字符与首尾空白被 normalizeCharacterGroupName 清理
  const p = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '重命名日常组',
    items: [{ target: 'rename_group', group_id: 'grp-main-0001', name: '  白天伙伴组\n  ', reason: '名字更贴切', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  assert.equal(p.character_id, null);
  assert.deepEqual(p.items[0].before, { character_group_rename: { id: 'grp-main-0001', name: '日常组' } });
  assert.deepEqual(p.items[0].after, { name: '白天伙伴组' });
  approveAll(ctx, p.id, T1);
  assert.equal(ctx.db.prepare("SELECT name FROM character_groups WHERE id = 'grp-main-0001'").get().name, '白天伙伴组');

  assert.equal(undo(ctx, p.id, p.items[0].id, T2).ok, true);
  assert.equal(ctx.db.prepare("SELECT name FROM character_groups WHERE id = 'grp-main-0001'").get().name, '日常组');

  // 外部改名导致 stale / 409
  const p2 = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '改名', items: [{ target: 'rename_group', group_id: 'grp-sub-0002', name: '子夜组', reason: 'r', confidence: 0.9, evidence: { note: '无原文依据' } }],
  });
  ctx.db.prepare("UPDATE character_groups SET name = '外部名' WHERE id = 'grp-sub-0002'").run();
  assert.equal(approve(ctx, p2.id, [p2.items[0].id]).items[0].state, 'stale');

  ctx.db.prepare("UPDATE character_groups SET name = '深夜组' WHERE id = 'grp-sub-0002'").run();
  const p3 = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '改名2', items: [{ target: 'rename_group', group_id: 'grp-sub-0002', name: '子夜组', reason: 'r', confidence: 0.9, evidence: { note: '无原文依据' } }],
  });
  approveAll(ctx, p3.id, T1);
  ctx.db.prepare("UPDATE character_groups SET name = '又被改' WHERE id = 'grp-sub-0002'").run();
  assert.equal(undo(ctx, p3.id, p3.items[0].id, T2).status, 409);
  assert.equal(ctx.db.prepare("SELECT name FROM character_groups WHERE id = 'grp-sub-0002'").get().name, '又被改');
});

test('group_layout：放入已有分组追加末尾、新建分组、移出回顶层并解散空组、无损撤销复活原组与冲突保护', t => {
  const ctx = setup(t);
  // 初始：日常组 [星野, 白砂]，深夜组 [青岚]，暮星在顶层
  // 1) 把星野从日常组放进已有深夜组（追加到末尾）→ 深夜组成员变 [青岚, 星野]，日常组剩 [白砂]
  const p1 = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '把星野移入深夜组',
    items: [{
      target: 'group_layout', group_id: 'grp-sub-0002', character_ids: ['char-alpha-0001'],
      reason: '调整分组', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT },
    }],
  });
  assert.ok(p1.items[0].before.character_group_layout.layout);
  assert.equal(p1.items[0].before.character_group_layout.character_names['char-alpha-0001'], '星野');
  assert.deepEqual(p1.items[0].before.character_group_layout.action, { kind: 'move_to_group', count: 1, group_name: '深夜组' });
  assert.deepEqual(p1.items[0].before.character_group_layout.moved_character_ids, ['char-alpha-0001']);
  assert.deepEqual(p1.items[0].before.character_group_layout.character_names, {
    'char-alpha-0001': '星野', 'char-beta-0002': '白砂', 'char-gamma-0003': '青岚', 'char-delta-0004': '暮星',
  }, 'character_names 收录全部角色而不只是被移动角色');
  approveAll(ctx, p1.id, T1);
  assert.deepEqual(currentLayout(ctx.db), [
    { type: 'group', id: 'grp-main-0001', name: '日常组', members: ['char-beta-0002'] },
    { type: 'group', id: 'grp-sub-0002', name: '深夜组', members: ['char-gamma-0003', 'char-alpha-0001'] },
    { type: 'character', id: 'char-delta-0004' },
  ]);
  assert.equal(undo(ctx, p1.id, p1.items[0].id, T2).ok, true);
  assert.deepEqual(currentLayout(ctx.db), [
    { type: 'group', id: 'grp-main-0001', name: '日常组', members: ['char-alpha-0001', 'char-beta-0002'] },
    { type: 'group', id: 'grp-sub-0002', name: '深夜组', members: ['char-gamma-0003'] },
    { type: 'character', id: 'char-delta-0004' },
  ]);

  // 2) 把日常组全部成员（星野、白砂）放进「新建分组」→ 日常组变空解散并被清理；撤销无损复活日常组（原 id+原名）并清理新组
  const beforeGroupsJson = JSON.stringify(listCharacterGroups(ctx.db).map(g => [g.id, g.name]));
  const p2 = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '新建组合放星野白砂',
    items: [{
      target: 'group_layout', group_name: '双子星组合', character_ids: ['char-beta-0002', 'char-alpha-0001'],
      reason: '合并成新组', confidence: 0.9, evidence: { note: '无原文依据：试新分组' },
    }],
  });
  approveAll(ctx, p2.id, T1);
  const afterCreateLayout = currentLayout(ctx.db);
  const createdGroup = afterCreateLayout.find(e => e.type === 'group' && e.name === '双子星组合');
  assert.ok(createdGroup, '新建分组已出现在布局中');
  assert.deepEqual(createdGroup.members, ['char-beta-0002', 'char-alpha-0001'], '成员按 character_ids 顺序');
  assert.equal(listCharacterGroups(ctx.db).some(g => g.id === 'grp-main-0001'), false, '空掉的日常组已解散清理');

  // 在撤销前拖动无关顶层角色的 sort_order 会导致布局基准变化 → 409（先测纯无损路径）
  assert.equal(undo(ctx, p2.id, p2.items[0].id, T2).ok, true);
  assert.deepEqual(currentLayout(ctx.db), [
    { type: 'group', id: 'grp-main-0001', name: '日常组', members: ['char-alpha-0001', 'char-beta-0002'] },
    { type: 'group', id: 'grp-sub-0002', name: '深夜组', members: ['char-gamma-0003'] },
    { type: 'character', id: 'char-delta-0004' },
  ]);
  assert.equal(listCharacterGroups(ctx.db).some(g => g.id === createdGroup.id), false, '撤销后变空的新分组被自动清理');
  assert.deepEqual(listCharacterGroups(ctx.db).map(g => [g.id, g.name]), JSON.parse(beforeGroupsJson));

  // 3) group_id: null 把深夜组全部成员移回顶层 → 深夜组解散；撤销复活深夜组
  const p3 = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '解散深夜组回顶层',
    items: [{
      target: 'group_layout', group_id: null, character_ids: ['char-gamma-0003'],
      reason: '放回顶层', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT },
    }],
  });
  approveAll(ctx, p3.id, T1);
  assert.equal(listCharacterGroups(ctx.db).some(g => g.id === 'grp-sub-0002'), false);
  assert.ok(currentLayout(ctx.db).some(e => e.type === 'character' && e.id === 'char-gamma-0003'));

  assert.equal(undo(ctx, p3.id, p3.items[0].id, T2).ok, true);
  assert.deepEqual(listCharacterGroups(ctx.db).map(g => [g.id, g.name]), JSON.parse(beforeGroupsJson));
  assert.ok(currentLayout(ctx.db).some(e => e.type === 'group' && e.id === 'grp-sub-0002' && e.members.includes('char-gamma-0003')));

  // 4) 外部改动布局 → 批准 stale、撤销 409
  const p4 = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '移星野进深夜组',
    items: [{
      target: 'group_layout', group_id: 'grp-sub-0002', character_ids: ['char-alpha-0001'],
      reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT },
    }],
  });
  // 外部移动了暮星到深夜组，布局基准不再匹配
  ctx.db.prepare("UPDATE characters SET group_id = 'grp-sub-0002' WHERE id = 'char-delta-0004'").run();
  assert.equal(approve(ctx, p4.id, [p4.items[0].id]).items[0].state, 'stale');

  // 恢复暮星，批准 p5 后再改布局使撤销冲突
  ctx.db.prepare("UPDATE characters SET group_id = NULL WHERE id = 'char-delta-0004'").run();
  const p5 = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '移星野进深夜组2',
    items: [{
      target: 'group_layout', group_id: 'grp-sub-0002', character_ids: ['char-alpha-0001'],
      reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT },
    }],
  });
  approveAll(ctx, p5.id, T1);
  ctx.db.prepare("UPDATE characters SET group_id = 'grp-main-0001' WHERE id = 'char-alpha-0001'").run();
  const u5 = undo(ctx, p5.id, p5.items[0].id, T2);
  assert.equal(u5.ok, false);
  assert.equal(u5.status, 409);
});

test('group_layout：三选一参数约束、无变化、50 上限、单提案唯一性与 rename_group 撞车（与顺序无关）', t => {
  const ctx = setup(t);
  const evidence = { owner_quote: OWNER_PROMPT };
  const wrap = (items) => { const r = callTool(ctx, 'create_character_config_proposal', { summary: '布局校验', items }); return { result: r.result ?? { ok: false, error: r.parseError } }; };

  assert.equal(wrap([{ target: 'group_layout', character_ids: ['char-alpha-0001'], reason: 'r', confidence: 0.9, evidence }]).result.ok, false, '缺目标分组');
  assert.equal(wrap([{ target: 'group_layout', group_id: 'grp-sub-0002', group_name: '又新名', character_ids: ['char-alpha-0001'], reason: 'r', confidence: 0.9, evidence }]).result.ok, false, 'group_id 与 group_name 同时传');
  assert.equal(wrap([{ target: 'group_layout', group_id: null, group_name: '新组名', character_ids: ['char-alpha-0001'], reason: 'r', confidence: 0.9, evidence }]).result.ok, false, 'group_id null 与 group_name 同时传');
  assert.equal(wrap([{ target: 'group_layout', group_id: 'grp-missing', character_ids: ['char-alpha-0001'], reason: 'r', confidence: 0.9, evidence }]).result.ok, false, '目标分组不存在');
  assert.equal(wrap([{ target: 'group_layout', group_id: 'grp-sub-0002', character_ids: ['char-alpha-0001', 'char-alpha-0001'], reason: 'r', confidence: 0.9, evidence }]).result.ok, false, '角色重复');
  assert.equal(wrap([{ target: 'group_layout', group_id: 'grp-sub-0002', character_ids: [], reason: 'r', confidence: 0.9, evidence }]).result.ok, false, '空角色列表');
  assert.equal(wrap([{ target: 'group_layout', group_id: 'grp-sub-0002', character_ids: ['char-missing-id'], reason: 'r', confidence: 0.9, evidence }]).result.ok, false, '角色不存在');
  const over50 = callTool(ctx, 'create_character_config_proposal', {
    summary: '布局校验',
    items: [{ target: 'group_layout', group_id: 'grp-sub-0002', character_ids: Array.from({ length: 51 }, (_, i) => `c-${i}`), reason: 'r', confidence: 0.9, evidence }],
  });
  assert.equal(over50.result, undefined, '51 个角色应在 Zod 参数校验阶段直接拦截');
  assert.match(over50.parseError, /character_ids/);
  assert.match(over50.parseError, /Too big.*50|50 items|≤50/);
  assert.equal(wrap([
    { target: 'group_layout', group_name: '新组A', character_ids: ['char-alpha-0001'], reason: 'r', confidence: 0.9, evidence },
    { target: 'group_layout', group_id: null, character_ids: ['char-beta-0002'], reason: 'r', confidence: 0.9, evidence },
  ]).result.ok, false, '同提案两个 group_layout');

  // 无实际改动：白砂本就在顶层 → 移回顶层不改变布局
  assert.equal(wrap([{ target: 'group_layout', group_id: null, character_ids: ['char-delta-0004'], reason: 'r', confidence: 0.9, evidence }]).result.ok, false);

  // rename_group 与 group_layout 撞车：两种顺序均拒绝
  for (const items of [
    [
      { target: 'rename_group', group_id: 'grp-sub-0002', name: '新深夜组', reason: 'r', confidence: 0.9, evidence },
      { target: 'group_layout', group_id: 'grp-sub-0002', character_ids: ['char-alpha-0001'], reason: 'r', confidence: 0.9, evidence },
    ],
    [
      { target: 'group_layout', group_id: 'grp-sub-0002', character_ids: ['char-alpha-0001'], reason: 'r', confidence: 0.9, evidence },
      { target: 'rename_group', group_id: 'grp-sub-0002', name: '新深夜组', reason: 'r', confidence: 0.9, evidence },
    ],
    [
      { target: 'rename_group', group_id: 'grp-main-0001', name: '新日常组', reason: 'r', confidence: 0.9, evidence },
      { target: 'group_layout', group_name: '搬走全组', character_ids: ['char-alpha-0001', 'char-beta-0002'], reason: 'r', confidence: 0.9, evidence },
    ],
  ]) {
    const res = wrap(items);
    assert.equal(res.result.ok, false, JSON.stringify(items.map(i => i.target)));
    assert.match(res.result.error, /同一份提案/);
  }

  // 混合不同角色 character_config + 分组项 → proposal.character_id = null
  const mixed = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '混合配置与分组',
    items: [
      { target: 'character_config', character_id: 'char-alpha-0001', reply_suggestions_enabled: true, reason: 'r1', confidence: 0.9, evidence: { message_ids: ['msg-alpha-0001abcd'] } },
      { target: 'character_config', character_id: 'char-beta-0002', reply_suggestions_enabled: false, reason: 'r2', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } },
    ],
  });
  assert.equal(mixed.character_id, null);
  assert.ok(listProposalViews(ctx.db, 'char-alpha-0001', 20, 0).proposals.some(p => p.id === mixed.id));
  assert.ok(listProposalViews(ctx.db, 'char-beta-0002', 20, 0).proposals.some(p => p.id === mixed.id));
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. 对话属性提案（create_conversation_proposal）
// ─────────────────────────────────────────────────────────────────────────────

test('conversation：title 与 ignore_memory 校验、前缀解析、证据归属、批量应用/撤销与历史查询', t => {
  const ctx = setup(t);
  const ownerEvidence = { owner_quote: OWNER_PROMPT };

  const bad = [
    { conversation_id: 'conv-alpha-0001', reason: 'r', confidence: 0.9 }, // 未提供修改字段
    { conversation_id: 'conv-alpha-0001', title: '午后茶会', reason: 'r', confidence: 0.9 }, // 同值
    { conversation_id: 'conv-alpha-0001', title: '   ', reason: 'r', confidence: 0.9 }, // 空白标题
    { conversation_id: 'conv-alpha-0001', title: '字'.repeat(201), reason: 'r', confidence: 0.9 },
    { conversation_id: 'conv-missing-id', title: '有效标题', reason: 'r', confidence: 0.9 },
    { conversation_id: 'conv-al', title: '有效标题', reason: 'r', confidence: 0.9 }, // 前缀不足 8 位
  ];
  for (const b of bad) {
    const res = callTool(ctx, 'create_conversation_proposal', {
      summary: '对话校验', items: [{ evidence: ownerEvidence, ...b }],
    });
    assert.equal(res.result.ok, false, JSON.stringify(b));
  }

  // 同一对话在一份提案里只能出现一次
  const dup = callTool(ctx, 'create_conversation_proposal', {
    summary: '重复对话',
    items: [
      { conversation_id: 'conv-alpha-0001', title: '标题A', reason: 'r', confidence: 0.9, evidence: ownerEvidence },
      { conversation_id: 'conv-alpha-0001', title: '标题B', reason: 'r', confidence: 0.9, evidence: ownerEvidence },
    ],
  });
  assert.equal(dup.result.ok, false);
  assert.match(dup.result.error, /只能出现一次/);

  // 证据消息不属于该对话的角色 → 拒绝
  const wrongEvidence = callTool(ctx, 'create_conversation_proposal', {
    summary: '错误证据',
    items: [{ conversation_id: 'conv-alpha-0001', title: '新标题', reason: 'r', confidence: 0.9, evidence: { message_ids: ['msg-beta-000001abcd'] } }],
  });
  assert.equal(wrongEvidence.result.ok, false);
  assert.match(wrongEvidence.result.error, /不属于该角色/);

  // 整份提案全是同一角色的两个对话 → 绑定该角色；前缀解析 conv-alpha-0002；消息前缀补全
  const singleChar = proposeOk(ctx, 'create_conversation_proposal', {
    summary: '改星野两个对话',
    items: [
      { conversation_id: 'conv-alpha-0001', title: '  午后茶会（改）  ', ignore_memory: true, reason: 'r1', confidence: 0.9, evidence: { message_ids: ['msg-alpha-0001ab'] } },
      { conversation_id: 'conv-alpha-0002', ignore_memory: false, reason: 'r2', confidence: 0.9, evidence: ownerEvidence },
    ],
  });
  assert.equal(singleChar.character_id, 'char-alpha-0001');
  assert.deepEqual(singleChar.items[0].before.conversation, {
    id: 'conv-alpha-0001', character_id: 'char-alpha-0001', character_name: '星野', title: '午后茶会', ignore_memory: false,
  });
  assert.deepEqual(singleChar.items[0].after, { title: '午后茶会（改）', ignore_memory: true });
  assert.deepEqual(singleChar.items[1].after, { ignore_memory: false });
  assert.deepEqual(singleChar.items[0].evidence.message_ids, ['msg-alpha-0001abcd']);

  // 同毫秒 now == updated_at 推进 +1ms
  approveAll(ctx, singleChar.id, T0);
  const c1 = ctx.db.prepare("SELECT * FROM conversations WHERE id = 'conv-alpha-0001'").get();
  const c2 = ctx.db.prepare("SELECT * FROM conversations WHERE id = 'conv-alpha-0002'").get();
  assert.equal(c1.title, '午后茶会（改）');
  assert.equal(c1.ignore_memory, 1);
  assert.equal(c1.updated_at, new Date(Date.parse(T0) + 1).toISOString());
  assert.equal(c2.title, '夜间散步', '未改标题保持原值');
  assert.equal(c2.ignore_memory, 0);

  // 第一项外部再改标题 → 撤销 409；第二项无冲突 → 撤销成功恢复 ignore_memory=1
  ctx.db.prepare("UPDATE conversations SET title = '主人手动改的标题' WHERE id = 'conv-alpha-0001'").run();
  assert.equal(undo(ctx, singleChar.id, singleChar.items[0].id, T2).status, 409);
  assert.equal(undo(ctx, singleChar.id, singleChar.items[1].id, T2).ok, true);
  assert.equal(ctx.db.prepare("SELECT ignore_memory FROM conversations WHERE id = 'conv-alpha-0002'").get().ignore_memory, 1);

  // stale：对话 title 在批准前被外部改动 → stale，不覆盖主人标题
  const pStale = proposeOk(ctx, 'create_conversation_proposal', {
    summary: '再改标题',
    items: [{ conversation_id: 'conv-beta-00001', title: 'Agent 想的标题', reason: 'r', confidence: 0.9, evidence: { note: '无原文依据：试改标题' } }],
  });
  ctx.db.prepare("UPDATE conversations SET title = '主人刚改的' WHERE id = 'conv-beta-00001'").run();
  assert.equal(approve(ctx, pStale.id, [pStale.items[0].id]).items[0].state, 'stale');
  assert.equal(ctx.db.prepare("SELECT title FROM conversations WHERE id = 'conv-beta-00001'").get().title, '主人刚改的');

  // 跨角色对话提案：proposal.character_id = null，按角色查历史能查到且 evidence_messages 汇总两个角色的消息
  const cross = proposeOk(ctx, 'create_conversation_proposal', {
    summary: '跨角色批量改对话属性',
    items: [
      { conversation_id: 'conv-alpha-0001', ignore_memory: false, reason: 'r1', confidence: 0.9, evidence: { message_ids: ['msg-alpha-0001abcd'] } },
      { conversation_id: 'conv-beta', ignore_memory: true, reason: 'r2', confidence: 0.9, evidence: { message_ids: ['msg-beta-000001'] } }, // 唯一前缀
    ],
  });
  assert.equal(cross.character_id, null);
  for (const charId of ['char-alpha-0001', 'char-beta-0002']) {
    const found = listProposalViews(ctx.db, charId, 20, 0).proposals.find(p => p.id === cross.id);
    assert.ok(found, `角色 ${charId} 历史里应能找到跨角色对话提案`);
    assert.deepEqual(found.evidence_messages.map(m => m.id), ['msg-alpha-0001abcd', 'msg-beta-000001abcd']);
  }
  approveAll(ctx, cross.id, T3);
  assert.equal(ctx.db.prepare("SELECT ignore_memory FROM conversations WHERE id = 'conv-beta-00001'").get().ignore_memory, 1);
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. JSON Schema 兼容性与工具注册总断言
// ─────────────────────────────────────────────────────────────────────────────

test('Schema 与注册兼容：新写工具均注册、进 PROPOSAL_TOOL_NAMES，导出 Schema 无 propertyNames / $schema / 顶层 anyOf', () => {
  const expectedNew = ['create_preset', 'create_character_config_proposal', 'create_conversation_proposal'];
  for (const name of expectedNew) {
    assert.ok(PROPOSAL_TOOL_NAMES.has(name), `${name} 必须在 PROPOSAL_TOOL_NAMES 里（前端靠它渲染内联提案卡片）`);
    assert.ok(tool(name).kind === 'write');
  }
  const defs = toolDefinitions(AGENT_TOOLS.filter(t => [
    ...expectedNew, 'create_preset_proposal', 'create_character_proposal', 'create_character', 'create_task_model_proposal',
  ].includes(t.name)));
  assert.equal(defs.length, 7);
  for (const def of defs) {
    const params = def.function.parameters;
    assert.equal(params.type, 'object', `${def.function.name} 根节点必须是 object`);
    assert.equal(params.$schema, undefined, `${def.function.name} 不得含顶层 $schema`);
    assert.equal(params.anyOf, undefined, `${def.function.name} 不得含顶层 anyOf`);
    const raw = JSON.stringify(params);
    assert.ok(!raw.includes('propertyNames'), `${def.function.name} 不得含 propertyNames`);
    assert.ok(!raw.includes('$schema'), `${def.function.name} 内嵌字段不得含 $schema`);
  }
});

test('replaceCharacterModelPresetBindings 显式传入 db 参数生效且默认参数向后兼容', t => {
  const ctx = setup(t);
  const other = new Database(':memory:');
  __migrateForTests(other);
  __setDbForTests(other);
  t.after(() => { __setDbForTests(ctx.db); other.close(); });

  // 显式传 ctx.db：只写 ctx.db，不写全局单例 other
  replaceCharacterModelPresetBindings('char-alpha-0001', [{ model: 'm1', preset_id: '__none__' }], ctx.db);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM character_model_preset_bindings WHERE character_id = 'char-alpha-0001'").get().n, 1);
  assert.equal(other.prepare('SELECT COUNT(*) AS n FROM character_model_preset_bindings').get().n, 0);

  // 不传第三参数：保持 100% 兼容写到 getDb()（当前全局单例 other）
  other.prepare("INSERT INTO characters (id, name) VALUES ('char-alpha-0001', '临时')").run();
  replaceCharacterModelPresetBindings('char-alpha-0001', [{ model: 'm2', preset_id: '__none__' }]);
  assert.equal(other.prepare("SELECT model FROM character_model_preset_bindings WHERE character_id = 'char-alpha-0001'").get().model, 'm2');
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. 审查回归测试（R1–R3 + 细节收净）
// ─────────────────────────────────────────────────────────────────────────────

const { resolveActivePreset, loadCharacterModelPresetBindings } = require('../src/lib/prompt-presets.ts');

function rawActivePreset(db, characterId) {
  return db.prepare('SELECT active_preset_id FROM characters WHERE id = ?').get(characterId).active_preset_id;
}

function bindingRowsRaw(db, characterId) {
  return db.prepare('SELECT * FROM character_model_preset_bindings WHERE character_id = ? ORDER BY sort_order ASC').all(characterId);
}

test('R1：只改 reply_suggestions_enabled 时绝不改写原始 active_preset_id（带空格/null/旧失效引用）也不重写绑定表', t => {
  const ctx = setup(t);
  const cases = [
    { label: '带首尾空格的真实预设ID', stored: ' preset-alpha-11111111 ' },
    { label: 'null 原值', stored: null },
    { label: '旧失效预设引用', stored: 'preset-deleted-long-ago' },
  ];

  for (const c of cases) {
    // 预置带特定时间戳与顺序的模型绑定，若被 replaceCharacterModelPresetBindings 重建时间戳必然变化
    ctx.db.prepare("DELETE FROM character_model_preset_bindings WHERE character_id = 'char-alpha-0001'").run();
    ctx.db.prepare("UPDATE characters SET active_preset_id = ?, reply_suggestions_enabled = 0, updated_at = ? WHERE id = 'char-alpha-0001'")
      .run(c.stored, T0);
    ctx.db.prepare(`
      INSERT INTO character_model_preset_bindings (character_id, model, preset_id, sort_order, created_at, updated_at)
      VALUES ('char-alpha-0001', 'legacy-model', 'preset-beta-22222222', 7, ?, ?)
    `).run('2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');

    const beforeRows = bindingRowsRaw(ctx.db, 'char-alpha-0001');
    const beforeResolved = resolveActivePreset({
      active_preset_id: rawActivePreset(ctx.db, 'char-alpha-0001'),
      model_preset_bindings: loadCharacterModelPresetBindings('char-alpha-0001'),
    });
    const beforeResolvedNoModel = resolveActivePreset({ active_preset_id: rawActivePreset(ctx.db, 'char-alpha-0001') });

    const p = proposeOk(ctx, 'create_character_config_proposal', {
      summary: `只开回复建议（${c.label}）`,
      items: [{
        target: 'character_config', character_id: 'char-alpha-0001', reply_suggestions_enabled: true,
        reason: '只改回复建议开关', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT },
      }],
    });
    assert.deepEqual(p.items[0].after, { reply_suggestions_enabled: true }, `${c.label}: after 只含改动字段`);
    assert.equal(p.items[0].before.character_config.snapshot.active_preset_id, c.stored, `${c.label}: 快照原样保留存储值`);

    approveAll(ctx, p.id, T1);
    assert.equal(rawActivePreset(ctx.db, 'char-alpha-0001'), c.stored, `${c.label}: 批准后 active_preset_id 原值一字不动`);
    assert.deepEqual(bindingRowsRaw(ctx.db, 'char-alpha-0001'), beforeRows, `${c.label}: 绑定表未被重建`);
    assert.deepEqual(
      resolveActivePreset({
        active_preset_id: rawActivePreset(ctx.db, 'char-alpha-0001'),
        model_preset_bindings: loadCharacterModelPresetBindings('char-alpha-0001'),
      }),
      beforeResolved,
      `${c.label}: resolveActivePreset（命中绑定）结果不变`,
    );
    assert.equal(
      resolveActivePreset({ active_preset_id: rawActivePreset(ctx.db, 'char-alpha-0001') })?.id ?? null,
      beforeResolvedNoModel?.id ?? null,
      `${c.label}: resolveActivePreset（默认预设）结果不变`,
    );

    assert.equal(undo(ctx, p.id, p.items[0].id, T2).ok, true, `${c.label}: 撤销成功`);
    assert.equal(rawActivePreset(ctx.db, 'char-alpha-0001'), c.stored, `${c.label}: 撤销后 active_preset_id 仍等于原始存储值`);
    assert.deepEqual(bindingRowsRaw(ctx.db, 'char-alpha-0001'), beforeRows, `${c.label}: 撤销后绑定表仍未被重写`);
  }
});

test('R1：请求设不使用预设（__none__ / null / ""）时，原值为 null / "" / "__none__" 视为无变化；带空格原值则有变化', t => {
  const ctx = setup(t);
  for (const stored of [null, '', '__none__']) {
    ctx.db.prepare("UPDATE characters SET active_preset_id = ? WHERE id = 'char-alpha-0001'").run(stored);
    const same = callTool(ctx, 'create_character_config_proposal', {
      summary: '不使用预设',
      items: [{ target: 'character_config', character_id: 'char-alpha-0001', active_preset_id: '__none__', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
    });
    assert.equal(same.result.ok, false, `stored=${JSON.stringify(stored)} 不应有实际变化`);
    assert.match(same.result.error, /没有实际改动/);
  }

  // 原值带空格的 '__none__' 也是无变化（isSemanticallyNonePreset 处理），但带空格的真实预设 ID 切到干净 ID 是有变化（顺便修正脏值）
  ctx.db.prepare("UPDATE characters SET active_preset_id = ' preset-alpha-11111111 ' WHERE id = 'char-alpha-0001'").run();
  const fixDirty = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '修正带空格的预设ID',
    items: [{ target: 'character_config', character_id: 'char-alpha-0001', active_preset_id: 'preset-alpha-11111111', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, fixDirty.id, T1);
  assert.equal(rawActivePreset(ctx.db, 'char-alpha-0001'), 'preset-alpha-11111111');
  assert.ok(resolveActivePreset({ active_preset_id: rawActivePreset(ctx.db, 'char-alpha-0001') }), '修正后运行时可解析到预设');
  assert.equal(undo(ctx, fixDirty.id, fixDirty.items[0].id, T2).ok, true);
  assert.equal(rawActivePreset(ctx.db, 'char-alpha-0001'), ' preset-alpha-11111111 ', '撤销精确还原带空格的原始脏值');
});

test('R2：分组布局解散/新建分组的改名并发保护，以及保留分组的独立改名无损保留', t => {
  const ctx = setup(t);

  // ① 待解散分组在批准前被手动改名 → stale，分组保留不被删
  const pDissolve = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '解散深夜组',
    items: [{ target: 'group_layout', group_id: null, character_ids: ['char-gamma-0003'], reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  ctx.db.prepare("UPDATE character_groups SET name = '主人改过的深夜组' WHERE id = 'grp-sub-0002'").run();
  const staleResult = approve(ctx, pDissolve.id, [pDissolve.items[0].id]);
  assert.equal(staleResult.items[0].state, 'stale');
  assert.equal(ctx.db.prepare("SELECT name FROM character_groups WHERE id = 'grp-sub-0002'").get().name, '主人改过的深夜组', 'stale 后新名字不被误删');

  // ② 新建分组在批准后被手动改名 → 撤销 409，分组保留
  const pCreate = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '新建分组放星野',
    items: [{ target: 'group_layout', group_name: '临时分组', character_ids: ['char-alpha-0001'], reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, pCreate.id, T1);
  const createdId = currentLayout(ctx.db).find(e => e.type === 'group' && e.name === '临时分组').id;
  ctx.db.prepare('UPDATE character_groups SET name = ? WHERE id = ?').run('主人改名后的新组', createdId);
  const undoConflict = undo(ctx, pCreate.id, pCreate.items[0].id, T2);
  assert.equal(undoConflict.ok, false);
  assert.equal(undoConflict.status, 409);
  assert.equal(ctx.db.prepare('SELECT name FROM character_groups WHERE id = ?').get(createdId).name, '主人改名后的新组');

  // ③ 保留分组的独立改名：前后布局都保留的分组即使被改名，布局批准和撤销都成功且保留新名
  // 先把 ② 留下的现场归位到初始布局（星野回日常组、清理临时分组），确保 ③ 的 beforeLayout 干净
  ctx.db.prepare("UPDATE characters SET group_id = 'grp-main-0001' WHERE id = 'char-alpha-0001'").run();
  ctx.db.prepare('DELETE FROM character_groups WHERE id = ?').run(createdId);
  assert.ok(currentLayout(ctx.db).find(e => e.id === 'grp-main-0001').members.includes('char-alpha-0001'));

  const pKeep = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '把星野从日常组移到深夜组（两组均保留）',
    items: [{ target: 'group_layout', group_id: 'grp-sub-0002', character_ids: ['char-alpha-0001'], reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  ctx.db.prepare("UPDATE character_groups SET name = '日常组·主人改' WHERE id = 'grp-main-0001'").run();
  approveAll(ctx, pKeep.id, T1);
  const layoutAfterApply = currentLayout(ctx.db);
  assert.equal(layoutAfterApply.find(e => e.id === 'grp-main-0001').name, '日常组·主人改', '保留分组改名后布局变更仍保留新名');
  assert.equal(layoutAfterApply.find(e => e.id === 'grp-main-0001').members.includes('char-alpha-0001'), false);

  // 批准后再改一次保留分组名，撤销也不受影响
  ctx.db.prepare("UPDATE character_groups SET name = '日常组·再改' WHERE id = 'grp-main-0001'").run();
  assert.equal(undo(ctx, pKeep.id, pKeep.items[0].id, T2).ok, true);
  assert.equal(ctx.db.prepare("SELECT name FROM character_groups WHERE id = 'grp-main-0001'").get().name, '日常组·再改');
  assert.ok(currentLayout(ctx.db).find(e => e.id === 'grp-main-0001').members.includes('char-alpha-0001'));
});

test('R3：撤销时原本有效（在 preset_names 中）的原预设已被删除则拒绝 409；恢复预设或历史本就失效时按原规则处理', t => {
  const ctx = setup(t);
  const A = 'preset-alpha-11111111';
  const B = 'preset-beta-22222222';

  // 用例 1：默认预设从 A 切 B → 删 A → 撤销 409；把 A 加回后撤销成功
  ctx.db.prepare('UPDATE characters SET active_preset_id = ? WHERE id = ?').run(A, 'char-alpha-0001');
  const pDefault = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '默认预设从 A 切到 B',
    items: [{ target: 'character_config', character_id: 'char-alpha-0001', active_preset_id: B, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  assert.ok(Object.hasOwn(pDefault.items[0].before.character_config.preset_names, A), '提案生成时 A 有效应记入 preset_names');
  approveAll(ctx, pDefault.id, T1);

  ctx.db.prepare('DELETE FROM prompt_presets WHERE id = ?').run(A);
  assert.equal(rawActivePreset(ctx.db, 'char-alpha-0001'), B, '直接删预设行不影响当前绑定在 B 的角色，确保走到预设存在性检查分支');
  const conflict1 = undo(ctx, pDefault.id, pDefault.items[0].id, T2);
  assert.equal(conflict1.ok, false);
  assert.equal(conflict1.status, 409);
  assert.match(conflict1.error, /原预设.*已被删除/);
  assert.equal(rawActivePreset(ctx.db, 'char-alpha-0001'), B, '撤销被拒后当前配置保持 B 不被写成失效 A');

  insertPreset(ctx.db, A, '星夜预设', '主用预设');
  assert.equal(undo(ctx, pDefault.id, pDefault.items[0].id, T2).ok, true, 'A 恢复存在后撤销成功');
  assert.equal(rawActivePreset(ctx.db, 'char-alpha-0001'), A);

  // 用例 2：模型绑定绑 A → 清空绑定 → 删 A → 撤销 409；且不影响只改其他未改字段
  replaceCharacterModelPresetBindings('char-alpha-0001', [{ model: 'gpt-a', preset_id: A }], ctx.db);
  const pModel = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '清空模型绑定（原绑 A）',
    items: [{ target: 'character_config', character_id: 'char-alpha-0001', model_preset_bindings: [], reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  assert.ok(Object.hasOwn(pModel.items[0].before.character_config.preset_names, A));
  approveAll(ctx, pModel.id, T1);
  ctx.db.prepare('DELETE FROM prompt_presets WHERE id = ?').run(A);
  const conflict2 = undo(ctx, pModel.id, pModel.items[0].id, T2);
  assert.equal(conflict2.ok, false);
  assert.equal(conflict2.status, 409);
  assert.equal(bindingRowsRaw(ctx.db, 'char-alpha-0001').length, 0, '撤销被拒后绑定表仍为空，不写入失效 A');

  insertPreset(ctx.db, A, '星夜预设', '主用预设');
  assert.equal(undo(ctx, pModel.id, pModel.items[0].id, T2).ok, true);
  assert.deepEqual(loadCharacterModelPresetBindings('char-alpha-0001'), [{ model: 'gpt-a', preset_id: A }]);

  // 只改回复建议开关（未改绑定字段）时，即使 before 绑定的 A 已被删除也不触发 R3 拦截（因为根本不恢复绑定）
  replaceCharacterModelPresetBindings('char-alpha-0001', [{ model: 'gpt-a', preset_id: A }], ctx.db);
  const pOnlySwitch = proposeOk(ctx, 'create_character_config_proposal', {
    summary: '只改回复建议',
    items: [{ target: 'character_config', character_id: 'char-alpha-0001', reply_suggestions_enabled: true, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }],
  });
  approveAll(ctx, pOnlySwitch.id, T1);
  ctx.db.prepare('DELETE FROM prompt_presets WHERE id = ?').run(A);
  assert.equal(undo(ctx, pOnlySwitch.id, pOnlySwitch.items[0].id, T2).ok, true, '未修改 model_preset_bindings 时撤销不检查也不动绑定');
});

test('细节：rename_group 报错只带一层「第 N 项：」前缀', t => {
  const ctx = setup(t);
  const res = callTool(ctx, 'create_character_config_proposal', {
    summary: '重命名报错检查',
    items: [
      { target: 'character_config', character_id: 'char-alpha-0001', reply_suggestions_enabled: false, reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }, // 无变化也报错
      { target: 'rename_group', group_id: 'grp-main-0001', name: '日常组', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }, // 同名报错
      { target: 'rename_group', group_id: 'grp-sub-0002', name: '', reason: 'r', confidence: 0.9, evidence: { owner_quote: OWNER_PROMPT } }, // 空名报错
    ],
  });
  assert.equal(res.result.ok, false);
  assert.ok(!res.result.error.includes('第 1 项：第 1 项：'), `不应有双层前缀：${res.result.error}`);
  assert.ok(!res.result.error.includes('第 2 项：第 2 项：'), `不应有双层前缀：${res.result.error}`);
  assert.ok(!res.result.error.includes('第 3 项：第 3 项：'), `不应有双层前缀：${res.result.error}`);
  assert.ok(res.result.error.includes('第 2 项：分组「日常组」的新名称与原名相同'));
});

test('细节：preset_info 负面测试的具体错误原因逐一匹配（防假阳性）', t => {
  const ctx = setup(t);
  const evidence = { owner_quote: OWNER_PROMPT };
  const cases = [
    [{ target: 'info', reason: 'r', confidence: 0.8 }, '对预设「星夜预设」的基本信息没有实际改动'],
    [{ target: 'info', name: '   ', reason: 'r', confidence: 0.8 }, '预设名称不能为空'],
    [{ target: 'info', name: 'x'.repeat(MAX_NAME + 1), reason: 'r', confidence: 0.8 }, `预设名称不能超过 ${MAX_NAME} 字`],
    [{ target: 'info', description: 'd'.repeat(513), reason: 'r', confidence: 0.8 }, '预设说明不能超过 512 字'],
  ];
  for (const [fields, expected] of cases) {
    const res = callTool(ctx, 'create_preset_proposal', {
      preset_id: 'preset-alpha-11111111', summary: '精确报错测试', items: [{ evidence, ...fields }],
    });
    if (res.result === undefined) {
      // schema 层（如 >512 字 max）拦截：报错须指出 description 字段与 512 上限
      assert.ok(res.parseError, 'schema 拦截必须给出 parseError');
      assert.match(res.parseError, /description/);
      assert.match(res.parseError, /512/);
      continue;
    }
    assert.equal(res.result.ok, false, JSON.stringify(fields).slice(0, 80));
    assert.ok(res.result.error.includes(expected), `期望包含「${expected}」，实际：${res.result.error}`);
    assert.ok(!res.result.error.includes('第 1 项：第 1 项：'));
  }
});
