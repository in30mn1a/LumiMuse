/**
 * 提案目标 · 对话属性（第 8 个提案目标域 `conversation`）：
 * 修改对话标题 title 与「跳过记忆提取」开关 ignore_memory。
 * 只写 agent_proposals / agent_proposal_items，批准与撤销在事务内核对快照后写 conversations。
 */
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  MAX_PROPOSAL_ITEMS,
  type ConversationAfter,
  type CreateProposalOutcome,
  type ProposalItemDescriptor,
  type ProposalRow,
} from '../proposal-descriptor';
import {
  MAX_REASON,
  MAX_SUMMARY,
  ProposalUndoConflict,
  checkEvidence,
  emptyApplyResult,
  evidenceSchema,
  resolveEvidenceMessages,
  savePreparedProposal,
  type ItemOutcome,
  type PreparedItem,
  type ProposalApplyResult,
  type ProposalCreateContext,
} from '../proposal-shared';
import { formatAmbiguousIdError, resolveIdPrefix } from '../id-prefix';

const MAX_CONVERSATION_TITLE = 200;

const conversationItemSchema = z.strictObject({
  conversation_id: z.string().min(1).describe('目标对话 ID（支持至少 8 位唯一前缀）'),
  title: z.string().optional().describe(`新对话标题（trim 后 1..${MAX_CONVERSATION_TITLE} 字，不允许空白标题）；与 ignore_memory 至少改一项`),
  ignore_memory: z.boolean().optional().describe('是否跳过记忆提取与片单更新；与 title 至少改一项'),
  reason: z.string().max(MAX_REASON).describe('为什么这样改，写给主人看'),
  evidence: evidenceSchema.optional(),
  confidence: z.number().min(0).max(1).describe('对这项建议的把握（0–1）'),
});

export const createConversationProposalSchema = z.strictObject({
  summary: z.string().max(MAX_SUMMARY).describe('一句话概括这份对话属性修改提案'),
  items: z.array(conversationItemSchema).min(1).max(MAX_PROPOSAL_ITEMS)
    .describe(`修改项列表（1..${MAX_PROPOSAL_ITEMS} 项），同一对话在一份提案里只能出现一次`),
});
export type CreateConversationProposalInput = z.infer<typeof createConversationProposalSchema>;
type ConversationDescriptor = Extract<ProposalItemDescriptor, { target: 'conversation' }>;

interface ConversationRow {
  id: string;
  character_id: string;
  character_name: string;
  title: string;
  ignore_memory: number;
  updated_at: string;
}

function loadConversationRow(db: Database.Database, id: string): ConversationRow | undefined {
  return db.prepare(`
    SELECT c.id, c.character_id, ch.name AS character_name, c.title, c.ignore_memory, c.updated_at
    FROM conversations c
    JOIN characters ch ON ch.id = c.character_id
    WHERE c.id = ?
  `).get(id) as ConversationRow | undefined;
}

function safeTimestampAfter(now: string, previous: unknown): string {
  const nowMs = Date.parse(now);
  const baseMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const prevMs = typeof previous === 'string' ? Date.parse(previous) : NaN;
  return new Date(Math.max(baseMs, Number.isFinite(prevMs) ? prevMs + 1 : baseMs)).toISOString();
}

/** 创建对话属性修改提案；若整份提案全部对话属于同一个角色则绑定该角色外键，否则为 NULL。 */
export function createConversationProposal(
  db: Database.Database,
  input: CreateConversationProposalInput,
  context: ProposalCreateContext,
): CreateProposalOutcome {
  const errors: string[] = [];
  const summary = input.summary.trim();
  if (!summary) errors.push('缺少提案概述（summary）');

  const claimed = new Map<string, number>();
  const prepared: PreparedItem[] = [];
  const ownerCharacterIds: Array<string | null> = [];

  input.items.forEach((item, index) => {
    const seq = index + 1;
    const itemErrors: string[] = [];
    const reason = item.reason.trim();
    if (!reason) itemErrors.push('缺少理由');

    const rawId = item.conversation_id.trim();
    const resolved = resolveIdPrefix(db, { kind: 'conversations' }, rawId);
    let conversationId: string | null = null;
    if (resolved.status === 'exact' || resolved.status === 'unique') {
      conversationId = resolved.id;
    } else if (resolved.status === 'ambiguous') {
      itemErrors.push(formatAmbiguousIdError('对话 ID', resolved));
    } else {
      itemErrors.push(`对话不存在或前缀不足 8 位：${item.conversation_id}`);
    }

    let row: ConversationRow | undefined;
    if (conversationId) {
      const claimedBy = claimed.get(conversationId);
      if (claimedBy !== undefined) {
        itemErrors.push(`对话 ${conversationId} 已在第 ${claimedBy} 项中修改，同一对话在一份提案里只能出现一次`);
      } else {
        claimed.set(conversationId, seq);
      }
      row = loadConversationRow(db, conversationId);
      if (!row) itemErrors.push(`对话不存在：${conversationId}`);
    }

    const evidenceCharId = row ? row.character_id : null;
    const resolvedEvidence = evidenceCharId
      ? resolveEvidenceMessages(db, evidenceCharId, item.evidence, itemErrors)
      : item.evidence;
    const evidence = checkEvidence(db, evidenceCharId, resolvedEvidence, true, context.sessionId, itemErrors);

    if (!row) {
      ownerCharacterIds.push(null);
      for (const message of itemErrors) errors.push(`第 ${seq} 项：${message}`);
      return;
    }

    const after: ConversationAfter = {};
    if (item.title !== undefined) {
      const trimmed = item.title.trim();
      if (!trimmed) itemErrors.push('对话标题 title 不能为空或全为空白');
      else if (trimmed.length > MAX_CONVERSATION_TITLE) {
        itemErrors.push(`对话标题 title 不能超过 ${MAX_CONVERSATION_TITLE} 字`);
      } else if (trimmed !== row.title) {
        after.title = trimmed;
      }
    }
    if (item.ignore_memory !== undefined) {
      const currentIgnore = row.ignore_memory === 1;
      if (item.ignore_memory !== currentIgnore) after.ignore_memory = item.ignore_memory;
    }

    if (Object.keys(after).length === 0) {
      itemErrors.push(`对对话「${row.title || row.id}」（${row.id}）的属性没有实际改动`);
    }

    for (const message of itemErrors) errors.push(`第 ${seq} 项：${message}`);
    if (itemErrors.length > 0) {
      ownerCharacterIds.push(row.character_id);
      return;
    }

    ownerCharacterIds.push(row.character_id);
    prepared.push({
      op: 'update',
      reason,
      evidence,
      confidence: item.confidence,
      before: {
        conversation: {
          id: row.id,
          character_id: row.character_id,
          character_name: row.character_name,
          title: row.title,
          ignore_memory: row.ignore_memory === 1,
        },
      },
      after,
      state: 'pending',
      memoryTargets: [],
      candidateTarget: null,
      warning: null,
    });
  });

  if (errors.length > 0 || prepared.length !== input.items.length) {
    return { ok: false, errors: errors.length > 0 ? errors : ['提案项不完整'] };
  }

  const distinctOwners = new Set(ownerCharacterIds.filter((id): id is string => id !== null));
  const proposalCharacterId = ownerCharacterIds.every(id => id !== null) && distinctOwners.size === 1
    ? [...distinctOwners][0]
    : null;

  return savePreparedProposal(db, proposalCharacterId, summary, prepared, context);
}

export function applyConversationItem(
  db: Database.Database,
  proposal: ProposalRow,
  descriptor: ConversationDescriptor,
  now: string,
): ItemOutcome {
  const target = descriptor.before;
  if (proposal.character_id !== null && proposal.character_id !== target.character_id) {
    return { state: 'stale', detail: `对话 ${target.id} 与提案归属角色不一致，没有修改` };
  }
  const row = loadConversationRow(db, target.id);
  if (!row || row.title !== target.title || (row.ignore_memory === 1) !== target.ignore_memory) {
    return { state: 'stale', detail: `对话「${target.title || target.id}」（${target.id}）的属性在提案生成后已被改动或删除，没有修改` };
  }

  const nextTitle = descriptor.after.title ?? row.title;
  const nextIgnore = descriptor.after.ignore_memory ?? (row.ignore_memory === 1);
  const updatedAt = safeTimestampAfter(now, row.updated_at);
  db.prepare('UPDATE conversations SET title = ?, ignore_memory = ?, updated_at = ? WHERE id = ?')
    .run(nextTitle, nextIgnore ? 1 : 0, updatedAt, row.id);

  return {
    state: 'applied',
    indexIds: [],
    result: emptyApplyResult({
      conversation: { id: row.id, character_id: row.character_id, title: nextTitle, ignore_memory: nextIgnore },
    }),
  };
}

export function undoConversationItem(
  db: Database.Database,
  proposal: ProposalRow,
  descriptor: ConversationDescriptor,
  result: ProposalApplyResult,
  now: string,
): void {
  const target = descriptor.before;
  const applied = result.conversation;
  const row = proposal.character_id !== null && proposal.character_id !== target.character_id
    ? undefined
    : loadConversationRow(db, target.id);
  if (
    !applied || applied.id !== target.id || applied.character_id !== target.character_id || !row
    || row.title !== applied.title || (row.ignore_memory === 1) !== applied.ignore_memory
  ) {
    throw new ProposalUndoConflict(`对话「${target.title || target.id}」（${target.id}）在批准后又被改动或删除，不能撤销`);
  }
  const restoreTitle = 'title' in descriptor.after ? target.title : row.title;
  const restoreIgnore = 'ignore_memory' in descriptor.after ? target.ignore_memory : (row.ignore_memory === 1);
  const updatedAt = safeTimestampAfter(now, row.updated_at);
  db.prepare('UPDATE conversations SET title = ?, ignore_memory = ?, updated_at = ? WHERE id = ?')
    .run(restoreTitle, restoreIgnore ? 1 : 0, updatedAt, row.id);
}
