/**
 * 提案目标 · 记忆 & 待修复提取候选：
 * 集中管理创建校验、批准写入、修订记录与冲突撤销。
 */
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { executeMemorySummaryArchive, undoMemorySummaryArchiveBatch } from '@/lib/memory-archive';
import { invalidateMemoryTokenCache } from '@/lib/memory-engine';
import { executeMemoryMerge, getMergeSourceIssue, undoMemoryMergeBatch, type MemoryMergeSourceIssue } from '@/lib/memory-merge';
import {
  applyMemoryUpdate,
  createMemoryRow,
  memoryBusinessSnapshot,
  type MemoryBusinessSnapshot,
} from '@/lib/memory-mutations';
import { normalizeTags } from '@/lib/memory-tag-spec';
import { getMemorySourceAttribution } from '@/lib/metadata';
import { MAX_MEMORY_CONTENT, MAX_TAG_LENGTH, MAX_TAGS, type MemoryUpdate } from '@/lib/schemas';
import { MEMORY_CATEGORIES, MEMORY_KINDS, type MemoryCategory, type MemoryStatus } from '@/types';
import { contentFidelityIssues, findSourceNotePhrases } from '../content-fidelity';
import {
  MAX_PROPOSAL_ITEMS,
  candidateTaskSucceeded,
  type CreateProposalOutcome,
  type ProposalBefore,
  type ProposalCandidateTask,
  type ProposalEvidence,
  type ProposalItemDescriptor,
  type ProposalItemRow,
  type ProposalMemoryFields,
  type ProposalMemoryTarget,
  type ProposalRepairAfter,
  type ProposalRow,
} from '../proposal-descriptor';
import {
  MAX_REASON,
  MAX_SUMMARY,
  ProposalUndoConflict,
  checkEvidence,
  emptyApplyResult,
  evidenceSchema,
  existingMessageIds,
  fidelityWarning,
  isObject,
  loadCandidateTask,
  placeholders,
  requireCharacterId,
  requireCharacterIdForUndo,
  resolveScopedPrefixes,
  sameStringSet,
  savePreparedProposal,
  type ItemOutcome,
  type PreparedItem,
  type ProposalApplyResult,
  type ProposalCreateContext,
} from '../proposal-shared';

const MAX_TARGET_IDS = 500;

/** 模型可以提议的操作。 */
const PROPOSABLE_OPS = [
  'create',
  'update',
  'retire',
  'merge',
  'archive',
  'repair_candidate',
  'discard_candidate',
  'report_conflict',
] as const;
type ProposableOp = (typeof PROPOSABLE_OPS)[number];

// MEMORY_CATEGORIES 声明为普通数组，z.enum 需要非空元组类型
const CATEGORY_VALUES = MEMORY_CATEGORIES as [MemoryCategory, ...MemoryCategory[]];

/** 未知字段直接拒绝：模型以为改了状态或 metadata、实际却被丢弃，比报错更糟。 */
const memoryFieldsSchema = z.strictObject({
  content: z.string().max(MAX_MEMORY_CONTENT, `正文不能超过 ${MAX_MEMORY_CONTENT} 字`).optional(),
  category: z.enum(CATEGORY_VALUES).optional(),
  tags: z.array(z.string().max(MAX_TAG_LENGTH)).max(MAX_TAGS).optional(),
  memory_kind: z.enum(MEMORY_KINDS).optional(),
  importance: z.number().min(0).max(1).optional(),
  emotional_weight: z.number().min(0).max(1).optional(),
  pinned: z.boolean().optional(),
  source_msg_ids: z.array(z.string().trim().min(1)).optional()
    .describe('仅 update：替换完整来源消息 ID 列表；空数组清空，未提供则不修改来源'),
});
type MemoryFields = z.infer<typeof memoryFieldsSchema>;
type MemoryField = keyof MemoryFields;

const ALL_FIELDS: readonly MemoryField[] = [
  'content', 'category', 'tags', 'memory_kind', 'importance', 'emotional_weight', 'pinned',
];
const UPDATE_FIELDS: readonly MemoryField[] = [...ALL_FIELDS, 'source_msg_ids'];

const proposalItemSchema = z.object({
  op: z.enum(PROPOSABLE_OPS),
  memory_id: z.string().min(1).optional().describe('update、retire 的目标记忆 ID'),
  memory_ids: z.array(z.string().min(1)).max(MAX_TARGET_IDS).optional()
    .describe('merge、archive、report_conflict 涉及的记忆 ID'),
  candidate_id: z.number().int().positive().optional().describe('repair_candidate、discard_candidate 的待修复记录 ID'),
  fields: memoryFieldsSchema.optional().describe('新值；update 只写要改的字段'),
  memories: z.array(memoryFieldsSchema).min(1).max(MAX_PROPOSAL_ITEMS).optional()
    .describe('repair_candidate 补回的记忆，每条必填 content、category'),
  reason: z.string().max(MAX_REASON).describe('为什么这样改，写给主人看'),
  evidence: evidenceSchema.optional(),
  confidence: z.number().min(0).max(1).describe('你对这项建议的把握（0–1），不是记忆本身的置信度'),
});

export const createMemoryProposalSchema = z.object({
  character_id: z.string().min(1).describe('记忆所属角色 ID'),
  summary: z.string().max(MAX_SUMMARY).describe('一句话概括这份提案'),
  items: z.array(proposalItemSchema).min(1).max(MAX_PROPOSAL_ITEMS),
});
export type CreateMemoryProposalInput = z.infer<typeof createMemoryProposalSchema>;
type ProposalItemInput = CreateMemoryProposalInput['items'][number];

type MemoryDescriptor = Extract<ProposalItemDescriptor, { target: 'memory' }>;

interface OpRule {
  memoryId: boolean;
  memoryIds: boolean;
  candidateId: boolean;
  memories: boolean;
  /** 允许的 fields 键；null 表示不接受 fields */
  fields: readonly MemoryField[] | null;
  /** required：必须有依据；content：改正文或来源时必须有依据；optional：给了就校验 */
  evidence: 'required' | 'content' | 'optional';
}

const NO_TARGETS = { memoryId: false, memoryIds: false, candidateId: false, memories: false } as const;

const OP_RULES: Record<ProposableOp, OpRule> = {
  create: { ...NO_TARGETS, fields: ALL_FIELDS, evidence: 'required' },
  update: { ...NO_TARGETS, memoryId: true, fields: UPDATE_FIELDS, evidence: 'content' },
  retire: { ...NO_TARGETS, memoryId: true, fields: null, evidence: 'required' },
  merge: {
    ...NO_TARGETS, memoryIds: true,
    fields: ['content', 'category', 'tags', 'memory_kind', 'importance'], evidence: 'required',
  },
  archive: { ...NO_TARGETS, memoryIds: true, fields: ['content'], evidence: 'required' },
  repair_candidate: { ...NO_TARGETS, candidateId: true, memories: true, fields: null, evidence: 'required' },
  discard_candidate: { ...NO_TARGETS, candidateId: true, fields: null, evidence: 'optional' },
  report_conflict: { ...NO_TARGETS, memoryIds: true, fields: null, evidence: 'required' },
};

const MERGE_ISSUE_TEXT: Record<Exclude<MemoryMergeSourceIssue, 'not_found'>, string> = {
  not_active: '不是 active 状态，不能合并',
  pinned: '已钉选，不能合并',
  reserved: '已参与过合并或归档，不能再合并',
};

const MEMORY_UPDATE_ALLOWED_STATUSES: ReadonlySet<string> = new Set(['active', 'archived', 'summarized']);

interface MemoryRow {
  id: string;
  character_id: string;
  content: string;
  category: string;
  confidence: number;
  tags: string;
  source_msg_ids: string;
  memory_kind: string;
  importance: number;
  emotional_weight: number;
  status: string;
  pinned: number;
  metadata: string;
}

interface CandidateRow {
  id: number;
  character_id: string;
  status: string;
  task_id: number | null;
  conversation_id: string | null;
  error_reason: string | null;
  task_status: string | null;
  task_result_committed: number | null;
  task_result_insert_count: number | null;
  task_message_ids: string | null;
}

function loadMemories(db: Database.Database, characterId: string, ids: readonly string[]): Map<string, MemoryRow> {
  if (ids.length === 0) return new Map();
  const rows = db.prepare(`
    SELECT id, character_id, content, category, confidence, tags, source_msg_ids,
      memory_kind, importance, emotional_weight, status, pinned, metadata
    FROM memories
    WHERE character_id = ? AND id IN (${placeholders(ids.length)})
  `).all(characterId, ...ids) as MemoryRow[];
  return new Map(rows.map(row => [row.id, row]));
}

function toTarget(row: MemoryRow): ProposalMemoryTarget {
  return { id: row.id, snapshot: memoryBusinessSnapshot(row) };
}

function targetContent(target: ProposalMemoryTarget): string {
  return typeof target.snapshot.content === 'string' ? target.snapshot.content : '';
}

/** 规整新值：正文去首尾空白、标签归一、来源去重。不判断是否为空，由各操作自己决定。 */
function normalizeFields(fields: MemoryFields): MemoryFields {
  const result: MemoryFields = { ...fields };
  if (fields.content !== undefined) result.content = fields.content.trim();
  if (fields.tags !== undefined) result.tags = normalizeTags(fields.tags);
  if (fields.source_msg_ids !== undefined) result.source_msg_ids = [...new Set(fields.source_msg_ids)];
  return result;
}

/** update 中与当前值相同的字段剔除；结果为空就是「没有实际改动」。 */
function changedFields(fields: MemoryFields, snapshot: MemoryBusinessSnapshot): MemoryFields {
  const changes: MemoryFields = {};
  for (const field of UPDATE_FIELDS) {
    const next = fields[field];
    if (next === undefined) continue;
    const current = snapshot[field];
    const same = field === 'tags' || field === 'source_msg_ids'
      ? Array.isArray(current) && sameStringSet(current as string[], next as string[])
      : current === next;
    const sameAttribution = field !== 'source_msg_ids'
      || getMemorySourceAttribution(snapshot.metadata).granularity === (Array.isArray(next) && next.length > 0 ? 'message' : 'unknown');
    if (!same || !sameAttribution) Object.assign(changes, { [field]: next });
  }
  return changes;
}

function uniqueList(ids: readonly string[]): { ids: string[]; duplicated: boolean } {
  const unique = [...new Set(ids)];
  return { ids: unique, duplicated: unique.length !== ids.length };
}

function parseIdList(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
  } catch {
    return [];
  }
}

/** 提案里的记忆 ID 与依据消息 ID 先补全前缀，存下的提案一律是完整 ID。 */
function resolveMemoryItemIds(
  db: Database.Database,
  characterId: string,
  item: ProposalItemInput,
  errors: string[],
): ProposalItemInput {
  const resolved: ProposalItemInput = { ...item };
  if (item.memory_id !== undefined) {
    resolved.memory_id = resolveScopedPrefixes(db, { kind: 'memories', characterId }, [item.memory_id], '记忆 ID', errors)[0];
  }
  if (item.memory_ids !== undefined) {
    resolved.memory_ids = resolveScopedPrefixes(db, { kind: 'memories', characterId }, item.memory_ids, '记忆 ID', errors);
  }
  if (item.fields?.source_msg_ids !== undefined) {
    resolved.fields = {
      ...item.fields,
      source_msg_ids: resolveScopedPrefixes(db, { kind: 'messages', characterId }, item.fields.source_msg_ids, '来源消息 ID', errors),
    };
  }
  if (item.evidence?.message_ids?.length) {
    resolved.evidence = {
      ...item.evidence,
      message_ids: resolveScopedPrefixes(db, { kind: 'messages', characterId }, item.evidence.message_ids, '消息 ID', errors),
    };
  }
  return resolved;
}

function prepareMemoryItem(
  db: Database.Database,
  characterId: string,
  item: ProposalItemInput,
  sessionId: string | null,
  errors: string[],
): PreparedItem | null {
  const rule = OP_RULES[item.op];
  const startErrors = errors.length;

  if (item.memory_id !== undefined && !rule.memoryId) errors.push(`${item.op} 不使用 memory_id`);
  if (item.memory_ids !== undefined && !rule.memoryIds) errors.push(`${item.op} 不使用 memory_ids`);
  if (item.candidate_id !== undefined && !rule.candidateId) errors.push(`${item.op} 不使用 candidate_id`);
  if (item.memories !== undefined && !rule.memories) errors.push(`${item.op} 不使用 memories`);
  if (item.fields !== undefined) {
    if (!rule.fields) {
      errors.push(`${item.op} 不使用 fields`);
    } else {
      const extra = Object.keys(item.fields).filter(key => !rule.fields!.includes(key as MemoryField));
      if (extra.length > 0) errors.push(`${item.op} 的 fields 不能包含：${extra.join('、')}（允许：${rule.fields.join('、')}）`);
    }
  }
  if (rule.memoryId && item.memory_id === undefined) errors.push(`${item.op} 需要 memory_id`);
  if (rule.memoryIds && item.memory_ids === undefined) errors.push(`${item.op} 需要 memory_ids`);
  if (rule.candidateId && item.candidate_id === undefined) errors.push(`${item.op} 需要 candidate_id`);
  if (rule.memories && item.memories === undefined) errors.push(`${item.op} 需要 memories`);

  const reason = item.reason.trim();
  if (!reason) errors.push('缺少理由');
  if (errors.length > startErrors) return null;

  const fields = item.fields ? normalizeFields(item.fields) : {};
  if (fields.content !== undefined && !fields.content) errors.push('正文不能为空');

  let before: ProposalBefore = null;
  let after: unknown = null;
  let memoryTargets: string[] = [];
  let candidateTarget: number | null = null;
  let evidenceRequired = rule.evidence === 'required';
  let evidenceInput = item.evidence;
  let warning: string | null = null;

  /** 来源与依据说明只该写在 reason 或 evidence.note 里，写进正文会随记忆注入角色聊天。来源原文本来就有的词不算。 */
  const checkSourceNotes = (content: string, sources: readonly string[], label: string) => {
    const phrases = findSourceNotePhrases(content, sources);
    if (phrases.length > 0) {
      errors.push(`${label}正文含来源说明「${phrases.join('」「')}」：来源和依据写进 reason 或 evidence.note，正文只写记忆本身`);
    }
  };

  /** create 与 repair_candidate 的新记忆：必填正文和分类，与已有 active 记忆完全相同则没有意义。 */
  const checkNewMemory = (memory: MemoryFields, path: string, label: string) => {
    if (memory.source_msg_ids !== undefined) errors.push(`${path}.source_msg_ids 仅支持 update 来源修改`);
    if (memory.content === undefined) errors.push(`${item.op} 需要 ${path}.content`);
    if (memory.category === undefined) errors.push(`${item.op} 需要 ${path}.category`);
    if (!memory.content) return;
    checkSourceNotes(memory.content, [], label);
    const duplicate = db.prepare(`
      SELECT id FROM memories WHERE character_id = ? AND status = 'active' AND content = ? LIMIT 1
    `).get(characterId, memory.content) as { id: string } | undefined;
    if (duplicate) errors.push(`${label}已有内容相同的 active 记忆 ${duplicate.id}，没有实际改动`);
  };

  switch (item.op) {
    case 'create': {
      checkNewMemory(fields, 'fields', '');
      after = fields;
      break;
    }
    case 'update':
    case 'retire': {
      const row = loadMemories(db, characterId, [item.memory_id!]).get(item.memory_id!);
      if (!row) {
        errors.push(`记忆 ${item.memory_id} 不存在或不属于该角色`);
        break;
      }
      if (item.op === 'update') {
        if (!MEMORY_UPDATE_ALLOWED_STATUSES.has(row.status)) {
          errors.push(`记忆 ${row.id} 当前状态为 ${row.status}，只能修改 active、archived 或 summarized 记忆`);
          break;
        }
      } else if (row.status !== 'active') {
        errors.push(`记忆 ${row.id} 当前状态为 ${row.status}，只能处理 active 记忆`);
        break;
      }
      const target = toTarget(row);
      before = { memories: [target] };
      memoryTargets = [row.id];
      if (item.op === 'retire') {
        after = { status: 'superseded' };
        break;
      }
      const changes = changedFields(fields, target.snapshot);
      if (Object.keys(changes).length === 0) errors.push(`对记忆 ${row.id} 没有实际改动`);
      evidenceRequired = changes.content !== undefined || changes.source_msg_ids !== undefined;
      if (changes.source_msg_ids !== undefined) {
        const found = existingMessageIds(db, characterId, changes.source_msg_ids);
        const missing = changes.source_msg_ids.filter(id => !found.has(id));
        if (missing.length > 0) errors.push(`来源消息不存在或不属于该角色的对话：${missing.join('、')}`);
        if (changes.source_msg_ids.length > 0 && !evidenceInput?.message_ids?.length) {
          evidenceInput = { ...evidenceInput, message_ids: changes.source_msg_ids };
        }
      }
      if (changes.content) {
        checkSourceNotes(changes.content, [targetContent(target)], '');
        warning = fidelityWarning(contentFidelityIssues(item.op, changes.content, [targetContent(target)]));
      }
      after = changes;
      break;
    }
    case 'merge':
    case 'archive':
    case 'report_conflict': {
      const { ids, duplicated } = uniqueList(item.memory_ids!);
      if (duplicated) errors.push('memory_ids 有重复');
      const minimum = item.op === 'archive' ? 1 : 2;
      if (ids.length < minimum) {
        errors.push(`${item.op} 至少需要 ${minimum} 条记忆`);
        break;
      }
      const rows = loadMemories(db, characterId, ids);
      const missing = ids.filter(id => !rows.has(id));
      if (missing.length > 0) {
        errors.push(`记忆不存在或不属于该角色：${missing.join('、')}`);
        break;
      }
      const ordered = ids.map(id => rows.get(id)!);
      const targets = ordered.map(toTarget);
      if (item.op === 'merge') {
        for (const row of ordered) {
          const issue = getMergeSourceIssue(row);
          if (issue) errors.push(`记忆 ${row.id} ${MERGE_ISSUE_TEXT[issue]}`);
        }
        if (fields.content === undefined) errors.push('merge 需要 fields.content');
      } else if (item.op === 'archive') {
        // 与 loadArchiveSources 相同的规则：只归档 active 的普通记忆
        for (const { id, snapshot } of targets) {
          const metadata = snapshot.metadata as Record<string, unknown> | null;
          if (snapshot.status !== 'active') errors.push(`记忆 ${id} 不是 active 状态，不能归档`);
          else if (metadata?.archiveRole === 'summary' || metadata?.archiveBatchId) {
            errors.push(`记忆 ${id} 已是归档摘要或已被归档，不能再归档`);
          }
        }
        if (fields.content === undefined) errors.push('archive 需要 fields.content（摘要正文）');
      }
      if (item.op !== 'report_conflict' && fields.content) {
        const sources = targets.map(targetContent);
        checkSourceNotes(fields.content, sources, '');
        warning = fidelityWarning(contentFidelityIssues(item.op, fields.content, sources));
      }
      before = { memories: targets };
      memoryTargets = item.op === 'report_conflict' ? [] : ids;
      after = item.op === 'report_conflict' ? null : fields;
      break;
    }
    case 'repair_candidate':
    case 'discard_candidate': {
      const row = db.prepare(`
        SELECT c.id, c.character_id, c.status, c.task_id, c.conversation_id, c.error_reason,
          t.status AS task_status, t.result_committed AS task_result_committed,
          t.result_insert_count AS task_result_insert_count, t.message_ids AS task_message_ids
        FROM memory_extraction_candidates c
        LEFT JOIN memory_tasks t ON t.id = c.task_id
        WHERE c.id = ?
      `).get(item.candidate_id!) as CandidateRow | undefined;
      if (!row || row.character_id !== characterId) {
        errors.push(`待修复记录 ${item.candidate_id} 不存在或不属于该角色`);
        break;
      }
      if (row.status !== 'repairable') {
        errors.push(`待修复记录 ${row.id} 当前状态为 ${row.status}，不需要处理`);
        break;
      }
      const task: ProposalCandidateTask | null = row.task_status === null ? null : {
        status: row.task_status,
        result_committed: row.task_result_committed === 1,
        result_insert_count: row.task_result_insert_count ?? 0,
      };
      const taskSucceeded = candidateTaskSucceeded(task);
      before = {
        candidate: {
          id: row.id,
          status: row.status,
          task_id: row.task_id,
          conversation_id: row.conversation_id,
          error_reason: row.error_reason,
          task,
          task_succeeded: taskSucceeded,
        },
      };
      candidateTarget = row.id;
      if (item.op === 'discard_candidate') {
        after = { status: 'discarded' };
        break;
      }

      const memories = item.memories!.map(normalizeFields);
      const contents = new Set<string>();
      memories.forEach((memory, index) => {
        const path = `memories[${index}]`;
        if (memory.content !== undefined && !memory.content) errors.push(`${path} 的正文不能为空`);
        checkNewMemory(memory, path, `${path} `);
        if (memory.content && contents.has(memory.content)) errors.push(`${path} 与前面的记忆内容相同`);
        if (memory.content) contents.add(memory.content);
      });

      // 来源默认取原任务的消息；模型给了依据时只能在其中收窄
      const taskMessageIds = parseIdList(row.task_message_ids);
      const given = item.evidence?.message_ids ?? [];
      if (given.length > 0 && taskMessageIds.length > 0) {
        const outside = given.filter(id => !taskMessageIds.includes(id));
        if (outside.length > 0) errors.push(`依据消息不在原提取任务的消息范围内：${outside.join('、')}`);
      }
      if (given.length === 0) {
        const existing = existingMessageIds(db, characterId, taskMessageIds);
        evidenceInput = { ...item.evidence, message_ids: taskMessageIds.filter(id => existing.has(id)) };
      }
      if (taskSucceeded) {
        warning = `原提取任务已成功（写入 ${task!.result_insert_count} 条），补回可能与已有记忆重复`;
      }
      after = { memories } satisfies ProposalRepairAfter;
      break;
    }
  }

  const evidence = checkEvidence(db, characterId, evidenceInput, evidenceRequired, sessionId, errors);
  if (errors.length > startErrors) return null;
  return {
    op: item.op,
    reason,
    evidence,
    confidence: item.confidence,
    before,
    after,
    state: item.op === 'report_conflict' ? 'reported' : 'pending',
    memoryTargets,
    candidateTarget,
    warning,
  };
}

/**
 * 校验并保存一份记忆提案。任一项不合法时整份不保存，返回逐项原因，模型可以修正后重试。
 * 只含矛盾发现（report_conflict）的提案没有可决定的项，直接记为 decided。
 */
export function createMemoryProposal(
  db: Database.Database,
  input: CreateMemoryProposalInput,
  context: ProposalCreateContext,
): CreateProposalOutcome {
  const characterId = input.character_id;
  const character = db.prepare('SELECT id FROM characters WHERE id = ?').get(characterId);
  if (!character) return { ok: false, errors: [`角色 ${characterId} 不存在`] };

  const errors: string[] = [];
  const summary = input.summary.trim();
  if (!summary) errors.push('缺少提案概述（summary）');

  const prepared: PreparedItem[] = [];
  const memoryClaims = new Map<string, number>();
  const candidateClaims = new Map<number, number>();
  input.items.forEach((rawItem, index) => {
    const seq = index + 1;
    const itemErrors: string[] = [];
    const item = resolveMemoryItemIds(db, characterId, rawItem, itemErrors);
    const ready = itemErrors.length === 0 ? prepareMemoryItem(db, characterId, item, context.sessionId, itemErrors) : null;
    if (ready) {
      // 同一提案里两项动同一条记忆，后一项批准时必然过期，不如创建时就指出
      for (const id of ready.memoryTargets) {
        const claimedBy = memoryClaims.get(id);
        if (claimedBy !== undefined) itemErrors.push(`记忆 ${id} 已在第 ${claimedBy} 项中处理，一条记忆只能出现在一项可执行操作里`);
        else memoryClaims.set(id, seq);
      }
      if (ready.candidateTarget !== null) {
        const claimedBy = candidateClaims.get(ready.candidateTarget);
        if (claimedBy !== undefined) itemErrors.push(`待修复记录 ${ready.candidateTarget} 已在第 ${claimedBy} 项中处理`);
        else candidateClaims.set(ready.candidateTarget, seq);
      }
      prepared.push(ready);
    }
    for (const message of itemErrors) errors.push(`第 ${seq} 项（${item.op}）：${message}`);
  });
  if (errors.length > 0) return { ok: false, errors };

  return savePreparedProposal(db, characterId, summary, prepared, context);
}

// ─── 批准与撤销 ─────────────────────────────────────────────

function loadSnapshots(
  db: Database.Database,
  characterId: string,
  ids: readonly string[],
): Map<string, MemoryBusinessSnapshot> {
  if (ids.length === 0) return new Map();
  const rows = db.prepare(`
    SELECT id, content, category, confidence, tags, source_msg_ids,
      memory_kind, importance, emotional_weight, status, pinned, metadata
    FROM memories
    WHERE character_id = ? AND id IN (${ids.map(() => '?').join(', ')})
  `).all(characterId, ...ids) as (MemoryBusinessSnapshot & { id: string })[];
  return new Map(rows.map(row => [row.id, memoryBusinessSnapshot(row)]));
}

/** 提案之后被改动或删除的目标。快照字段顺序固定、JSON 键已排序，可以直接比较序列化结果。 */
function changedTargets(db: Database.Database, characterId: string, targets: readonly ProposalMemoryTarget[]): string[] {
  const current = loadSnapshots(db, characterId, targets.map(target => target.id));
  return targets
    .filter(target => {
      const snapshot = current.get(target.id);
      return !snapshot || JSON.stringify(snapshot) !== JSON.stringify(target.snapshot);
    })
    .map(target => target.id);
}

interface RevisionEntry {
  memoryId: string;
  /** 新建的行没有修改前快照，删除的行没有修改后快照 */
  before: MemoryBusinessSnapshot | null;
  after: MemoryBusinessSnapshot | null;
}

/** 每条受影响的记忆各记一条修订，理由和依据取自提案项。 */
function insertRevisions(
  db: Database.Database,
  characterId: string,
  item: ProposalItemRow,
  action: 'apply' | 'undo',
  entries: readonly RevisionEntry[],
  now: string,
): void {
  const insert = db.prepare(`
    INSERT INTO memory_revisions (
      character_id, memory_id, proposal_item_id, op, action, reason, evidence_json, before_json, after_json, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const entry of entries) {
    insert.run(
      characterId,
      entry.memoryId,
      item.id,
      item.op,
      action,
      item.reason,
      item.evidence_json,
      entry.before ? JSON.stringify(entry.before) : null,
      entry.after ? JSON.stringify(entry.after) : null,
      now,
    );
  }
}

/** create 与补回共用：依据消息就是新记忆的来源，记忆详情和 get_memory_sources 可以据此回溯。 */
function createProposalMemory(
  db: Database.Database,
  characterId: string,
  item: ProposalItemRow,
  evidence: ProposalEvidence,
  fields: ProposalMemoryFields,
  metadata: Record<string, unknown>,
  now: string,
): string {
  const memory = createMemoryRow(db, {
    character_id: characterId,
    content: fields.content!,
    category: fields.category!,
    tags: fields.tags,
    memory_kind: fields.memory_kind,
    importance: fields.importance,
    emotional_weight: fields.emotional_weight,
    pinned: fields.pinned,
    metadata: { ...metadata, createdByProposalItem: item.id },
  }, now);
  if (evidence.message_ids.length > 0) {
    db.prepare('UPDATE memories SET source_msg_ids = ? WHERE id = ?').run(JSON.stringify(evidence.message_ids), memory.id);
  }
  return memory.id;
}

/** 批准事务内重查全部拟新增正文，避免待批期间或前一项刚写入的记忆被重复补回。 */
function newMemoryDuplicateIssue(
  db: Database.Database,
  characterId: string,
  memories: readonly ProposalMemoryFields[],
): string | null {
  const duplicate = db.prepare(`
    SELECT id FROM memories WHERE character_id = ? AND status = 'active'
      AND content IN (${memories.map(() => '?').join(', ')}) LIMIT 1
  `).get(characterId, ...memories.map(memory => memory.content!)) as { id: string } | undefined;
  return duplicate ? `已有内容相同的 active 记忆 ${duplicate.id}，本项已过期，没有修改` : null;
}

function assertUnchangedSinceApply(
  db: Database.Database,
  characterId: string,
  after: readonly ProposalMemoryTarget[],
): void {
  const changed = changedTargets(db, characterId, after);
  if (changed.length > 0) {
    throw new ProposalUndoConflict(`记忆 ${changed.join('、')} 在批准后又被改动或删除，不能撤销`);
  }
}

/**
 * 合并、归档的冲突保护：现有 undo 函数按批次 ID 恢复，不检查批次后来是否变化，
 * 所以先确认批次成员与结果行和应用时完全一致，再交给它们。
 */
function assertBatchUndoable(
  db: Database.Database,
  characterId: string,
  op: 'merge' | 'archive',
  result: ProposalApplyResult,
): void {
  const batchKey = op === 'merge' ? '$.mergeBatchId' : '$.archiveBatchId';
  const currentIds = (db.prepare(`
    SELECT id FROM memories WHERE character_id = ? AND json_extract(metadata, ?) = ?
  `).all(characterId, batchKey, result.batch_id) as { id: string }[]).map(row => row.id);
  const recorded = new Set(result.memory_ids);
  const current = new Set(currentIds);
  const drifted = [
    ...result.memory_ids.filter(id => !current.has(id)),
    ...currentIds.filter(id => !recorded.has(id)),
  ];
  if (drifted.length > 0) {
    throw new ProposalUndoConflict(`记忆 ${drifted.join('、')} 已离开或加入这次${op === 'merge' ? '合并' : '归档'}，不能撤销`);
  }
  assertUnchangedSinceApply(db, characterId, result.after);
}

function assertCandidateStatus(db: Database.Database, characterId: string, candidateId: number, expected: string): void {
  const row = db.prepare('SELECT status FROM memory_extraction_candidates WHERE id = ? AND character_id = ?')
    .get(candidateId, characterId) as { status: string } | undefined;
  if (!row) throw new ProposalUndoConflict(`待修复记录 ${candidateId} 已删除，不能撤销`);
  if (row.status !== expected) {
    throw new ProposalUndoConflict(`待修复记录 ${candidateId} 当前状态为 ${row.status}，不能撤销`);
  }
}

function restoreBatchMemberSnapshots(
  db: Database.Database,
  characterId: string,
  targets: readonly ProposalMemoryTarget[],
  restoredMemoryIds: readonly string[],
  now: string,
): void {
  const targetsById = new Map(targets.map(target => [target.id, target.snapshot]));
  const restore = db.prepare(`
    UPDATE memories SET status = ?, metadata = ?, updated_at = ? WHERE id = ? AND character_id = ?
  `);
  for (const memoryId of restoredMemoryIds) {
    const original = targetsById.get(memoryId);
    if (!original) throw new Error(`撤销后找不到记忆 ${memoryId} 的原快照`);
    const changes = restore.run(original.status, JSON.stringify(original.metadata), now, memoryId, characterId).changes;
    if (changes !== 1) throw new Error(`恢复记忆 ${memoryId} 的原始业务状态失败`);
  }
}

export function applyMemoryItem(
  db: Database.Database,
  proposal: ProposalRow,
  item: ProposalItemRow,
  descriptor: MemoryDescriptor,
  evidence: ProposalEvidence,
  now: string,
): ItemOutcome {
  const characterId = requireCharacterId(proposal);
  const targets = 'targets' in descriptor ? descriptor.targets : [];

  const changed = changedTargets(db, characterId, targets);
  if (changed.length > 0) {
    return { state: 'stale', detail: `记忆 ${changed.join('、')} 在提案生成后已被改动或删除，没有修改` };
  }

  if (descriptor.kind === 'candidate_repair' && !descriptor.candidate.task_succeeded) {
    const currentTask = loadCandidateTask(db, characterId, descriptor.candidate.task_id);
    if (candidateTaskSucceeded(currentTask)) {
      return {
        state: 'stale',
        detail: `原提取任务 ${descriptor.candidate.task_id} 在提案生成后已成功，旧补回项需要重新审阅，没有修改`,
      };
    }
  }

  const targetIds = targets.map(target => target.id);
  let createdId: string | null = null;
  let batchId: string | null = null;
  const repairedIds: string[] = [];

  switch (descriptor.kind) {
    case 'memory_create': {
      const issue = newMemoryDuplicateIssue(db, characterId, [descriptor.after]);
      if (issue) return { state: 'stale', detail: issue };
      createdId = createProposalMemory(db, characterId, item, evidence, descriptor.after, {}, now);
      break;
    }
    case 'memory_update': {
      const after = descriptor.after;
      const patch: MemoryUpdate & { source_msg_ids?: string[] } = { ...after };
      if (after.source_msg_ids !== undefined) {
        const found = existingMessageIds(db, characterId, after.source_msg_ids);
        const missing = after.source_msg_ids.filter(id => !found.has(id));
        if (missing.length > 0) return { state: 'stale', detail: `来源消息 ${missing.join('、')} 已删除或不再属于该角色，没有修改` };
        const metadata = targets[0].snapshot.metadata;
        patch.metadata = {
          ...(isObject(metadata) ? metadata : {}),
          sourceAttribution: { granularity: after.source_msg_ids.length > 0 ? 'message' : 'unknown' },
        };
      }
      applyMemoryUpdate(db, targetIds[0], patch, now);
      break;
    }
    case 'memory_retire': {
      const { snapshot } = targets[0];
      const metadata = isObject(snapshot.metadata) ? snapshot.metadata : {};
      applyMemoryUpdate(db, targetIds[0], {
        status: 'superseded',
        metadata: { ...metadata, previousStatus: snapshot.status, retiredByProposalItem: item.id },
      }, now);
      break;
    }
    case 'memory_merge':
      batchId = randomUUID();
      createdId = executeMemoryMerge(db, {
        batchId,
        characterId,
        resultMemoryId: randomUUID(),
        sourceIds: targetIds,
        mergedContent: descriptor.after.content!,
        category: descriptor.after.category,
        tags: descriptor.after.tags,
        importance: descriptor.after.importance,
        memoryKind: descriptor.after.memory_kind,
        now,
      }).resultMemoryId;
      break;
    case 'memory_archive':
      batchId = randomUUID();
      createdId = executeMemorySummaryArchive(db, {
        batchId,
        characterId,
        summaryMemoryId: randomUUID().slice(0, 12),
        summaryContent: descriptor.after.content!,
        coveredMemoryIds: targetIds,
        now,
      }).summaryMemory.id;
      break;
    case 'candidate_repair': {
      const candidateId = descriptor.candidate.id;
      const candidate = db.prepare(`
        SELECT id FROM memory_extraction_candidates WHERE id = ? AND character_id = ? AND status = 'repairable'
      `).get(candidateId, characterId);
      if (!candidate) return { state: 'stale', detail: `待修复记录 ${candidateId} 已被处理，没有修改` };
      const memories = descriptor.after.memories;
      // 整项检查在状态抢占之前完成，任一条重复都不能留下部分补回或已处理的候选。
      const issue = newMemoryDuplicateIssue(db, characterId, memories);
      if (issue) return { state: 'stale', detail: issue };
      // 条件更新即抢占：记录已被处理时 changes 为 0，重复批准不会重复补回
      const changes = db.prepare(`
        UPDATE memory_extraction_candidates SET status = 'repaired', updated_at = ?
        WHERE id = ? AND character_id = ? AND status = 'repairable'
      `).run(now, candidateId, characterId).changes;
      if (changes === 0) return { state: 'stale', detail: `待修复记录 ${candidateId} 已被处理，没有修改` };
      // 外层 savepoint 保证整项要么全部补回、要么连记录状态一起回滚
      for (const memory of memories) {
        repairedIds.push(createProposalMemory(db, characterId, item, evidence, memory, { repairedFromCandidate: candidateId }, now));
      }
      break;
    }
    case 'candidate_discard': {
      const candidateId = descriptor.candidate.id;
      const changes = db.prepare(`
        UPDATE memory_extraction_candidates SET status = 'discarded', updated_at = ?
        WHERE id = ? AND character_id = ? AND status = 'repairable'
      `).run(now, candidateId, characterId).changes;
      if (changes === 0) return { state: 'stale', detail: `待修复记录 ${candidateId} 已被处理，没有修改` };
      return { state: 'applied', result: emptyApplyResult(), indexIds: [] };
    }
    case 'memory_conflict':
      throw new Error(`${item.op} 不能批准`);
  }

  const memoryIds = createdId ? [...targetIds, createdId] : [...targetIds, ...repairedIds];
  const current = loadSnapshots(db, characterId, memoryIds);
  const afterTargets = memoryIds.map((id): ProposalMemoryTarget => {
    const snapshot = current.get(id);
    if (!snapshot) throw new Error(`应用后找不到记忆 ${id}`);
    return { id, snapshot };
  });

  const beforeById = new Map(targets.map(target => [target.id, target.snapshot]));
  insertRevisions(db, characterId, item, 'apply', afterTargets.map(target => ({
    memoryId: target.id,
    before: beforeById.get(target.id) ?? null,
    after: target.snapshot,
  })), now);

  return {
    state: 'applied',
    result: { memory_ids: memoryIds, created_memory_id: createdId, batch_id: batchId, after: afterTargets },
    // create、update、retire、补回由 memory-mutations 按手动编辑路径入队；合并结果和归档摘要与对应路由一样在提交后入队
    indexIds: descriptor.kind === 'memory_merge' || descriptor.kind === 'memory_archive' ? [createdId!] : [],
  };
}

export function undoMemoryItem(
  db: Database.Database,
  proposal: ProposalRow,
  item: ProposalItemRow,
  descriptor: MemoryDescriptor,
  result: ProposalApplyResult,
  now: string,
): string[] {
  const characterId = requireCharacterIdForUndo(proposal);

  switch (descriptor.kind) {
    case 'memory_create':
    case 'memory_update':
    case 'memory_retire':
      assertUnchangedSinceApply(db, characterId, result.after);
      break;
    case 'memory_merge':
      assertBatchUndoable(db, characterId, 'merge', result);
      break;
    case 'memory_archive':
      assertBatchUndoable(db, characterId, 'archive', result);
      break;
    case 'candidate_repair':
      assertUnchangedSinceApply(db, characterId, result.after);
      assertCandidateStatus(db, characterId, descriptor.candidate.id, 'repaired');
      break;
    case 'candidate_discard':
      assertCandidateStatus(db, characterId, descriptor.candidate.id, 'discarded');
      break;
    case 'memory_conflict':
      throw new ProposalUndoConflict(`第 ${item.seq} 项（${item.op}）不能撤销`);
  }

  const deleted: string[] = [];
  const indexIds: string[] = [];
  switch (descriptor.kind) {
    case 'memory_create':
      db.prepare('DELETE FROM memories WHERE id = ? AND character_id = ?').run(result.created_memory_id, characterId);
      deleted.push(result.created_memory_id!);
      break;
    case 'memory_update': {
      // 只恢复本项改过的字段；快照里的字段与 MemoryUpdate 同名同类型
      const changedKeys = Object.keys(descriptor.after);
      const original = descriptor.targets[0].snapshot;
      const restore = Object.fromEntries(changedKeys.map(key => [key, original[key as keyof MemoryBusinessSnapshot]]));
      if (changedKeys.includes('source_msg_ids')) restore.metadata = isObject(original.metadata) ? original.metadata : {};
      applyMemoryUpdate(db, descriptor.targets[0].id, restore as MemoryUpdate, now);
      break;
    }
    case 'memory_retire': {
      const original = descriptor.targets[0].snapshot;
      applyMemoryUpdate(db, descriptor.targets[0].id, {
        status: original.status as MemoryStatus,
        metadata: isObject(original.metadata) ? original.metadata : {},
      }, now);
      break;
    }
    case 'memory_merge': {
      const undone = undoMemoryMergeBatch(db, { batchId: result.batch_id!, characterId, now });
      restoreBatchMemberSnapshots(db, characterId, descriptor.targets, undone.restoredMemoryIds, now);
      indexIds.push(...undone.restoredMemoryIds);
      deleted.push(result.created_memory_id!);
      break;
    }
    case 'memory_archive': {
      const undone = undoMemorySummaryArchiveBatch(db, { batchId: result.batch_id!, characterId, now });
      restoreBatchMemberSnapshots(db, characterId, descriptor.targets, undone.restoredMemoryIds, now);
      indexIds.push(...undone.restoredMemoryIds);
      deleted.push(result.created_memory_id!);
      break;
    }
    case 'candidate_repair':
    case 'candidate_discard': {
      const remove = db.prepare('DELETE FROM memories WHERE id = ? AND character_id = ?');
      for (const memoryId of result.memory_ids) {
        remove.run(memoryId, characterId);
        deleted.push(memoryId);
      }
      db.prepare(`
        UPDATE memory_extraction_candidates SET status = 'repairable', updated_at = ? WHERE id = ? AND character_id = ?
      `).run(now, descriptor.candidate.id, characterId);
      break;
    }
  }
  for (const memoryId of deleted) invalidateMemoryTokenCache(memoryId);

  const current = loadSnapshots(db, characterId, result.memory_ids);
  insertRevisions(db, characterId, item, 'undo', result.after.map(target => ({
    memoryId: target.id,
    before: target.snapshot,
    after: current.get(target.id) ?? null,
  })), now);
  return indexIds;
}
