/**
 * Agent 提案项的统一分类与字段规格真源（纯 TypeScript，零运行时外部依赖，前后端安全共用）。
 *
 * 持久化层仍保持既有 before_json / after_json / result_json 格式（零库迁移、100% 向后兼容）。
 * 所有读取/校验/标注/批准/撤销/卡片渲染都通过 classifyProposalItem() 获得强类型判别联合，
 * 避免在多处散落 `'key' in before` 探测或对 `after: unknown` 做强制类型断言。
 */
import type { CharacterModelPresetBinding, MemoryCategory, MemoryKind, MemoryChatInjectionMode, PresetMarkerKey, ReasoningEffort, WorkEntry, WorkStatus, WorkType } from '@/types';
import type { MemoryBusinessSnapshot } from '@/lib/memory-mutations';
import type { CharacterStoredTaskModelFields } from '@/lib/character-task-models';
import type { TaskPromptKind } from '@/lib/task-model-prompts';

export const PROPOSAL_ITEM_OPS = [
  'create',
  'update',
  'retire',
  'merge',
  'archive',
  'repair_candidate',
  'discard_candidate',
  'report_conflict',
] as const;
export type ProposalItemOp = (typeof PROPOSAL_ITEM_OPS)[number];

export type ProposalItemState = 'pending' | 'applied' | 'rejected' | 'stale' | 'failed' | 'undone' | 'reported';
export type ProposalStatus = 'pending' | 'decided';
export type ProposalTarget = 'memory' | 'character' | 'message' | 'works' | 'preset' | 'task_model' | 'character_config' | 'conversation' | 'memory_profile' | 'creative_config';

/** 没有原文依据时 evidence.note 以这句开头，后面可以写原因；卡片会醒目标出。 */
export const NO_EVIDENCE_NOTE = '无原文依据';
export const MAX_PROPOSAL_ITEMS = 50;

/** 生成提案卡片的 Agent 写工具名（服务端工具与前端消息列表共用，避免漏加工具）。 */
export const PROPOSAL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'create_memory_proposal',
  'create_character_proposal',
  'create_character',
  'create_message_proposal',
  'create_works_proposal',
  'create_preset_proposal',
  'create_task_model_proposal',
  'create_preset',
  'create_character_config_proposal',
  'create_conversation_proposal',
  'create_memory_profile_proposal',
  'create_creative_config_proposal',
]);

/** 角色卡文本字段单一真源；运行配置、分组与头像继续由 create_character_config_proposal / 角色编辑器管理。 */
export const CHARACTER_CARD_FIELDS = [
  'name', 'basic_info', 'personality', 'scenario', 'greeting', 'example_dialogue',
  'system_prompt', 'other_info', 'image_tags', 'user_image_tags', 'image_prompt_other_requirements',
] as const;
export const ALTERNATE_GREETINGS_FIELD = 'alternate_greetings' as const;
export type CharacterCardField = (typeof CHARACTER_CARD_FIELDS)[number] | typeof ALTERNATE_GREETINGS_FIELD;
/** alternate_greetings 可选：兼容备用开场白上线前已落库的旧版角色卡快照。 */
export type CharacterCardSnapshot = Record<(typeof CHARACTER_CARD_FIELDS)[number], string> & {
  alternate_greetings?: string[];
};
export type ProposalCharacterFields = Partial<CharacterCardSnapshot>;
export type CreatedCharacterSnapshot = Record<string, string | number | null>;

/** 记忆提案字段顺序单一真源。 */
export const MEMORY_META_FIELDS = [
  'category', 'memory_kind', 'importance', 'emotional_weight', 'tags', 'pinned',
] as const;
export const MEMORY_FIELD_ORDER = ['content', ...MEMORY_META_FIELDS, 'source_msg_ids'] as const;

/** 片单提案字段顺序单一真源。 */
export const WORK_FIELD_ORDER = [
  'work_type', 'title', 'aliases', 'status', 'rating', 'progress', 'note', 'first_seen_at',
] as const;
/** 片单概览里逐行显示的字段；类型和名称在标题行。 */
export const WORK_DETAIL_FIELDS = ['aliases', 'status', 'rating', 'progress', 'note'] as const;

/** create、merge、archive 的 after_json，以及 update 的改动字段。 */
export interface ProposalMemoryFields {
  content?: string;
  category?: MemoryCategory;
  tags?: string[];
  memory_kind?: MemoryKind;
  importance?: number;
  emotional_weight?: number;
  pinned?: boolean;
  source_msg_ids?: string[];
}

/** 片单提案的 after_json：create 是完整的新条目，update 只含改动的字段。 */
export interface ProposalWorkFields {
  work_type?: WorkType;
  title?: string;
  aliases?: string[];
  status?: WorkStatus;
  rating?: string;
  progress?: string;
  note?: string;
  first_seen_at?: string;
}

export interface ProposalEvidence {
  message_ids: string[];
  /** 片单提案的依据记忆；记忆提案没有这一项 */
  memory_ids?: string[];
  note?: string;
  /** 主人在本会话里说过的原话，服务端已核对 */
  owner_quote?: string;
}

export interface ProposalMemoryTarget {
  id: string;
  snapshot: MemoryBusinessSnapshot;
}

export interface ProposalCharacterTarget {
  id: string;
  snapshot: CharacterCardSnapshot;
}

/** 聊天消息修改的目标：正文是提案时的原文，批准时据此判断消息是否已被改动。 */
export interface ProposalMessageTarget {
  id: string;
  conversation_id: string;
  role: string;
  content: string;
}

/** 待修复记录的原提取任务。任务重试成功后不会关闭旧记录，所以要连同任务状态一起看。 */
export interface ProposalCandidateTask {
  status: string;
  result_committed: boolean;
  result_insert_count: number;
}

export interface ProposalCandidateTarget {
  id: number;
  status: string;
  task_id: number | null;
  conversation_id: string | null;
  error_reason: string | null;
  task: ProposalCandidateTask | null;
  /** 原任务已经成功：补回可能与已写入的记忆重复，卡片默认不勾选 */
  task_succeeded: boolean;
}

/** repair_candidate 的 after_json；来源消息取自依据。 */
export interface ProposalRepairAfter {
  memories: ProposalMemoryFields[];
}

export interface PresetTextEdit {
  old_text: string;
  new_text: string;
}

export interface PresetEntryRecord {
  id: string;
  preset_id: string;
  name: string;
  role: 'system' | 'user' | 'assistant';
  content: string;
  is_marker: boolean;
  marker_key: PresetMarkerKey | null;
  is_system_prompt: boolean;
  injection_position: 0 | 1;
  injection_depth: number;
  injection_order: number;
  forbid_overrides: boolean;
  injection_trigger: string[];
  enabled: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

/**
 * 提案生成时的条目快照：用于批准过期检测与撤销冲突检测。
 * role / marker_key / injection_* / sort_order 为可选，向后兼容旧版已落库的预设提案快照。
 */
export interface PresetEntrySnapshot {
  id: string;
  name: string;
  enabled: boolean;
  content: string;
  is_marker: boolean;
  role?: 'system' | 'user' | 'assistant';
  marker_key?: PresetMarkerKey | null;
  injection_position?: 0 | 1;
  injection_depth?: number;
  injection_order?: number;
  sort_order?: number;
}

/** 删除条目时的整行完整快照（不含 preset_id），撤销删除时按原样无损恢复。 */
export type PresetEntryFullSnapshot = Omit<PresetEntryRecord, 'preset_id'>;

export interface PresetEntryBefore {
  preset_id: string;
  preset_name: string;
  entry: PresetEntrySnapshot;
}

export interface PresetEntryCreationBefore {
  preset_id: string;
  preset_name: string;
  id: string;
}

export interface PresetEntryDeletionBefore {
  preset_id: string;
  preset_name: string;
  entry: PresetEntryFullSnapshot;
}

export interface PresetSettingsBefore {
  preset_id: string;
  preset_name: string;
  story_plot_strip: boolean;
  strip_tags: string[];
}

export interface PresetScriptBefore {
  preset_id: string;
  preset_name: string;
  path: string;
  label: string;
  content: string;
}

export interface PresetInfoBefore {
  preset_id: string;
  preset_name: string;
  name: string;
  description: string;
}

export interface PresetInfoAfter {
  name?: string;
  description?: string;
}

export interface PresetCreationInfo {
  name: string;
  description: string;
  story_plot_strip: boolean;
  strip_tags: string[];
}

export interface PresetCreationBefore {
  id: string;
}

/** create_preset 的 after_json：完整初始设定（批准后 result.preset_creation 额外带上落库后的条目快照）。 */
export interface PresetCreationAfter extends PresetCreationInfo {
  entries: PresetEntryCreateAfter[];
}

export interface PresetEntryCreateAfter {
  name: string;
  role: 'system' | 'user' | 'assistant';
  content: string;
  enabled: boolean;
  is_marker: boolean;
  marker_key: PresetMarkerKey | null;
  injection_position: 0 | 1;
  injection_depth: number;
  injection_order: number;
  sort_order: number;
}

export interface PresetEntryAfter {
  name?: string;
  enabled?: boolean;
  content?: string;
  edits?: PresetTextEdit[];
  role?: 'system' | 'user' | 'assistant';
  is_marker?: boolean;
  marker_key?: PresetMarkerKey | null;
  injection_position?: 0 | 1;
  injection_depth?: number;
  injection_order?: number;
  sort_order?: number;
}

export interface PresetSettingsAfter {
  story_plot_strip?: boolean;
  strip_tags?: string[];
}

export interface PresetScriptAfter {
  content: string;
  edits: PresetTextEdit[];
}

/** 角色任务模型配置修改前快照；provider_names 记录涉及接口的友好名称供卡片展示。 */
export interface CharacterTaskModelsBefore {
  id: string;
  name: string;
  snapshot: CharacterStoredTaskModelFields;
  provider_names: Record<string, string>;
}

/** 任务模型提示词修改前快照；existed=false 表示修改前该模型未配置（content 为 ''）。 */
export interface TaskModelPromptBefore {
  kind: TaskPromptKind;
  model: string;
  existed: boolean;
  content: string;
  affected_characters: Array<{ id: string; name: string }>;
}

/**
 * 角色任务模型修改的稀疏 patch：只含实际变化的字段。
 * reasoning map 存增量变更 `{ [model]: ReasoningEffort | null }`（null 表示删除该模型键），
 * 批准时与 snapshot 合并并写入完整结果到 result_json。
 */
export interface CharacterTaskModelsAfter {
  background_provider_id?: string;
  background_model?: string;
  image_prompt_model?: string;
  background_reasoning_by_model?: Record<string, ReasoningEffort | null>;
  image_prompt_reasoning_by_model?: Record<string, ReasoningEffort | null>;
}

export interface TaskModelPromptAfter {
  content: string;
  edits?: PresetTextEdit[];
}

/** 角色运行与预设绑定配置的 4 项快照；active_preset_id 原样保留 DB 存储值（不 trim、不把 null 改成 '__none__'）。 */
export interface CharacterConfigSnapshot {
  active_preset_id: string | null;
  model_preset_bindings: CharacterModelPresetBinding[];
  memory_chat_injection_mode: MemoryChatInjectionMode;
  reply_suggestions_enabled: boolean;
}

export interface CharacterConfigBefore {
  id: string;
  name: string;
  snapshot: CharacterConfigSnapshot;
  preset_names: Record<string, string>;
}

export type CharacterConfigAfter = Partial<CharacterConfigSnapshot>;

export interface CharacterGroupRenameBefore {
  id: string;
  name: string;
}

export interface CharacterGroupRenameAfter {
  name: string;
}

export type CharacterLayoutSnapshotEntry =
  | { type: 'character'; id: string }
  | { type: 'group'; id: string; name: string; members: string[] };

export type CharacterGroupLayoutAction =
  | { kind: 'move_to_group'; count: number; group_name: string }
  | { kind: 'create_group'; count: number; group_name: string }
  | { kind: 'move_to_top'; count: number };

export interface CharacterGroupLayoutBefore {
  layout: CharacterLayoutSnapshotEntry[];
  /** 布局中全部角色的 ID → 名称映射，供前后布局预览友好展示 */
  character_names: Record<string, string>;
  /** 本次移动的角色 ID 列表 */
  moved_character_ids?: string[];
  /** 结构化操作描述，前端按界面语言 i18n 渲染 */
  action?: CharacterGroupLayoutAction;
  /** 向后兼容：旧提案保存的中文摘要 */
  summary_action?: string;
}

export interface CharacterGroupLayoutAfter {
  layout: CharacterLayoutSnapshotEntry[];
}

export interface ConversationBefore {
  id: string;
  character_id: string;
  character_name: string;
  title: string;
  ignore_memory: boolean;
}

export interface ConversationAfter {
  title?: string;
  ignore_memory?: boolean;
}

/** 角色记忆画像的 7 个业务字段快照（不含 updated_at 等元数据）。 */
export interface MemoryProfileBusinessSnapshot {
  profile_name: string;
  relationship_state: string;
  recent_story_state: string;
  emotional_baseline: string;
  open_threads: string[];
  user_profile_summary: string;
  pinned_summary: string;
}

export type MemoryProfileAfter = Partial<MemoryProfileBusinessSnapshot>;

export interface MemoryProfileUpdateBefore {
  character_id: string;
  character_name: string;
  existed: boolean;
  snapshot: MemoryProfileBusinessSnapshot | null;
}

export interface MemoryProfileRollbackTargetVersion {
  id: number;
  version_number: number;
  reason: string;
  created_at: string;
  snapshot: MemoryProfileBusinessSnapshot;
}

export interface MemoryProfileRollbackBefore {
  character_id: string;
  character_name: string;
  current: MemoryProfileBusinessSnapshot;
  target_version: MemoryProfileRollbackTargetVersion;
}

export type CreativeKind = 'behavior_pill' | 'artist_string';

/** 药丸用 content、画师串用 tags；存储与快照只写对应的一个正文字段。 */
export interface CreativeItemSnapshot {
  id: string;
  name: string;
  content?: string;
  tags?: string;
}

export interface CreativeItemCreationBefore {
  kind: CreativeKind;
  id: string;
}

export interface CreativeItemBefore {
  kind: CreativeKind;
  item: CreativeItemSnapshot;
}

export interface CreativeItemDeletionBefore {
  kind: CreativeKind;
  item: CreativeItemSnapshot;
  /** 创建提案时目标条目的完整原始对象（含扩展字段），批准删除前据此检测扩展字段是否被改动。 */
  raw_item?: Record<string, unknown>;
  /** 相对位置锚点：创建提案时该项前后的全部条目 ID，供多删后按任意顺序撤销恢复原相对顺序。 */
  prev_ids?: string[];
  next_ids?: string[];
}

export interface CreativeItemCreateAfter {
  name: string;
  content?: string;
  tags?: string;
}

export interface CreativeItemUpdateAfter {
  name?: string;
  content?: string;
  tags?: string;
}

/** before_json 的形状：记忆 create 为 null。 */
export type ProposalBefore =
  | { memories: ProposalMemoryTarget[] }
  | { candidate: ProposalCandidateTarget }
  | { character: ProposalCharacterTarget }
  | { character_creation: { id: string } }
  | { character_task_models: CharacterTaskModelsBefore }
  | { message: ProposalMessageTarget }
  | { work: WorkEntry }
  | { work_creation: { character_id: string } }
  | { preset_entry: PresetEntryBefore }
  | { preset_entry_creation: PresetEntryCreationBefore }
  | { preset_entry_deletion: PresetEntryDeletionBefore }
  | { preset_settings: PresetSettingsBefore }
  | { preset_script: PresetScriptBefore }
  | { preset_info: PresetInfoBefore }
  | { preset_creation: PresetCreationBefore }
  | { task_model_prompt: TaskModelPromptBefore }
  | { character_config: CharacterConfigBefore }
  | { character_group_rename: CharacterGroupRenameBefore }
  | { character_group_layout: CharacterGroupLayoutBefore }
  | { conversation: ConversationBefore }
  | { memory_profile: MemoryProfileUpdateBefore }
  | { memory_profile_rollback: MemoryProfileRollbackBefore }
  | { creative_item_creation: CreativeItemCreationBefore }
  | { creative_item: CreativeItemBefore }
  | { creative_item_deletion: CreativeItemDeletionBefore }
  | null;

export interface CreatedProposalItem {
  id: number;
  seq: number;
  op: ProposalItemOp;
  state: ProposalItemState;
  /** 需要模型和主人留意的情况，例如补回可能重复 */
  warning?: string;
}

export type CreateProposalOutcome =
  | { ok: true; proposalId: number; status: ProposalStatus; items: CreatedProposalItem[] }
  | { ok: false; errors: string[] };

export interface ProposalRow {
  id: number;
  session_id: string | null;
  character_id: string | null;
  summary: string;
  status: ProposalStatus;
  created_at: string;
  decided_at: string | null;
}

export interface ProposalItemRow {
  id: number;
  proposal_id: number;
  seq: number;
  op: ProposalItemOp;
  reason: string;
  evidence_json: string;
  confidence: number;
  before_json: string;
  after_json: string;
  state: ProposalItemState;
  reject_reason: string | null;
  result_json: string | null;
  applied_at: string | null;
}

export interface ProposalItemView {
  id: number;
  seq: number;
  op: ProposalItemOp;
  reason: string;
  evidence: ProposalEvidence;
  confidence: number;
  before: ProposalBefore;
  after: unknown;
  state: ProposalItemState;
  reject_reason: string | null;
  result: unknown;
  applied_at: string | null;
  /** 候选原任务的实时状态；before 中保留提案创建时的快照。 */
  current_candidate_task?: ProposalCandidateTask | null;
}

/** 依据消息的原文，卡片上直接显示；已删除的消息不在其中。 */
export interface ProposalEvidenceMessage {
  id: string;
  role: string;
  content: string;
  created_at: string;
}

/** 依据记忆（片单提案）的当前状态，卡片直接显示；已删除的记忆不在其中。 */
export interface ProposalEvidenceMemory {
  id: string;
  content: string;
  status: string;
  created_at: string;
  /** 已被新说法取代或已退场：不能再证明现在的情况，卡片标出 */
  no_longer_true: boolean;
}

export interface ProposalView extends ProposalRow {
  items: ProposalItemView[];
  evidence_messages: ProposalEvidenceMessage[];
  evidence_memories: ProposalEvidenceMemory[];
}

/** 提案项的强类型分类结果（合法变体判别联合 + 防御性 invalid 兜底）。 */
export type ProposalItemDescriptor =
  | { kind: 'memory_create'; target: 'memory'; op: 'create'; after: ProposalMemoryFields }
  | { kind: 'memory_update'; target: 'memory'; op: 'update'; targets: ProposalMemoryTarget[]; after: ProposalMemoryFields }
  | { kind: 'memory_retire'; target: 'memory'; op: 'retire'; targets: ProposalMemoryTarget[] }
  | { kind: 'memory_merge'; target: 'memory'; op: 'merge'; targets: ProposalMemoryTarget[]; after: ProposalMemoryFields }
  | { kind: 'memory_archive'; target: 'memory'; op: 'archive'; targets: ProposalMemoryTarget[]; after: ProposalMemoryFields }
  | { kind: 'memory_conflict'; target: 'memory'; op: 'report_conflict'; targets: ProposalMemoryTarget[] }
  | { kind: 'candidate_repair'; target: 'memory'; op: 'repair_candidate'; candidate: ProposalCandidateTarget; after: ProposalRepairAfter }
  | { kind: 'candidate_discard'; target: 'memory'; op: 'discard_candidate'; candidate: ProposalCandidateTarget }
  | { kind: 'character_create'; target: 'character'; op: 'create'; id: string; after: ProposalCharacterFields }
  | { kind: 'character_update'; target: 'character'; op: 'update'; character: ProposalCharacterTarget; after: ProposalCharacterFields }
  | { kind: 'message_update'; target: 'message'; op: 'update'; message: ProposalMessageTarget; after: { content: string } }
  | { kind: 'work_create'; target: 'works'; op: 'create'; characterId: string; after: ProposalWorkFields }
  | { kind: 'work_update'; target: 'works'; op: 'update'; work: WorkEntry; isRestore: boolean; after: ProposalWorkFields }
  | { kind: 'work_retire'; target: 'works'; op: 'retire'; work: WorkEntry }
  | { kind: 'preset_entry_create'; target: 'preset'; op: 'create'; before: PresetEntryCreationBefore; after: PresetEntryCreateAfter }
  | { kind: 'preset_entry_update'; target: 'preset'; op: 'update'; before: PresetEntryBefore; after: PresetEntryAfter }
  | { kind: 'preset_entry_delete'; target: 'preset'; op: 'retire'; before: PresetEntryDeletionBefore }
  | { kind: 'preset_settings_update'; target: 'preset'; op: 'update'; before: PresetSettingsBefore; after: PresetSettingsAfter }
  | { kind: 'preset_script_update'; target: 'preset'; op: 'update'; before: PresetScriptBefore; after: PresetScriptAfter }
  | { kind: 'character_task_models_update'; target: 'task_model'; op: 'update'; before: CharacterTaskModelsBefore; after: CharacterTaskModelsAfter }
  | { kind: 'task_model_prompt_update'; target: 'task_model'; op: 'update'; before: TaskModelPromptBefore; after: TaskModelPromptAfter }
  | { kind: 'preset_info_update'; target: 'preset'; op: 'update'; before: PresetInfoBefore; after: PresetInfoAfter }
  | { kind: 'preset_create'; target: 'preset'; op: 'create'; id: string; after: PresetCreationAfter }
  | { kind: 'character_config_update'; target: 'character_config'; op: 'update'; before: CharacterConfigBefore; after: CharacterConfigAfter }
  | { kind: 'character_group_rename'; target: 'character_config'; op: 'update'; before: CharacterGroupRenameBefore; after: CharacterGroupRenameAfter }
  | { kind: 'character_group_layout'; target: 'character_config'; op: 'update'; before: CharacterGroupLayoutBefore; after: CharacterGroupLayoutAfter }
  | { kind: 'conversation_update'; target: 'conversation'; op: 'update'; before: ConversationBefore; after: ConversationAfter }
  | { kind: 'memory_profile_update'; target: 'memory_profile'; op: 'update'; before: MemoryProfileUpdateBefore; after: MemoryProfileAfter }
  | { kind: 'memory_profile_rollback'; target: 'memory_profile'; op: 'update'; before: MemoryProfileRollbackBefore; after: { version_id: number } }
  | { kind: 'creative_item_create'; target: 'creative_config'; op: 'create'; before: CreativeItemCreationBefore; after: CreativeItemCreateAfter }
  | { kind: 'creative_item_update'; target: 'creative_config'; op: 'update'; before: CreativeItemBefore; after: CreativeItemUpdateAfter }
  | { kind: 'creative_item_delete'; target: 'creative_config'; op: 'retire'; before: CreativeItemDeletionBefore }
  | { kind: 'invalid'; target: ProposalTarget | 'unknown'; op: ProposalItemOp; reason: string };

export function candidateTaskSucceeded(task: ProposalCandidateTask | null): boolean {
  return task !== null && (task.status === 'done' || task.result_committed);
}

export function assertNever(value: never): never {
  throw new Error(`未处理的提案项分类：${JSON.stringify(value)}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function asRecord(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

function readRepairAfter(value: unknown): ProposalRepairAfter {
  const rec = asRecord(value);
  return {
    memories: Array.isArray(rec.memories) ? rec.memories as ProposalMemoryFields[] : [],
  };
}

function readMessageAfter(value: unknown): { content: string } {
  const rec = asRecord(value);
  return { content: typeof rec.content === 'string' ? rec.content : '' };
}

function readPresetScriptAfter(value: unknown): PresetScriptAfter | null {
  if (!isPlainObject(value) || typeof value.content !== 'string') return null;
  return {
    content: value.content,
    edits: Array.isArray(value.edits) ? value.edits as PresetTextEdit[] : [],
  };
}

/** 任务模型系统提示词的 after：保留稀疏 edits（未提供时只有 content），供省略 after 的轻量调用安全分类。 */
function readTaskModelPromptAfter(value: unknown): TaskModelPromptAfter | null {
  if (!isPlainObject(value) || typeof value.content !== 'string') return null;
  return Array.isArray(value.edits)
    ? { content: value.content, edits: value.edits as PresetTextEdit[] }
    : { content: value.content };
}

/**
 * 唯一入口：将 (op, before, after) 分类为强类型判别联合。
 * 永不抛错；对稀疏 patch 保留原对象的键存在性（不补填 undefined 键）。
 */
export function classifyProposalItem(
  item: { op: ProposalItemOp; before: ProposalBefore; after?: unknown },
): ProposalItemDescriptor {
  const { op, before, after } = item;

  if (before === null) {
    if (op === 'create') {
      return { kind: 'memory_create', target: 'memory', op: 'create', after: asRecord(after) as ProposalMemoryFields };
    }
    return { kind: 'invalid', target: 'memory', op, reason: `${op} 缺少目标快照` };
  }

  if (!isPlainObject(before)) {
    return { kind: 'invalid', target: 'unknown', op, reason: '未知的提案目标快照' };
  }

  if ('preset_creation' in before) {
    if (op !== 'create' || !isPlainObject(before.preset_creation) || typeof before.preset_creation.id !== 'string') {
      return { kind: 'invalid', target: 'preset', op, reason: '预设新建提案格式不正确' };
    }
    const rec = asRecord(after);
    const afterValue: PresetCreationAfter = {
      name: typeof rec.name === 'string' ? rec.name : '',
      description: typeof rec.description === 'string' ? rec.description : '',
      story_plot_strip: typeof rec.story_plot_strip === 'boolean' ? rec.story_plot_strip : false,
      strip_tags: Array.isArray(rec.strip_tags) ? rec.strip_tags as string[] : [],
      entries: Array.isArray(rec.entries) ? rec.entries as PresetEntryCreateAfter[] : [],
    };
    return { kind: 'preset_create', target: 'preset', op: 'create', id: before.preset_creation.id, after: afterValue };
  }
  if ('preset_info' in before) {
    if (op !== 'update' || !isPlainObject(before.preset_info)) {
      return { kind: 'invalid', target: 'preset', op, reason: `${op} 不能用于预设基本信息修改` };
    }
    return {
      kind: 'preset_info_update',
      target: 'preset',
      op: 'update',
      before: before.preset_info,
      after: asRecord(after) as PresetInfoAfter,
    };
  }
  if ('character_config' in before) {
    if (op !== 'update' || !isPlainObject(before.character_config) || !isPlainObject(before.character_config.snapshot)) {
      return { kind: 'invalid', target: 'character_config', op, reason: '角色运行配置提案格式不正确' };
    }
    return {
      kind: 'character_config_update',
      target: 'character_config',
      op: 'update',
      before: before.character_config,
      after: asRecord(after) as CharacterConfigAfter,
    };
  }
  if ('character_group_rename' in before) {
    if (op !== 'update' || !isPlainObject(before.character_group_rename)) {
      return { kind: 'invalid', target: 'character_config', op, reason: `${op} 不能用于分组重命名` };
    }
    return {
      kind: 'character_group_rename',
      target: 'character_config',
      op: 'update',
      before: before.character_group_rename,
      after: after === undefined ? { name: '' } : asRecord(after) as unknown as CharacterGroupRenameAfter,
    };
  }
  if ('character_group_layout' in before) {
    if (op !== 'update' || !isPlainObject(before.character_group_layout) || !Array.isArray(before.character_group_layout.layout)) {
      return { kind: 'invalid', target: 'character_config', op, reason: '分组布局提案格式不正确' };
    }
    const rec = asRecord(after);
    return {
      kind: 'character_group_layout',
      target: 'character_config',
      op: 'update',
      before: before.character_group_layout,
      after: { layout: Array.isArray(rec.layout) ? rec.layout as CharacterLayoutSnapshotEntry[] : [] },
    };
  }
  if ('conversation' in before) {
    if (op !== 'update' || !isPlainObject(before.conversation)) {
      return { kind: 'invalid', target: 'conversation', op, reason: `${op} 不能用于对话属性修改` };
    }
    return {
      kind: 'conversation_update',
      target: 'conversation',
      op: 'update',
      before: before.conversation,
      after: asRecord(after) as ConversationAfter,
    };
  }
  if ('memory_profile' in before) {
    if (op !== 'update' || !isPlainObject(before.memory_profile)) {
      return { kind: 'invalid', target: 'memory_profile', op, reason: `${op} 不能用于记忆画像修改` };
    }
    return {
      kind: 'memory_profile_update',
      target: 'memory_profile',
      op: 'update',
      before: before.memory_profile,
      after: asRecord(after) as MemoryProfileAfter,
    };
  }
  if ('memory_profile_rollback' in before) {
    if (op !== 'update' || !isPlainObject(before.memory_profile_rollback)) {
      return { kind: 'invalid', target: 'memory_profile', op, reason: `${op} 不能用于记忆画像回滚` };
    }
    const versionId = asRecord(after).version_id;
    return {
      kind: 'memory_profile_rollback',
      target: 'memory_profile',
      op: 'update',
      before: before.memory_profile_rollback,
      after: { version_id: typeof versionId === 'number' ? versionId : 0 },
    };
  }
  if ('creative_item_creation' in before) {
    if (op !== 'create' || !isPlainObject(before.creative_item_creation)) {
      return { kind: 'invalid', target: 'creative_config', op, reason: '创作配置新建提案格式不正确' };
    }
    return {
      kind: 'creative_item_create',
      target: 'creative_config',
      op: 'create',
      before: before.creative_item_creation,
      after: after === undefined ? { name: '' } : asRecord(after) as unknown as CreativeItemCreateAfter,
    };
  }
  if ('creative_item_deletion' in before) {
    if (op !== 'retire' || !isPlainObject(before.creative_item_deletion)) {
      return { kind: 'invalid', target: 'creative_config', op, reason: '创作配置删除提案格式不正确' };
    }
    return {
      kind: 'creative_item_delete',
      target: 'creative_config',
      op: 'retire',
      before: before.creative_item_deletion,
    };
  }
  if ('creative_item' in before) {
    if (op !== 'update' || !isPlainObject(before.creative_item)) {
      return { kind: 'invalid', target: 'creative_config', op, reason: `${op} 不能用于创作配置修改` };
    }
    return {
      kind: 'creative_item_update',
      target: 'creative_config',
      op: 'update',
      before: before.creative_item,
      after: asRecord(after) as CreativeItemUpdateAfter,
    };
  }
  if ('preset_entry_creation' in before) {
    if (op !== 'create' || !isPlainObject(before.preset_entry_creation)) {
      return { kind: 'invalid', target: 'preset', op, reason: '预设条目新建提案格式不正确' };
    }
    return {
      kind: 'preset_entry_create',
      target: 'preset',
      op: 'create',
      before: before.preset_entry_creation,
      after: asRecord(after) as unknown as PresetEntryCreateAfter,
    };
  }
  if ('preset_entry_deletion' in before) {
    if (op !== 'retire' || !isPlainObject(before.preset_entry_deletion)) {
      return { kind: 'invalid', target: 'preset', op, reason: '预设条目删除提案格式不正确' };
    }
    return {
      kind: 'preset_entry_delete',
      target: 'preset',
      op: 'retire',
      before: before.preset_entry_deletion,
    };
  }
  if ('preset_entry' in before) {
    if (op !== 'update' || !isPlainObject(before.preset_entry)) {
      return { kind: 'invalid', target: 'preset', op, reason: `${op} 不能用于预设条目修改` };
    }
    return {
      kind: 'preset_entry_update',
      target: 'preset',
      op: 'update',
      before: before.preset_entry,
      after: asRecord(after) as PresetEntryAfter,
    };
  }
  if ('preset_settings' in before) {
    if (op !== 'update' || !isPlainObject(before.preset_settings)) {
      return { kind: 'invalid', target: 'preset', op, reason: `${op} 不能用于预设剥离设置修改` };
    }
    return {
      kind: 'preset_settings_update',
      target: 'preset',
      op: 'update',
      before: before.preset_settings,
      after: asRecord(after) as PresetSettingsAfter,
    };
  }
  if ('preset_script' in before) {
    if (op !== 'update' || !isPlainObject(before.preset_script)) {
      return { kind: 'invalid', target: 'preset', op, reason: `${op} 不能用于预设脚本修改` };
    }
    const parsedAfter = after === undefined
      ? { content: '', edits: [] }
      : readPresetScriptAfter(after);
    if (!parsedAfter) {
      return { kind: 'invalid', target: 'preset', op, reason: '预设脚本修改缺少有效正文' };
    }
    return {
      kind: 'preset_script_update',
      target: 'preset',
      op: 'update',
      before: before.preset_script,
      after: parsedAfter,
    };
  }
  if ('character_task_models' in before) {
    if (op !== 'update' || !isPlainObject(before.character_task_models) || !isPlainObject(before.character_task_models.snapshot)) {
      return { kind: 'invalid', target: 'task_model', op, reason: '角色任务模型提案格式不正确' };
    }
    return {
      kind: 'character_task_models_update',
      target: 'task_model',
      op: 'update',
      before: before.character_task_models,
      after: asRecord(after) as CharacterTaskModelsAfter,
    };
  }
  if ('task_model_prompt' in before) {
    if (op !== 'update' || !isPlainObject(before.task_model_prompt)) {
      return { kind: 'invalid', target: 'task_model', op, reason: `${op} 不能用于任务模型提示词修改` };
    }
    const parsedAfter = after === undefined ? { content: '' } : readTaskModelPromptAfter(after);
    if (!parsedAfter) {
      return { kind: 'invalid', target: 'task_model', op, reason: '任务模型提示词修改缺少有效正文' };
    }
    return {
      kind: 'task_model_prompt_update',
      target: 'task_model',
      op: 'update',
      before: before.task_model_prompt,
      after: parsedAfter,
    };
  }

  if ('character_creation' in before) {
    if (op !== 'create' || !isPlainObject(before.character_creation) || typeof before.character_creation.id !== 'string') {
      return { kind: 'invalid', target: 'character', op, reason: '角色创建提案格式不正确' };
    }
    return {
      kind: 'character_create',
      target: 'character',
      op: 'create',
      id: before.character_creation.id,
      after: asRecord(after) as ProposalCharacterFields,
    };
  }
  if ('character' in before) {
    if (op !== 'update' || !isPlainObject(before.character)) {
      return { kind: 'invalid', target: 'character', op, reason: `${op} 不能用于角色卡修改` };
    }
    return {
      kind: 'character_update',
      target: 'character',
      op: 'update',
      character: before.character,
      after: asRecord(after) as ProposalCharacterFields,
    };
  }

  if ('message' in before) {
    if (op !== 'update' || !isPlainObject(before.message)) {
      return { kind: 'invalid', target: 'message', op, reason: `${op} 不能用于消息修改` };
    }
    return {
      kind: 'message_update',
      target: 'message',
      op: 'update',
      message: before.message,
      after: readMessageAfter(after),
    };
  }

  if ('work_creation' in before) {
    if (op !== 'create' || !isPlainObject(before.work_creation) || typeof before.work_creation.character_id !== 'string') {
      return { kind: 'invalid', target: 'works', op, reason: '片单新增提案格式不正确' };
    }
    return {
      kind: 'work_create',
      target: 'works',
      op: 'create',
      characterId: before.work_creation.character_id,
      after: asRecord(after) as ProposalWorkFields,
    };
  }
  if ('work' in before) {
    if (!isPlainObject(before.work)) {
      return { kind: 'invalid', target: 'works', op, reason: '片单提案格式不正确' };
    }
    if (op === 'retire') {
      return { kind: 'work_retire', target: 'works', op: 'retire', work: before.work };
    }
    if (op === 'update') {
      return {
        kind: 'work_update',
        target: 'works',
        op: 'update',
        work: before.work,
        isRestore: before.work.dismissed_at !== null,
        after: asRecord(after) as ProposalWorkFields,
      };
    }
    return { kind: 'invalid', target: 'works', op, reason: `${op} 不能用于片单条目` };
  }

  if ('candidate' in before) {
    if (!isPlainObject(before.candidate)) {
      return { kind: 'invalid', target: 'memory', op, reason: '待修复候选提案格式不正确' };
    }
    if (op === 'repair_candidate') {
      return {
        kind: 'candidate_repair',
        target: 'memory',
        op: 'repair_candidate',
        candidate: before.candidate,
        after: readRepairAfter(after),
      };
    }
    if (op === 'discard_candidate') {
      return {
        kind: 'candidate_discard',
        target: 'memory',
        op: 'discard_candidate',
        candidate: before.candidate,
      };
    }
    return { kind: 'invalid', target: 'memory', op, reason: `${op} 不能用于待修复候选` };
  }

  if ('memories' in before) {
    if (!Array.isArray(before.memories)) {
      return { kind: 'invalid', target: 'memory', op, reason: '记忆提案目标快照格式不正确' };
    }
    switch (op) {
      case 'update':
        return { kind: 'memory_update', target: 'memory', op: 'update', targets: before.memories, after: asRecord(after) as ProposalMemoryFields };
      case 'retire':
        return { kind: 'memory_retire', target: 'memory', op: 'retire', targets: before.memories };
      case 'merge':
        return { kind: 'memory_merge', target: 'memory', op: 'merge', targets: before.memories, after: asRecord(after) as ProposalMemoryFields };
      case 'archive':
        return { kind: 'memory_archive', target: 'memory', op: 'archive', targets: before.memories, after: asRecord(after) as ProposalMemoryFields };
      case 'report_conflict':
        return { kind: 'memory_conflict', target: 'memory', op: 'report_conflict', targets: before.memories };
      default:
        return { kind: 'invalid', target: 'memory', op, reason: `${op} 与记忆目标快照不匹配` };
    }
  }

  return { kind: 'invalid', target: 'unknown', op, reason: '未知的提案目标快照' };
}

/** 轻量判定提案项所属目标领域（供前端缓存失效等无需解包 after 的场景使用）。 */
export function proposalItemTarget(
  item: { op: ProposalItemOp; before: ProposalBefore },
): ProposalTarget | 'unknown' {
  return classifyProposalItem(item).target;
}

/** 提案项的操作显示文案 i18n key（穷尽覆盖全部变体）。 */
export function proposalOpLabelKey(descriptor: ProposalItemDescriptor): string {
  switch (descriptor.kind) {
    case 'creative_item_create':
      return descriptor.before.kind === 'artist_string' ? 'agent.proposal.op.artistStringCreate' : 'agent.proposal.op.behaviorPillCreate';
    case 'creative_item_update':
      return descriptor.before.kind === 'artist_string' ? 'agent.proposal.op.artistStringUpdate' : 'agent.proposal.op.behaviorPillUpdate';
    case 'creative_item_delete':
      return descriptor.before.kind === 'artist_string' ? 'agent.proposal.op.artistStringDelete' : 'agent.proposal.op.behaviorPillDelete';
    case 'memory_profile_update':  return 'agent.proposal.op.memoryProfileUpdate';
    case 'memory_profile_rollback': return 'agent.proposal.op.memoryProfileRollback';
    case 'character_create':       return 'agent.proposal.op.characterCreate';
    case 'character_update':       return 'agent.proposal.op.characterUpdate';
    case 'message_update':         return 'agent.proposal.op.messageUpdate';
    case 'work_create':            return 'agent.works.op.create';
    case 'work_retire':            return 'agent.works.op.retire';
    case 'work_update':            return descriptor.isRestore ? 'agent.works.op.restore' : 'agent.works.op.update';
    case 'preset_entry_create':    return 'agent.proposal.op.presetEntryCreate';
    case 'preset_entry_delete':    return 'agent.proposal.op.presetEntryDelete';
    case 'preset_entry_update':    return 'agent.proposal.op.presetEntryUpdate';
    case 'preset_settings_update': return 'agent.proposal.op.presetSettingsUpdate';
    case 'preset_script_update':   return 'agent.proposal.op.presetScriptUpdate';
    case 'character_task_models_update': return 'agent.proposal.op.taskModelCharacterUpdate';
    case 'task_model_prompt_update':     return 'agent.proposal.op.taskModelPromptUpdate';
    case 'preset_info_update':     return 'agent.proposal.op.presetInfoUpdate';
    case 'preset_create':          return 'agent.proposal.op.presetCreate';
    case 'character_config_update': return 'agent.proposal.op.characterConfigUpdate';
    case 'character_group_rename': return 'agent.proposal.op.characterGroupRename';
    case 'character_group_layout': return 'agent.proposal.op.characterGroupLayout';
    case 'conversation_update':    return 'agent.proposal.op.conversationUpdate';
    case 'memory_create':
    case 'memory_update':
    case 'memory_retire':
    case 'memory_merge':
    case 'memory_archive':
    case 'memory_conflict':
    case 'candidate_repair':
    case 'candidate_discard':
    case 'invalid':
      return `agent.proposal.op.${descriptor.op}`;
  }
}

/** 服务端便捷解析：一次性解析数据库行的 JSON 列并返回强类型 descriptor。 */
export function parseProposalItem(
  row: Pick<ProposalItemRow, 'op' | 'before_json' | 'after_json' | 'evidence_json'>,
): {
  before: ProposalBefore;
  after: unknown;
  evidence: ProposalEvidence;
  descriptor: ProposalItemDescriptor;
} {
  const before = JSON.parse(row.before_json) as ProposalBefore;
  const after = JSON.parse(row.after_json) as unknown;
  const evidence = JSON.parse(row.evidence_json) as ProposalEvidence;
  return {
    before,
    after,
    evidence,
    descriptor: classifyProposalItem({ op: row.op, before, after }),
  };
}
