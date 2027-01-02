import type Database from 'better-sqlite3';
import { z } from 'zod';
import { loadSettings } from '@/lib/settings';
import type { Settings } from '@/types';
import { defineReadTool } from './types';
import { runReadTool } from './shared';
import { webToolsAvailable } from './web-tools';

function hasTable(db: Database.Database, tableName: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName));
}

function toBoolOrNull(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  return Boolean(value);
}

/**
 * 严格按白名单字段逐个挑选，绝不 spread 整个 settings：
 * 任何 api_key、api_base、sd_url、comfyui_url、custom_url 都不会进入返回对象。
 */
function projectSettings(settings: Settings) {
  const engine = settings.memory_engine;
  const image = settings.image_gen;
  const web = settings.web_search;
  // 库内手改/损坏数据可能是非数组或混入非对象元素，防御过滤避免整次读取崩溃
  const rawPills: unknown = settings.behavior_pills;
  const rawArtistStrings: unknown = settings.artist_strings;
  const pills = (Array.isArray(rawPills) ? rawPills : [])
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item));
  const artistStrings = (Array.isArray(rawArtistStrings) ? rawArtistStrings : [])
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item));
  return {
    chat: {
      active_provider_id: settings.active_provider_id,
      model: settings.model,
      temperature: settings.temperature,
      max_tokens: settings.max_tokens,
      context_window: settings.context_window,
      reasoning_effort: settings.reasoning_effort,
      streaming: settings.streaming,
      example_dialogue: settings.example_dialogue,
      memory_inject: settings.memory_inject,
      limit_inject: settings.limit_inject,
      user_name: settings.user_name,
      client_timezone: settings.client_timezone,
      language: settings.language,
      pinned_models: Array.isArray(settings.pinned_models) ? settings.pinned_models : [],
    },
    memory_triggers: {
      interval_enabled: settings.memory_trigger_interval_enabled,
      interval: settings.memory_interval,
      time_enabled: settings.memory_trigger_time_enabled,
      time_hours: settings.memory_trigger_time_hours,
      keyword_enabled: settings.memory_trigger_keyword_enabled,
      keywords: settings.memory_trigger_keywords,
      max_inject: settings.memory_max_inject,
      background_timeout_ms: settings.memory_background_timeout_ms,
    },
    memory_engine: {
      enabled: engine.enabled,
      index_enabled: engine.index_enabled,
      chat_injection_mode: engine.chat_injection_mode,
      allow_memory_context_in_chat: engine.allow_memory_context_in_chat,
      allow_external_memory_payloads: engine.allow_external_memory_payloads,
      retrieval_mode: engine.retrieval_mode,
      embedding_enabled: engine.embedding_enabled,
      embedding_configured: Boolean(engine.embedding_api_base?.trim() && engine.embedding_model?.trim()),
      embedding_model: engine.embedding_model,
      embedding_dimension: engine.embedding_dimension,
      reranker_enabled: engine.reranker_enabled,
      reranker_configured: Boolean(engine.reranker_api_base?.trim() && engine.reranker_model?.trim()),
      reranker_model: engine.reranker_model,
      fallback_local_enabled: engine.fallback_local_enabled,
      memory_package_token_budget: engine.memory_package_token_budget,
      retrieval_token_budget: engine.retrieval_token_budget,
      vector_top_k: engine.vector_top_k,
      keyword_top_k: engine.keyword_top_k,
      reranker_top_k: engine.reranker_top_k,
      final_top_k: engine.final_top_k,
    },
    image_gen: {
      enabled: image.enabled,
      engine: image.engine,
      quality_tags: image.quality_tags,
      auto_generate: image.auto_generate,
      auto_generate_keywords: image.auto_generate_keywords,
      inline_prompt: image.inline_prompt,
      inline_prompt_position: image.inline_prompt_position,
      sd_model: image.sd_model,
      sd_sampler: image.sd_sampler,
      sd_steps: image.sd_steps,
      sd_cfg_scale: image.sd_cfg_scale,
      sd_width: image.sd_width,
      sd_height: image.sd_height,
      sd_negative_prompt: image.sd_negative_prompt,
      nai_model: image.nai_model,
      nai_sampler: image.nai_sampler,
      nai_noise_schedule: image.nai_noise_schedule,
      nai_steps: image.nai_steps,
      nai_scale: image.nai_scale,
      nai_cfg_rescale: image.nai_cfg_rescale,
      nai_width: image.nai_width,
      nai_height: image.nai_height,
      nai_negative_prompt: image.nai_negative_prompt,
      nai_artist_tags: image.nai_artist_tags,
      custom_model: image.custom_model,
      custom_size: image.custom_size,
    },
    web_search: {
      enabled: web.enabled,
      provider: web.provider,
      configured: webToolsAvailable(settings),
      summary_target_chars: web.summary_target_chars,
      max_rounds: web.max_rounds,
    },
    behavior_pills: pills.map(pill => ({
      id: typeof pill.id === 'string' ? pill.id : '',
      name: typeof pill.name === 'string' ? pill.name : '',
      content: typeof pill.content === 'string' ? pill.content : '',
    })),
    artist_strings: artistStrings.map(item => ({
      id: typeof item.id === 'string' ? item.id : '',
      name: typeof item.name === 'string' ? item.name : '',
      tags: typeof item.tags === 'string' ? item.tags : '',
    })),
  };
}

export const getAppSettingsTool = defineReadTool({
  name: 'get_app_settings',
  description: '读取全局应用设置的白名单摘要：主聊天参数、记忆触发条件、记忆检索引擎开关与预算（只报 embedding/reranker 是否已配置）、生图参数（不含接口地址和密钥）、联网开关与是否已配置、行为药丸和画师串。可选传 character_id 同时读取该角色的记忆引擎覆盖配置。绝不返回任何 API 密钥或接口地址。',
  schema: z.object({
    character_id: z.string().min(1).optional().describe('可选角色 ID；传入时附带读取该角色的 character_memory_configs 覆盖配置'),
  }),
  execute: (args, ctx) => runReadTool(ctx, () => {
    // 显式从 ctx.db 读取最新持久化设置（与 runReadTool 的断库报错语义一致），不走全局 getDb()
    const projected = projectSettings(loadSettings(ctx.db));
    if (args.character_id === undefined) return { ok: true, ...projected };

    const character = ctx.db.prepare('SELECT id FROM characters WHERE id = ?')
      .get(args.character_id) as { id: string } | undefined;
    if (!character) return { ok: false, error: `角色不存在：${args.character_id}` };

    let configRow: Record<string, unknown> | undefined;
    if (hasTable(ctx.db, 'character_memory_configs')) {
      configRow = ctx.db.prepare(`
        SELECT enabled, memory_package_token_budget, profile_token_budget, pinned_token_budget,
          open_threads_token_budget, retrieval_token_budget, memory_max_inject_override,
          vector_enabled_override, reranker_enabled_override, vector_top_k_override,
          reranker_top_k_override, embedding_model_override, reranker_model_override, updated_at
        FROM character_memory_configs WHERE character_id = ?
      `).get(args.character_id) as Record<string, unknown> | undefined;
    }

    const characterMemoryConfig = configRow
      ? {
        ...configRow,
        enabled: toBoolOrNull(configRow.enabled),
        vector_enabled_override: toBoolOrNull(configRow.vector_enabled_override),
        reranker_enabled_override: toBoolOrNull(configRow.reranker_enabled_override),
      }
      : null;

    return { ok: true, ...projected, character_memory_config: characterMemoryConfig };
  }),
});
