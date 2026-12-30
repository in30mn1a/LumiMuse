/**
 * Agent 修改提案的对外入口：汇总 5 个垂直提案目标的创建入口，并提供提案视图读取与历史列表查询。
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
  batchNoLongerTrueMemoryIds,
  existingMessageIds,
  loadCandidateTask,
  noLongerTrueMemoryIds,
  type MemoryChainState,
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
import { createPresetProposal, createPresetProposalSchema, type CreatePresetProposalInput } from './proposal-targets/preset';

export {
  MAX_PROPOSAL_ITEMS,
  NO_EVIDENCE_NOTE,
  PROPOSAL_ITEM_OPS,
  candidateTaskSucceeded,
  createCharacter,
  createCharacterProposal,
  createCharacterProposalSchema,
  createCharacterSchema,
  createMemoryProposal,
  createMemoryProposalSchema,
  createMessageProposal,
  createMessageProposalSchema,
  createPresetProposal,
  createPresetProposalSchema,
  createWorksProposal,
  createWorksProposalSchema,
  existingMessageIds,
  loadCandidateTask,
  noLongerTrueMemoryIds,
};

export type {
  CreateCharacterInput,
  CreateCharacterProposalInput,
  CreateMemoryProposalInput,
  CreateMessageProposalInput,
  CreatePresetProposalInput,
  CreateProposalOutcome,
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
    SELECT proposal_id FROM agent_proposal_items WHERE json_extract(before_json, '$.character_creation.id') = ?
  )`;
  const rows = db.prepare(`
    SELECT ${PROPOSAL_COLUMNS} FROM agent_proposals ${filter} ORDER BY id DESC LIMIT ? OFFSET ?
  `).all(...(characterId === null ? [] : [characterId, characterId]), limit + 1, offset) as ProposalRow[];
  return { proposals: hydrateProposalViews(db, rows.slice(0, limit)), has_more: rows.length > limit };
}

interface ParsedProposalItem {
  row: ProposalItemRow;
  before: ProposalBefore;
  after: unknown;
  evidence: ProposalEvidence;
  result: unknown;
  candidateTaskId: number | null | undefined;
}

function hydrateProposalViews(db: Database.Database, proposals: readonly ProposalRow[]): ProposalView[] {
  if (proposals.length === 0) return [];

  const proposalIds = proposals.map(proposal => proposal.id);
  const itemRows = db.prepare(`
    SELECT * FROM agent_proposal_items
    WHERE proposal_id IN (SELECT value FROM json_each(?))
    ORDER BY proposal_id, seq
  `).all(JSON.stringify(proposalIds)) as ProposalItemRow[];

  const itemsByProposal = new Map<number, ProposalItemRow[]>();
  for (const row of itemRows) {
    let list = itemsByProposal.get(row.proposal_id);
    if (!list) {
      list = [];
      itemsByProposal.set(row.proposal_id, list);
    }
    list.push(row);
  }

  const candidateTaskCharIds = new Set<string>();
  const candidateTaskIds = new Set<number>();
  const messageCharIds = new Set<string>();
  const allMessageIds = new Set<string>();
  const memoryCharIds = new Set<string>();
  const allMemoryIds = new Set<string>();
  const memoryRequestsByChar = new Map<string, Set<string>>();

  const prepared = proposals.map(proposal => {
    const parsedItems: ParsedProposalItem[] = (itemsByProposal.get(proposal.id) ?? []).map(row => {
      const before = JSON.parse(row.before_json) as ProposalBefore;
      const after = JSON.parse(row.after_json) as unknown;
      const evidence = JSON.parse(row.evidence_json) as ProposalEvidence;
      const result = row.result_json ? JSON.parse(row.result_json) as unknown : null;
      const descriptor = classifyProposalItem({ op: row.op, before, after });
      const candidateTaskId = descriptor.kind === 'candidate_repair' || descriptor.kind === 'candidate_discard'
        ? descriptor.candidate.task_id
        : undefined;
      if (typeof candidateTaskId === 'number' && proposal.character_id) {
        candidateTaskCharIds.add(proposal.character_id);
        candidateTaskIds.add(candidateTaskId);
      }
      return { row, before, after, evidence, result, candidateTaskId };
    });

    const messageIds = [...new Set(parsedItems.flatMap(item => item.evidence.message_ids))];
    if (proposal.character_id && messageIds.length > 0) {
      messageCharIds.add(proposal.character_id);
      for (const id of messageIds) allMessageIds.add(id);
    }

    const memoryIds = [...new Set(parsedItems.flatMap(item => item.evidence.memory_ids ?? []))];
    if (proposal.character_id && memoryIds.length > 0) {
      memoryCharIds.add(proposal.character_id);
      let charMemorySet = memoryRequestsByChar.get(proposal.character_id);
      if (!charMemorySet) {
        charMemorySet = new Set();
        memoryRequestsByChar.set(proposal.character_id, charMemorySet);
      }
      for (const id of memoryIds) {
        allMemoryIds.add(id);
        charMemorySet.add(id);
      }
    }

    return { proposal, parsedItems, messageIds, memoryIds };
  });

  const candidateTasksByChar = new Map<string, Map<number, ProposalCandidateTask>>();
  if (candidateTaskIds.size > 0) {
    const taskRows = db.prepare(`
      SELECT id, character_id, status, result_committed, result_insert_count
      FROM memory_tasks
      WHERE id IN (SELECT value FROM json_each(?))
        AND character_id IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify([...candidateTaskIds]), JSON.stringify([...candidateTaskCharIds])) as Array<{
      id: number;
      character_id: string;
      status: string;
      result_committed: number;
      result_insert_count: number | null;
    }>;
    for (const row of taskRows) {
      let charTasks = candidateTasksByChar.get(row.character_id);
      if (!charTasks) {
        charTasks = new Map();
        candidateTasksByChar.set(row.character_id, charTasks);
      }
      charTasks.set(row.id, {
        status: row.status,
        result_committed: row.result_committed === 1,
        result_insert_count: row.result_insert_count ?? 0,
      });
    }
  }

  const messagesByChar = new Map<string, Map<string, { message: ProposalEvidenceMessage; order: number }>>();
  if (allMessageIds.size > 0) {
    const messageRows = db.prepare(`
      SELECT c.character_id, m.id, m.role, m.content, m.created_at FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE c.character_id IN (SELECT value FROM json_each(?))
        AND m.id IN (SELECT value FROM json_each(?))
      ORDER BY m.created_at, m.id
    `).all(JSON.stringify([...messageCharIds]), JSON.stringify([...allMessageIds])) as Array<
      ProposalEvidenceMessage & { character_id: string }
    >;
    messageRows.forEach((row, order) => {
      let charMessages = messagesByChar.get(row.character_id);
      if (!charMessages) {
        charMessages = new Map();
        messagesByChar.set(row.character_id, charMessages);
      }
      charMessages.set(row.id, {
        message: { id: row.id, role: row.role, content: row.content, created_at: row.created_at },
        order,
      });
    });
  }

  const memoriesByChar = new Map<
    string,
    Map<string, { memory: Omit<ProposalEvidenceMemory, 'no_longer_true'>; order: number }>
  >();
  let noLongerTrueByChar = new Map<string, Set<string>>();
  if (allMemoryIds.size > 0) {
    const preloadedMeta = new Map<string, Map<string, MemoryChainState | undefined>>();
    for (const [characterId, ids] of memoryRequestsByChar) {
      const charMeta = new Map<string, MemoryChainState | undefined>();
      for (const id of ids) charMeta.set(id, undefined);
      preloadedMeta.set(characterId, charMeta);
    }

    const memoryRows = db.prepare(`
      SELECT character_id, id, content, status, metadata, created_at FROM memories
      WHERE character_id IN (SELECT value FROM json_each(?))
        AND id IN (SELECT value FROM json_each(?))
      ORDER BY created_at, id
    `).all(JSON.stringify([...memoryCharIds]), JSON.stringify([...allMemoryIds])) as Array<{
      character_id: string;
      id: string;
      content: string;
      status: string;
      metadata: string | null;
      created_at: string;
    }>;

    memoryRows.forEach((row, order) => {
      let charMemories = memoriesByChar.get(row.character_id);
      if (!charMemories) {
        charMemories = new Map();
        memoriesByChar.set(row.character_id, charMemories);
      }
      charMemories.set(row.id, {
        memory: { id: row.id, content: row.content, status: row.status, created_at: row.created_at },
        order,
      });
      let charMeta = preloadedMeta.get(row.character_id);
      if (!charMeta) {
        charMeta = new Map();
        preloadedMeta.set(row.character_id, charMeta);
      }
      charMeta.set(row.id, { status: row.status, metadata: row.metadata });
    });

    noLongerTrueByChar = batchNoLongerTrueMemoryIds(db, memoryRequestsByChar, preloadedMeta);
  }

  return prepared.map(({ proposal, parsedItems, messageIds, memoryIds }): ProposalView => {
    const items = parsedItems.map(({ row, before, after, evidence, result, candidateTaskId }): ProposalItemView => ({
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
      result,
      applied_at: row.applied_at,
      ...(candidateTaskId !== undefined && proposal.character_id
        ? {
            current_candidate_task: candidateTaskId === null
              ? null
              : candidateTasksByChar.get(proposal.character_id)?.get(candidateTaskId) ?? null,
          }
        : {}),
    }));

    const charMessages = proposal.character_id ? messagesByChar.get(proposal.character_id) : undefined;
    const evidenceMessages = !charMessages || messageIds.length === 0
      ? []
      : messageIds
        .map(id => charMessages.get(id))
        .filter((entry): entry is { message: ProposalEvidenceMessage; order: number } => entry !== undefined)
        .sort((a, b) => a.order - b.order)
        .map(entry => entry.message);

    const charMemories = proposal.character_id ? memoriesByChar.get(proposal.character_id) : undefined;
    const charNoLongerTrue = proposal.character_id ? noLongerTrueByChar.get(proposal.character_id) : undefined;
    const evidenceMemories = !charMemories || memoryIds.length === 0
      ? []
      : memoryIds
        .map(id => charMemories.get(id))
        .filter((entry): entry is { memory: Omit<ProposalEvidenceMemory, 'no_longer_true'>; order: number } => entry !== undefined)
        .sort((a, b) => a.order - b.order)
        .map(({ memory }): ProposalEvidenceMemory => ({
          ...memory,
          no_longer_true: charNoLongerTrue?.has(memory.id) ?? false,
        }));

    return { ...proposal, items, evidence_messages: evidenceMessages, evidence_memories: evidenceMemories };
  });
}
