/**
 * 提案目标 · 聊天历史消息正文修改：
 * 集中管理创建校验、批准写入与冲突撤销。
 */
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { applyMessageEdit } from '@/lib/message-mutations';
import { MAX_MESSAGE_CONTENT } from '@/lib/schemas';
import { messageEditFidelityIssues } from '../content-fidelity';
import {
  MAX_PROPOSAL_ITEMS,
  type CreateProposalOutcome,
  type ProposalItemDescriptor,
  type ProposalMessageTarget,
  type ProposalRow,
} from '../proposal-descriptor';
import {
  MAX_REASON,
  MAX_SUMMARY,
  ProposalUndoConflict,
  checkEvidence,
  emptyApplyResult,
  evidenceSchema,
  fidelityWarning,
  requireCharacterId,
  requireCharacterIdForUndo,
  resolveEvidenceMessages,
  resolveScopedPrefixes,
  savePreparedProposal,
  type ItemOutcome,
  type PreparedItem,
  type ProposalApplyResult,
  type ProposalCreateContext,
} from '../proposal-shared';

export const createMessageProposalSchema = z.strictObject({
  summary: z.string().max(MAX_SUMMARY).describe('一句话概括这份消息修改提案'),
  items: z.array(z.strictObject({
    message_id: z.string().min(1).describe('要修改的聊天消息 ID，先用 read_messages 或 search_messages 读到原文'),
    content: z.string().max(MAX_MESSAGE_CONTENT, `正文不能超过 ${MAX_MESSAGE_CONTENT} 字`)
      .describe('修改后的完整正文，不是片段；没有改动的部分逐字保留'),
    reason: z.string().max(MAX_REASON).describe('为什么这样改，写给主人看'),
    evidence: evidenceSchema.optional(),
    confidence: z.number().min(0).max(1).describe('对这项建议的把握（0–1）'),
  })).min(1).max(MAX_PROPOSAL_ITEMS).describe('每项修改一条消息，须属于同一个角色的对话'),
});
export type CreateMessageProposalInput = z.infer<typeof createMessageProposalSchema>;

type MessageDescriptor = Extract<ProposalItemDescriptor, { target: 'message' }>;

/** 消息整行，限定在该角色的对话里。 */
function loadCharacterMessage(
  db: Database.Database,
  characterId: string,
  messageId: string,
): (Record<string, unknown> & { content: string }) | undefined {
  return db.prepare(`
    SELECT m.* FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE m.id = ? AND c.character_id = ?
  `).get(messageId, characterId) as (Record<string, unknown> & { content: string }) | undefined;
}

/**
 * 创建聊天消息正文的修改建议，每项一条消息，沿用提案批准流程，创建时不写 messages。
 * 只改用户和角色发言的正文；附件、版本切换和删除仍在聊天界面操作。
 */
export function createMessageProposal(
  db: Database.Database,
  input: CreateMessageProposalInput,
  context: ProposalCreateContext,
): CreateProposalOutcome {
  const errors: string[] = [];
  const summary = input.summary.trim();
  if (!summary) errors.push('缺少提案概述（summary）');

  let characterId: string | null = null;
  const claims = new Map<string, number>();
  const prepared: PreparedItem[] = [];
  input.items.forEach((item, index) => {
    const seq = index + 1;
    const itemErrors: string[] = [];
    const reason = item.reason.trim();
    if (!reason) itemErrors.push('缺少理由');
    const messageId = resolveScopedPrefixes(db, { kind: 'messages' }, [item.message_id], '消息 ID', itemErrors)[0];
    const row = itemErrors.length > 0 ? undefined : db.prepare(`
      SELECT m.id, m.conversation_id, m.role, m.content, c.character_id
      FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.id = ?
    `).get(messageId) as (ProposalMessageTarget & { character_id: string }) | undefined;
    if (itemErrors.length === 0 && !row) itemErrors.push(`消息 ${messageId} 不存在`);
    if (row) {
      if (row.role !== 'user' && row.role !== 'assistant') {
        itemErrors.push(`消息 ${row.id} 的角色是 ${row.role}，只能修改用户和角色的发言`);
      }
      if (characterId === null) characterId = row.character_id;
      else if (row.character_id !== characterId) itemErrors.push(`消息 ${row.id} 属于另一个角色的对话，一份提案只能修改同一个角色的消息`);
      const claimedBy = claims.get(row.id);
      if (claimedBy !== undefined) itemErrors.push(`消息 ${row.id} 已在第 ${claimedBy} 项中修改`);
      else claims.set(row.id, seq);
      if (!item.content.trim()) itemErrors.push('正文不能为空；删除消息请主人在聊天界面操作');
      else if (item.content === row.content) itemErrors.push(`对消息 ${row.id} 没有实际改动`);
      const resolvedEvidence = resolveEvidenceMessages(db, row.character_id, item.evidence, itemErrors);
      // 被改的消息自己说明不了为什么要改它
      if (resolvedEvidence?.message_ids?.includes(row.id)) {
        itemErrors.push('依据不能是被修改的消息本身：给出别的消息，或把主人的原话写进 owner_quote');
      }
      const evidence = checkEvidence(db, row.character_id, resolvedEvidence, true, context.sessionId, itemErrors);
      if (itemErrors.length === 0) {
        prepared.push({
          op: 'update', reason, evidence, confidence: item.confidence,
          before: { message: { id: row.id, conversation_id: row.conversation_id, role: row.role, content: row.content } },
          after: { content: item.content },
          state: 'pending', memoryTargets: [], candidateTarget: null,
          warning: fidelityWarning(messageEditFidelityIssues(item.content, row.content)),
        });
      }
    }
    for (const message of itemErrors) errors.push(`第 ${seq} 项：${message}`);
  });
  if (errors.length > 0) return { ok: false, errors };
  return savePreparedProposal(db, characterId, summary, prepared, context);
}

export function applyMessageItem(
  db: Database.Database,
  proposal: ProposalRow,
  descriptor: MessageDescriptor,
): ItemOutcome {
  const characterId = requireCharacterId(proposal);
  const target = descriptor.message;
  const current = loadCharacterMessage(db, characterId, target.id);
  if (!current || current.content !== target.content) {
    return { state: 'stale', detail: `消息 ${target.id} 在提案生成后已被改动或删除，没有修改` };
  }
  const { content } = descriptor.after;
  // 不清理正文里不再引用的本地图片：撤销要能原样恢复，孤儿文件留给维护页检测
  applyMessageEdit(db, current, { content });
  return {
    state: 'applied',
    indexIds: [],
    result: emptyApplyResult({ message: { id: target.id, content } }),
  };
}

export function undoMessageItem(
  db: Database.Database,
  proposal: ProposalRow,
  descriptor: MessageDescriptor,
  result: ProposalApplyResult,
): void {
  const characterId = requireCharacterIdForUndo(proposal);
  const applied = result.message;
  const current = loadCharacterMessage(db, characterId, descriptor.message.id);
  if (!applied || applied.id !== descriptor.message.id || !current || current.content !== applied.content) {
    throw new ProposalUndoConflict(`消息 ${descriptor.message.id} 在批准后又被改动或删除，不能撤销`);
  }
  applyMessageEdit(db, current, { content: descriptor.message.content });
}
