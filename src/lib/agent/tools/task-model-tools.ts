import { createHash } from 'crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { isReservedPromptModelKey, MAX_TASK_MODEL_NAME } from '@/lib/background-system-prompt';
import {
  normalizeCharacterStoredTaskModels,
  resolveCharacterTaskSelection,
} from '@/lib/character-task-models';
import { loadSettings } from '@/lib/settings';
import {
  loadAllTaskModelPrompts,
  loadTaskModelPrompts,
  TASK_PROMPT_KINDS,
  type TaskPromptKind,
} from '@/lib/task-model-prompts';
import { formatAmbiguousIdError, resolveIdPrefix } from '@/lib/agent/id-prefix';
import { defineReadTool } from './types';
import { runReadTool } from './shared';

const DEFAULT_READ_LIMIT = 20_000;
const MAX_READ_LIMIT = 40_000;
const PREVIEW_LENGTH = 120;
const MAX_FIND_MATCHES = 20;
const FIND_CONTEXT_RADIUS = 300;

function isTaskPromptKind(value: unknown): value is TaskPromptKind {
  return typeof value === 'string' && (TASK_PROMPT_KINDS as string[]).includes(value);
}

function countNewlines(text: string, from: number, to: number): number {
  let count = 0;
  for (let index = from; index < to; index += 1) {
    if (text.charCodeAt(index) === 10) count += 1;
  }
  return count;
}

/**
 * 统计当前会读取某 (kind, model) 全局提示词的角色摘要。
 * 口径与 background-llm.ts / resolveCharacterTaskSelection 一致：
 * - kind='background'：所有角色的后台任务都读 background 映射；有效模型为 background_model 或留空回退的主聊天模型。
 * - kind='image_prompt'：只有显式设置了 image_prompt_model（trim 非空）的角色才读 image_prompt 映射；
 *   留空的角色在运行时跟随后台模型，读取的是 background 映射里的提示词。
 */
export function listAffectedCharactersForTaskPrompt(
  db: Database.Database,
  kind: TaskPromptKind,
  model: string,
  mainModelOverride?: string,
): Array<{ id: string; name: string }> {
  const targetModel = model.trim();
  if (!targetModel) return [];

  let mainModel = mainModelOverride;
  if (mainModel === undefined) {
    try {
      mainModel = loadSettings(db).model || '';
    } catch {
      mainModel = '';
    }
  }
  const main = mainModel.trim();

  const rows = db.prepare(`
    SELECT id, name, background_model, image_prompt_model
    FROM characters
    ORDER BY sort_order ASC, id ASC
  `).all() as Array<{ id: string; name: string; background_model: string | null; image_prompt_model: string | null }>;

  const affected: Array<{ id: string; name: string }> = [];
  for (const row of rows) {
    const fields = normalizeCharacterStoredTaskModels(row);
    const selection = resolveCharacterTaskSelection(fields, kind);
    // 后台留空回退主聊天模型；生图只有显式指定 image_prompt_model 时 source 才是 'image_prompt'
    const effectiveModel = selection.source === 'image_prompt'
      ? selection.model
      : (kind === 'background' ? (selection.model || main) : '');
    if (effectiveModel === targetModel) {
      affected.push({ id: row.id, name: row.name });
    }
  }
  return affected;
}

export const listProvidersTool = defineReadTool({
  name: 'list_providers',
  description: '列出已配置的 API 供应商摘要（只含 ID、名称、默认模型、是否当前主聊天接口）以及主聊天接口 ID 与主聊天模型 model。绝不返回 API 密钥或接口地址。配置角色 background_provider_id 或判断 background_model 留空时绑定的模型（主聊天模型）前先调用。',
  schema: z.object({}),
  execute: (_args, ctx) => runReadTool(ctx, () => {
    // 显式只查非敏感列，禁止 SELECT * 把 api_key / api_base 带出来
    const rows = ctx.db.prepare(`
      SELECT id, name, model, created_at
      FROM api_providers
      ORDER BY created_at ASC, id ASC
    `).all() as Array<{ id: string; name: string; model: string; created_at: string }>;

    let activeProviderId = ctx.settings?.active_provider_id ?? '';
    let mainModel = ctx.settings?.model ?? '';
    try {
      const loaded = loadSettings(ctx.db);
      if (!activeProviderId) activeProviderId = loaded.active_provider_id || '';
      if (!mainModel) mainModel = loaded.model || '';
    } catch {
      // 测试或极简环境下 ctx.settings 已足够时忽略 settings 读取失败
    }

    const providers = rows.map(row => ({
      id: row.id,
      name: row.name,
      model: row.model,
      is_active: row.id === activeProviderId && activeProviderId !== '',
    }));
    return {
      ok: true,
      active_provider_id: activeProviderId || '',
      main_model: mainModel || '',
      providers,
    };
  }),
});

export const readTaskModelPromptTool = defineReadTool({
  name: 'read_task_model_prompt',
  description: `按需浏览或读取按模型全局共享的任务系统提示词（后台任务提示词 background / 生图提示词 image_prompt）。
- 概览模式（不传 model）：列出已配置的全局提示词摘要（传 kind 只列该类，不传两类都列），每项含 model、length、前 ${PREVIEW_LENGTH} 字 preview；不会倾倒全文。
- 读取/搜索模式（传 model）：kind 必填。offset 按 JS 字符串下标（UTF-16 码元）从 0 计；不传 find 时按 [offset, offset + limit) 读取（limit 默认 ${DEFAULT_READ_LIMIT}、最大 ${MAX_READ_LIMIT}），next_offset 供翻页；传 find（非空字面量，非正则）时返回最多 ${MAX_FIND_MATCHES} 条匹配（含 offset、1 起行号 line、前后约 ${FIND_CONTEXT_RADIUS} 字符 context）。
模型未配置提示词时返回 exists: false（不报错）。始终返回 affected_characters（当前运行时会读取该模型该类提示词的角色）。`,
  schema: z.object({
    kind: z.enum(['background', 'image_prompt']).optional()
      .describe('提示词类别：background 后台任务系统提示词，image_prompt 生图提示词系统提示词。概览模式可省略（列两类），读取/搜索模式必填'),
    model: z.string().optional().describe('模型名（精确匹配，trim 后非空且不超过 200 字）。省略时进入概览模式'),
    offset: z.number().int().min(0).optional().describe('起始偏移量（按 JS 字符串下标 / UTF-16 码元计，从 0 起，默认 0）'),
    limit: z.number().int().min(1).max(MAX_READ_LIMIT).optional()
      .describe(`读取模式下默认 ${DEFAULT_READ_LIMIT}、最大 ${MAX_READ_LIMIT}；配合 find 时限定从 offset 起的搜索区间长度，省略则搜到末尾`),
    find: z.string().min(1).optional().describe('字面量搜索词（非空、非正则）；提供时返回命中位置、行号与上下文'),
  }),
  execute: (args, ctx) => runReadTool(ctx, () => {
    if (args.kind !== undefined && !isTaskPromptKind(args.kind)) {
      return { ok: false, error: `非法的 kind：${String(args.kind)}（只能是 background 或 image_prompt）` };
    }

    const hasModel = args.model !== undefined;
    if (!hasModel) {
      const kinds: readonly TaskPromptKind[] = args.kind ? [args.kind] : TASK_PROMPT_KINDS;
      const all = loadAllTaskModelPrompts(ctx.db);
      const items: Array<{ kind: TaskPromptKind; model: string; length: number; preview: string }> = [];
      for (const kind of kinds) {
        for (const [model, prompt] of Object.entries(all[kind])) {
          items.push({
            kind,
            model,
            length: prompt.length,
            preview: prompt.slice(0, PREVIEW_LENGTH),
          });
        }
      }
      return { ok: true, mode: 'overview', prompts: items, total: items.length };
    }

    if (!args.kind) {
      return { ok: false, error: '传了 model 进行读取/搜索时，kind 必填（background 或 image_prompt）' };
    }

    const model = (args.model ?? '').trim();
    if (!model || model.length > MAX_TASK_MODEL_NAME || isReservedPromptModelKey(model)) {
      return { ok: false, error: `非法的 model：${JSON.stringify(args.model)}（trim 后须非空、不超过 ${MAX_TASK_MODEL_NAME} 字，且不能是 __proto__、constructor、prototype）` };
    }

    const map = loadTaskModelPrompts(ctx.db, args.kind);
    const existed = Object.hasOwn(map, model);
    const content = existed ? map[model] : '';
    const affectedCharacters = listAffectedCharactersForTaskPrompt(ctx.db, args.kind, model);

    if (!existed) {
      if (args.find !== undefined && !args.find) {
        return { ok: false, error: 'find 不能为空字符串' };
      }
      return {
        ok: true,
        kind: args.kind,
        model,
        exists: false,
        total_length: 0,
        offset: args.offset ?? 0,
        text: '',
        next_offset: null,
        affected_characters: affectedCharacters,
      };
    }

    const totalLength = content.length;
    const offset = args.offset ?? 0;

    if (args.find === undefined) {
      const limit = args.limit ?? DEFAULT_READ_LIMIT;
      const end = Math.min(offset + limit, totalLength);
      return {
        ok: true,
        kind: args.kind,
        model,
        exists: true,
        total_length: totalLength,
        offset,
        text: content.slice(offset, end),
        next_offset: end < totalLength ? end : null,
        affected_characters: affectedCharacters,
      };
    }

    const needle = args.find;
    if (!needle) return { ok: false, error: 'find 不能为空字符串' };
    const rangeStart = Math.min(offset, totalLength);
    const rangeEnd = args.limit === undefined ? totalLength : Math.min(offset + args.limit, totalLength);
    const matches: Array<{ offset: number; line: number; context: string }> = [];
    let truncated = false;
    let line = 1;
    let lineCursor = 0;
    let searchFrom = rangeStart;

    while (searchFrom <= rangeEnd - needle.length) {
      const idx = content.indexOf(needle, searchFrom);
      if (idx === -1 || idx + needle.length > rangeEnd) break;
      if (matches.length >= MAX_FIND_MATCHES) {
        truncated = true;
        break;
      }
      line += countNewlines(content, lineCursor, idx);
      lineCursor = idx;
      const ctxStart = Math.max(0, idx - FIND_CONTEXT_RADIUS);
      const ctxEnd = Math.min(totalLength, idx + needle.length + FIND_CONTEXT_RADIUS);
      matches.push({ offset: idx, line, context: content.slice(ctxStart, ctxEnd) });
      searchFrom = idx + needle.length;
    }

    return {
      ok: true,
      kind: args.kind,
      model,
      exists: true,
      total_length: totalLength,
      matches,
      truncated,
      affected_characters: affectedCharacters,
    };
  }),
});

export const listCachedModelsTool = defineReadTool({
  name: 'list_cached_models',
  description: '读取指定供应商（或留空读当前主聊天接口）在本地已缓存的可用模型名列表，不联网刷新，缓存过期也照常返回并附 cached_at。provider_id 支持至少 8 位唯一前缀。绝不返回接口地址或密钥。',
  schema: z.object({
    provider_id: z.string().optional().describe('供应商 ID（支持至少 8 位唯一前缀）；留空或省略时查当前主聊天接口'),
  }),
  execute: (args, ctx) => runReadTool(ctx, () => {
    const rawProviderId = (args.provider_id ?? '').trim();
    let providerId: string | null = null;
    let providerName: string | null = '主聊天接口';
    let apiBase = '';
    let apiKey = '';

    if (rawProviderId) {
      const resolved = resolveIdPrefix(ctx.db, { kind: 'api_providers' }, rawProviderId);
      if (resolved.status === 'ambiguous') {
        return { ok: false, error: `${formatAmbiguousIdError('供应商 ID', resolved)}；请先调用 list_providers 确认` };
      }
      if (resolved.status === 'not_found') {
        return { ok: false, error: `供应商不存在或前缀过短：${rawProviderId}（前缀须至少 8 位且唯一）；请先调用 list_providers 查看可用供应商` };
      }
      providerId = resolved.id;
      const provider = ctx.db.prepare('SELECT id, name, api_base, api_key FROM api_providers WHERE id = ?')
        .get(providerId) as { id: string; name: string; api_base: string; api_key: string } | undefined;
      if (!provider) {
        return { ok: false, error: `供应商不存在：${providerId}；请先调用 list_providers 查看可用供应商` };
      }
      providerName = provider.name;
      apiBase = provider.api_base || '';
      apiKey = provider.api_key || '';
    } else {
      const settings = loadSettings(ctx.db);
      apiBase = settings.api_base || '';
      apiKey = settings.api_key || '';
    }

    const base = { provider_id: providerId, provider_name: providerName };
    if (!apiBase || !apiKey) {
      return {
        ok: true,
        ...base,
        cached: false,
        cached_at: null,
        models: [],
        total: 0,
        note: '该接口尚未配置完整的地址或密钥，暂无本地模型缓存',
      };
    }

    // 缓存键与 /api/models 完全一致：api_base + sha256(api_key)；不按 TTL 丢弃，旧缓存也如实给出
    const keyHash = createHash('sha256').update(apiKey).digest('hex');
    const row = ctx.db.prepare('SELECT models, cached_at FROM model_cache WHERE api_base = ? AND key_hash = ?')
      .get(apiBase, keyHash) as { models: string; cached_at: string } | undefined;

    let models: string[] = [];
    if (row) {
      try {
        const parsed = JSON.parse(row.models) as unknown;
        if (Array.isArray(parsed)) models = parsed.filter((item): item is string => typeof item === 'string');
      } catch {
        return {
          ok: true,
          ...base,
          cached: false,
          cached_at: row.cached_at,
          models: [],
          total: 0,
          note: '本地模型缓存内容损坏，无法解析；可在设置页手动刷新模型列表',
        };
      }
    }

    if (!row) {
      return {
        ok: true,
        ...base,
        cached: false,
        cached_at: null,
        models: [],
        total: 0,
        note: '本地暂无该接口的模型列表缓存（本工具不联网拉取）；如需最新列表请在设置页拉取',
      };
    }

    return {
      ok: true,
      ...base,
      cached: true,
      cached_at: row.cached_at,
      models,
      total: models.length,
      note: '来自本地缓存，未联网刷新；时效请看 cached_at',
    };
  }),
});
