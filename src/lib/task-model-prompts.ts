import type Database from 'better-sqlite3';
import {
  isReservedPromptModelKey,
  MAX_TASK_MODEL_NAME,
  sanitizeBackgroundSystemPromptByModel,
} from '@/lib/background-system-prompt';
import { parseStoredTimestamp } from '@/lib/memory-time-cutoff';

/** 后台任务提示词 与 生图提示词 两套独立的全局注册表。 */
export type TaskPromptKind = 'background' | 'image_prompt';

export const TASK_PROMPT_KINDS: TaskPromptKind[] = ['background', 'image_prompt'];

/** 两套全局提示词分别落在 settings 表的哪个键。刻意不加入 Settings/DEFAULT_SETTINGS。 */
export const TASK_MODEL_PROMPT_SETTING_KEY: Record<TaskPromptKind, string> = {
  background: 'task_background_system_prompt_by_model',
  image_prompt: 'task_image_prompt_system_prompt_by_model',
};

export const TASK_MODEL_PROMPT_SETTING_KEYS: readonly string[] = Object.values(TASK_MODEL_PROMPT_SETTING_KEY);

const LEGACY_CHARACTER_COLUMN: Record<TaskPromptKind, string> = {
  background: 'background_system_prompt_by_model',
  image_prompt: 'image_prompt_system_prompt_by_model',
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function parseStoredMap(value: string | undefined): Record<string, string> {
  if (!value) return {};
  try {
    return sanitizeBackgroundSystemPromptByModel(JSON.parse(value));
  } catch {
    return {};
  }
}

/**
 * 按 updated_at 升序比较角色行：优先按解析后的 UTC 毫秒时间戳（兼容 SQLite
 * datetime('now') 与 ISO 两种混存格式），无法解析的排在前面，同时间戳按 id 稳定排序。
 */
function compareCharacterRecency(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const tsA = parseStoredTimestamp(a.updated_at);
  const tsB = parseStoredTimestamp(b.updated_at);
  if (tsA !== null && tsB !== null && tsA !== tsB) return tsA - tsB;
  if (tsA === null && tsB !== null) return -1;
  if (tsA !== null && tsB === null) return 1;

  const rawA = typeof a.updated_at === 'string' ? a.updated_at : '';
  const rawB = typeof b.updated_at === 'string' ? b.updated_at : '';
  if (rawA !== rawB) return rawA < rawB ? -1 : 1;

  const idA = typeof a.id === 'string' ? a.id : '';
  const idB = typeof b.id === 'string' ? b.id : '';
  return idA < idB ? -1 : idA > idB ? 1 : 0;
}

/**
 * 从角色行旧列汇总「按模型最新非空提示词」（升级迁移与旧备份导入共用）。
 * 跳过空白提示词，避免较新角色上由历史模型切换残留的 `""` 占位抹掉旧角色已配置的有效提示词。
 */
export function collectLatestPromptsFromCharacterRows(
  rows: ReadonlyArray<Record<string, unknown>>,
): Record<TaskPromptKind, Record<string, string>> {
  const sorted = [...rows].sort(compareCharacterRecency);
  const picked: Record<TaskPromptKind, Map<string, string>> = {
    background: new Map(),
    image_prompt: new Map(),
  };

  for (const row of sorted) {
    for (const kind of TASK_PROMPT_KINDS) {
      const raw = row[LEGACY_CHARACTER_COLUMN[kind]];
      let parsed: unknown = raw;
      if (typeof raw === 'string') {
        try {
          parsed = JSON.parse(raw);
        } catch {
          continue;
        }
      }
      if (!isPlainObject(parsed)) continue;
      const sanitized = sanitizeBackgroundSystemPromptByModel(parsed);
      const target = picked[kind];
      for (const [model, prompt] of Object.entries(sanitized)) {
        if (!prompt.trim()) continue;
        target.set(model, prompt);
      }
    }
  }

  return {
    background: sanitizeBackgroundSystemPromptByModel(Object.fromEntries(picked.background)),
    image_prompt: sanitizeBackgroundSystemPromptByModel(Object.fromEntries(picked.image_prompt)),
  };
}

/** 读取某一类任务的全量「模型 → 系统提示词」映射。settings 表缺失时按空处理。 */
export function loadTaskModelPrompts(
  db: Database.Database,
  kind: TaskPromptKind,
): Record<string, string> {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(TASK_MODEL_PROMPT_SETTING_KEY[kind]) as
      | { value: string }
      | undefined;
    return parseStoredMap(row?.value);
  } catch {
    return {};
  }
}

/** 读取两套全局提示词。 */
export function loadAllTaskModelPrompts(
  db: Database.Database,
): Record<TaskPromptKind, Record<string, string>> {
  return {
    background: loadTaskModelPrompts(db, 'background'),
    image_prompt: loadTaskModelPrompts(db, 'image_prompt'),
  };
}

/** 整体覆盖某一类的全局映射（迁移/导入用），返回清洗后落库的映射。 */
export function replaceTaskModelPrompts(
  db: Database.Database,
  kind: TaskPromptKind,
  map: Record<string, string>,
): Record<string, string> {
  const sanitized = sanitizeBackgroundSystemPromptByModel(map);
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(TASK_MODEL_PROMPT_SETTING_KEY[kind], JSON.stringify(sanitized));
  return sanitized;
}

/**
 * 写入单条全局提示词，返回写入后的该类别全量映射。
 * 传入空字符串时删除该模型条目（与缺失键语义等价），避免清空后的模型长期占用配额槽位。
 */
export function setTaskModelPrompt(
  db: Database.Database,
  kind: TaskPromptKind,
  model: string,
  prompt: string,
): Record<string, string> {
  const key = model.trim();
  const current = loadTaskModelPrompts(db, kind);
  if (!key || key.length > MAX_TASK_MODEL_NAME || isReservedPromptModelKey(key)) return current;

  if (prompt === '') {
    if (!Object.hasOwn(current, key)) return current;
    const next = { ...current };
    delete next[key];
    return replaceTaskModelPrompts(db, kind, next);
  }

  if (Object.hasOwn(current, key) && current[key] === prompt) return current;
  return replaceTaskModelPrompts(db, kind, { ...current, [key]: prompt });
}

/**
 * 导入备份时合并全局提示词（只补本地缺失或为空的模型，不覆盖本地已有非空配置）。
 * - 备份显式带有 `task_model_prompts` 对象时只读该字段，绝不回读角色旧列（避免复活已清空的死数据）。
 * - 不含该字段的旧备份，按角色 updated_at 从旧列汇总最新非空提示词并补入缺失键。
 */
export function mergeImportedTaskModelPrompts(db: Database.Database, payload: unknown): void {
  if (!isPlainObject(payload)) return;
  const hasExplicit = Object.hasOwn(payload, 'task_model_prompts') && isPlainObject(payload.task_model_prompts);

  let incomingByKind: Record<TaskPromptKind, Record<string, string>>;
  if (hasExplicit) {
    const incomingRecord = payload.task_model_prompts as Record<string, unknown>;
    incomingByKind = {
      background: sanitizeBackgroundSystemPromptByModel(incomingRecord.background),
      image_prompt: sanitizeBackgroundSystemPromptByModel(incomingRecord.image_prompt),
    };
  } else {
    const legacyRows: Record<string, unknown>[] = [];
    const pushRows = (value: unknown) => {
      if (Array.isArray(value)) {
        for (const item of value) if (isPlainObject(item)) legacyRows.push(item);
      } else if (isPlainObject(value)) {
        legacyRows.push(value);
      }
    };
    pushRows(payload.characters);
    pushRows(payload.character);
    if (legacyRows.length === 0) return;
    incomingByKind = collectLatestPromptsFromCharacterRows(legacyRows);
  }

  for (const kind of TASK_PROMPT_KINDS) {
    const current = loadTaskModelPrompts(db, kind);
    const next: Record<string, string> = { ...current };
    let changed = false;

    for (const [model, prompt] of Object.entries(incomingByKind[kind])) {
      if (!prompt.trim()) continue;
      if (Object.hasOwn(next, model) && next[model].trim()) continue;
      next[model] = prompt;
      changed = true;
    }

    if (changed) {
      replaceTaskModelPrompts(db, kind, next);
    }
  }
}
