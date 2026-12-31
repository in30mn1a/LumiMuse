import type Database from 'better-sqlite3';
import { normalizeAlternateGreetings } from '@/lib/alternate-greetings';
import { sanitizeBackgroundSystemPromptByModel } from '@/lib/background-system-prompt';
import { loadAllTaskModelPrompts, type TaskPromptKind } from '@/lib/task-model-prompts';
import {
  sanitizeReasoningEffortByModel,
} from '@/lib/reasoning-effort';
import type { ReasoningEffort } from '@/types';

/** 持久化在 characters 表上的角色级任务配置字段（不含全局共享的系统提示词）。 */
export interface CharacterStoredTaskModelFields {
  background_provider_id: string;
  background_model: string;
  image_prompt_model: string;
  background_reasoning_by_model: Record<string, ReasoningEffort>;
  image_prompt_reasoning_by_model: Record<string, ReasoningEffort>;
}

/** 运行时任务解析字段：角色级配置 + 叠加后的全局按模型系统提示词。 */
export interface CharacterTaskModelFields extends CharacterStoredTaskModelFields {
  background_system_prompt_by_model: Record<string, string>;
  image_prompt_system_prompt_by_model: Record<string, string>;
}

export const EMPTY_CHARACTER_STORED_TASK_MODELS: CharacterStoredTaskModelFields = {
  background_provider_id: '',
  background_model: '',
  image_prompt_model: '',
  background_reasoning_by_model: {},
  image_prompt_reasoning_by_model: {},
};

export const EMPTY_CHARACTER_TASK_MODELS: CharacterTaskModelFields = {
  ...EMPTY_CHARACTER_STORED_TASK_MODELS,
  background_system_prompt_by_model: {},
  image_prompt_system_prompt_by_model: {},
};

function parseStoredMap(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return {};
  }
}

export function serializeReasoningMap(value: unknown): string {
  return JSON.stringify(sanitizeReasoningEffortByModel(parseStoredMap(value)));
}

export function normalizeCharacterStoredTaskModels(row: unknown): CharacterStoredTaskModelFields {
  const record = row && typeof row === 'object'
    ? row as Record<string, unknown>
    : {};
  return {
    background_provider_id: typeof record.background_provider_id === 'string' ? record.background_provider_id : '',
    background_model: typeof record.background_model === 'string' ? record.background_model : '',
    image_prompt_model: typeof record.image_prompt_model === 'string' ? record.image_prompt_model : '',
    background_reasoning_by_model: sanitizeReasoningEffortByModel(
      parseStoredMap(record.background_reasoning_by_model),
    ),
    image_prompt_reasoning_by_model: sanitizeReasoningEffortByModel(
      parseStoredMap(record.image_prompt_reasoning_by_model),
    ),
  };
}

export function normalizeCharacterTaskModels(row: unknown): CharacterTaskModelFields {
  const record = row && typeof row === 'object'
    ? row as Record<string, unknown>
    : {};
  return {
    ...normalizeCharacterStoredTaskModels(record),
    background_system_prompt_by_model: sanitizeBackgroundSystemPromptByModel(
      parseStoredMap(record.background_system_prompt_by_model),
    ),
    image_prompt_system_prompt_by_model: sanitizeBackgroundSystemPromptByModel(
      parseStoredMap(record.image_prompt_system_prompt_by_model),
    ),
  };
}

export function presentCharacter<T extends Record<string, unknown>>(row: T) {
  const rawSpeed = typeof row.voice_speed === 'number' && Number.isFinite(row.voice_speed)
    ? row.voice_speed
    : 1.0;
  return {
    ...row,
    alternate_greetings: normalizeAlternateGreetings(row.alternate_greetings),
    reply_suggestions_enabled: Boolean(row.reply_suggestions_enabled),
    voice_id: typeof row.voice_id === 'string' ? row.voice_id : '',
    voice_speed: Math.min(4, Math.max(0.25, Math.round(rawSpeed * 100) / 100)),
    voice_auto_play: Boolean(row.voice_auto_play),
    ...normalizeCharacterStoredTaskModels(row),
  };
}

function isMissingTaskModelSchema(error: unknown): boolean {
  return error instanceof Error && /no such (table|column)/i.test(error.message);
}

/** 仅显式选择生图模型才使用独立配置。留空时，模型、思考强度和提示词一起跟随后台任务。 */
export function resolveCharacterTaskSelection(character: CharacterStoredTaskModelFields, kind: TaskPromptKind) {
  const imageModel = character.image_prompt_model.trim();
  if (kind === 'image_prompt' && imageModel) {
    return { model: imageModel, source: 'image_prompt' as const };
  }
  return { model: character.background_model.trim(), source: 'background' as const };
}

/** 将全局按模型任务系统提示词叠加到已归一化的角色任务字段上，覆盖角色行旧副本。 */
export function withGlobalTaskModelPrompts(
  db: Database.Database,
  fields: CharacterTaskModelFields,
): CharacterTaskModelFields {
  const globalPrompts = loadAllTaskModelPrompts(db);
  return {
    ...fields,
    background_system_prompt_by_model: globalPrompts.background,
    image_prompt_system_prompt_by_model: globalPrompts.image_prompt,
  };
}

function readMainChatModel(db: Database.Database): string {
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'model'").get() as { value: string } | undefined;
    if (!row?.value) return '';
    try {
      const parsed = JSON.parse(row.value) as unknown;
      return typeof parsed === 'string' ? parsed.trim() : '';
    } catch {
      return row.value.trim();
    }
  } catch {
    return '';
  }
}

/**
 * 为单角色导出挑选该角色实际所用模型的全局任务系统提示词：
 * - 后台任务：角色指定了 background_model 用它，否则取当前主聊天模型；
 * - 生图提示词：仅当角色显式指定 image_prompt_model 时取生图映射（留空时运行时跟随后台模型并读后台映射）。
 */
export function loadTaskModelPromptsForCharacter(
  db: Database.Database,
  characterRow: unknown,
): Record<TaskPromptKind, Record<string, string>> {
  const normalized = normalizeCharacterTaskModels(characterRow);
  const all = loadAllTaskModelPrompts(db);
  const mainModel = readMainChatModel(db);

  const background: Record<string, string> = {};
  const bgSelection = resolveCharacterTaskSelection(normalized, 'background');
  const effectiveBgModel = bgSelection.model || mainModel;
  if (effectiveBgModel && Object.hasOwn(all.background, effectiveBgModel) && all.background[effectiveBgModel].trim()) {
    background[effectiveBgModel] = all.background[effectiveBgModel];
  }

  const image_prompt: Record<string, string> = {};
  const imgSelection = resolveCharacterTaskSelection(normalized, 'image_prompt');
  if (
    imgSelection.source === 'image_prompt'
    && imgSelection.model
    && Object.hasOwn(all.image_prompt, imgSelection.model)
    && all.image_prompt[imgSelection.model].trim()
  ) {
    image_prompt[imgSelection.model] = all.image_prompt[imgSelection.model];
  }

  return { background, image_prompt };
}

/** 读角色上的任务模型，并叠加全局按模型系统提示词。旧库缺列时回退为空，调用方继续用主聊天模型。 */
export function loadCharacterTaskModels(db: Database.Database, characterId: string): CharacterTaskModelFields {
  try {
    const row = db.prepare(
      `SELECT background_provider_id, background_model, image_prompt_model,
              background_reasoning_by_model, image_prompt_reasoning_by_model
       FROM characters WHERE id = ?`,
    ).get(characterId);
    return withGlobalTaskModelPrompts(db, normalizeCharacterTaskModels(row));
  } catch (error) {
    if (isMissingTaskModelSchema(error)) return { ...EMPTY_CHARACTER_TASK_MODELS };
    throw error;
  }
}
