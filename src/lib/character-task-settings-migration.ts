import type Database from 'better-sqlite3';
import { sanitizeBackgroundSystemPromptByModel } from '@/lib/background-system-prompt';
import {
  collectLatestPromptsFromCharacterRows,
  loadTaskModelPrompts,
  replaceTaskModelPrompts,
} from '@/lib/task-model-prompts';
import { isReasoningEffort, sanitizeReasoningEffortByModel } from '@/lib/reasoning-effort';
import type { ReasoningEffort } from '@/types';

export const CHARACTER_TASK_SETTINGS_MIGRATED_KEY = 'character_task_settings_migrated_v1';

/** 把角色上的按模型提示词汇总到全局注册表的迁移标记。 */
export const CHARACTER_TASK_PROMPTS_GLOBAL_KEY = 'task_model_prompts_global_v1';

export const LEGACY_CHARACTER_PROMPT_COLUMNS = [
  'background_system_prompt_by_model',
  'image_prompt_system_prompt_by_model',
] as const;

export const RETIRED_BACKGROUND_SETTING_KEYS = [
  'memory_background_model',
  'memory_background_provider_id',
  'memory_background_system_prompt',
  'memory_background_system_prompt_by_model',
  'disable_deepseek_thinking_for_background',
  'memory_background_reasoning_effort_enabled',
  'memory_background_reasoning_effort',
] as const;

function readSetting(db: Database.Database, key: string): unknown {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return undefined;
  try {
    return JSON.parse(row.value) as unknown;
  } catch {
    return row.value;
  }
}

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return {};
  }
}

function listCharacterColumns(db: Database.Database): Set<string> {
  const rows = db.prepare('PRAGMA table_info(characters)').all() as Array<{ name: string }>;
  return new Set(rows.map(row => row.name));
}

function mergeNonEmptyPrompts(
  base: Record<string, string>,
  overlay: Record<string, string>,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [model, prompt] of Object.entries(base)) {
    if (prompt.trim()) next[model] = prompt;
  }
  for (const [model, prompt] of Object.entries(overlay)) {
    if (prompt.trim()) next[model] = prompt;
  }
  return next;
}

/**
 * 把总设置里的后台供应商、模型和思考强度抄到每个角色，把旧全局系统提示词直接并入全局提示词注册表。
 * 只执行一次；角色已写过的模型/供应商与全局注册表已有条目保持原样。
 */
export function migrateGlobalBackgroundTaskSettings(db: Database.Database): void {
  const marker = db.prepare('SELECT 1 AS ok FROM settings WHERE key = ?')
    .get(CHARACTER_TASK_SETTINGS_MIGRATED_KEY);
  if (marker) return;

  const globalModel = asTrimmedString(readSetting(db, 'memory_background_model'));
  const mainModel = asTrimmedString(readSetting(db, 'model'));
  const providerId = asTrimmedString(readSetting(db, 'memory_background_provider_id'));
  const currentPromptRaw = readSetting(db, 'memory_background_system_prompt');
  const currentPrompt = typeof currentPromptRaw === 'string' ? currentPromptRaw : '';
  const globalPrompts = sanitizeBackgroundSystemPromptByModel(
    readSetting(db, 'memory_background_system_prompt_by_model'),
  );
  const activeKey = globalModel || mainModel;
  if (activeKey && currentPrompt.trim()) {
    globalPrompts[activeKey] = currentPrompt;
  }

  let providerModel = '';
  if (providerId) {
    const provider = db.prepare('SELECT model FROM api_providers WHERE id = ?').get(providerId) as
      | { model?: string }
      | undefined;
    providerModel = asTrimmedString(provider?.model);
  }
  const inheritedModel = globalModel || providerModel;

  const effortEnabled = readSetting(db, 'memory_background_reasoning_effort_enabled') === true;
  const rawEffort = readSetting(db, 'memory_background_reasoning_effort');
  const globalEffort: ReasoningEffort | '' = effortEnabled && isReasoningEffort(rawEffort) && rawEffort !== 'default'
    ? rawEffort
    : '';

  const rows = db.prepare(`
    SELECT id, background_model, image_prompt_model, background_provider_id,
      background_reasoning_by_model
    FROM characters
  `).all() as Array<Record<string, unknown>>;

  const update = db.prepare(`
    UPDATE characters
    SET background_provider_id = ?,
      background_model = ?,
      background_reasoning_by_model = ?
    WHERE id = ?
  `);

  const nextBgPrompts: Record<string, string> = { ...globalPrompts };
  const nextImgPrompts: Record<string, string> = { ...globalPrompts };

  const apply = db.transaction(() => {
    for (const row of rows) {
      const hadOwnModel = asTrimmedString(row.background_model);
      const backgroundModel = hadOwnModel || inheritedModel;
      const imageModel = asTrimmedString(row.image_prompt_model);
      const nextProvider = asTrimmedString(row.background_provider_id) || providerId;

      if (backgroundModel && currentPrompt.trim() && !Object.hasOwn(nextBgPrompts, backgroundModel)) {
        nextBgPrompts[backgroundModel] = currentPrompt;
      }
      if (imageModel && currentPrompt.trim() && !Object.hasOwn(nextImgPrompts, imageModel)) {
        nextImgPrompts[imageModel] = currentPrompt;
      }

      const reasoning = sanitizeReasoningEffortByModel(parseMaybeJson(row.background_reasoning_by_model));
      const effortKey = backgroundModel || mainModel;
      if (!hadOwnModel && globalEffort && effortKey && !reasoning[effortKey]) {
        reasoning[effortKey] = globalEffort;
      }

      update.run(
        nextProvider,
        backgroundModel,
        JSON.stringify(reasoning),
        String(row.id),
      );
    }

    // 保留全局注册表里可能已存在的新值，只用旧全局提示词补齐缺失模型。
    const mergedBg = mergeNonEmptyPrompts(nextBgPrompts, loadTaskModelPrompts(db, 'background'));
    const mergedImg = mergeNonEmptyPrompts(nextImgPrompts, loadTaskModelPrompts(db, 'image_prompt'));
    if (Object.keys(mergedBg).length > 0) replaceTaskModelPrompts(db, 'background', mergedBg);
    if (Object.keys(mergedImg).length > 0) replaceTaskModelPrompts(db, 'image_prompt', mergedImg);

    const remove = db.prepare('DELETE FROM settings WHERE key = ?');
    for (const key of RETIRED_BACKGROUND_SETTING_KEYS) remove.run(key);
    db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(CHARACTER_TASK_SETTINGS_MIGRATED_KEY, JSON.stringify(true));
  });
  apply();
}

/** 清理已退役的 characters 角色级提示词旧列（幂等；仅在列存在时执行 DROP COLUMN）。 */
function dropLegacyCharacterPromptColumns(db: Database.Database): void {
  const columns = listCharacterColumns(db);
  for (const column of LEGACY_CHARACTER_PROMPT_COLUMNS) {
    if (columns.has(column)) {
      db.exec(`ALTER TABLE characters DROP COLUMN ${column}`);
    }
  }
}

/**
 * 把各角色旧列上的按模型系统提示词汇总到全局注册表，然后彻底删除 characters 表上的两列旧提示词。
 * - 同类别同模型在多个角色里不同时，按 characters.updated_at 取最新那份非空提示词；
 * - 数据汇总由标记守护只执行一次；
 * - 即使库之前已经打过标记（保留旧列版本升级上来），仍会清理残留的旧列。
 */
export function migrateCharacterTaskPromptsToGlobal(db: Database.Database): void {
  const marker = db.prepare('SELECT 1 AS ok FROM settings WHERE key = ?')
    .get(CHARACTER_TASK_PROMPTS_GLOBAL_KEY);

  if (!marker) {
    const columns = listCharacterColumns(db);
    const hasBgCol = columns.has('background_system_prompt_by_model');
    const hasImgCol = columns.has('image_prompt_system_prompt_by_model');

    let collected: { background: Record<string, string>; image_prompt: Record<string, string> } = {
      background: {},
      image_prompt: {},
    };
    if (hasBgCol || hasImgCol) {
      const selectCols = [
        'id',
        'updated_at',
        ...(hasBgCol ? ['background_system_prompt_by_model'] : []),
        ...(hasImgCol ? ['image_prompt_system_prompt_by_model'] : []),
      ];
      const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM characters`).all() as Array<Record<string, unknown>>;
      collected = collectLatestPromptsFromCharacterRows(rows);
    }

    db.transaction(() => {
      // 角色旧列中的有效提示词优先覆盖由极老全局迁入的默认值，同时保留角色列中未覆盖到的旧全局条目。
      const finalBg = mergeNonEmptyPrompts(loadTaskModelPrompts(db, 'background'), collected.background);
      const finalImg = mergeNonEmptyPrompts(loadTaskModelPrompts(db, 'image_prompt'), collected.image_prompt);
      replaceTaskModelPrompts(db, 'background', finalBg);
      replaceTaskModelPrompts(db, 'image_prompt', finalImg);
      db.prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).run(CHARACTER_TASK_PROMPTS_GLOBAL_KEY, JSON.stringify(true));
    })();
  }

  dropLegacyCharacterPromptColumns(db);
}
