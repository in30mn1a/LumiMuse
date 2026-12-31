import { NextRequest, NextResponse } from 'next/server';
import * as crypto from 'crypto';
import { getDb } from '@/lib/db';
import {
  findMissingBindingPresetId,
  PRESET_ID_NONE,
  replaceCharacterModelPresetBindings,
} from '@/lib/prompt-presets';
import { serializeAlternateGreetings } from '@/lib/alternate-greetings';
import {
  DEFAULT_PROACTIVE_DAILY_CAP,
  DEFAULT_PROACTIVE_IDLE_MINUTES,
  DEFAULT_PROACTIVE_QUIET_END,
  DEFAULT_PROACTIVE_QUIET_START,
  presentCharacter,
  serializeReasoningMap,
} from '@/lib/character-task-models';
import { characterCreateSchema } from '@/lib/schemas';
import { MEDIUM_JSON_MAX_BYTES, parseJsonBody } from '@/lib/request-json';
import { listCharacterGroups, nextTopLevelSortOrder } from '@/lib/character-group-store';
import { orderCharactersByLayout } from '@/lib/character-groups';
import type { CharacterSummary } from '@/types';

export async function GET(request?: NextRequest) {
  const db = getDb();
  // 按 sort_order 升序（越小越靠前），相同则按 updated_at 降序保持稳定；
  // 再按侧栏布局展平，分组成员排在分组的位置上，记忆页等平铺列表与侧栏顺序一致
  const rows = db.prepare(`
    SELECT c.id, c.name, c.avatar_url, c.sort_order, c.group_id, c.created_at, c.updated_at,
           COALESCE((SELECT SUM(unread_count) FROM conversations WHERE character_id = c.id), 0) AS unread_count
    FROM characters c
    ORDER BY c.sort_order ASC, c.updated_at DESC
  `).all() as CharacterSummary[];
  const groups = listCharacterGroups(db);
  const characters = orderCharactersByLayout(rows, groups);
  // 侧边栏要同时拿到分组；同一次读取保证角色归属与分组列表一致。默认仍返回数组，兼容其他调用方
  if (request?.nextUrl?.searchParams.get('include') === 'groups') {
    return NextResponse.json({ characters, groups });
  }
  return NextResponse.json(characters);
}

export async function POST(request: NextRequest) {
  // image_prompt_other_requirements 在 schema 中未设长度上限，放宽到 4 MiB。
  const parsed = await parseJsonBody(request, characterCreateSchema, { maxBytes: MEDIUM_JSON_MAX_BYTES });
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  const id = crypto.randomUUID().slice(0, 12);
  const now = new Date().toISOString();
  // 显式 null/'' 也写成 __none__：创建侧不再落出「跟随全局」语义的空绑定（PUT 仍可写 NULL 以兼容旧行）
  const activePresetId = body.active_preset_id === undefined
    ? PRESET_ID_NONE
    : (body.active_preset_id === null || body.active_preset_id === '' ? PRESET_ID_NONE : body.active_preset_id);
  const memoryChatInjectionMode = body.memory_chat_injection_mode ?? 'full';

  if (body.model_preset_bindings !== undefined) {
    const missingPresetId = findMissingBindingPresetId(body.model_preset_bindings);
    if (missingPresetId) {
      return NextResponse.json(
        { error: 'Invalid request body', fieldErrors: { model_preset_bindings: `preset not found: ${missingPresetId}` } },
        { status: 400 },
      );
    }
  }

  const db = getDb();
  // 新建角色排到列表最前（未分组）：取顶层角色与分组的最小 sort_order - 1（首条则为 0）
  const nextSort = nextTopLevelSortOrder(db);

  db.prepare(`
    INSERT INTO characters (
      id, name, avatar_url, basic_info, personality, scenario, greeting, example_dialogue,
      system_prompt, other_info, image_tags, user_image_tags, image_prompt_other_requirements, active_preset_id,
      memory_chat_injection_mode, reply_suggestions_enabled, sort_order, created_at, updated_at,
      background_model, image_prompt_model, background_provider_id,
      background_reasoning_by_model, image_prompt_reasoning_by_model, alternate_greetings,
      proactive_enabled, proactive_idle_minutes, proactive_quiet_start, proactive_quiet_end,
      proactive_daily_cap, proactive_trigger_idle, proactive_trigger_open_threads
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    body.name || 'New Character',
    body.avatar_url || null,
    body.basic_info || '',
    body.personality || '',
    body.scenario || '',
    body.greeting || '',
    body.example_dialogue || '',
    body.system_prompt || '',
    body.other_info || '',
    body.image_tags || '',
    body.user_image_tags || '',
    body.image_prompt_other_requirements || '',
    activePresetId,
    memoryChatInjectionMode,
    body.reply_suggestions_enabled ? 1 : 0,
    nextSort,
    now,
    now,
    body.background_model || '',
    body.image_prompt_model || '',
    body.background_provider_id || '',
    serializeReasoningMap(body.background_reasoning_by_model),
    serializeReasoningMap(body.image_prompt_reasoning_by_model),
    serializeAlternateGreetings(body.alternate_greetings),
    body.proactive_enabled ? 1 : 0,
    body.proactive_idle_minutes ?? DEFAULT_PROACTIVE_IDLE_MINUTES,
    body.proactive_quiet_start ?? DEFAULT_PROACTIVE_QUIET_START,
    body.proactive_quiet_end ?? DEFAULT_PROACTIVE_QUIET_END,
    body.proactive_daily_cap ?? DEFAULT_PROACTIVE_DAILY_CAP,
    body.proactive_trigger_idle === undefined ? 1 : (body.proactive_trigger_idle ? 1 : 0),
    body.proactive_trigger_open_threads === undefined ? 1 : (body.proactive_trigger_open_threads ? 1 : 0),
  );

  if (body.model_preset_bindings && body.model_preset_bindings.length > 0) {
    replaceCharacterModelPresetBindings(id, body.model_preset_bindings);
  }

  const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(id) as Record<string, unknown>;
  return NextResponse.json(presentCharacter({ ...character, unread_count: 0 }), { status: 201 });
}
