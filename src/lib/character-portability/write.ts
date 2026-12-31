import type { Database } from 'better-sqlite3';

/**
 * 导入和复制共用的写入字段。画像的回滚计数和版本行主键由目标库维护。
 * 新增字段时，迁移库对照测试会要求明确决定是否写入，类型检查再核对每处调用。
 */
export const WRITE_COLUMNS = {
  characters: [
    'id', 'name', 'avatar_url', 'basic_info', 'personality', 'scenario', 'greeting', 'alternate_greetings', 'example_dialogue',
    'system_prompt', 'other_info', 'image_tags', 'user_image_tags', 'image_prompt_other_requirements',
    'memory_chat_injection_mode', 'reply_suggestions_enabled', 'created_at', 'updated_at', 'background_model', 'image_prompt_model',
    'background_provider_id', 'background_reasoning_by_model', 'image_prompt_reasoning_by_model',
    'active_preset_id', 'sort_order', 'group_id',
  ],
  conversations: [
    'id', 'character_id', 'title', 'ignore_memory', 'created_at', 'updated_at', 'sort_order',
    'parent_id', 'parent_seq_end',
  ],
  messages: [
    'id', 'conversation_id', 'role', 'content', 'token_count', 'created_at', 'metadata', 'seq',
  ],
  memories: [
    'id', 'character_id', 'category', 'content', 'confidence', 'tags', 'source_msg_ids', 'memory_kind',
    'importance', 'emotional_weight', 'status', 'pinned', 'last_used_at', 'usage_count', 'metadata',
    'created_at', 'updated_at',
  ],
  character_memory_profiles: [
    'character_id', 'profile_name', 'relationship_state', 'recent_story_state', 'emotional_baseline',
    'open_threads', 'user_profile_summary', 'pinned_summary', 'updated_at', 'source_time',
    'source_msg_ids',
  ],
  character_memory_profile_versions: [
    'character_id', 'version_number', 'snapshot_json', 'reason', 'task_id', 'created_at', 'source_time',
    'source_msg_ids', 'superseded',
  ],
  memory_embeddings: [
    'memory_id', 'character_id', 'provider', 'model', 'dimension', 'embedding_blob', 'normalized',
    'embedding_text_hash', 'status', 'error_message', 'created_at', 'updated_at',
  ],
  character_memory_configs: [
    'character_id', 'enabled', 'memory_package_token_budget', 'profile_token_budget',
    'pinned_token_budget', 'open_threads_token_budget', 'retrieval_token_budget',
    'memory_max_inject_override', 'vector_enabled_override', 'reranker_enabled_override',
    'vector_top_k_override', 'reranker_top_k_override', 'embedding_model_override',
    'reranker_model_override', 'updated_at',
  ],
  prompt_presets: [
    'id', 'name', 'description', 'is_built_in', 'story_plot_strip', 'strip_tags', 'import_warnings',
    'extensions', 'created_at', 'updated_at',
  ],
  prompt_preset_entries: [
    'id', 'preset_id', 'name', 'role', 'content', 'is_marker', 'marker_key', 'is_system_prompt',
    'injection_position', 'injection_depth', 'injection_order', 'forbid_overrides', 'injection_trigger',
    'enabled', 'sort_order', 'created_at', 'updated_at',
  ],
  character_works: [
    'id', 'character_id', 'work_type', 'title', 'aliases', 'status', 'rating', 'progress', 'note',
    'source_memory_ids', 'source_msg_ids', 'first_seen_msg_ids', 'first_seen_at', 'dismissed_at', 'created_at', 'updated_at',
  ],
  character_model_preset_bindings: [
    'character_id', 'model', 'preset_id', 'sort_order', 'created_at', 'updated_at',
  ],
  lorebooks: [
    'id', 'name', 'description', 'enabled', 'scan_depth', 'token_budget',
    'recursive_scanning', 'max_recursion_depth', 'case_sensitive', 'match_whole_words',
    'created_at', 'updated_at',
  ],
  lorebook_entries: [
    'id', 'lorebook_id', 'name', 'keys', 'secondary_keys', 'content', 'enabled', 'constant',
    'selective', 'selective_logic', 'use_regex', 'case_sensitive', 'match_whole_words',
    'position', 'depth', 'role', 'priority', 'sort_order',
    'exclude_recursion', 'prevent_recursion', 'created_at', 'updated_at',
  ],
  character_lorebook_bindings: [
    'character_id', 'lorebook_id', 'sort_order', 'created_at',
  ],
} as const;

type Table = keyof typeof WRITE_COLUMNS;
type Row<T extends Table> = Record<(typeof WRITE_COLUMNS)[T][number], string | number | Buffer | null>;

/** 表和字段只来自上面的常量。命名参数避免相邻文本字段错位。 */
export function prepareWrite<T extends Table>(db: Database, table: T, onConflict = '') {
  const columns = WRITE_COLUMNS[table];
  const values = columns.map(column => `@${column}`);
  return db.prepare<[Row<T>]>(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${values.join(', ')}) ${onConflict}`,
  );
}
