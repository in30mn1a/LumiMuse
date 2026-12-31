/**
 * 集中管理 API 路由的 zod 校验 schema。
 *
 * 字段长度上限的约定（基于现有业务场景）：
 *  - 角色 name ≤ 100
 *  - personality / system_prompt ≤ 32KB
 *  - description / introduction（basic_info / scenario / greeting / example_dialogue / other_info / image_tags）≤ 16KB
 *  - memory content ≤ 8KB
 *  - confidence ∈ [0, 1]
 *  - tags 数组 ≤ 20 项，每个 ≤ 50 字符
 *  - message content ≤ 100KB
 */
import { z } from 'zod';
import {
  LOREBOOK_ENTRY_ROLES,
  LOREBOOK_POSITIONS,
  LOREBOOK_SELECTIVE_LOGICS,
  MEMORY_CHAT_INJECTION_MODES,
  MEMORY_KINDS,
  MEMORY_STATUSES,
  PRESET_MARKER_KEYS,
  type Settings,
  WEB_SEARCH_PROVIDER_IDS,
  WORK_STATUSES,
  WORK_TYPES,
} from '@/types';
import { isValidClientTimezone } from '@/lib/chat-time';
import { isUsableWorkTitle, WORK_FIELD_LIMITS } from '@/lib/works-catalog';
import { HARD_MAX_RECURSION_DEPTH, validateLorebookRegex } from '@/lib/lorebooks-engine';

// --------- 通用尺寸常量 ---------
export const MAX_NAME = 100;
export const MAX_LARGE_TEXT = 32 * 1024;       // personality / system_prompt
const MAX_MEDIUM_TEXT = 16 * 1024;      // 描述类字段
export const MAX_MEMORY_CONTENT = 8 * 1024;
export const MAX_MESSAGE_CONTENT = 100 * 1024;
export const MAX_MESSAGE_GENERATED_IMAGES = 100;
export const MAX_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_TEXT_ATTACHMENT_CHARS = MAX_MESSAGE_CONTENT;
export const MAX_TAGS = 20;
export const MAX_TAG_LENGTH = 50;
const MAX_URL = 4 * 1024;
const MAX_TITLE = 200;
const MAX_API_BASE = 1024;
const MAX_API_KEY = 4096;
const MAX_MODEL_NAME = 200;
const MAX_COMFYUI_WORKFLOW = 64 * 1024;
const MAX_SHORT_SETTING = 512;

// --------- /api/settings PUT ---------
const settingMediumTextSchema = z.string().max(MAX_MEDIUM_TEXT);
const settingUrlSchema = z.string().max(MAX_URL);
const settingApiBaseSchema = z.string().max(MAX_API_BASE);
const settingApiKeySchema = z.string().max(MAX_API_KEY);
const settingModelSchema = z.string().max(MAX_MODEL_NAME);
const settingFiniteNumberSchema = z.number().finite();
const settingNonNegativeNumberSchema = settingFiniteNumberSchema.nonnegative();
const settingNonNegativeIntegerSchema = z.number().int().nonnegative();
const settingPositiveIntegerSchema = z.number().int().min(1);

const imageGenSettingsSchema = z.looseObject({
  enabled: z.boolean().optional(),
  engine: z.enum(['sd', 'nai', 'nai_custom', 'comfyui', 'custom']).optional(),
  sd_url: settingUrlSchema.optional(),
  sd_model: settingModelSchema.optional(),
  sd_sampler: z.string().max(MAX_SHORT_SETTING).optional(),
  sd_steps: settingNonNegativeIntegerSchema.optional(),
  sd_cfg_scale: settingNonNegativeNumberSchema.optional(),
  sd_width: settingNonNegativeIntegerSchema.optional(),
  sd_height: settingNonNegativeIntegerSchema.optional(),
  sd_negative_prompt: settingMediumTextSchema.optional(),
  nai_api_key: settingApiKeySchema.optional(),
  nai_model: settingModelSchema.optional(),
  nai_sampler: z.string().max(MAX_SHORT_SETTING).optional(),
  nai_noise_schedule: z.string().max(MAX_SHORT_SETTING).optional(),
  nai_steps: settingNonNegativeIntegerSchema.optional(),
  nai_scale: settingNonNegativeNumberSchema.optional(),
  nai_cfg_rescale: settingNonNegativeNumberSchema.min(0).max(1).optional(),
  nai_width: settingNonNegativeIntegerSchema.optional(),
  nai_height: settingNonNegativeIntegerSchema.optional(),
  nai_negative_prompt: settingMediumTextSchema.optional(),
  nai_artist_tags: settingMediumTextSchema.optional(),
  nai_custom_url: settingUrlSchema.optional(),
  nai_custom_api_key: settingApiKeySchema.optional(),
  comfyui_url: settingUrlSchema.optional(),
  comfyui_workflow: z.string().max(MAX_COMFYUI_WORKFLOW).optional(),
  custom_url: settingUrlSchema.optional(),
  custom_api_key: settingApiKeySchema.optional(),
  custom_model: settingModelSchema.optional(),
  custom_size: z.string().max(MAX_SHORT_SETTING).optional(),
  quality_tags: settingMediumTextSchema.optional(),
  auto_generate: z.boolean().optional(),
  auto_generate_keywords: settingMediumTextSchema.optional(),
  inline_prompt: z.boolean().optional(),
  inline_prompt_position: z.enum(['last_user', 'system']).optional(),
  generate_timeout_ms: settingNonNegativeIntegerSchema.optional(),
});

const memoryEngineSettingsSchema = z.looseObject({
  enabled: z.boolean().optional(),
  index_enabled: z.boolean().optional(),
  chat_injection_mode: z.enum(['full', 'local', 'hybrid', 'vector']).optional(),
  allow_memory_context_in_chat: z.boolean().optional(),
  allow_external_memory_payloads: z.boolean().optional(),
  retrieval_mode: z.enum(['local', 'hybrid', 'vector']).optional(),
  embedding_enabled: z.boolean().optional(),
  embedding_api_base: settingApiBaseSchema.optional(),
  embedding_api_key: settingApiKeySchema.optional(),
  embedding_model: settingModelSchema.optional(),
  embedding_dimension: z.union([settingNonNegativeNumberSchema, z.nan()]).optional(),
  reranker_enabled: z.boolean().optional(),
  reranker_api_base: settingApiBaseSchema.optional(),
  reranker_api_key: settingApiKeySchema.optional(),
  reranker_model: settingModelSchema.optional(),
  fallback_local_enabled: z.boolean().optional(),
  memory_package_token_budget: settingPositiveIntegerSchema.optional(),
  retrieval_token_budget: settingPositiveIntegerSchema.optional(),
  vector_top_k: settingPositiveIntegerSchema.optional(),
  keyword_top_k: settingPositiveIntegerSchema.optional(),
  reranker_top_k: settingPositiveIntegerSchema.optional(),
  final_top_k: settingPositiveIntegerSchema.optional(),
  embedding_timeout_ms: settingNonNegativeNumberSchema.optional(),
  reranker_timeout_ms: settingNonNegativeNumberSchema.optional(),
  total_retrieval_timeout_ms: settingNonNegativeNumberSchema.optional(),
});

const artistStringSettingsSchema = z.looseObject({
  id: z.string().max(64),
  name: z.string().max(MAX_NAME),
  tags: settingMediumTextSchema,
});

// 药盒条数不设上限，只约束单条长度。
const behaviorPillSettingsSchema = z.object({
  id: z.string().max(64),
  name: z.string().max(MAX_NAME),
  content: z.string().max(MAX_MESSAGE_CONTENT),
});

// 设置项会继续演进：已知字段强类型校验，未知字段仍允许通过以保持前后端兼容。
export const settingsUpdateSchema = z.looseObject({
  api_base: settingApiBaseSchema.optional(),
  api_key: settingApiKeySchema.optional(),
  model: settingModelSchema.optional(),
  json_mode: z.boolean().optional(),
  temperature: settingFiniteNumberSchema.min(0).max(10).optional(),
  max_tokens: settingPositiveIntegerSchema.max(10_000_000).optional(),
  context_window: settingPositiveIntegerSchema.max(100_000_000).optional(),
  // 高级采样参数：null 表示未设置，请求体不包含该字段
  top_p: z.union([z.null(), settingFiniteNumberSchema.min(0).max(1)]).optional(),
  frequency_penalty: z.union([z.null(), settingFiniteNumberSchema.min(-2).max(2)]).optional(),
  presence_penalty: z.union([z.null(), settingFiniteNumberSchema.min(-2).max(2)]).optional(),
  top_k: z.union([z.null(), settingPositiveIntegerSchema.max(1000)]).optional(),
  repetition_penalty: z.union([z.null(), settingFiniteNumberSchema.min(0).max(10)]).optional(),
  seed: z.union([z.null(), z.number().int().min(0).max(2_147_483_647)]).optional(),
  // 思考强度：'default' 表示不发送 reasoning_effort 字段
  reasoning_effort: z.enum(['default', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  reasoning_effort_by_model: z.record(
    settingModelSchema.min(1),
    z.enum(['default', 'low', 'medium', 'high', 'xhigh', 'max']),
  ).refine((value) => Object.keys(value).length <= 256).optional(),
  pinned_models: z.array(settingModelSchema.min(1)).max(256).optional(),
  behavior_pills: z.array(behaviorPillSettingsSchema).optional(),
  streaming: z.boolean().optional(),
  example_dialogue: z.boolean().optional(),
  memory_inject: z.boolean().optional(),
  memory_trigger_interval_enabled: z.boolean().optional(),
  memory_interval: settingNonNegativeNumberSchema.optional(),
  memory_trigger_time_enabled: z.boolean().optional(),
  memory_trigger_time_hours: settingNonNegativeNumberSchema.optional(),
  memory_trigger_keyword_enabled: z.boolean().optional(),
  memory_trigger_keywords: settingMediumTextSchema.optional(),
  memory_max_inject: settingNonNegativeNumberSchema.optional(),
  memory_background_timeout_ms: settingNonNegativeIntegerSchema.optional(),
  theme: z.enum(['light', 'dark']).optional(),
  show_timestamps: z.boolean().optional(),
  render_markdown: z.boolean().optional(),
  user_name: z.string().trim().max(128).optional(),
  client_timezone: z.string().trim().refine(zone => zone === '' || isValidClientTimezone(zone)).optional(),
  limit_inject: z.boolean().optional(),
  language: z.enum(['zh', 'en']).optional(),
  font_style: z.enum(['wenkai', 'system', 'serif']).optional(),
  font_size: z.enum(['small', 'medium', 'large']).optional(),
  active_provider_id: z.string().max(64).optional(),
  agent_provider_id: z.string().max(64).optional(),
  agent_model: settingModelSchema.optional(),
  agent_reasoning_effort: z.enum(['default', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  agent_context_window: settingPositiveIntegerSchema.max(100_000_000).optional(),
  image_gen: imageGenSettingsSchema.optional(),
  memory_engine: memoryEngineSettingsSchema.optional(),
  artist_strings: z.array(artistStringSettingsSchema).optional(),
  web_search: z.object({
    enabled: z.boolean().optional(),
    provider: z.enum(WEB_SEARCH_PROVIDER_IDS).optional(),
    /** 旧版前端只有 DeepSeek 一个密钥字段；路由把它当作 api_keys.deepseek。 */
    api_key: settingApiKeySchema.optional(),
    api_keys: z.object({
      deepseek: settingApiKeySchema.optional(),
      tavily: settingApiKeySchema.optional(),
      exa: settingApiKeySchema.optional(),
    }).optional(),
    summary_target_chars: settingPositiveIntegerSchema.optional(),
    max_rounds: settingPositiveIntegerSchema.optional(),
  }).optional(),
} satisfies Record<keyof Settings, z.ZodType>);
export type SettingsUpdate = z.infer<typeof settingsUpdateSchema>;

// --------- /api/summarize ---------
export const summarizeBodySchema = z.object({
  conversation_id: z.string().optional(),
});
export type SummarizeBody = z.infer<typeof summarizeBodySchema>;

// --------- /api/image-gen ---------
const imageGenOverrideSchema = z.object({
  sd_sampler: z.string().max(MAX_SHORT_SETTING).optional(),
  sd_steps: settingNonNegativeIntegerSchema.optional(),
  sd_cfg_scale: settingNonNegativeNumberSchema.optional(),
  sd_width: settingNonNegativeIntegerSchema.optional(),
  sd_height: settingNonNegativeIntegerSchema.optional(),
  sd_negative_prompt: settingMediumTextSchema.optional(),
  nai_sampler: z.string().max(MAX_SHORT_SETTING).optional(),
  nai_noise_schedule: z.string().max(MAX_SHORT_SETTING).optional(),
  nai_steps: settingNonNegativeIntegerSchema.optional(),
  nai_scale: settingNonNegativeNumberSchema.optional(),
  nai_cfg_rescale: settingNonNegativeNumberSchema.min(0).max(1).optional(),
  nai_width: settingNonNegativeIntegerSchema.optional(),
  nai_height: settingNonNegativeIntegerSchema.optional(),
  nai_negative_prompt: settingMediumTextSchema.optional(),
  nai_artist_tags: settingMediumTextSchema.optional(),
  custom_size: z.string().max(MAX_SHORT_SETTING).optional(),
  quality_tags: settingMediumTextSchema.optional(),
}).strict();

export const imageGenBodySchema = z.object({
  prompt: z.string().optional(),
  negative_prompt: z.string().optional(),
  character_id: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/).optional(),
  override: imageGenOverrideSchema.optional(),
});
export type ImageGenBody = z.infer<typeof imageGenBodySchema>;

// --------- /api/image-gen/nai-account ---------
export const naiAccountBodySchema = z.object({
  // 设置页里还没保存的新 Key；留空或为掩码时用已保存的
  api_key: settingApiKeySchema.optional(),
}).strict();

// --------- /api/image-gen/prompt ---------
export const imagePromptBodySchema = z.object({
  conversation_id: z.string().min(1).max(64),
  message_id: z.string().optional(),
  user_hint: z.string().optional(),
});
export type ImagePromptBody = z.infer<typeof imagePromptBodySchema>;

/** 与 MessageAttachment 对齐 */
export const attachmentSchema = z.object({
  type: z.enum(['image', 'text']),
  name: z.string().max(512),
  data: z.string().max(20 * 1024 * 1024).optional(), // 单个附件 ≤ 20MB（base64）
  url: z.string().max(MAX_URL).optional(),
  mimeType: z.string().max(255),
});

function estimateAttachmentPayloadBytes(value: string): number {
  const commaIndex = value.indexOf(',');
  if (commaIndex >= 0) {
    const meta = value.slice(0, commaIndex).toLowerCase();
    const payload = value.slice(commaIndex + 1);
    if (meta.startsWith('data:') && meta.includes(';base64')) {
      const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
      return Math.max(0, Math.floor(payload.length * 3 / 4) - padding);
    }
    if (meta.startsWith('data:')) {
      try {
        return Buffer.byteLength(decodeURIComponent(payload), 'utf8');
      } catch {
        return Buffer.byteLength(payload, 'utf8');
      }
    }
  }

  return Buffer.byteLength(value, 'utf8');
}

export function validateChatAttachmentTotals(attachments: ChatBody['attachments']): { error: string; status: 413 } | null {
  if (!attachments || attachments.length === 0) return null;

  let totalAttachmentBytes = 0;
  let totalTextAttachmentChars = 0;
  for (const attachment of attachments) {
    if (attachment.data) {
      totalAttachmentBytes += estimateAttachmentPayloadBytes(attachment.data);
      if (attachment.type === 'text') {
        totalTextAttachmentChars += attachment.data.length;
      }
    }
    if (attachment.url) {
      totalAttachmentBytes += Buffer.byteLength(attachment.url, 'utf8');
    }
  }

  if (totalAttachmentBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
    return { error: 'Attachments too large', status: 413 };
  }
  if (totalTextAttachmentChars > MAX_TOTAL_TEXT_ATTACHMENT_CHARS) {
    return { error: 'Text attachments too large', status: 413 };
  }
  return null;
}

/** 消息历史版本（metadata.versions 内的单条） */
export const messageVersionSchema = z.object({
  content: z.string().max(MAX_MESSAGE_CONTENT),
  token_count: z.number().int().nonnegative(),
});

export const generatedImageVersionSchema = z.object({
  id: z.string().max(64),
  url: z.string().max(MAX_URL),
  prompt: z.string().max(MAX_MESSAGE_CONTENT),
});

export const generatedImageSchema = z.object({
  id: z.string().max(64),
  url: z.string().max(MAX_URL).optional(),
  prompt: z.string().max(MAX_MESSAGE_CONTENT),
  status: z.enum(['pending_prompt', 'pending_image', 'failed', 'ready']).optional(),
  requestToken: z.string().min(1).max(128).optional(),
  error: z.string().max(MAX_MESSAGE_CONTENT).optional(),
  versions: z.array(generatedImageVersionSchema).max(100).optional(),
  activeVersion: z.number().int().nonnegative().optional(),
});

/**
 * 消息 metadata。允许未知字段（保持向后兼容），但对正式字段做类型约束。
 * 注：z.record 在 zod 4 需要显式 key/value schema。
 */
export const messageMetadataSchema: z.ZodType<Record<string, unknown>> = z.looseObject({
  isSummary: z.boolean().optional(),
  summarizedIds: z.array(z.string().max(64)).max(10000).optional(),
  memory_extracted: z.boolean().optional(),
  attachments: z.array(attachmentSchema).max(50).optional(),
  token_count_provenance: z.object({
    source: z.literal('server'),
    version: z.number().int().nonnegative(),
    algorithm: z.string().max(100),
    fingerprint: z.string().max(128),
  }).optional(),
  versions: z.array(messageVersionSchema).max(100).optional(),
  activeVersion: z.number().int().nonnegative().optional(),
  generatedImages: z.array(generatedImageSchema).max(MAX_MESSAGE_GENERATED_IMAGES).optional(),
});

// --------- /api/chat ---------
export const chatBodySchema = z.object({
  conversation_id: z.string().min(1).max(64),
  content: z.string().max(MAX_MESSAGE_CONTENT).optional().default(''),
  regenerate_assistant_id: z.string().min(1).max(64).optional(),
  insert_assistant_after_user_id: z.string().min(1).max(64).optional(),
  skip_user_insert: z.boolean().optional(),
  attachments: z.array(attachmentSchema).max(50).optional(),
  client_now_iso: z.string().max(64).optional(),
  client_timezone: z.string().max(128).optional(),
  client_utc_offset_minutes: z.number().int().min(-1440).max(1440).optional(),
  // 手动联网开关：本轮回复前先搜索。缺省即不搜索。
  web_search: z.boolean().optional(),
  // 行为药丸内容：只作用于本轮回复的临时要求，不落库。
  behavior_pill: z.string().max(MAX_MESSAGE_CONTENT).optional(),
});
export type ChatBody = z.infer<typeof chatBodySchema>;

// --------- /api/characters ---------
const characterModelPresetBindingSchema = z.object({
  model: z.string().trim().min(1).max(MAX_MODEL_NAME),
  preset_id: z.string().min(1).max(64),
});

export const characterCreateSchema = z.object({
  name: z.string().max(MAX_NAME).optional(),
  avatar_url: z.string().max(MAX_URL).nullable().optional(),
  basic_info: z.string().max(MAX_MEDIUM_TEXT).optional(),
  personality: z.string().max(MAX_LARGE_TEXT).optional(),
  scenario: z.string().max(MAX_MEDIUM_TEXT).optional(),
  greeting: z.string().max(MAX_MEDIUM_TEXT).optional(),
  alternate_greetings: z.array(z.string().max(MAX_MEDIUM_TEXT)).max(100).optional(),
  example_dialogue: z.string().max(MAX_MEDIUM_TEXT).optional(),
  system_prompt: z.string().max(MAX_LARGE_TEXT).optional(),
  other_info: z.string().max(MAX_MEDIUM_TEXT).optional(),
  image_tags: z.string().max(MAX_MEDIUM_TEXT).optional(),
  user_image_tags: z.string().max(MAX_MEDIUM_TEXT).optional(),
  image_prompt_other_requirements: z.string().optional(),
  // 预设提示词绑定（null/'__none__'=不使用预设 / uuid=具体预设）。
  // 创建时未传则服务端默认 '__none__'（LumiMuse 传统骨架）。
  active_preset_id: z.string().max(64).nullable().optional(),
  // 角色级聊天记忆注入模式；创建未传时服务端默认 full。
  memory_chat_injection_mode: z.enum(MEMORY_CHAT_INJECTION_MODES).optional(),
  reply_suggestions_enabled: z.boolean().optional(),
  background_provider_id: z.string().trim().max(64).optional(),
  background_model: z.string().trim().max(MAX_MODEL_NAME).optional(),
  image_prompt_model: z.string().trim().max(MAX_MODEL_NAME).optional(),
  background_reasoning_by_model: z.record(
    z.string().trim().min(1).max(MAX_MODEL_NAME),
    z.enum(['default', 'low', 'medium', 'high', 'xhigh', 'max']),
  ).refine(value => Object.keys(value).length <= 256).optional(),
  image_prompt_reasoning_by_model: z.record(
    z.string().trim().min(1).max(MAX_MODEL_NAME),
    z.enum(['default', 'low', 'medium', 'high', 'xhigh', 'max']),
  ).refine(value => Object.keys(value).length <= 256).optional(),
  model_preset_bindings: z.array(characterModelPresetBindingSchema).max(64).superRefine((items, ctx) => {
    const seen = new Set<string>();
    items.forEach((item, index) => {
      if (seen.has(item.model)) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'model'],
          message: 'duplicate model',
        });
      }
      seen.add(item.model);
    });
  }).optional(),
  lorebook_ids: z.array(z.string().trim().min(1).max(64)).max(64).optional(),
});
export type CharacterCreate = z.infer<typeof characterCreateSchema>;

/** 角色 PUT，所有字段都可选 */
export const characterUpdateSchema = characterCreateSchema;
export type CharacterUpdate = z.infer<typeof characterUpdateSchema>;

// --------- /api/prompt-presets ---------
export const presetMarkerKeySchema = z.enum(PRESET_MARKER_KEYS);

const stripTagRuleSchema = z.string()
  .max(64)
  .regex(
    /^#?[A-Za-z][A-Za-z0-9_~-]*$/,
    'tag name must start with a letter and contain only letters, digits, _, -, or ~ (optional # prefix)',
  );

/**
 * strip_tags 规则：
 * - `tag`：剥容器、保留内容
 * - `#tag`：删除整个块
 *
 * 参数化标签匹配大小写不敏感；规则身份也按此判定，因此重复规则以及同名
 * block/drop 冲突都拒绝，避免让数组顺序隐式决定语义。
 */
export const stripTagRulesSchema = z.array(stripTagRuleSchema).max(64).superRefine((rules, ctx) => {
  const seen = new Map<string, { drop: boolean; index: number }>();
  rules.forEach((rule, index) => {
    const drop = rule.startsWith('#');
    const name = (drop ? rule.slice(1) : rule).toLowerCase();
    const previous = seen.get(name);
    if (!previous) {
      seen.set(name, { drop, index });
      return;
    }
    ctx.addIssue({
      code: 'custom',
      path: [index],
      message: previous.drop === drop
        ? `duplicates strip_tags[${previous.index}]`
        : `conflicts with strip_tags[${previous.index}]`,
    });
  });
});

export const promptPresetCreateSchema = z.object({
  name: z.string().min(1).max(MAX_NAME),
  description: z.string().max(MAX_SHORT_SETTING).optional(),
});
export type PromptPresetCreate = z.infer<typeof promptPresetCreateSchema>;

export const presetImportWarningsSchema = z.array(z.union([
  z.string(),
  z.object({ code: z.string().min(1), params: z.record(z.string(), z.string()).optional() }),
]));
export const presetInjectionTriggerSchema = z.array(z.string().min(1));

export const promptPresetUpdateSchema = z.object({
  name: z.string().min(1).max(MAX_NAME).optional(),
  description: z.string().max(MAX_SHORT_SETTING).optional(),
  story_plot_strip: z.boolean().optional(),
  strip_tags: stripTagRulesSchema.optional(),
});
export type PromptPresetUpdate = z.infer<typeof promptPresetUpdateSchema>;

export const promptPresetEntryUpsertSchema = z.object({
  name: z.string().min(1).max(MAX_NAME),
  role: z.enum(['system', 'user', 'assistant']),
  content: z.string().max(MAX_LARGE_TEXT).optional(),
  is_marker: z.boolean().optional(),
  marker_key: presetMarkerKeySchema.nullable().optional(),
  is_system_prompt: z.boolean().optional(),
  injection_position: z.union([z.literal(0), z.literal(1)]).optional(),
  injection_depth: z.number().int().nonnegative().optional(),
  injection_order: z.number().int().optional(),
  forbid_overrides: z.boolean().optional(),
  injection_trigger: presetInjectionTriggerSchema.optional(),
  enabled: z.boolean().optional(),
  sort_order: z.number().int().optional(),
});
export type PromptPresetEntryUpsert = z.infer<typeof promptPresetEntryUpsertSchema>;

export const promptPresetImportSchema = z.object({
  name: z.string().max(MAX_NAME).optional(),
  json: z.string().min(1).max(8 * 1024 * 1024), // 8MB hard limit for JSON text
});
export type PromptPresetImport = z.infer<typeof promptPresetImportSchema>;

export const promptPresetEntriesReorderSchema = z.object({
  ids: z.array(z.string().min(1).max(64)).min(1).max(10_000),
});
export type PromptPresetEntriesReorder = z.infer<typeof promptPresetEntriesReorderSchema>;

export const promptPresetPreviewSchema = z.object({
  characterId: z.string().min(1).max(64),
  conversationId: z.string().min(1).max(64).optional(),
  generationType: z.enum(['normal', 'regenerate']).optional(),
  regenerateAssistantId: z.string().min(1).max(64).optional(),
  userName: z.string().max(MAX_NAME).optional(),
});
export type PromptPresetPreview = z.infer<typeof promptPresetPreviewSchema>;

// --------- /api/conversations ---------
export const conversationCreateSchema = z.object({
  character_id: z.string().min(1).max(64),
  title: z.string().max(MAX_TITLE).optional(),
});
export type ConversationCreate = z.infer<typeof conversationCreateSchema>;

/** PUT 至少要提供 title 或 ignore_memory 之一 */
export const conversationUpdateSchema = z.object({
  title: z.string().max(MAX_TITLE).optional(),
  ignore_memory: z.union([z.boolean(), z.number().int().min(0).max(1)]).optional(),
});
export type ConversationUpdate = z.infer<typeof conversationUpdateSchema>;

// --------- /api/conversations/[id]/messages POST ---------
export const conversationMessageCreateSchema = z.object({
  role: z.enum(['user', 'assistant', 'system']),
  content: z.string().max(MAX_MESSAGE_CONTENT),
  token_count: z.number().int().nonnegative().optional(),
  metadata: messageMetadataSchema.optional(),
});
export type ConversationMessageCreate = z.infer<typeof conversationMessageCreateSchema>;

// --------- /api/conversations/[id]/reply-suggestions POST ---------
export const replySuggestionsRefreshBodySchema = z.object({
  message_id: z.string().min(1).max(64).optional(),
  client_now_iso: z.string().max(64).optional(),
  client_timezone: z.string().max(128).optional(),
  client_utc_offset_minutes: z.number().int().min(-1440).max(1440).optional(),
});
export type ReplySuggestionsRefreshBody = z.infer<typeof replySuggestionsRefreshBodySchema>;

// --------- /api/messages POST ---------
export const messageCreateSchema = z.object({
  conversation_id: z.string().min(1).max(64),
  role: z.enum(['user', 'assistant', 'system']),
  content: z.string().max(MAX_MESSAGE_CONTENT),
  token_count: z.number().int().nonnegative().optional(),
  metadata: messageMetadataSchema.optional(),
});
export type MessageCreate = z.infer<typeof messageCreateSchema>;

// --------- /api/messages DELETE（批量删除） ---------
export const messageBatchDeleteSchema = z.object({
  conversation_id: z.string().min(1).max(64),
  ids: z.array(z.string().min(1).max(64)).min(1),
});
export type MessageBatchDelete = z.infer<typeof messageBatchDeleteSchema>;

// --------- /api/messages/[id] PUT ---------
export const messageUpdateSchema = z.object({
  imageCancellation: z.object({
    imageId: z.string().min(1).max(64),
    requestToken: z.string().min(1).max(128),
    error: z.string().max(MAX_MESSAGE_CONTENT),
    restoreFailed: z.boolean().optional(),
  }).optional(),
  imageUpdateIds: z.array(z.string().max(64)).min(1).max(50).optional(),
  imageDeletion: z.object({
    imageId: z.string().max(64),
    versionId: z.string().max(64).optional(),
  }).optional(),
  content: z.string().max(MAX_MESSAGE_CONTENT).optional(),
  metadata: messageMetadataSchema.optional(),
  activeVersion: z.number().int().nonnegative().optional(),
  attachments: z.array(attachmentSchema).max(50).optional(),
});
export type MessageUpdate = z.infer<typeof messageUpdateSchema>;

const memoryWritableFields = {
  category: z.string().max(50).optional(),     // 实际类别由 normalizeMemoryCategory 规整
  content: z.string().min(1).max(MAX_MEMORY_CONTENT).optional(),
  confidence: z.number().min(0).max(1).optional(),
  tags: z.array(z.string().max(MAX_TAG_LENGTH)).max(MAX_TAGS).optional(),
  memory_kind: z.enum(MEMORY_KINDS).optional(),
  importance: z.number().min(0).max(1).optional(),
  emotional_weight: z.number().min(0).max(1).optional(),
  status: z.enum(MEMORY_STATUSES).optional(),
  pinned: z.union([z.boolean(), z.number().int().min(0).max(1)]).transform(v => !!v).optional(),
  last_used_at: z.string().max(64).nullable().optional(),
  usage_count: z.number().int().nonnegative().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
};

// --------- /api/memories POST ---------
export const memoryCreateSchema = z.object({
  character_id: z.string().min(1).max(64),
  ...memoryWritableFields,
  category: z.string().max(50),
  content: z.string().min(1).max(MAX_MEMORY_CONTENT),
});
export type MemoryCreate = z.infer<typeof memoryCreateSchema>;

// --------- /api/memories/[id] PUT ---------
// 注意：character_id 不在可更新字段中。它曾留在 schema 里但 PUT 实现从不写入，
// 调用方传它会得到 200 假成功而归属不变（契约欺骗），已移除。
// 如需声明归属做防误操作校验，请通过 query param `?character_id=` 传递。
export const memoryUpdateSchema = z.object({
  ...memoryWritableFields,
});
export type MemoryUpdate = z.infer<typeof memoryUpdateSchema>;

// --------- /api/providers POST/PUT ---------
const providerCommonFields = {
  name: z.string().max(MAX_NAME).optional(),
  api_base: z.string().max(MAX_API_BASE).optional(),
  api_key: z.string().max(MAX_API_KEY).optional(),
  model: z.string().max(MAX_MODEL_NAME).optional(),
  temperature: z.number().min(0).max(10).optional(),
  max_tokens: z.number().int().min(1).max(10_000_000).optional(),
  context_window: z.number().int().min(1).max(100_000_000).optional(),
  json_mode: z.union([z.boolean(), z.number().int().min(0).max(1)]).transform(v => !!v).optional(),
  save_as_current: z.boolean().optional(),
};

export const providerCreateSchema = z.object(providerCommonFields);
export type ProviderCreate = z.infer<typeof providerCreateSchema>;

export const providerUpdateSchema = z.object({
  id: z.string().min(1).max(64),
  ...providerCommonFields,
  sync_from_settings: z.boolean().optional(),
});
export type ProviderUpdate = z.infer<typeof providerUpdateSchema>;

// --------- 内置 Agent ---------
const agentIdSchema = z.string().min(1).max(64);

/** 图片只收本站上传的附件地址（内容不入库），文本直接带全文。 */
const agentAttachmentSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('image'),
    name: z.string().max(512),
    url: z.string().max(MAX_URL).regex(/^\/api\/files\/attachments\/[A-Za-z0-9._-]+$/),
    mimeType: z.string().max(255),
  }),
  z.object({
    type: z.literal('text'),
    name: z.string().max(512),
    data: z.string().max(20 * 1024 * 1024),
    mimeType: z.string().max(255),
  }),
]);

export const agentChatRequestSchema = z.object({
  session_id: agentIdSchema,
  content: z.string().trim().max(MAX_MESSAGE_CONTENT).default(''),
  attachments: z.array(agentAttachmentSchema).max(50).default([]),
  // 手动联网开关：打开时这一轮才有联网工具。缺省即不联网。
  web_search: z.boolean().default(false),
}).refine(body => body.content.length > 0 || body.attachments.length > 0, { path: ['content'], message: '消息不能为空' });

export const agentSessionCreateSchema = z.object({
  title: z.string().max(MAX_TITLE).optional(),
  character_id: agentIdSchema.nullish(),
  conversation_id: agentIdSchema.nullish(),
});

export const agentSessionUpdateSchema = z.object({
  title: z.string().trim().min(1).max(MAX_TITLE),
});

export const agentCompactionUndoSchema = z.object({
  message_id: z.number().int().positive(),
});

export const agentDocumentUpdateSchema = z.union([
  z.object({ content: z.string().max(MAX_LARGE_TEXT), expected_content: z.string().optional() }),
  z.object({ restore_version_id: z.number().int().positive(), expected_content: z.string().optional() }),
  z.object({ undo_version_id: z.number().int().positive(), session_id: z.string().trim().min(1).optional() }),
]);

// --------- 通用错误响应辅助 ---------
// 实现位于轻量模块 @/lib/zod-field-errors，便于 request-json 静态复用而不必加载整份 schemas。
export { formatZodFieldErrors } from '@/lib/zod-field-errors';

// --------- /api/works 作品片单 ---------
// 长度上限取 WORK_FIELD_LIMITS（按字符数，与自动更新的截断一致）；接口超长直接拒绝，不截断。
function workTextSchema(limit: number) {
  return z.string().trim().refine(
    value => Array.from(value).length <= limit,
    { message: `Must be at most ${limit} characters` },
  );
}

const workTitleSchema = workTextSchema(WORK_FIELD_LIMITS.title)
  .refine(isUsableWorkTitle, { message: 'Title is required' });
const workAliasesSchema = z.array(workTextSchema(WORK_FIELD_LIMITS.alias)).max(WORK_FIELD_LIMITS.aliases);

const workOptionalFields = {
  aliases: workAliasesSchema.optional(),
  rating: workTextSchema(WORK_FIELD_LIMITS.rating).optional(),
  progress: workTextSchema(WORK_FIELD_LIMITS.progress).optional(),
  note: workTextSchema(WORK_FIELD_LIMITS.note).optional(),
};

// 依据（source_memory_ids / source_msg_ids）不由手动接口写入：主人新增的条目本来就没有对话依据，
// 依据只来自自动更新和批准的 Agent 提案。
export const workCreateSchema = z.object({
  character_id: z.string().min(1).max(64),
  work_type: z.enum(WORK_TYPES),
  title: workTitleSchema,
  status: z.enum(WORK_STATUSES),
  ...workOptionalFields,
});
export type WorkCreate = z.infer<typeof workCreateSchema>;

// 归属声明走 query param `?character_id=`（同 memories PUT），不在 body 里。
// 手动修改可以把评分、进度、印象、别名清空；`dismissed` 为 true 移除、false 恢复（恢复保留原字段）。
export const workUpdateSchema = z.object({
  work_type: z.enum(WORK_TYPES).optional(),
  title: workTitleSchema.optional(),
  status: z.enum(WORK_STATUSES).optional(),
  ...workOptionalFields,
  dismissed: z.boolean().optional(),
});
export type WorkUpdate = z.infer<typeof workUpdateSchema>;

// --------- /api/lorebooks 世界书 ---------
const lorebookKeywordsSchema = z.array(z.string().trim().max(500)).max(200);

export const lorebookCreateSchema = z.object({
  name: z.string().trim().min(1).max(MAX_NAME),
  description: z.string().max(MAX_MEDIUM_TEXT).optional(),
  enabled: z.boolean().optional(),
  scan_depth: z.number().int().min(0).max(100).optional(),
  token_budget: z.number().int().min(0).max(1_000_000).optional(),
  recursive_scanning: z.boolean().optional(),
  max_recursion_depth: z.number().int().min(0).max(HARD_MAX_RECURSION_DEPTH).optional(),
  case_sensitive: z.boolean().optional(),
  match_whole_words: z.boolean().optional(),
  character_ids: z.array(z.string().trim().min(1).max(64)).max(256).optional(),
});
export type LorebookCreate = z.infer<typeof lorebookCreateSchema>;

export const lorebookUpdateSchema = z.object({
  name: z.string().trim().min(1).max(MAX_NAME).optional(),
  description: z.string().max(MAX_MEDIUM_TEXT).optional(),
  enabled: z.boolean().optional(),
  scan_depth: z.number().int().min(0).max(100).optional(),
  token_budget: z.number().int().min(0).max(1_000_000).optional(),
  recursive_scanning: z.boolean().optional(),
  max_recursion_depth: z.number().int().min(0).max(HARD_MAX_RECURSION_DEPTH).optional(),
  case_sensitive: z.boolean().optional(),
  match_whole_words: z.boolean().optional(),
  character_ids: z.array(z.string().trim().min(1).max(64)).max(256).optional(),
});
export type LorebookUpdate = z.infer<typeof lorebookUpdateSchema>;

const lorebookEntryBaseFields = {
  name: z.string().max(MAX_TITLE).optional(),
  content: z.string().max(MAX_MESSAGE_CONTENT).optional(),
  keys: lorebookKeywordsSchema.optional(),
  secondary_keys: lorebookKeywordsSchema.optional(),
  selective: z.boolean().optional(),
  selective_logic: z.enum(LOREBOOK_SELECTIVE_LOGICS).optional(),
  constant: z.boolean().optional(),
  enabled: z.boolean().optional(),
  use_regex: z.boolean().optional(),
  case_sensitive: z.boolean().nullable().optional(),
  match_whole_words: z.boolean().nullable().optional(),
  position: z.enum(LOREBOOK_POSITIONS).optional(),
  depth: z.number().int().min(0).max(1000).optional(),
  role: z.enum(LOREBOOK_ENTRY_ROLES).optional(),
  priority: z.number().int().min(-100_000).max(100_000).optional(),
  exclude_recursion: z.boolean().optional(),
  prevent_recursion: z.boolean().optional(),
  sort_order: z.number().int().min(-1_000_000).max(1_000_000).optional(),
};

function validateLorebookEntryRegexFields(
  data: { use_regex?: boolean; keys?: string[]; secondary_keys?: string[] },
  ctx: z.RefinementCtx,
): void {
  if (!data.use_regex) return;
  for (const field of ['keys', 'secondary_keys'] as const) {
    const list = data[field];
    if (!list) continue;
    list.forEach((rawKey, index) => {
      if (!rawKey.trim()) return;
      const result = validateLorebookRegex(rawKey);
      if (!result.ok) {
        ctx.addIssue({
          code: 'custom',
          path: [field, index],
          message: result.error || 'Invalid or unsafe regular expression',
        });
      }
    });
  }
}

export const lorebookEntryCreateSchema = z.object(lorebookEntryBaseFields)
  .superRefine(validateLorebookEntryRegexFields);
export type LorebookEntryCreate = z.infer<typeof lorebookEntryCreateSchema>;

export const lorebookEntryUpdateSchema = z.object(lorebookEntryBaseFields)
  .superRefine(validateLorebookEntryRegexFields);
export type LorebookEntryUpdate = z.infer<typeof lorebookEntryUpdateSchema>;

export const lorebookImportSchema = z.object({
  name: z.string().trim().max(MAX_NAME).optional(),
  json: z.string().min(1).max(20 * 1024 * 1024),
});
export type LorebookImportBody = z.infer<typeof lorebookImportSchema>;
