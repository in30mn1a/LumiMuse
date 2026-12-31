import { DEFAULT_MEMORY_PACKAGE_TOKEN_BUDGET } from '@/lib/memory-prompt-contract';

export interface Character {
  id: string;
  name: string;
  avatar_url: string | null;
  basic_info: string;
  personality: string;
  scenario: string;
  greeting: string;
  /** 备用开场白列表（新建对话时可在主开场白与备用开场白之间切换）。 */
  alternate_greetings?: string[];
  example_dialogue: string;
  system_prompt: string;
  other_info: string;
  image_tags: string;
  user_image_tags: string;
  /** 生成该角色生图提示词时一并发送的其他要求。 */
  image_prompt_other_requirements?: string;
  /**
   * 角色绑定的预设提示词。
   * - `null` / `'__none__'`：不使用预设（LumiMuse 传统骨架）
   * - 其他字符串：预设 id
   *
   * 新建角色默认 `'__none__'`。
   */
  active_preset_id: string | null;
  /** 按聊天模型覆盖默认预设。缺省或空数组表示没有覆盖。
   * `preset_id` 为具体预设 id 或 `'__none__'`。
   */
  model_preset_bindings?: CharacterModelPresetBinding[];
  /** 角色绑定的世界书 ID 列表（按绑定顺序）。缺省或空数组表示未绑定世界书。 */
  lorebook_ids?: string[];
  /**
   * 该角色聊天时使用的记忆注入模式。角色值是运行时权威来源；
   * 新建角色默认 `full`，不继承全局聊天模式。
   */
  memory_chat_injection_mode: MemoryChatInjectionMode;
  /** 随角色回复生成临时的用户回复建议，默认关闭。 */
  reply_suggestions_enabled?: boolean;
  /**
   * 该角色后台任务和生图提示词共用的供应商。空字符串表示使用主聊天接口。
   */
  background_provider_id?: string;
  /**
   * 该角色的后台任务模型。空字符串表示使用主聊天模型。
   * 影响记忆提取、画像、总结、归档和 AI 审核，不影响单独的生图提示词模型。
   */
  background_model?: string;
  /** 该角色单独生成生图提示词时使用的模型。空字符串表示跟随后台任务模型。 */
  image_prompt_model?: string;
  /** 后台任务模型各自记住的思考强度。键是模型名。 */
  background_reasoning_by_model?: Record<string, ReasoningEffort>;
  /** 生图提示词模型各自记住的思考强度。键是模型名。 */
  image_prompt_reasoning_by_model?: Record<string, ReasoningEffort>;
  /**
   * 侧边栏位置：未分组时与分组共用一套顶层顺序；分组内则是组内顺序。越小越靠前。
   */
  sort_order?: number;
  /** 所在侧边栏分组；null / 缺省表示未分组 */
  group_id?: string | null;
  created_at: string;
  updated_at: string;
}

/** 角色列表与侧栏缓存使用的轻量摘要字段（GET /api/characters 投影列）。 */
export type CharacterSummary = Pick<
  Character,
  'id' | 'name' | 'avatar_url' | 'sort_order' | 'group_id' | 'created_at' | 'updated_at'
>;

/**
 * 首页传给聊天区的角色数据：完整详情，或仅含摘要列（详情尚未加载/加载失败）。
 * 摘要状态没有任何设定字段，调用方不能用空字符串假装它已加载。
 */
export type CharacterDisplay = Character | CharacterSummary;

/** 侧边栏角色分组。只影响列表展示，不影响角色本身的任何设定。 */
export interface CharacterGroup {
  id: string;
  name: string;
  /** 与未分组角色共用的顶层顺序，越小越靠前 */
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface CharacterModelPresetBinding {
  model: string;
  preset_id: string;
}

export interface Conversation {
  id: string;
  character_id: string;
  title: string;
  ignore_memory: number; // 0=正常, 1=忽略记忆提取
  parent_id?: string | null;
  parent_seq_end?: number | null;
  /** 同角色内的列表顺序，越小越靠前（拖拽排序） */
  sort_order?: number;
  created_at: string;
  updated_at: string;
}

/** 消息附件 */
export interface MessageAttachment {
  type: 'image' | 'text';
  name: string;
  data?: string;
  url?: string;
  mimeType: string;
}

export interface MessageTokenCountProvenance {
  source: 'server';
  version: number;
  algorithm: string;
  fingerprint: string;
}

/** 消息历史版本（重新生成时旧内容存入 metadata.versions） */
export interface MessageVersion {
  content: string;
  token_count: number;
}

export interface GeneratedImageVersion {
  id: string;
  url: string;
  prompt: string;
}

export interface GeneratedImage {
  id: string;
  url?: string;
  prompt: string;
  status?: 'pending_prompt' | 'pending_image' | 'failed' | 'ready';
  requestToken?: string;
  error?: string;
  versions?: GeneratedImageVersion[];
  activeVersion?: number;
}

/**
 * 消息 metadata 的正式类型。所有字段都是可选的，因为不同消息形态用到的字段不同：
 *   - summary 消息：isSummary + summarizedIds
 *   - 用户消息：attachments + memory_extracted
 *   - 助手消息：versions + memory_extracted
 *
 * 仍保留索引签名以兼容历史字段或第三方扩展，但新代码应优先访问正式字段。
 */
export interface MessageMetadata {
  // Wire compatibility: legacy metadata intentionally mixes snake_case (`memory_extracted`)
  // and camelCase (`summarizedIds`, `generatedImages`). Do not rename these persisted keys.
  isSummary?: boolean;
  summarizedIds?: string[];
  /** 1 表示 summarizedIds 累计记录实际覆盖消息，而非旧版单批列表。 */
  summaryCoverageVersion?: number;
  memory_extracted?: boolean;
  attachments?: MessageAttachment[];
  token_count_provenance?: MessageTokenCountProvenance;
  versions?: MessageVersion[];
  generatedImages?: GeneratedImage[];
  /** 内联生图提示词：AI 回复中 [IMG]...[/IMG] 提取出的提示词，出图时直接复用 */
  inlineImagePrompt?: string;
  /** 用户消息：为这条消息联网查到的资料。渲染历史时追加在正文之后，随消息留存。 */
  web_search?: WebSearchData;
  /** 助手消息：本轮回复依据的联网来源，仅供界面展示。 */
  web_search_sources?: WebSearchSource[];
  /** 助手消息：本轮回复采用的联网资料标识。 */
  web_search_id?: string;
  /** 助手消息：本轮注入的作品片单条数与 token 数；本轮没注入片单时不写。 */
  last_works_catalog_injection?: { count: number; tokens: number };
  /** 助手消息：本轮触发注入的世界书条目与 token 统计；本轮未触发时不写。 */
  last_lorebook_injection?: LorebookInjectionInfo;
  [key: string]: unknown;
}

export interface WebSearchSource {
  title: string;
  url: string;
}

export interface WebSearchData {
  /** 搜索结果写入聊天历史时分配，旧记录可能没有。 */
  search_id?: string;
  summary: string;
  sources: WebSearchSource[];
  queries: string[];
  searched_at: string;
}

export const WEB_SEARCH_PROVIDER_IDS = ['deepseek', 'tavily', 'exa'] as const;
export type WebSearchProviderId = typeof WEB_SEARCH_PROVIDER_IDS[number];

/** 各来源密钥留空时回退的环境变量。 */
export const WEB_SEARCH_PROVIDER_ENV_KEYS: Record<WebSearchProviderId, string> = {
  deepseek: 'DEEPSEEK_API_KEY',
  tavily: 'TAVILY_API_KEY',
  exa: 'EXA_API_KEY',
};

export interface WebSearchSettings {
  /** 功能总开关：关闭时聊天输入框不显示「联网」按钮，服务端也忽略联网请求。 */
  enabled: boolean;
  /** 当前使用的搜索来源。 */
  provider: WebSearchProviderId;
  /** 各来源的密钥（切换来源不丢其他来源的密钥）；留空时回退对应环境变量。 */
  api_keys: Record<WebSearchProviderId, string>;
  /** 资料摘要的目标长度（字）。只写进后台提示词，不做硬截断。 */
  summary_target_chars: number;
  /** 后台模型最多调用几轮搜索/读取工具；到达后基于已有资料收尾。 */
  max_rounds: number;
}

export const DEFAULT_WEB_SEARCH_SETTINGS: WebSearchSettings = {
  enabled: false,
  provider: 'deepseek',
  api_keys: { deepseek: '', tavily: '', exa: '' },
  summary_target_chars: 1500,
  max_rounds: 6,
};

export interface Message {
  [key: string]: unknown;
  id: string;
  /** 客户端视图归一化前，消息物理所属的对话；服务端原始行可能尚未填充。 */
  source_conversation_id?: string;
  conversation_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  token_count: number;
  created_at: string;
  metadata: MessageMetadata;
}

/** 「切换提取状态」弹窗的列表项，来自 GET /api/conversations/[id]/reset-extraction（只含用户消息）。 */
export interface ExtractionStatusItem {
  id: string;
  /** 正文前 60 个字符 */
  preview: string;
  created_at: string;
  /** 与顶栏「N 待提取」计数同一判定（MEMORY_PROCESSED_SQL）：已提取或已判定无可提取 */
  extracted: boolean;
}

export const MEMORY_KINDS = [
  'general',
  'user_fact',
  'user_preference',
  'relationship_event',
  'character_promise',
  'open_thread',
  'world_state',
] as const;
export type MemoryKind = typeof MEMORY_KINDS[number];

export const MEMORY_STATUSES = [
  'active',
  'archived',
  'conflict',
  'superseded',
  'summarized',
] as const;
export type MemoryStatus = typeof MEMORY_STATUSES[number];

/**
 * 聊天页的角色记忆列表项（GET /api/memories?omit_sources=1）：不含 source_msg_ids。
 * 单独成型而不是 Omit<Memory, ...>：Memory 带索引签名，Omit 会把具名字段一并丢掉。
 */
export interface MemoryListItem {
  [key: string]: unknown;
  id: string;
  character_id: string;
  category: MemoryCategory;
  content: string;
  confidence: number;
  tags: string[];
  memory_kind: MemoryKind;
  importance: number;
  emotional_weight: number;
  status: MemoryStatus;
  pinned: boolean;
  last_used_at: string | null;
  usage_count: number;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface Memory extends MemoryListItem {
  source_msg_ids: string[];
}

/** 作品片单的作品类型：电影 / 剧集·动画 / 书 / 游戏。 */
export const WORK_TYPES = ['movie', 'series', 'book', 'game'] as const;
export type WorkType = typeof WORK_TYPES[number];

/** 作品状态：看过（含读过、通关）/ 在看（含在读、在玩）/ 想看。 */
export const WORK_STATUSES = ['watched', 'watching', 'want'] as const;
export type WorkStatus = typeof WORK_STATUSES[number];

/** 片单条目（character_works 一行，JSON 列已解析）。 */
export interface WorkEntry {
  id: string;
  character_id: string;
  work_type: WorkType;
  /** 规范名（通行中文名） */
  title: string;
  aliases: string[];
  status: WorkStatus;
  /** 自由文本，允许区间，如「9.0–9.5」；空串表示没有 */
  rating: string;
  /** 剧集进度，如「第二季第 2 集」；空串表示没有 */
  progress: string;
  /** 一句话印象；空串表示没有 */
  note: string;
  source_memory_ids: string[];
  source_msg_ids: string[];
  /** 首次提取批次末条消息及其在展开的对话中的等价副本，后续更新不追加 */
  first_seen_msg_ids?: string[];
  /** 最早依据的时间，无法按对话顺序判断时使用 */
  first_seen_at: string;
  /** 非空 = 已移除（墓碑） */
  dismissed_at: string | null;
  created_at: string;
  updated_at: string;
}

export type MemoryCategory =
  | '关系动态'
  | '话题历史'
  | '基础信息'
  | '偏好习惯'
  | '人格特质'
  | '重要事件'
  | '四季日常';

export const MEMORY_CATEGORIES: MemoryCategory[] = [
  '关系动态',
  '话题历史',
  '基础信息',
  '偏好习惯',
  '人格特质',
  '重要事件',
  '四季日常',
];

export type ImageGenEngine = 'sd' | 'nai' | 'nai_custom' | 'comfyui' | 'custom';

/** 官方 NovelAI 账户摘要：/user/subscription 的解析结果（src/lib/nai-account.ts）。 */
export interface NaiAccountSummary {
  /** 0 Paper / 1 Tablet / 2 Scroll / 3 Opus */
  tier: number;
  active: boolean;
  /** 订阅到期日 YYYY-MM-DD；没有订阅时为 null */
  expires_at: string | null;
  /** Anlas：订阅每月发放的 + 额外购买的；上游没返回时为 null（不当作 0） */
  anlas: { subscription: number; purchased: number } | null;
  /** Opus 的 V5 免费额度；只有 Opus 订阅生效时才有，其余为 null */
  opus_usage: {
    remaining_percent: number;
    is_negative: boolean;
    seconds_until_next_percent: number;
  } | null;
}

export interface ImageGenSettings {
  enabled: boolean;
  engine: ImageGenEngine;
  // SD WebUI
  sd_url: string;
  sd_model: string;
  sd_sampler: string;
  sd_steps: number;
  sd_cfg_scale: number;
  sd_width: number;
  sd_height: number;
  sd_negative_prompt: string;
  // NovelAI
  nai_api_key: string;
  nai_model: string;
  nai_sampler: string;
  nai_noise_schedule: string;
  nai_steps: number;
  nai_scale: number;
  nai_cfg_rescale: number;
  nai_width: number;
  nai_height: number;
  nai_negative_prompt: string;
  nai_artist_tags: string;
  // NovelAI 格式的自定义 API：只有地址与密钥独立，其余参数复用上面的 nai_*
  nai_custom_url: string;
  nai_custom_api_key: string;
  // ComfyUI
  comfyui_url: string;
  comfyui_workflow: string;
  // 自定义 API（兼容 OpenAI DALL-E 格式或任意 URL）
  custom_url: string;
  custom_api_key: string;
  custom_model: string;
  custom_size: string;
  // 通用
  quality_tags: string;
  /**
   * 出图请求总时限（毫秒）。适用于所有生图引擎的提交、等待、轮询与下载阶段，
   * 避免慢/半挂上游让请求无限挂起。默认 120000。
   * 用户可按上游性能调大/调小。≤0 视为未设置，由生图模块兜底为默认值。
   */
  generate_timeout_ms: number;
  auto_generate: boolean;
  auto_generate_keywords: string;
  // 内联提示词：让 AI 在聊天回复末尾用 [IMG]...[/IMG] 附带生图提示词，
  // 出图时直接复用该提示词，跳过单独的（慢速）提示词生成请求
  inline_prompt: boolean;
  /**
   * 内联生图指令的注入位置：
   * - 'last_user'：挂在最后一条 user 消息尾部（约束力最强，模型最难忽略；代价是续聊会改写上一轮 last user，前缀缓存命中率下降）
   * - 'system'：放进 system prompt（字节稳定、利于前缀缓存；约束力较弱，部分模型会被角色人设压制而不输出）
   */
  inline_prompt_position: 'last_user' | 'system';
}

export const DEFAULT_IMAGE_GEN_SETTINGS: ImageGenSettings = {
  enabled: false,
  engine: 'sd',
  sd_url: 'http://127.0.0.1:7860',
  sd_model: '',
  sd_sampler: 'DPM++ 2M Karras',
  sd_steps: 28,
  sd_cfg_scale: 7,
  sd_width: 512,
  sd_height: 768,
  sd_negative_prompt: 'lowres, bad anatomy, bad hands, text, error, missing fingers, extra digit, fewer digits, cropped, worst quality, low quality, normal quality, jpeg artifacts, signature, watermark',
  nai_api_key: '',
  nai_model: 'nai-diffusion-5-full',
  nai_sampler: 'k_euler_ancestral',
  nai_noise_schedule: 'karras',
  nai_steps: 23,
  nai_scale: 7,
  nai_cfg_rescale: 0,
  nai_width: 832,
  nai_height: 1216,
  nai_negative_prompt: 'lowres, bad anatomy, bad hands, text, error, missing fingers',
  nai_artist_tags: '',
  nai_custom_url: '',
  nai_custom_api_key: '',
  comfyui_url: 'http://127.0.0.1:8188',
  comfyui_workflow: '',
  custom_url: '',
  custom_api_key: '',
  custom_model: 'dall-e-3',
  custom_size: '1024x1024',
  quality_tags: 'best quality, amazing quality, very aesthetic, masterpiece',
  generate_timeout_ms: 120000,
  auto_generate: false,
  auto_generate_keywords: '画,生图,来一张,看看',
  inline_prompt: false,
  inline_prompt_position: 'last_user',
};

export interface ArtistString {
  id: string;
  name: string;
  tags: string;
}

export type FontStyle = 'wenkai' | 'system' | 'serif';

/** 全局字体大小档位：通过修改 html 根 font-size 缩放 rem 体系 */
export type FontSize = 'small' | 'medium' | 'large';

// 思考强度（reasoning effort）：'default' 表示不在请求体里发送该字段，交给上游默认行为。
export type ReasoningEffort = 'default' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ApiProvider {
  id: string;
  name: string;
  api_base: string;
  api_key: string;
  model: string;
  temperature: number;
  max_tokens: number;
  context_window: number;
  json_mode: boolean;
  created_at: string;
}

export type MemoryRetrievalMode = 'local' | 'hybrid' | 'vector';
export const MEMORY_CHAT_INJECTION_MODES = ['full', 'local', 'hybrid', 'vector'] as const;
export type MemoryChatInjectionMode = (typeof MEMORY_CHAT_INJECTION_MODES)[number];

export interface MemoryEngineSettings {
  enabled: boolean;
  index_enabled: boolean;
  chat_injection_mode: MemoryChatInjectionMode;
  allow_memory_context_in_chat: boolean;
  allow_external_memory_payloads: boolean;
  retrieval_mode: MemoryRetrievalMode;
  embedding_enabled: boolean;
  embedding_api_base: string;
  embedding_api_key: string;
  embedding_model: string;
  embedding_dimension: number;
  reranker_enabled: boolean;
  reranker_api_base: string;
  reranker_api_key: string;
  reranker_model: string;
  fallback_local_enabled: boolean;
  memory_package_token_budget: number;
  retrieval_token_budget: number;
  vector_top_k: number;
  keyword_top_k: number;
  reranker_top_k: number;
  final_top_k: number;
  embedding_timeout_ms: number;
  reranker_timeout_ms: number;
  total_retrieval_timeout_ms: number;
}

export const DEFAULT_MEMORY_ENGINE_SETTINGS: MemoryEngineSettings = {
  enabled: false,
  index_enabled: false,
  chat_injection_mode: 'full',
  allow_memory_context_in_chat: true,
  allow_external_memory_payloads: true,
  retrieval_mode: 'local',
  embedding_enabled: false,
  embedding_api_base: '',
  embedding_api_key: '',
  embedding_model: '',
  embedding_dimension: 0,
  reranker_enabled: false,
  reranker_api_base: '',
  reranker_api_key: '',
  reranker_model: '',
  fallback_local_enabled: true,
  memory_package_token_budget: DEFAULT_MEMORY_PACKAGE_TOKEN_BUDGET,
  retrieval_token_budget: 8000,
  vector_top_k: 80,
  keyword_top_k: 20,
  reranker_top_k: 40,
  final_top_k: 30,
  embedding_timeout_ms: 1500,
  reranker_timeout_ms: 2000,
  total_retrieval_timeout_ms: 2500,
};

/** SillyTavern 预设提示词核心 marker（含 LumiMuse 扩展 marker 与世界书 worldInfoBefore / worldInfoAfter） */
export const PRESET_MARKER_KEYS = [
  'charDescription',
  'charPersonality',
  'scenario',
  'dialogueExamples',
  'chatHistory',
  'memoryPackage',
  'charOtherInfo',
  'worldInfoBefore',
  'worldInfoAfter',
] as const;
export type PresetMarkerKey = typeof PRESET_MARKER_KEYS[number];

export const LOREBOOK_POSITIONS = ['before_char', 'after_char', 'in_chat'] as const;
export type LorebookPosition = typeof LOREBOOK_POSITIONS[number];

export const LOREBOOK_SELECTIVE_LOGICS = ['and_any', 'not_all', 'not_any', 'and_all'] as const;
export type LorebookSelectiveLogic = typeof LOREBOOK_SELECTIVE_LOGICS[number];

export const LOREBOOK_ENTRY_ROLES = ['system', 'user', 'assistant'] as const;
export type LorebookEntryRole = typeof LOREBOOK_ENTRY_ROLES[number];

export interface Lorebook {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  /** 扫描最近 N 条对话消息（不含 summary） */
  scan_depth: number;
  /** 本世界书最大 token 预算；0 表示不单独限制（仍受剩余上下文窗口约束） */
  token_budget: number;
  /** 是否允许命中条目正文继续触发其他条目 */
  recursive_scanning: boolean;
  /** 递归扫描最大轮数（硬上限 5） */
  max_recursion_depth: number;
  /** 默认是否区分大小写 */
  case_sensitive: boolean;
  /** 默认是否全词匹配 */
  match_whole_words: boolean;
  created_at: string;
  updated_at: string;
}

export interface LorebookWithCounts extends Lorebook {
  entry_count: number;
  enabled_count: number;
  character_ids: string[];
}

export interface LorebookEntry {
  id: string;
  lorebook_id: string;
  name: string;
  content: string;
  keys: string[];
  secondary_keys: string[];
  selective: boolean;
  selective_logic: LorebookSelectiveLogic;
  constant: boolean;
  enabled: boolean;
  use_regex: boolean;
  /** null 表示继承所属世界书默认设置 */
  case_sensitive: boolean | null;
  /** null 表示继承所属世界书默认设置 */
  match_whole_words: boolean | null;
  position: LorebookPosition;
  /** 仅 position='in_chat' 生效：从最新消息往前数的深度 */
  depth: number;
  /** 仅 position='in_chat' 生效：插入消息角色 */
  role: LorebookEntryRole;
  /** 优先级：数值越大越优先保留 */
  priority: number;
  /** 为 true 时不参与递归轮次匹配 */
  exclude_recursion: boolean;
  /** 为 true 时该条目正文不作为后续递归扫描文本 */
  prevent_recursion: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface CharacterLorebookBinding {
  character_id: string;
  lorebook_id: string;
  sort_order: number;
}

export interface LorebookTriggeredEntry {
  entry_id: string;
  lorebook_id: string;
  lorebook_name: string;
  name: string;
  position: LorebookPosition;
  depth?: number;
  tokens: number;
  matched_by: 'constant' | 'keyword' | 'recursion';
  matched_key?: string;
}

export interface LorebookInjectionInfo {
  count: number;
  tokens: number;
  entries: LorebookTriggeredEntry[];
}

export type PresetRole = 'system' | 'user' | 'assistant';

export interface PromptPreset {
  id: string;
  name: string;
  description: string;
  is_built_in: boolean;
  /** 落库前是否剥掉 AI 回复中的预设包装 XML 容器。 */
  story_plot_strip: boolean;
  /**
   * 预设自带的剥离规则：tag 名列表（如 ['story_plot', 'story_body']）。DB 里存 JSON 字符串。
   * 导入时由 preset 内容自动检测生成默认值，UI 可手工增删。
   *   - 'xxx'      剥开/闭合 <xxx> 保留内部文本（如 <content>…正文…</content> → 正文）
   *   - '#xxx'     <xxx> 起整段连内容丢弃，EOF 未闭合也丢（如 #thinking 思考草稿）
   * 普通 'story_plot' block 规则走 RONG 旧协议专用逻辑（保 body 弃 scene，仅开头触发）；
   * '#story_plot' 仍按通用 drop 规则处理。
   */
  strip_tags: string[];
  import_warnings?: PresetImportWarning[];
  /**
   * 预设携带的酒馆插件配置（`extensions.*`，原样落库的 JSON）。
   * SPreset 一系预设靠它驱动请求改写 / 工具绑定 / 输出处理；空对象表示该预设无插件。
   */
  extensions: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface PresetEntry {
  id: string;
  preset_id: string;
  name: string;
  role: PresetRole;
  content: string;
  is_marker: boolean;
  marker_key: PresetMarkerKey | null;
  is_system_prompt: boolean;
  /** 0=relative（按 sort_order 拼到 prompt 头部序列）；1=in-chat（按 depth 插进历史中间） */
  injection_position: 0 | 1;
  /** 仅 in-chat 用：从历史末尾消息往上数的索引，越大越远 */
  injection_depth: number;
  /** 同 depth 内排序：值越小越靠近原历史中的最新消息 */
  injection_order: number;
  forbid_overrides: boolean;
  /** 空数组不限制场景；保留未知场景值以便兼容报告和往返。 */
  injection_trigger?: string[];
  /** 单层启用（Q2 决策）：直接决定该条目是否启用 */
  enabled: boolean;
  /** 在预设中的顺序（Q2：替代酒馆 prompt_order 数组） */
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface PresetImportReport {
  preset_id: string;
  preset_name: string;
  total: number;
  enabled: number;
  markers_recognized: number;
  markers_disabled: number;
  warnings?: PresetImportWarning[];
  story_plot_strip: boolean;
}

/** 导入兼容说明：code 由前端按当前语言渲染；纯字符串是旧版或外部来源的原文说明，按原样显示。 */
export interface PresetImportWarningDetail {
  code: string;
  params?: Record<string, string>;
}

export type PresetImportWarning = string | PresetImportWarningDetail;

/** 行为药丸：主人存下来的一小段临时提示，挂上后只作用于下一条角色回复。 */
export interface BehaviorPill {
  id: string;
  /** 可为空，界面用内容开头代替。 */
  name: string;
  content: string;
}

export interface Settings {
  api_base: string;
  api_key: string;
  model: string;
  json_mode: boolean;
  temperature: number;
  max_tokens: number;
  context_window: number;
  streaming: boolean;
  example_dialogue: boolean;
  memory_inject: boolean;
  memory_trigger_interval_enabled: boolean;
  memory_interval: number;
  memory_trigger_time_enabled: boolean;
  memory_trigger_time_hours: number;
  memory_trigger_keyword_enabled: boolean;
  memory_trigger_keywords: string;
  memory_max_inject: number;
  // 后台 LLM 任务总时限（毫秒）；0 表示显式关闭。普通聊天不使用该设置。
  // 模型、供应商、系统提示词和思考强度在角色编辑里配置。
  memory_background_timeout_ms: number;
  theme: 'light' | 'dark';
  show_timestamps: boolean;
  /** 聊天气泡按 Markdown 渲染；只影响显示，不改消息原文和发给模型的内容。 */
  render_markdown: boolean;
  /** 用户在角色对话与宏（{{user}}）中的显示名；留空时回退为「用户」。 */
  user_name: string;
  /**
   * 用户浏览器上报的 IANA 时区（如 Asia/Tokyo），由聊天请求自动写入。
   * 后台任务（记忆提取 / 画像更新）没有客户端上下文，靠它把消息时间戳
   * 渲染成用户本地时间——否则容器默认 UTC 会让凌晨的对话被记成前一天，
   * 而这个错误日期会跟着记忆内容持久化下去。空串表示尚未上报，回退服务器本地时区。
   */
  client_timezone: string;
  limit_inject: boolean;
  language: 'zh' | 'en';
  font_style: FontStyle;
  font_size: FontSize;
  active_provider_id: string;
  // 内置 Agent 的接口、模型和思考强度；留空回退主接口和主模型。Agent 不属于单个角色，所以是全局设置。
  agent_provider_id: string;
  agent_model: string;
  agent_reasoning_effort: ReasoningEffort;
  /** Agent 独立的上下文窗口（token），只用于 Agent 的占用显示与自动压缩，不影响角色聊天。 */
  agent_context_window: number;
  // 高级采样参数：null 表示未设置，请求体中不会包含该字段（部分模型不支持）。
  top_p: number | null;
  frequency_penalty: number | null;
  presence_penalty: number | null;
  top_k: number | null;
  repetition_penalty: number | null;
  seed: number | null;
  // 思考强度：'default' 时请求体不包含 reasoning_effort 字段（部分模型不支持）。
  reasoning_effort: ReasoningEffort;
  // 聊天框按模型记住的思考强度；切模型时还原对应条目。
  reasoning_effort_by_model: Record<string, ReasoningEffort>;
  // 聊天框模型列表中置顶的模型名（全局，跨供应商共用）
  pinned_models: string[];
  // 药盒：保存的行为药丸（全局共用）
  behavior_pills: BehaviorPill[];
  // 生图设置
  image_gen: ImageGenSettings;
  memory_engine: MemoryEngineSettings;
  // 画师串管理
  artist_strings: ArtistString[];
  // 对话联网搜索（聊天输入框手动开启）
  web_search: WebSearchSettings;
}

export const DEFAULT_SETTINGS: Settings = {
  api_base: '',
  api_key: '',
  model: '',
  json_mode: false,
  temperature: 1,
  max_tokens: 4096,
  context_window: 131072,
  streaming: true,
  example_dialogue: true,
  memory_inject: true,
  memory_trigger_interval_enabled: true,
  memory_interval: 3,
  memory_trigger_time_enabled: false,
  memory_trigger_time_hours: 24,
  memory_trigger_keyword_enabled: true,
  memory_trigger_keywords: '晚安',
  memory_max_inject: 30,
  memory_background_timeout_ms: 1_800_000,
  theme: 'light',
  show_timestamps: true,
  render_markdown: false,
  user_name: '',
  client_timezone: '',
  limit_inject: false,
  language: 'zh',
  font_style: 'wenkai',
  font_size: 'medium',
  active_provider_id: '',
  agent_provider_id: '',
  agent_model: '',
  agent_reasoning_effort: 'default',
  agent_context_window: 272000,
  top_p: null,
  frequency_penalty: null,
  presence_penalty: null,
  top_k: null,
  repetition_penalty: null,
  seed: null,
  reasoning_effort: 'default',
  reasoning_effort_by_model: {},
  pinned_models: [],
  behavior_pills: [],
  image_gen: { ...DEFAULT_IMAGE_GEN_SETTINGS },
  memory_engine: { ...DEFAULT_MEMORY_ENGINE_SETTINGS },
  artist_strings: [],
  web_search: { ...DEFAULT_WEB_SEARCH_SETTINGS },
};
export interface ChatRequest {
  conversation_id: string;
  content: string;
  client_now_iso?: string;
  client_timezone?: string;
  client_utc_offset_minutes?: number;
}
