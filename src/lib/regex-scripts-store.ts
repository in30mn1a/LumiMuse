import * as crypto from 'crypto';
import { getDb } from '@/lib/db';
import {
  convertSillyTavernRegexScript,
  normalizeRegexFlags,
  toSillyTavernRegexScript,
  validateRegexPattern,
} from '@/lib/regex-engine';
import type {
  RegexScript,
  RegexScriptPlacement,
  RegexScriptScope,
  SillyTavernRegexScript,
} from '@/types';

const VALID_PLACEMENTS = new Set<RegexScriptPlacement>([
  'user_input',
  'ai_output',
  'prompt_only',
  'display_only',
]);

function nowIso(): string {
  return new Date().toISOString();
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function parsePlacement(raw: unknown): RegexScriptPlacement[] {
  return parseJsonStringArray(raw).filter((p): p is RegexScriptPlacement =>
    VALID_PLACEMENTS.has(p as RegexScriptPlacement),
  );
}

function rowToRegexScript(row: Record<string, unknown>): RegexScript {
  const sub = Number(row.substitute_regex ?? 0);
  return {
    id: row.id as string,
    scope: row.scope as RegexScriptScope,
    target_id: (row.target_id as string | null) ?? null,
    name: row.name as string,
    find_regex: row.find_regex as string,
    regex_flags: typeof row.regex_flags === 'string' ? row.regex_flags : 'g',
    replace_string: typeof row.replace_string === 'string' ? row.replace_string : '',
    trim_strings: parseJsonStringArray(row.trim_strings),
    placement: parsePlacement(row.placement),
    enabled: Number(row.enabled) === 1,
    sort_order: Number(row.sort_order ?? 0),
    min_depth: row.min_depth === null || row.min_depth === undefined ? null : Number(row.min_depth),
    max_depth: row.max_depth === null || row.max_depth === undefined ? null : Number(row.max_depth),
    substitute_regex: sub === 1 ? 1 : sub === 2 ? 2 : 0,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };
}

function normalizeTargetId(scope: RegexScriptScope, targetId?: string | null): string | null {
  if (scope === 'global') return null;
  const trimmed = typeof targetId === 'string' ? targetId.trim() : '';
  if (!trimmed) {
    throw new Error(`target_id is required for ${scope} regex scripts`);
  }
  return trimmed;
}

export function listRegexScripts(filter?: {
  scope?: RegexScriptScope;
  targetId?: string | null;
}): RegexScript[] {
  const db = getDb();
  if (!filter?.scope) {
    const rows = db.prepare(
      `SELECT * FROM regex_scripts
       ORDER BY CASE scope WHEN 'global' THEN 0 WHEN 'preset' THEN 1 ELSE 2 END,
                sort_order ASC, created_at ASC, id ASC`,
    ).all() as Record<string, unknown>[];
    return rows.map(rowToRegexScript);
  }

  if (filter.scope === 'global') {
    const rows = db.prepare(
      `SELECT * FROM regex_scripts
       WHERE scope = 'global'
       ORDER BY sort_order ASC, created_at ASC, id ASC`,
    ).all() as Record<string, unknown>[];
    return rows.map(rowToRegexScript);
  }

  const targetId = normalizeTargetId(filter.scope, filter.targetId);
  const rows = db.prepare(
    `SELECT * FROM regex_scripts
     WHERE scope = ? AND target_id = ?
     ORDER BY sort_order ASC, created_at ASC, id ASC`,
  ).all(filter.scope, targetId) as Record<string, unknown>[];
  return rows.map(rowToRegexScript);
}

export function getRegexScript(id: string): RegexScript | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM regex_scripts WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? rowToRegexScript(row) : null;
}

export interface CreateRegexScriptInput {
  id?: string;
  scope: RegexScriptScope;
  target_id?: string | null;
  name: string;
  find_regex: string;
  regex_flags?: string;
  replace_string?: string;
  trim_strings?: string[];
  placement: RegexScriptPlacement[];
  enabled?: boolean;
  sort_order?: number;
  min_depth?: number | null;
  max_depth?: number | null;
  substitute_regex?: 0 | 1 | 2;
}

export function createRegexScript(input: CreateRegexScriptInput): RegexScript {
  const targetId = normalizeTargetId(input.scope, input.target_id);
  const validation = validateRegexPattern(input.find_regex, input.regex_flags ?? 'g');
  if (!validation.valid) {
    throw new Error(validation.error ?? 'Invalid regex pattern');
  }
  const normalizedFlags = validation.normalizedFlags ?? normalizeRegexFlags(input.regex_flags ?? 'g');
  const minDepth = input.min_depth ?? null;
  const maxDepth = input.max_depth ?? null;
  if (minDepth !== null && maxDepth !== null && minDepth > maxDepth) {
    throw new Error('min_depth cannot exceed max_depth');
  }

  const db = getDb();
  const id = input.id ?? crypto.randomUUID();
  const now = nowIso();
  const sortOrder = input.sort_order ?? (() => {
    const row = (input.scope === 'global'
      ? db.prepare(`SELECT COALESCE(MAX(sort_order), -10) AS max_order FROM regex_scripts WHERE scope = 'global'`).get()
      : db.prepare(`SELECT COALESCE(MAX(sort_order), -10) AS max_order FROM regex_scripts WHERE scope = ? AND target_id = ?`).get(input.scope, targetId)
    ) as { max_order: number };
    return (row?.max_order ?? -10) + 10;
  })();

  const placements = [...new Set(input.placement)];
  const trimStrings = input.trim_strings ?? [];
  const enabled = input.enabled ?? true;
  const substituteRegex: 0 | 1 | 2 = input.substitute_regex === 1 ? 1 : input.substitute_regex === 2 ? 2 : 0;

  db.prepare(`
    INSERT INTO regex_scripts (
      id, scope, target_id, name, find_regex, regex_flags, replace_string,
      trim_strings, placement, enabled, sort_order, min_depth, max_depth,
      substitute_regex, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.scope,
    targetId,
    input.name.trim() || 'Untitled Script',
    input.find_regex,
    normalizedFlags,
    input.replace_string ?? '',
    JSON.stringify(trimStrings),
    JSON.stringify(placements),
    enabled ? 1 : 0,
    sortOrder,
    minDepth,
    maxDepth,
    substituteRegex,
    now,
    now,
  );

  return getRegexScript(id)!;
}

export interface UpdateRegexScriptPatch {
  name?: string;
  find_regex?: string;
  regex_flags?: string;
  replace_string?: string;
  trim_strings?: string[];
  placement?: RegexScriptPlacement[];
  enabled?: boolean;
  sort_order?: number;
  min_depth?: number | null;
  max_depth?: number | null;
  substitute_regex?: 0 | 1 | 2;
}

export function updateRegexScript(id: string, patch: UpdateRegexScriptPatch): RegexScript | null {
  const existing = getRegexScript(id);
  if (!existing) return null;

  const nextPattern = patch.find_regex ?? existing.find_regex;
  const nextFlagsRaw = patch.regex_flags ?? existing.regex_flags;
  if (patch.find_regex !== undefined || patch.regex_flags !== undefined) {
    const validation = validateRegexPattern(nextPattern, nextFlagsRaw);
    if (!validation.valid) {
      throw new Error(validation.error ?? 'Invalid regex pattern');
    }
  }

  const nextMinDepth = patch.min_depth !== undefined ? patch.min_depth : existing.min_depth;
  const nextMaxDepth = patch.max_depth !== undefined ? patch.max_depth : existing.max_depth;
  if (nextMinDepth !== null && nextMaxDepth !== null && nextMinDepth > nextMaxDepth) {
    throw new Error('min_depth cannot exceed max_depth');
  }

  const db = getDb();
  const fields: string[] = [];
  const values: unknown[] = [];

  if (patch.name !== undefined) {
    fields.push('name = ?');
    values.push(patch.name.trim() || existing.name);
  }
  if (patch.find_regex !== undefined) {
    fields.push('find_regex = ?');
    values.push(patch.find_regex);
  }
  if (patch.regex_flags !== undefined) {
    fields.push('regex_flags = ?');
    values.push(normalizeRegexFlags(patch.regex_flags));
  }
  if (patch.replace_string !== undefined) {
    fields.push('replace_string = ?');
    values.push(patch.replace_string);
  }
  if (patch.trim_strings !== undefined) {
    fields.push('trim_strings = ?');
    values.push(JSON.stringify(patch.trim_strings));
  }
  if (patch.placement !== undefined) {
    fields.push('placement = ?');
    values.push(JSON.stringify([...new Set(patch.placement)]));
  }
  if (patch.enabled !== undefined) {
    fields.push('enabled = ?');
    values.push(patch.enabled ? 1 : 0);
  }
  if (patch.sort_order !== undefined) {
    fields.push('sort_order = ?');
    values.push(patch.sort_order);
  }
  if (patch.min_depth !== undefined) {
    fields.push('min_depth = ?');
    values.push(patch.min_depth);
  }
  if (patch.max_depth !== undefined) {
    fields.push('max_depth = ?');
    values.push(patch.max_depth);
  }
  if (patch.substitute_regex !== undefined) {
    fields.push('substitute_regex = ?');
    values.push(patch.substitute_regex);
  }

  if (fields.length === 0) return existing;

  fields.push('updated_at = ?');
  values.push(nowIso());
  values.push(id);
  db.prepare(`UPDATE regex_scripts SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getRegexScript(id);
}

export function deleteRegexScript(id: string): boolean {
  const db = getDb();
  const result = db.prepare('DELETE FROM regex_scripts WHERE id = ?').run(id);
  return result.changes > 0;
}

export function deleteRegexScriptsByTarget(scope: 'character' | 'preset', targetId: string): void {
  const db = getDb();
  db.prepare('DELETE FROM regex_scripts WHERE scope = ? AND target_id = ?').run(scope, targetId);
}

export function reorderRegexScripts(
  scope: RegexScriptScope,
  targetId: string | null | undefined,
  orderedIds: string[],
): RegexScript[] {
  const normalizedTarget = normalizeTargetId(scope, targetId);
  const db = getDb();
  const now = nowIso();
  const updateStmt = scope === 'global'
    ? db.prepare(`UPDATE regex_scripts SET sort_order = ?, updated_at = ? WHERE id = ? AND scope = 'global'`)
    : db.prepare(`UPDATE regex_scripts SET sort_order = ?, updated_at = ? WHERE id = ? AND scope = ? AND target_id = ?`);

  db.transaction(() => {
    orderedIds.forEach((id, index) => {
      const sortOrder = index * 10;
      if (scope === 'global') {
        updateStmt.run(sortOrder, now, id);
      } else {
        updateStmt.run(sortOrder, now, id, scope, normalizedTarget);
      }
    });
  })();

  return listRegexScripts({ scope, targetId: normalizedTarget });
}

/**
 * Load all enabled regex scripts for the active runtime context in deterministic order:
 *   1. global (ordered by sort_order, created_at, id)
 *   2. preset (if presetId is provided)
 *   3. character (if characterId is provided)
 */
export function loadActiveRegexScripts(params: {
  characterId?: string | null;
  presetId?: string | null;
  placement?: RegexScriptPlacement;
}): RegexScript[] {
  const db = getDb();
  const conditions: string[] = ["scope = 'global'"];
  const args: string[] = [];

  if (params.presetId && params.presetId !== '__none__') {
    conditions.push("(scope = 'preset' AND target_id = ?)");
    args.push(params.presetId);
  }
  if (params.characterId) {
    conditions.push("(scope = 'character' AND target_id = ?)");
    args.push(params.characterId);
  }

  const rows = db.prepare(`
    SELECT * FROM regex_scripts
    WHERE enabled = 1 AND (${conditions.join(' OR ')})
    ORDER BY CASE scope WHEN 'global' THEN 0 WHEN 'preset' THEN 1 ELSE 2 END,
             sort_order ASC, created_at ASC, id ASC
  `).all(...args) as Record<string, unknown>[];

  const scripts = rows.map(rowToRegexScript);
  if (!params.placement) return scripts;
  return scripts.filter(script => script.placement.includes(params.placement!));
}

export interface RegexImportSummary {
  imported: RegexScript[];
  skipped: Array<{ index: number; name: string; reason: string }>;
}

function extractRawScriptList(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    if (Array.isArray(record.regex_scripts)) return record.regex_scripts;
    if (record.extensions && typeof record.extensions === 'object' && !Array.isArray(record.extensions)) {
      const ext = record.extensions as Record<string, unknown>;
      if (Array.isArray(ext.regex_scripts)) return ext.regex_scripts;
    }
    // Single script object
    if (typeof record.findRegex === 'string' || typeof record.find_regex === 'string') {
      return [record];
    }
  }
  return [];
}

/**
 * Import standalone SillyTavern regex JSON (single object, array, or `{ regex_scripts: [...] }`)
 * into the specified scope and target. Invalid or ReDoS-unsafe patterns are skipped and reported.
 */
export function importSillyTavernRegexScripts(params: {
  data: unknown;
  scope: RegexScriptScope;
  targetId?: string | null;
}): RegexImportSummary {
  const targetId = normalizeTargetId(params.scope, params.targetId);
  const rawList = extractRawScriptList(params.data);
  if (rawList.length === 0) {
    throw new Error('No valid regex scripts found in JSON payload');
  }

  const db = getDb();
  const imported: RegexScript[] = [];
  const skipped: Array<{ index: number; name: string; reason: string }> = [];

  db.transaction(() => {
    for (let index = 0; index < rawList.length; index += 1) {
      const item = rawList[index];
      const converted = convertSillyTavernRegexScript(item);
      if (!converted) {
        skipped.push({ index, name: `#${index + 1}`, reason: 'Malformed regex script object' });
        continue;
      }
      const validation = validateRegexPattern(converted.find_regex, converted.regex_flags);
      if (!validation.valid) {
        skipped.push({
          index,
          name: converted.name,
          reason: validation.error ?? 'Invalid or unsafe regex pattern',
        });
        continue;
      }
      const created = createRegexScript({
        scope: params.scope,
        target_id: targetId,
        name: converted.name,
        find_regex: converted.find_regex,
        regex_flags: validation.normalizedFlags ?? converted.regex_flags,
        replace_string: converted.replace_string,
        trim_strings: converted.trim_strings,
        placement: converted.placement,
        enabled: converted.enabled,
        min_depth: converted.min_depth,
        max_depth: converted.max_depth,
        substitute_regex: converted.substitute_regex,
      });
      imported.push(created);
    }
  })();

  return { imported, skipped };
}

/** Export scripts in a scope as SillyTavern-compatible Regex extension JSON array. */
export function exportSillyTavernRegexScripts(params: {
  scope: RegexScriptScope;
  targetId?: string | null;
  ids?: string[];
}): SillyTavernRegexScript[] {
  const scripts = listRegexScripts({ scope: params.scope, targetId: params.targetId });
  const idSet = params.ids && params.ids.length > 0 ? new Set(params.ids) : null;
  const filtered = idSet ? scripts.filter(s => idSet.has(s.id)) : scripts;
  return filtered.map(toSillyTavernRegexScript);
}
