import type Database from 'better-sqlite3';
import { z } from 'zod';
import { normalizeAlternateGreetings } from '@/lib/alternate-greetings';
import { listCharacterGroups } from '@/lib/character-group-store';
import { QUERYABLE_TABLES } from '@/lib/agent/table-query';
import { TASK_MODEL_PROMPT_SETTING_KEY, type TaskPromptKind } from '@/lib/task-model-prompts';
import { defineReadTool } from './types';
import { pageFromOverfetch, pagingShape, parseJsonColumn, runReadTool } from './shared';

/** 按角色配置的后台任务字段；只有 provider ID，没有任何密钥。 */
const TASK_CONFIG_COLUMNS = new Set<string>([
  'background_provider_id',
  'background_model',
  'image_prompt_model',
  'background_reasoning_by_model',
  'image_prompt_reasoning_by_model',
]);

const JSON_MAP_COLUMNS = new Set<string>([
  'background_reasoning_by_model',
  'image_prompt_reasoning_by_model',
]);

const PROMPTS_NOTE = '各模型的系统提示词按模型全局共享，此处只列字数，不展开全文。';

/**
 * 各模型的系统提示词一份可达数万字，里面还有写给别的模型的指令，默认只报字数：
 * 混进对话后既占上下文，压缩时也会被当成要总结的内容。
 */
function promptLengths(value: unknown): unknown {
  // 解析不了的原文同样只报字数
  if (typeof value === 'string') return { length: value.length };
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([model, text]) => [model, { length: String(text).length }]));
}

/** 从全局注册表读提示词字数摘要；坏数据同样只报长度，绝不把原文带进 Agent 上下文。 */
function readGlobalPromptSummary(db: Database.Database, kind: TaskPromptKind): unknown {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?')
      .get(TASK_MODEL_PROMPT_SETTING_KEY[kind]) as { value: string } | undefined;
    if (!row) return {};
    return promptLengths(parseJsonColumn(row.value));
  } catch {
    return {};
  }
}

function hasTable(db: Database.Database, tableName: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName));
}

function readGroupName(db: Database.Database, groupId: unknown): string | null {
  if (typeof groupId !== 'string' || !groupId || !hasTable(db, 'character_groups')) return null;
  const row = db.prepare('SELECT name FROM character_groups WHERE id = ?').get(groupId) as { name: string } | undefined;
  return row?.name ?? null;
}

export const listCharactersTool = defineReadTool({
  name: 'list_characters',
  description: '列出角色：ID、名称、所属分组（group_id / group_name）、活跃记忆数、对话数；并附带非空侧边栏分组列表 groups（含 id、name、sort_order、member_ids）。按侧边栏顺序分页。',
  schema: z.object({ ...pagingShape }),
  execute: (args, ctx) => runReadTool(ctx, () => {
    const hasGroups = hasTable(ctx.db, 'character_groups');
    const rows = ctx.db.prepare(`
      SELECT
        c.id,
        c.name,
        c.sort_order,
        c.updated_at,
        c.group_id,
        ${hasGroups ? 'g.name' : 'NULL'} AS group_name,
        (SELECT COUNT(*) FROM memories m WHERE m.character_id = c.id AND m.status = 'active') AS active_memory_count,
        (SELECT COUNT(*) FROM conversations cv WHERE cv.character_id = c.id) AS conversation_count
      FROM characters c
      ${hasGroups ? 'LEFT JOIN character_groups g ON g.id = c.group_id' : ''}
      ORDER BY c.sort_order ASC, c.updated_at DESC, c.id ASC
      LIMIT ? OFFSET ?
    `).all(args.limit + 1, args.offset) as Record<string, unknown>[];
    const page = pageFromOverfetch(rows, args.limit, args.offset);
    const groups = listCharacterGroups(ctx.db).map(group => ({
      id: group.id,
      name: group.name,
      sort_order: group.sort_order,
      member_ids: (ctx.db.prepare(
        'SELECT id FROM characters WHERE group_id = ? ORDER BY sort_order ASC, id ASC',
      ).all(group.id) as Array<{ id: string }>).map(member => member.id),
    }));
    return { ok: true, characters: page.items, groups, has_more: page.has_more, next_offset: page.next_offset };
  }),
});

export const getCharacterTool = defineReadTool({
  name: 'get_character',
  description: '读取一个角色的完整设定（人设、开场白、备用开场白、回复建议开关、所属分组、示例对话、生图标签等）和后台任务配置。任务配置只含 provider ID，留空表示回退主接口和主模型；各模型系统提示词全局共享，此处只列字数（读正文用 read_task_model_prompt，改任务模型或全局任务提示词用 create_task_model_proposal）。',
  schema: z.object({
    character_id: z.string().min(1).describe('角色 ID'),
  }),
  execute: (args, ctx) => runReadTool(ctx, () => {
    const columns = QUERYABLE_TABLES.characters;
    const row = ctx.db.prepare(`SELECT ${columns.join(', ')} FROM characters WHERE id = ?`)
      .get(args.character_id) as Record<string, unknown> | undefined;
    if (!row) return { ok: false, error: `角色不存在：${args.character_id}` };

    const character: Record<string, unknown> = {};
    const taskConfig: Record<string, unknown> = {};
    for (const column of columns) {
      const value = JSON_MAP_COLUMNS.has(column) ? parseJsonColumn(row[column]) : row[column];
      if (TASK_CONFIG_COLUMNS.has(column)) taskConfig[column] = value;
      else character[column] = value;
    }
    character.alternate_greetings = normalizeAlternateGreetings(row.alternate_greetings);
    character.reply_suggestions_enabled = Boolean(row.reply_suggestions_enabled);
    character.group_name = readGroupName(ctx.db, row.group_id);
    const backgroundPrompts = readGlobalPromptSummary(ctx.db, 'background');
    const imagePrompts = readGlobalPromptSummary(ctx.db, 'image_prompt');
    taskConfig.background_system_prompt_by_model = backgroundPrompts;
    taskConfig.image_prompt_system_prompt_by_model = imagePrompts;
    if (
      Object.keys((backgroundPrompts ?? {}) as Record<string, unknown>).length > 0
      || Object.keys((imagePrompts ?? {}) as Record<string, unknown>).length > 0
    ) {
      taskConfig.system_prompts_note = PROMPTS_NOTE;
    }

    const modelPresetBindings = ctx.db.prepare(`
      SELECT model, preset_id
      FROM character_model_preset_bindings
      WHERE character_id = ?
      ORDER BY sort_order ASC, model ASC
    `).all(args.character_id);

    return {
      ok: true,
      character,
      task_config: taskConfig,
      model_preset_bindings: modelPresetBindings,
    };
  }),
});
