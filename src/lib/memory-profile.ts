import type Database from 'better-sqlite3';
import { prepareBackgroundTask } from '@/lib/background-llm';
import { ensureMemoryProfileTables, getDb } from '@/lib/db';
import { createDbTaskQueue } from '@/lib/db-task-queue';
import { loadSettings } from '@/lib/settings';
import { structuredLog } from '@/lib/structured-log';
import { extractBalancedJsonAt } from '@/lib/balanced-json';
import { parseStoredTimestamp, type MemorySourceMessage, type MemoryTimeCutoff } from '@/lib/memory-time-cutoff';
import { parseProfileSourceMessageIds, type ProfileSourceMessageIds } from '@/lib/profile-source-message-ids';

/** 画像更新任务队列：租约/认领/完成走统一 DbTaskQueue，业务 process 仍在本文件 */
const profileTaskQueue = createDbTaskQueue({
  table: 'character_memory_profile_update_tasks',
  timestampMode: 'sqlite_now',
});

export interface CharacterMemoryProfile {
  character_id: string;
  profile_name: string;
  relationship_state: string;
  recent_story_state: string;
  emotional_baseline: string;
  open_threads: string[];
  user_profile_summary: string;
  pinned_summary: string;
  updated_at: string;
}

export type MemoryProfilePatch = Partial<Pick<
  CharacterMemoryProfile,
  | 'profile_name'
  | 'relationship_state'
  | 'recent_story_state'
  | 'emotional_baseline'
  | 'open_threads'
  | 'user_profile_summary'
  | 'pinned_summary'
>>;

/** 画像快照的 7 个业务字段（不含 character_id / updated_at）。 */
export type MemoryProfileBusinessFields = Pick<CharacterMemoryProfile, keyof MemoryProfilePatch>;

export interface MemoryProfileUpdateTask {
  id: number;
  character_id: string;
  reason: string;
  patch: MemoryProfilePatch;
  source_text: string;
  status: 'pending' | 'processing' | 'done' | 'failed';
  claim_token: string | null;
  lease_expires_at: string | null;
  retry_count: number;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  /** 按会话顺序计算的来源时间上界（ISO）；手动修改、从记忆初始化等没有来源对话的任务为 null。 */
  source_time: string | null;
  source_msg_ids: ProfileSourceMessageIds | null;
}

export type MemoryProfileTaskSummary = Pick<
  MemoryProfileUpdateTask,
  | 'id'
  | 'character_id'
  | 'reason'
  | 'status'
  | 'retry_count'
  | 'error_message'
  | 'created_at'
  | 'updated_at'
>;

export interface MemoryProfileVersion {
  id: number;
  character_id: string;
  version_number: number;
  snapshot: CharacterMemoryProfile;
  reason: string;
  task_id: number | null;
  created_at: string;
  /** 快照所含信息的最晚发生时刻（ISO）；旧版本为 null，读取时退回 created_at。 */
  source_time: string | null;
  /** 1：回滚到更早版本时被跳过，不再算作当前画像的历史。 */
  superseded: number;
}

export interface ProcessMemoryProfileUpdateResult {
  processed: number;
  skipped: number;
  failed: number;
  remaining: number;
  claimed: number;
  has_pending_tasks: boolean;
  no_pending_tasks: boolean;
  message: string;
  profiles: CharacterMemoryProfile[];
}

interface MemoryProfileRow {
  character_id: string;
  profile_name: string;
  relationship_state: string;
  recent_story_state: string;
  emotional_baseline: string;
  open_threads: string | string[];
  user_profile_summary: string;
  pinned_summary: string;
  updated_at: string;
  source_time?: string | null;
  source_msg_ids?: string | null;
  rollback_revision?: number;
}

interface MemoryProfileUpdateTaskRow {
  id: number;
  character_id: string;
  reason: string;
  patch_json: string;
  status: 'pending' | 'processing' | 'done' | 'failed';
  claim_token: string | null;
  lease_expires_at: string | null;
  retry_count: number;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  source_time: string | null;
}

type MemoryProfileTaskSummaryRow = Omit<MemoryProfileUpdateTaskRow, 'patch_json' | 'claim_token' | 'lease_expires_at' | 'source_time'>;

interface MemoryProfileVersionRow {
  id: number;
  character_id: string;
  version_number: number;
  snapshot_json: string;
  reason: string;
  task_id: number | null;
  created_at: string;
  source_time: string | null;
  source_msg_ids?: string | null;
  superseded: number;
}

const PROFILE_CONTENT_FIELDS = [
  'relationship_state',
  'recent_story_state',
  'emotional_baseline',
  'open_threads',
  'user_profile_summary',
  'pinned_summary',
] as const;
const PATCH_FIELDS = [
  'profile_name',
  ...PROFILE_CONTENT_FIELDS,
] as const;
type MemoryProfilePatchField = typeof PATCH_FIELDS[number];
const MAX_MEMORY_PROFILE_VERSIONS = 100;

function boundedLimit(value: unknown, fallback: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(1, Math.min(Math.floor(parsed), max));
}

function boundedOffset(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.floor(parsed);
}

interface MemoryProfilePatchExtractionPayload {
  source_text: string;
  source_msg_ids?: unknown;
}

type MemoryProfilePatchGenerator = (
  task: MemoryProfileUpdateTask,
  currentProfile: CharacterMemoryProfile,
) => Promise<MemoryProfilePatch>;

function isExtractionPayload(value: unknown): value is MemoryProfilePatchExtractionPayload {
  return !!value
    && typeof value === 'object'
    && !Array.isArray(value)
    && typeof (value as Record<string, unknown>).source_text === 'string';
}

function parseOpenThreads(value: string | string[]): string[] {
  if (Array.isArray(value)) return value.filter(item => typeof item === 'string');
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter(item => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function normalizeOpenThreads(value: string[]): string[] {
  return value
    .map(item => item.trim())
    .filter(Boolean);
}

function parseTaskPayload(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function normalizeTaskRow(row: MemoryProfileUpdateTaskRow): MemoryProfileUpdateTask {
  const payload = parseTaskPayload(row.patch_json);
  const extraction = isExtractionPayload(payload) ? payload : undefined;
  const sourceText = extraction?.source_text.trim() ?? '';
  return {
    ...row,
    patch: sourceText ? {} : normalizeStoredPatch(payload),
    source_text: sourceText,
    source_msg_ids: parseProfileSourceMessageIds(extraction?.source_msg_ids),
  };
}

function normalizeTaskSummaryRow(row: MemoryProfileTaskSummaryRow): MemoryProfileTaskSummary {
  return {
    id: row.id,
    character_id: row.character_id,
    reason: row.reason,
    status: row.status,
    retry_count: row.retry_count,
    error_message: row.error_message,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function normalizeRow(row: MemoryProfileRow): CharacterMemoryProfile {
  const fields = { ...row };
  delete fields.source_msg_ids;
  delete fields.rollback_revision;
  return {
    ...fields,
    profile_name: row.profile_name || '',
    relationship_state: row.relationship_state || '',
    recent_story_state: row.recent_story_state || '',
    emotional_baseline: row.emotional_baseline || '',
    open_threads: parseOpenThreads(row.open_threads),
    user_profile_summary: row.user_profile_summary || '',
    pinned_summary: row.pinned_summary || '',
  };
}

function normalizeVersionRow(row: MemoryProfileVersionRow): MemoryProfileVersion {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.snapshot_json);
  } catch {
    // 导入端已校验；历史脏数据兜底为空画像，避免整接口 500。
    parsed = {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    parsed = {};
  }
  const fields = { ...row };
  delete fields.source_msg_ids;
  return {
    ...fields,
    snapshot: normalizeRow(parsed as MemoryProfileRow),
  };
}

function normalizePatchPayload(
  value: unknown,
  options: {
    preserveEmpty: boolean;
    preserveEmptyOpenThreads?: boolean;
    fields?: readonly MemoryProfilePatchField[];
  },
): MemoryProfilePatch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};

  const record = value as Record<string, unknown>;
  const patch: MemoryProfilePatch = {};

  const fields = options.fields ?? PATCH_FIELDS;
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(record, field)) continue;
    const raw = record[field];

    if (field === 'open_threads') {
      if (!Array.isArray(raw)) continue;
      const threads = raw
        .filter((item): item is string => typeof item === 'string')
        .map(item => item.trim())
        .filter(Boolean);
      if (
        threads.length > 0
        || options.preserveEmpty
        || (options.preserveEmptyOpenThreads && raw.length === 0)
      ) {
        patch.open_threads = [...new Set(threads)];
      }
      continue;
    }

    if (typeof raw !== 'string') continue;
    const text = raw.trim();
    if (text || options.preserveEmpty) patch[field] = text as never;
  }

  return patch;
}

function normalizeStoredPatch(value: unknown): MemoryProfilePatch {
  return normalizePatchPayload(value, { preserveEmpty: true });
}

function normalizeGeneratedPatch(value: unknown): MemoryProfilePatch {
  return normalizePatchPayload(value, {
    preserveEmpty: false,
    preserveEmptyOpenThreads: true,
    fields: PROFILE_CONTENT_FIELDS,
  });
}

function hasPatchChanges(patch: MemoryProfilePatch): boolean {
  return PATCH_FIELDS.some(field => Object.prototype.hasOwnProperty.call(patch, field));
}

function hasProfileContent(profile: MemoryProfileBusinessFields): boolean {
  return PROFILE_CONTENT_FIELDS.some(field => {
    const value = profile[field];
    if (Array.isArray(value)) return value.length > 0;
    return typeof value === 'string' && value.trim().length > 0;
  });
}

function isPlainRecordValue(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * 画像业务字段的单一规范化真源：与 normalizeRow + patchMemoryProfile 实际落库后读回的 7 个字段逐字符一致
 * （文本 String 化、open_threads 去空白去空项）。供回滚执行与 Agent 回滚提案预览共用，避免预览与实际写入不一致。
 */
export function normalizeMemoryProfileBusinessSnapshot(value: unknown): MemoryProfileBusinessFields {
  const row = normalizeRow((isPlainRecordValue(value) ? value : {}) as unknown as MemoryProfileRow);
  return {
    profile_name: String(row.profile_name ?? ''),
    relationship_state: String(row.relationship_state ?? ''),
    recent_story_state: String(row.recent_story_state ?? ''),
    emotional_baseline: String(row.emotional_baseline ?? ''),
    open_threads: normalizeOpenThreads(row.open_threads),
    user_profile_summary: String(row.user_profile_summary ?? ''),
    pinned_summary: String(row.pinned_summary ?? ''),
  };
}

/** 从版本表 snapshot_json 解析并规范化 7 个业务字段；坏 JSON 兜底为全空。 */
export function normalizeProfileSnapshotForRollback(snapshotJson: string): MemoryProfileBusinessFields {
  let parsed: unknown;
  try {
    parsed = JSON.parse(snapshotJson);
  } catch {
    parsed = {};
  }
  return normalizeMemoryProfileBusinessSnapshot(parsed);
}

// ── 画像的信息时刻（source_time）──
// 画像是滚动更新的整体，内容里混着到某一刻为止的全部信息。source_time 记录这个「某一刻」：
// 按来源消息顺序计算的时间上界（提取是批量、延后的，写库时间总比对话晚）。
// 每次更新取「旧值」与「本次来源时间」的较晚者：LLM 生成 patch 时看过当前画像，新内容可能沿用旧信息。
// 重新生成 / 插入历史回复时据此挑选那一刻之前就已成形的画像（readMemoryProfileAsOf）。

/** 统一存成 ISO（兼容 SQLite 的 "YYYY-MM-DD HH:MM:SS" UTC）；解析不了返回 null。 */
function normalizeSourceTime(value: unknown): string | null {
  const ms = parseStoredTimestamp(value);
  return ms === null ? null : new Date(ms).toISOString();
}

export interface ProfileSource {
  time: string | null;
  messageIds: ProfileSourceMessageIds | null;
}

function latestProfileSource(previous: ProfileSource, incoming: ProfileSource): ProfileSource {
  const previousMs = parseStoredTimestamp(previous.time);
  const incomingMs = parseStoredTimestamp(incoming.time);
  if (previousMs === null) return incoming;
  if (incomingMs === null || incomingMs < previousMs) return previous;
  if (incomingMs > previousMs) return incoming;
  // 生成时读过旧画像，时间相同则必须同时满足新旧来源；有一边无法确认时保留未知状态。
  return {
    time: previous.time,
    messageIds: previous.messageIds && incoming.messageIds
      ? [...new Set([...previous.messageIds, ...incoming.messageIds])]
      : null,
  };
}

/**
 * 画像行的信息时刻。旧数据没有 source_time：有内容时退回最后写入时刻（只会比真实时刻晚，偏保守）；
 * 空画像不含任何信息，返回 null（不构成限制）。
 */
function profileRowSourceTime(row: MemoryProfileRow): string | null {
  const explicit = normalizeSourceTime(row.source_time);
  if (explicit) return explicit;
  return hasProfileContent(normalizeRow(row)) ? normalizeSourceTime(row.updated_at) : null;
}

/** 版本快照的信息时刻，旧版本的退回规则同 profileRowSourceTime（写入时刻用 created_at）。 */
function versionSourceTime(row: MemoryProfileVersionRow, snapshot: () => CharacterMemoryProfile): string | null {
  const explicit = normalizeSourceTime(row.source_time);
  if (explicit) return explicit;
  return hasProfileContent(snapshot()) ? normalizeSourceTime(row.created_at) : null;
}

function writeProfileSource(characterId: string, source: ProfileSource, db: Database.Database): void {
  db.prepare('UPDATE character_memory_profiles SET source_time = ?, source_msg_ids = ? WHERE character_id = ?')
    .run(source.time, source.messageIds ? JSON.stringify(source.messageIds) : null, characterId);
}

/** 手动修改画像（无来源对话）应用后的信息时刻与来源：与队列任务一致取「旧值」与「写入时刻」较晚者，不回退未来的 source_time。 */
export function resolveNextManualProfileSource(
  characterId: string,
  now: string,
  db: Database.Database = getDb(),
): ProfileSource {
  const row = selectProfileRow(characterId, db);
  const incomingTime = normalizeSourceTime(now) ?? now;
  if (!row) return { time: incomingTime, messageIds: null };
  const previousSource: ProfileSource = {
    time: profileRowSourceTime(row),
    messageIds: parseProfileSourceMessageIds(row.source_msg_ids),
  };
  return latestProfileSource(previousSource, { time: incomingTime, messageIds: null });
}

// ── 初始化画像撤销代数（防在途 source_text 任务重建/污染已撤销的初始化画像）──
// 只按代数识别「本任务读 seed 之后发生过初始化撤销」，不清其它任务的 claim_token，避免误杀同批认领但尚未开始读画像的合法任务。
const memoryDbInitUndoGenerations = new WeakMap<Database.Database, Map<string, number>>();
const fileDbInitUndoGenerations = new Map<string, Map<string, number>>();

function initUndoGenerationMap(db: Database.Database): Map<string, number> {
  if (db.name === ':memory:') {
    let map = memoryDbInitUndoGenerations.get(db);
    if (!map) {
      map = new Map();
      memoryDbInitUndoGenerations.set(db, map);
    }
    return map;
  }
  let map = fileDbInitUndoGenerations.get(db.name);
  if (!map) {
    map = new Map();
    fileDbInitUndoGenerations.set(db.name, map);
  }
  return map;
}

export function markProfileInitUndone(characterId: string, db: Database.Database = getDb()): void {
  const map = initUndoGenerationMap(db);
  map.set(characterId, (map.get(characterId) ?? 0) + 1);
}

export function getProfileInitUndoGeneration(characterId: string, db: Database.Database = getDb()): number {
  return initUndoGenerationMap(db).get(characterId) ?? 0;
}

function emptyInMemoryProfile(characterId: string): CharacterMemoryProfile {
  return {
    character_id: characterId,
    profile_name: '',
    relationship_state: '',
    recent_story_state: '',
    emotional_baseline: '',
    open_threads: [],
    user_profile_summary: '',
    pinned_summary: '',
    updated_at: '',
  };
}

export function parseMemoryProfilePatchResponse(response: string): MemoryProfilePatch {
  let text = response.trim();
  if (text.startsWith('```')) text = text.split('\n').slice(1).join('\n');
  if (text.endsWith('```')) text = text.slice(0, text.lastIndexOf('```'));

  const parseError = (detail: string, cause?: unknown): Error => {
    const causeMessage = cause instanceof Error && cause.message ? `: ${cause.message}` : '';
    return new Error(`memory profile patch parsing failed: ${detail}${causeMessage}`);
  };
  const normalizeParsedObject = (parsed: unknown): MemoryProfilePatch => {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw parseError('response JSON must be an object');
    }
    const record = parsed as Record<string, unknown>;
    const root = Object.prototype.hasOwnProperty.call(record, 'patch') ? record.patch : parsed;
    if (!root || typeof root !== 'object' || Array.isArray(root)) {
      throw parseError('profile patch must be a JSON object');
    }
    return normalizeGeneratedPatch(root);
  };

  try {
    return normalizeParsedObject(JSON.parse(text));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const objectIdx = text.indexOf('{');
    if (objectIdx === -1) throw parseError('response did not contain a JSON object', error);
    const snippet = extractBalancedJsonAt(text, objectIdx);
    if (!snippet) throw parseError('response did not contain a balanced JSON object', error);
    try {
      return normalizeParsedObject(JSON.parse(snippet));
    } catch (snippetError) {
      throw parseError('JSON object snippet could not be parsed', snippetError);
    }
  }
}

export function buildMemoryProfilePatchPrompt(
  task: MemoryProfileUpdateTask,
  currentProfile: CharacterMemoryProfile,
  sourceText: string,
  characterInfo: string,
): string {
  return [
    '你是 LumiMuse 的记忆画像维护器。请根据新的长期记忆信号，生成一个只包含必要字段的 JSON patch。',
    '只能输出 JSON 对象，不要解释。',
    '允许字段：relationship_state, recent_story_state, emotional_baseline, open_threads, user_profile_summary, pinned_summary。',
    '字段含义：recent_story_state 是最近正在发生的故事/阶段状态；open_threads 是仍需继续跟进的近期话题或未完成事项。',
    'open_threads 更新规则：如果当前待跟进话题没有变化，请省略 open_threads 字段；如果部分话题已解决或结束，只返回仍需跟进的剩余项；如果所有待跟进话题都已解决或结束，请明确返回 "open_threads": [] 以清空。',
    '如果没有值得进入长期角色画像的信息，输出 {"patch":{}}。',
    '不要编造用户没有表达过的事实。旧画像与新信号冲突时，只更新能被新信号支持的字段。',
    '人称要求：统一使用角色第一人称视角撰写各字段内容——角色自称「我」，称呼用户为「你」（不要用「用户」「他」「她」「TA」指代用户；第三方人物与引号内原话照旧），即使当前画像或旧记忆里仍有旧称呼，更新字段时也统一改用「我」和「你」。',
    '',
    characterInfo,
    `任务原因：${task.reason}`,
    `当前画像：${JSON.stringify(currentProfile)}`,
    `新信号：${sourceText}`,
    '',
    '输出格式：{"patch":{"relationship_state":"...","recent_story_state":"...","emotional_baseline":"...","open_threads":["..."],"user_profile_summary":"...","pinned_summary":"..."}}',
  ].join('\n');
}

async function generateMemoryProfilePatchWithLlm(
  task: MemoryProfileUpdateTask,
  currentProfile: CharacterMemoryProfile,
): Promise<MemoryProfilePatch> {
  const rawSourceText = task.source_text.trim();
  if (!rawSourceText) return task.patch;

  const db = getDb();
  const llm = prepareBackgroundTask({ db, settings: loadSettings(), characterId: task.character_id, task: 'profile' });
  if (!llm) throw new Error('LLM provider is not configured for memory profile patch generation');

  // 读取角色信息，让画像 patch LLM 知道角色是谁
  let characterInfo = '';
  try {
    const charRow = db.prepare(
      'SELECT name, basic_info, personality, scenario, other_info FROM characters WHERE id = ?'
    ).get(task.character_id) as
      | { name: string; basic_info: string; personality: string; scenario: string; other_info: string }
      | undefined;
    if (charRow) {
      const parts: string[] = [`角色名称：${charRow.name}`];
      if (charRow.basic_info) parts.push(`基本信息：${charRow.basic_info}`);
      if (charRow.personality) parts.push(`性格：${charRow.personality}`);
      if (charRow.scenario) parts.push(`场景设定：${charRow.scenario}`);
      if (charRow.other_info) parts.push(`其他补充：${charRow.other_info}`);
      characterInfo = parts.join('\n');
    }
  } catch { /* 角色信息读取失败不阻塞画像更新 */ }

  const prompt = buildMemoryProfilePatchPrompt(task, currentProfile, rawSourceText, characterInfo);
  const response = await llm.complete([{ role: 'user', content: prompt }]);
  return parseMemoryProfilePatchResponse(response);
}

function selectProfileRow(characterId: string, db: Database.Database): MemoryProfileRow | undefined {
  return db
    .prepare('SELECT * FROM character_memory_profiles WHERE character_id = ?')
    .get(characterId) as MemoryProfileRow | undefined;
}

function getOrCreateProfileRow(characterId: string, db: Database.Database): MemoryProfileRow {
  ensureMemoryProfileTables(db);

  const existing = selectProfileRow(characterId, db);
  if (existing) return existing;

  db.prepare(`
    INSERT INTO character_memory_profiles (character_id, updated_at)
    VALUES (?, datetime('now'))
  `).run(characterId);

  const created = selectProfileRow(characterId, db);
  if (!created) {
    throw new Error(`failed to initialize memory profile for character ${characterId}`);
  }
  return created;
}

export function getOrCreateMemoryProfile(
  characterId: string,
  db: Database.Database = getDb(),
): CharacterMemoryProfile {
  return normalizeRow(getOrCreateProfileRow(characterId, db));
}

export function readMemoryProfile(
  characterId: string,
  db: Database.Database = getDb(),
): CharacterMemoryProfile | null {
  ensureMemoryProfileTables(db);
  const row = selectProfileRow(characterId, db);
  return row ? normalizeRow(row) : null;
}

export interface MemoryProfileCutoff extends MemoryTimeCutoff {
  lookupSourceMessage?: (id: string) => MemorySourceMessage | undefined;
}

/**
 * 重新生成 / 插入历史回复用：返回截止时刻之前就已成形的画像，避免角色在过去的场景里按「现在」的
 * 关系与剧情说话。当前画像够早就用当前的；否则取信息时刻够早的最近一个版本快照（跳过被回滚掉的版本）；
 * 都不够早（那时还没有画像，或对应版本已被清理 / 删除）返回 null，本轮不注入画像。
 * 截止时刻本身无法解析时不过滤，与记忆的时间截断一致。
 */
export function readMemoryProfileAsOf(
  characterId: string,
  { cutoff, inclusive, seq, lookupSourceMessage }: MemoryProfileCutoff,
  db: Database.Database = getDb(),
): CharacterMemoryProfile | null {
  ensureMemoryProfileTables(db);
  const row = selectProfileRow(characterId, db);
  if (!row) return null;

  const cutoffMs = parseStoredTimestamp(cutoff);
  if (cutoffMs === null) return normalizeRow(row);
  const isBeforeCutoff = (sourceTime: string | null, storedMessageIds: string | null | undefined) => {
    const ms = parseStoredTimestamp(sourceTime);
    // 没有信息时刻（空画像，或时间完全无法判断）不构成限制
    if (ms === null || ms < cutoffMs) return true;
    if (ms > cutoffMs) return false;
    if (seq === undefined) return inclusive;
    const messageIds = parseProfileSourceMessageIds(storedMessageIds);
    if (!messageIds || !lookupSourceMessage) return false;
    const isVisibleBeforeCutoff = (id: string) => {
      const sourceSeq = lookupSourceMessage(id)?.seq;
      return typeof sourceSeq === 'number' && (inclusive ? sourceSeq <= seq : sourceSeq < seq);
    };
    return messageIds.every(source => typeof source === 'string'
      ? isVisibleBeforeCutoff(source)
      : source.some(isVisibleBeforeCutoff));
  };
  if (isBeforeCutoff(profileRowSourceTime(row), row.source_msg_ids)) return normalizeRow(row);

  const versions = db.prepare(`
    SELECT * FROM character_memory_profile_versions
    WHERE character_id = ? AND superseded = 0
    ORDER BY version_number DESC, id DESC
  `).all(characterId) as MemoryProfileVersionRow[];
  for (const versionRow of versions) {
    let snapshot: CharacterMemoryProfile | undefined;
    const loadSnapshot = () => (snapshot ??= normalizeVersionRow(versionRow).snapshot);
    if (isBeforeCutoff(versionSourceTime(versionRow, loadSnapshot), versionRow.source_msg_ids)) {
      return { ...loadSnapshot(), character_id: characterId };
    }
  }
  return null;
}

export function patchMemoryProfile(
  characterId: string,
  patch: MemoryProfilePatch,
  db: Database.Database = getDb(),
): CharacterMemoryProfile {
  getOrCreateMemoryProfile(characterId, db);

  const assignments: string[] = [];
  const values: unknown[] = [];

  for (const field of PATCH_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(patch, field)) continue;
    const value = patch[field];
    if (value === undefined) continue;

    assignments.push(`${field} = ?`);
    values.push(field === 'open_threads'
      ? JSON.stringify(normalizeOpenThreads(value as string[]))
      : String(value));
  }

  if (assignments.length > 0) {
    db.prepare(`
      UPDATE character_memory_profiles
      SET ${assignments.join(', ')}, updated_at = datetime('now')
      WHERE character_id = ?
    `).run(...values, characterId);
  }

  return getOrCreateMemoryProfile(characterId, db);
}

export function createMemoryProfileVersion(
  characterId: string,
  reason = 'profile_update',
  taskId?: number,
  db: Database.Database = getDb(),
): MemoryProfileVersion {
  const profile = getOrCreateProfileRow(characterId, db);
  const nextVersion = ((db.prepare(`
    SELECT MAX(version_number) as version_number
    FROM character_memory_profile_versions
    WHERE character_id = ?
  `).get(characterId) as { version_number: number | null }).version_number ?? 0) + 1;

  const result = db.prepare(`
    INSERT INTO character_memory_profile_versions (
      character_id, version_number, snapshot_json, reason, task_id, created_at, source_time, source_msg_ids
    )
    VALUES (?, ?, ?, ?, ?, datetime('now'), ?, ?)
  `).run(
    characterId,
    nextVersion,
    JSON.stringify(normalizeRow(profile)),
    reason,
    taskId ?? null,
    profileRowSourceTime(profile),
    profile.source_msg_ids ?? null,
  );

  const row = db
    .prepare('SELECT * FROM character_memory_profile_versions WHERE id = ?')
    .get(result.lastInsertRowid) as MemoryProfileVersionRow | undefined;
  if (!row) throw new Error(`failed to create memory profile version for character ${characterId}`);
  db.prepare(`
    DELETE FROM character_memory_profile_versions
    WHERE character_id = ?
      AND id NOT IN (
        SELECT id FROM character_memory_profile_versions
        WHERE character_id = ?
        ORDER BY version_number DESC
        LIMIT ?
      )
  `).run(characterId, characterId, MAX_MEMORY_PROFILE_VERSIONS);
  return normalizeVersionRow(row);
}

export function getMemoryProfileVersions(
  characterId: string,
  db: Database.Database = getDb(),
  options: { limit?: number; offset?: number } = {},
): MemoryProfileVersion[] {
  ensureMemoryProfileTables(db);
  const limit = boundedLimit(options.limit, 50, MAX_MEMORY_PROFILE_VERSIONS);
  const offset = boundedOffset(options.offset);
  return (db.prepare(`
    SELECT * FROM character_memory_profile_versions
    WHERE character_id = ?
    ORDER BY version_number DESC
    LIMIT ? OFFSET ?
  `).all(characterId, limit, offset) as MemoryProfileVersionRow[]).map(normalizeVersionRow);
}

export function deleteMemoryProfileVersion(
  characterId: string,
  versionId: number,
  db: Database.Database = getDb(),
): boolean {
  ensureMemoryProfileTables(db);
  const result = db.prepare(`
    DELETE FROM character_memory_profile_versions
    WHERE id = ? AND character_id = ?
  `).run(versionId, characterId);
  return result.changes > 0;
}

export function enqueueMemoryProfileUpdate(
  characterId: string,
  patch: MemoryProfilePatch,
  reason = 'memory_extraction',
  db: Database.Database = getDb(),
): MemoryProfileUpdateTask {
  ensureMemoryProfileTables(db);
  // 画像有意不去重：每次 patch 都入队，由 process 按序应用
  const enqueued = profileTaskQueue.enqueue(db, {
    columns: {
      character_id: characterId,
      reason,
      patch_json: JSON.stringify(patch),
      retry_count: 0,
    },
  });
  if (enqueued.id == null) {
    throw new Error(`failed to enqueue memory profile update for character ${characterId}`);
  }
  const row = db
    .prepare('SELECT * FROM character_memory_profile_update_tasks WHERE id = ?')
    .get(enqueued.id) as MemoryProfileUpdateTaskRow | undefined;
  if (!row) throw new Error(`failed to enqueue memory profile update for character ${characterId}`);
  return normalizeTaskRow(row);
}

export function enqueueMemoryProfilePatchExtraction(
  characterId: string,
  sourceText: string,
  reason = 'memory_extraction',
  db: Database.Database = getDb(),
  /** sourceTime：按 sourceText 所依据消息顺序计算的时间上界。不传时按任务应用时刻算。 */
  options: { sourceTime?: string | null; sourceMessageIds?: string[] } = {},
): MemoryProfileUpdateTask {
  ensureMemoryProfileTables(db);
  const enqueued = profileTaskQueue.enqueue(db, {
    columns: {
      character_id: characterId,
      reason,
      patch_json: JSON.stringify({ source_text: sourceText, source_msg_ids: options.sourceMessageIds }),
      retry_count: 0,
      source_time: normalizeSourceTime(options.sourceTime),
    },
  });
  if (enqueued.id == null) {
    throw new Error(`failed to enqueue memory profile patch extraction for character ${characterId}`);
  }
  const row = db
    .prepare('SELECT * FROM character_memory_profile_update_tasks WHERE id = ?')
    .get(enqueued.id) as MemoryProfileUpdateTaskRow | undefined;
  if (!row) throw new Error(`failed to enqueue memory profile patch extraction for character ${characterId}`);
  return normalizeTaskRow(row);
}

export function getMemoryProfileUpdateTasks(
  characterId: string,
  db: Database.Database = getDb(),
): MemoryProfileUpdateTask[] {
  ensureMemoryProfileTables(db);
  return (db.prepare(`
    SELECT * FROM character_memory_profile_update_tasks
    WHERE character_id = ?
    ORDER BY id ASC
  `).all(characterId) as MemoryProfileUpdateTaskRow[]).map(normalizeTaskRow);
}

export function getMemoryProfileTaskSummaries(
  characterId: string,
  db: Database.Database = getDb(),
): MemoryProfileTaskSummary[] {
  ensureMemoryProfileTables(db);
  return (db.prepare(`
    SELECT id, character_id, reason, status, retry_count, error_message, created_at, updated_at
    FROM character_memory_profile_update_tasks
    WHERE character_id = ?
    ORDER BY id ASC
  `).all(characterId) as MemoryProfileTaskSummaryRow[]).map(normalizeTaskSummaryRow);
}

function claimMemoryProfileUpdateTasks(
  db: Database.Database,
  limit: number,
  leaseSeconds: number,
  options: { taskId?: number; throughTaskId?: number; characterId?: string } = {},
): MemoryProfileUpdateTask[] {
  const filters: Array<{ sql: string; params?: unknown[] }> = [];
  let unlimited = false;
  if (options.characterId) {
    filters.push({ sql: 'character_id = ?', params: [options.characterId] });
  }
  if (Number.isInteger(options.taskId)) {
    filters.push({ sql: 'id = ?', params: [options.taskId] });
  } else if (Number.isInteger(options.throughTaskId)) {
    filters.push({ sql: 'id <= ?', params: [options.throughTaskId] });
    unlimited = true;
  }

  const rows = profileTaskQueue.claim<MemoryProfileUpdateTaskRow>(db, {
    limit,
    leaseSeconds,
    filters,
    unlimited,
  });
  return rows.map(normalizeTaskRow);
}

function countClaimableMemoryProfileUpdateTasks(db: Database.Database, characterId?: string): number {
  return profileTaskQueue.countClaimable(
    db,
    characterId ? [{ sql: 'character_id = ?', params: [characterId] }] : [],
  );
}

export async function processMemoryProfileUpdateTasks(options: {
  db?: Database.Database;
  limit?: number;
  leaseSeconds?: number;
  generatePatch?: MemoryProfilePatchGenerator;
  taskId?: number;
  throughTaskId?: number;
  characterId?: string;
} = {}): Promise<ProcessMemoryProfileUpdateResult> {
  const db = options.db || getDb();
  ensureMemoryProfileTables(db);
  const limit = Math.max(1, Math.floor(options.limit ?? 10));
  const leaseSeconds = Math.max(1, Math.floor(options.leaseSeconds ?? 300));
  const tasks = claimMemoryProfileUpdateTasks(db, limit, leaseSeconds, {
    taskId: options.taskId,
    throughTaskId: options.throughTaskId,
    characterId: options.characterId,
  });

  let processed = 0;
  let skipped = 0;
  let failed = 0;
  const profiles: CharacterMemoryProfile[] = [];

  for (const task of tasks) {
    try {
      // 循环顶部先确认认领仍有效：已失活的任务绝不创建空白画像行，也不调用 LLM。
      if (!profileTaskQueue.confirmClaim(db, task)) {
        skipped += 1;
        continue;
      }

      const undoGenBefore = getProfileInitUndoGeneration(task.character_id, db);
      const existingProfileRow = selectProfileRow(task.character_id, db);
      const startingRollbackRevision = existingProfileRow?.rollback_revision ?? 0;
      // 尚无画像行时不向 DB 插空行，只用内存虚拟空画像供本次生成参考；真正写入前再按需建行。
      const currentProfile = existingProfileRow ? normalizeRow(existingProfileRow) : emptyInMemoryProfile(task.character_id);
      const generatePatch = options.generatePatch || generateMemoryProfilePatchWithLlm;
      const patch = task.source_text
        ? normalizeGeneratedPatch(await generatePatch(task, currentProfile))
        : task.patch;

      if (!hasPatchChanges(patch)) {
        const result = db.transaction(() => {
          if (!profileTaskQueue.confirmClaim(db, task)) {
            return { profile: readMemoryProfile(task.character_id, db) };
          }

          profileTaskQueue.complete(db, task, {
            errorMessage: 'empty profile patch skipped',
          });
          return { profile: readMemoryProfile(task.character_id, db) };
        })();
        skipped += 1;
        if (result.profile) profiles.push(result.profile);
        continue;
      }

      const result = db.transaction(() => {
        if (!profileTaskQueue.confirmClaim(db, task)) {
          return { applied: false, profile: readMemoryProfile(task.character_id, db) };
        }

        // 只有生成前真实读到过画像行（seed）的任务才会因「撤销初始化」而跳过；
        // 从无画像（空画像）起步的任务从未读过 seed，中途经历「初始化 → 撤销初始化」不应被误杀。
        if (task.source_text && existingProfileRow && getProfileInitUndoGeneration(task.character_id, db) !== undoGenBefore) {
          profileTaskQueue.complete(db, task, {
            errorMessage: 'profile init undone during generation; generated patch skipped',
          });
          return { applied: false, profile: readMemoryProfile(task.character_id, db) };
        }

        const existingLatestRow = selectProfileRow(task.character_id, db);
        // 跨进程兜底：生成前存在画像行、生成期间被删除时，不重建空白行也不写入派生内容。
        if (task.source_text && existingProfileRow && !existingLatestRow) {
          profileTaskQueue.complete(db, task, {
            errorMessage: 'profile deleted during generation; generated patch skipped',
          });
          return { applied: false, profile: null };
        }

        // 数据库尚无画像行时，先剔除与空画像默认值完全相同的字段（"" 或 []）；若全是默认值则不建空画像行、不建空版本。
        let effectivePatch: MemoryProfilePatch = patch;
        if (!existingLatestRow) {
          const nonDefaultPatch: Record<string, unknown> = {};
          for (const field of PATCH_FIELDS) {
            if (!Object.prototype.hasOwnProperty.call(patch, field)) continue;
            const value = patch[field];
            const isEmptyDefault = field === 'open_threads'
              ? Array.isArray(value) && value.length === 0
              : value === '';
            if (!isEmptyDefault) nonDefaultPatch[field] = value;
          }
          effectivePatch = nonDefaultPatch as MemoryProfilePatch;
          if (!hasPatchChanges(effectivePatch)) {
            profileTaskQueue.complete(db, task, {
              errorMessage: 'empty profile patch skipped',
            });
            return { applied: false, profile: null };
          }
        }

        const latestProfileRow = existingLatestRow ?? getOrCreateProfileRow(task.character_id, db);
        const latestProfile = normalizeRow(latestProfileRow);
        if (task.source_text && latestProfileRow.rollback_revision !== startingRollbackRevision) {
          profileTaskQueue.complete(db, task, {
            errorMessage: 'profile rolled back during generation; generated patch skipped',
          });
          return { applied: false, profile: latestProfile };
        }
        const applicablePatch: MemoryProfilePatch = { ...effectivePatch };
        let conflicted = false;
        if (task.source_text) {
          for (const field of PATCH_FIELDS) {
            if (Object.prototype.hasOwnProperty.call(applicablePatch, field)
              && JSON.stringify(latestProfile[field]) !== JSON.stringify(currentProfile[field])) {
              delete applicablePatch[field];
              conflicted = true;
            }
          }
        }
        const applied = hasPatchChanges(applicablePatch);
        const updated = applied ? patchMemoryProfile(task.character_id, applicablePatch, db) : latestProfile;
        if (applied) {
          // 使用 patch 写入前的行：旧画像的信息时刻可能来自 updated_at。
          const previousSource = {
            time: profileRowSourceTime(latestProfileRow),
            messageIds: parseProfileSourceMessageIds(latestProfileRow.source_msg_ids),
          };
          // 没有来源对话的任务（手动修改、从记忆初始化等）内容可能涉及到现在为止的任何事，按应用时刻算。
          const taskSourceTime = normalizeSourceTime(task.source_time);
          const incomingSource = {
            time: taskSourceTime ?? new Date().toISOString(),
            messageIds: taskSourceTime ? task.source_msg_ids : null,
          };
          writeProfileSource(task.character_id, latestProfileSource(previousSource, incomingSource), db);
          createMemoryProfileVersion(task.character_id, task.reason, task.id, db);
        }
        profileTaskQueue.complete(db, task, conflicted ? {
          errorMessage: 'profile fields changed during generation; conflicting fields preserved',
        } : {});
        return { applied, profile: updated };
      })();
      if (result.applied) {
        processed += 1;
      } else {
        skipped += 1;
      }
      if (result.profile) profiles.push(result.profile);
    } catch (error) {
      failed += 1;
      const message = error instanceof Error ? error.message : String(error);
      structuredLog('error', 'memory.profile.task_failed', {
        taskId: task.id,
        characterId: task.character_id,
        operation: task.reason,
        status: 'failed',
      }, error);
      profileTaskQueue.fail(db, task, message);
    }
  }

  const remaining = countClaimableMemoryProfileUpdateTasks(db, options.characterId);
  return {
    processed,
    skipped,
    failed,
    remaining,
    claimed: tasks.length,
    has_pending_tasks: remaining > 0,
    no_pending_tasks: tasks.length === 0,
    message: tasks.length === 0 ? 'no pending tasks' : 'processed memory profile tasks',
    profiles,
  };
}

// ── 画像更新队列的后台驱动（简单 drain 闸门由 DbTaskQueue 提供）──
// 画像 patch 生成是较慢的后台 LLM 调用，必须异步排空、不阻塞调用方（提取队列 / 启动流程）。
const profileDrainGate = profileTaskQueue.createDrainGate(
  async () => {
    const result = await processMemoryProfileUpdateTasks({ limit: 5 });
    return { claimed: result.claimed };
  },
  {
    maxRounds: 1000,
    onError: (err) => {
      structuredLog('error', 'memory.profile.queue_failed', {
        operation: 'drain',
        status: 'failed',
      }, err);
    },
  },
);

/**
 * 触发画像更新队列处理：异步循环排空队列，不阻塞调用方。若已在处理则直接返回
 * （处理中新入队的任务会被同一循环的后续轮次领取；极端竞态下也由下次触发兜底）。
 */
export function triggerMemoryProfileQueue(): void {
  profileDrainGate.trigger();
}

/** 服务启动时调用：仅回收租约已过期或缺失的 processing 画像任务，不抢另一实例 in-flight 任务。 */
export function recoverStaleMemoryProfileTasks(db: Database.Database = getDb()): void {
  ensureMemoryProfileTables(db);
  profileTaskQueue.recoverStale(db);
}

export function rollbackMemoryProfile(
  characterId: string,
  versionId: number,
  db: Database.Database = getDb(),
): CharacterMemoryProfile {
  ensureMemoryProfileTables(db);
  const row = db.prepare(`
    SELECT * FROM character_memory_profile_versions
    WHERE id = ? AND character_id = ?
  `).get(versionId, characterId) as MemoryProfileVersionRow | undefined;
  if (!row) throw new Error(`memory profile version ${versionId} not found for character ${characterId}`);

  const targetSnapshot = normalizeProfileSnapshotForRollback(row.snapshot_json);
  return db.transaction(() => {
    if (!hasProfileContent(targetSnapshot)) {
      return getOrCreateMemoryProfile(characterId, db);
    }
    const restored = patchMemoryProfile(characterId, { ...targetSnapshot, open_threads: [...targetSnapshot.open_threads] }, db);
    // 内容回到该版本，信息时刻也随之回到该版本。回滚不新建版本，
    // 改为把跳过的更新版本标为 superseded：按时间挑历史画像时不能再挑回主人已经撤销的内容。
    writeProfileSource(characterId, {
      time: versionSourceTime(row, () => normalizeVersionRow(row).snapshot),
      messageIds: parseProfileSourceMessageIds(row.source_msg_ids),
    }, db);
    db.prepare('UPDATE character_memory_profiles SET rollback_revision = rollback_revision + 1 WHERE character_id = ?')
      .run(characterId);
    db.prepare(`
      UPDATE character_memory_profile_versions
      SET superseded = CASE WHEN version_number > ? THEN 1 ELSE 0 END
      WHERE character_id = ? AND version_number >= ?
    `).run(row.version_number, characterId, row.version_number);
    return restored;
  })();
}

export function renderMemoryProfile(profile: CharacterMemoryProfile): string {
  const lines = [
    profile.relationship_state.trim() ? `关系状态：${profile.relationship_state.trim()}` : '',
    profile.recent_story_state.trim() ? `近期故事状态：${profile.recent_story_state.trim()}` : '',
    profile.emotional_baseline.trim() ? `情绪基线：${profile.emotional_baseline.trim()}` : '',
    profile.open_threads.length > 0 ? `进行中的话题：${profile.open_threads.join('；')}` : '',
    profile.user_profile_summary.trim() ? `用户画像：${profile.user_profile_summary.trim()}` : '',
    profile.pinned_summary.trim() ? `置顶摘要：${profile.pinned_summary.trim()}` : '',
  ].filter(Boolean);

  if (lines.length === 0) return '';
  return ['记忆画像：', ...lines].join('\n');
}
