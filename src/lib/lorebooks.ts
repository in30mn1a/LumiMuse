/**
 * 世界书（Lorebooks / World Info）数据访问层。
 *
 * 表结构：
 *  - lorebooks：独立世界书实体及扫描/预算/递归配置
 *  - lorebook_entries：条目（关键词、正则、位置、优先级、常驻等）
 *  - character_lorebook_bindings：角色 ↔ 世界书多对多绑定
 */

import * as crypto from 'crypto';
import type { Database } from 'better-sqlite3';
import { getDb } from '@/lib/db';
import {
  HARD_MAX_RECURSION_DEPTH,
  validateLorebookRegex,
  type ActiveLorebookBundle,
} from '@/lib/lorebooks-engine';
import {
  LOREBOOK_ENTRY_ROLES,
  LOREBOOK_POSITIONS,
  LOREBOOK_SELECTIVE_LOGICS,
  type Lorebook,
  type LorebookEntry,
  type LorebookEntryRole,
  type LorebookPosition,
  type LorebookSelectiveLogic,
  type LorebookWithCounts,
} from '@/types';

function genId(): string {
  return crypto.randomUUID();
}

function nowIso(): string {
  return new Date().toISOString();
}

function parseJsonStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string').map(s => s.trim()).filter(Boolean);
  }
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string').map(s => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function normalizePosition(value: unknown): LorebookPosition {
  return typeof value === 'string' && (LOREBOOK_POSITIONS as readonly string[]).includes(value)
    ? value as LorebookPosition
    : 'before_char';
}

function normalizeSelectiveLogic(value: unknown): LorebookSelectiveLogic {
  return typeof value === 'string' && (LOREBOOK_SELECTIVE_LOGICS as readonly string[]).includes(value)
    ? value as LorebookSelectiveLogic
    : 'and_any';
}

function normalizeRole(value: unknown): LorebookEntryRole {
  return typeof value === 'string' && (LOREBOOK_ENTRY_ROLES as readonly string[]).includes(value)
    ? value as LorebookEntryRole
    : 'system';
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(min, Math.min(max, n));
}

export function rowToLorebook(row: Record<string, unknown>): Lorebook {
  return {
    id: String(row.id),
    name: String(row.name ?? ''),
    description: typeof row.description === 'string' ? row.description : '',
    enabled: Number(row.enabled) === 1,
    scan_depth: clampInt(row.scan_depth, 4, 0, 100),
    token_budget: clampInt(row.token_budget, 2048, 0, 1_000_000),
    recursive_scanning: Number(row.recursive_scanning) === 1,
    max_recursion_depth: clampInt(row.max_recursion_depth, 2, 0, HARD_MAX_RECURSION_DEPTH),
    case_sensitive: Number(row.case_sensitive) === 1,
    match_whole_words: Number(row.match_whole_words) === 1,
    created_at: String(row.created_at ?? ''),
    updated_at: String(row.updated_at ?? ''),
  };
}

export function rowToLorebookEntry(row: Record<string, unknown>): LorebookEntry {
  const caseSensitive = row.case_sensitive === null || row.case_sensitive === undefined
    ? null
    : Number(row.case_sensitive) === 1;
  const matchWholeWords = row.match_whole_words === null || row.match_whole_words === undefined
    ? null
    : Number(row.match_whole_words) === 1;
  return {
    id: String(row.id),
    lorebook_id: String(row.lorebook_id),
    name: typeof row.name === 'string' ? row.name : '',
    content: typeof row.content === 'string' ? row.content : '',
    keys: parseJsonStringArray(row.keys),
    secondary_keys: parseJsonStringArray(row.secondary_keys),
    selective: Number(row.selective) === 1,
    selective_logic: normalizeSelectiveLogic(row.selective_logic),
    constant: Number(row.constant) === 1,
    enabled: Number(row.enabled) === 1,
    use_regex: Number(row.use_regex) === 1,
    case_sensitive: caseSensitive,
    match_whole_words: matchWholeWords,
    position: normalizePosition(row.position),
    depth: clampInt(row.depth, 4, 0, 1000),
    role: normalizeRole(row.role),
    priority: clampInt(row.priority, 100, -100_000, 100_000),
    exclude_recursion: Number(row.exclude_recursion) === 1,
    prevent_recursion: Number(row.prevent_recursion) === 1,
    sort_order: clampInt(row.sort_order, 0, -1_000_000, 1_000_000),
    created_at: String(row.created_at ?? ''),
    updated_at: String(row.updated_at ?? ''),
  };
}

export function listLorebooksWithCounts(db: Database = getDb()): LorebookWithCounts[] {
  const rows = db.prepare(`
    SELECT
      l.*,
      COUNT(e.id) AS entry_count,
      COALESCE(SUM(CASE WHEN e.enabled = 1 THEN 1 ELSE 0 END), 0) AS enabled_count
    FROM lorebooks l
    LEFT JOIN lorebook_entries e ON e.lorebook_id = l.id
    GROUP BY l.id
    ORDER BY l.created_at ASC, l.id ASC
  `).all() as Array<Record<string, unknown>>;

  const bindingRows = db.prepare(`
    SELECT lorebook_id, character_id
    FROM character_lorebook_bindings
    ORDER BY sort_order ASC, character_id ASC
  `).all() as Array<{ lorebook_id: string; character_id: string }>;

  const charsByBook = new Map<string, string[]>();
  for (const row of bindingRows) {
    const list = charsByBook.get(row.lorebook_id);
    if (list) list.push(row.character_id);
    else charsByBook.set(row.lorebook_id, [row.character_id]);
  }

  return rows.map(row => ({
    ...rowToLorebook(row),
    entry_count: Number(row.entry_count ?? 0),
    enabled_count: Number(row.enabled_count ?? 0),
    character_ids: charsByBook.get(String(row.id)) ?? [],
  }));
}

export function getLorebook(id: string, db: Database = getDb()): (Lorebook & { character_ids: string[] }) | null {
  const row = db.prepare('SELECT * FROM lorebooks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!row) return null;
  const charRows = db.prepare(`
    SELECT character_id FROM character_lorebook_bindings
    WHERE lorebook_id = ?
    ORDER BY sort_order ASC, character_id ASC
  `).all(id) as Array<{ character_id: string }>;
  return {
    ...rowToLorebook(row),
    character_ids: charRows.map(r => r.character_id),
  };
}

export interface CreateLorebookInput {
  name: string;
  description?: string;
  enabled?: boolean;
  scan_depth?: number;
  token_budget?: number;
  recursive_scanning?: boolean;
  max_recursion_depth?: number;
  case_sensitive?: boolean;
  match_whole_words?: boolean;
  character_ids?: string[];
}

export function createLorebook(input: CreateLorebookInput, db: Database = getDb()): Lorebook & { character_ids: string[] } {
  const id = genId();
  const now = nowIso();
  const run = db.transaction(() => {
    db.prepare(`
      INSERT INTO lorebooks (
        id, name, description, enabled, scan_depth, token_budget,
        recursive_scanning, max_recursion_depth, case_sensitive, match_whole_words,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.name.trim(),
      input.description ?? '',
      input.enabled === false ? 0 : 1,
      clampInt(input.scan_depth, 4, 0, 100),
      clampInt(input.token_budget, 2048, 0, 1_000_000),
      input.recursive_scanning ? 1 : 0,
      clampInt(input.max_recursion_depth, 2, 0, HARD_MAX_RECURSION_DEPTH),
      input.case_sensitive ? 1 : 0,
      input.match_whole_words ? 1 : 0,
      now,
      now,
    );

    if (input.character_ids && input.character_ids.length > 0) {
      replaceLorebookCharacterBindings(id, input.character_ids, db);
    }
  });
  run();
  return getLorebook(id, db)!;
}

export interface UpdateLorebookInput {
  name?: string;
  description?: string;
  enabled?: boolean;
  scan_depth?: number;
  token_budget?: number;
  recursive_scanning?: boolean;
  max_recursion_depth?: number;
  case_sensitive?: boolean;
  match_whole_words?: boolean;
  character_ids?: string[];
}

export function updateLorebook(
  id: string,
  input: UpdateLorebookInput,
  db: Database = getDb(),
): (Lorebook & { character_ids: string[] }) | null {
  const existing = getLorebook(id, db);
  if (!existing) return null;

  const now = nowIso();
  const run = db.transaction(() => {
    db.prepare(`
      UPDATE lorebooks SET
        name = ?,
        description = ?,
        enabled = ?,
        scan_depth = ?,
        token_budget = ?,
        recursive_scanning = ?,
        max_recursion_depth = ?,
        case_sensitive = ?,
        match_whole_words = ?,
        updated_at = ?
      WHERE id = ?
    `).run(
      input.name !== undefined ? input.name.trim() : existing.name,
      input.description !== undefined ? input.description : existing.description,
      (input.enabled !== undefined ? input.enabled : existing.enabled) ? 1 : 0,
      input.scan_depth !== undefined ? clampInt(input.scan_depth, 4, 0, 100) : existing.scan_depth,
      input.token_budget !== undefined ? clampInt(input.token_budget, 2048, 0, 1_000_000) : existing.token_budget,
      (input.recursive_scanning !== undefined ? input.recursive_scanning : existing.recursive_scanning) ? 1 : 0,
      input.max_recursion_depth !== undefined
        ? clampInt(input.max_recursion_depth, 2, 0, HARD_MAX_RECURSION_DEPTH)
        : existing.max_recursion_depth,
      (input.case_sensitive !== undefined ? input.case_sensitive : existing.case_sensitive) ? 1 : 0,
      (input.match_whole_words !== undefined ? input.match_whole_words : existing.match_whole_words) ? 1 : 0,
      now,
      id,
    );

    if (input.character_ids !== undefined) {
      replaceLorebookCharacterBindings(id, input.character_ids, db);
    }
  });
  run();
  return getLorebook(id, db);
}

export function deleteLorebook(id: string, db: Database = getDb()): boolean {
  const result = db.prepare('DELETE FROM lorebooks WHERE id = ?').run(id);
  return result.changes > 0;
}

export function listLorebookEntries(lorebookId: string, db: Database = getDb()): LorebookEntry[] {
  const rows = db.prepare(`
    SELECT * FROM lorebook_entries
    WHERE lorebook_id = ?
    ORDER BY sort_order ASC, created_at ASC, id ASC
  `).all(lorebookId) as Record<string, unknown>[];
  return rows.map(rowToLorebookEntry);
}

export function getLorebookEntry(entryId: string, db: Database = getDb()): LorebookEntry | null {
  const row = db.prepare('SELECT * FROM lorebook_entries WHERE id = ?').get(entryId) as Record<string, unknown> | undefined;
  return row ? rowToLorebookEntry(row) : null;
}

export interface LorebookEntryInput {
  name?: string;
  content?: string;
  keys?: string[];
  secondary_keys?: string[];
  selective?: boolean;
  selective_logic?: LorebookSelectiveLogic;
  constant?: boolean;
  enabled?: boolean;
  use_regex?: boolean;
  case_sensitive?: boolean | null;
  match_whole_words?: boolean | null;
  position?: LorebookPosition;
  depth?: number;
  role?: LorebookEntryRole;
  priority?: number;
  exclude_recursion?: boolean;
  prevent_recursion?: boolean;
  sort_order?: number;
}

function assertEntryRegexSafety(useRegex: boolean, keys: string[], secondaryKeys: string[]): void {
  if (!useRegex) return;
  for (const key of [...keys, ...secondaryKeys]) {
    if (!key.trim()) continue;
    const res = validateLorebookRegex(key);
    if (!res.ok) {
      throw new Error(`Invalid or unsafe regex "${key}": ${res.error}`);
    }
  }
}

export function createLorebookEntry(
  lorebookId: string,
  input: LorebookEntryInput,
  db: Database = getDb(),
): LorebookEntry {
  const keys = (input.keys ?? []).map(k => k.trim()).filter(Boolean);
  const secondaryKeys = (input.secondary_keys ?? []).map(k => k.trim()).filter(Boolean);
  const useRegex = Boolean(input.use_regex);
  assertEntryRegexSafety(useRegex, keys, secondaryKeys);

  const id = genId();
  const now = nowIso();
  const maxOrderRow = db.prepare(
    'SELECT MAX(sort_order) AS max_order FROM lorebook_entries WHERE lorebook_id = ?',
  ).get(lorebookId) as { max_order: number | null } | undefined;
  const sortOrder = input.sort_order !== undefined
    ? clampInt(input.sort_order, 0, -1_000_000, 1_000_000)
    : ((maxOrderRow?.max_order ?? -10) + 10);

  db.prepare(`
    INSERT INTO lorebook_entries (
      id, lorebook_id, name, content, keys, secondary_keys,
      selective, selective_logic, constant, enabled, use_regex,
      case_sensitive, match_whole_words, position, depth, role,
      priority, exclude_recursion, prevent_recursion, sort_order,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    lorebookId,
    input.name ?? '',
    input.content ?? '',
    JSON.stringify(keys),
    JSON.stringify(secondaryKeys),
    input.selective ? 1 : 0,
    normalizeSelectiveLogic(input.selective_logic),
    input.constant ? 1 : 0,
    input.enabled === false ? 0 : 1,
    useRegex ? 1 : 0,
    input.case_sensitive === null || input.case_sensitive === undefined ? null : (input.case_sensitive ? 1 : 0),
    input.match_whole_words === null || input.match_whole_words === undefined ? null : (input.match_whole_words ? 1 : 0),
    normalizePosition(input.position),
    clampInt(input.depth, 4, 0, 1000),
    normalizeRole(input.role),
    clampInt(input.priority, 100, -100_000, 100_000),
    input.exclude_recursion ? 1 : 0,
    input.prevent_recursion ? 1 : 0,
    sortOrder,
    now,
    now,
  );
  db.prepare('UPDATE lorebooks SET updated_at = ? WHERE id = ?').run(now, lorebookId);
  return getLorebookEntry(id, db)!;
}

export function updateLorebookEntry(
  entryId: string,
  input: LorebookEntryInput,
  db: Database = getDb(),
): LorebookEntry | null {
  const existing = getLorebookEntry(entryId, db);
  if (!existing) return null;

  const keys = input.keys !== undefined ? input.keys.map(k => k.trim()).filter(Boolean) : existing.keys;
  const secondaryKeys = input.secondary_keys !== undefined
    ? input.secondary_keys.map(k => k.trim()).filter(Boolean)
    : existing.secondary_keys;
  const useRegex = input.use_regex !== undefined ? input.use_regex : existing.use_regex;
  assertEntryRegexSafety(useRegex, keys, secondaryKeys);

  const now = nowIso();
  const caseSensitive = input.case_sensitive !== undefined ? input.case_sensitive : existing.case_sensitive;
  const matchWholeWords = input.match_whole_words !== undefined ? input.match_whole_words : existing.match_whole_words;

  db.prepare(`
    UPDATE lorebook_entries SET
      name = ?,
      content = ?,
      keys = ?,
      secondary_keys = ?,
      selective = ?,
      selective_logic = ?,
      constant = ?,
      enabled = ?,
      use_regex = ?,
      case_sensitive = ?,
      match_whole_words = ?,
      position = ?,
      depth = ?,
      role = ?,
      priority = ?,
      exclude_recursion = ?,
      prevent_recursion = ?,
      sort_order = ?,
      updated_at = ?
    WHERE id = ?
  `).run(
    input.name !== undefined ? input.name : existing.name,
    input.content !== undefined ? input.content : existing.content,
    JSON.stringify(keys),
    JSON.stringify(secondaryKeys),
    (input.selective !== undefined ? input.selective : existing.selective) ? 1 : 0,
    input.selective_logic !== undefined ? normalizeSelectiveLogic(input.selective_logic) : existing.selective_logic,
    (input.constant !== undefined ? input.constant : existing.constant) ? 1 : 0,
    (input.enabled !== undefined ? input.enabled : existing.enabled) ? 1 : 0,
    useRegex ? 1 : 0,
    caseSensitive === null ? null : (caseSensitive ? 1 : 0),
    matchWholeWords === null ? null : (matchWholeWords ? 1 : 0),
    input.position !== undefined ? normalizePosition(input.position) : existing.position,
    input.depth !== undefined ? clampInt(input.depth, 4, 0, 1000) : existing.depth,
    input.role !== undefined ? normalizeRole(input.role) : existing.role,
    input.priority !== undefined ? clampInt(input.priority, 100, -100_000, 100_000) : existing.priority,
    (input.exclude_recursion !== undefined ? input.exclude_recursion : existing.exclude_recursion) ? 1 : 0,
    (input.prevent_recursion !== undefined ? input.prevent_recursion : existing.prevent_recursion) ? 1 : 0,
    input.sort_order !== undefined ? clampInt(input.sort_order, 0, -1_000_000, 1_000_000) : existing.sort_order,
    now,
    entryId,
  );
  db.prepare('UPDATE lorebooks SET updated_at = ? WHERE id = ?').run(now, existing.lorebook_id);
  return getLorebookEntry(entryId, db);
}

export function deleteLorebookEntry(entryId: string, db: Database = getDb()): boolean {
  const existing = getLorebookEntry(entryId, db);
  if (!existing) return false;
  const result = db.prepare('DELETE FROM lorebook_entries WHERE id = ?').run(entryId);
  if (result.changes > 0) {
    db.prepare('UPDATE lorebooks SET updated_at = ? WHERE id = ?').run(nowIso(), existing.lorebook_id);
  }
  return result.changes > 0;
}

export function getCharacterLorebookIds(characterId: string, db: Database = getDb()): string[] {
  if (!db.open) return [];
  try {
    const rows = db.prepare(`
      SELECT lorebook_id
      FROM character_lorebook_bindings
      WHERE character_id = ?
      ORDER BY sort_order ASC, lorebook_id ASC
    `).all(characterId) as Array<{ lorebook_id: string }>;
    return rows.map(r => r.lorebook_id);
  } catch (err) {
    if (err instanceof Error && /no such table/i.test(err.message)) return [];
    throw err;
  }
}

export function findMissingLorebookId(lorebookIds: string[], db: Database = getDb()): string | null {
  const find = db.prepare('SELECT 1 FROM lorebooks WHERE id = ?');
  for (const id of lorebookIds) {
    if (!find.get(id)) return id;
  }
  return null;
}

export function replaceCharacterLorebookBindings(
  characterId: string,
  lorebookIds: string[],
  db: Database = getDb(),
): void {
  const uniqueIds = Array.from(new Set(lorebookIds.map(id => id.trim()).filter(Boolean)));
  const now = nowIso();
  const run = db.transaction(() => {
    db.prepare('DELETE FROM character_lorebook_bindings WHERE character_id = ?').run(characterId);
    const insert = db.prepare(`
      INSERT INTO character_lorebook_bindings (character_id, lorebook_id, sort_order, created_at)
      VALUES (?, ?, ?, ?)
    `);
    uniqueIds.forEach((lorebookId, index) => {
      insert.run(characterId, lorebookId, index * 10, now);
    });
  });
  run();
}

export function replaceLorebookCharacterBindings(
  lorebookId: string,
  characterIds: string[],
  db: Database = getDb(),
): void {
  const uniqueIds = Array.from(new Set(characterIds.map(id => id.trim()).filter(Boolean)));
  const now = nowIso();
  const findChar = db.prepare('SELECT 1 FROM characters WHERE id = ?');
  const maxOrderForChar = db.prepare(
    'SELECT MAX(sort_order) AS max_order FROM character_lorebook_bindings WHERE character_id = ?',
  );
  const run = db.transaction(() => {
    db.prepare('DELETE FROM character_lorebook_bindings WHERE lorebook_id = ?').run(lorebookId);
    const insert = db.prepare(`
      INSERT INTO character_lorebook_bindings (character_id, lorebook_id, sort_order, created_at)
      VALUES (?, ?, ?, ?)
    `);
    for (const characterId of uniqueIds) {
      if (!findChar.get(characterId)) continue;
      const maxRow = maxOrderForChar.get(characterId) as { max_order: number | null } | undefined;
      const nextOrder = (maxRow?.max_order ?? -10) + 10;
      insert.run(characterId, lorebookId, nextOrder, now);
    }
  });
  run();
}

export function attachCharacterLorebookIds<T extends { id: string }>(
  character: T,
  db: Database = getDb(),
): T & { lorebook_ids: string[] } {
  return {
    ...character,
    lorebook_ids: getCharacterLorebookIds(character.id, db),
  };
}

/**
 * 加载角色当前绑定的所有已启用世界书及其已启用条目。
 * 未绑定任何已启用世界书时返回空数组（供提示词组装走零开销快速路径）。
 */
export function loadActiveLorebooksForCharacter(
  characterId: string,
  db: Database = getDb(),
): ActiveLorebookBundle[] {
  if (!db.open) return [];
  let bookRows: Array<Record<string, unknown>>;
  try {
    bookRows = db.prepare(`
      SELECT l.*, b.sort_order AS binding_sort_order
      FROM character_lorebook_bindings b
      INNER JOIN lorebooks l ON l.id = b.lorebook_id
      WHERE b.character_id = ? AND l.enabled = 1
      ORDER BY b.sort_order ASC, l.created_at ASC, l.id ASC
    `).all(characterId) as Array<Record<string, unknown>>;
  } catch (err) {
    if (err instanceof Error && /no such table/i.test(err.message)) return [];
    throw err;
  }

  if (bookRows.length === 0) return [];

  const bookIds = bookRows.map(r => String(r.id));
  const placeholders = bookIds.map(() => '?').join(', ');
  const entryRows = db.prepare(`
    SELECT * FROM lorebook_entries
    WHERE lorebook_id IN (${placeholders}) AND enabled = 1
    ORDER BY sort_order ASC, created_at ASC, id ASC
  `).all(...bookIds) as Array<Record<string, unknown>>;

  const entriesByBook = new Map<string, LorebookEntry[]>();
  for (const row of entryRows) {
    const entry = rowToLorebookEntry(row);
    const list = entriesByBook.get(entry.lorebook_id);
    if (list) list.push(entry);
    else entriesByBook.set(entry.lorebook_id, [entry]);
  }

  return bookRows.map((row, index) => {
    const book = rowToLorebook(row);
    return {
      book,
      entries: entriesByBook.get(book.id) ?? [],
      sortOrder: typeof row.binding_sort_order === 'number' ? row.binding_sort_order : index * 10,
    };
  });
}
