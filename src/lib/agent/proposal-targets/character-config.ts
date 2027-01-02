/**
 * 提案目标 · 角色运行配置、预设绑定与侧边栏分组（第 7 个提案目标域 `character_config`）：
 * - target='character_config'：改单个角色的默认预设、按模型预设绑定、记忆注入模式与回复建议开关。
 * - target='rename_group'：重命名已有非空侧边栏分组（不绑定单角色）。
 * - target='group_layout'：把角色移入已有分组、新建分组或移回顶层（不绑定单角色）。
 * 集中管理创建校验、批准写入与冲突撤销；所有数据库读写都使用显式传入的 db。
 */
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { PRESET_ID_NONE, replaceCharacterModelPresetBindings } from '@/lib/prompt-presets';
import { normalizeCharacterMemoryChatInjectionMode } from '@/lib/memory-runtime-policy';
import { MEMORY_CHAT_INJECTION_MODES, type CharacterGroup, type CharacterModelPresetBinding } from '@/types';
import {
  buildCharacterLayout,
  createCharacterGroupId,
  findCharacterGroup,
  findGroupOfCharacter,
  insertIntoGroup,
  normalizeCharacterGroupName,
  normalizeCharacterLayout,
  sameCharacterLayout,
  type CharacterLayoutEntry,
} from '@/lib/character-groups';
import {
  applyCharacterLayoutToDb,
  listCharacterGroups,
  renameCharacterGroup,
} from '@/lib/character-group-store';
import {
  MAX_PROPOSAL_ITEMS,
  type CharacterConfigAfter,
  type CharacterConfigSnapshot,
  type CharacterGroupLayoutAfter,
  type CharacterGroupLayoutAction,
  type CharacterLayoutSnapshotEntry,
  type CreateProposalOutcome,
  type ProposalBefore,
  type ProposalItemDescriptor,
  type ProposalRow,
} from '../proposal-descriptor';
import {
  MAX_REASON,
  MAX_SUMMARY,
  ProposalUndoConflict,
  checkEvidence,
  checkUnscopedEvidence,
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

const MAX_MODEL_BINDINGS = 64;
const MAX_MODEL_NAME = 200;
const MAX_LAYOUT_CHARACTERS = 50;

const modelBindingSchema = z.strictObject({
  model: z.string().describe(`模型名，trim 后非空且不超过 ${MAX_MODEL_NAME} 字，列表内不能重复`),
  preset_id: z.string().min(1).describe(`预设 ID（支持至少 8 位唯一前缀）或 '${PRESET_ID_NONE}'（不使用预设）`),
});

const characterConfigItemSchema = z.strictObject({
  target: z.enum(['character_config', 'rename_group', 'group_layout'])
    .describe('character_config 改角色运行/预设绑定配置；rename_group 重命名分组；group_layout 调整角色分组归属'),
  character_id: z.string().min(1).optional().describe('target=character_config 必填：角色 ID'),
  active_preset_id: z.string().nullable().optional()
    .describe(`仅 target=character_config：默认预设 ID（支持 ≥8 位前缀），null / '' / '${PRESET_ID_NONE}' 表示不使用预设`),
  model_preset_bindings: z.array(modelBindingSchema).max(MAX_MODEL_BINDINGS).optional()
    .describe(`仅 target=character_config：按模型预设绑定整表替换（最多 ${MAX_MODEL_BINDINGS} 条，model 不可重复，传 [] 清空全部绑定）`),
  memory_chat_injection_mode: z.enum(MEMORY_CHAT_INJECTION_MODES).optional()
    .describe('仅 target=character_config：角色聊天记忆注入模式（full 全量 / local 本地关键词 / hybrid 混合 / vector 向量优先）'),
  reply_suggestions_enabled: z.boolean().optional().describe('仅 target=character_config：是否开启回复建议'),

  group_id: z.string().nullable().optional()
    .describe('target=rename_group 必填：分组 ID；target=group_layout：传字符串放入该已有分组，传 null 移回顶层（此时不要传 group_name）'),
  name: z.string().optional().describe('仅 target=rename_group 必填：新分组名称（trim 后 1..40 字）'),
  group_name: z.string().optional()
    .describe('仅 target=group_layout：新建分组名称（trim 后 1..40 字），与 group_id 二选一（移回顶层请显式传 group_id: null）'),
  character_ids: z.array(z.string().min(1)).min(1).max(MAX_LAYOUT_CHARACTERS).optional()
    .describe(`仅 target=group_layout 必填：要调整分组的角色 ID 列表（1..${MAX_LAYOUT_CHARACTERS} 个，不可重复）`),

  reason: z.string().max(MAX_REASON).describe('为什么这样改，写给主人看'),
  evidence: evidenceSchema.optional(),
  confidence: z.number().min(0).max(1).describe('对这项建议的把握（0–1）'),
});

export const createCharacterConfigProposalSchema = z.strictObject({
  summary: z.string().max(MAX_SUMMARY).describe('一句话概括这份角色配置/分组修改提案'),
  items: z.array(characterConfigItemSchema).min(1).max(MAX_PROPOSAL_ITEMS)
    .describe(`修改项列表（1..${MAX_PROPOSAL_ITEMS} 项），可混合角色配置、分组重命名与分组布局；group_layout 最多 1 项`),
});
export type CreateCharacterConfigProposalInput = z.infer<typeof createCharacterConfigProposalSchema>;
type CharacterConfigItemInput = CreateCharacterConfigProposalInput['items'][number];
type CharacterConfigDescriptor = Extract<ProposalItemDescriptor, { target: 'character_config' }>;

const CHARACTER_CONFIG_FIELDS = new Set([
  'character_id', 'active_preset_id', 'model_preset_bindings', 'memory_chat_injection_mode', 'reply_suggestions_enabled',
]);
const RENAME_GROUP_FIELDS = new Set(['group_id', 'name']);
const GROUP_LAYOUT_FIELDS = new Set(['group_id', 'group_name', 'character_ids']);
const OPTIONAL_TARGET_FIELDS = [
  ...CHARACTER_CONFIG_FIELDS, ...RENAME_GROUP_FIELDS, ...GROUP_LAYOUT_FIELDS,
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isPlainRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function safeTimestampAfter(now: string, previous: unknown): string {
  const nowMs = Date.parse(now);
  const baseMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const prevMs = typeof previous === 'string' ? Date.parse(previous) : NaN;
  return new Date(Math.max(baseMs, Number.isFinite(prevMs) ? prevMs + 1 : baseMs)).toISOString();
}

function sameBindings(a: readonly CharacterModelPresetBinding[], b: readonly CharacterModelPresetBinding[]): boolean {
  return a.length === b.length && a.every((item, index) => item.model === b[index].model && item.preset_id === b[index].preset_id);
}

/** 比较语义等价（仅用于「不使用预设」目标与 null / '' / '__none__' 的比较），不用于存储写入。 */
function isSemanticallyNonePreset(raw: string | null): boolean {
  return raw === null || raw.trim() === '' || raw.trim() === PRESET_ID_NONE;
}

/** 读取角色 4 项运行配置快照；active_preset_id 原样保留数据库值，绝不 trim 或改写。 */
export function loadCharacterConfigSnapshot(db: Database.Database, characterId: string): CharacterConfigSnapshot | null {
  const row = db.prepare(`
    SELECT active_preset_id, memory_chat_injection_mode, reply_suggestions_enabled
    FROM characters WHERE id = ?
  `).get(characterId) as Record<string, unknown> | undefined;
  if (!row) return null;
  const bindings = db.prepare(`
    SELECT model, preset_id FROM character_model_preset_bindings
    WHERE character_id = ? ORDER BY sort_order ASC, model ASC
  `).all(characterId) as Array<{ model: string; preset_id: string }>;
  return {
    active_preset_id: (row.active_preset_id as string | null | undefined) ?? null,
    model_preset_bindings: bindings.map(b => ({ model: String(b.model), preset_id: String(b.preset_id) })),
    memory_chat_injection_mode: normalizeCharacterMemoryChatInjectionMode(row.memory_chat_injection_mode),
    reply_suggestions_enabled: Boolean(row.reply_suggestions_enabled),
  };
}

/** 解析预设引用（支持 ≥8 位唯一前缀），返回完整预设 ID；失败写错误并返回 null。 */
function resolvePresetReference(
  db: Database.Database,
  raw: string,
  label: string,
  errors: string[],
  allowBlankAsNone = false,
): string | null {
  const trimmed = raw.trim();
  if (trimmed === PRESET_ID_NONE) return PRESET_ID_NONE;
  if (trimmed === '') {
    if (allowBlankAsNone) return PRESET_ID_NONE;
    errors.push(`${label} 不能为空字符串：不使用预设请显式写 '${PRESET_ID_NONE}'`);
    return null;
  }
  const res = resolveIdPrefix(db, { kind: 'presets' }, trimmed);
  if (res.status === 'exact' || res.status === 'unique') return res.id;
  if (res.status === 'ambiguous') {
    errors.push(formatAmbiguousIdError(label, res));
  } else {
    errors.push(`${label}不存在或前缀不足 8 位：${raw}（请先用 list_presets 查看可用预设 ID，或用 ${PRESET_ID_NONE} 表示不使用预设）`);
  }
  return null;
}

function loadPresetNames(db: Database.Database, presetIds: Iterable<string>): Record<string, string> {
  const ids = [...new Set([...presetIds].filter(id => id && id !== PRESET_ID_NONE))];
  if (ids.length === 0) return {};
  const rows = db.prepare('SELECT id, name FROM prompt_presets WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(ids)) as Array<{ id: string; name: string }>;
  return Object.fromEntries(rows.map(row => [row.id, row.name]));
}

function loadLayoutState(db: Database.Database): {
  characters: Array<{ id: string; name: string; group_id: string | null; sort_order: number }>;
  groups: CharacterGroup[];
  layout: CharacterLayoutEntry[];
} {
  // 与 applyCharacterLayoutToDb 的基准还原保持完全相同的查询顺序，避免 sort_order 并列时基准比较漂移
  const characters = db.prepare(
    'SELECT id, name, group_id, sort_order FROM characters ORDER BY sort_order ASC, updated_at DESC',
  ).all() as Array<{ id: string; name: string; group_id: string | null; sort_order: number }>;
  const groups = listCharacterGroups(db);
  return { characters, groups, layout: buildCharacterLayout(characters, groups) };
}

/** 把角色从布局任意位置摘除（暂时保留空分组，最后统一 normalize），返回新布局。 */
function detachCharacters(layout: CharacterLayoutEntry[], ids: ReadonlySet<string>): CharacterLayoutEntry[] {
  return normalizeCharacterLayout(layout.map(entry => (
    entry.type === 'group' ? { ...entry, members: entry.members.filter(id => !ids.has(id)) } : entry
  )).filter(entry => entry.type === 'character' ? !ids.has(entry.id) : true));
}

function findDisallowedFields(item: CharacterConfigItemInput, allowed: ReadonlySet<string>): string[] {
  return OPTIONAL_TARGET_FIELDS.filter(
    field => !allowed.has(field) && item[field as keyof CharacterConfigItemInput] !== undefined,
  );
}

function prepareCharacterConfigItem(
  db: Database.Database,
  item: CharacterConfigItemInput,
  context: ProposalCreateContext,
  claimedCharacters: Map<string, number>,
  seq: number,
  itemErrors: string[],
): PreparedItem | null {
  const rawCharacterId = item.character_id?.trim() ?? '';
  if (!rawCharacterId) itemErrors.push('character_config 项需要 character_id');
  const disallowed = findDisallowedFields(item, CHARACTER_CONFIG_FIELDS);
  if (disallowed.length > 0) itemErrors.push(`character_config 项不能包含分组字段：${disallowed.join('、')}`);

  let row: { id: string; name: string; updated_at: string } | undefined;
  let snapshot: CharacterConfigSnapshot | null = null;
  if (rawCharacterId) {
    const claimedBy = claimedCharacters.get(rawCharacterId);
    if (claimedBy !== undefined) {
      itemErrors.push(`角色 ${rawCharacterId} 已在第 ${claimedBy} 项中修改配置，同一份提案里同一角色只能出现一次`);
    } else {
      claimedCharacters.set(rawCharacterId, seq);
    }
    row = db.prepare('SELECT id, name, updated_at FROM characters WHERE id = ?').get(rawCharacterId) as
      { id: string; name: string; updated_at: string } | undefined;
    if (!row) itemErrors.push(`角色不存在：${rawCharacterId}`);
    else snapshot = loadCharacterConfigSnapshot(db, rawCharacterId);
  }

  const reason = item.reason.trim();
  if (!reason) itemErrors.push('缺少理由');
  const resolvedEvidence = rawCharacterId
    ? resolveEvidenceMessages(db, rawCharacterId, item.evidence, itemErrors)
    : item.evidence;
  const evidence = checkEvidence(db, row ? rawCharacterId : null, resolvedEvidence, true, context.sessionId, itemErrors);

  if (!snapshot || !row) return null;

  const after: CharacterConfigAfter = {};
  if (item.active_preset_id !== undefined) {
    const nextPreset = resolvePresetReference(db, item.active_preset_id ?? '', '默认预设', itemErrors, true);
    if (nextPreset !== null) {
      const unchanged = nextPreset === PRESET_ID_NONE
        ? isSemanticallyNonePreset(snapshot.active_preset_id)
        : nextPreset === snapshot.active_preset_id;
      if (!unchanged) after.active_preset_id = nextPreset;
    }
  }
  if (item.model_preset_bindings !== undefined) {
    const seenModels = new Set<string>();
    const nextBindings: CharacterModelPresetBinding[] = [];
    item.model_preset_bindings.forEach((binding, index) => {
      const model = binding.model.trim();
      if (!model || model.length > MAX_MODEL_NAME) {
        itemErrors.push(`model_preset_bindings[${index}] 的 model trim 后须非空且不超过 ${MAX_MODEL_NAME} 字`);
        return;
      }
      if (seenModels.has(model)) {
        itemErrors.push(`model_preset_bindings 中模型「${model}」重复出现`);
        return;
      }
      seenModels.add(model);
      const presetId = resolvePresetReference(db, binding.preset_id, `模型「${model}」绑定的预设`, itemErrors);
      if (presetId !== null) nextBindings.push({ model, preset_id: presetId });
    });
    if (!sameBindings(nextBindings, snapshot.model_preset_bindings)) after.model_preset_bindings = nextBindings;
  }
  if (item.memory_chat_injection_mode !== undefined && item.memory_chat_injection_mode !== snapshot.memory_chat_injection_mode) {
    after.memory_chat_injection_mode = item.memory_chat_injection_mode;
  }
  if (item.reply_suggestions_enabled !== undefined && item.reply_suggestions_enabled !== snapshot.reply_suggestions_enabled) {
    after.reply_suggestions_enabled = item.reply_suggestions_enabled;
  }

  if (itemErrors.length === 0 && Object.keys(after).length === 0) {
    itemErrors.push(`对角色「${row.name}」（${row.id}）的运行配置与预设绑定没有实际改动`);
  }
  if (itemErrors.length > 0) return null;

  const presetIds = [
    ...(snapshot.active_preset_id ? [snapshot.active_preset_id] : []),
    ...snapshot.model_preset_bindings.map(b => b.preset_id),
    ...(after.active_preset_id ? [after.active_preset_id] : []),
    ...(after.model_preset_bindings ?? []).map(b => b.preset_id),
  ];
  return {
    op: 'update',
    reason,
    evidence,
    confidence: item.confidence,
    before: {
      character_config: {
        id: row.id,
        name: row.name,
        snapshot,
        preset_names: loadPresetNames(db, presetIds),
      },
    },
    after,
    state: 'pending',
    memoryTargets: [],
    candidateTarget: null,
    warning: null,
  };
}

function prepareRenameGroupItem(
  db: Database.Database,
  item: CharacterConfigItemInput,
  context: ProposalCreateContext,
  claimedGroups: Map<string, number>,
  seq: number,
  itemErrors: string[],
): PreparedItem | null {
  const groupId = item.group_id?.trim() ?? '';
  if (!groupId) itemErrors.push('rename_group 项需要非空 group_id');
  const disallowed = findDisallowedFields(item, RENAME_GROUP_FIELDS);
  if (disallowed.length > 0) itemErrors.push(`rename_group 项不能包含字段：${disallowed.join('、')}`);

  const reason = item.reason.trim();
  if (!reason) itemErrors.push('缺少理由');
  const evidence = checkUnscopedEvidence(db, item.evidence, context.sessionId, itemErrors);

  let nonEmptyGroup: { id: string; name: string } | undefined;
  let normalizedName: string | null = null;
  if (groupId) {
    const group = db.prepare('SELECT id, name FROM character_groups WHERE id = ?').get(groupId) as
      { id: string; name: string } | undefined;
    nonEmptyGroup = group && listCharacterGroups(db).some(g => g.id === groupId) ? group : undefined;
    if (!nonEmptyGroup) {
      itemErrors.push(`分组 ${groupId} 不存在或为空分组`);
    } else {
      const claimedBy = claimedGroups.get(groupId);
      if (claimedBy !== undefined) {
        itemErrors.push(`分组 ${groupId} 已在第 ${claimedBy} 项中处理，同一份提案里同一分组不能重复修改`);
      } else {
        claimedGroups.set(groupId, seq);
      }
      normalizedName = normalizeCharacterGroupName(item.name);
      if (normalizedName === null) itemErrors.push('新分组名称 name 不能为空且不能超过 40 字');
      else if (normalizedName === nonEmptyGroup.name) {
        itemErrors.push(`分组「${nonEmptyGroup.name}」的新名称与原名相同，没有实际改动`);
      }
    }
  }

  if (itemErrors.length > 0 || !nonEmptyGroup || normalizedName === null) return null;

  return {
    op: 'update',
    reason,
    evidence,
    confidence: item.confidence,
    before: { character_group_rename: { id: nonEmptyGroup.id, name: nonEmptyGroup.name } },
    after: { name: normalizedName },
    state: 'pending',
    memoryTargets: [],
    candidateTarget: null,
    warning: null,
  };
}

function prepareGroupLayoutItem(
  db: Database.Database,
  item: CharacterConfigItemInput,
  context: ProposalCreateContext,
  itemErrors: string[],
): PreparedItem | null {
  const disallowed = findDisallowedFields(item, GROUP_LAYOUT_FIELDS);
  if (disallowed.length > 0) itemErrors.push(`group_layout 项不能包含字段：${disallowed.join('、')}`);

  const reason = item.reason.trim();
  if (!reason) itemErrors.push('缺少理由');
  const evidence = checkUnscopedEvidence(db, item.evidence, context.sessionId, itemErrors);

  const { characters, layout: beforeLayout } = loadLayoutState(db);
  const characterById = new Map(characters.map(c => [c.id, c]));
  const characterIds = item.character_ids ?? [];
  if (characterIds.length === 0) itemErrors.push('group_layout 项需要非空 character_ids（1..50 个）');
  const seenIds = new Set<string>();
  for (const cid of characterIds) {
    if (seenIds.has(cid)) {
      itemErrors.push(`character_ids 中角色 ${cid} 重复出现`);
      continue;
    }
    seenIds.add(cid);
    if (!characterById.has(cid)) itemErrors.push(`角色不存在：${cid}`);
  }

  const hasGroupIdString = typeof item.group_id === 'string';
  const hasGroupIdNull = item.group_id === null;
  const hasGroupName = item.group_name !== undefined;
  const modeCount = (hasGroupIdString ? 1 : 0) + (hasGroupIdNull ? 1 : 0) + (hasGroupName ? 1 : 0);
  if (modeCount !== 1) {
    itemErrors.push('group_layout 的目标分组必须三选一：group_id 字符串（已有分组）、group_name（新建分组），或 group_id: null（移回顶层）');
  }

  let afterLayout: CharacterLayoutEntry[] = beforeLayout;
  let action: CharacterGroupLayoutAction | null = null;

  if (modeCount === 1 && seenIds.size === characterIds.length && characterIds.every(id => characterById.has(id))) {
    if (hasGroupIdString) {
      const groupId = (item.group_id as string).trim();
      const groupEntry = findCharacterGroup(beforeLayout, groupId);
      if (!groupEntry) {
        itemErrors.push(`目标分组 ${groupId} 不存在或为空分组，请用 group_name 新建分组`);
      } else {
        afterLayout = beforeLayout;
        for (const cid of characterIds) {
          const currentGroup = findCharacterGroup(afterLayout, groupId);
          const members = currentGroup ? currentGroup.members : [];
          afterLayout = insertIntoGroup(afterLayout, cid, groupId, members.length);
        }
        action = { kind: 'move_to_group', count: characterIds.length, group_name: groupEntry.name };
      }
    } else if (hasGroupName) {
      const groupName = normalizeCharacterGroupName(item.group_name);
      if (groupName === null) {
        itemErrors.push('新分组名称 group_name 不能为空且不能超过 40 字');
      } else {
        const existingIds = new Set(beforeLayout.map(entry => entry.id));
        let newGroupId = createCharacterGroupId();
        while (existingIds.has(newGroupId)) newGroupId = createCharacterGroupId();
        const rest = detachCharacters(beforeLayout, new Set(characterIds));
        afterLayout = normalizeCharacterLayout([
          ...rest,
          { type: 'group', id: newGroupId, name: groupName, members: characterIds.slice() },
        ]);
        action = { kind: 'create_group', count: characterIds.length, group_name: groupName };
      }
    } else {
      // group_id === null：把仍在分组里的角色移回顶层（已在顶层的角色保持原位），按 character_ids 顺序排在顶层末尾
      afterLayout = beforeLayout;
      const movedIds: string[] = [];
      for (const cid of characterIds) {
        if (findGroupOfCharacter(afterLayout, cid) !== null) movedIds.push(cid);
      }
      if (movedIds.length > 0) afterLayout = detachCharacters(afterLayout, new Set(movedIds));
      afterLayout = normalizeCharacterLayout([
        ...afterLayout,
        ...movedIds.map(id => ({ type: 'character' as const, id })),
      ]);
      action = { kind: 'move_to_top', count: movedIds.length };
    }
  }

  if (itemErrors.length === 0 && sameCharacterLayout(beforeLayout, afterLayout)) {
    itemErrors.push('所选角色已在目标分组位置，分组布局没有实际改动');
  }
  if (itemErrors.length > 0 || !action) return null;

  const characterNames = Object.fromEntries(characters.map(c => [c.id, c.name]));
  return {
    op: 'update',
    reason,
    evidence,
    confidence: item.confidence,
    before: {
      character_group_layout: {
        layout: beforeLayout as CharacterLayoutSnapshotEntry[],
        character_names: characterNames,
        moved_character_ids: characterIds.slice(),
        action,
      },
    },
    after: { layout: afterLayout as CharacterLayoutSnapshotEntry[] } satisfies CharacterGroupLayoutAfter,
    state: 'pending',
    memoryTargets: [],
    candidateTarget: null,
    warning: null,
  };
}

/** group_layout 会触及的已有分组：目标分组（若指定已有分组）+ 被移动角色当前所在的原分组。 */
function touchedGroupsForLayoutItem(
  item: CharacterConfigItemInput,
  currentGroupByChar: ReadonlyMap<string, string | null>,
): Set<string> {
  const ids = new Set<string>();
  if (typeof item.group_id === 'string' && item.group_id.trim()) ids.add(item.group_id.trim());
  for (const cid of item.character_ids ?? []) {
    const gid = currentGroupByChar.get(cid);
    if (gid) ids.add(gid);
  }
  return ids;
}

/**
 * 创建角色运行配置 / 分组修改提案，只写 agent_proposals / agent_proposal_items。
 * 若整份提案全部为同一角色的 character_config 项则绑定该角色外键，否则为 NULL。
 */
export function createCharacterConfigProposal(
  db: Database.Database,
  input: CreateCharacterConfigProposalInput,
  context: ProposalCreateContext,
): CreateProposalOutcome {
  const errors: string[] = [];
  const summary = input.summary.trim();
  if (!summary) errors.push('缺少提案概述（summary）');

  // 预先算出每个 group_layout 触及的分组集合，与 rename_group 做与顺序无关的撞车检查
  const { characters } = loadLayoutState(db);
  const currentGroupByChar = new Map(characters.map(c => [c.id, c.group_id]));
  const touchedByLayoutSeq = new Map<number, Set<string>>();
  let layoutCount = 0;
  input.items.forEach((item, index) => {
    if (item.target !== 'group_layout') return;
    layoutCount += 1;
    if (layoutCount > 1) errors.push(`第 ${index + 1} 项：同一份提案里 group_layout 最多出现 1 次`);
    touchedByLayoutSeq.set(index + 1, touchedGroupsForLayoutItem(item, currentGroupByChar));
  });

  const claimedCharacters = new Map<string, number>();
  const claimedGroups = new Map<string, number>();
  const prepared: PreparedItem[] = [];
  const characterTargets: Array<string | null> = [];

  input.items.forEach((item, index) => {
    const seq = index + 1;
    const itemErrors: string[] = [];
    let preparedItem: PreparedItem | null = null;
    let itemCharacterId: string | null = null;

    if (item.target === 'character_config') {
      preparedItem = prepareCharacterConfigItem(db, item, context, claimedCharacters, seq, itemErrors);
      itemCharacterId = preparedItem ? (item.character_id?.trim() ?? null) : null;
    } else if (item.target === 'rename_group') {
      const gid = typeof item.group_id === 'string' ? item.group_id.trim() : '';
      for (const [layoutSeq, touched] of touchedByLayoutSeq) {
        if (gid && touched.has(gid)) {
          itemErrors.push(`分组 ${gid} 同时在第 ${layoutSeq} 项的 group_layout 中调整，rename_group 不能与同一分组的布局改动放在同一份提案里`);
        }
      }
      preparedItem = prepareRenameGroupItem(db, item, context, claimedGroups, seq, itemErrors);
      itemCharacterId = null;
    } else {
      preparedItem = prepareGroupLayoutItem(db, item, context, itemErrors);
      itemCharacterId = null;
    }

    if (itemErrors.length > 0 || !preparedItem) {
      for (const message of itemErrors) errors.push(`第 ${seq} 项：${message}`);
      return;
    }
    prepared.push(preparedItem);
    characterTargets.push(itemCharacterId);
  });

  if (errors.length > 0) return { ok: false, errors };

  const allCharacterItems = characterTargets.length === prepared.length && characterTargets.every(id => id !== null);
  const distinctCharacterIds = new Set(characterTargets.filter((id): id is string => id !== null));
  const proposalCharacterId = allCharacterItems && distinctCharacterIds.size === 1
    ? [...distinctCharacterIds][0]
    : null;

  return savePreparedProposal(db, proposalCharacterId, summary, prepared, context);
}

// ─── 批准与撤销 ─────────────────────────────────────────────

function loadCharacterConfigRow(
  db: Database.Database,
  id: string,
): { id: string; name: string; updated_at: string } | undefined {
  return db.prepare('SELECT id, name, updated_at FROM characters WHERE id = ?').get(id) as
    { id: string; name: string; updated_at: string } | undefined;
}

/**
 * 只写入 patch 中实际出现的列并推进 updated_at；只有显式给出 model_preset_bindings 时才重建绑定表。
 * 批准传「本次 after 覆盖后的值」、撤销传「before.snapshot 中被改过的原值」，都走这一个函数，杜绝多写未改列。
 */
function writeCharacterConfigPatch(
  db: Database.Database,
  characterId: string,
  patch: CharacterConfigAfter,
  previousUpdatedAt: unknown,
  now: string,
): void {
  const sets: string[] = [];
  const values: unknown[] = [];
  if (patch.active_preset_id !== undefined) {
    sets.push('active_preset_id = ?');
    values.push(patch.active_preset_id);
  }
  if (patch.memory_chat_injection_mode !== undefined) {
    sets.push('memory_chat_injection_mode = ?');
    values.push(patch.memory_chat_injection_mode);
  }
  if (patch.reply_suggestions_enabled !== undefined) {
    sets.push('reply_suggestions_enabled = ?');
    values.push(patch.reply_suggestions_enabled ? 1 : 0);
  }
  sets.push('updated_at = ?');
  values.push(safeTimestampAfter(now, previousUpdatedAt), characterId);
  const changes = db.prepare(`UPDATE characters SET ${sets.join(', ')} WHERE id = ?`).run(...values).changes;
  if (changes !== 1) throw new Error(`更新角色 ${characterId} 运行配置失败`);
  if ('model_preset_bindings' in patch && patch.model_preset_bindings !== undefined) {
    replaceCharacterModelPresetBindings(characterId, patch.model_preset_bindings, db);
  }
}

function presetDisplayName(presetNames: Record<string, string>, presetId: string): string {
  return Object.hasOwn(presetNames, presetId) && presetNames[presetId] ? `${presetNames[presetId]}（${presetId}）` : presetId;
}

/** 校验准备还原的预设引用：只检查「提案生成时曾有效（在 preset_names 里）」的预设，若已被删除则拒绝撤销。 */
function assertRestorablePresets(
  db: Database.Database,
  snapshot: CharacterConfigSnapshot,
  presetNames: Record<string, string>,
  after: CharacterConfigAfter,
): void {
  const idsToCheck: string[] = [];
  if ('active_preset_id' in after) {
    const id = snapshot.active_preset_id;
    if (typeof id === 'string' && id.trim() !== '' && id.trim() !== PRESET_ID_NONE && Object.hasOwn(presetNames, id)) {
      idsToCheck.push(id);
    }
  }
  if ('model_preset_bindings' in after) {
    for (const binding of snapshot.model_preset_bindings) {
      if (
        typeof binding.preset_id === 'string'
        && binding.preset_id.trim() !== ''
        && binding.preset_id.trim() !== PRESET_ID_NONE
        && Object.hasOwn(presetNames, binding.preset_id)
      ) {
        idsToCheck.push(binding.preset_id);
      }
    }
  }
  for (const id of new Set(idsToCheck)) {
    if (!db.prepare('SELECT 1 FROM prompt_presets WHERE id = ?').get(id)) {
      throw new ProposalUndoConflict(`原预设 ${presetDisplayName(presetNames, id)}（${id}）已被删除，不能撤销写回失效绑定`);
    }
  }
}

function layoutGroupMap(layout: CharacterLayoutSnapshotEntry[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of layout) {
    if (entry.type === 'group') map.set(entry.id, entry.name);
  }
  return map;
}

/**
 * 校验「即将被删除的分组」（在 fromLayout 中存在、toLayout 中消失）的当前名称仍等于快照中的名称：
 * sameCharacterLayout 不比名称，但 pruneEmptyCharacterGroups 会物理删掉变空的分组，改名不能被静默抹掉。
 */
function findChangedGroupToDissolve(
  db: Database.Database,
  fromLayout: CharacterLayoutSnapshotEntry[],
  toLayout: CharacterLayoutSnapshotEntry[],
): { id: string; expectedName: string; currentName: string | null } | null {
  const targetGroups = layoutGroupMap(toLayout);
  for (const [id, expectedName] of layoutGroupMap(fromLayout)) {
    if (targetGroups.has(id)) continue;
    const row = db.prepare('SELECT name FROM character_groups WHERE id = ?').get(id) as { name: string } | undefined;
    const currentName = row?.name ?? null;
    if (currentName !== expectedName) return { id, expectedName, currentName };
  }
  return null;
}

export function applyCharacterConfigItem(
  db: Database.Database,
  proposal: ProposalRow,
  descriptor: CharacterConfigDescriptor,
  now: string,
): ItemOutcome {
  switch (descriptor.kind) {
    case 'character_config_update': {
      const target = descriptor.before;
      if (proposal.character_id !== null && proposal.character_id !== target.id) {
        return { state: 'stale', detail: `角色 ${target.id} 与提案归属角色不一致，没有修改` };
      }
      const row = loadCharacterConfigRow(db, target.id);
      if (!row) {
        return { state: 'stale', detail: `角色「${target.name}」（${target.id}）已删除，没有修改运行配置` };
      }
      const current = loadCharacterConfigSnapshot(db, target.id)!;
      if (canonicalJson(current) !== canonicalJson(target.snapshot)) {
        return { state: 'stale', detail: `角色「${target.name}」的运行配置或预设绑定在提案生成后已被改动，没有修改` };
      }

      // 只校验本次新写入的预设引用是否存在；未改动的旧预设即使已失效也不拦截（运行时会回退）。
      const referencedToCheck: string[] = [];
      if (descriptor.after.active_preset_id != null && descriptor.after.active_preset_id !== PRESET_ID_NONE) {
        referencedToCheck.push(descriptor.after.active_preset_id);
      }
      if (descriptor.after.model_preset_bindings !== undefined) {
        for (const binding of descriptor.after.model_preset_bindings) {
          if (binding.preset_id !== PRESET_ID_NONE) referencedToCheck.push(binding.preset_id);
        }
      }
      for (const presetId of new Set(referencedToCheck)) {
        if (!db.prepare('SELECT 1 FROM prompt_presets WHERE id = ?').get(presetId)) {
          return {
            state: 'stale',
            detail: `预设 ${presetDisplayName(target.preset_names ?? {}, presetId)} 已被删除，没有修改`,
          };
        }
      }

      writeCharacterConfigPatch(db, target.id, descriptor.after, row.updated_at, now);
      const stored = loadCharacterConfigSnapshot(db, target.id)!;
      return {
        state: 'applied',
        indexIds: [],
        result: emptyApplyResult({ character_config: { id: target.id, snapshot: stored } }),
      };
    }

    case 'character_group_rename': {
      const target = descriptor.before;
      const current = db.prepare('SELECT id, name FROM character_groups WHERE id = ?').get(target.id) as
        { id: string; name: string } | undefined;
      if (!current || current.name !== target.name) {
        return { state: 'stale', detail: `分组「${target.name}」（${target.id}）在提案生成后已被重命名或删除，没有修改` };
      }
      const updated = renameCharacterGroup(db, target.id, descriptor.after.name);
      if (!updated) return { state: 'stale', detail: `分组「${target.name}」不存在，没有修改` };
      return {
        state: 'applied',
        indexIds: [],
        result: emptyApplyResult({ character_group_rename: { id: target.id, name: updated.name } }),
      };
    }

    case 'character_group_layout': {
      const beforeLayout = descriptor.before.layout;
      const afterLayout = descriptor.after.layout;
      if (!Array.isArray(afterLayout) || afterLayout.length === 0) {
        return { state: 'stale', detail: '目标分组布局为空，没有写入' };
      }
      return db.transaction((): ItemOutcome => {
        const changed = findChangedGroupToDissolve(db, beforeLayout, afterLayout);
        if (changed) {
          return {
            state: 'stale',
            detail: `分组「${changed.expectedName}」在提案生成后已被改名为「${changed.currentName ?? '（已删除）'}」，本次会解散该分组，为避免误删新名称已跳过`,
          };
        }
        const ok = applyCharacterLayoutToDb(db, afterLayout, beforeLayout);
        if (!ok) {
          return { state: 'stale', detail: '侧边栏分组或角色顺序在提案生成后已被改动，没有修改分组布局' };
        }
        return {
          state: 'applied',
          indexIds: [],
          result: emptyApplyResult({ character_group_layout: { layout: afterLayout } }),
        };
      }).immediate();
    }
  }
}

export function undoCharacterConfigItem(
  db: Database.Database,
  proposal: ProposalRow,
  descriptor: CharacterConfigDescriptor,
  result: ProposalApplyResult,
  now: string,
): void {
  switch (descriptor.kind) {
    case 'character_config_update': {
      const target = descriptor.before;
      const applied = result.character_config;
      const row = proposal.character_id !== null && proposal.character_id !== target.id
        ? undefined
        : loadCharacterConfigRow(db, target.id);
      const current = row ? loadCharacterConfigSnapshot(db, target.id) : null;
      if (
        !applied || applied.id !== target.id || !row || !current
        || canonicalJson(current) !== canonicalJson(applied.snapshot)
      ) {
        throw new ProposalUndoConflict(`角色「${target.name}」（${target.id}）的运行配置或预设绑定在批准后又被改动或删除，不能撤销`);
      }

      assertRestorablePresets(db, target.snapshot, target.preset_names ?? {}, descriptor.after);

      // 只还原本次实际改过的字段：未改的列与模型绑定表一律不碰，保留原 DB 存储形态
      const restore: CharacterConfigAfter = {};
      if ('active_preset_id' in descriptor.after) restore.active_preset_id = target.snapshot.active_preset_id;
      if ('memory_chat_injection_mode' in descriptor.after) restore.memory_chat_injection_mode = target.snapshot.memory_chat_injection_mode;
      if ('reply_suggestions_enabled' in descriptor.after) restore.reply_suggestions_enabled = target.snapshot.reply_suggestions_enabled;
      if ('model_preset_bindings' in descriptor.after) restore.model_preset_bindings = target.snapshot.model_preset_bindings;
      writeCharacterConfigPatch(db, target.id, restore, row.updated_at, now);
      return;
    }

    case 'character_group_rename': {
      const target = descriptor.before;
      const applied = result.character_group_rename;
      const current = db.prepare('SELECT id, name FROM character_groups WHERE id = ?').get(target.id) as
        { id: string; name: string } | undefined;
      if (!applied || applied.id !== target.id || !current || current.name !== applied.name) {
        throw new ProposalUndoConflict(`分组「${target.name}」（${target.id}）在批准后又被重命名或删除，不能撤销`);
      }
      renameCharacterGroup(db, target.id, target.name);
      return;
    }

    case 'character_group_layout': {
      const appliedLayout = result.character_group_layout?.layout ?? descriptor.after.layout;
      if (!sameCharacterLayout(appliedLayout, descriptor.after.layout)) {
        throw new ProposalUndoConflict('分组布局提案记录不一致，不能撤销');
      }
      db.transaction(() => {
        // 找出撤销后会被清理的分组（在 after 中存在、在 before 中消失），若主人改过名字则不能连带删掉
        const changed = findChangedGroupToDissolve(db, appliedLayout, descriptor.before.layout);
        if (changed) {
          throw new ProposalUndoConflict(`新建分组「${changed.expectedName}」在批准后已被改名为「${changed.currentName ?? '（已删除）'}」，撤销会删除该分组，请先确认后再处理`);
        }
        const ok = applyCharacterLayoutToDb(db, descriptor.before.layout, appliedLayout);
        if (!ok) {
          throw new ProposalUndoConflict('侧边栏分组或角色顺序在批准后又被改动，不能撤销分组调整');
        }
      }).immediate();
      return;
    }
  }
}
