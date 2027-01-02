const test = require('node:test');
const assert = require('node:assert/strict');
const { installMemoryOnlyTestGuard } = require('./helpers/memory-only-test-guard.cjs');

installMemoryOnlyTestGuard(test);
const Database = require('better-sqlite3');
require('./helpers/register-ts-loader.cjs').registerTsLoader();

const { __migrateForTests, __setDbForTests } = require('../src/lib/db.ts');
const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
const { AGENT_TOOLS } = require('../src/lib/agent/tools/index.ts');
const { parseToolArguments } = require('../src/lib/agent/tools/registry.ts');
const { getProposalView, listProposalViews } = require('../src/lib/agent/proposals.ts');
const { applyProposalDecision, undoProposalItem } = require('../src/lib/agent/proposal-apply.ts');
const { createAgentSession, appendAgentMessage } = require('../src/lib/agent/store.ts');

const T0 = '2026-11-01T00:00:00.000Z';
const T1 = '2026-11-01T00:01:00.000Z';
const T2 = '2026-11-01T00:02:00.000Z';
const CARD = {
  name: '星野', basic_info: '住在海边', personality: '安静温柔', scenario: '午后茶室',
  greeting: '欢迎回来。', example_dialogue: '你：你好\n星野：你好。', system_prompt: '保持角色设定',
  other_info: '有一只猫', image_tags: 'blue hair', user_image_tags: 'brown hair',
  image_prompt_other_requirements: '完整保留画面要求', alternate_greetings: [],
};

function insert(db, table, row) {
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .run(...keys.map(key => (Array.isArray(row[key]) || (row[key] !== null && typeof row[key] === 'object') ? JSON.stringify(row[key]) : row[key])));
}

function setup(t) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  __migrateForTests(db);
  __setDbForTests(db);
  t.after(() => { __setDbForTests(null); db.close(); });
  insert(db, 'characters', {
    id: 'char-a', ...CARD, avatar_url: '/avatars/fixture.png', background_model: 'fixture-model',
    background_provider_id: 'fixture-provider', memory_chat_injection_mode: 'local', created_at: T0, updated_at: T0,
  });
  insert(db, 'characters', { id: 'char-b', name: '白砂' });
  insert(db, 'conversations', { id: 'conv-a', character_id: 'char-a' });
  insert(db, 'conversations', { id: 'conv-b', character_id: 'char-b' });
  insert(db, 'messages', { id: 'msg-source-abcdefgh', conversation_id: 'conv-a', role: 'user', content: '希望角色说话更活泼', created_at: T0 });
  insert(db, 'messages', { id: 'msg-other-abcdefgh', conversation_id: 'conv-b', role: 'user', content: '其他角色', created_at: T0 });
  insert(db, 'memories', { id: 'memory-a', character_id: 'char-a', category: '偏好习惯', content: '喜欢茶', source_msg_ids: '["msg-source-abcdefgh"]' });
  const session = createAgentSession(db, { character_id: 'char-a', conversation_id: 'conv-a' }, T0);
  appendAgentMessage(db, session.id, { role: 'user', content: '把角色性格改得更活泼，其他字段先保留。' }, T0);
  return { db, sessionId: session.id, settings: DEFAULT_SETTINGS };
}

function character(db) { return db.prepare("SELECT * FROM characters WHERE id = 'char-a'").get(); }
function card(row) {
  return Object.fromEntries(Object.keys(CARD).map(key => [
    key,
    key === 'alternate_greetings' ? JSON.parse(row[key] || '[]') : row[key],
  ]));
}
function untouched(db) {
  return JSON.stringify(['conversations', 'messages', 'memories', 'memory_revisions', 'memory_embedding_tasks', 'character_model_preset_bindings']
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
}
function args(fields, extra = {}) {
  return { character_id: 'char-a', summary: '更新角色卡', fields, reason: '根据主人要求修改设定', confidence: 0.9,
    evidence: { message_ids: [], owner_quote: '把角色性格改得更活泼' }, ...extra };
}
function call(ctx, input) {
  const tool = AGENT_TOOLS.find(entry => entry.name === 'create_character_proposal');
  assert.ok(tool, 'Agent 缺少 create_character_proposal 工具');
  const parsed = parseToolArguments(tool, JSON.stringify(input));
  if (!parsed.ok) return { parseError: parsed.error };
  return tool.execute(parsed.args, ctx);
}
function propose(ctx, fields, extra = {}) {
  const outcome = call(ctx, args(fields, extra));
  assert.equal(outcome.parseError, undefined, outcome.parseError);
  assert.equal(outcome.result.ok, true, outcome.result.error);
  assert.equal(outcome.terminate, true, '提案生成后应结束本轮，等待批准');
  const view = getProposalView(ctx.db, outcome.result.proposal_id);
  return { view, id: view.id, itemId: view.items[0].id };
}
function approve(ctx, proposal, selected = true) {
  return applyProposalDecision(ctx.db, proposal.id, { action: 'apply', approved_item_ids: selected ? [proposal.itemId] : [], rejected_items: [] }, T1);
}

test('Agent 注册角色卡修改提案工具，创建后完整预览且未修改角色或记忆', t => {
  const ctx = setup(t);
  const before = character(ctx.db);
  const related = untouched(ctx.db);
  const proposal = propose(ctx, { personality: '活泼温柔', greeting: '欢迎回来，今天过得怎么样？' });
  assert.equal(proposal.view.items.length, 1);
  assert.equal(proposal.view.items[0].op, 'update');
  assert.deepEqual(proposal.view.items[0].before, { character: { id: 'char-a', snapshot: CARD } });
  assert.deepEqual(proposal.view.items[0].after, { personality: '活泼温柔', greeting: '欢迎回来，今天过得怎么样？' });
  assert.deepEqual(character(ctx.db), before);
  assert.equal(untouched(ctx.db), related);
  assert.equal(AGENT_TOOLS.filter(entry => entry.name === 'create_character_proposal').length, 1);
});

test('批准仅修改明确字段，清空可选文本，完整保留长生图要求及关联数据', t => {
  const ctx = setup(t);
  const longText = '  保留完整设定😀\n'.repeat(1200);
  const before = character(ctx.db);
  const related = untouched(ctx.db);
  const proposal = propose(ctx, { personality: '活泼温柔', example_dialogue: '', image_prompt_other_requirements: longText });
  const applied = approve(ctx, proposal);
  assert.equal(applied.ok, true, applied.error);
  assert.equal(applied.items[0].state, 'applied');
  const after = character(ctx.db);
  assert.equal(after.personality, '活泼温柔');
  assert.equal(after.example_dialogue, '');
  assert.equal(after.image_prompt_other_requirements, longText);
  for (const key of Object.keys(before).filter(key => !['personality', 'example_dialogue', 'image_prompt_other_requirements', 'updated_at'].includes(key))) {
    assert.deepEqual(after[key], before[key], key);
  }
  assert.ok(Date.parse(after.updated_at) > Date.parse(before.updated_at));
  assert.equal(untouched(ctx.db), related);
  const stored = getProposalView(ctx.db, proposal.id).items[0];
  assert.deepEqual(stored.before.character.snapshot, CARD);
  assert.deepEqual(stored.result.character, { id: 'char-a', snapshot: card(after) });
  assert.deepEqual(stored.result.memory_ids, []);
});

test('角色卡全部文本字段可修改，读取工具和撤销保留精确原值', async t => {
  for (const key of Object.keys(CARD)) {
    await t.test(key, async subtest => {
      const ctx = setup(subtest);
      const value = key === 'alternate_greetings' ? [`新的${key}\n第二行😀`] : `新的${key}\n第二行😀`;
      const proposal = propose(ctx, { [key]: value });
      assert.equal(approve(ctx, proposal).items[0].state, 'applied');
      const read = await AGENT_TOOLS.find(entry => entry.name === 'get_character').execute({ character_id: 'char-a' }, ctx);
      assert.equal(read.ok, true, read.error);
      assert.deepEqual(read.character[key], value);
      const outcome = undoProposalItem(ctx.db, proposal.id, proposal.itemId, T2);
      assert.equal(outcome.ok, true, outcome.error);
      assert.deepEqual(card(character(ctx.db)), CARD);
      assert.equal(getProposalView(ctx.db, proposal.id).items[0].state, 'undone');
    });
  }
});

test('拒绝角色卡提案不改变角色或关联数据', t => {
  const ctx = setup(t);
  const before = character(ctx.db);
  const related = untouched(ctx.db);
  const proposal = propose(ctx, { personality: '更活泼' });
  const outcome = approve(ctx, proposal, false);
  assert.equal(outcome.items[0].state, 'rejected');
  assert.deepEqual(character(ctx.db), before);
  assert.equal(untouched(ctx.db), related);
});

test('无变化、无目标、缺少依据或伪造主人原话时不创建提案', async t => {
  for (const [label, input] of [
    ['empty', args({})], ['same', args({ personality: CARD.personality })],
    ['missing', args({ personality: '更活泼' }, { character_id: 'missing' })],
    ['reason', args({ personality: '更活泼' }, { reason: '  ' })],
    ['evidence', args({ personality: '更活泼' }, { evidence: { message_ids: [] } })],
    ['quote', args({ personality: '更活泼' }, { evidence: { owner_quote: '主人并没有说过这句话' } })],
    ['other-source', args({ personality: '更活泼' }, { evidence: { message_ids: ['msg-other-abcdefgh'] } })],
  ]) {
    await t.test(label, subtest => {
      const ctx = setup(subtest);
      const before = character(ctx.db);
      const outcome = call(ctx, input);
      assert.equal(outcome.result.ok, false);
      assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM agent_proposals').get().n, 0);
      assert.deepEqual(character(ctx.db), before);
    });
  }
});

test('严格拒绝运行配置、未知字段和错误类型，不把遗漏字段填空', t => {
  const ctx = setup(t);
  for (const fields of [{ background_model: 'other' }, { avatar_url: null }, { status: 'active' }, { personality: 123 }]) {
    assert.ok(call(ctx, args(fields)).parseError, JSON.stringify(fields));
  }
  const proposal = propose(ctx, { personality: '更活泼', name: CARD.name });
  assert.deepEqual(proposal.view.items[0].after, { personality: '更活泼' });
});

test('来源消息唯一前缀补全且保留原文依据，无原文说明可以用于创作提案', t => {
  const ctx = setup(t);
  const proposal = propose(ctx, { scenario: '夜晚茶室' }, { evidence: { message_ids: ['msg-source-ab'] } });
  assert.deepEqual(proposal.view.items[0].evidence.message_ids, ['msg-source-abcdefgh']);
  assert.equal(proposal.view.evidence_messages[0].content, '希望角色说话更活泼');
  const creative = propose(ctx, { scenario: '雨中街角' }, { evidence: { message_ids: [], note: '无原文依据：这是提供主人选择的新场景' } });
  assert.match(creative.view.items[0].evidence.note, /^无原文依据/);
});

test('批准前任一角色卡字段已变化时整项过期，不覆盖并发修改', t => {
  const ctx = setup(t);
  const proposal = propose(ctx, { personality: '更活泼', greeting: '早上好' });
  ctx.db.prepare("UPDATE characters SET scenario = '主人另外编辑的场景' WHERE id = 'char-a'").run();
  const before = character(ctx.db);
  const outcome = approve(ctx, proposal);
  assert.equal(outcome.items[0].state, 'stale');
  assert.deepEqual(character(ctx.db), before);
});

test('撤销前任一角色卡字段已变化时返回冲突且保留已应用项', t => {
  const ctx = setup(t);
  const proposal = propose(ctx, { personality: '更活泼' });
  approve(ctx, proposal);
  ctx.db.prepare("UPDATE characters SET greeting = '后续编辑的开场白' WHERE id = 'char-a'").run();
  const before = character(ctx.db);
  const outcome = undoProposalItem(ctx.db, proposal.id, proposal.itemId, T2);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, 409);
  assert.match(outcome.error, /角色卡.*改动/);
  assert.deepEqual(character(ctx.db), before);
  assert.equal(getProposalView(ctx.db, proposal.id).items[0].state, 'applied');
});

test('撤销角色卡保留后来修改的运行配置，会话删除后仍可从历史撤销', t => {
  const ctx = setup(t);
  const related = untouched(ctx.db);
  const proposal = propose(ctx, { personality: '更活泼', image_tags: '' });
  approve(ctx, proposal);
  ctx.db.prepare("UPDATE characters SET background_model = 'later-model' WHERE id = 'char-a'").run();
  ctx.db.prepare('DELETE FROM agent_sessions WHERE id = ?').run(ctx.sessionId);
  const history = listProposalViews(ctx.db, 'char-a', 20, 0).proposals[0];
  assert.equal(history.session_id, null);
  assert.equal(history.items[0].state, 'applied');
  const outcome = undoProposalItem(ctx.db, proposal.id, proposal.itemId, T2);
  assert.equal(outcome.ok, true, outcome.error);
  assert.deepEqual(card(character(ctx.db)), CARD);
  assert.equal(character(ctx.db).background_model, 'later-model');
  assert.equal(untouched(ctx.db), related);
  assert.equal(undoProposalItem(ctx.db, proposal.id, proposal.itemId, T2).status, 409);
});

test('同毫秒内角色卡保存仍推进更新时间', t => {
  const ctx = setup(t);
  ctx.db.prepare("UPDATE characters SET updated_at = ? WHERE id = 'char-a'").run(T1);
  const proposal = propose(ctx, { personality: '更活泼' });
  assert.equal(approve(ctx, proposal).items[0].state, 'applied');
  assert.ok(Date.parse(character(ctx.db).updated_at) > Date.parse(T1));
});

// ---- 批量修改多个角色 ----
function change(characterId, fields, extra = {}) {
  return { character_id: characterId, fields, reason: '按主人要求统一调整', confidence: 0.9,
    evidence: { message_ids: [], owner_quote: '把角色性格改得更活泼' }, ...extra };
}
function batch(items, extra = {}) { return { summary: '统一调整角色卡', items, ...extra }; }
function proposeBatch(ctx, items) {
  const outcome = call(ctx, batch(items));
  assert.equal(outcome.parseError, undefined, outcome.parseError);
  assert.equal(outcome.result.ok, true, outcome.result.error);
  assert.equal(outcome.terminate, true);
  assert.equal(outcome.result.pending_items, items.length);
  return getProposalView(ctx.db, outcome.result.proposal_id);
}
function decide(ctx, view, approvedSeqs, rejected = []) {
  const idOf = seq => view.items.find(entry => entry.seq === seq).id;
  return applyProposalDecision(ctx.db, view.id, { action: 'apply', approved_item_ids: approvedSeqs.map(idOf),
    rejected_items: rejected.map(({ seq, reason }) => ({ id: idOf(seq), reason })) }, T1);
}
function field(db, id, key) { return db.prepare(`SELECT ${key} AS value FROM characters WHERE id = ?`).get(id).value; }

test('批量提案一次修改多个角色的多个字段，批准前不写库，逐项保存各自快照与依据', t => {
  const ctx = setup(t);
  insert(ctx.db, 'characters', { id: 'char-c', name: '青岚', personality: '沉稳' });
  const before = ctx.db.prepare('SELECT * FROM characters ORDER BY id').all();
  const related = untouched(ctx.db);
  const view = proposeBatch(ctx, [
    change('char-a', { personality: '活泼温柔', greeting: '早上好！' }, { evidence: { message_ids: ['msg-source-ab'] } }),
    change('char-b', { personality: '爱笑', name: '白砂' }, { evidence: { message_ids: ['msg-other-ab'] } }),
    change('char-c', { personality: '' }),
  ]);
  assert.equal(view.character_id, null, '多角色提案不绑定单个角色');
  assert.deepEqual(view.items.map(entry => [entry.seq, entry.op, entry.before.character.id, entry.before.character.snapshot.name, entry.after]), [
    [1, 'update', 'char-a', '星野', { personality: '活泼温柔', greeting: '早上好！' }],
    [2, 'update', 'char-b', '白砂', { personality: '爱笑' }],
    [3, 'update', 'char-c', '青岚', { personality: '' }],
  ]);
  assert.deepEqual(view.evidence_messages.map(message => message.id).sort(), ['msg-other-abcdefgh', 'msg-source-abcdefgh']);
  assert.deepEqual(ctx.db.prepare('SELECT * FROM characters ORDER BY id').all(), before);

  const outcome = decide(ctx, view, [1, 2, 3]);
  assert.deepEqual(outcome.items.map(entry => entry.state), ['applied', 'applied', 'applied']);
  assert.deepEqual(['char-a', 'char-b', 'char-c'].map(id => field(ctx.db, id, 'personality')), ['活泼温柔', '爱笑', '']);
  assert.equal(field(ctx.db, 'char-a', 'greeting'), '早上好！');
  assert.equal(field(ctx.db, 'char-a', 'scenario'), CARD.scenario);
  assert.equal(untouched(ctx.db), related);
});

test('批量提案可以只批准一部分，被拒绝的角色不变并保留原因', t => {
  const ctx = setup(t);
  const view = proposeBatch(ctx, [change('char-a', { personality: '活泼' }), change('char-b', { personality: '爱笑' })]);
  const outcome = decide(ctx, view, [2], [{ seq: 1, reason: '星野保持安静' }]);
  assert.deepEqual(outcome.items, [
    { seq: 1, op: 'update', state: 'rejected', reason: '星野保持安静' }, { seq: 2, op: 'update', state: 'applied' },
  ]);
  assert.deepEqual(card(character(ctx.db)), CARD);
  assert.equal(field(ctx.db, 'char-b', 'personality'), '爱笑');
});

test('批量提案中已被编辑或删除的角色单独过期，其余照常生效', t => {
  const ctx = setup(t);
  insert(ctx.db, 'characters', { id: 'char-c', name: '青岚' });
  const view = proposeBatch(ctx, ['char-a', 'char-b', 'char-c'].map(id => change(id, { personality: '活泼' })));
  ctx.db.prepare("UPDATE characters SET scenario = '主人另外编辑的场景' WHERE id = 'char-a'").run();
  ctx.db.prepare("DELETE FROM characters WHERE id = 'char-c'").run();
  assert.ok(getProposalView(ctx.db, view.id), '删除其中一个角色不应连带删除整份提案');
  const outcome = decide(ctx, view, [1, 2, 3]);
  assert.deepEqual(outcome.items.map(entry => entry.state), ['stale', 'applied', 'stale']);
  assert.match(outcome.items[0].reason, /char-a/);
  assert.equal(field(ctx.db, 'char-a', 'personality'), CARD.personality);
  assert.equal(field(ctx.db, 'char-b', 'personality'), '活泼');
});

test('批量提案逐项撤销，冲突只影响被改动的角色', t => {
  const ctx = setup(t);
  const view = proposeBatch(ctx, [change('char-a', { personality: '活泼', image_tags: '' }), change('char-b', { personality: '爱笑' })]);
  decide(ctx, view, [1, 2]);
  ctx.db.prepare("UPDATE characters SET greeting = '后续编辑' WHERE id = 'char-b'").run();
  const conflict = undoProposalItem(ctx.db, view.id, view.items[1].id, T2);
  assert.equal(conflict.status, 409);
  assert.match(conflict.error, /char-b.*改动/);
  assert.equal(field(ctx.db, 'char-b', 'personality'), '爱笑');
  const undone = undoProposalItem(ctx.db, view.id, view.items[0].id, T2);
  assert.equal(undone.ok, true, undone.error);
  assert.deepEqual(card(character(ctx.db)), CARD);
  assert.deepEqual(getProposalView(ctx.db, view.id).items.map(entry => entry.state), ['undone', 'applied']);
});

test('批量提案任何一项不合法时整份不创建，错误标明是第几项', async t => {
  const valid = change('char-a', { personality: '活泼' });
  for (const [label, input, pattern] of [
    ['missing character', batch([valid, change('missing', { personality: '活泼' })]), /第 2 项：角色 missing 不存在/],
    ['no change', batch([valid, change('char-b', { name: '白砂' })]), /第 2 项：对角色 char-b 没有实际改动/],
    ['duplicate character', batch([valid, change('char-a', { greeting: '早' })]), /第 2 项：角色 char-a 已在第 1 项中修改/],
    ['evidence of another character', batch([valid, change('char-b', { personality: '爱笑' }, { evidence: { message_ids: ['msg-source-abcdefgh'] } })]), /第 2 项：依据消息不存在或不属于该角色/],
    ['missing evidence', batch([valid, change('char-b', { personality: '爱笑' }, { evidence: undefined })]), /第 2 项：缺少依据/],
    ['blank reason', batch([valid, change('char-b', { personality: '爱笑' }, { reason: ' ' })]), /第 2 项：缺少理由/],
    ['mixed with single form', batch([valid], { character_id: 'char-b' }), /不能同时写在顶层/],
    ['neither form', { summary: '空提案' }, /character_id、fields、reason、confidence 都必填/],
  ]) {
    await t.test(label, subtest => {
      const ctx = setup(subtest);
      const outcome = call(ctx, input);
      assert.equal(outcome.parseError, undefined, outcome.parseError);
      assert.equal(outcome.result.ok, false);
      assert.match(outcome.result.error, pattern);
      assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM agent_proposals').get().n, 0);
      assert.deepEqual(card(character(ctx.db)), CARD);
    });
  }
  const ctx = setup(t);
  for (const items of [[], [change('char-a', { background_model: 'other' })], [{ ...valid, unknown: 1 }], Array(51).fill(valid)]) {
    assert.ok(call(ctx, batch(items)).parseError);
  }
});

test('批量提案出现在每个相关角色的修改历史里，单角色提案仍绑定角色', t => {
  const ctx = setup(t);
  insert(ctx.db, 'characters', { id: 'char-c', name: '青岚' });
  const multi = proposeBatch(ctx, [change('char-a', { personality: '活泼' }), change('char-b', { personality: '爱笑' })]);
  const single = propose(ctx, { greeting: '早' });
  const one = proposeBatch(ctx, [change('char-b', { greeting: '早' })]);
  assert.equal(single.view.character_id, 'char-a');
  assert.equal(one.character_id, 'char-b');
  const history = id => listProposalViews(ctx.db, id, 20, 0).proposals.map(entry => entry.id);
  assert.deepEqual(history('char-a'), [single.id, multi.id]);
  assert.deepEqual(history('char-b'), [one.id, multi.id]);
  assert.deepEqual(history('char-c'), []);
});

test('批量提案的依据只保存消息与主人原话，记忆 ID 不入库也不能单独充当依据', t => {
  const ctx = setup(t);
  const quote = { owner_quote: '把角色性格改得更活泼' };
  const view = proposeBatch(ctx, [
    change('char-a', { personality: '活泼' }, { evidence: { ...quote, memory_ids: ['memory-a'] } }),
    change('char-b', { personality: '爱笑' }),
  ]);
  // 多角色提案没有绑定角色，视图不检查依据记忆是否失效；放开 memory_ids 时必须同时补上按角色检查
  assert.deepEqual(view.items.map(entry => entry.evidence), [{ message_ids: [], ...quote }, { message_ids: [], ...quote }]);
  assert.deepEqual(view.evidence_memories, []);
  const memoryOnly = call(ctx, batch([change('char-a', { personality: '活泼' }, { evidence: { memory_ids: ['memory-a'] } })]));
  assert.match(memoryOnly.result.error, /第 1 项：缺少依据/);
});

test('批量提案部分批准后不能再次批准；角色删除后历史仍可查看，其余角色照常撤销', t => {
  const ctx = setup(t);
  insert(ctx.db, 'characters', { id: 'char-c', name: '青岚' });
  const view = proposeBatch(ctx, ['char-a', 'char-b', 'char-c'].map(id => change(id, { personality: '活泼' })));
  decide(ctx, view, [1, 2]);
  assert.equal(decide(ctx, view, [3]).status, 409);
  assert.equal(undoProposalItem(ctx.db, view.id, view.items[2].id, T2).status, 400);
  ctx.db.prepare("DELETE FROM characters WHERE id = 'char-a'").run();
  assert.equal(undoProposalItem(ctx.db, view.id, view.items[0].id, T2).status, 409);
  assert.equal(undoProposalItem(ctx.db, view.id, view.items[1].id, T2).ok, true);
  const [stored] = listProposalViews(ctx.db, 'char-b', 20, 0).proposals;
  assert.deepEqual(stored.items.map(entry => [entry.before.character.snapshot.name, entry.state]), [
    ['星野', 'applied'], ['白砂', 'undone'], ['青岚', 'rejected'],
  ]);
});

test('工具定义的参数根节点仍是普通对象，批量与单角色写法都在其中', () => {
  const { toolDefinitions } = require('../src/lib/agent/tools/registry.ts');
  const [definition] = toolDefinitions(AGENT_TOOLS.filter(entry => entry.name === 'create_character_proposal'));
  const { parameters } = definition.function;
  assert.equal(parameters.type, 'object');
  assert.deepEqual(parameters.required, ['summary']);
  assert.deepEqual(parameters.properties.items.items.required, ['character_id', 'fields', 'reason', 'confidence']);
  assert.deepEqual(Object.keys(parameters.properties.fields.properties).sort(), Object.keys(CARD).sort());
});
