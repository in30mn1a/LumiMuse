const test = require('node:test');
const assert = require('node:assert/strict');
const { installMemoryOnlyTestGuard } = require('./helpers/memory-only-test-guard.cjs');

installMemoryOnlyTestGuard(test);
const Database = require('better-sqlite3');
require('./helpers/register-ts-loader.cjs').registerTsLoader();

const { __migrateForTests, __setDbForTests, CURRENT_SCHEMA_VERSION } = require('../src/lib/db.ts');
const { getProposalView, listProposalViews, noLongerTrueMemoryIds } = require('../src/lib/agent/proposals.ts');
const { applyProposalDecision, undoProposalItem } = require('../src/lib/agent/proposal-apply.ts');
const { AGENT_TOOLS } = require('../src/lib/agent/tools/index.ts');
const { parseToolArguments } = require('../src/lib/agent/tools/registry.ts');
const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
const { createAgentSession, appendAgentMessage } = require('../src/lib/agent/store.ts');

const T0 = '2026-11-10T00:00:00.000Z';
const T1 = '2026-11-10T00:01:00.000Z';
const T2 = '2026-11-10T00:02:00.000Z';

function insert(db, table, row) {
  const keys = Object.keys(row);
  return db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .run(...keys.map(key => row[key]));
}

function setupDb(t) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  __migrateForTests(db);
  __setDbForTests(db);
  t.after(() => {
    __setDbForTests(null);
    db.close();
  });
  return db;
}

function countExecutedQueries(db, fn) {
  const executed = [];
  const originalPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const stmt = originalPrepare(sql);
    for (const method of ['all', 'get', 'run', 'iterate']) {
      const original = stmt[method].bind(stmt);
      stmt[method] = (...args) => {
        executed.push(sql.replace(/\s+/g, ' ').trim());
        return original(...args);
      };
    }
    return stmt;
  };
  try {
    const result = fn();
    return { result, executed };
  } finally {
    db.prepare = originalPrepare;
  }
}

test('50-proposal page with items, evidence messages, and evidence memories executes <= 5 queries', t => {
  const db = setupDb(t);
  insert(db, 'characters', { id: 'char-a', name: '星野', created_at: T0, updated_at: T0 });
  insert(db, 'characters', { id: 'char-b', name: '白砂', created_at: T0, updated_at: T0 });
  insert(db, 'conversations', { id: 'conv-a', character_id: 'char-a' });
  insert(db, 'conversations', { id: 'conv-b', character_id: 'char-b' });

  for (let i = 0; i < 60; i += 1) {
    const ts = `2026-11-10T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`;
    const msgId = `msg-a-${String(i).padStart(3, '0')}`;
    const memId = `mem-a-${String(i).padStart(3, '0')}`;
    insert(db, 'messages', {
      id: msgId,
      conversation_id: 'conv-a',
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `消息内容 ${i}`,
      created_at: ts,
    });
    insert(db, 'memories', {
      id: memId,
      character_id: 'char-a',
      category: '偏好习惯',
      content: `记忆内容 ${i}`,
      status: 'active',
      created_at: ts,
    });
    const proposalId = Number(insert(db, 'agent_proposals', {
      session_id: null,
      character_id: 'char-a',
      summary: `提案 ${i}`,
      status: 'pending',
      created_at: ts,
    }).lastInsertRowid);
    insert(db, 'agent_proposal_items', {
      proposal_id: proposalId,
      seq: 1,
      op: 'create',
      reason: `理由 ${i}`,
      evidence_json: JSON.stringify({ message_ids: [msgId], memory_ids: [memId] }),
      confidence: 0.9,
      before_json: JSON.stringify({ work_creation: { character_id: 'char-a' } }),
      after_json: JSON.stringify({ work_type: 'book', title: `作品 ${i}`, status: 'completed' }),
      state: 'pending',
    });
  }

  const { result, executed } = countExecutedQueries(db, () => listProposalViews(db, 'char-a', 50, 0));
  assert.equal(result.proposals.length, 50);
  assert.equal(result.has_more, true);
  assert.ok(
    executed.length <= 5,
    `Expected <= 5 SQLite queries for a 50-proposal page, got ${executed.length}:\n${executed.join('\n')}`,
  );
  assert.equal(executed.length, 4);

  // Adding candidate_repair items on the page should still stay at <= 5 queries (5 total).
  const taskId = Number(insert(db, 'memory_tasks', {
    character_id: 'char-a',
    conversation_id: 'conv-a',
    status: 'done',
    result_committed: 1,
    result_insert_count: 2,
    created_at: T0,
    updated_at: T0,
  }).lastInsertRowid);
  const candidateProposalId = Number(insert(db, 'agent_proposals', {
    session_id: null,
    character_id: 'char-a',
    summary: '候选修复提案',
    status: 'pending',
    created_at: T2,
  }).lastInsertRowid);
  insert(db, 'agent_proposal_items', {
    proposal_id: candidateProposalId,
    seq: 1,
    op: 'repair_candidate',
    reason: '补回候选',
    evidence_json: JSON.stringify({ message_ids: ['msg-a-000'] }),
    confidence: 0.8,
    before_json: JSON.stringify({
      candidate: {
        id: 1,
        task_id: taskId,
        raw_json: '{}',
        status: 'pending',
        error_message: 'parse error',
        task: null,
      },
    }),
    after_json: JSON.stringify({ category: '偏好习惯', content: '补回记忆', importance: 3, tags: [] }),
    state: 'pending',
  });

  const withCandidate = countExecutedQueries(db, () => listProposalViews(db, 'char-a', 50, 0));
  assert.equal(withCandidate.result.proposals.length, 50);
  assert.ok(
    withCandidate.executed.length <= 5,
    `Expected <= 5 SQLite queries with candidate tasks, got ${withCandidate.executed.length}:\n${withCandidate.executed.join('\n')}`,
  );
  assert.equal(withCandidate.executed.length, 5);
  assert.deepEqual(withCandidate.result.proposals[0].items[0].current_candidate_task, {
    status: 'done',
    result_committed: true,
    result_insert_count: 2,
  });
});

test('EXPLAIN QUERY PLAN for character-filtered proposal query uses partial expression index without scanning agent_proposal_items', t => {
  const db = setupDb(t);
  insert(db, 'characters', { id: 'char-a', name: '星野', created_at: T0, updated_at: T0 });
  for (let i = 0; i < 30; i += 1) {
    const proposalId = Number(insert(db, 'agent_proposals', {
      session_id: null,
      character_id: i % 3 === 0 ? null : 'char-a',
      summary: `提案 ${i}`,
      status: 'pending',
      created_at: T0,
    }).lastInsertRowid);
    insert(db, 'agent_proposal_items', {
      proposal_id: proposalId,
      seq: 1,
      op: i % 3 === 0 ? 'create' : 'update',
      reason: '理由',
      evidence_json: JSON.stringify({ message_ids: [] }),
      confidence: 0.9,
      before_json: i % 3 === 0
        ? JSON.stringify({ character_creation: { id: `char-created-${i}` } })
        : JSON.stringify({ character: { id: 'char-a', snapshot: {} } }),
      after_json: JSON.stringify({ name: '新名' }),
      state: 'pending',
    });
  }

  const plan = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT id, session_id, character_id, summary, status, created_at, decided_at
    FROM agent_proposals
    WHERE character_id = ? OR id IN (
      SELECT proposal_id FROM agent_proposal_items
      WHERE COALESCE(
        json_extract(before_json, '$.character_creation.id'),
        json_extract(before_json, '$.character.id'),
        json_extract(before_json, '$.character_task_models.id'),
        json_extract(before_json, '$.character_config.id'),
        json_extract(before_json, '$.conversation.character_id'),
        json_extract(before_json, '$.memory_profile.character_id'),
        json_extract(before_json, '$.memory_profile_rollback.character_id')
      ) = ?
    )
    ORDER BY id DESC LIMIT ? OFFSET ?
  `).all('char-a', 'char-a', 51, 0);

  const details = plan.map(row => row.detail);
  assert.ok(
    details.some(detail => detail.includes('SEARCH agent_proposal_items') && detail.includes('idx_agent_proposal_items_character')),
    `Expected SEARCH agent_proposal_items using idx_agent_proposal_items_character, got:\n${details.join('\n')}`,
  );
  assert.equal(
    details.some(detail => detail.includes('SCAN agent_proposal_items')),
    false,
    `Unexpected SCAN agent_proposal_items in plan:\n${details.join('\n')}`,
  );
});

test('batch hydration matches getProposalView byte-for-byte across mixed proposal types, memory chains, and candidate tasks', t => {
  const db = setupDb(t);
  insert(db, 'characters', { id: 'char-a', name: '星野', created_at: T0, updated_at: T0 });
  insert(db, 'characters', { id: 'char-b', name: '白砂', created_at: T0, updated_at: T0 });
  insert(db, 'conversations', { id: 'conv-a', character_id: 'char-a' });
  insert(db, 'conversations', { id: 'conv-b', character_id: 'char-b' });

  insert(db, 'messages', { id: 'msg-a-1', conversation_id: 'conv-a', role: 'user', content: 'A1', created_at: '2026-11-10T00:00:01.000Z' });
  insert(db, 'messages', { id: 'msg-a-2', conversation_id: 'conv-a', role: 'assistant', content: 'A2', created_at: '2026-11-10T00:00:02.000Z' });
  insert(db, 'messages', { id: 'msg-b-1', conversation_id: 'conv-b', role: 'user', content: 'B1', created_at: '2026-11-10T00:00:01.500Z' });

  // Memory fixtures:
  // - mem-active: still true
  // - mem-retired: directly retired (no_longer_true = true)
  // - mem-merged-ok -> mem-active (no_longer_true = false)
  // - mem-chain-8 -> hop1 -> ... -> hop8 (superseded at depth 8 -> no_longer_true = true)
  // - mem-chain-9 -> hop9_1 -> ... -> hop9_9 (superseded at depth 9 -> beyond MAX_MEMORY_CHAIN_DEPTH -> no_longer_true = false)
  // - mem-cycle-a <-> mem-cycle-b (cycle -> no hang, no_longer_true = false)
  // - mem-broken -> deleted-id (chain broken -> no_longer_true = false)
  // - mem-b-retired (belongs to char-b; must not leak into char-a)
  insert(db, 'memories', { id: 'mem-active', character_id: 'char-a', category: '偏好习惯', content: '有效记忆', status: 'active', created_at: '2026-11-10T00:01:01.000Z' });
  insert(db, 'memories', { id: 'mem-retired', character_id: 'char-a', category: '偏好习惯', content: '已退场', status: 'superseded', metadata: JSON.stringify({ retiredByProposalItem: 1 }), created_at: '2026-11-10T00:01:02.000Z' });
  insert(db, 'memories', { id: 'mem-merged-ok', character_id: 'char-a', category: '偏好习惯', content: '合并有效', status: 'superseded', metadata: JSON.stringify({ mergedInto: 'mem-active' }), created_at: '2026-11-10T00:01:03.000Z' });
  insert(db, 'memories', { id: 'mem-broken', character_id: 'char-a', category: '偏好习惯', content: '断链', status: 'archived', metadata: JSON.stringify({ summarizedBy: 'mem-deleted' }), created_at: '2026-11-10T00:01:04.000Z' });
  insert(db, 'memories', { id: 'mem-cycle-a', character_id: 'char-a', category: '偏好习惯', content: '环A', status: 'superseded', metadata: JSON.stringify({ mergedInto: 'mem-cycle-b' }), created_at: '2026-11-10T00:01:05.000Z' });
  insert(db, 'memories', { id: 'mem-cycle-b', character_id: 'char-a', category: '偏好习惯', content: '环B', status: 'superseded', metadata: JSON.stringify({ mergedInto: 'mem-cycle-a' }), created_at: '2026-11-10T00:01:06.000Z' });

  for (let i = 0; i <= 8; i += 1) {
    const id = i === 0 ? 'mem-chain-8' : `mem-chain-8-hop-${i}`;
    const isLast = i === 8;
    insert(db, 'memories', {
      id,
      character_id: 'char-a',
      category: '偏好习惯',
      content: `8跳链 ${i}`,
      status: 'superseded',
      metadata: isLast ? JSON.stringify({ retiredByProposalItem: 99 }) : JSON.stringify({ mergedInto: `mem-chain-8-hop-${i + 1}` }),
      created_at: `2026-11-10T00:02:${String(i).padStart(2, '0')}.000Z`,
    });
  }
  for (let i = 0; i <= 9; i += 1) {
    const id = i === 0 ? 'mem-chain-9' : `mem-chain-9-hop-${i}`;
    const isLast = i === 9;
    insert(db, 'memories', {
      id,
      character_id: 'char-a',
      category: '偏好习惯',
      content: `9跳链 ${i}`,
      status: 'superseded',
      metadata: isLast ? JSON.stringify({ retiredByProposalItem: 100 }) : JSON.stringify({ mergedInto: `mem-chain-9-hop-${i + 1}` }),
      created_at: `2026-11-10T00:03:${String(i).padStart(2, '0')}.000Z`,
    });
  }
  insert(db, 'memories', { id: 'mem-b-retired', character_id: 'char-b', category: '偏好习惯', content: 'B退场', status: 'superseded', metadata: JSON.stringify({ retiredByProposalItem: 2 }), created_at: '2026-11-10T00:01:09.000Z' });

  const taskA = Number(insert(db, 'memory_tasks', {
    character_id: 'char-a',
    conversation_id: 'conv-a',
    status: 'done',
    result_committed: 1,
    result_insert_count: 3,
    created_at: T0,
    updated_at: T0,
  }).lastInsertRowid);
  const taskB = Number(insert(db, 'memory_tasks', {
    character_id: 'char-b',
    conversation_id: 'conv-b',
    status: 'failed',
    result_committed: 0,
    result_insert_count: 0,
    created_at: T0,
    updated_at: T0,
  }).lastInsertRowid);

  // Proposal 1: single-character with memory chains + cross-character evidence isolation
  const p1 = Number(insert(db, 'agent_proposals', {
    session_id: null,
    character_id: 'char-a',
    summary: '片单与记忆链提案',
    status: 'pending',
    created_at: T0,
  }).lastInsertRowid);
  insert(db, 'agent_proposal_items', {
    proposal_id: p1,
    seq: 1,
    op: 'create',
    reason: '理由1',
    evidence_json: JSON.stringify({
      message_ids: ['msg-a-2', 'msg-a-1', 'msg-b-1'],
      memory_ids: ['mem-active', 'mem-retired', 'mem-merged-ok', 'mem-broken', 'mem-cycle-a', 'mem-chain-8', 'mem-chain-9', 'mem-b-retired'],
    }),
    confidence: 0.9,
    before_json: JSON.stringify({ work_creation: { character_id: 'char-a' } }),
    after_json: JSON.stringify({ work_type: 'book', title: '测试书', status: 'completed' }),
    state: 'pending',
  });

  // Proposal 2: multi-character card update (character_id = null)
  const p2 = Number(insert(db, 'agent_proposals', {
    session_id: null,
    character_id: null,
    summary: '多角色卡更新',
    status: 'pending',
    created_at: T1,
  }).lastInsertRowid);
  insert(db, 'agent_proposal_items', {
    proposal_id: p2,
    seq: 1,
    op: 'update',
    reason: '更新A',
    evidence_json: JSON.stringify({ message_ids: ['msg-a-1'] }),
    confidence: 0.85,
    before_json: JSON.stringify({ character: { id: 'char-a', snapshot: { name: '星野' } } }),
    after_json: JSON.stringify({ name: '星野2' }),
    state: 'pending',
  });
  insert(db, 'agent_proposal_items', {
    proposal_id: p2,
    seq: 2,
    op: 'update',
    reason: '更新B',
    evidence_json: JSON.stringify({ message_ids: ['msg-b-1'] }),
    confidence: 0.85,
    before_json: JSON.stringify({ character: { id: 'char-b', snapshot: { name: '白砂' } } }),
    after_json: JSON.stringify({ name: '白砂2' }),
    state: 'pending',
  });

  // Proposal 3: character creation (character_id = null)
  const p3 = Number(insert(db, 'agent_proposals', {
    session_id: null,
    character_id: null,
    summary: '新建角色',
    status: 'pending',
    created_at: T1,
  }).lastInsertRowid);
  insert(db, 'agent_proposal_items', {
    proposal_id: p3,
    seq: 1,
    op: 'create',
    reason: '创建新角色',
    evidence_json: JSON.stringify({ message_ids: [] }),
    confidence: 0.95,
    before_json: JSON.stringify({ character_creation: { id: 'char-new' } }),
    after_json: JSON.stringify({ name: '新角色' }),
    state: 'pending',
  });

  // Proposal 4: candidate tasks (existing, deleted, null task_id, foreign-character task_id)
  const p4 = Number(insert(db, 'agent_proposals', {
    session_id: null,
    character_id: 'char-a',
    summary: '候选任务提案',
    status: 'pending',
    created_at: T2,
  }).lastInsertRowid);
  const candidateConfigs = [
    { seq: 1, op: 'repair_candidate', taskId: taskA },
    { seq: 2, op: 'discard_candidate', taskId: 99999 },
    { seq: 3, op: 'repair_candidate', taskId: null },
    { seq: 4, op: 'discard_candidate', taskId: taskB },
  ];
  for (const cfg of candidateConfigs) {
    insert(db, 'agent_proposal_items', {
      proposal_id: p4,
      seq: cfg.seq,
      op: cfg.op,
      reason: `候选 ${cfg.seq}`,
      evidence_json: JSON.stringify({ message_ids: [] }),
      confidence: 0.8,
      before_json: JSON.stringify({
        candidate: {
          id: cfg.seq,
          task_id: cfg.taskId,
          raw_json: '{}',
          status: 'pending',
          error_message: 'err',
          task: null,
        },
      }),
      after_json: cfg.op === 'repair_candidate' ? JSON.stringify({ category: '偏好习惯', content: '补回', importance: 3, tags: [] }) : JSON.stringify(null),
      state: 'pending',
    });
  }

  // Global list: compare byte-for-byte with individual getProposalView calls
  const globalPage = listProposalViews(db, null, 20, 0);
  assert.equal(globalPage.has_more, false);
  assert.deepEqual(globalPage.proposals.map(p => p.id), [p4, p3, p2, p1]);
  for (const proposal of globalPage.proposals) {
    const single = getProposalView(db, proposal.id);
    assert.deepEqual(proposal, single);
    assert.equal(JSON.stringify(proposal), JSON.stringify(single));
  }

  // Verify specific semantics on p1
  const p1View = globalPage.proposals.find(p => p.id === p1);
  assert.deepEqual(p1View.evidence_messages.map(m => m.id), ['msg-a-1', 'msg-a-2']);
  const memFlags = Object.fromEntries(p1View.evidence_memories.map(m => [m.id, m.no_longer_true]));
  assert.deepEqual(memFlags, {
    'mem-active': false,
    'mem-retired': true,
    'mem-merged-ok': false,
    'mem-broken': false,
    'mem-cycle-a': false,
    'mem-chain-8': true,
    'mem-chain-9': false,
  });
  assert.deepEqual(
    [...noLongerTrueMemoryIds(db, 'char-a', Object.keys(memFlags))].sort(),
    ['mem-chain-8', 'mem-retired'],
  );

  // Verify specific semantics on p2 (multi-character messages ordered by created_at, id)
  const p2View = globalPage.proposals.find(p => p.id === p2);
  assert.deepEqual(p2View.evidence_messages.map(m => m.id), ['msg-a-1', 'msg-b-1']);
  assert.equal('current_candidate_task' in p2View.items[0], false);

  // Verify specific semantics on p4 (candidate tasks)
  const p4View = globalPage.proposals.find(p => p.id === p4);
  assert.deepEqual(p4View.items.map(item => item.current_candidate_task), [
    { status: 'done', result_committed: true, result_insert_count: 3 },
    null,
    null,
    null,
  ]);

  // Verify character filters match via character_id, character.id, and character_creation.id
  assert.deepEqual(listProposalViews(db, 'char-a', 20, 0).proposals.map(p => p.id), [p4, p2, p1]);
  assert.deepEqual(listProposalViews(db, 'char-b', 20, 0).proposals.map(p => p.id), [p2]);
  assert.deepEqual(listProposalViews(db, 'char-new', 20, 0).proposals.map(p => p.id), [p3]);
  assert.deepEqual(listProposalViews(db, 'char-missing', 20, 0), { proposals: [], has_more: false });

  // Verify pagination with offset and has_more
  const page1 = listProposalViews(db, null, 2, 0);
  assert.deepEqual(page1.proposals.map(p => p.id), [p4, p3]);
  assert.equal(page1.has_more, true);
  const page2 = listProposalViews(db, null, 2, 2);
  assert.deepEqual(page2.proposals.map(p => p.id), [p2, p1]);
  assert.equal(page2.has_more, false);
});

test('character_create undo succeeds and agent_proposal_items has no character_id column', t => {
  const db = setupDb(t);
  assert.equal(CURRENT_SCHEMA_VERSION, 3);
  const columns = db.prepare('PRAGMA table_info(agent_proposal_items)').all().map(col => col.name);
  assert.equal(columns.includes('character_id'), false);

  const session = createAgentSession(db, { character_id: null, conversation_id: null }, T0);
  appendAgentMessage(db, session.id, { role: 'user', content: '帮我新建一个叫青岚的角色卡。' }, T0);
  const tool = AGENT_TOOLS.find(entry => entry.name === 'create_character');
  const parsed = parseToolArguments(tool, JSON.stringify({
    summary: '新建青岚角色卡',
    fields: { name: '青岚', personality: '沉稳细致' },
    reason: '按主人要求新建角色',
    confidence: 0.9,
    evidence: { message_ids: [], owner_quote: '帮我新建一个叫青岚的角色卡' },
  }));
  assert.equal(parsed.ok, true);
  const outcome = tool.execute(parsed.args, { db, sessionId: session.id, settings: DEFAULT_SETTINGS });
  assert.equal(outcome.result.ok, true);

  const proposalId = outcome.result.proposal_id;
  const view = getProposalView(db, proposalId);
  const createdCharacterId = view.items[0].before.character_creation.id;
  assert.deepEqual(listProposalViews(db, createdCharacterId, 20, 0).proposals.map(p => p.id), [proposalId]);

  const applied = applyProposalDecision(db, proposalId, {
    action: 'apply',
    approved_item_ids: [view.items[0].id],
    rejected_items: [],
  }, T1);
  assert.equal(applied.ok, true);
  assert.ok(db.prepare('SELECT id FROM characters WHERE id = ?').get(createdCharacterId));

  const undone = undoProposalItem(db, proposalId, view.items[0].id, T2);
  assert.equal(undone.ok, true, undone.error);
  assert.equal(db.prepare('SELECT id FROM characters WHERE id = ?').get(createdCharacterId), undefined);
});
