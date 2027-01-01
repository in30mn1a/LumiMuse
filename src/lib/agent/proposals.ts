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
import {
  candidateTaskScopeKey,
  existingMessageIds,
  loadCandidateTask,
  loadCandidateTasks,
  memoryScopeKey,
  noLongerTrueMemoryIds,
  noLongerTrueMemoryKeys,
  type MemoryStatusMeta,
} from './proposal-shared';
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
  return proposal ? hydrateProposalViews(db, [proposal])[0] : null;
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
    WHERE COALESCE(
      json_extract(before_json, '$.character_creation.id'),
      json_extract(before_json, '$.character.id'),
      json_extract(before_json, '$.character_task_models.id'),
      json_extract(before_json, '$.character_config.id'),
      json_extract(before_json, '$.conversation.character_id'),
      json_extract(before_json, '$.memory_profile.character_id'),
      json_extract(before_json, '$.memory_profile_rollback.character_id')
    ) = ?
  )`;
  const rows = db.prepare(`
    SELECT ${PROPOSAL_COLUMNS} FROM agent_proposals ${filter} ORDER BY id DESC LIMIT ? OFFSET ?
  `).all(...(characterId === null ? [] : [characterId, characterId]), limit + 1, offset) as ProposalRow[];
  const pageRows = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  return {
    proposals: pageRows.length === 0 ? [] : hydrateProposalViews(db, pageRows),
    has_more: hasMore,
  };
}

function hydrateProposalViews(db: Database.Database, proposals: readonly ProposalRow[]): ProposalView[] {
  if (proposals.length === 0) return [];

  const proposalIds = proposals.map(proposal => proposal.id);
  const itemRows = db.prepare(`
    SELECT * FROM agent_proposal_items
    WHERE proposal_id IN (SELECT value FROM json_each(?))
    ORDER BY proposal_id, seq
  `).all(JSON.stringify(proposalIds)) as ProposalItemRow[];

  const itemsByProposalId = new Map<number, ProposalItemRow[]>();
  for (const row of itemRows) {
    let list = itemsByProposalId.get(row.proposal_id);
    if (!list) {
      list = [];
      itemsByProposalId.set(row.proposal_id, list);
    }
    list.push(row);
  }

  interface ParsedItemEntry {
    base: ProposalItemView;
    candidateTaskId: number | null | undefined;
  }

  const candidateTaskRequests: { characterId: string; taskId: number }[] = [];
  const parsedItemsPerProposal: ParsedItemEntry[][] = [];
  const evidenceCharacterIdsPerProposal: Set<string>[] = [];
  const proposalsByMessageId = new Map<string, number[]>();
  const allMessageIds = new Set<string>();
  const allMessageCharacterIds = new Set<string>();

  const proposalsByMemoryKey = new Map<string, number[]>();
  const allMemoryIds = new Set<string>();
  const allMemoryCharacterIds = new Set<string>();

  for (let proposalIndex = 0; proposalIndex < proposals.length; proposalIndex += 1) {
    const proposal = proposals[proposalIndex];
    const rows = itemsByProposalId.get(proposal.id) ?? [];
    const parsedItems: ParsedItemEntry[] = [];
    const messageIds = new Set<string>();
    const memoryIds = new Set<string>();
    // 多角色的角色卡提案没有绑定角色，依据消息分属各项的角色
    const evidenceCharacterIds = new Set<string>(proposal.character_id ? [proposal.character_id] : []);

    for (const row of rows) {
      const before = JSON.parse(row.before_json) as ProposalBefore;
      const after = JSON.parse(row.after_json) as unknown;
      const evidence = JSON.parse(row.evidence_json) as ProposalEvidence;
      const descriptor = classifyProposalItem({ op: row.op, before, after });
      const candidateTaskId = descriptor.kind === 'candidate_repair' || descriptor.kind === 'candidate_discard'
        ? descriptor.candidate.task_id
        : undefined;
      if (candidateTaskId !== undefined && candidateTaskId !== null && proposal.character_id) {
        candidateTaskRequests.push({ characterId: proposal.character_id, taskId: candidateTaskId });
      }
      if (!proposal.character_id) {
        if (descriptor.kind === 'character_update') {
          evidenceCharacterIds.add(descriptor.character.id);
        } else if (descriptor.kind === 'character_task_models_update') {
          evidenceCharacterIds.add(descriptor.before.id);
        } else if (descriptor.kind === 'character_config_update') {
          evidenceCharacterIds.add(descriptor.before.id);
        } else if (descriptor.kind === 'conversation_update') {
          evidenceCharacterIds.add(descriptor.before.character_id);
        } else if (descriptor.kind === 'memory_profile_update') {
          evidenceCharacterIds.add(descriptor.before.character_id);
        } else if (descriptor.kind === 'memory_profile_rollback') {
          evidenceCharacterIds.add(descriptor.before.character_id);
        }
      }
      for (const messageId of evidence.message_ids) messageIds.add(messageId);
      for (const memoryId of evidence.memory_ids ?? []) memoryIds.add(memoryId);

      parsedItems.push({
        candidateTaskId,
        base: {
          id: row.id,
          seq: row.seq,
          op: row.op,
          reason: row.reason,
          evidence,
          confidence: row.confidence,
          before,
          after,
          state: row.state,
          reject_reason: row.reject_reason,
          result: row.result_json ? JSON.parse(row.result_json) as unknown : null,
          applied_at: row.applied_at,
        },
      });
    }

    parsedItemsPerProposal.push(parsedItems);
    evidenceCharacterIdsPerProposal.push(evidenceCharacterIds);

    if (messageIds.size > 0 && evidenceCharacterIds.size > 0) {
      for (const characterId of evidenceCharacterIds) allMessageCharacterIds.add(characterId);
      for (const messageId of messageIds) {
        allMessageIds.add(messageId);
        let indices = proposalsByMessageId.get(messageId);
        if (!indices) {
          indices = [];
          proposalsByMessageId.set(messageId, indices);
        }
        indices.push(proposalIndex);
      }
    }

    if (memoryIds.size > 0 && proposal.character_id) {
      allMemoryCharacterIds.add(proposal.character_id);
      for (const memoryId of memoryIds) {
        allMemoryIds.add(memoryId);
        const key = memoryScopeKey(proposal.character_id, memoryId);
        let indices = proposalsByMemoryKey.get(key);
        if (!indices) {
          indices = [];
          proposalsByMemoryKey.set(key, indices);
        }
        indices.push(proposalIndex);
      }
    }
  }

  const candidateTasks = loadCandidateTasks(db, candidateTaskRequests);

  const evidenceMessagesPerProposal: ProposalEvidenceMessage[][] = proposals.map(() => []);
  if (allMessageIds.size > 0 && allMessageCharacterIds.size > 0) {
    const messageRows = db.prepare(`
      SELECT m.id, m.role, m.content, m.created_at, c.character_id FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE c.character_id IN (SELECT value FROM json_each(?)) AND m.id IN (SELECT value FROM json_each(?))
      ORDER BY m.created_at, m.id
    `).all(JSON.stringify([...allMessageCharacterIds]), JSON.stringify([...allMessageIds])) as (ProposalEvidenceMessage & {
      character_id: string;
    })[];
    for (const row of messageRows) {
      const indices = proposalsByMessageId.get(row.id);
      if (!indices) continue;
      for (const proposalIndex of indices) {
        if (!evidenceCharacterIdsPerProposal[proposalIndex].has(row.character_id)) continue;
        evidenceMessagesPerProposal[proposalIndex].push({
          id: row.id,
          role: row.role,
          content: row.content,
          created_at: row.created_at,
        });
      }
    }
  }

  const evidenceMemoriesPerProposal: ProposalEvidenceMemory[][] = proposals.map(() => []);
  if (allMemoryIds.size > 0 && allMemoryCharacterIds.size > 0) {
    const memoryRows = db.prepare(`
      SELECT id, character_id, content, status, metadata, created_at FROM memories
      WHERE character_id IN (SELECT value FROM json_each(?)) AND id IN (SELECT value FROM json_each(?))
      ORDER BY created_at, id
    `).all(JSON.stringify([...allMemoryCharacterIds]), JSON.stringify([...allMemoryIds])) as {
      id: string;
      character_id: string;
      content: string;
      status: string;
      metadata: string | null;
      created_at: string;
    }[];

    const preloadedMemories = new Map<string, MemoryStatusMeta>();
    const chainTargets: { characterId: string; id: string }[] = [];
    for (const row of memoryRows) {
      const key = memoryScopeKey(row.character_id, row.id);
      if (!proposalsByMemoryKey.has(key)) continue;
      preloadedMemories.set(key, { status: row.status, metadata: row.metadata });
      chainTargets.push({ characterId: row.character_id, id: row.id });
    }
    const noLongerTrueKeys = noLongerTrueMemoryKeys(db, chainTargets, preloadedMemories);

    for (const row of memoryRows) {
      const key = memoryScopeKey(row.character_id, row.id);
      const indices = proposalsByMemoryKey.get(key);
      if (!indices) continue;
      const noLongerTrue = noLongerTrueKeys.has(key);
      for (const proposalIndex of indices) {
        evidenceMemoriesPerProposal[proposalIndex].push({
          id: row.id,
          content: row.content,
          status: row.status,
          created_at: row.created_at,
          no_longer_true: noLongerTrue,
        });
      }
    }
  }

  return proposals.map((proposal, proposalIndex): ProposalView => {
    const items = parsedItemsPerProposal[proposalIndex].map(({ base, candidateTaskId }): ProposalItemView => {
      if (candidateTaskId === undefined || !proposal.character_id) return base;
      const currentCandidateTask = candidateTaskId === null
        ? null
        : (candidateTasks.get(candidateTaskScopeKey(proposal.character_id, candidateTaskId)) ?? null);
      return { ...base, current_candidate_task: currentCandidateTask };
    });
    return {
      ...proposal,
      items,
      evidence_messages: evidenceMessagesPerProposal[proposalIndex],
      evidence_memories: evidenceMemoriesPerProposal[proposalIndex],
    };
  });
}
