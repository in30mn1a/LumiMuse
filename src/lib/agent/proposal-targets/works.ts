/**
 * 提案目标 · 作品片单：
 * 集中管理创建校验、合并组批执行（retire 先行 + 组合 savepoint 回滚）、批准写入与冲突撤销。
 */
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { parseMemoryMetadata } from '@/lib/metadata';
import { parseStoredTimestamp } from '@/lib/memory-time-cutoff';
import {
  WORK_FIELD_LIMITS,
  cleanWorkAliases,
  cleanWorkTitle,
  createWork,
  deleteWork,
  findMatchingWork,
  getWork,
  isUsableWorkTitle,
  listWorks,
  mergeIdLists,
  normalizeWorkTitle,
  updateWork,
} from '@/lib/works-catalog';
import { WORK_STATUSES, WORK_TYPES, type WorkEntry, type WorkType } from '@/types';
import {
  MAX_PROPOSAL_ITEMS,
  NO_EVIDENCE_NOTE,
  parseProposalItem,
  type CreateProposalOutcome,
  type ProposalBefore,
  type ProposalEvidence,
  type ProposalItemDescriptor,
  type ProposalItemRow,
  type ProposalRow,
  type ProposalWorkFields,
} from '../proposal-descriptor';
import { declaresNoEvidence } from '../proposal-flags';
import {
  MAX_EVIDENCE_MESSAGES,
  MAX_REASON,
  MAX_SUMMARY,
  ProposalUndoConflict,
  checkEvidence,
  emptyApplyResult,
  evidenceSchema,
  existingMessageIds,
  noLongerTrueMemoryIds,
  requireCharacterId,
  requireCharacterIdForUndo,
  resolveListPrefix,
  resolveScopedPrefixes,
  sameStringSet,
  savePreparedProposal,
  type DecidedOutcome,
  type ItemOutcome,
  type PreparedItem,
  type ProposalApplyResult,
  type ProposalCreateContext,
  type ProposalTargetRecord,
  type ProposalTargetRun,
} from '../proposal-shared';

const textLimit = (limit: number) => `最多 ${limit} 字`;

const worksProposalItemSchema = z.strictObject({
  op: z.enum(['create', 'update', 'retire']).describe('create 新增条目；update 修改已有条目（对已移除条目 update 即恢复）；retire 移除条目'),
  work_id: z.string().min(1).optional().describe('update、retire 的目标条目 ID（get_works_catalog 返回的 id）'),
  type: z.enum(WORK_TYPES).optional().describe('作品类型：movie 电影，series 剧集/动画，book 书，game 游戏。create 必填'),
  title: z.string().optional().describe(`规范名，用通行的中文名，不带书名号；${textLimit(WORK_FIELD_LIMITS.title)}。create 必填`),
  aliases: z.array(z.string()).optional()
    .describe(`其他叫法（原名、简称等）的完整列表，update 时整个替换，要保留的旧别名和改名前的旧名都要写上；最多 ${WORK_FIELD_LIMITS.aliases} 个，每个${textLimit(WORK_FIELD_LIMITS.alias)}`),
  status: z.enum(WORK_STATUSES).optional()
    .describe('watched 看过/读过/玩过，watching 在看/在读/在玩，want 想看/想读/想玩。create 必填'),
  rating: z.string().optional().describe(`主人给的评分，照原话写（如「9.0」「8.5–9」）；${textLimit(WORK_FIELD_LIMITS.rating)}，update 时空字符串清空`),
  progress: z.string().optional().describe(`进度，如「第二季第 2 集」；${textLimit(WORK_FIELD_LIMITS.progress)}，update 时空字符串清空`),
  note: z.string().optional().describe(`一句话印象；${textLimit(WORK_FIELD_LIMITS.note)}，update 时空字符串清空`),
  first_seen_at: z.string().optional().describe('最早提到这部作品的时间（ISO 时间）；create 不填时批准时取依据里最早的时间，update 不会推算，要更正时显式写上'),
  reason: z.string().max(MAX_REASON).describe('为什么这样改，写给主人看'),
  evidence: evidenceSchema.extend({
    memory_ids: z.array(z.string().min(1)).max(MAX_EVIDENCE_MESSAGES).default([])
      .describe('支持这一项的记忆 ID，可以是已归档、已总结或被合并的原始记忆；被新说法取代或已退场的记忆不能当依据'),
  }).optional(),
  confidence: z.number().min(0).max(1).describe('对这项建议的把握（0–1）'),
});

export const createWorksProposalSchema = z.strictObject({
  character_id: z.string().min(1).describe('片单所属角色 ID'),
  summary: z.string().max(MAX_SUMMARY).describe('一句话概括这份提案'),
  items: z.array(worksProposalItemSchema).min(1).max(MAX_PROPOSAL_ITEMS)
    .describe(`每项处理一部作品，最多 ${MAX_PROPOSAL_ITEMS} 项；作品更多时分成几份提案`),
});
export type CreateWorksProposalInput = z.infer<typeof createWorksProposalSchema>;
type WorksProposalItemInput = CreateWorksProposalInput['items'][number];

type WorksDescriptor = Extract<ProposalItemDescriptor, { target: 'works' }>;

/** 回滚合并组 savepoint 用的哨兵，只在本模块片单合并批执行内抛出和捕获。 */
const MERGE_ROLLBACK = new Error('merge unit rollback');

const charCount = (value: string) => Array.from(value).length;

/** 字段长度按 WORK_FIELD_LIMITS 校验（字符数，与自动更新的截断口径一致）；超长直接拒绝，不替模型截断。 */
function checkWorkFieldLimits(item: WorksProposalItemInput, errors: string[]): void {
  const over = (value: string | undefined, limit: number, label: string) => {
    if (value !== undefined && charCount(value.trim()) > limit) errors.push(`${label}超过 ${limit} 字`);
  };
  if (item.title !== undefined) over(cleanWorkTitle(item.title), WORK_FIELD_LIMITS.title, '名称');
  if (item.aliases !== undefined) {
    if (item.aliases.length > WORK_FIELD_LIMITS.aliases) errors.push(`别名最多 ${WORK_FIELD_LIMITS.aliases} 个`);
    for (const alias of item.aliases) over(cleanWorkTitle(alias), WORK_FIELD_LIMITS.alias, `别名「${alias}」`);
  }
  over(item.rating, WORK_FIELD_LIMITS.rating, '评分');
  over(item.progress, WORK_FIELD_LIMITS.progress, '进度');
  over(item.note, WORK_FIELD_LIMITS.note, '印象');
}

/** first_seen_at 统一存成 ISO；兼容只写日期或 SQLite 时间格式。空串视为没给。 */
function normalizeFirstSeen(value: string | undefined, errors: string[]): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const timestamp = parseStoredTimestamp(trimmed);
  if (timestamp === null) {
    errors.push(`first_seen_at 不是有效的时间：${trimmed}`);
    return undefined;
  }
  return new Date(timestamp).toISOString();
}

/** 同一类型下，名称或别名归一化后与 names 有交集的条目（含已移除），排除 excludeId。 */
function clashingWorks(entries: readonly WorkEntry[], type: WorkType, names: readonly string[], excludeId: string | null): WorkEntry[] {
  const keys = new Set(names.map(normalizeWorkTitle).filter(Boolean));
  return entries.filter(entry => entry.id !== excludeId && entry.work_type === type
    && [entry.title, ...entry.aliases].some(name => keys.has(normalizeWorkTitle(name))));
}

/**
 * 片单项的依据：记忆、消息、主人原话三者至少有一，或 note 以「无原文依据」开头。
 * 记忆和消息都必须属于该角色。记忆可以是任何状态（归档、合并的原始记忆仍是事实），
 * 但已不成立的记忆（含合并结果、摘要后来不成立的原始记忆）只返回给调用方提示，由卡片标出，不拒绝整份提案。
 */
function checkWorkEvidence(
  db: Database.Database,
  characterId: string,
  input: WorksProposalItemInput['evidence'],
  sessionId: string | null,
  errors: string[],
): { evidence: ProposalEvidence; invalidMemoryIds: string[] } {
  const memoryIds = [...new Set(input?.memory_ids ?? [])];
  let invalidMemoryIds: string[] = [];
  if (memoryIds.length > 0) {
    const found = new Set((db.prepare(`
      SELECT id FROM memories WHERE character_id = ? AND id IN (SELECT value FROM json_each(?))
    `).all(characterId, JSON.stringify(memoryIds)) as { id: string }[]).map(row => row.id));
    const missing = memoryIds.filter(id => !found.has(id));
    if (missing.length > 0) errors.push(`依据记忆不存在或不属于该角色：${missing.join('、')}`);
    const noLongerTrue = noLongerTrueMemoryIds(db, characterId, memoryIds.filter(id => found.has(id)));
    invalidMemoryIds = memoryIds.filter(id => noLongerTrue.has(id));
  }
  const base = checkEvidence(db, characterId, input, false, sessionId, errors);
  if (memoryIds.length === 0 && base.message_ids.length === 0 && base.owner_quote === undefined && !declaresNoEvidence(base.note)) {
    errors.push(`缺少依据：请在 evidence.memory_ids 或 evidence.message_ids 给出来源；依据是主人在本会话里的指示时，把原话逐字写进 owner_quote；确实没有原文依据时，note 以「${NO_EVIDENCE_NOTE}」开头`);
  }
  return { evidence: { ...base, memory_ids: memoryIds }, invalidMemoryIds };
}

const WORK_INPUT_FIELDS = ['type', 'title', 'aliases', 'status', 'rating', 'progress', 'note', 'first_seen_at'] as const;

/**
 * 创建片单修改提案，沿用提案批准流程，创建时不写 character_works。
 * 任何一项不合法时整份不创建：目标条目不属于该角色、同一份提案里两项指向同一条目或同一作品、
 * create 撞上已有条目（未移除的要改用 update，已移除的对它 update 即恢复）、字段超长、依据不属于该角色。
 */
export function createWorksProposal(
  db: Database.Database,
  input: CreateWorksProposalInput,
  context: ProposalCreateContext,
): CreateProposalOutcome {
  const characterId = input.character_id;
  if (!db.prepare('SELECT id FROM characters WHERE id = ?').get(characterId)) {
    return { ok: false, errors: [`角色 ${characterId} 不存在`] };
  }
  const errors: string[] = [];
  const summary = input.summary.trim();
  if (!summary) errors.push('缺少提案概述（summary）');

  const entries = listWorks(db, characterId, { includeDismissed: true });
  const entryIds = entries.map(entry => entry.id);
  const entriesById = new Map(entries.map(entry => [entry.id, entry]));

  // 先补全全部 ID：合并重复条目是「update 一条并 retire 另一条」，检查 update 改名后是否重名时要知道哪些条目会被移除
  const itemErrors = input.items.map((): string[] => []);
  const workIds = input.items.map((item, index) => (
    item.work_id === undefined ? undefined : resolveListPrefix(entryIds, item.work_id, '片单条目 ID', itemErrors[index])
  ));
  const evidenceInputs = input.items.map((item, index) => (item.evidence === undefined ? undefined : {
    ...item.evidence,
    memory_ids: resolveScopedPrefixes(db, { kind: 'memories', characterId }, item.evidence.memory_ids, '记忆 ID', itemErrors[index]),
    message_ids: resolveScopedPrefixes(db, { kind: 'messages', characterId }, item.evidence.message_ids, '消息 ID', itemErrors[index]),
  }));
  const retiring = new Set(input.items.flatMap((item, index) => (item.op === 'retire' && workIds[index] ? [workIds[index]] : [])));

  const prepared: PreparedItem[] = [];
  const workClaims = new Map<string, number>();
  const nameClaims = new Map<string, number>();
  input.items.forEach((item, index) => {
    const seq = index + 1;
    const problems = itemErrors[index];
    const workId = workIds[index];
    const reason = item.reason.trim();
    if (!reason) problems.push('缺少理由');
    const givenFields = WORK_INPUT_FIELDS.filter(field => item[field] !== undefined);
    if (item.op === 'create') {
      if (item.work_id !== undefined) problems.push('create 不使用 work_id');
      for (const field of ['type', 'title', 'status'] as const) {
        if (item[field] === undefined) problems.push(`create 需要 ${field}`);
      }
    } else {
      if (item.work_id === undefined) problems.push(`${item.op} 需要 work_id`);
      if (item.op === 'retire' && givenFields.length > 0) problems.push(`retire 不使用 ${givenFields.join('、')}`);
    }
    checkWorkFieldLimits(item, problems);
    const firstSeen = normalizeFirstSeen(item.first_seen_at, problems);

    let before: ProposalBefore = null;
    let after: ProposalWorkFields | { dismissed: true } | null = null;
    let identity: { type: WorkType; names: string[] } | null = null;
    const warnings: string[] = [];
    if (problems.length === 0 && item.op === 'create') {
      const title = cleanWorkTitle(item.title!);
      if (!isUsableWorkTitle(title)) problems.push('作品名称不能为空');
      const aliases = cleanWorkAliases(item.aliases ?? [], title);
      identity = { type: item.type!, names: [title, ...aliases] };
      for (const clash of clashingWorks(entries, item.type!, identity.names, null)) {
        problems.push(clash.dismissed_at === null
          ? `片单里已有「${clash.title}」（${clash.id}）：同一作品请改用 update`
          : `「${clash.title}」（${clash.id}）是主人移除过的条目：确实要恢复时对它用 update，批准后即恢复`);
      }
      before = { work_creation: { character_id: characterId } };
      after = {
        work_type: item.type!, title, aliases, status: item.status!,
        rating: item.rating?.trim() ?? '', progress: item.progress?.trim() ?? '', note: item.note?.trim() ?? '',
        ...(firstSeen === undefined ? {} : { first_seen_at: firstSeen }),
      };
    } else if (problems.length === 0) {
      const entry = entriesById.get(workId!);
      if (!entry) {
        problems.push(`片单条目 ${workId} 不存在或不属于该角色`);
      } else if (item.op === 'retire') {
        if (entry.dismissed_at !== null) problems.push(`「${entry.title}」（${entry.id}）已经移除`);
        before = { work: entry };
        after = { dismissed: true };
      } else {
        const changes: ProposalWorkFields = {};
        if (item.type !== undefined && item.type !== entry.work_type) changes.work_type = item.type;
        if (item.title !== undefined) {
          const title = cleanWorkTitle(item.title);
          if (!isUsableWorkTitle(title)) problems.push('作品名称不能为空');
          else if (title !== entry.title) changes.title = title;
        }
        const nextTitle = changes.title ?? entry.title;
        const currentAliases = cleanWorkAliases(entry.aliases, nextTitle);
        if (item.aliases !== undefined) {
          const aliases = cleanWorkAliases(item.aliases, nextTitle);
          if (!sameStringSet(aliases, entry.aliases)) changes.aliases = aliases;
        }
        for (const field of ['rating', 'progress', 'note'] as const) {
          const value = item[field]?.trim();
          if (value !== undefined && value !== entry[field]) changes[field] = value;
        }
        if (item.status !== undefined && item.status !== entry.status) changes.status = item.status;
        if (firstSeen !== undefined && firstSeen !== entry.first_seen_at) changes.first_seen_at = firstSeen;
        if (Object.keys(changes).length === 0 && entry.dismissed_at === null) {
          problems.push(`对「${entry.title}」（${entry.id}）没有实际改动`);
        }
        if (entry.dismissed_at !== null) warnings.push(`「${entry.title}」是主人移除过的条目，批准这一项会恢复它`);
        const type = changes.work_type ?? entry.work_type;
        identity = { type, names: [nextTitle, ...(changes.aliases ?? currentAliases)] };
        for (const clash of clashingWorks(entries, type, identity.names, entry.id)) {
          if (clash.dismissed_at !== null || retiring.has(clash.id)) continue;
          problems.push(`改动后与片单里的「${clash.title}」（${clash.id}）重名：同一作品请 update 保留的一条（合并别名），并在同一份提案里 retire 另一条`);
        }
        before = { work: entry };
        after = changes;
      }
    }

    // 同一份提案里两项动同一条目或同一作品，后批准的一项必然过期或造出重复，创建时就指出
    if (workId !== undefined && entriesById.has(workId)) {
      const claimedBy = workClaims.get(workId);
      if (claimedBy !== undefined) problems.push(`条目 ${workId} 已在第 ${claimedBy} 项中处理，一个条目只能出现在一项里`);
      else workClaims.set(workId, seq);
    }
    if (identity) {
      const clashes = new Set<number>();
      for (const name of identity.names) {
        const normalized = normalizeWorkTitle(name);
        if (!normalized) continue;
        const key = `${identity.type}:${normalized}`;
        const claimedBy = nameClaims.get(key);
        if (claimedBy !== undefined) clashes.add(claimedBy);
        else nameClaims.set(key, seq);
      }
      for (const claimedBy of clashes) problems.push(`与第 ${claimedBy} 项是同一部作品，一部作品只能出现在一项里`);
    }

    const { evidence, invalidMemoryIds } = checkWorkEvidence(db, characterId, evidenceInputs[index], context.sessionId, problems);
    if (invalidMemoryIds.length > 0) {
      warnings.push(`依据记忆 ${invalidMemoryIds.join('、')} 已被新说法取代或已退场（或它并入的合并结果、归档摘要已被取代或退场），不能证明现在的情况，卡片已标出并默认不勾选`);
    }
    if (problems.length === 0) {
      prepared.push({
        op: item.op, reason, evidence, confidence: item.confidence, before, after,
        state: 'pending', memoryTargets: [], candidateTarget: null,
        warning: warnings.length > 0 ? warnings.join('；') : null,
      });
    }
    for (const message of problems) errors.push(`第 ${seq} 项（${item.op}）：${message}`);
  });
  if (errors.length > 0) return { ok: false, errors };
  return savePreparedProposal(db, characterId, summary, prepared, context);
}

/** 依据里仍属于该角色的记忆和消息（待批期间可能被删除），保持原顺序。 */
function liveWorkEvidence(db: Database.Database, characterId: string, evidence: ProposalEvidence): { memoryIds: string[]; messageIds: string[] } {
  const memoryIds = evidence.memory_ids ?? [];
  const foundMemories = new Set(memoryIds.length === 0 ? [] : (db.prepare(`
    SELECT id FROM memories WHERE character_id = ? AND id IN (SELECT value FROM json_each(?))
  `).all(characterId, JSON.stringify(memoryIds)) as { id: string }[]).map(row => row.id));
  const foundMessages = existingMessageIds(db, characterId, evidence.message_ids);
  return {
    memoryIds: memoryIds.filter(id => foundMemories.has(id)),
    messageIds: evidence.message_ids.filter(id => foundMessages.has(id)),
  };
}

/**
 * 依据里最早的时间，作为新条目的 first_seen_at（历史重新生成按它截断）。只给 create 用，update 不推算。
 * 记忆按它来源消息的时间算：提取是批量、延后进行的，记忆行的 created_at 往往晚于它描述的对话；
 * 来源消息都查不到时才用记忆自己的 created_at。归档摘要和合并结果的来源是全部原始记忆来源的并集，
 * 最早一条可能比这部作品第一次被提到早几个月，所以直接用它们自己的 created_at。都没有返回 null。
 */
function earliestEvidenceTime(db: Database.Database, characterId: string, memoryIds: readonly string[], messageIds: readonly string[]): string | null {
  const times: number[] = [];
  const messageTimes = (ids: readonly string[]) => (ids.length === 0 ? [] : (db.prepare(`
    SELECT m.created_at FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE c.character_id = ? AND m.id IN (SELECT value FROM json_each(?))
  `).all(characterId, JSON.stringify(ids)) as { created_at: string }[])
    .map(row => parseStoredTimestamp(row.created_at))
    .filter((time): time is number => time !== null));
  times.push(...messageTimes(messageIds));
  const memories = memoryIds.length === 0 ? [] : db.prepare(`
    SELECT created_at, source_msg_ids, metadata FROM memories WHERE character_id = ? AND id IN (SELECT value FROM json_each(?))
  `).all(characterId, JSON.stringify(memoryIds)) as { created_at: string; source_msg_ids: string | null; metadata: string | null }[];
  for (const memory of memories) {
    const meta = parseMemoryMetadata(memory.metadata);
    const aggregated = meta.archiveRole === 'summary' || meta.mergeRole === 'result';
    let sources: string[] = [];
    if (!aggregated) {
      try {
        const parsed: unknown = JSON.parse(memory.source_msg_ids ?? '[]');
        if (Array.isArray(parsed)) sources = parsed.filter((id): id is string => typeof id === 'string');
      } catch {
        // 坏的来源列表按没有来源处理
      }
    }
    const sourceTimes = messageTimes(sources);
    if (sourceTimes.length > 0) times.push(...sourceTimes);
    else {
      const own = parseStoredTimestamp(memory.created_at);
      if (own !== null) times.push(own);
    }
  }
  if (times.length === 0) return null;
  return new Date(times.reduce((min, time) => (time < min ? time : min))).toISOString();
}

/** 条目自提案（或批准）以来是否没变：任何写入都会更新 updated_at，整条快照比较也覆盖直接改库。 */
function sameWork(current: WorkEntry | null, snapshot: WorkEntry, characterId: string): current is WorkEntry {
  return current !== null && current.character_id === characterId && JSON.stringify(current) === JSON.stringify(snapshot);
}

const workNameKeys = (names: readonly string[]) => new Set(names.map(normalizeWorkTitle).filter(Boolean));

/** 同角色同类型、未移除的条目里与 names 重名的一条（排除 excludeId 自己）；没有返回 null。 */
function activeNameClash(
  db: Database.Database,
  characterId: string,
  type: WorkType,
  names: readonly string[],
  excludeId: string,
): WorkEntry | null {
  const keys = workNameKeys(names);
  if (keys.size === 0) return null;
  return listWorks(db, characterId).find(entry => entry.id !== excludeId && entry.work_type === type
    && [entry.title, ...entry.aliases].some(name => keys.has(normalizeWorkTitle(name)))) ?? null;
}

/** update 批准后条目的类型和全部名称。 */
function workIdentityAfter(entry: WorkEntry, changes: ProposalWorkFields): { type: WorkType; names: string[] } {
  return { type: changes.work_type ?? entry.work_type, names: [changes.title ?? entry.title, ...(changes.aliases ?? entry.aliases)] };
}

/**
 * 撤销后条目新拿回的名称：撤销 retire 让条目回到片单，撤销改名让它带回旧名。这些名称可能已经并进别的条目
 * （合并重复条目后只撤销 retire），要先查重名。撤销后仍是已移除状态的条目不占名称。
 */
function namesRegainedByUndo(original: WorkEntry, applied: WorkEntry): string[] {
  if (original.dismissed_at !== null) return [];
  const names = [original.title, ...original.aliases];
  if (applied.dismissed_at !== null || applied.work_type !== original.work_type) return names;
  const kept = workNameKeys([applied.title, ...applied.aliases]);
  return names.filter(name => !kept.has(normalizeWorkTitle(name)));
}

/**
 * 批准项的应用顺序：片单 retire 先于 update / create，合并重复条目时保留的一条改名不会撞上待移除的那条。
 * 合并（update 保留的一条、并入另一条的名称，同一份提案里 retire 另一条）两项都批准时编成一组，
 * 组内 update 放最后；其他项各自一组。只调整片单项的先后，其他类型的提案不含片单项，顺序不变。
 */
function planWorkApplyUnits(items: readonly ProposalItemRow[]): ProposalItemRow[][] {
  const parsed = items.map(item => ({ item, descriptor: parseProposalItem(item).descriptor }));
  const retires = parsed.flatMap(({ item, descriptor }) => (
    descriptor.kind === 'work_retire' ? [{ item, target: descriptor.work }] : []
  ));
  const retireIds = new Set(retires.map(({ item }) => item.id));
  const grouped = new Set<number>();
  const merges: ProposalItemRow[][] = [];
  for (const { item, descriptor } of parsed) {
    if (descriptor.kind !== 'work_update') continue;
    const next = workIdentityAfter(descriptor.work, descriptor.after);
    const keys = workNameKeys(next.names);
    const partners = retires.filter(({ item: retire, target: other }) => !grouped.has(retire.id)
      && other.work_type === next.type && [other.title, ...other.aliases].some(name => keys.has(normalizeWorkTitle(name))));
    if (partners.length === 0) continue;
    for (const { item: retire } of partners) grouped.add(retire.id);
    grouped.add(item.id);
    merges.push([...partners.map(({ item: retire }) => retire), item]);
  }
  return [
    ...retires.filter(({ item }) => !grouped.has(item.id)).map(({ item }) => [item]),
    ...merges,
    ...items.filter(item => !grouped.has(item.id) && !retireIds.has(item.id)).map(item => [item]),
  ];
}

/**
 * 片单专属批执行入口：对合并组使用组合 savepoint，保留条目的 update 未生效时连同 retire 一起回滚。
 * 非片单项直接按原顺序逐项执行。
 */
export function executeWithWorkMergeUnits(
  db: Database.Database,
  toApply: readonly ProposalItemRow[],
  run: ProposalTargetRun,
  record: ProposalTargetRecord,
): void {
  for (const unit of planWorkApplyUnits(toApply)) {
    if (unit.length === 1) {
      record(unit[0], run(unit[0]));
      continue;
    }
    // 合并组：保留条目的 update 没有生效（过期或出错）就连同 retire 一起回滚。否则另一条被移除、
    // 名称却没并进保留的条目，之后再提到这个名称时自动更新会认出已移除的条目，一直忽略
    const kept = unit[unit.length - 1];
    let results: DecidedOutcome[] = [];
    try {
      db.transaction(() => {
        results = unit.map(run);
        if (results[results.length - 1].state !== 'applied' && results.some(result => result.state === 'applied')) {
          throw MERGE_ROLLBACK;
        }
      })();
    } catch (error) {
      if (error !== MERGE_ROLLBACK) throw error;
      results = results.map((result, index): DecidedOutcome => (index === results.length - 1 || result.state !== 'applied' ? result : {
        state: 'stale',
        detail: `与第 ${kept.seq} 项是同一次合并，第 ${kept.seq} 项没有生效，这一项也没有移除（否则名称没并进保留的条目，之后再提到会被当成已移除的作品）`,
      }));
    }
    unit.forEach((item, index) => record(item, results[index]));
  }
}

/** 片单项的批准：create 新增条目，update 按字段写入（经主人批准可以清空，已移除的条目同时恢复），retire 移除。 */
export function applyWorkItem(
  db: Database.Database,
  proposal: ProposalRow,
  descriptor: WorksDescriptor,
  evidenceRaw: ProposalEvidence,
  now: string,
): ItemOutcome {
  const characterId = requireCharacterId(proposal);
  const evidence = liveWorkEvidence(db, characterId, evidenceRaw);
  const applied = (work: WorkEntry): ItemOutcome => ({
    state: 'applied',
    indexIds: [],
    result: emptyApplyResult({ work }),
  });

  if (descriptor.kind === 'work_create') {
    if (descriptor.characterId !== characterId) throw new Error('片单新增提案格式不正确');
    const fields = descriptor.after as Required<Omit<ProposalWorkFields, 'first_seen_at'>> & { first_seen_at?: string };
    // 待批期间自动更新或主人可能已经加了同一部作品（含移除过的），不再重复新增
    const clash = findMatchingWork(db, characterId, fields.work_type, [fields.title, ...fields.aliases]);
    if (clash) {
      return {
        state: 'stale',
        detail: `片单里已有「${clash.title}」（${clash.id}）${clash.dismissed_at === null ? '' : '，是主人移除过的条目'}，没有新增`,
      };
    }
    return applied(createWork(db, {
      character_id: characterId,
      work_type: fields.work_type,
      title: fields.title,
      aliases: fields.aliases,
      status: fields.status,
      rating: fields.rating,
      progress: fields.progress,
      note: fields.note,
      source_memory_ids: evidence.memoryIds,
      source_msg_ids: evidence.messageIds,
      first_seen_at: fields.first_seen_at ?? earliestEvidenceTime(db, characterId, evidence.memoryIds, evidence.messageIds) ?? now,
    }, now));
  }

  const target = descriptor.work;
  const current = getWork(db, target.id);
  if (!sameWork(current, target, characterId)) {
    return { state: 'stale', detail: `片单条目「${target.title}」（${target.id}）在提案生成后已被改动或删除，没有修改` };
  }
  if (descriptor.kind === 'work_retire') return applied(updateWork(db, target.id, { dismissed: true }, now));

  const changes = descriptor.after;
  // 创建时允许改名撞上同一份提案里要 retire 的条目，但批准时逐项独立：retire 可能没批准、已过期，
  // 恢复已移除的条目时同名作品也可能已经加回。按当前片单重查，撞上就过期，不造出重复条目
  const next = workIdentityAfter(current, changes);
  const clash = activeNameClash(db, characterId, next.type, next.names, current.id);
  if (clash) {
    return {
      state: 'stale',
      detail: `批准后会与片单里的「${clash.title}」（${clash.id}）重名，没有修改；合并重复条目要连同移除「${clash.title}」的那一项一起批准`,
    };
  }
  return applied(updateWork(db, target.id, {
    ...changes,
    // 依据并入条目的来源，片单里能追溯到这次修改凭的是什么
    source_memory_ids: mergeIdLists(current.source_memory_ids, evidence.memoryIds),
    source_msg_ids: mergeIdLists(current.source_msg_ids, evidence.messageIds),
    dismissed: false,
  }, now));
}

/**
 * 片单项的撤销：批准后条目又被改动（自动更新、主人手动、其他提案）就拒绝，避免覆盖后来的修改；
 * 恢复出的条目会与未移除的条目重名时也拒绝。否则恢复批准前的条目，新增的条目直接删除。
 */
export function undoWorkItem(
  db: Database.Database,
  proposal: ProposalRow,
  item: ProposalItemRow,
  descriptor: WorksDescriptor,
  result: ProposalApplyResult,
  now: string,
): void {
  const characterId = requireCharacterIdForUndo(proposal);
  const applied = result.work;
  const current = applied ? getWork(db, applied.id) : null;
  if (!applied || !sameWork(current, applied, characterId)) {
    throw new ProposalUndoConflict(`片单条目「${applied?.title ?? ''}」在批准后又被改动或删除，不能撤销`);
  }
  if (descriptor.kind === 'work_create') {
    deleteWork(db, applied.id);
    return;
  }
  if (descriptor.work.id !== applied.id) {
    throw new ProposalUndoConflict(`第 ${item.seq} 项（${item.op}）不能撤销`);
  }
  const original = descriptor.work;
  const clash = activeNameClash(db, characterId, original.work_type, namesRegainedByUndo(original, applied), original.id);
  if (clash) {
    throw new ProposalUndoConflict(
      `撤销后「${original.title}」会与片单里的「${clash.title}」（${clash.id}）重名：`
      + `先撤销把这些名称并入「${clash.title}」的那一项（或手动修改、移除「${clash.title}」），再撤销这一项`,
    );
  }
  updateWork(db, original.id, {
    work_type: original.work_type,
    title: original.title,
    aliases: original.aliases,
    status: original.status,
    rating: original.rating,
    progress: original.progress,
    note: original.note,
    source_memory_ids: original.source_memory_ids,
    source_msg_ids: original.source_msg_ids,
    first_seen_at: original.first_seen_at,
    dismissed: original.dismissed_at !== null,
  }, now);
  // updateWork 移除时写当前时间；恢复成原来的移除时间，「已移除」区域的顺序和显示不变
  if (original.dismissed_at !== null) {
    db.prepare('UPDATE character_works SET dismissed_at = ? WHERE id = ?').run(original.dismissed_at, original.id);
  }
}
