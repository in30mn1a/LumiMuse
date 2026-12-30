const test = require('node:test');
const assert = require('node:assert/strict');
const { installMemoryOnlyTestGuard } = require('./helpers/memory-only-test-guard.cjs');

installMemoryOnlyTestGuard(test);

const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const { __migrateForTests, __setDbForTests } = require('../src/lib/db.ts');
const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
const { MAX_MEMORY_CONTENT } = require('../src/lib/schemas.ts');
const { AGENT_TOOLS, AGENT_WRITE_TOOLS } = require('../src/lib/agent/tools/index.ts');
const { parseToolArguments, toolDefinitions } = require('../src/lib/agent/tools/registry.ts');
const { getProposalView, listProposalViews, NO_EVIDENCE_NOTE } = require('../src/lib/agent/proposals.ts');
const { appendAgentMessage, createAgentSession, listAgentMessages } = require('../src/lib/agent/store.ts');
const { runAgentTurn } = require('../src/lib/agent/loop.ts');

const T0 = '2026-10-01T00:00:00.000Z';
const SETTINGS = {
  ...DEFAULT_SETTINGS,
  api_base: 'http://upstream.test/v1',
  api_key: 'agent-proposals-test-key',
  model: 'agent-test-model',
  streaming: false,
};
const proposalTool = AGENT_TOOLS.find(tool => tool.name === 'create_memory_proposal');

let clock = 0;
const now = () => new Date(Date.UTC(2026, 10, 2, 9, 0, 0) + (clock += 1000)).toISOString();

function insertRow(db, table, row) {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(...columns.map(column => row[column]));
}

function addMemory(db, id, content, extra = {}) {
  insertRow(db, 'memories', {
    id,
    character_id: extra.character_id || 'char-a',
    category: extra.category || '偏好习惯',
    content,
    confidence: extra.confidence ?? 0.8,
    tags: JSON.stringify(extra.tags || []),
    source_msg_ids: JSON.stringify(extra.source || ['msg-a1']),
    importance: extra.importance ?? 0.5,
    status: extra.status || 'active',
    pinned: extra.pinned ? 1 : 0,
    usage_count: extra.usage_count ?? 3,
    metadata: JSON.stringify(extra.metadata || {}),
    created_at: T0,
    updated_at: T0,
  });
}

/** 全部为虚构数据。 */
function setup(t) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  __migrateForTests(db);
  __setDbForTests(db);
  t.after(() => {
    __setDbForTests(null);
    db.close();
  });

  insertRow(db, 'characters', { id: 'char-a', name: '星野' });
  insertRow(db, 'characters', { id: 'char-b', name: '白砂' });
  insertRow(db, 'conversations', { id: 'conv-a', character_id: 'char-a', title: '午后' });
  insertRow(db, 'conversations', { id: 'conv-b', character_id: 'char-b', title: '夜谈' });
  insertRow(db, 'messages', { id: 'msg-a1', conversation_id: 'conv-a', role: 'user', content: '我最近在学做蛋糕', created_at: T0 });
  insertRow(db, 'messages', { id: 'msg-a2', conversation_id: 'conv-a', role: 'user', content: '其实我挺爱吃甜的', created_at: T0 });
  insertRow(db, 'messages', { id: 'msg-b1', conversation_id: 'conv-b', role: 'user', content: '晚安', created_at: T0 });

  addMemory(db, 'm-tea', '主人喜欢喝无糖乌龙茶', { tags: ['饮品', '茶'] });
  addMemory(db, 'm-sweet', '主人不爱吃甜');
  addMemory(db, 'm-bake', '主人最近迷上做甜点', { category: '话题历史' });
  addMemory(db, 'm-pinned', '主人的生日是三月', { pinned: true, category: '基础信息' });
  addMemory(db, 'm-old', '主人住在海边', { status: 'superseded' });
  addMemory(db, 'm-merged', '主人养了一只橘猫（合并结果）', { metadata: { mergeRole: 'result', mergeBatchId: 'b1' } });
  addMemory(db, 'm-summary', '春天的几次散步', { metadata: { archiveRole: 'summary', archiveBatchId: 'a1' } });
  addMemory(db, 'm-cat1', '主人养了一只橘猫');
  addMemory(db, 'm-cat2', '主人家里有只橘色的猫');
  addMemory(db, 'm-walk1', '和主人在河边散步');
  addMemory(db, 'm-walk2', '和主人去公园散步');
  addMemory(db, 'm-other', '白砂的记忆', { character_id: 'char-b' });

  insertRow(db, 'memory_extraction_candidates', {
    id: 1, task_id: 11, character_id: 'char-a', conversation_id: 'conv-a', raw_response: '{bad', status: 'repairable',
    error_reason: 'parse_failed', created_at: T0, updated_at: T0,
  });
  insertRow(db, 'memory_extraction_candidates', {
    id: 2, task_id: 12, character_id: 'char-a', conversation_id: 'conv-a', raw_response: '{bad', status: 'discarded',
    created_at: T0, updated_at: T0,
  });
  insertRow(db, 'memory_extraction_candidates', {
    id: 3, task_id: 13, character_id: 'char-b', conversation_id: 'conv-b', raw_response: '{bad', status: 'repairable',
    created_at: T0, updated_at: T0,
  });

  const session = createAgentSession(db, { character_id: 'char-a', conversation_id: 'conv-a' }, now());
  return { db, sessionId: session.id };
}

const evidence = { message_ids: ['msg-a1'] };

function item(op, rest = {}) {
  return { op, reason: '测试理由', confidence: 0.8, ...rest };
}

function proposal(items, rest = {}) {
  return { character_id: 'char-a', summary: '整理星野的记忆', items, ...rest };
}

/** 与 Agent 循环相同的路径：参数字符串 → schema 校验 → 同步执行。 */
function propose(ctx, args) {
  const parsed = parseToolArguments(proposalTool, JSON.stringify(args));
  if (!parsed.ok) return { parseError: parsed.error };
  return proposalTool.execute(parsed.args, { db: ctx.db, settings: SETTINGS, sessionId: ctx.sessionId });
}

/** memories 与 embedding 队列的全量字节快照：创建提案前后必须完全一致。 */
function memoryBytes(db) {
  return JSON.stringify({
    memories: db.prepare('SELECT * FROM memories ORDER BY id').all(),
    embeddingTasks: db.prepare('SELECT * FROM memory_embedding_tasks ORDER BY id').all(),
    candidates: db.prepare('SELECT * FROM memory_extraction_candidates ORDER BY id').all(),
  });
}

function proposalCount(db) {
  return db.prepare('SELECT COUNT(*) AS n FROM agent_proposals').get().n
    + db.prepare('SELECT COUNT(*) AS n FROM agent_proposal_items').get().n;
}

function storedItems(db, proposalId) {
  return db.prepare('SELECT * FROM agent_proposal_items WHERE proposal_id = ? ORDER BY seq').all(proposalId).map(row => ({
    ...row,
    evidence: JSON.parse(row.evidence_json),
    before: JSON.parse(row.before_json),
    after: JSON.parse(row.after_json),
  }));
}

test('registry: invalid JSON says why and where, so a long argument can be fixed', () => {
  const near = (before, after) => `出错位置附近：${JSON.stringify(before)} ⟨此处⟩ ${JSON.stringify(after)}`;
  const extraBrace = parseToolArguments(proposalTool, '{"character_id":"char-a","items":[]}}');
  assert.equal(extraBrace.ok, false);
  assert.match(extraBrace.error, /^参数不是合法的 JSON：.*position 36/);
  assert.ok(extraBrace.error.endsWith(near('acter_id":"char-a","items":[]}', '}')), extraBrace.error);
  // 漏引号的短 ID 会被补上引号，这里不再是 JSON 错误，剩下的是缺字段的校验错误
  const unquoted = parseToolArguments(proposalTool, '{"character_id": 123f4567, "limit": 3}');
  assert.match(unquoted.error, /^参数无效：summary/);
  // 补了引号仍不合法时，报告的是原始参数里的出错位置
  const stillBroken = parseToolArguments(proposalTool, '{"character_id": 123f4567, "limit": }');
  assert.ok(stillBroken.error.endsWith(near('{"character_id": 123', 'f4567, "limit": }')), stillBroken.error);
});

test('registry: character writes require proposals and remember only adds Agent notes', () => {
  assert.deepEqual(AGENT_WRITE_TOOLS.map(tool => tool.name), ['create_memory_proposal', 'create_character_proposal', 'create_character', 'create_message_proposal', 'create_works_proposal', 'create_preset_proposal', 'remember', 'update_task_plan']);
  assert.deepEqual(AGENT_TOOLS.filter(tool => tool.kind === 'write').map(tool => tool.name), ['create_memory_proposal', 'create_character_proposal', 'create_character', 'create_message_proposal', 'create_works_proposal', 'create_preset_proposal', 'remember', 'update_task_plan']);
  assert.equal(new Set(AGENT_TOOLS.map(tool => tool.name)).size, AGENT_TOOLS.length);
  for (const definition of toolDefinitions(AGENT_TOOLS)) {
    assert.equal(definition.function.parameters.type, 'object');
    assert.equal(definition.function.parameters.$schema, undefined);
  }
});

test('Agent 可以提议逐条修正来源，未批准时不改记忆，来源与依据分别保存', t => {
  const ctx = setup(t);
  const bytes = memoryBytes(ctx.db);
  const outcome = propose(ctx, proposal([
    item('update', { memory_id: 'm-bake', fields: { source_msg_ids: ['msg-a1', 'msg-a1'] } }),
  ]));

  assert.equal(outcome.parseError, undefined, outcome.parseError);
  assert.equal(outcome.result.ok, true, outcome.result.error);
  assert.equal(outcome.terminate, true);
  assert.equal(memoryBytes(ctx.db), bytes);
  const [stored] = storedItems(ctx.db, outcome.result.proposal_id);
  assert.deepEqual(stored.after, { source_msg_ids: ['msg-a1'] });
  assert.deepEqual(stored.evidence.message_ids, ['msg-a1']);
  assert.deepEqual(stored.before.memories[0].snapshot.source_msg_ids, ['msg-a1']);
  const definition = toolDefinitions([proposalTool])[0].function.parameters;
  assert.equal(definition.properties.items.items.properties.fields.properties.source_msg_ids.type, 'array');
});

test('来源修正拒绝不存在和跨角色消息，其他操作不接受来源字段', t => {
  const ctx = setup(t);
  const bytes = memoryBytes(ctx.db);
  for (const id of ['msg-missing', 'msg-b1']) {
    const outcome = propose(ctx, proposal([
      item('update', { memory_id: 'm-bake', fields: { source_msg_ids: [id] }, evidence }),
    ]));
    assert.equal(outcome.parseError, undefined, outcome.parseError);
    assert.equal(outcome.result.ok, false);
    assert.match(outcome.result.error, /来源消息不存在或不属于该角色/);
  }
  for (const entry of [
    item('create', { fields: { content: '新事实', category: '基础信息', source_msg_ids: ['msg-a1'] }, evidence }),
    item('repair_candidate', { candidate_id: 1, memories: [{ content: '补回事实', category: '基础信息', source_msg_ids: ['msg-a1'] }], evidence }),
  ]) {
    const outcome = propose(ctx, proposal([entry]));
    assert.equal(outcome.parseError, undefined, outcome.parseError);
    assert.equal(outcome.result.ok, false);
    assert.match(outcome.result.error, /source_msg_ids/);
  }
  assert.equal(proposalCount(ctx.db), 0);
  assert.equal(memoryBytes(ctx.db), bytes);
});

test('来源列表补全唯一前缀，清空需要依据，已经逐条标注的相同来源是无变化', t => {
  const ctx = setup(t);
  insertRow(ctx.db, 'messages', { id: 'source-12345678-full', conversation_id: 'conv-a', role: 'user', content: '我喜欢无糖乌龙茶', created_at: T0 });
  const outcome = propose(ctx, proposal([
    item('update', { memory_id: 'm-tea', fields: { source_msg_ids: ['source-12345678', 'source-12345678-full'] } }),
  ]));
  assert.equal(outcome.parseError, undefined, outcome.parseError);
  assert.equal(outcome.result.ok, true, outcome.result.error);
  assert.deepEqual(storedItems(ctx.db, outcome.result.proposal_id)[0].after.source_msg_ids, ['source-12345678-full']);

  const noEvidence = propose(ctx, proposal([item('update', { memory_id: 'm-bake', fields: { source_msg_ids: [] } })]));
  assert.equal(noEvidence.result.ok, false);
  assert.match(noEvidence.result.error, /缺少依据/);
  ctx.db.prepare("UPDATE memories SET metadata = ? WHERE id = 'm-bake'").run(JSON.stringify({ sourceAttribution: { granularity: 'message' } }));
  const noChange = propose(ctx, proposal([item('update', { memory_id: 'm-bake', fields: { source_msg_ids: ['msg-a1'] }, evidence })]));
  assert.equal(noChange.result.ok, false);
  assert.match(noChange.result.error, /没有实际改动/);
});

test('来源修改与卡片完整接收超过 SQLite 占位符数量的消息，不受依据参数条数限制', t => {
  const ctx = setup(t);
  const sourceIds = Array.from({ length: 32768 }, (_, index) => `source-many-${index}`);
  const insert = ctx.db.prepare('INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)');
  for (const id of sourceIds) insert.run(id, 'conv-a', 'user', '持续讨论同一读书计划', T0);
  const outcome = propose(ctx, proposal([
    item('update', { memory_id: 'm-bake', fields: { source_msg_ids: sourceIds } }),
  ]));
  assert.equal(outcome.parseError, undefined, outcome.parseError);
  assert.equal(outcome.result.ok, true, outcome.result.error);
  const [stored] = storedItems(ctx.db, outcome.result.proposal_id);
  assert.deepEqual(stored.after.source_msg_ids, sourceIds);
  assert.deepEqual(stored.evidence.message_ids, sourceIds);
  const view = getProposalView(ctx.db, outcome.result.proposal_id);
  assert.equal(view.evidence_messages.length, sourceIds.length);
  assert.deepEqual(view.items[0].after.source_msg_ids, sourceIds);
});

test('a valid proposal stores server-read before snapshots and leaves memories byte-identical', t => {
  const ctx = setup(t);
  const bytes = memoryBytes(ctx.db);

  const outcome = propose(ctx, proposal([
    item('create', { fields: { content: '  主人在学做蛋糕  ', category: '话题历史', tags: ['午饭', '甜点', '午餐'] }, evidence }),
    item('update', {
      memory_id: 'm-tea',
      // 模型伪造的「修改前」必须被忽略
      before: { content: '伪造的旧内容', importance: 0.1 },
      fields: { content: '主人喜欢喝无糖乌龙茶，偶尔喝奶茶', tags: ['茶', '饮品'], importance: 0.7 },
      evidence: { message_ids: ['msg-a2', 'msg-a2'], note: '主人自己说的' },
    }),
    item('retire', { memory_id: 'm-sweet', evidence: { message_ids: ['msg-a2'] } }),
    item('merge', { memory_ids: ['m-cat1', 'm-cat2'], fields: { content: '主人养了一只橘猫', tags: ['宠物'] }, evidence }),
    item('archive', { memory_ids: ['m-walk1', 'm-walk2'], fields: { content: '和主人散过几次步' }, evidence: { message_ids: [], note: NO_EVIDENCE_NOTE } }),
    item('discard_candidate', { candidate_id: 1 }),
    item('report_conflict', { memory_ids: ['m-sweet', 'm-bake'], evidence: { message_ids: ['msg-a1', 'msg-a2'] } }),
  ]));

  assert.equal(outcome.result.ok, true, outcome.result.error);
  assert.equal(outcome.terminate, true);
  assert.equal(outcome.result.pending_items, 6);
  assert.equal(outcome.result.reported_conflicts, 1);
  assert.equal(memoryBytes(ctx.db), bytes);

  const stored = ctx.db.prepare('SELECT * FROM agent_proposals WHERE id = ?').get(outcome.result.proposal_id);
  assert.equal(stored.status, 'pending');
  assert.equal(stored.session_id, ctx.sessionId);
  assert.equal(stored.character_id, 'char-a');
  assert.equal(stored.decided_at, null);

  const items = storedItems(ctx.db, stored.id);
  assert.deepEqual(items.map(row => [row.seq, row.op, row.state]), [
    [1, 'create', 'pending'],
    [2, 'update', 'pending'],
    [3, 'retire', 'pending'],
    [4, 'merge', 'pending'],
    [5, 'archive', 'pending'],
    [6, 'discard_candidate', 'pending'],
    [7, 'report_conflict', 'reported'],
  ]);

  const [create, update, retire, merge, archive, discard, conflict] = items;
  assert.equal(create.before, null);
  assert.deepEqual(create.after, { content: '主人在学做蛋糕', category: '话题历史', tags: ['午餐', '甜点'] });

  assert.equal(update.before_json.includes('伪造'), false);
  assert.equal(update.before.memories[0].id, 'm-tea');
  assert.equal(update.before.memories[0].snapshot.content, '主人喜欢喝无糖乌龙茶');
  assert.equal(update.before.memories[0].snapshot.importance, 0.5);
  assert.deepEqual(update.before.memories[0].snapshot.source_msg_ids, ['msg-a1']);
  assert.equal('usage_count' in update.before.memories[0].snapshot, false);
  // 只记录真正变化的字段：标签只是换了顺序，不算改动
  assert.deepEqual(update.after, { content: '主人喜欢喝无糖乌龙茶，偶尔喝奶茶', importance: 0.7 });
  assert.deepEqual(update.evidence, { message_ids: ['msg-a2'], note: '主人自己说的' });

  assert.deepEqual(retire.after, { status: 'superseded' });
  assert.deepEqual(merge.before.memories.map(target => target.id), ['m-cat1', 'm-cat2']);
  assert.deepEqual(archive.evidence, { message_ids: [], note: NO_EVIDENCE_NOTE });
  assert.equal(discard.before.candidate.id, 1);
  assert.equal(discard.before.candidate.status, 'repairable');
  assert.deepEqual(discard.after, { status: 'discarded' });
  assert.deepEqual(conflict.before.memories.map(target => target.id), ['m-sweet', 'm-bake']);
  assert.equal(conflict.after, null);
  for (const row of items) assert.equal(row.reason, '测试理由');
});

test('illegal proposals are rejected with a reason and store nothing', async t => {
  const cases = [
    ['target missing', proposal([item('update', { memory_id: 'm-none', fields: { importance: 0.9 } })]), /m-none 不存在或不属于该角色/],
    ['target of another character', proposal([item('retire', { memory_id: 'm-other', evidence })]), /m-other 不存在或不属于该角色/],
    ['unknown character', proposal([item('retire', { memory_id: 'm-tea', evidence })], { character_id: 'char-x' }), /角色 char-x 不存在/],
    ['no actual change', proposal([item('update', { memory_id: 'm-tea', fields: { content: '主人喜欢喝无糖乌龙茶' }, evidence })]), /没有实际改动/],
    ['tags only reordered', proposal([item('update', { memory_id: 'm-tea', fields: { tags: ['茶', '饮品'] } })]), /没有实际改动/],
    ['create duplicates an active memory', proposal([item('create', { fields: { content: '主人不爱吃甜', category: '偏好习惯' }, evidence })]), /已有内容相同的 active 记忆 m-sweet/],
    ['blank reason', proposal([item('retire', { memory_id: 'm-tea', reason: '   ', evidence })]), /缺少理由/],
    ['blank summary', proposal([item('retire', { memory_id: 'm-tea', evidence })], { summary: '  ' }), /缺少提案概述/],
    ['update a superseded memory', proposal([item('update', { memory_id: 'm-old', fields: { importance: 0.9 } })]), /m-old 当前状态为 superseded/],
    ['retire a superseded memory', proposal([item('retire', { memory_id: 'm-old', evidence })]), /m-old 当前状态为 superseded/],
    ['merge a pinned memory', proposal([item('merge', { memory_ids: ['m-pinned', 'm-tea'], fields: { content: '合并' }, evidence })]), /m-pinned 已钉选/],
    ['merge an inactive memory', proposal([item('merge', { memory_ids: ['m-old', 'm-tea'], fields: { content: '合并' }, evidence })]), /m-old 不是 active/],
    ['merge an earlier merge result', proposal([item('merge', { memory_ids: ['m-merged', 'm-cat1'], fields: { content: '合并' }, evidence })]), /m-merged 已参与过合并或归档/],
    ['merge a single memory', proposal([item('merge', { memory_ids: ['m-cat1'], fields: { content: '合并' }, evidence })]), /至少需要 2 条/],
    ['merge repeats an id', proposal([item('merge', { memory_ids: ['m-cat1', 'm-cat1', 'm-cat2'], fields: { content: '合并' }, evidence })]), /memory_ids 有重复/],
    ['merge without content', proposal([item('merge', { memory_ids: ['m-cat1', 'm-cat2'], evidence })]), /merge 需要 fields.content/],
    ['archive a summary', proposal([item('archive', { memory_ids: ['m-summary'], fields: { content: '摘要' }, evidence })]), /m-summary 已是归档摘要/],
    ['archive with extra fields', proposal([item('archive', { memory_ids: ['m-walk1'], fields: { content: '摘要', category: '四季日常' }, evidence })]), /fields 不能包含：category/],
    ['conflict with one memory', proposal([item('report_conflict', { memory_ids: ['m-sweet'], evidence })]), /至少需要 2 条/],
    ['conflict across characters', proposal([item('report_conflict', { memory_ids: ['m-sweet', 'm-other'], evidence })]), /m-other/],
    ['retire with fields', proposal([item('retire', { memory_id: 'm-tea', fields: { importance: 0.1 }, evidence })]), /retire 不使用 fields/],
    ['update without target', proposal([item('update', { fields: { importance: 0.9 } })]), /update 需要 memory_id/],
    ['create with a target', proposal([item('create', { memory_id: 'm-tea', fields: { content: '新的', category: '话题历史' }, evidence })]), /create 不使用 memory_id/],
    ['create without category', proposal([item('create', { fields: { content: '新的' }, evidence })]), /create 需要 fields.category/],
    ['create with blank content', proposal([item('create', { fields: { content: '   ', category: '话题历史' }, evidence })]), /正文不能为空/],
    ['discard a non-repairable candidate', proposal([item('discard_candidate', { candidate_id: 2 })]), /当前状态为 discarded/],
    ['discard another character\'s candidate', proposal([item('discard_candidate', { candidate_id: 3 })]), /待修复记录 3 不存在或不属于该角色/],
    ['two items touch one memory', proposal([
      item('update', { memory_id: 'm-tea', fields: { importance: 0.9 } }),
      item('retire', { memory_id: 'm-tea', evidence }),
    ]), /第 2 项（retire）：记忆 m-tea 已在第 1 项中处理/],
    ['merge and archive overlap', proposal([
      item('merge', { memory_ids: ['m-cat1', 'm-cat2'], fields: { content: '合并' }, evidence }),
      item('archive', { memory_ids: ['m-cat2', 'm-walk1'], fields: { content: '摘要' }, evidence }),
    ]), /记忆 m-cat2 已在第 1 项中处理/],
  ];

  for (const [name, args, expected] of cases) {
    await t.test(name, t2 => {
      const ctx = setup(t2);
      const bytes = memoryBytes(ctx.db);
      const outcome = propose(ctx, args);
      assert.equal(outcome.parseError, undefined, outcome.parseError);
      assert.equal(outcome.result.ok, false);
      assert.match(outcome.result.error, /^提案未创建：/);
      assert.match(outcome.result.error, expected);
      assert.ok(!outcome.terminate);
      assert.equal(proposalCount(ctx.db), 0);
      assert.equal(memoryBytes(ctx.db), bytes);
    });
  }
});

test('one bad item rejects the whole proposal and every problem is listed', t => {
  const ctx = setup(t);
  const outcome = propose(ctx, proposal([
    item('retire', { memory_id: 'm-tea', evidence }),
    item('update', { memory_id: 'm-none', fields: { importance: 0.9 } }),
    item('retire', { memory_id: 'm-sweet' }),
  ]));
  assert.equal(outcome.result.ok, false);
  assert.doesNotMatch(outcome.result.error, /第 1 项/);
  assert.match(outcome.result.error, /第 2 项（update）：记忆 m-none 不存在/);
  assert.match(outcome.result.error, /第 3 项（retire）：缺少依据/);
  assert.equal(proposalCount(ctx.db), 0);
});

test('schema rejects invalid categories, oversized content, unknown fields and bad confidence', t => {
  const ctx = setup(t);
  const cases = [
    [item('create', { fields: { content: '新的', category: '乱写的分类' }, evidence }), /category/],
    [item('create', { fields: { content: '长'.repeat(MAX_MEMORY_CONTENT + 1), category: '话题历史' }, evidence }), new RegExp(`正文不能超过 ${MAX_MEMORY_CONTENT} 字`)],
    [item('update', { memory_id: 'm-tea', fields: { status: 'archived' } }), /status/],
    [item('update', { memory_id: 'm-tea', fields: { metadata: { a: 1 } } }), /metadata/],
    [item('retire', { memory_id: 'm-tea', evidence, confidence: 1.5 }), /confidence/],
    [{ op: 'retire', memory_id: 'm-tea', evidence, confidence: 0.5 }, /reason/],
  ];
  for (const [bad, expected] of cases) {
    const outcome = propose(ctx, proposal([bad]));
    assert.ok(outcome.parseError, `expected schema rejection for ${JSON.stringify(bad).slice(0, 80)}`);
    assert.match(outcome.parseError, expected);
  }
  assert.equal(proposalCount(ctx.db), 0);
});

test('evidence: content, retire, merge, archive and conflicts need message ids or the explicit no-evidence note', async t => {
  const missingEvidence = [
    item('create', { fields: { content: '新的记忆', category: '话题历史' } }),
    item('create', { fields: { content: '新的记忆', category: '话题历史' }, evidence: { message_ids: [], note: '我觉得是这样' } }),
    item('update', { memory_id: 'm-tea', fields: { content: '改过的正文' } }),
    item('retire', { memory_id: 'm-tea' }),
    item('merge', { memory_ids: ['m-cat1', 'm-cat2'], fields: { content: '合并' } }),
    item('archive', { memory_ids: ['m-walk1', 'm-walk2'], fields: { content: '摘要' } }),
    item('report_conflict', { memory_ids: ['m-sweet', 'm-bake'] }),
  ];
  for (const bad of missingEvidence) {
    await t.test(`${bad.op} without evidence`, t2 => {
      const ctx = setup(t2);
      const outcome = propose(ctx, proposal([bad]));
      assert.equal(outcome.result.ok, false);
      assert.match(outcome.result.error, /缺少依据/);
      assert.equal(proposalCount(ctx.db), 0);
    });
  }

  await t.test('message ids must exist in this character\'s conversations', t2 => {
    const ctx = setup(t2);
    for (const ids of [['msg-b1'], ['msg-a1', 'msg-none']]) {
      const outcome = propose(ctx, proposal([item('retire', { memory_id: 'm-tea', evidence: { message_ids: ids } })]));
      assert.equal(outcome.result.ok, false);
      assert.match(outcome.result.error, new RegExp(`依据消息不存在或不属于该角色的对话：${ids.at(-1)}`));
    }
    assert.equal(proposalCount(ctx.db), 0);
  });

  await t.test('changes that do not touch content need no evidence', t2 => {
    const ctx = setup(t2);
    const outcome = propose(ctx, proposal([
      item('update', { memory_id: 'm-tea', fields: { importance: 0.9, pinned: true } }),
      item('discard_candidate', { candidate_id: 1 }),
    ]));
    assert.equal(outcome.result.ok, true, outcome.result.error);
    const items = storedItems(ctx.db, outcome.result.proposal_id);
    assert.deepEqual(items.map(row => row.evidence), [{ message_ids: [] }, { message_ids: [] }]);
  });

  await t.test('the explicit no-evidence note is accepted and kept for the card', t2 => {
    const ctx = setup(t2);
    const outcome = propose(ctx, proposal([
      item('retire', { memory_id: 'm-tea', evidence: { message_ids: [], note: ` ${NO_EVIDENCE_NOTE} ` } }),
    ]));
    assert.equal(outcome.result.ok, true, outcome.result.error);
    assert.deepEqual(storedItems(ctx.db, outcome.result.proposal_id)[0].evidence, { message_ids: [], note: NO_EVIDENCE_NOTE });
  });
});

test('fidelity: source notes in new content are rejected unless the source already had them', async t => {
  const rejected = [
    ['archive', item('archive', { memory_ids: ['m-walk1', 'm-walk2'], fields: { content: '和主人散步（早期记录，无具体日期）：河边、公园。' }, evidence }), /第 1 项（archive）：正文含来源说明「早期记录」「无具体日期」/],
    ['merge', item('merge', { memory_ids: ['m-cat1', 'm-cat2'], fields: { content: '主人养了一只橘猫（批量导入条目，无原文来源可核）' }, evidence }), /正文含来源说明「批量导入」/],
    ['update', item('update', { memory_id: 'm-tea', fields: { content: '主人喜欢喝无糖乌龙茶（无原文依据）' }, evidence }), /正文含来源说明「无原文依据」/],
    ['create', item('create', { fields: { content: '主人喜欢栗子蛋糕（早期记录）', category: '偏好习惯' }, evidence }), /正文含来源说明「早期记录」/],
  ];
  for (const [name, bad, expected] of rejected) {
    await t.test(name, t2 => {
      const ctx = setup(t2);
      const outcome = propose(ctx, proposal([bad]));
      assert.equal(outcome.result.ok, false);
      assert.match(outcome.result.error, expected);
      assert.match(outcome.result.error, /写进 reason 或 evidence\.note/);
      assert.equal(proposalCount(ctx.db), 0);
    });
  }

  await t.test('a phrase that was already in the source text is kept', t2 => {
    const ctx = setup(t2);
    addMemory(ctx.db, 'm-diary', '主人翻看早期记录时笑了');
    const outcome = propose(ctx, proposal([
      item('update', { memory_id: 'm-diary', fields: { content: '主人翻看早期记录时笑了，说想重温那段日子' }, evidence }),
    ]));
    assert.equal(outcome.result.ok, true, outcome.result.error);
  });
});

test('fidelity: dropped quotes and new rare characters are created but flagged for the model', t => {
  const ctx = setup(t);
  addMemory(ctx.db, 'm-night1', '主人睡前向我撒娇，说「晚安，明天见。」');
  addMemory(ctx.db, 'm-night2', '主人睡前说“做个好梦”，问我是否满足');
  const outcome = propose(ctx, proposal([
    item('archive', { memory_ids: ['m-night1', 'm-night2'], fields: { content: '主人睡前会撒嬻，用「晚安」开头祝我好梦，问我是否满足。' }, evidence }),
    item('merge', { memory_ids: ['m-cat1', 'm-cat2'], fields: { content: '主人养了一只橘猫，家里有只橘色的猫' }, evidence }),
  ]));
  assert.equal(outcome.result.ok, true, outcome.result.error);
  assert.equal(outcome.terminate, true);
  assert.deepEqual(outcome.result.warnings, [
    '第 1 项：正文没有逐字保留来源里的原话：「晚安，明天见」「做个好梦」；正文出现来源里没有的生僻字：嬻，请核对是不是错字。卡片已标出并默认不勾选',
  ]);

  const kept = propose(ctx, proposal([
    item('archive', { memory_ids: ['m-walk1', 'm-walk2'], fields: { content: '和主人在河边、公园散步' }, evidence }),
  ]));
  assert.equal(kept.result.ok, true, kept.result.error);
  assert.equal(kept.result.warnings, undefined);
});

test('fidelity: an update that drops most of the text is created but flagged', t => {
  const ctx = setup(t);
  addMemory(ctx.db, 'm-summary-long', `【学业】三月答辩。${'【兴趣】喜欢读小说和看电影。'.repeat(6)}`);
  const outcome = propose(ctx, proposal([
    item('update', { memory_id: 'm-summary-long', fields: { content: '【学业】四月答辩。' }, evidence }),
  ]));
  assert.equal(outcome.result.ok, true, outcome.result.error);
  assert.deepEqual(outcome.result.warnings, ['第 1 项：正文比原文短了 90%（93 → 9 字），请核对是否删掉了内容。卡片已标出并默认不勾选']);
});

test('a conflict and the suggested retirement of its old memory fit in one proposal', t => {
  const ctx = setup(t);
  const outcome = propose(ctx, proposal([
    item('report_conflict', { memory_ids: ['m-sweet', 'm-bake'], evidence: { message_ids: ['msg-a2'] } }),
    item('retire', { memory_id: 'm-sweet', evidence: { message_ids: ['msg-a2'] } }),
  ]));
  assert.equal(outcome.result.ok, true, outcome.result.error);
  assert.equal(outcome.terminate, true, 'the suggested retirement waits for the owner');
  assert.deepEqual(storedItems(ctx.db, outcome.result.proposal_id).map(row => [row.op, row.state]), [['report_conflict', 'reported'], ['retire', 'pending']]);
});

test('ids: unique prefixes of at least 8 characters resolve to full ids; ambiguous ones list candidates', async t => {
  const longIds = (ctx) => {
    addMemory(ctx.db, 'abcd1234-5678-90ef-aaaa-000000000001', '主人周末去爬山');
    addMemory(ctx.db, 'abcd1234-5678-90ef-aaaa-000000000002', '主人周末去海边');
    addMemory(ctx.db, 'feed5678-aaaa-bbbb-cccc-000000000003', '主人喜欢栗子蛋糕');
    insertRow(ctx.db, 'messages', { id: 'msgx1234-0001', conversation_id: 'conv-a', role: 'user', content: '我现在不爬山了', created_at: T0 });
  };

  await t.test('unique prefixes are stored as full ids', t2 => {
    const ctx = setup(t2);
    longIds(ctx);
    const outcome = propose(ctx, proposal([
      item('retire', { memory_id: 'feed5678-aaaa', evidence: { message_ids: ['msgx1234'] } }),
      item('report_conflict', { memory_ids: ['abcd1234-5678-90ef-aaaa-000000000001', 'm-sweet'], evidence: { message_ids: ['msgx1234-0001'] } }),
    ]));
    assert.equal(outcome.result.ok, true, outcome.result.error);
    const [retire, conflict] = storedItems(ctx.db, outcome.result.proposal_id);
    assert.equal(retire.before.memories[0].id, 'feed5678-aaaa-bbbb-cccc-000000000003');
    assert.deepEqual(retire.evidence.message_ids, ['msgx1234-0001']);
    assert.deepEqual(conflict.before.memories.map(memory => memory.id), ['abcd1234-5678-90ef-aaaa-000000000001', 'm-sweet']);
  });

  await t.test('ambiguous, too short or glob prefixes are not guessed', t2 => {
    const ctx = setup(t2);
    longIds(ctx);
    const ambiguous = propose(ctx, proposal([item('retire', { memory_id: 'abcd1234-5678', evidence })]));
    assert.equal(ambiguous.result.ok, false);
    assert.match(ambiguous.result.error, /记忆 ID abcd1234-5678 对应多条：abcd1234-5678-90ef-aaaa-000000000001、abcd1234-5678-90ef-aaaa-000000000002，请写完整 ID/);
    assert.doesNotMatch(ambiguous.result.error, /不存在/, 'an ambiguous id is reported once, not also as missing');
    const short = propose(ctx, proposal([item('retire', { memory_id: 'feed567', evidence })]));
    assert.match(short.result.error, /记忆 feed567 不存在或不属于该角色/);
    const glob = propose(ctx, proposal([item('retire', { memory_id: 'feed5678*', evidence })]));
    assert.match(glob.result.error, /记忆 feed5678\* 不存在或不属于该角色/);
    const otherCharacter = propose(ctx, proposal([item('retire', { memory_id: 'm-tea', evidence: { message_ids: ['msg-b1-prefix'] } })]));
    assert.match(otherCharacter.result.error, /依据消息不存在或不属于该角色的对话：msg-b1-prefix/);
    assert.equal(proposalCount(ctx.db), 0);
  });
});

test('evidence: allowed fields are listed, the no-evidence note may explain itself, and owner quotes count', async t => {
  await t.test('extra fields name what is allowed', t2 => {
    const ctx = setup(t2);
    const outcome = propose(ctx, proposal([item('archive', { memory_ids: ['m-walk1'], fields: { content: '摘要', tags: ['散步'] }, evidence })]));
    assert.match(outcome.result.error, /archive 的 fields 不能包含：tags（允许：content）/);
  });

  await t.test('a note that starts with the no-evidence phrase is accepted as is', t2 => {
    const ctx = setup(t2);
    const note = `${NO_EVIDENCE_NOTE}（这批条目没有来源消息）`;
    const outcome = propose(ctx, proposal([item('retire', { memory_id: 'm-tea', evidence: { message_ids: [], note } })]));
    assert.equal(outcome.result.ok, true, outcome.result.error);
    assert.deepEqual(storedItems(ctx.db, outcome.result.proposal_id)[0].evidence, { message_ids: [], note });
  });

  await t.test('a quote of the owner from this session is evidence', t2 => {
    const ctx = setup(t2);
    appendAgentMessage(ctx.db, ctx.sessionId, { role: 'user', content: '答辩应该是 27 号，不是 31 号' }, now());
    appendAgentMessage(ctx.db, ctx.sessionId, { role: 'assistant', content: '好的，我记下了：答辩是 4 月 27 日' }, now());
    const ok = propose(ctx, proposal([
      item('update', { memory_id: 'm-tea', fields: { content: '主人喜欢喝无糖乌龙茶，答辩在 27 号' }, evidence: { message_ids: [], owner_quote: ' 答辩应该是27号 ' } }),
    ]));
    assert.equal(ok.result.ok, true, ok.result.error);
    assert.deepEqual(storedItems(ctx.db, ok.result.proposal_id)[0].evidence, { message_ids: [], owner_quote: '答辩应该是27号' });

    for (const [quote, why] of [['答辩是 4 月 27 日', 'the assistant said it, not the owner'], ['27号', 'too short to mean anything'], ['答辩应该是28号', 'not what the owner said']]) {
      const bad = propose(ctx, proposal([item('retire', { memory_id: 'm-sweet', evidence: { message_ids: [], owner_quote: quote } })]));
      assert.equal(bad.result.ok, false, why);
      assert.match(bad.result.error, /owner_quote 要逐字摘自本会话里主人发的消息/, why);
    }
  });

  await t.test('owner quotes need a session', t2 => {
    const ctx = setup(t2);
    appendAgentMessage(ctx.db, ctx.sessionId, { role: 'user', content: '这条可以退场了' }, now());
    const outcome = propose({ ...ctx, sessionId: null }, proposal([item('retire', { memory_id: 'm-tea', evidence: { message_ids: [], owner_quote: '这条可以退场了' } })]));
    assert.equal(outcome.result.ok, false);
    assert.match(outcome.result.error, /owner_quote/);
  });
});

/** 假上游：按顺序返回预设结果，并记录每次请求体。 */
function scripted(steps) {
  const requests = [];
  const complete = async (_settings, body) => {
    requests.push(JSON.parse(JSON.stringify(body)));
    const step = steps[requests.length - 1];
    if (!step) throw new Error(`unexpected request #${requests.length}`);
    return { text: '', toolCalls: [], ...step };
  };
  return { complete, requests };
}

function proposalCall(id, args) {
  return { id, name: 'create_memory_proposal', arguments: JSON.stringify(args) };
}

test('loop: an executable proposal ends the turn without touching memories', async t => {
  const ctx = setup(t);
  const bytes = memoryBytes(ctx.db);
  const { complete, requests } = scripted([
    { text: '我整理好了，请看卡片。', toolCalls: [proposalCall('p1', proposal([item('retire', { memory_id: 'm-sweet', evidence })]))] },
  ]);
  const result = await runAgentTurn({
    db: ctx.db, sessionId: ctx.sessionId, userContent: '帮我整理一下', tools: AGENT_TOOLS, settings: SETTINGS, complete, now,
  });
  assert.deepEqual(result, { status: 'terminated', rounds: 1 });
  assert.equal(requests.length, 1);
  assert.ok(requests[0].tools.some(tool => tool.function.name === 'create_memory_proposal'));
  assert.equal(memoryBytes(ctx.db), bytes);

  const toolRow = listAgentMessages(ctx.db, ctx.sessionId).find(row => row.role === 'tool');
  const toolResult = JSON.parse(toolRow.content);
  assert.equal(toolResult.ok, true);
  assert.equal(toolResult.pending_items, 1);
  assert.equal(ctx.db.prepare('SELECT status FROM agent_proposals WHERE id = ?').get(toolResult.proposal_id).status, 'pending');
});

test('loop: a conflict-only proposal is recorded as findings and the turn continues', async t => {
  const ctx = setup(t);
  const bytes = memoryBytes(ctx.db);
  const { complete, requests } = scripted([
    { toolCalls: [proposalCall('p1', proposal([item('report_conflict', { memory_ids: ['m-sweet', 'm-bake'], evidence })]))] },
    { text: '发现一处矛盾，已经记录。' },
  ]);
  const result = await runAgentTurn({
    db: ctx.db, sessionId: ctx.sessionId, userContent: '有没有矛盾', tools: AGENT_TOOLS, settings: SETTINGS, complete, now,
  });
  assert.deepEqual(result, { status: 'done', rounds: 2 });
  assert.equal(requests.length, 2);
  assert.equal(memoryBytes(ctx.db), bytes);

  const stored = ctx.db.prepare('SELECT * FROM agent_proposals').all();
  assert.equal(stored.length, 1);
  // 只有发现、没有可决定的项：直接记为 decided，矛盾项是 reported 而不是 pending，不会进入批准
  assert.equal(stored[0].status, 'decided');
  assert.ok(stored[0].decided_at);
  assert.deepEqual(storedItems(ctx.db, stored[0].id).map(row => row.state), ['reported']);
});

test('loop: an invalid proposal returns the reasons and the model can retry in the same turn', async t => {
  const ctx = setup(t);
  const { complete, requests } = scripted([
    { toolCalls: [proposalCall('p1', proposal([item('retire', { memory_id: 'm-old', evidence })]))] },
    { toolCalls: [proposalCall('p2', proposal([item('retire', { memory_id: 'm-sweet', evidence })]))] },
  ]);
  const result = await runAgentTurn({
    db: ctx.db, sessionId: ctx.sessionId, userContent: '整理', tools: AGENT_TOOLS, settings: SETTINGS, complete, now,
  });
  assert.deepEqual(result, { status: 'terminated', rounds: 2 });
  const retryContext = requests[1].messages.at(-1);
  assert.equal(retryContext.role, 'tool');
  assert.match(retryContext.content, /提案未创建：[\s\S]*m-old 当前状态为 superseded/);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM agent_proposals').get().n, 1);
});

test('update accepts archived and summarized memories while retire, merge, archive and other statuses stay restricted', t => {
  const ctx = setup(t);
  addMemory(ctx.db, 'm-arch', '用户在公园散步', {
    status: 'archived',
    metadata: { archiveBatchId: 'a1', summarizedBy: 'm-summary', previousStatus: 'active' },
  });
  addMemory(ctx.db, 'm-summ', '用户约定下个月去海边', {
    status: 'summarized',
    pinned: true,
    metadata: { archiveBatchId: 'a1', summarizedBy: 'm-summary', previousStatus: 'active' },
  });
  addMemory(ctx.db, 'm-conf', '冲突记忆', { status: 'conflict' });

  const ok = propose(ctx, proposal([
    item('update', { memory_id: 'm-arch', fields: { content: '你在公园散步' }, evidence }),
    item('update', { memory_id: 'm-summ', fields: { content: '你约定下个月去海边' }, evidence }),
  ]));
  assert.equal(ok.result.ok, true, ok.result.error);
  const items = storedItems(ctx.db, ok.result.proposal_id);
  assert.equal(items[0].before.memories[0].snapshot.status, 'archived');
  assert.equal(items[1].before.memories[0].snapshot.status, 'summarized');
  assert.deepEqual(items[0].after, { content: '你在公园散步' });
  assert.deepEqual(items[1].after, { content: '你约定下个月去海边' });

  for (const [bad, pattern] of [
    [item('update', { memory_id: 'm-conf', fields: { content: '改冲突记忆' }, evidence }), /m-conf 当前状态为 conflict/],
    [item('retire', { memory_id: 'm-arch', evidence }), /m-arch 当前状态为 archived，只能处理 active 记忆/],
    [item('retire', { memory_id: 'm-summ', evidence }), /m-summ 当前状态为 summarized，只能处理 active 记忆/],
    [item('merge', { memory_ids: ['m-arch', 'm-tea'], fields: { content: '合并' }, evidence }), /m-arch 不是 active/],
    [item('archive', { memory_ids: ['m-arch'], fields: { content: '摘要' }, evidence }), /m-arch 不是 active/],
  ]) {
    const rejected = propose(ctx, proposal([bad]));
    assert.equal(rejected.result.ok, false);
    assert.match(rejected.result.error, pattern);
  }
});

test('listProposalViews: 批量水合保持 O(1) 预处理查询数，不随分页大小线性增长', t => {
  const ctx = setup(t);
  const { db } = ctx;

  for (let i = 0; i < 50; i++) {
    const msgId = `batch-msg-${i}`;
    insertRow(db, 'messages', {
      id: msgId,
      conversation_id: 'conv-a',
      role: 'user',
      content: `批量测试消息 ${i}`,
      created_at: `2026-10-01T00:00:${String(i).padStart(2, '0')}.000Z`,
    });
    const proposalId = Number(db.prepare(`
      INSERT INTO agent_proposals (session_id, character_id, summary, status, created_at)
      VALUES (NULL, ?, ?, 'pending', ?)
    `).run('char-a', `批量提案 ${i}`, T0).lastInsertRowid);
    insertRow(db, 'agent_proposal_items', {
      proposal_id: proposalId,
      seq: 1,
      op: 'create',
      reason: '批量水合回归测试',
      evidence_json: JSON.stringify({ message_ids: [msgId] }),
      confidence: 0.9,
      before_json: JSON.stringify({ memories: [] }),
      after_json: JSON.stringify({ content: `事实 ${i}`, category: '基础信息' }),
      state: 'pending',
    });
  }

  const countPreparedQueries = fn => {
    let count = 0;
    const origPrepare = db.prepare.bind(db);
    db.prepare = function patchedPrepare(...args) {
      count++;
      return origPrepare(...args);
    };
    try {
      const value = fn();
      return { count, value };
    } finally {
      db.prepare = origPrepare;
    }
  };

  const smallPage = countPreparedQueries(() => listProposalViews(db, null, 5, 0));
  const fullPage = countPreparedQueries(() => listProposalViews(db, null, 50, 0));

  assert.equal(smallPage.value.proposals.length, 5);
  assert.equal(smallPage.value.has_more, true);
  assert.equal(fullPage.value.proposals.length, 50);
  assert.equal(fullPage.value.has_more, false);
  assert.ok(fullPage.count <= 10, `expected <= 10 prepared queries, got ${fullPage.count}`);
  assert.equal(
    fullPage.count,
    smallPage.count,
    `prepared query count should stay constant across page sizes (5 -> ${smallPage.count}, 50 -> ${fullPage.count})`,
  );
  for (const view of fullPage.value.proposals) {
    assert.equal(view.items.length, 1);
    assert.equal(view.evidence_messages.length, 1);
  }
});

test('listProposalViews: 角色筛选通过表达式索引查 character_creation，不扫描 agent_proposal_items', t => {
  const ctx = setup(t);
  const { db } = ctx;

  const createdPropId = Number(db.prepare(`
    INSERT INTO agent_proposals (session_id, character_id, summary, status, created_at)
    VALUES (NULL, NULL, '新建角色星野', 'decided', ?)
  `).run(T0).lastInsertRowid);
  insertRow(db, 'agent_proposal_items', {
    proposal_id: createdPropId,
    seq: 1,
    op: 'create',
    reason: '新建角色',
    evidence_json: JSON.stringify({ message_ids: [] }),
    confidence: 0.9,
    before_json: JSON.stringify({ character_creation: { id: 'char-a' } }),
    after_json: JSON.stringify({ name: '星野' }),
    state: 'applied',
  });

  const directPropId = Number(db.prepare(`
    INSERT INTO agent_proposals (session_id, character_id, summary, status, created_at)
    VALUES (NULL, 'char-a', '星野记忆提案', 'pending', ?)
  `).run(T0).lastInsertRowid);
  insertRow(db, 'agent_proposal_items', {
    proposal_id: directPropId,
    seq: 1,
    op: 'create',
    reason: '记录事实',
    evidence_json: JSON.stringify({ message_ids: ['msg-a1'] }),
    confidence: 0.9,
    before_json: JSON.stringify({ memories: [] }),
    after_json: JSON.stringify({ content: '测试', category: '基础信息' }),
    state: 'pending',
  });

  const plan = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT id, session_id, character_id, summary, status, created_at, decided_at FROM agent_proposals
    WHERE character_id = ? OR id IN (
      SELECT proposal_id FROM agent_proposal_items WHERE json_extract(before_json, '$.character_creation.id') = ?
    )
    ORDER BY id DESC LIMIT ? OFFSET ?
  `).all('char-a', 'char-a', 21, 0);

  const details = plan.map(row => row.detail);
  assert.ok(
    details.some(detail => /SEARCH agent_proposal_items USING (?:COVERING )?INDEX idx_agent_proposal_items_character_creation/.test(detail)),
    `expected index search on agent_proposal_items, got:\n${details.join('\n')}`,
  );
  assert.ok(
    !details.some(detail => /^SCAN agent_proposal_items\b/.test(detail)),
    `unexpected full table scan on agent_proposal_items:\n${details.join('\n')}`,
  );

  const filtered = listProposalViews(db, 'char-a', 20, 0);
  assert.deepEqual(filtered.proposals.map(p => p.id), [directPropId, createdPropId]);
});

test('listProposalViews: 混合角色页严格隔离依据消息、依据记忆链与候选任务，且与 getProposalView 完全一致', t => {
  const ctx = setup(t);
  const { db } = ctx;

  // 8 跳合并/归档链（第 8 跳已退场 → 原始记忆应标为 no_longer_true）
  addMemory(db, 'chain-0', '链起点', { status: 'archived', metadata: { summarizedBy: 'chain-1' } });
  for (let hop = 1; hop <= 7; hop++) {
    addMemory(db, `chain-${hop}`, `链节点 ${hop}`, {
      status: 'superseded',
      metadata: { mergedInto: `chain-${hop + 1}` },
    });
  }
  addMemory(db, 'chain-8', '链终点已退场', { status: 'superseded', metadata: { retiredByProposalItem: 99 } });

  // 9 跳链超过 MAX_MEMORY_CHAIN_DEPTH(8) 截断，不应标为 no_longer_true
  addMemory(db, 'deep-0', '深链起点', { status: 'archived', metadata: { summarizedBy: 'deep-1' } });
  for (let hop = 1; hop <= 8; hop++) {
    addMemory(db, `deep-${hop}`, `深链节点 ${hop}`, {
      status: 'superseded',
      metadata: { mergedInto: `deep-${hop + 1}` },
    });
  }
  addMemory(db, 'deep-9', '第9跳已退场', { status: 'superseded', metadata: { retiredByProposalItem: 99 } });

  // 成环链不死循环，且不算 no_longer_true
  addMemory(db, 'loop-a', '环A', { status: 'superseded', metadata: { mergedInto: 'loop-b' } });
  addMemory(db, 'loop-b', '环B', { status: 'superseded', metadata: { mergedInto: 'loop-a' } });

  // 候选原任务：11 属于 char-a，13 属于 char-b
  insertRow(db, 'memory_tasks', {
    id: 11, character_id: 'char-a', conversation_id: 'conv-a', status: 'done',
    result_committed: 1, result_insert_count: 2, created_at: T0, updated_at: T0,
  });
  insertRow(db, 'memory_tasks', {
    id: 13, character_id: 'char-b', conversation_id: 'conv-b', status: 'failed',
    result_committed: 0, result_insert_count: 0, created_at: T0, updated_at: T0,
  });

  // 提案 1（char-a）：引用本角色与跨角色消息/记忆 + 本角色候选任务 + task_id=null 候选任务 + 跨角色 task_id=13
  const propA = Number(db.prepare(`
    INSERT INTO agent_proposals (session_id, character_id, summary, status, created_at)
    VALUES (NULL, 'char-a', '角色A混合提案', 'pending', ?)
  `).run(T0).lastInsertRowid);
  insertRow(db, 'agent_proposal_items', {
    proposal_id: propA,
    seq: 1,
    op: 'repair_candidate',
    reason: '补回候选',
    evidence_json: JSON.stringify({
      message_ids: ['msg-a2', 'msg-a1', 'msg-b1'],
      memory_ids: ['chain-0', 'deep-0', 'loop-a', 'm-other'],
    }),
    confidence: 0.8,
    before_json: JSON.stringify({
      candidate: { id: 1, status: 'repairable', task_id: 11, conversation_id: 'conv-a', error_reason: 'parse_failed', task: null, task_succeeded: false },
    }),
    after_json: JSON.stringify({ memories: [{ content: '补回', category: '基础信息' }] }),
    state: 'pending',
  });
  insertRow(db, 'agent_proposal_items', {
    proposal_id: propA,
    seq: 2,
    op: 'discard_candidate',
    reason: '丢弃无任务ID候选',
    evidence_json: JSON.stringify({ message_ids: [] }),
    confidence: 0.8,
    before_json: JSON.stringify({
      candidate: { id: 2, status: 'repairable', task_id: null, conversation_id: 'conv-a', error_reason: null, task: null, task_succeeded: false },
    }),
    after_json: JSON.stringify({}),
    state: 'pending',
  });
  insertRow(db, 'agent_proposal_items', {
    proposal_id: propA,
    seq: 3,
    op: 'discard_candidate',
    reason: '引用他角色任务ID不得泄漏',
    evidence_json: JSON.stringify({ message_ids: [] }),
    confidence: 0.8,
    before_json: JSON.stringify({
      candidate: { id: 99, status: 'repairable', task_id: 13, conversation_id: 'conv-a', error_reason: null, task: null, task_succeeded: false },
    }),
    after_json: JSON.stringify({}),
    state: 'pending',
  });

  // 提案 2（char-b）：引用本角色消息/记忆/任务，并混入 char-a 的 ID
  const propB = Number(db.prepare(`
    INSERT INTO agent_proposals (session_id, character_id, summary, status, created_at)
    VALUES (NULL, 'char-b', '角色B混合提案', 'pending', ?)
  `).run(T0).lastInsertRowid);
  insertRow(db, 'agent_proposal_items', {
    proposal_id: propB,
    seq: 1,
    op: 'discard_candidate',
    reason: '丢弃角色B候选',
    evidence_json: JSON.stringify({
      message_ids: ['msg-b1', 'msg-a1'],
      memory_ids: ['m-other', 'chain-0'],
    }),
    confidence: 0.8,
    before_json: JSON.stringify({
      candidate: { id: 3, status: 'repairable', task_id: 13, conversation_id: 'conv-b', error_reason: null, task: null, task_succeeded: false },
    }),
    after_json: JSON.stringify({}),
    state: 'pending',
  });

  // 提案 3（character_id = NULL）：不应加载任何角色消息或记忆
  const propNull = Number(db.prepare(`
    INSERT INTO agent_proposals (session_id, character_id, summary, status, created_at)
    VALUES (NULL, NULL, '无角色新建提案', 'pending', ?)
  `).run(T0).lastInsertRowid);
  insertRow(db, 'agent_proposal_items', {
    proposal_id: propNull,
    seq: 1,
    op: 'create',
    reason: '新建角色',
    evidence_json: JSON.stringify({ message_ids: ['msg-a1'], memory_ids: ['chain-0'] }),
    confidence: 0.8,
    before_json: JSON.stringify({ character_creation: { id: 'char-c' } }),
    after_json: JSON.stringify({ name: '新角色' }),
    state: 'pending',
  });

  const { proposals } = listProposalViews(db, null, 20, 0);
  assert.deepEqual(proposals.map(p => p.id), [propNull, propB, propA]);

  // 与单条 getProposalView 结果逐字一致
  for (const view of proposals) {
    assert.deepEqual(view, getProposalView(db, view.id));
  }

  const viewA = proposals.find(p => p.id === propA);
  assert.deepEqual(viewA.evidence_messages.map(m => m.id), ['msg-a1', 'msg-a2']);
  assert.deepEqual(
    viewA.evidence_memories.map(m => ({ id: m.id, no_longer_true: m.no_longer_true })),
    [
      { id: 'chain-0', no_longer_true: true },
      { id: 'deep-0', no_longer_true: false },
      { id: 'loop-a', no_longer_true: false },
    ],
  );
  assert.deepEqual(viewA.items[0].current_candidate_task, {
    status: 'done',
    result_committed: true,
    result_insert_count: 2,
  });
  assert.equal('current_candidate_task' in viewA.items[1], true);
  assert.equal(viewA.items[1].current_candidate_task, null);
  assert.equal(viewA.items[2].current_candidate_task, null);

  const viewB = proposals.find(p => p.id === propB);
  assert.deepEqual(viewB.evidence_messages.map(m => m.id), ['msg-b1']);
  assert.deepEqual(viewB.evidence_memories.map(m => ({ id: m.id, no_longer_true: m.no_longer_true })), [
    { id: 'm-other', no_longer_true: false },
  ]);
  assert.deepEqual(viewB.items[0].current_candidate_task, {
    status: 'failed',
    result_committed: false,
    result_insert_count: 0,
  });

  const viewNull = proposals.find(p => p.id === propNull);
  assert.deepEqual(viewNull.evidence_messages, []);
  assert.deepEqual(viewNull.evidence_memories, []);
  assert.equal('current_candidate_task' in viewNull.items[0], false);
});
