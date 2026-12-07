const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');
registerTsLoader();

const { __migrateForTests } = require('../src/lib/db.ts');
const { createCharacter } = require('../src/lib/agent/proposals.ts');
const { decideProposal } = require('../src/lib/agent/proposal-apply.ts');
const { createAgentSession } = require('../src/lib/agent/store.ts');

test('decideProposal enforces busy guard on apply, allows undo while busy, and returns fresh ProposalView', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  __migrateForTests(db);
  const now = '2026-12-08T01:00:00.000Z';
  const session = createAgentSession(db, { title: '新建角色测试' }, now);

  const created = createCharacter(db, {
    summary: '新建角色小满',
    fields: { name: '小满', personality: '温和细心' },
    reason: '主人希望创建一个新角色',
    evidence: { message_ids: [], note: '无原文依据：直接测试创建流程' },
    confidence: 0.9,
  }, { sessionId: session.id, now });
  assert.equal(created.ok, true);
  const proposalId = created.proposalId;
  const itemId = created.items[0].id;

  // Busy session blocks apply with 409 agent_busy
  const blocked = decideProposal(db, proposalId, {
    action: 'apply',
    approved_item_ids: [itemId],
    rejected_items: [],
  }, { now, isSessionActive: id => id === session.id });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.code, 'agent_busy');

  // Idle session applies and returns updated ProposalView
  const applied = decideProposal(db, proposalId, {
    action: 'apply',
    approved_item_ids: [itemId],
    rejected_items: [],
  }, { now, isSessionActive: () => false });
  assert.equal(applied.ok, true);
  assert.equal(applied.view.status, 'decided');
  assert.equal(applied.view.items[0].state, 'applied');

  // Undo succeeds even while session is active and returns fresh ProposalView
  const undone = decideProposal(db, proposalId, {
    action: 'undo',
    item_id: itemId,
  }, { now, isSessionActive: () => true });
  assert.equal(undone.ok, true);
  assert.equal(undone.view.items[0].state, 'undone');

  // Non-existent proposal returns 404 for both apply and undo
  const missingApply = decideProposal(db, 999999, {
    action: 'apply',
    approved_item_ids: [],
    rejected_items: [],
  }, { now, isSessionActive: () => false });
  assert.equal(missingApply.ok, false);
  assert.equal(missingApply.status, 404);
});
