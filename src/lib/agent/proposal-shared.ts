/**
 * Agent 提案各垂直目标共用的服务端基础设施：
 * - 通用输入校验常量与 evidenceSchema
 * - 依据（Evidence）核验、ID 前缀批量解析、保真警告格式化
 * - 失效记忆追踪链、候选原任务查询、提案事务入库
 * - 批准/撤销共享结果信封（ProposalApplyResult）与撤销冲突异常（ProposalUndoConflict）
 */
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { formatAmbiguousIdError, resolveIdPrefix, resolveIdPrefixFromList, type IdPrefixScope } from './id-prefix';
import type { ContentFidelityIssues } from './content-fidelity';
import {
  NO_EVIDENCE_NOTE,
  type CharacterConfigSnapshot,
  type CharacterGroupLayoutAfter,
  type CharacterGroupRenameAfter,
  type ConversationAfter,
  type CreatedCharacterSnapshot,
  type CreatedProposalItem,
  type CreateProposalOutcome,
  type CreativeItemSnapshot,
  type CreativeKind,
  type MemoryProfileBusinessSnapshot,
  type PresetEntryCreateAfter,
  type PresetEntryFullSnapshot,
  type PresetInfoAfter,
  type PresetEntrySnapshot,
  type ProposalBefore,
  type ProposalCandidateTask,
  type ProposalCharacterTarget,
  type ProposalEvidence,
  type ProposalItemOp,
  type ProposalItemRow,
  type ProposalItemState,
  type ProposalMemoryTarget,
  type ProposalRow,
  type ProposalStatus,
} from './proposal-descriptor';
import { declaresNoEvidence, isMemoryNoLongerTrue, memoryFactCarrier } from './proposal-flags';
import type { WorkEntry } from '@/types';
import type { CharacterStoredTaskModelFields } from '@/lib/character-task-models';
import type { TaskPromptKind } from '@/lib/task-model-prompts';

export const MAX_EVIDENCE_MESSAGES = 50;
export const MAX_REASON = 2000;
export const MAX_SUMMARY = 500;
export const MAX_OWNER_QUOTE = 500;
/** 太短的「原话」（如「继续」「好」）说明不了任何修改 */
export const MIN_OWNER_QUOTE = 4;

export const evidenceSchema = z.object({
  message_ids: z.array(z.string().min(1)).max(MAX_EVIDENCE_MESSAGES).default([])
    .describe('支持这项修改的角色对话消息 ID，须是查到的真实 ID'),
  note: z.string().max(MAX_REASON).optional()
    .describe(`补充说明；确实没有原文依据时 message_ids 留空，note 以「${NO_EVIDENCE_NOTE}」开头，后面可以写原因`),
  owner_quote: z.string().max(MAX_OWNER_QUOTE).optional()
    .describe('依据是主人在本会话里的指示时（例如确认了日期、要求删掉某句话），逐字摘录主人的原话'),
});
export type EvidenceInput = z.infer<typeof evidenceSchema> | undefined;

export interface ProposalCreateContext {
  sessionId: string | null;
  now: string;
}

export interface PreparedItem {
  op: ProposalItemOp;
  reason: string;
  evidence: ProposalEvidence;
  confidence: number;
  before: ProposalBefore;
  after: unknown;
  state: Extract<ProposalItemState, 'pending' | 'reported'>;
  memoryTargets: string[];
  candidateTarget: number | null;
  warning: string | null;
}

/** 已应用项的 result_json：撤销时据此判断冲突。 */
export interface ProposalApplyResult {
  /** 受影响的全部记忆，含新生成的合并结果、归档摘要 */
  memory_ids: string[];
  created_memory_id: string | null;
  batch_id: string | null;
  /** 每一行应用后的业务快照 */
  after: ProposalMemoryTarget[];
  /** 角色卡修改的应用后快照；角色卡不写入记忆修订表。 */
  character?: ProposalCharacterTarget;
  /** 新建角色整行快照，撤销不能删除后来编辑或使用过的角色。 */
  created_character?: CreatedCharacterSnapshot;
  /** 消息修改应用后的正文，撤销时据此判断之后是否又被编辑。 */
  message?: { id: string; content: string };
  /** 片单条目应用后的完整快照，撤销时据此判断之后是否又被改动。 */
  work?: WorkEntry;
  /** 预设条目修改应用后的快照，撤销时据此判断之后是否又被改动。 */
  preset_entry?: { preset_id: string } & PresetEntrySnapshot;
  /** 预设条目新建应用后的完整快照，撤销时据此判断之后是否又被改动。 */
  preset_entry_creation?: { preset_id: string; id: string } & PresetEntryCreateAfter;
  /** 预设条目删除应用后的记录，撤销时据此还原原条目。 */
  preset_entry_deletion?: { preset_id: string; id: string };
  /** 预设标签剥离设置应用后的快照，撤销时据此判断之后是否又被改动。 */
  preset_settings?: { preset_id: string; story_plot_strip: boolean; strip_tags: string[] };
  /** 预设脚本修改应用后的快照，撤销时据此判断之后是否又被改动。 */
  preset_script?: { preset_id: string; path: string; content: string };
  /** 角色任务模型配置应用后的完整快照，撤销时据此判断之后是否又被改动。 */
  character_task_models?: { id: string; snapshot: CharacterStoredTaskModelFields };
  /** 按模型全局任务提示词应用后的快照（existed=false 表示已清空并移除键），撤销时据此判断。 */
  task_model_prompt?: { kind: TaskPromptKind; model: string; existed: boolean; content: string };
  /** 预设基本信息应用后的值，撤销时据此判断之后是否又被改动。 */
  preset_info?: { preset_id: string } & PresetInfoAfter;
  /** 新建预设的完整快照（预设字段 + 初始条目完整快照），撤销时据此逐项核对并删除。 */
  preset_creation?: {
    id: string;
    name: string;
    description: string;
    story_plot_strip: boolean;
    strip_tags: string[];
    updated_at: string;
    entries: Array<{ id: string } & PresetEntryFullSnapshot>;
  };
  /** 角色运行与预设绑定配置应用后的快照，撤销时据此判断之后是否又被改动。 */
  character_config?: { id: string; snapshot: CharacterConfigSnapshot };
  /** 分组重命名应用后的名称，撤销时据此判断。 */
  character_group_rename?: { id: string; name: CharacterGroupRenameAfter['name'] };
  /** 分组布局应用后的布局（与 after.layout 一致），撤销时据此反向应用。 */
  character_group_layout?: CharacterGroupLayoutAfter;
  /** 对话属性修改应用后的值，撤销时据此判断之后是否又被改动。 */
  conversation?: { id: string; character_id: string } & ConversationAfter;
  /** 记忆画像编辑应用后的快照、新建版本与来源/并发修订信息，供无损撤销与严格冲突检测。 */
  memory_profile?: {
    character_id: string;
    existed_before: boolean;
    snapshot: MemoryProfileBusinessSnapshot;
    created_version_id: number;
    created_version_number: number;
    previous_source_time: string | null;
    previous_source_msg_ids: string | null;
    previous_updated_at: string | null;
    previous_open_threads_raw?: string | null;
    applied_source_time: string | null;
    applied_source_msg_ids: string | null;
    applied_rollback_revision: number;
    /** 满 100 版本被裁剪掉的旧版本完整行，撤销时逐行插回。 */
    pruned_versions: Array<{
      id: number;
      version_number: number;
      snapshot_json: string;
      reason: string;
      task_id: number | null;
      created_at: string;
      source_time: string | null;
      source_msg_ids: string | null;
      superseded: number;
    }>;
  };
  /** 记忆画像回滚应用后的快照、来源、修订号与 superseded 状态，供精准还原与冲突检测。 */
  memory_profile_rollback?: {
    character_id: string;
    snapshot: MemoryProfileBusinessSnapshot;
    previous_source_time: string | null;
    previous_source_msg_ids: string | null;
    previous_updated_at: string | null;
    previous_open_threads_raw?: string | null;
    previous_superseded: Record<string, number>;
    applied_source_time: string | null;
    applied_source_msg_ids: string | null;
    applied_rollback_revision: number;
    applied_max_version_id: number;
    applied_superseded: Record<string, number>;
  };
  /** 行为药丸/画师串新建或修改后的完整条目，撤销时据此核对并移除或还原。 */
  creative_item?: { kind: CreativeKind } & CreativeItemSnapshot & {
    /** update 批准前原对象是否本来就有 name / 正文字段；撤销时若原本缺失则恢复为缺失（delete）。 */
    had_name?: boolean;
    had_body?: boolean;
  };
  /** 行为药丸/画师串删除后的原索引与完整原始对象（含扩展字段），撤销时据此原位插回。 */
  creative_item_deletion?: {
    kind: CreativeKind;
    id: string;
    deleted_index: number;
    raw_item?: Record<string, unknown>;
    prev_ids?: string[];
    next_ids?: string[];
    /** 批准删除时的真实左右邻居（两层锚点算法第一层）。 */
    delete_prev_ids?: string[];
    delete_next_ids?: string[];
    /** 创建提案时在前后、但批准删除时已不在列表里的同批前驱/后继（第二层细化锚点）。 */
    vanished_prev_ids?: string[];
    vanished_next_ids?: string[];
  };
}

export type ItemOutcome =
  | { state: 'applied'; result: ProposalApplyResult; indexIds: string[] }
  | { state: 'stale'; detail: string };

export type DecidedOutcome = ItemOutcome | { state: 'failed'; detail: string };

/** 撤销会覆盖批准之后的修改：只要涉及的目标有任何业务字段变化就拒绝（HTTP 409）。 */
export class ProposalUndoConflict extends Error {}

export function emptyApplyResult(extra: Partial<ProposalApplyResult> = {}): ProposalApplyResult {
  return { memory_ids: [], created_memory_id: null, batch_id: null, after: [], ...extra };
}

export function requireCharacterId(proposal: ProposalRow, errorMessage = '提案缺少目标角色'): string {
  if (!proposal.character_id) throw new Error(errorMessage);
  return proposal.character_id;
}

export function requireCharacterIdForUndo(proposal: ProposalRow): string {
  if (!proposal.character_id) throw new ProposalUndoConflict('提案缺少目标角色，不能撤销');
  return proposal.character_id;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

export function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const set = new Set(a);
  return set.size === new Set(b).size && b.every(item => set.has(item));
}

export function existingMessageIds(db: Database.Database, characterId: string, ids: readonly string[]): Set<string> {
  if (ids.length === 0) return new Set();
  return new Set((db.prepare(`
    SELECT m.id FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.character_id = ? AND m.id IN (SELECT value FROM json_each(?))
  `).all(characterId, JSON.stringify(ids)) as { id: string }[]).map(row => row.id));
}

/** 批量前缀补全：唯一命中返回完整 ID，歧义记录候选错误，未命中原样返回供后续校验报「不存在」。 */
export function resolveScopedPrefixes(
  db: Database.Database,
  scope: IdPrefixScope,
  ids: readonly string[],
  label: string,
  errors: string[],
): string[] {
  return ids.map(id => {
    const res = resolveIdPrefix(db, scope, id);
    if (res.status === 'exact' || res.status === 'unique') return res.id;
    if (res.status === 'ambiguous') errors.push(formatAmbiguousIdError(label, res));
    return id;
  });
}

/** 对内存 ID 列表执行单个前缀补全（供已全量加载的片单使用）。 */
export function resolveListPrefix(
  ids: readonly string[],
  rawId: string,
  label: string,
  errors: string[],
): string {
  const res = resolveIdPrefixFromList(ids, rawId);
  if (res.status === 'exact' || res.status === 'unique') return res.id;
  if (res.status === 'ambiguous') errors.push(formatAmbiguousIdError(label, res));
  return rawId;
}

/** 补全依据中的角色消息 ID 前缀。 */
export function resolveEvidenceMessages(
  db: Database.Database,
  characterId: string,
  evidence: EvidenceInput,
  errors: string[],
): EvidenceInput {
  if (!evidence?.message_ids?.length) return evidence;
  return {
    ...evidence,
    message_ids: resolveScopedPrefixes(db, { kind: 'messages', characterId }, evidence.message_ids, '消息 ID', errors),
  };
}

/** 改写类操作的保真提示：卡片用同一组检查标出并默认不勾选，这里把同样的内容告诉模型。 */
export function fidelityWarning({ missingQuotes, unfamiliarChars, shrink }: ContentFidelityIssues): string | null {
  const parts: string[] = [];
  if (shrink) parts.push(`正文比原文短了 ${shrink.percent}%（${shrink.before} → ${shrink.after} 字），请核对是否删掉了内容`);
  if (missingQuotes.length > 0) parts.push(`正文没有逐字保留来源里的原话：「${missingQuotes.join('」「')}」`);
  if (unfamiliarChars.length > 0) parts.push(`正文出现来源里没有的生僻字：${unfamiliarChars.join('、')}，请核对是不是错字`);
  return parts.length > 0 ? `${parts.join('；')}。卡片已标出并默认不勾选` : null;
}

/** owner_quote 必须出自本会话里主人发的消息；空白差异不算。 */
function ownerSaid(db: Database.Database, sessionId: string | null, quote: string): boolean {
  if (!sessionId) return false;
  const compact = (text: string) => text.replace(/\s+/g, '');
  const needle = compact(quote);
  if ([...needle].length < MIN_OWNER_QUOTE) return false;
  const rows = db.prepare("SELECT content FROM agent_messages WHERE session_id = ? AND role = 'user'").all(sessionId) as { content: string }[];
  return rows.some(row => compact(row.content).includes(needle));
}

/**
 * 校验依据：message_ids 必须是该角色对话里的消息；owner_quote 必须出自本会话里主人的消息。
 * required 时三者至少有一：消息依据、主人原话，或 note 以「无原文依据」开头。
 */
export function checkEvidence(
  db: Database.Database,
  characterId: string | null,
  input: EvidenceInput,
  required: boolean,
  sessionId: string | null,
  errors: string[],
): ProposalEvidence {
  const messageIds = [...new Set(input?.message_ids ?? [])];
  const note = input?.note?.trim() || undefined;
  const ownerQuote = input?.owner_quote?.trim() || undefined;
  if (messageIds.length > 0) {
    const found = characterId === null ? new Set<string>() : existingMessageIds(db, characterId, messageIds);
    const missing = messageIds.filter(id => !found.has(id));
    if (missing.length > 0) errors.push(`依据消息不存在或不属于该角色的对话：${missing.join('、')}`);
  }
  if (ownerQuote !== undefined && !ownerSaid(db, sessionId, ownerQuote)) {
    errors.push(`owner_quote 要逐字摘自本会话里主人发的消息（至少 ${MIN_OWNER_QUOTE} 个字），没有找到：${ownerQuote}`);
  }
  if (required && messageIds.length === 0 && ownerQuote === undefined && !declaresNoEvidence(note)) {
    errors.push(`缺少依据：请在 evidence.message_ids 给出来源消息 ID；依据是主人在本会话里的指示时，把原话逐字写进 owner_quote；确实没有原文依据时，note 以「${NO_EVIDENCE_NOTE}」开头`);
  }
  return {
    message_ids: messageIds,
    ...(note === undefined ? {} : { note }),
    ...(ownerQuote === undefined ? {} : { owner_quote: ownerQuote }),
  };
}

/** 不绑定单角色的提案项（如分组、预设）共用：evidence 只接受 owner_quote 或「无原文依据」开头的 note。 */
export function checkUnscopedEvidence(
  db: Database.Database,
  input: EvidenceInput,
  sessionId: string | null,
  errors: string[],
): ProposalEvidence {
  let evidenceInput = input;
  if (input?.message_ids && input.message_ids.length > 0) {
    errors.push('此项不绑定单个角色，evidence.message_ids 请留空；请用 owner_quote 或「无原文依据」开头的 note');
    evidenceInput = { ...input, message_ids: [] };
  }
  return checkEvidence(db, null, evidenceInput, true, sessionId, errors);
}

/** 顺着合并结果、归档摘要往下找的层数上限；正常只有一两层，上限和 seen 集合只防坏数据成环。 */
const MAX_MEMORY_CHAIN_DEPTH = 8;

export interface MemoryStatusMeta {
  status: string;
  metadata: string | null;
}

export function memoryScopeKey(characterId: string, id: string): string {
  return `${characterId}\0${id}`;
}

export function candidateTaskScopeKey(characterId: string, taskId: number): string {
  return `${characterId}\0${taskId}`;
}

/**
 * 批量按层追踪记忆的合并/归档链，找出已不成立的目标。
 * 返回 `${characterId}\0${id}` 键集合；若调用方已预取第 0 层行，可经 preloaded 传入避免重复查询。
 */
export function noLongerTrueMemoryKeys(
  db: Database.Database,
  targets: readonly { characterId: string; id: string }[],
  preloaded?: ReadonlyMap<string, MemoryStatusMeta>,
): Set<string> {
  if (targets.length === 0) return new Set();

  const cache = new Map<string, MemoryStatusMeta | undefined>();
  if (preloaded) {
    for (const [key, row] of preloaded) cache.set(key, row);
  }

  const result = new Set<string>();
  const initialSeen = new Set<string>();
  interface ChainState {
    characterId: string;
    originKey: string;
    current: string;
    seen: Set<string>;
  }
  let active: ChainState[] = [];
  for (const target of targets) {
    const key = memoryScopeKey(target.characterId, target.id);
    if (initialSeen.has(key)) continue;
    initialSeen.add(key);
    active.push({
      characterId: target.characterId,
      originKey: key,
      current: target.id,
      seen: new Set([target.id]),
    });
  }

  const loadMissing = (chains: readonly ChainState[]) => {
    const missingChars = new Set<string>();
    const missingIds = new Set<string>();
    const missingKeys = new Set<string>();
    for (const chain of chains) {
      const key = memoryScopeKey(chain.characterId, chain.current);
      if (cache.has(key)) continue;
      missingKeys.add(key);
      missingChars.add(chain.characterId);
      missingIds.add(chain.current);
    }
    if (missingKeys.size === 0) return;
    for (const key of missingKeys) cache.set(key, undefined);
    const rows = db.prepare(`
      SELECT id, character_id, status, metadata FROM memories
      WHERE character_id IN (SELECT value FROM json_each(?))
        AND id IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify([...missingChars]), JSON.stringify([...missingIds])) as {
      id: string;
      character_id: string;
      status: string;
      metadata: string | null;
    }[];
    for (const row of rows) {
      const key = memoryScopeKey(row.character_id, row.id);
      if (missingKeys.has(key)) {
        cache.set(key, { status: row.status, metadata: row.metadata });
      }
    }
  };

  for (let depth = 0; depth <= MAX_MEMORY_CHAIN_DEPTH && active.length > 0; depth += 1) {
    loadMissing(active);
    const nextActive: ChainState[] = [];
    for (const chain of active) {
      const row = cache.get(memoryScopeKey(chain.characterId, chain.current));
      if (!row) continue;
      if (isMemoryNoLongerTrue(row.status, row.metadata)) {
        result.add(chain.originKey);
        continue;
      }
      const next = memoryFactCarrier(row.status, row.metadata);
      if (next !== null && !chain.seen.has(next)) {
        chain.seen.add(next);
        chain.current = next;
        nextActive.push(chain);
      }
    }
    active = nextActive;
  }

  return result;
}

/**
 * ids 里说的事现在已不成立的记忆（片单提案的依据检查和卡片标注共用）。
 * 合并、归档的原始记忆本身仍算成立，但事实已交给合并结果或摘要：它们后来被提取取代或被退场时，
 * 原始记忆同样不成立。查不到的记忆、链断在已删除的结果上，都不算在内（已删除的依据由调用方另行处理）。
 */
export function noLongerTrueMemoryIds(db: Database.Database, characterId: string, ids: readonly string[]): Set<string> {
  if (ids.length === 0) return new Set();
  const uniqueIds = [...new Set(ids)];
  const matchedKeys = noLongerTrueMemoryKeys(
    db,
    uniqueIds.map(id => ({ characterId, id })),
  );
  const result = new Set<string>();
  for (const id of uniqueIds) {
    if (matchedKeys.has(memoryScopeKey(characterId, id))) result.add(id);
  }
  return result;
}

/** 原提取任务的实时状态。候选记录状态只决定能否处理，不代表任务是否已经重试成功。 */
export function loadCandidateTask(
  db: Database.Database,
  characterId: string,
  taskId: number | null,
): ProposalCandidateTask | null {
  if (taskId === null) return null;
  const row = db.prepare(`
    SELECT status, result_committed, result_insert_count
    FROM memory_tasks WHERE id = ? AND character_id = ?
  `).get(taskId, characterId) as {
    status: string;
    result_committed: number;
    result_insert_count: number | null;
  } | undefined;
  return row ? {
    status: row.status,
    result_committed: row.result_committed === 1,
    result_insert_count: row.result_insert_count ?? 0,
  } : null;
}

/** 批量读取一批候选修复/丢弃项对应的原提取任务实时状态；无非空 taskId 时不发查询。 */
export function loadCandidateTasks(
  db: Database.Database,
  requests: readonly { characterId: string; taskId: number }[],
): Map<string, ProposalCandidateTask> {
  const result = new Map<string, ProposalCandidateTask>();
  if (requests.length === 0) return result;
  const taskIds = [...new Set(requests.map(request => request.taskId))];
  const rows = db.prepare(`
    SELECT id, character_id, status, result_committed, result_insert_count
    FROM memory_tasks
    WHERE id IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(taskIds)) as {
    id: number;
    character_id: string;
    status: string;
    result_committed: number;
    result_insert_count: number | null;
  }[];
  for (const row of rows) {
    result.set(candidateTaskScopeKey(row.character_id, row.id), {
      status: row.status,
      result_committed: row.result_committed === 1,
      result_insert_count: row.result_insert_count ?? 0,
    });
  }
  return result;
}

/** 提案共用保存流程；具体目标和字段在各自垂直目标创建入口校验。 */
export function savePreparedProposal(
  db: Database.Database,
  characterId: string | null,
  summary: string,
  prepared: readonly PreparedItem[],
  context: ProposalCreateContext,
): CreateProposalOutcome {
  const status: ProposalStatus = prepared.some(item => item.state === 'pending') ? 'pending' : 'decided';
  return db.transaction((): CreateProposalOutcome => {
    const proposalId = Number(db.prepare(`
      INSERT INTO agent_proposals (session_id, character_id, summary, status, created_at, decided_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(context.sessionId, characterId, summary, status, context.now, status === 'decided' ? context.now : null)
      .lastInsertRowid);
    const insertItem = db.prepare(`
      INSERT INTO agent_proposal_items (
        proposal_id, seq, op, reason, evidence_json, confidence, before_json, after_json, state
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const items = prepared.map((item, index): CreatedProposalItem => {
      const seq = index + 1;
      const id = Number(insertItem.run(
        proposalId,
        seq,
        item.op,
        item.reason,
        JSON.stringify(item.evidence),
        item.confidence,
        JSON.stringify(item.before),
        JSON.stringify(item.after),
        item.state,
      ).lastInsertRowid);
      const created: CreatedProposalItem = { id, seq, op: item.op, state: item.state };
      return item.warning ? { ...created, warning: item.warning } : created;
    });
    return { ok: true, proposalId, status, items };
  })();
}

export type ProposalTargetRun = (item: ProposalItemRow) => DecidedOutcome;
export type ProposalTargetRecord = (item: ProposalItemRow, outcome: DecidedOutcome) => void;
