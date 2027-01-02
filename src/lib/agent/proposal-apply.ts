/**
 * 主人对 Agent 提案的决定：逐项批准或拒绝，以及撤销已生效的项。
 *
 * 整个决定在一个事务里完成，每个批准项再套一层 savepoint：单项出错只把该项记为 failed，
 * 不影响其他项。各目标领域的具体快照比对、写入与撤销逻辑分别聚在 ./proposal-targets/*，
 * 本文件负责通用状态机、事务隔离、事件落库与提交后向量索引调度。
 */
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { scheduleMemoryIndex } from '@/lib/memory-index';
import { publicErrorMessage } from '@/lib/public-error';
import type { ProposalDecisionEventItem } from './messages';
import {
  MAX_PROPOSAL_ITEMS,
  assertNever,
  parseProposalItem,
  type ProposalItemRow,
  type ProposalRow,
  type ProposalView,
} from './proposal-descriptor';
import {
  ProposalUndoConflict,
  type DecidedOutcome,
  type ItemOutcome,
  type ProposalApplyResult,
} from './proposal-shared';
import { getProposalView, listProposalItems } from './proposals';
import { appendAgentMessage } from './store';
import { applyMemoryItem, undoMemoryItem } from './proposal-targets/memory';
import { applyCharacterItem, undoCharacterItem } from './proposal-targets/character';
import { applyMessageItem, undoMessageItem } from './proposal-targets/message';
import { applyWorkItem, executeWithWorkMergeUnits, undoWorkItem } from './proposal-targets/works';
import { applyPresetItem, undoPresetItem } from './proposal-targets/preset';
import { applyTaskModelItem, undoTaskModelItem } from './proposal-targets/task-model';
import { applyCharacterConfigItem, undoCharacterConfigItem } from './proposal-targets/character-config';
import { applyConversationItem, undoConversationItem } from './proposal-targets/conversation';
import { applyMemoryProfileItem, undoMemoryProfileItem } from './proposal-targets/memory-profile';
import { applyCreativeConfigItem, executeWithCreativeBatchOrder, undoCreativeConfigItem } from './proposal-targets/creative-config';

export type { ProposalApplyResult };

const MAX_REJECT_REASON = 2000;

const applyDecisionSchema = z.object({
  action: z.literal('apply'),
  approved_item_ids: z.array(z.number().int().positive()).max(MAX_PROPOSAL_ITEMS).default([]),
  /** 没有列出、也没有批准的 pending 项同样记为拒绝，只是没有原因 */
  rejected_items: z.array(z.object({
    id: z.number().int().positive(),
    reason: z.string().max(MAX_REJECT_REASON).optional(),
  })).max(MAX_PROPOSAL_ITEMS).default([]),
});

export const proposalDecisionSchema = z.discriminatedUnion('action', [
  applyDecisionSchema,
  z.object({ action: z.literal('undo'), item_id: z.number().int().positive() }),
]);
export type ProposalDecisionInput = z.infer<typeof applyDecisionSchema>;
export type ProposalDecision = z.infer<typeof proposalDecisionSchema>;

type DecisionFailure = { ok: false; status: 400 | 404 | 409; error: string };

export type ApplyProposalOutcome = { ok: true; items: ProposalDecisionEventItem[] } | DecisionFailure;
export type UndoProposalOutcome = { ok: true } | DecisionFailure;
export type DecideProposalOutcome =
  | { ok: true; view: ProposalView }
  | (DecisionFailure & { code?: 'agent_busy' });

function applyItem(db: Database.Database, proposal: ProposalRow, item: ProposalItemRow, now: string): ItemOutcome {
  const { descriptor, evidence } = parseProposalItem(item);
  if (descriptor.kind === 'invalid') throw new Error(descriptor.reason);
  switch (descriptor.target) {
    case 'memory':
      return applyMemoryItem(db, proposal, item, descriptor, evidence, now);
    case 'character':
      return applyCharacterItem(db, proposal, descriptor, now);
    case 'message':
      return applyMessageItem(db, proposal, descriptor);
    case 'works':
      return applyWorkItem(db, proposal, descriptor, evidence, now);
    case 'preset':
      return applyPresetItem(db, proposal, descriptor, now);
    case 'task_model':
      return applyTaskModelItem(db, proposal, descriptor, now);
    case 'character_config':
      return applyCharacterConfigItem(db, proposal, descriptor, now);
    case 'conversation':
      return applyConversationItem(db, proposal, descriptor, now);
    case 'memory_profile':
      return applyMemoryProfileItem(db, proposal, descriptor, now);
    case 'creative_config':
      return applyCreativeConfigItem(db, proposal, descriptor);
    default:
      return assertNever(descriptor);
  }
}

function undoItem(
  db: Database.Database,
  proposal: ProposalRow,
  item: ProposalItemRow,
  now: string,
  onCommit: (fn: () => void) => void,
): string[] {
  const result = JSON.parse(item.result_json!) as ProposalApplyResult;
  const { descriptor } = parseProposalItem(item);
  if (descriptor.kind === 'invalid') {
    throw new ProposalUndoConflict(`第 ${item.seq} 项（${item.op}）不能撤销`);
  }
  switch (descriptor.target) {
    case 'memory':
      return undoMemoryItem(db, proposal, item, descriptor, result, now);
    case 'character':
      undoCharacterItem(db, proposal, descriptor, result, now);
      return [];
    case 'message':
      undoMessageItem(db, proposal, descriptor, result);
      return [];
    case 'works':
      undoWorkItem(db, proposal, item, descriptor, result, now);
      return [];
    case 'preset':
      undoPresetItem(db, proposal, descriptor, result, now);
      return [];
    case 'task_model':
      undoTaskModelItem(db, proposal, descriptor, result, now);
      return [];
    case 'character_config':
      undoCharacterConfigItem(db, proposal, descriptor, result, now);
      return [];
    case 'conversation':
      undoConversationItem(db, proposal, descriptor, result, now);
      return [];
    case 'memory_profile':
      undoMemoryProfileItem(db, proposal, descriptor, result, onCommit);
      return [];
    case 'creative_config':
      undoCreativeConfigItem(db, proposal, descriptor, result);
      return [];
    default:
      return assertNever(descriptor);
  }
}

function decidableError(item: ProposalItemRow | undefined, id: number, verb: string): string | null {
  if (!item) return `项 ${id} 不属于这份提案`;
  if (item.state === 'reported') return `第 ${item.seq} 项是矛盾发现，只作记录，不能${verb}`;
  if (item.state !== 'pending') return `第 ${item.seq} 项已经处理过`;
  return null;
}

function queueIndexing(db: Database.Database, characterId: string | null, memoryIds: readonly string[]): void {
  if (!characterId) return;
  scheduleMemoryIndex(db, memoryIds.map(memoryId => ({ memoryId, characterId, reason: 'created' as const })));
}

/**
 * 决定一份 pending 提案：批准的项逐个应用，其余 pending 项记为拒绝。
 * 决定结果写成会话里的 event 消息，下一轮发给模型时它能看到拒绝原因。
 */
export function applyProposalDecision(
  db: Database.Database,
  proposalId: number,
  input: ProposalDecisionInput,
  now: string,
): ApplyProposalOutcome {
  let characterId: string | null = null;
  const indexIds: string[] = [];
  const outcome = db.transaction((): ApplyProposalOutcome => {
    const proposal = db.prepare(`
      SELECT id, session_id, character_id, summary, status, created_at, decided_at FROM agent_proposals WHERE id = ?
    `).get(proposalId) as ProposalRow | undefined;
    if (!proposal) return { ok: false, status: 404, error: '提案不存在' };
    if (proposal.status !== 'pending') return { ok: false, status: 409, error: '这份提案已经处理过' };
    characterId = proposal.character_id;

    const items = listProposalItems(db, proposalId);
    const byId = new Map(items.map(item => [item.id, item]));
    const approved = new Set<number>();
    for (const id of input.approved_item_ids) {
      const error = decidableError(byId.get(id), id, '批准');
      if (error) return { ok: false, status: 400, error };
      approved.add(id);
    }
    const rejectReasons = new Map<number, string>();
    for (const { id, reason } of input.rejected_items) {
      const error = decidableError(byId.get(id), id, '拒绝');
      if (error) return { ok: false, status: 400, error };
      if (approved.has(id)) return { ok: false, status: 400, error: `第 ${byId.get(id)!.seq} 项不能同时批准和拒绝` };
      const trimmed = reason?.trim();
      if (trimmed) rejectReasons.set(id, trimmed);
    }

    const updateItem = db.prepare(`
      UPDATE agent_proposal_items SET state = ?, reject_reason = ?, result_json = ?, applied_at = ? WHERE id = ?
    `);
    const decided: ProposalDecisionEventItem[] = [];
    const toApply: ProposalItemRow[] = [];
    for (const item of items) {
      if (item.state !== 'pending') continue;
      if (approved.has(item.id)) {
        toApply.push(item);
        continue;
      }
      const head = { seq: item.seq, op: item.op };
      const reason = rejectReasons.get(item.id);
      updateItem.run('rejected', reason ?? null, null, null, item.id);
      decided.push(reason ? { ...head, state: 'rejected', reason } : { ...head, state: 'rejected' });
    }

    const run = (item: ProposalItemRow): DecidedOutcome => {
      try {
        return db.transaction(() => applyItem(db, proposal, item, now))();
      } catch (error) {
        return { state: 'failed', detail: publicErrorMessage(error, '应用时出错') };
      }
    };
    const record = (item: ProposalItemRow, result: DecidedOutcome) => {
      const head = { seq: item.seq, op: item.op };
      if (result.state === 'applied') {
        updateItem.run('applied', null, JSON.stringify(result.result), now, item.id);
        indexIds.push(...result.indexIds);
        decided.push({ ...head, state: 'applied' });
      } else {
        updateItem.run(result.state, null, JSON.stringify({ detail: result.detail }), null, item.id);
        decided.push({ ...head, state: result.state, reason: result.detail });
      }
    };

    executeWithCreativeBatchOrder(() => {
      executeWithWorkMergeUnits(db, toApply, run, record);
    });
    // 应用顺序可能与项序号不同，记录仍按序号排列
    decided.sort((a, b) => a.seq - b.seq);

    db.prepare(`UPDATE agent_proposals SET status = 'decided', decided_at = ? WHERE id = ?`).run(now, proposalId);
    if (proposal.session_id) {
      appendAgentMessage(db, proposal.session_id, {
        role: 'event',
        content: JSON.stringify({ kind: 'proposal_decision', proposal_id: proposalId, items: decided }),
      }, now);
    }
    return { ok: true, items: decided };
  })();

  if (outcome.ok) queueIndexing(db, characterId, indexIds);
  return outcome;
}

/**
 * 撤销一个已生效的项。冲突时整项拒绝、数据不变；撤销只动这一项记录的目标，
 * 之后的聊天记录和其他数据不受影响。
 */
export function undoProposalItem(
  db: Database.Database,
  proposalId: number,
  itemId: number,
  now: string,
): UndoProposalOutcome {
  let characterId: string | null = null;
  let indexIds: string[] = [];
  const postCommit: Array<() => void> = [];
  const outcome = db.transaction((): UndoProposalOutcome => {
    const proposal = db.prepare(`
      SELECT id, session_id, character_id, summary, status, created_at, decided_at FROM agent_proposals WHERE id = ?
    `).get(proposalId) as ProposalRow | undefined;
    if (!proposal) return { ok: false, status: 404, error: '提案不存在' };
    characterId = proposal.character_id;
    const item = db.prepare('SELECT * FROM agent_proposal_items WHERE id = ? AND proposal_id = ?')
      .get(itemId, proposalId) as ProposalItemRow | undefined;
    if (!item) return { ok: false, status: 404, error: `项 ${itemId} 不属于这份提案` };
    if (item.state === 'undone') return { ok: false, status: 409, error: `第 ${item.seq} 项已经撤销过` };
    if (item.state !== 'applied') return { ok: false, status: 400, error: `第 ${item.seq} 项没有生效，不能撤销` };

    try {
      // savepoint：冲突检查都在写入之前，这一层只是保证意外中断时不留下半截修改
      indexIds = db.transaction(() => undoItem(db, proposal, item, now, fn => postCommit.push(fn)))();
    } catch (error) {
      postCommit.length = 0;
      if (error instanceof ProposalUndoConflict) return { ok: false, status: 409, error: error.message };
      throw error;
    }
    const result = JSON.parse(item.result_json!) as ProposalApplyResult;
    db.prepare(`UPDATE agent_proposal_items SET state = 'undone', result_json = ? WHERE id = ?`)
      .run(JSON.stringify({ ...result, undone_at: now }), item.id);
    return { ok: true };
  })();
  if (outcome.ok) {
    for (const fn of postCommit) fn();
    queueIndexing(db, characterId, indexIds);
  }
  return outcome;
}

/**
 * 提案决定/撤销的完整路由入口：
 * - `undo`：不写会话消息，无需等待运行结束；
 * - `apply`：先检查关联会话是否运行中（运行中返回 409 `agent_busy`），再应用并返回最新 ProposalView。
 */
export function decideProposal(
  db: Database.Database,
  proposalId: number,
  decision: ProposalDecision,
  options: { now: string; isSessionActive?: (sessionId: string) => boolean },
): DecideProposalOutcome {
  if (decision.action === 'undo') {
    const undone = undoProposalItem(db, proposalId, decision.item_id, options.now);
    if (!undone.ok) return undone;
    const view = getProposalView(db, proposalId);
    return view ? { ok: true, view } : { ok: false, status: 404, error: '提案不存在' };
  }

  const sessionId = (db.prepare('SELECT session_id FROM agent_proposals WHERE id = ?').get(proposalId) as
    | { session_id: string | null }
    | undefined)?.session_id;
  // 决定结果会写入会话；运行中插入消息会打断工具调用与结果的配对
  if (sessionId && options.isSessionActive?.(sessionId)) {
    return { ok: false, status: 409, error: '这个会话正在运行，请先停止', code: 'agent_busy' };
  }

  const applied = applyProposalDecision(db, proposalId, decision, options.now);
  if (!applied.ok) return applied;
  const view = getProposalView(db, proposalId);
  return view ? { ok: true, view } : { ok: false, status: 404, error: '提案不存在' };
}
