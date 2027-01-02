/**
 * 提案目标 · 行为药丸与画师串预设（目标域 `creative_config`）：
 * 安全边界：只读写 settings 表的 'behavior_pills' 和 'artist_strings' 两个纯文本创作键，绝不触碰其他键。
 * 每条提案项只快照自己的目标条目（不是整份数组），因此同一份提案里对同一数组的多项增删改互不引发 stale。
 * 写回时保留原始数组里的非目标元素与目标条目的扩展字段，绝不静默覆盖损坏存储。所有读写使用显式传入的 db。
 */
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { MAX_MEDIUM_TEXT, MAX_MESSAGE_CONTENT, MAX_NAME } from '@/lib/schemas';
import {
  MAX_PROPOSAL_ITEMS,
  type CreateProposalOutcome,
  type CreativeItemCreateAfter,
  type CreativeItemDeletionBefore,
  type CreativeItemSnapshot,
  type CreativeItemUpdateAfter,
  type CreativeKind,
  type ProposalBefore,
  type ProposalItemDescriptor,
  type ProposalItemOp,
  type ProposalRow,
} from '../proposal-descriptor';
import {
  MAX_REASON,
  MAX_SUMMARY,
  ProposalUndoConflict,
  checkUnscopedEvidence,
  emptyApplyResult,
  evidenceSchema,
  savePreparedProposal,
  type ItemOutcome,
  type PreparedItem,
  type ProposalApplyResult,
  type ProposalCreateContext,
} from '../proposal-shared';
import { formatAmbiguousIdError, resolveIdPrefixFromList } from '../id-prefix';

/** 长度上限与 schemas.ts 的 MAX_MEDIUM_TEXT 一致；非空 + trim 属于 Agent 提案自身的业务规则。 */
export const MAX_CREATIVE_TAGS = MAX_MEDIUM_TEXT;

const creativeConfigItemSchema = z.strictObject({
  kind: z.enum(['behavior_pill', 'artist_string']).describe('behavior_pill 行为药丸（正文 content）；artist_string 画师串预设（标签 tags）'),
  op: z.enum(['create', 'update', 'delete']).describe('create 新建；update 修改；delete 删除'),
  id: z.string().min(1).optional().describe('update / delete 必填：目标条目 ID（支持精确匹配或 ≥8 位唯一前缀）；create 禁止传入'),
  name: z.string().optional().describe(`create 必填：名称（trim 后 1..${MAX_NAME} 字）；update 可选；delete 禁传`),
  content: z.string().optional()
    .describe(`仅 behavior_pill：create 必填、update 可选的正文（trim 后非空且原串不超过 ${MAX_MESSAGE_CONTENT} 字）；delete 与 artist_string 禁传`),
  tags: z.string().optional()
    .describe(`仅 artist_string：create 必填、update 可选的画师标签（trim 后非空且原串不超过 ${MAX_CREATIVE_TAGS} 字）；delete 与 behavior_pill 禁传`),
  reason: z.string().max(MAX_REASON).describe('为什么这样改，写给主人看'),
  evidence: evidenceSchema.optional(),
  confidence: z.number().min(0).max(1).describe('对这项建议的把握（0–1）'),
});

export const createCreativeConfigProposalSchema = z.strictObject({
  summary: z.string().max(MAX_SUMMARY).describe('一句话概括这份行为药丸/画师串修改提案'),
  items: z.array(creativeConfigItemSchema).min(1).max(MAX_PROPOSAL_ITEMS)
    .describe(`修改项列表（1..${MAX_PROPOSAL_ITEMS} 项），同一 (kind, id) 在一份提案里只能出现一次`),
});
export type CreateCreativeConfigProposalInput = z.infer<typeof createCreativeConfigProposalSchema>;
type CreativeItemInput = CreateCreativeConfigProposalInput['items'][number];
type CreativeDescriptor = Extract<ProposalItemDescriptor, { target: 'creative_config' }>;

type RawEntry = Record<string, unknown>;

type RawListResult =
  | { ok: true; list: unknown[] }
  | { ok: false; error: string };

function settingKeyForKind(kind: CreativeKind): 'behavior_pills' | 'artist_strings' {
  return kind === 'behavior_pill' ? 'behavior_pills' : 'artist_strings';
}

function kindLabel(kind: CreativeKind): string {
  return kind === 'behavior_pill' ? '行为药丸' : '画师串';
}

function isPlainRecord(value: unknown): value is RawEntry {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isPlainRecord(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * 严格读取 settings 里对应创作键的原始数组：
 * - 行不存在 → 空数组 []；
 * - 存在但 JSON 损坏或顶层不是数组 → 返回 ok:false，绝不静默当成空数组覆盖原始存储。
 */
function readCreativeRawList(db: Database.Database, kind: CreativeKind): RawListResult {
  const key = settingKeyForKind(kind);
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return { ok: true, list: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value);
  } catch {
    return { ok: false, error: `${kindLabel(kind)}（${key}）的存储不是合法 JSON，已拒绝改动以免覆盖原始数据，请先修复设置数据` };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, error: `${kindLabel(kind)}（${key}）的存储不是数组，已拒绝改动以免覆盖原始数据，请先修复设置数据` };
  }
  return { ok: true, list: parsed };
}

/** 只写 behavior_pills 或 artist_strings 这一个键，传入的 list 保持原始结构（不做整表重投影）。 */
function writeCreativeItems(db: Database.Database, kind: CreativeKind, items: readonly unknown[]): void {
  const key = settingKeyForKind(kind);
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, JSON.stringify(items));
}

/** 把原始数组元素投影成 3 字段业务快照；非对象或无字符串 id 的残留项返回 null（写回时原样保留）。 */
function projectBusinessEntry(kind: CreativeKind, entry: unknown): CreativeItemSnapshot | null {
  if (!isPlainRecord(entry) || typeof entry.id !== 'string' || entry.id.length === 0) return null;
  const name = typeof entry.name === 'string' ? entry.name : '';
  if (kind === 'behavior_pill') {
    return { id: entry.id, name, content: typeof entry.content === 'string' ? entry.content : '' };
  }
  return { id: entry.id, name, tags: typeof entry.tags === 'string' ? entry.tags : '' };
}

function listBusinessItems(kind: CreativeKind, rawList: readonly unknown[]): CreativeItemSnapshot[] {
  const out: CreativeItemSnapshot[] = [];
  for (const entry of rawList) {
    const projected = projectBusinessEntry(kind, entry);
    if (projected) out.push(projected);
  }
  return out;
}

/** 扫描原始数组里全部具有指定 id 的索引（用于识别重复 ID 歧义）。 */
function findRawIndicesById(rawList: readonly unknown[], id: string): number[] {
  const indices: number[] = [];
  rawList.forEach((entry, index) => {
    if (isPlainRecord(entry) && entry.id === id) indices.push(index);
  });
  return indices;
}

function idsBefore(rawList: readonly unknown[], rawIndex: number): string[] {
  const ids: string[] = [];
  for (let i = 0; i < rawIndex; i += 1) {
    const entry = rawList[i];
    if (isPlainRecord(entry) && typeof entry.id === 'string' && entry.id.length > 0) ids.push(entry.id);
  }
  return ids;
}

function idsFrom(rawList: readonly unknown[], rawIndex: number): string[] {
  const ids: string[] = [];
  for (let i = rawIndex; i < rawList.length; i += 1) {
    const entry = rawList[i];
    if (isPlainRecord(entry) && typeof entry.id === 'string' && entry.id.length > 0) ids.push(entry.id);
  }
  return ids;
}

function dedupeIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function matchesItem(current: CreativeItemSnapshot, expected: CreativeItemSnapshot): boolean {
  return canonicalJson(current) === canonicalJson(expected);
}

/** result.creative_item 带外层 kind，与列表内条目比较时只看 id/name 与对应正文字段。 */
function matchesAppliedItem(kind: CreativeKind, current: CreativeItemSnapshot, applied: CreativeItemSnapshot): boolean {
  if (current.id !== applied.id || current.name !== applied.name) return false;
  return kind === 'behavior_pill' ? current.content === applied.content : current.tags === applied.tags;
}

function deepCopyRecord(record: RawEntry): RawEntry {
  return JSON.parse(JSON.stringify(record)) as RawEntry;
}

function creativeBodyKey(kind: CreativeKind): 'content' | 'tags' {
  return kind === 'behavior_pill' ? 'content' : 'tags';
}

/** 目标条目的 name 或对应正文字段若「存在但不是字符串」，不允许按 "" 读写，否则撤销会永久丢失原脏值（如 123）。 */
function corruptEditableField(kind: CreativeKind, rawEntry: RawEntry): string | null {
  if (Object.prototype.hasOwnProperty.call(rawEntry, 'name') && typeof rawEntry.name !== 'string') return 'name';
  const bodyKey = creativeBodyKey(kind);
  if (Object.prototype.hasOwnProperty.call(rawEntry, bodyKey) && typeof rawEntry[bodyKey] !== 'string') return bodyKey;
  return null;
}

function validateName(name: string | undefined, required: boolean, itemErrors: string[]): string | undefined {
  if (name === undefined) {
    if (required) itemErrors.push('create 项需要非空 name');
    return undefined;
  }
  const trimmed = name.trim();
  if (!trimmed) itemErrors.push('name 不能为空或全为空白');
  else if (trimmed.length > MAX_NAME) itemErrors.push(`name 不能超过 ${MAX_NAME} 字`);
  return trimmed;
}

function validateBodyField(
  kind: CreativeKind,
  raw: string | undefined,
  required: boolean,
  itemErrors: string[],
): string | undefined {
  const label = kind === 'behavior_pill' ? 'content' : 'tags';
  const maxLength = kind === 'behavior_pill' ? MAX_MESSAGE_CONTENT : MAX_CREATIVE_TAGS;
  if (raw === undefined) {
    if (required) itemErrors.push(`${kindLabel(kind)}的 ${label} 必填`);
    return undefined;
  }
  if (raw.length > maxLength) itemErrors.push(`${label} 长度（${raw.length}）超过上限 ${maxLength}`);
  const trimmed = raw.trim();
  if (!trimmed) itemErrors.push(`${label} trim 后不能为空`);
  return trimmed;
}

function prepareCreativeItem(
  db: Database.Database,
  item: CreativeItemInput,
  claimed: Map<string, number>,
  seq: number,
  context: ProposalCreateContext,
  itemErrors: string[],
): PreparedItem | null {
  const disallowed: string[] = [];
  if (item.op === 'create' && item.id !== undefined) disallowed.push('id');
  if (item.op !== 'create' && (item.id === undefined || item.id.trim().length === 0)) {
    itemErrors.push(`${item.op} 项的 id 不能为空或全为空白`);
  }
  if (item.op === 'delete' && item.name !== undefined) disallowed.push('name');
  if (item.kind === 'behavior_pill' && item.tags !== undefined) disallowed.push('tags');
  if (item.kind === 'artist_string' && item.content !== undefined) disallowed.push('content');
  if (item.op === 'delete' && item.content !== undefined) disallowed.push('content');
  if (item.op === 'delete' && item.tags !== undefined) disallowed.push('tags');
  if (disallowed.length > 0) itemErrors.push(`${item.kind} ${item.op} 项不能包含字段：${[...new Set(disallowed)].join('、')}`);

  const reason = item.reason.trim();
  if (!reason) itemErrors.push('缺少理由');
  const evidence = checkUnscopedEvidence(db, item.evidence, context.sessionId, itemErrors);

  const rawResult = readCreativeRawList(db, item.kind);
  if (!rawResult.ok) itemErrors.push(rawResult.error);

  const label = kindLabel(item.kind);
  let op: ProposalItemOp = 'update';
  let before: ProposalBefore = null;
  let after: unknown = null;

  if (item.op === 'create') {
    op = 'create';
    const name = validateName(item.name, true, itemErrors);
    const body = validateBodyField(item.kind, item.kind === 'behavior_pill' ? item.content : item.tags, true, itemErrors);
    const existingIds = new Set(rawResult.ok ? listBusinessItems(item.kind, rawResult.list).map(entry => entry.id) : []);
    let newId = randomUUID().slice(0, 12);
    while (existingIds.has(newId) || claimed.has(`${item.kind}:${newId}`)) newId = randomUUID().slice(0, 12);
    claimed.set(`${item.kind}:${newId}`, seq);

    const createAfter: CreativeItemCreateAfter = item.kind === 'behavior_pill'
      ? { name: name ?? '', content: body ?? '' }
      : { name: name ?? '', tags: body ?? '' };
    before = { creative_item_creation: { kind: item.kind, id: newId } };
    after = createAfter;
  } else {
    const rawList = rawResult.ok ? rawResult.list : [];
    const businessItems = listBusinessItems(item.kind, rawList);
    const rawId = item.id ?? '';
    let resolvedId: string | null = null;
    if (rawId.trim()) {
      const res = resolveIdPrefixFromList(businessItems.map(entry => entry.id), rawId.trim());
      if (res.status === 'exact' || res.status === 'unique') {
        resolvedId = res.id;
      } else if (res.status === 'ambiguous') {
        itemErrors.push(formatAmbiguousIdError(`${label} ID`, res));
      } else {
        itemErrors.push(`${label}不存在或前缀不足 8 位：${rawId}（请先用 get_app_settings 查看当前列表）`);
      }
    }

    if (resolvedId) {
      const claimKey = `${item.kind}:${resolvedId}`;
      const claimedBy = claimed.get(claimKey);
      if (claimedBy !== undefined) {
        itemErrors.push(`${label} ${resolvedId} 已在第 ${claimedBy} 项中处理，同一 (kind, id) 在一份提案里只能出现一次`);
      } else {
        claimed.set(claimKey, seq);
      }

      const matchingIndices = findRawIndicesById(rawList, resolvedId);
      if (matchingIndices.length > 1) {
        itemErrors.push(`${label}中存在重复 ID ${resolvedId}（共 ${matchingIndices.length} 条），无法安全定位，请先手动清理重复项`);
      }
    }

    const matchingIndices = resolvedId ? findRawIndicesById(rawList, resolvedId) : [];
    const rawIndex = matchingIndices.length === 1 ? matchingIndices[0] : -1;
    const current = rawIndex >= 0 ? projectBusinessEntry(item.kind, rawList[rawIndex]) : null;
    if (!current || rawIndex < 0) {
      if (itemErrors.length === 0) itemErrors.push(`${label}不存在或无法安全定位：${rawId}`);
      return null;
    }

    if (item.op === 'delete') {
      op = 'retire';
      before = {
        creative_item_deletion: {
          kind: item.kind,
          item: current,
          raw_item: deepCopyRecord(rawList[rawIndex] as RawEntry),
          prev_ids: idsBefore(rawList, rawIndex),
          next_ids: idsFrom(rawList, rawIndex + 1),
        } satisfies CreativeItemDeletionBefore,
      };
      after = { deleted: true };
    } else {
      op = 'update';
      const corruptField = corruptEditableField(item.kind, rawList[rawIndex] as RawEntry);
      if (corruptField) {
        itemErrors.push(`${label}「${current.name || current.id}」（${current.id}）的字段 ${corruptField} 不是字符串，为避免损坏原始数据拒绝编辑，请先手动修复`);
        return null;
      }
      const changes: CreativeItemUpdateAfter = {};
      const name = validateName(item.name, false, itemErrors);
      if (name !== undefined && name !== current.name) changes.name = name;

      const rawBody = item.kind === 'behavior_pill' ? item.content : item.tags;
      const body = validateBodyField(item.kind, rawBody, false, itemErrors);
      if (body !== undefined) {
        if (item.kind === 'behavior_pill' && body !== current.content) changes.content = body;
        if (item.kind === 'artist_string' && body !== current.tags) changes.tags = body;
      }

      if (itemErrors.length === 0 && Object.keys(changes).length === 0) {
        itemErrors.push(`对${label}「${current.name || current.id}」（${current.id}）没有实际改动`);
      }
      before = { creative_item: { kind: item.kind, item: current } };
      after = changes;
    }
  }

  if (itemErrors.length > 0 || !before) return null;
  return {
    op,
    reason,
    evidence,
    confidence: item.confidence,
    before,
    after,
    state: 'pending',
    memoryTargets: [],
    candidateTarget: null,
    warning: null,
  };
}

/** 创建行为药丸 / 画师串修改提案；只写提案表，提案不绑定角色（character_id = null）。 */
export function createCreativeConfigProposal(
  db: Database.Database,
  input: CreateCreativeConfigProposalInput,
  context: ProposalCreateContext,
): CreateProposalOutcome {
  const errors: string[] = [];
  const summary = input.summary.trim();
  if (!summary) errors.push('缺少提案概述（summary）');

  const claimed = new Map<string, number>();
  const prepared: PreparedItem[] = [];
  input.items.forEach((item, index) => {
    const seq = index + 1;
    const itemErrors: string[] = [];
    const preparedItem = prepareCreativeItem(db, item, claimed, seq, context, itemErrors);
    if (itemErrors.length > 0 || !preparedItem) {
      for (const message of itemErrors) errors.push(`第 ${seq} 项：${message}`);
      return;
    }
    prepared.push(preparedItem);
  });

  if (errors.length > 0 || prepared.length !== input.items.length) {
    return { ok: false, errors: errors.length > 0 ? errors : ['提案项不完整'] };
  }
  return savePreparedProposal(db, null, summary, prepared, context);
}

// ─── 批准与撤销 ─────────────────────────────────────────────

/** 当前批准批次里每个 kind 第一次写入前的真实 ID 顺序；不在批处理上下文中为 null。 */
let activeCreativeBatchStartIds: Map<CreativeKind, string[]> | null = null;

/**
 * 创作配置专属批准批次作用域：同一批批准里第一次触碰某个 kind 前记录真实列表顺序（batchStartIds），
 * 使同批多个删除项在之后按任意顺序撤销时都能还原「批准批次开始时的真实相对顺序」，不受批准前外部重排误导。
 */
export function executeWithCreativeBatchOrder<T>(fn: () => T): T {
  const previous = activeCreativeBatchStartIds;
  activeCreativeBatchStartIds = previous ?? new Map<CreativeKind, string[]>();
  try {
    return fn();
  } finally {
    activeCreativeBatchStartIds = previous;
  }
}

export function applyCreativeConfigItem(
  db: Database.Database,
  proposal: ProposalRow,
  descriptor: CreativeDescriptor,
): ItemOutcome {
  if (proposal.character_id !== null) {
    return { state: 'stale', detail: '行为药丸/画师串是全局配置，提案不应绑定角色，没有写入' };
  }

  const kind = descriptor.before.kind;
  const label = kindLabel(kind);

  return db.transaction((): ItemOutcome => {
    const rawResult = readCreativeRawList(db, kind);
    if (!rawResult.ok) {
      return { state: 'stale', detail: `${rawResult.error}，没有执行` };
    }
    const rawList = rawResult.list;
    if (activeCreativeBatchStartIds && !activeCreativeBatchStartIds.has(kind)) {
      activeCreativeBatchStartIds.set(kind, idsBefore(rawList, rawList.length));
    }

    if (descriptor.kind === 'creative_item_create') {
      const { id } = descriptor.before;
      if (findRawIndicesById(rawList, id).length > 0) {
        return { state: 'stale', detail: `${label} ID ${id} 已被占用，没有新建` };
      }
      const created: RawEntry = kind === 'behavior_pill'
        ? { id, name: descriptor.after.name, content: descriptor.after.content ?? '' }
        : { id, name: descriptor.after.name, tags: descriptor.after.tags ?? '' };
      writeCreativeItems(db, kind, [...rawList, created]);
      return {
        state: 'applied',
        indexIds: [],
        result: emptyApplyResult({
          creative_item: {
            kind,
            id,
            name: created.name as string,
            ...(kind === 'behavior_pill' ? { content: created.content as string } : { tags: created.tags as string }),
          },
        }),
      };
    }

    if (descriptor.kind === 'creative_item_update') {
      const { item } = descriptor.before;
      const indices = findRawIndicesById(rawList, item.id);
      if (indices.length > 1) {
        return { state: 'stale', detail: `${label} 中存在重复 ID ${item.id}，为避免误改没有执行` };
      }
      const index = indices[0] ?? -1;
      const current = index >= 0 ? projectBusinessEntry(kind, rawList[index]) : null;
      if (!current || !matchesItem(current, item)) {
        return { state: 'stale', detail: `${label}「${item.name || item.id}」（${item.id}）在提案生成后已被改动或删除，没有修改` };
      }
      const rawEntry = rawList[index] as RawEntry;
      const corruptField = corruptEditableField(kind, rawEntry);
      if (corruptField) {
        return { state: 'stale', detail: `${label}「${item.name || item.id}」（${item.id}）的字段 ${corruptField} 不是字符串，为避免损坏原始数据没有修改` };
      }
      const patchFields: RawEntry = {};
      if (descriptor.after.name !== undefined) patchFields.name = descriptor.after.name;
      const bodyKey = creativeBodyKey(kind);
      if (descriptor.after[bodyKey] !== undefined) patchFields[bodyKey] = descriptor.after[bodyKey];

      const nextRaw = rawList.slice();
      nextRaw[index] = { ...rawEntry, ...patchFields };
      writeCreativeItems(db, kind, nextRaw);
      const nextProjected = projectBusinessEntry(kind, nextRaw[index])!;
      return {
        state: 'applied',
        indexIds: [],
        result: emptyApplyResult({
          creative_item: {
            kind,
            ...nextProjected,
            had_name: Object.prototype.hasOwnProperty.call(rawEntry, 'name'),
            had_body: Object.prototype.hasOwnProperty.call(rawEntry, bodyKey),
          },
        }),
      };
    }

    if (descriptor.kind === 'creative_item_delete') {
      const { item } = descriptor.before;
      const indices = findRawIndicesById(rawList, item.id);
      if (indices.length > 1) {
        return { state: 'stale', detail: `${label} 中存在重复 ID ${item.id}，为避免误删没有执行` };
      }
      const index = indices[0] ?? -1;
      const current = index >= 0 ? projectBusinessEntry(kind, rawList[index]) : null;
      const rawTarget = index >= 0 ? rawList[index] as RawEntry : null;
      // 若 before 带完整原始对象快照，连扩展字段（如 weight）一起核对；旧提案无 raw_item 时兜底比对业务字段。
      const matchesBefore = current && (
        descriptor.before.raw_item !== undefined && rawTarget !== null
          ? canonicalJson(rawTarget) === canonicalJson(descriptor.before.raw_item)
          : matchesItem(current, item)
      );
      if (!matchesBefore) {
        return { state: 'stale', detail: `${label}「${item.name || item.id}」（${item.id}）在提案生成后已被改动或删除，没有删除` };
      }
      const rawItem = deepCopyRecord(rawTarget!);
      const nextRaw = rawList.slice();
      nextRaw.splice(index, 1);
      const deletePrevIds = idsBefore(nextRaw, index);
      const deleteNextIds = idsFrom(nextRaw, index);
      const deleteSet = new Set([...deletePrevIds, ...deleteNextIds]);
      let vanishedPrevIds: string[];
      let vanishedNextIds: string[];
      if (activeCreativeBatchStartIds) {
        // 批处理上下文：以批准批次开始时的真实顺序为基准，计算在删除后仍需补位的已消失兄弟。
        const batchStartIds = activeCreativeBatchStartIds.get(kind) ?? [];
        const batchPos = batchStartIds.indexOf(item.id);
        vanishedPrevIds = batchPos >= 0 ? batchStartIds.slice(0, batchPos).filter(id => !deleteSet.has(id)) : [];
        vanishedNextIds = batchPos >= 0 ? batchStartIds.slice(batchPos + 1).filter(id => !deleteSet.has(id)) : [];
      } else {
        // 非批处理上下文（直接单条调用）：退回提案创建时的顺序。
        vanishedPrevIds = (descriptor.before.prev_ids ?? []).filter(id => !deleteSet.has(id));
        vanishedNextIds = (descriptor.before.next_ids ?? []).filter(id => !deleteSet.has(id));
      }
      writeCreativeItems(db, kind, nextRaw);
      return {
        state: 'applied',
        indexIds: [],
        result: emptyApplyResult({
          creative_item_deletion: {
            kind,
            id: item.id,
            deleted_index: index,
            raw_item: rawItem,
            delete_prev_ids: deletePrevIds,
            delete_next_ids: deleteNextIds,
            vanished_prev_ids: dedupeIds(vanishedPrevIds),
            vanished_next_ids: dedupeIds(vanishedNextIds),
          },
        }),
      };
    }

    return { state: 'stale', detail: '未知创作配置提案类型' };
  }).immediate();
}

export function undoCreativeConfigItem(
  db: Database.Database,
  proposal: ProposalRow,
  descriptor: CreativeDescriptor,
  result: ProposalApplyResult,
): void {
  if (proposal.character_id !== null) {
    throw new ProposalUndoConflict('行为药丸/画师串是全局配置，提案归属不一致，不能撤销');
  }

  const kind = descriptor.before.kind;
  const label = kindLabel(kind);

  db.transaction(() => {
    const rawResult = readCreativeRawList(db, kind);
    if (!rawResult.ok) {
      throw new ProposalUndoConflict(`${rawResult.error}，不能撤销`);
    }
    const rawList = rawResult.list;

    if (descriptor.kind === 'creative_item_create') {
      const { id } = descriptor.before;
      const applied = result.creative_item;
      const indices = findRawIndicesById(rawList, id);
      // 完整比对原始对象（含批准后被用户加上的扩展字段 weight 等），有任何新增改动都拒绝撤销。
      const expectedRaw: RawEntry = kind === 'behavior_pill'
        ? { id, name: descriptor.after.name, content: descriptor.after.content ?? '' }
        : { id, name: descriptor.after.name, tags: descriptor.after.tags ?? '' };
      const rawCurrent = indices.length === 1 && isPlainRecord(rawList[indices[0]]) ? rawList[indices[0]] : null;
      if (
        indices.length > 1
        || !applied || applied.kind !== kind || applied.id !== id || !rawCurrent
        || canonicalJson(rawCurrent) !== canonicalJson(expectedRaw)
      ) {
        throw new ProposalUndoConflict(`${label}（${id}）在新建后已被改动、删除或出现重复 ID，不能撤销`);
      }
      const nextRaw = rawList.slice();
      nextRaw.splice(indices[0], 1);
      writeCreativeItems(db, kind, nextRaw);
      return;
    }

    if (descriptor.kind === 'creative_item_update') {
      const { item } = descriptor.before;
      const applied = result.creative_item;
      const indices = findRawIndicesById(rawList, item.id);
      const current = indices.length === 1 ? projectBusinessEntry(kind, rawList[indices[0]]) : null;
      if (
        indices.length !== 1 || !applied || applied.kind !== kind || applied.id !== item.id
        || !current || !matchesAppliedItem(kind, current, applied)
      ) {
        throw new ProposalUndoConflict(`${label}「${item.name || item.id}」（${item.id}）在批准后又被改动、删除或出现重复 ID，不能撤销`);
      }
      const index = indices[0];
      const rawEntry = rawList[index] as RawEntry;
      const bodyKey = creativeBodyKey(kind);
      const nextEntry: RawEntry = { ...rawEntry };
      if ('name' in descriptor.after) {
        if (applied.had_name === false) delete nextEntry.name;
        else nextEntry.name = item.name;
      }
      if (descriptor.after[bodyKey] !== undefined) {
        if (applied.had_body === false) delete nextEntry[bodyKey];
        else nextEntry[bodyKey] = kind === 'behavior_pill' ? (item.content ?? '') : (item.tags ?? '');
      }

      const nextRaw = rawList.slice();
      nextRaw[index] = nextEntry;
      writeCreativeItems(db, kind, nextRaw);
      return;
    }

    if (descriptor.kind === 'creative_item_delete') {
      const { item } = descriptor.before;
      const applied = result.creative_item_deletion;
      if (!applied || applied.kind !== kind || applied.id !== item.id) {
        throw new ProposalUndoConflict(`${label}「${item.name || item.id}」的删除记录不一致，不能撤销`);
      }
      if (findRawIndicesById(rawList, item.id).length > 0) {
        throw new ProposalUndoConflict(`${label} ID ${item.id} 已被重新占用，不能撤销删除`);
      }

      const deletePrevIds = applied.delete_prev_ids ?? applied.prev_ids ?? descriptor.before.prev_ids ?? [];
      const deleteNextIds = applied.delete_next_ids ?? applied.next_ids ?? descriptor.before.next_ids ?? [];
      const vanishedPrevIds = applied.vanished_prev_ids ?? [];
      const vanishedNextIds = applied.vanished_next_ids ?? [];
      const currentIds = rawList.map(entry => (isPlainRecord(entry) && typeof entry.id === 'string' ? entry.id : null));
      const maxIdx = currentIds.length;

      // 第一层：批准删除时的真实左右邻居最权威（不受批准前外部插入/重排影响）。
      let lo: number | null = null;
      for (let i = deletePrevIds.length - 1; i >= 0; i -= 1) {
        const pos = currentIds.indexOf(deletePrevIds[i]);
        if (pos !== -1) {
          lo = pos + 1;
          break;
        }
      }
      let hi: number | null = null;
      for (const nextId of deleteNextIds) {
        const pos = currentIds.indexOf(nextId);
        if (pos !== -1) {
          hi = pos;
          break;
        }
      }

      // 第二层：在合法窗口内用「创建时相邻、批准前已被删、后来又被撤销恢复的同批兄弟」细化相对位置。
      if ((lo ?? 0) <= (hi ?? maxIdx)) {
        let foundPrev = false;
        let bestP = -1;
        for (const prevId of vanishedPrevIds) {
          const p = currentIds.indexOf(prevId);
          if (p !== -1 && p >= (lo ?? 0) && (hi === null || p < hi) && p > bestP) {
            bestP = p;
          }
        }
        if (bestP !== -1) {
          lo = bestP + 1;
          foundPrev = true;
        }
        if (!foundPrev && lo === null) {
          let bestQ = Number.POSITIVE_INFINITY;
          for (const nextId of vanishedNextIds) {
            const q = currentIds.indexOf(nextId);
            if (q !== -1 && q <= (hi ?? maxIdx) && q < bestQ) bestQ = q;
          }
          if (bestQ !== Number.POSITIVE_INFINITY) hi = bestQ;
        }
      }

      const insertAt = lo ?? hi ?? Math.max(0, Math.min(Math.floor(applied.deleted_index), rawList.length));
      const rawToInsert = applied.raw_item ? deepCopyRecord(applied.raw_item) : deepCopyRecord(item as unknown as RawEntry);
      const nextRaw = rawList.slice();
      nextRaw.splice(insertAt, 0, rawToInsert);
      writeCreativeItems(db, kind, nextRaw);
      return;
    }

    throw new ProposalUndoConflict('未知的创作配置提案类型，不能撤销');
  }).immediate();
}
