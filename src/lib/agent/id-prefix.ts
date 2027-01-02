import type Database from 'better-sqlite3';

export const MIN_ID_PREFIX_LENGTH = 8;
export const MAX_ID_PREFIX_CANDIDATES = 5;

export type IdPrefixScope =
  | { kind: 'memories'; characterId?: string }
  | { kind: 'messages'; characterId?: string }
  | { kind: 'conversations' }
  | { kind: 'presets' }
  | { kind: 'preset_entries'; presetId: string }
  | { kind: 'api_providers' };

export type AmbiguousIdPrefixResult = {
  status: 'ambiguous';
  input: string;
  candidates: string[];
  hasMore: boolean;
};

export type IdPrefixResult =
  | { status: 'exact'; id: string }
  | { status: 'unique'; id: string }
  | AmbiguousIdPrefixResult
  | { status: 'not_found'; input: string };

export interface IdPrefixOptions {
  minLength?: number;
  maxCandidates?: number;
}

export type RequiredIdResult =
  | { ok: true; id: string }
  | { ok: false; error: string };

/** 检测孤立 UTF-16 代理项：包含非法代理项的字符串无法对应合法 UTF-8 存储 ID。 */
function hasUnpairedSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * 计算 UTF-8 字典序左闭右开区间的排他上界：`id >= prefix AND id < upperBound`。
 * SQLite TEXT 主键默认使用 BINARY 排序，与 Unicode 码点（UTF-8）字典序完全一致；
 * 这样既大小写敏感、把通配符视为字面字符，又能直接走主键 B-tree 范围扫描。
 * 当所有码点都已是最大码点 U+10FFFF 时返回 undefined（仅需 id >= prefix）。
 */
function nextPrefixBound(prefix: string): string | undefined {
  const codePoints = Array.from(prefix, ch => ch.codePointAt(0)!);
  for (let i = codePoints.length - 1; i >= 0; i -= 1) {
    const cp = codePoints[i];
    if (cp < 0x10ffff) {
      const nextCp = cp === 0xd7ff ? 0xe000 : cp + 1;
      return String.fromCodePoint(...codePoints.slice(0, i), nextCp);
    }
  }
  return undefined;
}

function queryExactMatch(db: Database.Database, scope: IdPrefixScope, rawId: string): boolean {
  switch (scope.kind) {
    case 'memories':
      return Boolean(scope.characterId
        ? db.prepare('SELECT 1 FROM memories WHERE character_id = ? AND id = ?').get(scope.characterId, rawId)
        : db.prepare('SELECT 1 FROM memories WHERE id = ?').get(rawId));
    case 'messages':
      return Boolean(scope.characterId
        ? db.prepare(`
          SELECT 1 FROM messages m
          JOIN conversations c ON c.id = m.conversation_id
          WHERE c.character_id = ? AND m.id = ?
        `).get(scope.characterId, rawId)
        : db.prepare('SELECT 1 FROM messages WHERE id = ?').get(rawId));
    case 'conversations':
      return Boolean(db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(rawId));
    case 'presets':
      return Boolean(db.prepare('SELECT 1 FROM prompt_presets WHERE id = ?').get(rawId));
    case 'preset_entries':
      return Boolean(
        db.prepare('SELECT 1 FROM prompt_preset_entries WHERE preset_id = ? AND id = ?').get(scope.presetId, rawId),
      );
    case 'api_providers':
      // 只查存在性（SELECT 1），不读取 api_key / api_base
      return Boolean(db.prepare('SELECT 1 FROM api_providers WHERE id = ?').get(rawId));
  }
}

function queryPrefixMatches(
  db: Database.Database,
  scope: IdPrefixScope,
  prefix: string,
  upperBound: string | undefined,
  limit: number,
): string[] {
  const rangeSql = (col: string) => (upperBound === undefined ? `${col} >= ?` : `${col} >= ? AND ${col} < ?`);
  const rangeParams: Array<string | number> = upperBound === undefined ? [prefix] : [prefix, upperBound];

  let rows: Array<{ id: string }>;
  switch (scope.kind) {
    case 'memories':
      rows = scope.characterId
        ? db.prepare(
          `SELECT id FROM memories WHERE character_id = ? AND ${rangeSql('id')} ORDER BY id ASC LIMIT ?`,
        ).all(scope.characterId, ...rangeParams, limit) as Array<{ id: string }>
        : db.prepare(
          `SELECT id FROM memories WHERE ${rangeSql('id')} ORDER BY id ASC LIMIT ?`,
        ).all(...rangeParams, limit) as Array<{ id: string }>;
      break;
    case 'messages':
      rows = scope.characterId
        ? db.prepare(`
          SELECT m.id FROM messages m
          JOIN conversations c ON c.id = m.conversation_id
          WHERE c.character_id = ? AND ${rangeSql('m.id')}
          ORDER BY m.id ASC LIMIT ?
        `).all(scope.characterId, ...rangeParams, limit) as Array<{ id: string }>
        : db.prepare(
          `SELECT id FROM messages WHERE ${rangeSql('id')} ORDER BY id ASC LIMIT ?`,
        ).all(...rangeParams, limit) as Array<{ id: string }>;
      break;
    case 'conversations':
      rows = db.prepare(
        `SELECT id FROM conversations WHERE ${rangeSql('id')} ORDER BY id ASC LIMIT ?`,
      ).all(...rangeParams, limit) as Array<{ id: string }>;
      break;
    case 'presets':
      rows = db.prepare(
        `SELECT id FROM prompt_presets WHERE ${rangeSql('id')} ORDER BY id ASC LIMIT ?`,
      ).all(...rangeParams, limit) as Array<{ id: string }>;
      break;
    case 'preset_entries':
      rows = db.prepare(
        `SELECT id FROM prompt_preset_entries WHERE preset_id = ? AND ${rangeSql('id')} ORDER BY id ASC LIMIT ?`,
      ).all(scope.presetId, ...rangeParams, limit) as Array<{ id: string }>;
      break;
    case 'api_providers':
      rows = db.prepare(
        `SELECT id FROM api_providers WHERE ${rangeSql('id')} ORDER BY id ASC LIMIT ?`,
      ).all(...rangeParams, limit) as Array<{ id: string }>;
      break;
  }
  return rows.map(row => row.id);
}

/**
 * 统一的 ID 精确或唯一前缀解析：
 * - 精确命中优先返回 `exact`（即使长度小于 minLength 或同时也是其他 ID 的前缀）；
 * - 未精确命中且长度 >= minLength（默认 8）时执行大小写敏感、通配符安全的 B-tree 范围查询；
 * - 命中 1 条返回 `unique`，命中多条返回 `ambiguous`（最多列 maxCandidates 条并标记 hasMore）。
 */
export function resolveIdPrefix(
  db: Database.Database,
  scope: IdPrefixScope,
  rawId: string,
  options: IdPrefixOptions = {},
): IdPrefixResult {
  const minLength = options.minLength ?? MIN_ID_PREFIX_LENGTH;
  const maxCandidates = options.maxCandidates ?? MAX_ID_PREFIX_CANDIDATES;

  if (!rawId || hasUnpairedSurrogate(rawId)) {
    return { status: 'not_found', input: rawId };
  }
  if (queryExactMatch(db, scope, rawId)) {
    return { status: 'exact', id: rawId };
  }
  if (rawId.length < minLength) {
    return { status: 'not_found', input: rawId };
  }

  const matches = queryPrefixMatches(db, scope, rawId, nextPrefixBound(rawId), maxCandidates + 1);
  if (matches.length === 1) return { status: 'unique', id: matches[0] };
  if (matches.length > 1) {
    return {
      status: 'ambiguous',
      input: rawId,
      candidates: matches.slice(0, maxCandidates),
      hasMore: matches.length > maxCandidates,
    };
  }
  return { status: 'not_found', input: rawId };
}

/** 对已在内存中的 ID 列表执行与 resolveIdPrefix 一致的精确/前缀解析（用于已全量加载的片单等）。 */
export function resolveIdPrefixFromList(
  ids: readonly string[],
  rawId: string,
  options: IdPrefixOptions = {},
): IdPrefixResult {
  const minLength = options.minLength ?? MIN_ID_PREFIX_LENGTH;
  const maxCandidates = options.maxCandidates ?? MAX_ID_PREFIX_CANDIDATES;

  if (!rawId || hasUnpairedSurrogate(rawId)) {
    return { status: 'not_found', input: rawId };
  }
  if (ids.includes(rawId)) {
    return { status: 'exact', id: rawId };
  }
  if (rawId.length < minLength) {
    return { status: 'not_found', input: rawId };
  }

  const matches = [...new Set(ids.filter(id => id.startsWith(rawId)))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (matches.length === 1) return { status: 'unique', id: matches[0] };
  if (matches.length > 1) {
    return {
      status: 'ambiguous',
      input: rawId,
      candidates: matches.slice(0, maxCandidates),
      hasMore: matches.length > maxCandidates,
    };
  }
  return { status: 'not_found', input: rawId };
}

export function formatAmbiguousIdError(label: string, result: AmbiguousIdPrefixResult): string {
  const shown = result.candidates.join('、');
  return `${label} ${result.input} 对应多条：${shown}${result.hasMore ? ' 等' : ''}，请写完整 ID`;
}

/** 单 ID 必填场景的便捷解析：歧义返回候选提示，不存在返回自定义或默认错误。 */
export function resolveRequiredId(
  db: Database.Database,
  scope: IdPrefixScope,
  rawId: string,
  label: string,
  notFoundError?: string,
): RequiredIdResult {
  const res = resolveIdPrefix(db, scope, rawId);
  if (res.status === 'exact' || res.status === 'unique') {
    return { ok: true, id: res.id };
  }
  if (res.status === 'ambiguous') {
    return { ok: false, error: formatAmbiguousIdError(label, res) };
  }
  return { ok: false, error: notFoundError ?? `${label}不存在：${rawId}` };
}
