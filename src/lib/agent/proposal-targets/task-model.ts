/**
 * 提案目标 · 任务模型与全局按模型任务系统提示词（第 6 个提案目标域 `task_model`）：
 * - target='character'：改单个角色的 background_provider_id / background_model / image_prompt_model
 *   与两套按模型思考强度（局部合并 patch，null 删除该模型键），不污染角色卡文本字段快照。
 * - target='system_prompt'：改全局共享的 task_background_system_prompt_by_model /
 *   task_image_prompt_system_prompt_by_model 中某模型的提示词。
 * 集中管理创建校验、批准写入与冲突撤销。
 */
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  isReservedPromptModelKey,
  MAX_TASK_MODEL_NAME,
  MAX_TASK_PROMPT_CHARS,
  MAX_TASK_PROMPT_MODELS,
} from '@/lib/background-system-prompt';
import {
  normalizeCharacterStoredTaskModels,
  serializeReasoningMap,
  type CharacterStoredTaskModelFields,
} from '@/lib/character-task-models';
import { isReasoningEffort, REASONING_EFFORT_VALUES } from '@/lib/reasoning-effort';
import {
  loadTaskModelPrompts,
  setTaskModelPrompt,
  type TaskPromptKind,
} from '@/lib/task-model-prompts';
import type { ReasoningEffort } from '@/types';
import { applyTextEdits } from '../preset-edit';
import { listAffectedCharactersForTaskPrompt } from '../tools/task-model-tools';
import {
  MAX_PROPOSAL_ITEMS,
  type CharacterTaskModelsAfter,
  type CreateProposalOutcome,
  type PresetTextEdit,
  type ProposalBefore,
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

const MAX_REASONING_MAP_KEYS = 256;
const MAX_REASONING_MODEL_NAME = 200;
const MAX_PROMPT_EDITS = 20;

/**
 * reasoning map 局部合并 patch 的 schema。
 * 不用 z.record：zod v4 的 record 在解析时会静默丢掉 `__proto__` 键，导致无法对保留键给出明确报错。
 * 这里在 superRefine 里直接检查原始对象键（不 trim 改写原始键名，trim 与合并统一在业务层做），
 * 并用 .meta 输出标准 JSON Schema 供上游工具定义使用。
 */
function reasoningPatchSchema(fieldLabel: string) {
  return z.unknown().superRefine((val, ctx) => {
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      ctx.addIssue({ code: 'custom', message: `${fieldLabel} 必须是 { 模型名: 思考强度或 null } 对象` });
      return;
    }
    for (const rawKey of Object.keys(val)) {
      const key = rawKey.trim();
      if (!key || key.length > MAX_REASONING_MODEL_NAME) {
        ctx.addIssue({
          code: 'custom',
          message: `${fieldLabel} 的模型键 trim 后须非空且不超过 ${MAX_REASONING_MODEL_NAME} 字：${JSON.stringify(rawKey)}`,
        });
      }
      if (isReservedPromptModelKey(key)) {
        ctx.addIssue({ code: 'custom', message: `${fieldLabel} 的模型键不能是保留字：${key}` });
      }
      const effort = (val as Record<string, unknown>)[rawKey];
      if (effort !== null && !isReasoningEffort(effort)) {
        ctx.addIssue({
          code: 'custom',
          message: `${fieldLabel} 中模型「${key}」的思考强度不合法：${JSON.stringify(effort)}（可选 ${REASONING_EFFORT_VALUES.join('/')}，或 null 表示删除该模型键）`,
        });
      }
    }
  }).transform(val => {
    const out: Record<string, ReasoningEffort | null> = {};
    for (const [rawKey, effort] of Object.entries(val as Record<string, unknown>)) {
      const key = rawKey.trim();
      if (Object.hasOwn(out, key)) {
        // 大小写/空白归一后同名时后出现的覆盖先出现的
        delete out[key];
      }
      Object.defineProperty(out, key, {
        value: effort as ReasoningEffort | null,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }).meta({
    // 不输出 propertyNames：部分 OpenAI / Gemini 中转上游会 400 拒绝该关键字；键约束由 superRefine 严格兜底
    type: 'object',
    description: `${fieldLabel}：按模型键局部合并，未提及的模型保持原值；值为 null 表示删除该模型键`,
    additionalProperties: {
      anyOf: [
        { type: 'string', enum: [...REASONING_EFFORT_VALUES] },
        { type: 'null' },
      ],
    },
  });
}

const promptTextEditSchema = z.strictObject({
  old_text: z.string().min(1).describe('原文中要替换的片段，逐字复制，须在当前提示词中恰好出现一次（含重叠计数）'),
  new_text: z.string().describe('替换后的文本；空字符串表示删除该片段'),
});

const taskModelProposalItemSchema = z.strictObject({
  target: z.enum(['character', 'system_prompt'])
    .describe('character 修改某个角色的任务模型配置；system_prompt 修改某模型全局共享的任务系统提示词'),
  character_id: z.string().min(1).optional()
    .describe('target=character 必填：角色 ID'),
  background_provider_id: z.string().optional()
    .describe('仅 target=character：任务接口 ID（支持精确或 ≥8 位唯一前缀），空字符串 "" 表示回退主聊天接口'),
  background_model: z.string().optional()
    .describe(`仅 target=character：后台任务模型，空字符串 "" 表示回退主聊天模型，最长 ${MAX_TASK_MODEL_NAME} 字`),
  image_prompt_model: z.string().optional()
    .describe(`仅 target=character：生图提示词模型，空字符串 "" 表示跟随后台任务模型，最长 ${MAX_TASK_MODEL_NAME} 字`),
  background_reasoning_by_model: reasoningPatchSchema('background_reasoning_by_model').optional()
    .describe(`仅 target=character：后台任务思考强度按模型局部合并（未提及模型保留；值为 null 删除该模型键；合并后最多 ${MAX_REASONING_MAP_KEYS} 键）。思考强度绑定「实际使用的模型」：background_model 留空时填主聊天模型的名字`),
  image_prompt_reasoning_by_model: reasoningPatchSchema('image_prompt_reasoning_by_model').optional()
    .describe('仅 target=character：生图提示词思考强度按模型局部合并（规则同上）。只有显式设置 image_prompt_model 时才生效；image_prompt_model 留空时运行时跟随后台模型的思考强度'),

  kind: z.enum(['background', 'image_prompt']).optional()
    .describe('仅 target=system_prompt 必填：background 后台任务系统提示词，image_prompt 生图提示词系统提示词'),
  model: z.string().optional()
    .describe(`仅 target=system_prompt 必填：模型名（trim 非空、≤${MAX_TASK_MODEL_NAME} 字、非保留键）`),
  edits: z.array(promptTextEditSchema).min(1).max(MAX_PROMPT_EDITS).optional()
    .describe(`仅 target=system_prompt：定位替换（1..${MAX_PROMPT_EDITS} 处，按顺序生效），与 content 二选一；当前提示词为空或未配置时请用 content`),
  content: z.string().optional()
    .describe(`仅 target=system_prompt：整段设置或覆盖提示词（空字符串 "" 表示清空并删除该模型键），与 edits 二选一，最长 ${MAX_TASK_PROMPT_CHARS} 字`),

  reason: z.string().max(MAX_REASON).describe('为什么这样改，写给主人看'),
  evidence: evidenceSchema.optional(),
  confidence: z.number().min(0).max(1).describe('对这项建议的把握（0–1）'),
});

export const createTaskModelProposalSchema = z.strictObject({
  summary: z.string().max(MAX_SUMMARY).describe('一句话概括这份任务模型/提示词修改提案'),
  items: z.array(taskModelProposalItemSchema).min(1).max(MAX_PROPOSAL_ITEMS)
    .describe(`修改项列表（1..${MAX_PROPOSAL_ITEMS} 项），可混合不同角色与全局模型提示词`),
});
export type CreateTaskModelProposalInput = z.infer<typeof createTaskModelProposalSchema>;
type TaskModelProposalItemInput = CreateTaskModelProposalInput['items'][number];
type TaskModelDescriptor = Extract<ProposalItemDescriptor, { target: 'task_model' }>;

const CHARACTER_ITEM_FIELDS = new Set([
  'character_id', 'background_provider_id', 'background_model', 'image_prompt_model',
  'background_reasoning_by_model', 'image_prompt_reasoning_by_model',
]);
const SYSTEM_PROMPT_ITEM_FIELDS = new Set(['kind', 'model', 'edits', 'content']);
const OPTIONAL_ITEM_FIELDS = [...CHARACTER_ITEM_FIELDS, ...SYSTEM_PROMPT_ITEM_FIELDS];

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

/** 合并 reasoning patch 到已有 map，返回新对象；null 删除对应键。 */
function mergeReasoningPatch(
  current: Record<string, ReasoningEffort>,
  patch: Record<string, ReasoningEffort | null>,
): Record<string, ReasoningEffort> {
  const merged: Record<string, ReasoningEffort> = { ...current };
  for (const [rawModel, effort] of Object.entries(patch)) {
    const model = rawModel.trim();
    if (!model || model.length > MAX_REASONING_MODEL_NAME || isReservedPromptModelKey(model)) continue;
    if (effort === null) {
      if (Object.hasOwn(merged, model)) delete merged[model];
    } else if (isReasoningEffort(effort)) {
      Object.defineProperty(merged, model, {
        value: effort,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return merged;
}

/** 计算两个 reasoning map 之间的增量差异（被删除的键记为 null）。 */
function diffReasoningMap(
  before: Record<string, ReasoningEffort>,
  after: Record<string, ReasoningEffort>,
): Record<string, ReasoningEffort | null> {
  const diff: Record<string, ReasoningEffort | null> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (Object.hasOwn(before, key) && Object.hasOwn(after, key) && before[key] === after[key]) continue;
    Object.defineProperty(diff, key, {
      value: Object.hasOwn(after, key) ? after[key] : null,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return diff;
}

function loadProviderNames(db: Database.Database, providerIds: readonly string[]): Record<string, string> {
  const ids = [...new Set(providerIds.filter(id => id.trim().length > 0))];
  if (ids.length === 0) return {};
  const rows = db.prepare(`
    SELECT id, name FROM api_providers WHERE id IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(ids)) as Array<{ id: string; name: string }>;
  return Object.fromEntries(rows.map(row => [row.id, row.name]));
}

function validModelField(value: string | undefined, label: string, errors: string[]): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length > MAX_TASK_MODEL_NAME) {
    errors.push(`${label}长度不能超过 ${MAX_TASK_MODEL_NAME} 字`);
    return undefined;
  }
  return trimmed;
}

function validPromptModel(raw: string | undefined, errors: string[]): string | null {
  const model = raw?.trim() ?? '';
  if (!model || model.length > MAX_TASK_MODEL_NAME || isReservedPromptModelKey(model)) {
    errors.push(`model 非法：${JSON.stringify(raw)}（trim 后须非空、不超过 ${MAX_TASK_MODEL_NAME} 字，且不能是 __proto__、constructor、prototype）`);
    return null;
  }
  return model;
}

/** 准备单个角色任务模型修改项；返回角色 ID（用于整份提案归属）或 null（非本类型/角色不存在）。 */
function prepareCharacterTaskModelsItem(
  db: Database.Database,
  item: TaskModelProposalItemInput,
  context: ProposalCreateContext,
  claimedCharacters: Map<string, number>,
  seq: number,
  errors: string[],
): { prepared: PreparedItem | null; characterId: string | null } {
  const itemErrors: string[] = [];
  const rawCharacterId = item.character_id?.trim() ?? '';
  if (!rawCharacterId) itemErrors.push('character 项需要 character_id');

  const disallowed = OPTIONAL_ITEM_FIELDS.filter(
    field => !CHARACTER_ITEM_FIELDS.has(field) && item[field as keyof TaskModelProposalItemInput] !== undefined,
  );
  if (disallowed.length > 0) itemErrors.push(`character 项不能包含字段：${disallowed.join('、')}`);

  let row: Record<string, unknown> | undefined;
  if (rawCharacterId) {
    if (claimedCharacters.has(rawCharacterId)) {
      itemErrors.push(`角色 ${rawCharacterId} 已在第 ${claimedCharacters.get(rawCharacterId)} 项中修改，同一份提案里同一角色只能出现一次`);
    } else {
      claimedCharacters.set(rawCharacterId, seq);
    }
    row = db.prepare(`
      SELECT id, name, background_provider_id, background_model, image_prompt_model,
             background_reasoning_by_model, image_prompt_reasoning_by_model
      FROM characters WHERE id = ?
    `).get(rawCharacterId) as Record<string, unknown> | undefined;
    if (!row) itemErrors.push(`角色不存在：${rawCharacterId}`);
  }

  const reason = item.reason.trim();
  if (!reason) itemErrors.push('缺少理由');
  const resolvedEvidence = rawCharacterId
    ? resolveEvidenceMessages(db, rawCharacterId, item.evidence, itemErrors)
    : item.evidence;
  const evidence = checkEvidence(db, row ? rawCharacterId : null, resolvedEvidence, true, context.sessionId, itemErrors);

  if (!row) {
    for (const message of itemErrors) errors.push(`第 ${seq} 项：${message}`);
    return { prepared: null, characterId: null };
  }

  const snapshot = normalizeCharacterStoredTaskModels(row);
  const changes: CharacterTaskModelsAfter = {};
  const involvedProviderIds: string[] = [snapshot.background_provider_id];

  if (item.background_provider_id !== undefined) {
    const raw = item.background_provider_id.trim();
    if (raw === '') {
      involvedProviderIds.push('');
      if (snapshot.background_provider_id !== '') changes.background_provider_id = '';
    } else {
      const resolved = resolveIdPrefix(db, { kind: 'api_providers' }, raw);
      if (resolved.status === 'exact' || resolved.status === 'unique') {
        involvedProviderIds.push(resolved.id);
        if (snapshot.background_provider_id !== resolved.id) {
          changes.background_provider_id = resolved.id;
        }
      } else if (resolved.status === 'ambiguous') {
        itemErrors.push(formatAmbiguousIdError('任务接口 ID', resolved));
      } else {
        itemErrors.push(`任务接口「${raw}」不存在或前缀不足 8 位，请先调用 list_providers 查看可用供应商 ID（留空字符串可回退主聊天接口）`);
      }
    }
  }

  const backgroundModel = validModelField(item.background_model, 'background_model ', itemErrors);
  if (backgroundModel !== undefined && backgroundModel !== snapshot.background_model) {
    changes.background_model = backgroundModel;
  }
  const imagePromptModel = validModelField(item.image_prompt_model, 'image_prompt_model ', itemErrors);
  if (imagePromptModel !== undefined && imagePromptModel !== snapshot.image_prompt_model) {
    changes.image_prompt_model = imagePromptModel;
  }

  if (item.background_reasoning_by_model !== undefined) {
    const merged = mergeReasoningPatch(snapshot.background_reasoning_by_model, item.background_reasoning_by_model);
    if (Object.keys(merged).length > MAX_REASONING_MAP_KEYS) {
      itemErrors.push(`background_reasoning_by_model 合并后模型键数（${Object.keys(merged).length}）超过上限 ${MAX_REASONING_MAP_KEYS}`);
    } else {
      const diff = diffReasoningMap(snapshot.background_reasoning_by_model, merged);
      if (Object.keys(diff).length > 0) changes.background_reasoning_by_model = diff;
    }
  }

  if (item.image_prompt_reasoning_by_model !== undefined) {
    const merged = mergeReasoningPatch(snapshot.image_prompt_reasoning_by_model, item.image_prompt_reasoning_by_model);
    if (Object.keys(merged).length > MAX_REASONING_MAP_KEYS) {
      itemErrors.push(`image_prompt_reasoning_by_model 合并后模型键数（${Object.keys(merged).length}）超过上限 ${MAX_REASONING_MAP_KEYS}`);
    } else {
      const diff = diffReasoningMap(snapshot.image_prompt_reasoning_by_model, merged);
      if (Object.keys(diff).length > 0) changes.image_prompt_reasoning_by_model = diff;
    }
  }

  if (Object.keys(changes).length === 0) {
    itemErrors.push(`对角色「${String(row.name)}」（${rawCharacterId}）的任务模型配置没有实际改动`);
  }

  for (const message of itemErrors) errors.push(`第 ${seq} 项：${message}`);
  if (itemErrors.length > 0) return { prepared: null, characterId: rawCharacterId };

  const providerNames = loadProviderNames(db, involvedProviderIds);
  return {
    characterId: rawCharacterId,
    prepared: {
      op: 'update',
      reason,
      evidence,
      confidence: item.confidence,
      before: {
        character_task_models: {
          id: rawCharacterId,
          name: String(row.name ?? ''),
          snapshot,
          provider_names: providerNames,
        },
      },
      after: changes,
      state: 'pending',
      memoryTargets: [],
      candidateTarget: null,
      warning: null,
    },
  };
}

function prepareSystemPromptItem(
  db: Database.Database,
  item: TaskModelProposalItemInput,
  context: ProposalCreateContext,
  claimedPrompts: Map<string, number>,
  slotChanges: Record<TaskPromptKind, number>,
  seq: number,
  errors: string[],
): PreparedItem | null {
  const itemErrors: string[] = [];
  if (item.kind !== 'background' && item.kind !== 'image_prompt') {
    itemErrors.push('system_prompt 项需要有效的 kind（background 或 image_prompt）');
  }

  const disallowed = OPTIONAL_ITEM_FIELDS.filter(
    field => !SYSTEM_PROMPT_ITEM_FIELDS.has(field) && item[field as keyof TaskModelProposalItemInput] !== undefined,
  );
  if (disallowed.length > 0) itemErrors.push(`system_prompt 项不能包含字段：${disallowed.join('、')}`);

  const model = validPromptModel(item.model, itemErrors);
  const kind: TaskPromptKind | null = item.kind === 'background' || item.kind === 'image_prompt' ? item.kind : null;

  if (kind && model) {
    const claimKey = `${kind}:${model}`;
    if (claimedPrompts.has(claimKey)) {
      itemErrors.push(`模型「${model}」的 ${kind} 提示词已在第 ${claimedPrompts.get(claimKey)} 项中修改，同一份提案里只能出现一次`);
    } else {
      claimedPrompts.set(claimKey, seq);
    }
  }

  const reason = item.reason.trim();
  if (!reason) itemErrors.push('缺少理由');
  const hasDisallowedMessages = Boolean(item.evidence?.message_ids && item.evidence.message_ids.length > 0);
  let evidenceInput = item.evidence;
  if (hasDisallowedMessages) {
    itemErrors.push('系统提示词按模型全局共享、不绑定单个角色，evidence.message_ids 请留空；请用 owner_quote 或「无原文依据」开头的 note');
    // 已给出专属报错，清空 message_ids 再交给 checkEvidence，避免重复报「依据消息不存在或不属于该角色」
    evidenceInput = { ...item.evidence!, message_ids: [] };
  }
  const evidence = checkEvidence(db, null, evidenceInput, true, context.sessionId, itemErrors);

  if (!kind || !model) {
    for (const message of itemErrors) errors.push(`第 ${seq} 项：${message}`);
    return null;
  }

  const current = loadTaskModelPrompts(db, kind);
  const existed = Object.hasOwn(current, model);
  const currentContent = existed ? current[model] : '';
  const affectedCharacters = listAffectedCharactersForTaskPrompt(db, kind, model);

  let nextContent: string | null = null;
  let editsOut: PresetTextEdit[] | undefined;

  if (item.content !== undefined && item.edits !== undefined) {
    itemErrors.push('content 和 edits 不能同时提供');
  } else if (item.content === undefined && item.edits === undefined) {
    itemErrors.push('content 和 edits 必须且只能提供一个');
  } else if (item.edits !== undefined) {
    if (!existed || currentContent.length === 0) {
      itemErrors.push(`模型「${model}」当前提示词为空或未配置，无法定位替换，请直接用 content 提供完整正文`);
    } else {
      const edited = applyTextEdits(currentContent, item.edits);
      if (!edited.ok) {
        itemErrors.push(edited.error);
      } else {
        nextContent = edited.text;
        editsOut = item.edits;
      }
    }
  } else if (item.content !== undefined) {
    nextContent = item.content;
  }

  let slotChange = 0;
  if (nextContent !== null) {
    if (nextContent.length > MAX_TASK_PROMPT_CHARS) {
      itemErrors.push(`提示词长度（${nextContent.length}）超过上限（${MAX_TASK_PROMPT_CHARS} 字）`);
    } else {
      const unchanged = existed ? nextContent === currentContent : nextContent === '';
      if (!existed && nextContent !== '') slotChange = 1;
      else if (existed && nextContent === '') slotChange = -1;
      if (unchanged) {
        itemErrors.push(`模型「${model}」的 ${kind} 提示词没有实际改动`);
      } else if (slotChange > 0 && Object.keys(current).length + slotChanges[kind] >= MAX_TASK_PROMPT_MODELS) {
        itemErrors.push(`该类全局系统提示词（含本提案前面各项的增删）已达到上限 ${MAX_TASK_PROMPT_MODELS} 个模型，请先清理不再使用的模型；同一提案里清空项要排在新增项之前`);
      }
    }
  }

  for (const message of itemErrors) errors.push(`第 ${seq} 项：${message}`);
  if (itemErrors.length > 0 || nextContent === null) return null;
  slotChanges[kind] += slotChange;

  return {
    op: 'update',
    reason,
    evidence,
    confidence: item.confidence,
    before: {
      task_model_prompt: {
        kind,
        model,
        existed,
        content: existed ? currentContent : '',
        affected_characters: affectedCharacters,
      },
    },
    after: editsOut ? { content: nextContent, edits: editsOut } : { content: nextContent },
    state: 'pending',
    memoryTargets: [],
    candidateTarget: null,
    warning: null,
  };
}

/**
 * 创建任务模型 / 全局按模型系统提示词修改提案，只写 agent_proposals / agent_proposal_items。
 * 若整份提案全部项都是同一个角色的任务模型修改，绑定该角色（proposal.character_id）；否则为 NULL。
 */
export function createTaskModelProposal(
  db: Database.Database,
  input: CreateTaskModelProposalInput,
  context: ProposalCreateContext,
): CreateProposalOutcome {
  const errors: string[] = [];
  const summary = input.summary.trim();
  if (!summary) errors.push('缺少提案概述（summary）');

  const claimedCharacters = new Map<string, number>();
  const claimedPrompts = new Map<string, number>();
  // 批准按项序逐条写入，配额也按项序累计本提案前面各项的净增删
  const slotChanges: Record<TaskPromptKind, number> = { background: 0, image_prompt: 0 };
  const prepared: PreparedItem[] = [];
  const characterTargets: Array<string | null> = [];

  input.items.forEach((item, index) => {
    const seq = index + 1;
    if (item.target === 'character') {
      const result = prepareCharacterTaskModelsItem(db, item, context, claimedCharacters, seq, errors);
      if (result.prepared) {
        prepared.push(result.prepared);
        characterTargets.push(result.characterId);
      }
    } else {
      const preparedItem = prepareSystemPromptItem(db, item, context, claimedPrompts, slotChanges, seq, errors);
      if (preparedItem) {
        prepared.push(preparedItem);
        characterTargets.push(null);
      }
    }
  });

  if (errors.length > 0) return { ok: false, errors };

  const allCharacterItems = characterTargets.every(id => id !== null);
  const distinctCharacterIds = new Set(characterTargets.filter((id): id is string => id !== null));
  const proposalCharacterId = allCharacterItems && distinctCharacterIds.size === 1
    ? [...distinctCharacterIds][0]
    : null;

  return savePreparedProposal(db, proposalCharacterId, summary, prepared, context);
}

// ─── 批准与撤销 ─────────────────────────────────────────────

function loadCharacterTaskModelRow(db: Database.Database, characterId: string): Record<string, unknown> | undefined {
  return db.prepare(`
    SELECT id, name, background_provider_id, background_model, image_prompt_model,
           background_reasoning_by_model, image_prompt_reasoning_by_model, updated_at
    FROM characters WHERE id = ?
  `).get(characterId) as Record<string, unknown> | undefined;
}

function applySnapshotToCurrent(
  current: CharacterStoredTaskModelFields,
  after: CharacterTaskModelsAfter,
): CharacterStoredTaskModelFields {
  const next: CharacterStoredTaskModelFields = {
    background_provider_id: after.background_provider_id !== undefined
      ? after.background_provider_id.trim()
      : current.background_provider_id,
    background_model: after.background_model !== undefined
      ? after.background_model.trim()
      : current.background_model,
    image_prompt_model: after.image_prompt_model !== undefined
      ? after.image_prompt_model.trim()
      : current.image_prompt_model,
    background_reasoning_by_model: after.background_reasoning_by_model
      ? mergeReasoningPatch(current.background_reasoning_by_model, after.background_reasoning_by_model)
      : { ...current.background_reasoning_by_model },
    image_prompt_reasoning_by_model: after.image_prompt_reasoning_by_model
      ? mergeReasoningPatch(current.image_prompt_reasoning_by_model, after.image_prompt_reasoning_by_model)
      : { ...current.image_prompt_reasoning_by_model },
  };
  return next;
}

function writeCharacterTaskModels(
  db: Database.Database,
  characterId: string,
  snapshot: CharacterStoredTaskModelFields,
  previousUpdatedAt: unknown,
  now: string,
): void {
  const updatedAt = safeTimestampAfter(now, previousUpdatedAt);
  db.prepare(`
    UPDATE characters SET
      background_provider_id = ?,
      background_model = ?,
      image_prompt_model = ?,
      background_reasoning_by_model = ?,
      image_prompt_reasoning_by_model = ?,
      updated_at = ?
    WHERE id = ?
  `).run(
    snapshot.background_provider_id,
    snapshot.background_model,
    snapshot.image_prompt_model,
    serializeReasoningMap(snapshot.background_reasoning_by_model),
    serializeReasoningMap(snapshot.image_prompt_reasoning_by_model),
    updatedAt,
    characterId,
  );
}

export function applyTaskModelItem(
  db: Database.Database,
  proposal: ProposalRow,
  descriptor: TaskModelDescriptor,
  now: string,
): ItemOutcome {
  if (descriptor.kind === 'character_task_models_update') {
    const target = descriptor.before;
    if (proposal.character_id !== null && proposal.character_id !== target.id) {
      return { state: 'stale', detail: `角色 ${target.id} 与提案归属角色不一致，没有修改` };
    }
    const row = loadCharacterTaskModelRow(db, target.id);
    if (!row) {
      return { state: 'stale', detail: `角色「${target.name}」（${target.id}）已删除，没有修改任务模型配置` };
    }
    const current = normalizeCharacterStoredTaskModels(row);
    if (canonicalJson(current) !== canonicalJson(target.snapshot)) {
      return { state: 'stale', detail: `角色「${target.name}」（${target.id}）的任务模型配置在提案生成后已被改动，没有修改` };
    }

    const nextSnapshot = applySnapshotToCurrent(current, descriptor.after);
    // 只校验本项要改绑的接口：原绑定早已失效时运行时会回退主接口，不该拦住只改模型或思考强度的项
    if (descriptor.after.background_provider_id && nextSnapshot.background_provider_id) {
      const exists = db.prepare('SELECT 1 FROM api_providers WHERE id = ?').get(nextSnapshot.background_provider_id);
      if (!exists) {
        return {
          state: 'stale',
          detail: `任务接口 ${target.provider_names[nextSnapshot.background_provider_id] ?? nextSnapshot.background_provider_id} 已被删除，没有修改`,
        };
      }
    }

    writeCharacterTaskModels(db, target.id, nextSnapshot, row.updated_at, now);
    const stored = normalizeCharacterStoredTaskModels(loadCharacterTaskModelRow(db, target.id));
    return {
      state: 'applied',
      indexIds: [],
      result: emptyApplyResult({
        character_task_models: { id: target.id, snapshot: stored },
      }),
    };
  }

  const target = descriptor.before;
  const current = loadTaskModelPrompts(db, target.kind);
  const existed = Object.hasOwn(current, target.model);
  const currentContent = existed ? current[target.model] : '';
  if (existed !== target.existed || currentContent !== target.content) {
    return {
      state: 'stale',
      detail: `模型「${target.model}」的全局${target.kind === 'background' ? '后台任务' : '生图提示词'}系统提示词在提案生成后已被改动，没有修改`,
    };
  }

  if (descriptor.after.content !== '' && !existed) {
    if (Object.keys(current).length >= MAX_TASK_PROMPT_MODELS) {
      throw new Error(`模型「${target.model}」所属类别全局系统提示词已达 ${MAX_TASK_PROMPT_MODELS} 个上限，无法新增`);
    }
  }

  setTaskModelPrompt(db, target.kind, target.model, descriptor.after.content);
  const afterExisted = descriptor.after.content !== '';
  return {
    state: 'applied',
    indexIds: [],
    result: emptyApplyResult({
      task_model_prompt: {
        kind: target.kind,
        model: target.model,
        existed: afterExisted,
        content: afterExisted ? descriptor.after.content : '',
      },
    }),
  };
}

export function undoTaskModelItem(
  db: Database.Database,
  proposal: ProposalRow,
  descriptor: TaskModelDescriptor,
  result: ProposalApplyResult,
  now: string,
): void {
  if (descriptor.kind === 'character_task_models_update') {
    const target = descriptor.before;
    const applied = result.character_task_models;
    const row = proposal.character_id !== null && proposal.character_id !== target.id
      ? undefined
      : loadCharacterTaskModelRow(db, target.id);
    const current = row ? normalizeCharacterStoredTaskModels(row) : null;
    if (
      !applied || applied.id !== target.id || !row || !current
      || canonicalJson(current) !== canonicalJson(applied.snapshot)
    ) {
      throw new ProposalUndoConflict(
        `角色「${target.name}」（${target.id}）的任务模型配置在批准后又被改动或删除，不能撤销`,
      );
    }
    writeCharacterTaskModels(db, target.id, target.snapshot, row.updated_at, now);
    return;
  }

  const target = descriptor.before;
  const applied = result.task_model_prompt;
  const current = loadTaskModelPrompts(db, target.kind);
  const existed = Object.hasOwn(current, target.model);
  const currentContent = existed ? current[target.model] : '';
  if (
    !applied || applied.kind !== target.kind || applied.model !== target.model
    || existed !== applied.existed || currentContent !== applied.content
  ) {
    throw new ProposalUndoConflict(
      `模型「${target.model}」的全局任务系统提示词在批准后又被改动，不能撤销`,
    );
  }
  setTaskModelPrompt(db, target.kind, target.model, target.existed ? target.content : '');
}
