/**
 * Agent 修改提案的对外入口：汇总各垂直提案目标的创建入口，并提供提案视图读取与历史列表查询。
 *
 * 提案只写 agent_proposals / agent_proposal_items，不碰角色卡或记忆；批准与撤销见 proposal-apply.ts。
 * 各目标领域的创建校验、批准写入与冲突撤销分别聚在 ./proposal-targets/*。
 */
import type Database from 'better-sqlite3';
import {
  MAX_PROPOSAL_ITEMS,
  NO_EVIDENCE_NOTE,
  PROPOSAL_ITEM_OPS,
  candidateTaskSucceeded,
  classifyProposalItem,
  type CreateProposalOutcome,
  type CreatedProposalItem,
  type PresetEntryAfter,
  type PresetEntryBefore,
  type PresetEntryCreateAfter,
  type PresetEntryCreationBefore,
  type PresetEntryDeletionBefore,
  type PresetEntryFullSnapshot,
  type PresetScriptAfter,
  type PresetScriptBefore,
  type PresetSettingsAfter,
  type PresetSettingsBefore,
  type PresetTextEdit,
  type ProposalBefore,
  type ProposalCandidateTarget,
  type ProposalCandidateTask,
  type ProposalCharacterTarget,
  type ProposalEvidence,
  type ProposalEvidenceMemory,
  type ProposalEvidenceMessage,
  type ProposalItemOp,
  type ProposalItemRow,
  type ProposalItemState,
  type ProposalItemView,
  type ProposalMemoryFields,
  type ProposalMemoryTarget,
  type ProposalMessageTarget,
  type ProposalRepairAfter,
  type ProposalRow,
  type ProposalStatus,
  type ProposalView,
  type ProposalWorkFields,
} from './proposal-descriptor';
import { existingMessageIds, loadCandidateTask, noLongerTrueMemoryIds } from './proposal-shared';
import { createMemoryProposal, createMemoryProposalSchema, type CreateMemoryProposalInput } from './proposal-targets/memory';
import {
  createCharacter,
  createCharacterProposal,
  createCharacterProposalSchema,
  createCharacterSchema,
  type CreateCharacterInput,
  type CreateCharacterProposalInput,
} from './proposal-targets/character';
import { createMessageProposal, createMessageProposalSchema, type CreateMessageProposalInput } from './proposal-targets/message';
import { createWorksProposal, createWorksProposalSchema, type CreateWorksProposalInput } from './proposal-targets/works';
import {
  createPreset,
  createPresetProposal,
  createPresetProposalSchema,
  createPresetSchema,
  type CreatePresetInput,
  type CreatePresetProposalInput,
} from './proposal-targets/preset';
import {
  createTaskModelProposal,
  createTaskModelProposalSchema,
  type CreateTaskModelProposalInput,
} from './proposal-targets/task-model';
import {
  createCharacterConfigProposal,
  createCharacterConfigProposalSchema,
  type CreateCharacterConfigProposalInput,
} from './proposal-targets/character-config';
import {
  createConversationProposal,
  createConversationProposalSchema,
  type CreateConversationProposalInput,
} from './proposal-targets/conversation';
import {
  createMemoryProfileProposal,
  createMemoryProfileProposalSchema,
  type CreateMemoryProfileProposalInput,
} from './proposal-targets/memory-profile';
import {
  createCreativeConfigProposal,
  createCreativeConfigProposalSchema,
  type CreateCreativeConfigProposalInput,
} from './proposal-targets/creative-config';

export {
  MAX_PROPOSAL_ITEMS,
  NO_EVIDENCE_NOTE,
  PROPOSAL_ITEM_OPS,
  candidateTaskSucceeded,
  createCharacter,
  createCharacterConfigProposal,
  createCharacterConfigProposalSchema,
  createCharacterProposal,
  createCharacterProposalSchema,
  createCharacterSchema,
  createConversationProposal,
  createConversationProposalSchema,
  createCreativeConfigProposal,
  createCreativeConfigProposalSchema,
  createMemoryProfileProposal,
  createMemoryProfileProposalSchema,
  createMemoryProposal,
  createMemoryProposalSchema,
  createMessageProposal,
  createMessageProposalSchema,
  createPreset,
  createPresetProposal,
  createPresetProposalSchema,
  createPresetSchema,
  createTaskModelProposal,
  createTaskModelProposalSchema,
  createWorksProposal,
  createWorksProposalSchema,
  existingMessageIds,
  loadCandidateTask,
  noLongerTrueMemoryIds,
};

export type {
  CreateCharacterConfigProposalInput,
  CreateCharacterInput,
  CreateCharacterProposalInput,
  CreateConversationProposalInput,
  CreateCreativeConfigProposalInput,
  CreateMemoryProfileProposalInput,
  CreateMemoryProposalInput,
  CreateMessageProposalInput,
  CreatePresetInput,
  CreatePresetProposalInput,
  CreateProposalOutcome,
  CreateTaskModelProposalInput,
  CreateWorksProposalInput,
  CreatedProposalItem,
  PresetEntryAfter,
  PresetEntryBefore,
  PresetEntryCreateAfter,
  PresetEntryCreationBefore,
  PresetEntryDeletionBefore,
  PresetEntryFullSnapshot,
  PresetScriptAfter,
  PresetScriptBefore,
  PresetSettingsAfter,
  PresetSettingsBefore,
  PresetTextEdit,
  ProposalBefore,
  ProposalCandidateTarget,
  ProposalCandidateTask,
  ProposalCharacterTarget,
  ProposalEvidence,
  ProposalEvidenceMemory,
  ProposalEvidenceMessage,
  ProposalItemOp,
  ProposalItemRow,
  ProposalItemState,
  ProposalItemView,
  ProposalMemoryFields,
  ProposalMemoryTarget,
  ProposalMessageTarget,
  ProposalRepairAfter,
  ProposalRow,
  ProposalStatus,
  ProposalView,
  ProposalWorkFields,
};

export function listProposalItems(db: Database.Database, proposalId: number): ProposalItemRow[] {
  return db.prepare('SELECT * FROM agent_proposal_items WHERE proposal_id = ? ORDER BY seq').all(proposalId) as ProposalItemRow[];
}

const PROPOSAL_COLUMNS = 'id, session_id, character_id, summary, status, created_at, decided_at';

export function getProposalView(db: Database.Database, proposalId: number): ProposalView | null {
  const proposal = db.prepare(`SELECT ${PROPOSAL_COLUMNS} FROM agent_proposals WHERE id = ?`)
    .get(proposalId) as ProposalRow | undefined;
  return proposal ? toProposalView(db, proposal) : null;
}

/** 修改历史：新的在前。会话删除后提案仍在，从这里查看和撤销。 */
export function listProposalViews(
  db: Database.Database,
  characterId: string | null,
  limit: number,
  offset: number,
): { proposals: ProposalView[]; has_more: boolean } {
  const filter = characterId === null ? '' : `WHERE character_id = ? OR id IN (
    SELECT proposal_id FROM agent_proposal_items
    WHERE ? IN (
      json_extract(before_json, '$.character_creation.id'),
      json_extract(before_json, '$.character.id'),
      json_extract(before_json, '$.character_task_models.id'),
      json_extract(before_json, '$.character_config.id'),
      json_extract(before_json, '$.conversation.character_id'),
      json_extract(before_json, '$.memory_profile.character_id'),
      json_extract(before_json, '$.memory_profile_rollback.character_id')
    )
  )`;
  const rows = db.prepare(`
    SELECT ${PROPOSAL_COLUMNS} FROM agent_proposals ${filter} ORDER BY id DESC LIMIT ? OFFSET ?
  `).all(...(characterId === null ? [] : [characterId, characterId]), limit + 1, offset) as ProposalRow[];
  return { proposals: rows.slice(0, limit).map(row => toProposalView(db, row)), has_more: rows.length > limit };
}

function toProposalView(db: Database.Database, proposal: ProposalRow): ProposalView {
  const items = listProposalItems(db, proposal.id).map((row): ProposalItemView => {
    const before = JSON.parse(row.before_json) as ProposalBefore;
    const after = JSON.parse(row.after_json) as unknown;
    const descriptor = classifyProposalItem({ op: row.op, before, after });
    const candidateTaskId = descriptor.kind === 'candidate_repair' || descriptor.kind === 'candidate_discard'
      ? descriptor.candidate.task_id
      : undefined;
    return {
      id: row.id,
      seq: row.seq,
      op: row.op,
      reason: row.reason,
      evidence: JSON.parse(row.evidence_json) as ProposalEvidence,
      confidence: row.confidence,
      before,
      after,
      state: row.state,
      reject_reason: row.reject_reason,
      result: row.result_json ? JSON.parse(row.result_json) as unknown : null,
      applied_at: row.applied_at,
      ...(candidateTaskId !== undefined && proposal.character_id
        ? { current_candidate_task: loadCandidateTask(db, proposal.character_id, candidateTaskId) }
        : {}),
    };
  });
  const messageIds = [...new Set(items.flatMap(item => item.evidence.message_ids))];
  // 多角色的角色卡提案没有绑定角色，依据消息分属各项的角色
  const evidenceCharacterIds = proposal.character_id
    ? [proposal.character_id]
    : items.flatMap(item => {
      const descriptor = classifyProposalItem(item);
      if (descriptor.kind === 'character_update') return [descriptor.character.id];
      if (descriptor.kind === 'character_task_models_update') return [descriptor.before.id];
      if (descriptor.kind === 'character_config_update') return [descriptor.before.id];
      if (descriptor.kind === 'conversation_update') return [descriptor.before.character_id];
      if (descriptor.kind === 'memory_profile_update') return [descriptor.before.character_id];
      if (descriptor.kind === 'memory_profile_rollback') return [descriptor.before.character_id];
      return [];
    });
  const evidenceMessages = messageIds.length === 0 ? [] : db.prepare(`
    SELECT m.id, m.role, m.content, m.created_at FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.character_id IN (SELECT value FROM json_each(?)) AND m.id IN (SELECT value FROM json_each(?))
    ORDER BY m.created_at, m.id
  `).all(JSON.stringify(evidenceCharacterIds), JSON.stringify(messageIds)) as ProposalEvidenceMessage[];
  const memoryIds = [...new Set(items.flatMap(item => item.evidence.memory_ids ?? []))];
  const noLongerTrue = memoryIds.length === 0 || !proposal.character_id
    ? new Set<string>()
    : noLongerTrueMemoryIds(db, proposal.character_id, memoryIds);
  const evidenceMemories = memoryIds.length === 0 ? [] : (db.prepare(`
    SELECT id, content, status, created_at FROM memories
    WHERE character_id = ? AND id IN (SELECT value FROM json_each(?))
    ORDER BY created_at, id
  `).all(proposal.character_id, JSON.stringify(memoryIds)) as Omit<ProposalEvidenceMemory, 'no_longer_true'>[])
    .map((memory): ProposalEvidenceMemory => ({ ...memory, no_longer_true: noLongerTrue.has(memory.id) }));
  return { ...proposal, items, evidence_messages: evidenceMessages, evidence_memories: evidenceMemories };
}
