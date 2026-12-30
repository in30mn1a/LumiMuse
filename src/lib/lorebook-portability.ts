/**
 * SillyTavern World Info / Character Book（V2 & V3）导入导出转换层。
 *
 * 支持：
 *  - SillyTavern V2 / V3 角色卡内嵌 `data.character_book`（entries 为数组或对象字典）
 *  - 独立 SillyTavern World Info JSON 文件导入与导出（entries 为数字键对象 `{ "0": {...} }`）
 */

import type { Database } from 'better-sqlite3';
import { getDb } from '@/lib/db';
import {
  createLorebook,
  createLorebookEntry,
  getLorebook,
  listLorebookEntries,
  type LorebookEntryInput,
} from '@/lib/lorebooks';
import { HARD_MAX_RECURSION_DEPTH, validateLorebookRegex } from '@/lib/lorebooks-engine';
import type {
  Lorebook,
  LorebookEntryRole,
  LorebookPosition,
  LorebookSelectiveLogic,
} from '@/types';

export interface ParsedLorebookDraft {
  name: string;
  description: string;
  scan_depth: number;
  token_budget: number;
  recursive_scanning: boolean;
  max_recursion_depth: number;
  case_sensitive: boolean;
  match_whole_words: boolean;
  entries: LorebookEntryInput[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 1) return true;
  if (value === 0) return false;
  return undefined;
}

function parseKeyList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === 'string')
      .map(s => s.trim())
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    return value.split(',').map(s => s.trim()).filter(Boolean);
  }
  return [];
}

function mapSelectiveLogic(value: unknown): LorebookSelectiveLogic {
  if (value === 0 || value === 'and_any' || value === 'AND_ANY') return 'and_any';
  if (value === 1 || value === 'not_all' || value === 'NOT_ALL') return 'not_all';
  if (value === 2 || value === 'not_any' || value === 'NOT_ANY') return 'not_any';
  if (value === 3 || value === 'and_all' || value === 'AND_ALL') return 'and_all';
  return 'and_any';
}

function mapPosition(rawEntry: Record<string, unknown>, ext?: Record<string, unknown>): LorebookPosition {
  const extPos = ext?.position;
  const pos = rawEntry.position;

  // SillyTavern V2/V3 卡片里 `extensions.position` 优先保留数字位置（0=before_char, 1=after_char, 4=in_chat）
  const candidates = [extPos, pos];
  for (const candidate of candidates) {
    if (candidate === 4 || candidate === 'in_chat' || candidate === 'at_depth') return 'in_chat';
    if (candidate === 1 || candidate === 'after_char') return 'after_char';
    if (candidate === 0 || candidate === 'before_char') return 'before_char';
  }
  return 'before_char';
}

function mapRole(value: unknown): LorebookEntryRole {
  if (value === 1 || value === 'user') return 'user';
  if (value === 2 || value === 'assistant') return 'assistant';
  return 'system';
}

function extractRawEntries(entriesField: unknown): Record<string, unknown>[] {
  if (Array.isArray(entriesField)) {
    return entriesField.filter((item): item is Record<string, unknown> => asRecord(item) !== undefined);
  }
  const obj = asRecord(entriesField);
  if (!obj) return [];
  return Object.keys(obj)
    .sort((a, b) => {
      const na = Number(a);
      const nb = Number(b);
      if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .map(key => asRecord(obj[key]))
    .filter((item): item is Record<string, unknown> => item !== undefined);
}

/**
 * 解析 SillyTavern `character_book`（V2/V3）或独立 World Info JSON 对象。
 * 返回标准化的 `ParsedLorebookDraft`；如果对象不包含有效的 entries 结构则返回 null。
 */
export function parseSillyTavernWorldInfo(
  raw: unknown,
  fallbackName = 'Imported Lorebook',
): ParsedLorebookDraft | null {
  const root = asRecord(raw);
  if (!root) return null;

  // 允许传入完整 V2/V3 角色卡或直接传入 character_book / World Info JSON
  const book = asRecord(asRecord(root.data)?.character_book) ?? asRecord(root.character_book) ?? root;
  if (!Object.hasOwn(book, 'entries')) return null;

  const rawEntries = extractRawEntries(book.entries);
  const name = asString(book.name).trim() || fallbackName.trim() || 'Imported Lorebook';
  const description = asString(book.description);
  const scanDepth = Math.max(0, Math.min(100, Math.floor(asNumber(book.scan_depth) ?? 4)));
  const tokenBudget = Math.max(0, Math.min(1_000_000, Math.floor(asNumber(book.token_budget) ?? 2048)));
  const recursiveScanning = asBoolean(book.recursive_scanning) ?? false;
  const maxRecursionDepth = Math.max(
    0,
    Math.min(HARD_MAX_RECURSION_DEPTH, Math.floor(asNumber(book.max_recursion_depth) ?? 2)),
  );
  const bookCaseSensitive = asBoolean(book.case_sensitive ?? book.caseSensitive) ?? false;
  const bookMatchWholeWords = asBoolean(book.match_whole_words ?? book.matchWholeWords) ?? false;

  const entries: LorebookEntryInput[] = rawEntries.map((entry, index) => {
    const ext = asRecord(entry.extensions);
    const keys = parseKeyList(entry.keys ?? entry.key);
    const secondaryKeys = parseKeyList(entry.secondary_keys ?? entry.keysecondary);
    const selective = asBoolean(entry.selective) ?? (secondaryKeys.length > 0);
    const selectiveLogic = mapSelectiveLogic(
      entry.selective_logic ?? entry.selectiveLogic ?? ext?.selectiveLogic,
    );
    const constant = asBoolean(entry.constant) ?? false;
    // SillyTavern World Info JSON 用 `disable: true` 表示禁用；V2/V3 character_book 用 `enabled: true/false`
    const explicitEnabled = asBoolean(entry.enabled);
    const explicitDisable = asBoolean(entry.disable);
    const enabled = explicitEnabled !== undefined
      ? explicitEnabled
      : (explicitDisable !== undefined ? !explicitDisable : true);

    const rawUseRegex = asBoolean(entry.use_regex ?? entry.useRegex) ?? false;
    // 如果导入的正则条目标记为 use_regex，但包含非法或不安全正则，降级为纯文本关键词以免整本导入失败
    const allRegexValid = rawUseRegex && [...keys, ...secondaryKeys].every(k => validateLorebookRegex(k).ok);
    const useRegex = rawUseRegex && allRegexValid;

    const caseSensitive = asBoolean(entry.case_sensitive ?? entry.caseSensitive ?? ext?.case_sensitive);
    const matchWholeWords = asBoolean(entry.match_whole_words ?? entry.matchWholeWords ?? ext?.match_whole_words);
    const position = mapPosition(entry, ext);
    const depth = Math.max(0, Math.min(1000, Math.floor(asNumber(entry.depth ?? ext?.depth) ?? 4)));
    const role = mapRole(entry.role ?? ext?.role);
    const priority = Math.max(
      -100_000,
      Math.min(
        100_000,
        Math.floor(asNumber(entry.priority ?? entry.insertion_order ?? entry.order) ?? 100),
      ),
    );
    const excludeRecursion = asBoolean(
      entry.exclude_recursion ?? entry.excludeRecursion ?? ext?.exclude_recursion,
    ) ?? false;
    const preventRecursion = asBoolean(
      entry.prevent_recursion ?? entry.preventRecursion ?? ext?.prevent_recursion,
    ) ?? false;

    const entryName = asString(entry.comment).trim()
      || asString(entry.name).trim()
      || keys[0]
      || `Entry ${index + 1}`;

    return {
      name: entryName,
      content: asString(entry.content),
      keys,
      secondary_keys: secondaryKeys,
      selective,
      selective_logic: selectiveLogic,
      constant,
      enabled,
      use_regex: useRegex,
      case_sensitive: caseSensitive ?? null,
      match_whole_words: matchWholeWords ?? null,
      position,
      depth,
      role,
      priority,
      exclude_recursion: excludeRecursion,
      prevent_recursion: preventRecursion,
      sort_order: index * 10,
    };
  });

  return {
    name,
    description,
    scan_depth: scanDepth,
    token_budget: tokenBudget,
    recursive_scanning: recursiveScanning,
    max_recursion_depth: maxRecursionDepth,
    case_sensitive: bookCaseSensitive,
    match_whole_words: bookMatchWholeWords,
    entries,
  };
}

/**
 * 在单个数据库事务中写入解析后的世界书及其全部条目。
 */
export function persistParsedLorebook(
  draft: ParsedLorebookDraft,
  db: Database = getDb(),
  options?: { characterId?: string },
): { lorebook: Lorebook & { character_ids: string[] }; entryCount: number } {
  let createdBook!: Lorebook & { character_ids: string[] };
  const run = db.transaction(() => {
    createdBook = createLorebook({
      name: draft.name,
      description: draft.description,
      enabled: true,
      scan_depth: draft.scan_depth,
      token_budget: draft.token_budget,
      recursive_scanning: draft.recursive_scanning,
      max_recursion_depth: draft.max_recursion_depth,
      case_sensitive: draft.case_sensitive,
      match_whole_words: draft.match_whole_words,
      ...(options?.characterId ? { character_ids: [options.characterId] } : {}),
    }, db);

    for (const entry of draft.entries) {
      createLorebookEntry(createdBook.id, entry, db);
    }
  });
  run();
  return { lorebook: getLorebook(createdBook.id, db)!, entryCount: draft.entries.length };
}

/**
 * 导入独立 SillyTavern World Info JSON 字符串。
 */
export function importSillyTavernWorldInfo(
  jsonText: string,
  fallbackName?: string,
  db: Database = getDb(),
): { lorebook: Lorebook & { character_ids: string[] }; entryCount: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('Invalid JSON format');
  }

  const draft = parseSillyTavernWorldInfo(parsed, fallbackName || 'Imported Lorebook');
  if (!draft) {
    throw new Error('Invalid SillyTavern World Info format: missing entries');
  }
  if (fallbackName && fallbackName.trim() && !asString(asRecord(parsed)?.name).trim()) {
    draft.name = fallbackName.trim();
  }
  return persistParsedLorebook(draft, db);
}

const SELECTIVE_LOGIC_TO_ST: Record<LorebookSelectiveLogic, number> = {
  and_any: 0,
  not_all: 1,
  not_any: 2,
  and_all: 3,
};

const POSITION_TO_ST: Record<LorebookPosition, number> = {
  before_char: 0,
  after_char: 1,
  in_chat: 4,
};

const ROLE_TO_ST: Record<LorebookEntryRole, number> = {
  system: 0,
  user: 1,
  assistant: 2,
};

/**
 * 导出为 SillyTavern World Info 兼容 JSON 对象。
 */
export function exportSillyTavernWorldInfo(lorebookId: string, db: Database = getDb()) {
  const book = getLorebook(lorebookId, db);
  if (!book) return null;
  const entries = listLorebookEntries(lorebookId, db);

  const stEntries: Record<string, Record<string, unknown>> = {};
  entries.forEach((entry, index) => {
    stEntries[String(index)] = {
      uid: index,
      key: entry.keys,
      keysecondary: entry.secondary_keys,
      comment: entry.name,
      content: entry.content,
      constant: entry.constant,
      selective: entry.selective,
      selectiveLogic: SELECTIVE_LOGIC_TO_ST[entry.selective_logic],
      order: entry.priority,
      position: POSITION_TO_ST[entry.position],
      depth: entry.depth,
      role: ROLE_TO_ST[entry.role],
      disable: !entry.enabled,
      use_regex: entry.use_regex,
      caseSensitive: entry.case_sensitive,
      matchWholeWords: entry.match_whole_words,
      excludeRecursion: entry.exclude_recursion,
      preventRecursion: entry.prevent_recursion,
      extensions: {
        position: POSITION_TO_ST[entry.position],
        depth: entry.depth,
        role: ROLE_TO_ST[entry.role],
        selectiveLogic: SELECTIVE_LOGIC_TO_ST[entry.selective_logic],
        case_sensitive: entry.case_sensitive,
        match_whole_words: entry.match_whole_words,
        exclude_recursion: entry.exclude_recursion,
        prevent_recursion: entry.prevent_recursion,
      },
    };
  });

  return {
    name: book.name,
    description: book.description,
    scan_depth: book.scan_depth,
    token_budget: book.token_budget,
    recursive_scanning: book.recursive_scanning,
    max_recursion_depth: book.max_recursion_depth,
    case_sensitive: book.case_sensitive,
    match_whole_words: book.match_whole_words,
    entries: stEntries,
  };
}
