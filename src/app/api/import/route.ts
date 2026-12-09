import { NextRequest, NextResponse } from 'next/server';
import * as crypto from 'crypto';
import { getDb } from '@/lib/db';
import { remapPresetExtensions } from '@/lib/preset-extensions';
import { inferMemoryDefaults, normalizeMemoryCategory } from '@/lib/memory-category';
import { serializeReasoningMap } from '@/lib/character-task-models';
import { normalizeCharacterCard, type CharacterDraft } from '@/lib/character-card-import';
import { normalizeCharacterMemoryChatInjectionMode } from '@/lib/memory-runtime-policy';
import { requireAuth } from '@/lib/route-auth';
import { remapJsonStringIds } from '@/lib/character-file-utils';
import { EXPORT_VERSION } from '@/lib/export-version';
import { MEMORY_KINDS, MEMORY_STATUSES } from '@/types';
import { parseMessageMetadata } from '@/lib/messages';
import { createMessageTokenCount, metadataWithTokenCountProvenance } from '@/lib/message-token-provenance';
import { presetImportWarningsSchema, presetInjectionTriggerSchema } from '@/lib/schemas';
import { enqueueMemoryEmbeddingTask, ensureMemoryEmbeddingTables } from '@/lib/memory-embeddings';
import { resolveMemoryIndexTarget, triggerMemoryIndexProcessing } from '@/lib/memory-index-trigger';
import { parseStoredTimestamp } from '@/lib/memory-time-cutoff';
import {
  WORK_FIELD_LIMITS,
  cleanWorkAliases,
  cleanWorkTitle,
  clipWorkText,
  isUsableWorkTitle,
  isWorkStatus,
  isWorkType,
  mergeIdLists,
  normalizeWorkTitle,
} from '@/lib/works-catalog';
import { minTopLevelSortOrder } from '@/lib/character-group-store';
import { mergeImportedTaskModelPrompts } from '@/lib/task-model-prompts';
import { parseProfileSourceMessageIds, remapProfileSourceMessageIds } from '@/lib/profile-source-message-ids';

interface ImportPayload {
  version?: number;
  // 单角色导出格式
  character?: Record<string, unknown>;
  memories?: Record<string, unknown>[];
  conversations?: ConversationWithMessages[];
  // 单角色导出：画像为单个对象或 null；画像版本和 embedding 为数组
  memory_profile?: Record<string, unknown> | null;
  memory_profile_versions?: Record<string, unknown>[];
  memory_embeddings?: Record<string, unknown>[];
  // 单角色导出：角色级记忆引擎覆盖（可选）
  character_memory_config?: Record<string, unknown> | null;
  // 单角色导出：模型→预设绑定（可选）
  model_preset_bindings?: Record<string, unknown>[];
  // 全量导出格式
  characters?: Record<string, unknown>[];
  // 全量导出：画像、画像版本、embedding 均为数组
  memory_profiles?: Record<string, unknown>[];
  // memory_profile_versions 和 memory_embeddings 在两种格式下字段名相同
  character_memory_configs?: Record<string, unknown>[];
  character_model_preset_bindings?: Record<string, unknown>[];
  prompt_presets?: Record<string, unknown>[];
  prompt_preset_entries?: Record<string, unknown>[];
  // 作品片单（v4 起，两种格式字段名相同，每行带 character_id）；旧备份没有此字段
  works?: Record<string, unknown>[];
  // 全局按模型共享的任务系统提示词（可选兼容扩展字段）
  task_model_prompts?: {
    background?: Record<string, string>;
    image_prompt?: Record<string, string>;
  };
}

interface ConversationWithMessages {
  id: string;
  character_id: string;
  title: string;
  created_at: string;
  updated_at: string;
  ignore_memory?: unknown;
  sort_order?: unknown;
  messages?: Record<string, unknown>[];
}

const MESSAGE_ROLES = ['user', 'assistant', 'system'] as const;

interface ImportEnumValidationError {
  collection: string;
  index: number;
  field: 'role' | 'status' | 'memory_kind';
  value: unknown;
}

/**
 * 安全提取字符串字段：拒绝非字符串值，避免 JSON 中注入对象 / 数组导致后续
 * 直接绑定到 SQLite 参数时抛出 TypeError 或写入异常数据。
 */
function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

/**
 * 安全提取数组字段：非数组一律视为空数组。
 */
function asArray<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? v as Record<string, unknown>
    : undefined;
}

/**
 * 安全提取对象数组字段：非数组视为空数组，并跳过 null / 非对象元素，
 * 避免后续按字段读取这些元素时抛出未捕获的 TypeError。
 */
function asRecordArray<T>(v: unknown): T[] {
  return asArray<T>(v).filter(item => asRecord(item) !== undefined);
}

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function invalidEnumValue(
  record: Record<string, unknown>,
  field: ImportEnumValidationError['field'],
  allowed: readonly string[],
): unknown | undefined {
  if (!Object.prototype.hasOwnProperty.call(record, field)) return undefined;
  const value = record[field];
  return typeof value === 'string' && allowed.includes(value) ? undefined : value;
}

function findImportEnumValidationError(
  conversations: ConversationWithMessages[],
  memories: Record<string, unknown>[],
): ImportEnumValidationError | undefined {
  for (let conversationIndex = 0; conversationIndex < conversations.length; conversationIndex++) {
    const messages = asRecordArray<Record<string, unknown>>(conversations[conversationIndex].messages);
    for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
      const value = invalidEnumValue(messages[messageIndex], 'role', MESSAGE_ROLES);
      if (value !== undefined) {
        return {
          collection: `conversations[${conversationIndex}].messages`,
          index: messageIndex,
          field: 'role',
          value,
        };
      }
    }
  }

  for (let memoryIndex = 0; memoryIndex < memories.length; memoryIndex++) {
    const memory = memories[memoryIndex];
    const status = invalidEnumValue(memory, 'status', MEMORY_STATUSES);
    if (status !== undefined) {
      return { collection: 'memories', index: memoryIndex, field: 'status', value: status };
    }
    const memoryKind = invalidEnumValue(memory, 'memory_kind', MEMORY_KINDS);
    if (memoryKind !== undefined) {
      return { collection: 'memories', index: memoryIndex, field: 'memory_kind', value: memoryKind };
    }
  }

  return undefined;
}

interface ImportProfileSnapshotValidationError {
  collection: string;
  index: number;
  field: 'snapshot_json';
  value: unknown;
  reason: string;
}

/**
 * 画像版本快照必须是可解析的 JSON 对象。
 * 非法值会在读取接口 JSON.parse / normalizeRow 时炸掉，必须在导入前 Fail-Fast。
 */
function parseProfileSnapshotJson(raw: unknown): { ok: true; normalized: string } | { ok: false; reason: string; value: unknown } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, normalized: '{}' };
  }

  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, reason: 'snapshot_json is not valid JSON', value: raw };
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'snapshot_json must be a JSON object', value: raw };
  }

  return { ok: true, normalized: JSON.stringify(parsed) };
}

function findImportProfileSnapshotValidationError(
  versions: Record<string, unknown>[],
): ImportProfileSnapshotValidationError | undefined {
  for (let index = 0; index < versions.length; index++) {
    const version = versions[index];
    const result = parseProfileSnapshotJson(version.snapshot_json);
    if (!result.ok) {
      return {
        collection: 'memory_profile_versions',
        index,
        field: 'snapshot_json',
        value: result.value,
        reason: result.reason,
      };
    }
  }
  return undefined;
}

/**
 * 导入消息时按稳定顺序重建连续 1..N 的 seq。
 * 外部备份中的 seq 可能重复、非整数或稀疏；游标分页依赖严格递增的 conversation 内 seq。
 * 排序键：显式合法 seq → created_at → 原数组下标。
 */
function resolveImportMessageSeq(
  messages: Record<string, unknown>[],
): number[] {
  const indexed = messages.map((msg, index) => {
    const explicit = asNumber(msg.seq);
    const hasValidSeq = explicit !== undefined && Number.isInteger(explicit) && explicit > 0;
    return {
      index,
      sortSeq: hasValidSeq ? explicit : Number.POSITIVE_INFINITY,
      createdAt: asString(msg.created_at) || '',
    };
  });

  indexed.sort((a, b) => {
    if (a.sortSeq !== b.sortSeq) return a.sortSeq - b.sortSeq;
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
    return a.index - b.index;
  });

  const seqByOriginalIndex = new Array<number>(messages.length);
  indexed.forEach((item, order) => {
    seqByOriginalIndex[item.index] = order + 1;
  });
  return seqByOriginalIndex;
}

function asFlag(v: unknown): number {
  if (typeof v === 'boolean') return v ? 1 : 0;
  const n = asNumber(v);
  return n && n !== 0 ? 1 : 0;
}

function jsonArrayString(value: unknown): string {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? JSON.stringify(parsed) : '[]';
    } catch {
      return '[]';
    }
  }
  return JSON.stringify(asArray<unknown>(value));
}

/**
 * 将 open_threads 字段规范化为 JSON 字符串。
 * 接受：JSON 字符串（DB 格式）、字符串数组（导出格式）、其他（返回 '[]'）。
 */
function jsonStringArray(value: unknown): string {
  if (Array.isArray(value)) {
    return JSON.stringify(value.filter(item => typeof item === 'string'));
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) {
        return JSON.stringify(parsed.filter(item => typeof item === 'string'));
      }
    } catch {
      // 非法 JSON，返回空数组
    }
  }
  return '[]';
}

/**
 * 从序列化后的 embedding_blob 还原 Buffer。
 * better-sqlite3 的 Buffer 在 JSON.stringify 后变成 { type: 'Buffer', data: [...] }。
 * 也接受 Buffer / Uint8Array / number[] 等格式。
 */
function bufferFromSerialized(value: unknown): Buffer | null {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (Array.isArray(value)) {
    return value.length > 0 ? Buffer.from(value as number[]) : null;
  }
  if (value && typeof value === 'object' && value !== null) {
    const obj = value as { type?: string; data?: unknown };
    if (obj.type === 'Buffer' && Array.isArray(obj.data)) {
      return Buffer.from(obj.data as number[]);
    }
  }
  return null;
}

function jsonRecordString(value: unknown): string {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      const record = asRecord(parsed);
      return record ? JSON.stringify(record) : '{}';
    } catch {
      return '{}';
    }
  }
  return JSON.stringify(asRecord(value) || {});
}

/**
 * 片单依据（记忆 / 消息 id 列表）改写成本次导入的新 id：映射不到的说明对应记忆或对话没导入，
 * 直接丢掉，不留下指向目标实例里其他数据的悬空依据。导出是数组，也接受数据库原样的 JSON 字符串。
 */
function remapWorkSourceIds(value: unknown, idMap: Map<string, string>): string {
  const ids = (JSON.parse(jsonStringArray(value)) as string[])
    .flatMap(id => {
      const mapped = idMap.get(id);
      return mapped ? [mapped] : [];
    });
  return JSON.stringify(mergeIdLists(ids));
}

/**
 * 片单时间戳能解析时统一存成 ISO：first_seen_at 截断片单时用 Date.parse（SQLite 格式会被当成本地时间），
 * 排序按字符串比较，两种格式混存都会错位。解析不了时原样返回（缺失为空串），由调用方回退。
 */
function normalizeWorkTimestamp(value: unknown): string {
  const timestamp = parseStoredTimestamp(value);
  return timestamp === null ? asString(value) : new Date(timestamp).toISOString();
}

function remapSourceMessageIds(value: unknown, messageIdMap: Map<string, string>): string {
  const remapped = remapJsonStringIds(jsonArrayString(value), messageIdMap);
  try {
    const parsed = JSON.parse(remapped) as unknown;
    if (!Array.isArray(parsed)) return '[]';
    const importedMessageIds = new Set(messageIdMap.values());
    return JSON.stringify(parsed.filter(item => typeof item === 'string' && importedMessageIds.has(item)));
  } catch {
    return '[]';
  }
}

/** metadata 中指向其他记忆的字段：归档摘要 ↔ 被覆盖条目、合并结果 ↔ 来源条目 */
const MEMORY_REF_KEYS = ['summarizedBy', 'mergedInto'] as const;
const MEMORY_REF_LIST_KEYS = ['coveredMemoryIds', 'mergedFromIds'] as const;
/** 归档、合并的批次 id：撤销按「角色 + 批次 id」查成员 */
const BATCH_ID_KEYS = ['archiveBatchId', 'mergeBatchId'] as const;

function hasMemoryMetadataReferences(metadata: Record<string, unknown>): boolean {
  return [...MEMORY_REF_KEYS, ...MEMORY_REF_LIST_KEYS, ...BATCH_ID_KEYS, 'supersededBy', 'sourceInvalidation']
    .some(key => metadata[key] !== undefined);
}

/**
 * 导入会给记忆和消息换新 id，metadata 里指向它们的引用要同步改写，否则归档摘要、
 * 合并结果与被覆盖条目之间的链接全部断开：归档列表找不到摘要，Agent 会误判摘要缺失。
 * 批次 id 每次导入都换新，同一份备份导入同一角色两次时两份数据不共享批次，
 * 撤销一个批次不会动到另一份的条目。不在本次导入里的记忆/消息 id 原样保留。
 */
function remapMemoryMetadataReferences(
  metadata: Record<string, unknown>,
  maps: {
    memoryIdMap: Map<string, string>;
    messageIdMap: Map<string, string>;
    batchIdMap: Map<string, string>;
  },
): Record<string, unknown> {
  const remapId = (map: Map<string, string>, value: unknown) =>
    typeof value === 'string' ? map.get(value) ?? value : value;
  const remapList = (map: Map<string, string>, value: unknown) =>
    Array.isArray(value) ? value.map(item => remapId(map, item)) : value;
  const next: Record<string, unknown> = { ...metadata };

  for (const key of MEMORY_REF_KEYS) {
    if (key in next) next[key] = remapId(maps.memoryIdMap, next[key]);
  }
  for (const key of MEMORY_REF_LIST_KEYS) {
    if (key in next) next[key] = remapList(maps.memoryIdMap, next[key]);
  }
  for (const key of BATCH_ID_KEYS) {
    const batchId = next[key];
    if (typeof batchId !== 'string' || !batchId) continue;
    let mapped = maps.batchIdMap.get(batchId);
    if (!mapped) {
      mapped = crypto.randomUUID();
      maps.batchIdMap.set(batchId, mapped);
    }
    next[key] = mapped;
  }

  const supersededBy = asRecord(next.supersededBy);
  if (supersededBy) {
    next.supersededBy = {
      ...supersededBy,
      ...('memoryId' in supersededBy ? { memoryId: remapId(maps.memoryIdMap, supersededBy.memoryId) } : {}),
      ...('sourceMsgIds' in supersededBy ? { sourceMsgIds: remapList(maps.messageIdMap, supersededBy.sourceMsgIds) } : {}),
    };
  }
  const sourceInvalidation = asRecord(next.sourceInvalidation);
  if (sourceInvalidation) {
    next.sourceInvalidation = {
      ...sourceInvalidation,
      ...('messageId' in sourceInvalidation ? { messageId: remapId(maps.messageIdMap, sourceInvalidation.messageId) } : {}),
      ...('replacementMessageId' in sourceInvalidation
        ? { replacementMessageId: remapId(maps.messageIdMap, sourceInvalidation.replacementMessageId) }
        : {}),
    };
  }
  return next;
}

function includeParam(value: string | null): boolean {
  return value !== '0';
}

function normalizeImportedBinding(row: Record<string, unknown>): { model: string; preset_id: string } | null {
  const model = asString(row.model).trim();
  const presetId = asString(row.preset_id).trim();
  if (!model || !presetId) return null;
  return { model, preset_id: presetId };
}

function collectModelPresetBindingsFromPayload(payload: ImportPayload): Record<string, unknown>[] {
  const fromAll = asRecordArray<Record<string, unknown>>(payload.character_model_preset_bindings);
  const fromSingle = asRecordArray<Record<string, unknown>>(payload.model_preset_bindings);
  if (fromAll.length === 0 && fromSingle.length === 0) return [];

  const impliedCharacterId = asString(asRecord(payload.character)?.id);
  const singleWithCharacterId = fromSingle.map(row => (
    impliedCharacterId && !asString(row.character_id)
      ? { ...row, character_id: impliedCharacterId }
      : row
  ));
  return [...fromAll, ...singleWithCharacterId];
}

function readOverlayModelPresetBindings(
  payload: ImportPayload,
): Array<{ model: string; preset_id: string }> | undefined {
  const hasSingle = Array.isArray(payload.model_preset_bindings);
  const hasAll = Array.isArray(payload.character_model_preset_bindings);
  if (!hasSingle && !hasAll) return undefined;

  const characterId = asString(asRecord(payload.character)?.id)
    || asString(asArray<Record<string, unknown>>(payload.characters)[0]?.id);
  const rows = collectModelPresetBindingsFromPayload(payload);
  const filtered = characterId
    ? rows.filter(row => !asString(row.character_id) || asString(row.character_id) === characterId)
    : rows;
  return filtered
    .map(normalizeImportedBinding)
    .filter((row): row is { model: string; preset_id: string } => row !== null);
}

function getCharacterDraft(payload: ImportPayload): CharacterDraft | null {
  const draft = normalizeCharacterCard(payload)
    ?? (() => {
      const firstCharacter = asArray<Record<string, unknown>>(payload.characters)[0];
      return firstCharacter ? normalizeCharacterCard({ character: firstCharacter }) : null;
    })();
  if (!draft) return null;

  const overlayBindings = readOverlayModelPresetBindings(payload);
  return overlayBindings ? { ...draft, model_preset_bindings: overlayBindings } : draft;
}

function getCharactersToImport(payload: ImportPayload, includeCharacter: boolean): Record<string, unknown>[] {
  if (!includeCharacter) return [];

  const normalizedCard = normalizeCharacterCard(payload);
  const singleCharacter = asRecord(payload.character);
  const characters = asRecordArray<Record<string, unknown>>(payload.characters);

  if (characters.length > 0) return characters;
  if (singleCharacter) return [singleCharacter];
  return normalizedCard ? [normalizedCard as unknown as Record<string, unknown>] : [];
}

function createEmptyResults() {
  return {
    imported: 0,
    skipped: 0,
    memoriesImported: 0,
    conversationsImported: 0,
    conversationsSkipped: 0,
    messagesImported: 0,
    profilesImported: 0,
    profileVersionsImported: 0,
    embeddingsImported: 0,
    memoryConfigsImported: 0,
    modelPresetBindingsImported: 0,
    worksImported: 0,
    // 同名冲突重命名后的角色列表，便于前端提示用户「这些角色已重命名导入」。
    warnings: [] as Array<
      { type: 'character_renamed'; originalName: string; newName: string }
      | { type: 'preset_missing'; presetId: string; message: string }
    >,
  };
}

/**
 * POST /api/import  — 导入角色、记忆和对话
 * Body: JSON 文件内容（单角色或全量格式）
 * 策略：
 *   - 角色：按名称去重，已存在同名角色则跳过（不覆盖），记录 id 映射
 *   - 记忆：全量追加
 *   - 对话：导入时重建对话和消息 ID，避免和现有数据冲突
 */
// 导入文件体积上限：200MB。
// 合法的大库备份（多角色 + 长期对话 + 记忆）可能接近或超过 100MB；
// 200MB 在现代服务器内存下可安全解析，同时仍能挡住明显异常的请求。
const MAX_IMPORT_BYTES = 200 * 1024 * 1024;

export async function POST(request: NextRequest) {
  const unauthorized = await requireAuth(request);
  if (unauthorized) return unauthorized;

  // 提前用 Content-Length 拒绝超大请求，避免先把整个 body 读进内存才发现超限。
  // 注：恶意 client 可能伪造 / 省略 Content-Length，因此这只是第一道闸门。
  const contentLength = Number(request.headers.get('content-length') || '0');
  if (contentLength > MAX_IMPORT_BYTES) {
    return NextResponse.json({ error: '导入文件过大' }, { status: 413 });
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return NextResponse.json({ error: '读取请求体失败' }, { status: 400 });
  }

  // 二次校验：即使缺失 Content-Length，也要在解析 JSON 前拦截超大 body。
  if (Buffer.byteLength(raw, 'utf8') > MAX_IMPORT_BYTES) {
    return NextResponse.json({ error: '导入文件过大' }, { status: 413 });
  }

  let payload: ImportPayload;
  try {
    payload = JSON.parse(raw) as ImportPayload;
  } catch {
    return NextResponse.json({ error: '无效的 JSON 格式' }, { status: 400 });
  }
  // 合法 JSON 不一定是对象：null / 数组 / 字符串 / 数字会让后续按字段读取抛 TypeError。
  if (!asRecord(payload)) {
    return NextResponse.json({ error: '导入数据必须是 JSON 对象' }, { status: 400 });
  }

  // ── 版本号校验 ──────────────────────────────────────────────
  // 拒绝读不懂的未来版本，避免新格式字段被旧代码忽略后写出半成品数据。
  // 没有 version 字段视为 v1 兼容，老导出文件继续可用。
  if (typeof payload.version === 'number' && payload.version > EXPORT_VERSION) {
    return NextResponse.json(
      {
        error: `导出文件版本（v${payload.version}）高于当前应用支持的版本（v${EXPORT_VERSION}），请升级应用后再导入`,
      },
      { status: 400 },
    );
  }

  const { searchParams } = request.nextUrl;
  const target_character_id = searchParams.get('target_character_id')?.trim() || '';
  const includeCharacter = includeParam(searchParams.get('include_character'));
  const includeMemories = includeParam(searchParams.get('include_memories'));
  const includeConversations = includeParam(searchParams.get('include_conversations'));
  const includeProfiles = includeParam(searchParams.get('include_profiles'));
  // embedding 默认不导入：与导出端对称，向量索引可重建且体积庞大。
  // 需要导入索引的用户可显式传 include_embeddings=1。
  const includeEmbeddings = includeMemories && searchParams.get('include_embeddings') === '1';
  const characterDraft = target_character_id && includeCharacter ? getCharacterDraft(payload) : null;

  const memoriesToImport: Record<string, unknown>[] = includeMemories
    ? asRecordArray<Record<string, unknown>>(payload.memories)
    : [];
  const conversationsToImport: ConversationWithMessages[] = includeConversations
    ? asRecordArray<ConversationWithMessages>(payload.conversations)
    : [];
  const charactersToImport: Record<string, unknown>[] = target_character_id
    ? []
    : getCharactersToImport(payload, includeCharacter);

  // 画像：单角色格式是单个对象（memory_profile），全量格式是数组（memory_profiles）。
  // 统一收集成数组，导入时按 character_id 重映射。
  const profilesToImport: Record<string, unknown>[] = includeProfiles
    ? [
        ...asRecordArray<Record<string, unknown>>(payload.memory_profiles),
        ...asRecordArray<Record<string, unknown>>([payload.memory_profile]),
      ]
    : [];
  const profileVersionsToImport: Record<string, unknown>[] = includeProfiles
    ? asRecordArray<Record<string, unknown>>(payload.memory_profile_versions)
    : [];
  const embeddingsToImport: Record<string, unknown>[] = includeEmbeddings
    ? asRecordArray<Record<string, unknown>>(payload.memory_embeddings)
    : [];
  // 作品片单跟着记忆导入，与导出端对称：片单依据指向记忆，二者分开迁移会让依据悬空。
  // 可选字段：v1~v3 旧备份没有 works，导入照常成功，片单保持为空。
  const worksToImport: Record<string, unknown>[] = includeMemories
    ? asRecordArray<Record<string, unknown>>(payload.works)
    : [];
  // 角色级记忆配置：单角色字段 character_memory_config，全量 character_memory_configs。
  // 与角色绑定；导入时按 idMap / target_character_id 重映射。可选字段，旧备份无此字段则空数组。
  const configsToImport: Record<string, unknown>[] = [
    ...asRecordArray<Record<string, unknown>>(payload.character_memory_configs),
    ...asRecordArray<Record<string, unknown>>([payload.character_memory_config]),
  ];
  const modelPresetBindingsToImport = collectModelPresetBindingsFromPayload(payload);
  const includePresets = includeCharacter || modelPresetBindingsToImport.length > 0;
  const presetsToImport = includePresets ? asRecordArray<Record<string, unknown>>(payload.prompt_presets) : [];
  const presetEntriesToImport = includePresets ? asRecordArray<Record<string, unknown>>(payload.prompt_preset_entries) : [];
  const presetIds = new Set(presetsToImport.map(row => asString(row.id)));
  if (presetsToImport.some(row => !asString(row.id) || !asString(row.name))
    || presetIds.size !== presetsToImport.length
    || presetEntriesToImport.some(row => !presetIds.has(asString(row.preset_id))
      || !MESSAGE_ROLES.includes(row.role as typeof MESSAGE_ROLES[number]))) {
    return NextResponse.json({ error: '导入数据包含非法预设或预设条目' }, { status: 400 });
  }
  // 备份保存的是数据库 JSON 列；同时接受原生对象，拒绝损坏字段以免丢失导入说明或触发条件。
  const presetJsonFields = [
    { rows: presetsToImport, key: 'import_warnings', schema: presetImportWarningsSchema, fallback: [] },
    { rows: presetEntriesToImport, key: 'injection_trigger', schema: presetInjectionTriggerSchema, fallback: [] },
  ];
  for (const field of presetJsonFields) {
    for (const [index, row] of field.rows.entries()) {
      let value: unknown = Object.hasOwn(row, field.key) ? row[field.key] : field.fallback;
      if (typeof value === 'string') {
        try {
          value = JSON.parse(value) as unknown;
        } catch {
          return NextResponse.json({ error: `导入数据 ${field.key}[${index}] JSON 无效` }, { status: 400 });
        }
      }
      const validated = field.schema.safeParse(value);
      if (!validated.success) {
        return NextResponse.json({ error: `导入数据 ${field.key}[${index}] 字段无效` }, { status: 400 });
      }
      row[field.key] = JSON.stringify(validated.data);
    }
  }
  for (const [index, preset] of presetsToImport.entries()) {
    let extensions: unknown = Object.hasOwn(preset, 'extensions') ? preset.extensions : {};
    if (typeof extensions === 'string') {
      try {
        extensions = JSON.parse(extensions) as unknown;
      } catch {
        return NextResponse.json({ error: `导入数据 extensions[${index}] JSON 无效` }, { status: 400 });
      }
    }
    if (!asRecord(extensions)) {
      return NextResponse.json({ error: `导入数据 extensions[${index}] 字段无效` }, { status: 400 });
    }
    preset.extensions = extensions;
  }

  const enumValidationError = findImportEnumValidationError(conversationsToImport, memoriesToImport);
  if (enumValidationError) {
    return NextResponse.json(
      { error: '导入数据包含非法枚举值', ...enumValidationError },
      { status: 400 },
    );
  }

  const snapshotValidationError = findImportProfileSnapshotValidationError(profileVersionsToImport);
  if (snapshotValidationError) {
    return NextResponse.json(
      { error: '导入数据包含非法画像快照', ...snapshotValidationError },
      { status: 400 },
    );
  }

  if (
    target_character_id &&
    !characterDraft &&
    memoriesToImport.length === 0 &&
    conversationsToImport.length === 0 &&
    profilesToImport.length === 0 &&
    profileVersionsToImport.length === 0 &&
    embeddingsToImport.length === 0 &&
    worksToImport.length === 0 &&
    configsToImport.length === 0 &&
    modelPresetBindingsToImport.length === 0
  ) {
    return NextResponse.json({ error: '没有可导入的内容' }, { status: 400 });
  }

  const db = getDb();
  const findCharacterById = db.prepare('SELECT id FROM characters WHERE id = ?');
  const characterExists = (id: string) => Boolean(findCharacterById.get(id));
  if (target_character_id) {
    if (!characterExists(target_character_id)) {
      return NextResponse.json({ error: '目标角色不存在' }, { status: 404 });
    }
  }

  const { results, resolvePresetId, indexingQueued } = importPayload({
    db,
    characterExists,
    charactersToImport,
    memoriesToImport,
    conversationsToImport,
    profilesToImport,
    profileVersionsToImport,
    embeddingsToImport,
    worksToImport,
    configsToImport,
    modelPresetBindingsToImport,
    presetsToImport,
    presetEntriesToImport,
    target_character_id,
    includeCharacter,
    rawPayload: payload,
  });
  if (indexingQueued > 0) triggerMemoryIndexProcessing();

  const draftSource = asRecord(payload.character) ?? asArray<Record<string, unknown>>(payload.characters)[0];
  const mappedDraft = characterDraft ? {
    ...characterDraft,
    ...(draftSource && Object.hasOwn(draftSource, 'active_preset_id')
      ? { active_preset_id: resolvePresetId(draftSource.active_preset_id) } : {}),
    ...(characterDraft.model_preset_bindings ? {
      model_preset_bindings: characterDraft.model_preset_bindings.flatMap(binding => {
        const presetId = resolvePresetId(binding.preset_id);
        return presetId ? [{ ...binding, preset_id: presetId }] : [];
      }),
    } : {}),
  } : null;
  return NextResponse.json({
    ok: true,
    ...results,
    ...(mappedDraft ? { characterDraft: mappedDraft } : {}),
  });
}

/**
 * 同名角色追加后缀，确保导入不会把不同来源的同名角色静默合并到同一目标。
 * 例：「艾莉丝」存在时，导入新角色会变成「艾莉丝（导入-1717000000000）」。
 */
function makeUniqueCharacterName(characterExistsByName: (name: string) => boolean, baseName: string): string {
  const safeBase = baseName || '导入角色';
  const candidate = `${safeBase}（导入-${Date.now()}）`;
  // 极端情况下时间戳碰撞，附加短随机串兜底
  if (!characterExistsByName(candidate)) return candidate;
  return `${candidate}-${Math.random().toString(36).slice(2, 6)}`;
}

function importPayload({
  db,
  characterExists,
  charactersToImport,
  memoriesToImport,
  conversationsToImport,
  profilesToImport,
  profileVersionsToImport,
  embeddingsToImport,
  worksToImport,
  configsToImport,
  modelPresetBindingsToImport,
  presetsToImport,
  presetEntriesToImport,
  target_character_id,
  includeCharacter,
  rawPayload,
}: {
  db: ReturnType<typeof getDb>;
  characterExists: (id: string) => boolean;
  charactersToImport: Record<string, unknown>[];
  memoriesToImport: Record<string, unknown>[];
  conversationsToImport: ConversationWithMessages[];
  profilesToImport: Record<string, unknown>[];
  profileVersionsToImport: Record<string, unknown>[];
  embeddingsToImport: Record<string, unknown>[];
  worksToImport: Record<string, unknown>[];
  configsToImport: Record<string, unknown>[];
  modelPresetBindingsToImport: Record<string, unknown>[];
  presetsToImport: Record<string, unknown>[];
  presetEntriesToImport: Record<string, unknown>[];
  target_character_id?: string;
  includeCharacter: boolean;
  rawPayload: ImportPayload;
}) {
  const now = new Date().toISOString();
  const results = createEmptyResults();
  const idMap = new Map<string, string>(); // 原 character id → 新 id
  const messageIdMap = new Map<string, string>(); // 原消息 id → 新消息 id
  // 链式备份展开后，同一来源会在多份对话中出现。仅收集画像引用的消息，并按备份角色隔开。
  const profileSourceCopiesByCharacter = new Map<string, Map<string, string[]>>();
  for (const row of [...profilesToImport, ...profileVersionsToImport]) {
    const sources = parseProfileSourceMessageIds(row.source_msg_ids);
    if (!sources) continue;
    const characterId = asString(row.character_id);
    let copiesById = profileSourceCopiesByCharacter.get(characterId);
    if (!copiesById) {
      copiesById = new Map();
      profileSourceCopiesByCharacter.set(characterId, copiesById);
    }
    for (const id of sources.flat()) {
      if (!copiesById.has(id)) copiesById.set(id, []);
    }
  }
  const summaryMetadataToRemap: Array<{
    messageId: string;
    metadata: ReturnType<typeof parseMessageMetadata>;
    conversationMessageIdMap: Map<string, string>;
  }> = [];
  const memoryIdMap = new Map<string, string>(); // 原记忆 id → 新记忆 id（embedding 导入需要）
  const importedActiveMemories: Array<{ memoryId: string; characterId: string }> = [];
  let indexingQueued = 0;
  const presetIdMap = new Map<string, string>();
  const missingPresetIds = new Set<string>();
  const hasPresetTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='prompt_presets'").get());
  const resolvePresetId = (value: unknown): string | null => {
    const oldId = asString(value);
    if (!oldId) return null;
    if (oldId === '__none__') return oldId;
    const mapped = presetIdMap.get(oldId);
    if (mapped) return mapped;
    // 旧备份没有预设本体时，只复用目标实例实际存在的预设。
    if (hasPresetTable && db.prepare('SELECT 1 FROM prompt_presets WHERE id = ?').get(oldId)) return oldId;
    if (!missingPresetIds.has(oldId)) {
      missingPresetIds.add(oldId);
      results.warnings.push({ type: 'preset_missing', presetId: oldId,
        message: `备份未包含预设 ${oldId}，目标实例也不存在；该预设选择未恢复，请从源实例重新导出完整备份。` });
    }
    return null;
  };

  const findCharacterByName = db.prepare('SELECT id FROM characters WHERE name = ?');
  const characterExistsByName = (name: string) => Boolean(findCharacterByName.get(name));
  const insertCharacter = db.prepare(`
    INSERT INTO characters (
      id, name, avatar_url, basic_info, personality, scenario, greeting,
      example_dialogue, system_prompt, other_info, image_tags, user_image_tags, image_prompt_other_requirements,
      memory_chat_injection_mode, created_at, updated_at,
      background_model, image_prompt_model, background_provider_id,
      background_reasoning_by_model, image_prompt_reasoning_by_model,
      active_preset_id, sort_order
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertConversation = db.prepare(`
    INSERT INTO conversations (id, character_id, title, ignore_memory, created_at, updated_at, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const insertMessage = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, metadata, seq)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertMemory = db.prepare(`
    INSERT INTO memories (
      id, character_id, category, content, confidence, tags, source_msg_ids,
      memory_kind, importance, emotional_weight, status, pinned, last_used_at,
      usage_count, metadata, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const upsertProfile = db.prepare(`
    INSERT INTO character_memory_profiles (
      character_id, profile_name, relationship_state, recent_story_state,
      emotional_baseline, open_threads, user_profile_summary, pinned_summary, updated_at, source_time, source_msg_ids
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(character_id) DO UPDATE SET
      profile_name = excluded.profile_name,
      relationship_state = excluded.relationship_state,
      recent_story_state = excluded.recent_story_state,
      emotional_baseline = excluded.emotional_baseline,
      open_threads = excluded.open_threads,
      user_profile_summary = excluded.user_profile_summary,
      pinned_summary = excluded.pinned_summary,
      updated_at = excluded.updated_at,
      source_time = excluded.source_time,
      source_msg_ids = excluded.source_msg_ids
  `);
  const findProfileVersion = db.prepare(
    'SELECT id FROM character_memory_profile_versions WHERE character_id = ? AND version_number = ?',
  );
  const insertProfileVersion = db.prepare(`
    INSERT INTO character_memory_profile_versions (
      character_id, version_number, snapshot_json, reason, task_id, created_at, source_time, source_msg_ids, superseded
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const upsertEmbedding = db.prepare(`
    INSERT INTO memory_embeddings (
      memory_id, character_id, provider, model, dimension, embedding_blob,
      normalized, embedding_text_hash, status, error_message, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(memory_id, provider, model, dimension) DO UPDATE SET
      embedding_blob = excluded.embedding_blob,
      normalized = excluded.normalized,
      embedding_text_hash = excluded.embedding_text_hash,
      status = excluded.status,
      error_message = excluded.error_message,
      updated_at = excluded.updated_at
  `);
  const upsertMemoryConfig = db.prepare(`
    INSERT INTO character_memory_configs (
      character_id, enabled, memory_package_token_budget, profile_token_budget,
      pinned_token_budget, open_threads_token_budget, retrieval_token_budget,
      memory_max_inject_override, vector_enabled_override, reranker_enabled_override,
      vector_top_k_override, reranker_top_k_override, embedding_model_override,
      reranker_model_override, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(character_id) DO UPDATE SET
      enabled = excluded.enabled,
      memory_package_token_budget = excluded.memory_package_token_budget,
      profile_token_budget = excluded.profile_token_budget,
      pinned_token_budget = excluded.pinned_token_budget,
      open_threads_token_budget = excluded.open_threads_token_budget,
      retrieval_token_budget = excluded.retrieval_token_budget,
      memory_max_inject_override = excluded.memory_max_inject_override,
      vector_enabled_override = excluded.vector_enabled_override,
      reranker_enabled_override = excluded.reranker_enabled_override,
      vector_top_k_override = excluded.vector_top_k_override,
      reranker_top_k_override = excluded.reranker_top_k_override,
      embedding_model_override = excluded.embedding_model_override,
      reranker_model_override = excluded.reranker_model_override,
      updated_at = excluded.updated_at
  `);

  const importAll = db.transaction(() => {
    // 新 ID 保留旧条目的相对顺序，同时用于恢复插件绑定。
    const orderedEntries = [...presetEntriesToImport].sort((a, b) => {
      const left = asString(a.id);
      const right = asString(b.id);
      return left < right ? -1 : left > right ? 1 : 0;
    });
    const entryIds = orderedEntries.map(() => crypto.randomUUID()).sort();
    const entryIdMap = new Map(orderedEntries.map((entry, index) => [asString(entry.id), entryIds[index]]));
    // 先恢复预设再写角色选择；创建独立 ID，避免覆盖目标实例同 ID 的预设。
    for (const preset of presetsToImport) {
      const newId = crypto.randomUUID();
      presetIdMap.set(asString(preset.id), newId);
      db.prepare(`INSERT INTO prompt_presets
        (id, name, description, is_built_in, story_plot_strip, strip_tags, import_warnings, extensions, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(newId, asString(preset.name), asString(preset.description),
          asFlag(preset.is_built_in), asFlag(preset.story_plot_strip), jsonArrayString(preset.strip_tags),
          asString(preset.import_warnings), JSON.stringify(remapPresetExtensions(preset.extensions, entryIdMap)),
          asString(preset.created_at) || now, asString(preset.updated_at) || now);
    }
    // 条目排序以 sort_order、id 为准；重新分配 UUID 时保留原 ID 的相对顺序，
    // 避免相同 sort_order 的条目在恢复后随机换序，改变角色指令。
    for (const [index, entry] of orderedEntries.entries()) {
      db.prepare(`INSERT INTO prompt_preset_entries
        (id, preset_id, name, role, content, is_marker, marker_key, is_system_prompt,
         injection_position, injection_depth, injection_order, forbid_overrides, injection_trigger, enabled,
         sort_order, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          entryIds[index], presetIdMap.get(asString(entry.preset_id)), asString(entry.name), asString(entry.role),
          asString(entry.content), asFlag(entry.is_marker), asString(entry.marker_key) || null,
          asFlag(entry.is_system_prompt), asNumber(entry.injection_position) ?? 0,
          asNumber(entry.injection_depth) ?? 4, asNumber(entry.injection_order) ?? 100,
          asFlag(entry.forbid_overrides), asString(entry.injection_trigger), entry.enabled === undefined ? 1 : asFlag(entry.enabled),
          asNumber(entry.sort_order) ?? 0, asString(entry.created_at) || now, asString(entry.updated_at) || now);
    }
    // ── 导入角色 ────────────────────────────────────────────────
    // 导入的角色整体排到列表最前（与新建角色一致），组内按备份的 sort_order 还原拖拽顺序；
    // 旧备份没有该字段时按导出顺序（导出按最近更新排序，与列表的次级排序一致）。
    // 「最前」按侧栏顶层算（未分组角色与分组），组内成员的 sort_order 是组内顺序，不参与比较。
    const minTopSort = minTopLevelSortOrder(db);
    const firstImportedSort = minTopSort === null ? 0 : minTopSort - charactersToImport.length;
    const characterSortRank = new Map(
      charactersToImport
        .map((char, index) => ({ char, index, order: asNumber(char.sort_order) ?? 0 }))
        .sort((a, b) => a.order - b.order || a.index - b.index)
        .map(({ char }, rank) => [char, rank]),
    );
    // 用 asString / asArray 替换原先的 `as string` 断言，确保即使输入 JSON
    // 把字段类型恶意改成对象 / 数字，也不会污染 SQLite 参数或导致运行时异常。
    for (const char of charactersToImport) {
      const charName = asString(char.name);
      const charId = asString(char.id);

      // 重要：原先「同名跳过 + 复用现有 id」会把不同来源的同名角色静默合并到同一目标，
      // 导致后续记忆 / 对话被错误地挂到不属于它们的角色上。
      // 现在改为：检测到同名时，给新导入的角色追加后缀创建独立记录，并在 warnings 里告知调用方。
      const existingByName = charName
        ? findCharacterByName.get(charName) as { id: string } | undefined
        : undefined;

      const finalName = existingByName
        ? makeUniqueCharacterName(characterExistsByName, charName)
        : (charName || '导入角色');

      if (existingByName) {
        results.warnings.push({
          type: 'character_renamed',
          originalName: charName,
          newName: finalName,
        });
      }

      const newId = crypto.randomUUID().slice(0, 12);
      if (charId) idMap.set(charId, newId);

      insertCharacter.run(
        newId,
        finalName,
        asString(char.avatar_url) || null,
        asString(char.basic_info),
        asString(char.personality),
        asString(char.scenario),
        asString(char.greeting),
        asString(char.example_dialogue),
        asString(char.system_prompt),
        asString(char.other_info),
        asString(char.image_tags),
        asString(char.user_image_tags),
        asString(char.image_prompt_other_requirements),
        normalizeCharacterMemoryChatInjectionMode(char.memory_chat_injection_mode),
        asString(char.created_at) || now,
        now,
        asString(char.background_model),
        asString(char.image_prompt_model),
        asString(char.background_provider_id),
        serializeReasoningMap(char.background_reasoning_by_model),
        serializeReasoningMap(char.image_prompt_reasoning_by_model),
        resolvePresetId(char.active_preset_id),
        firstImportedSort + (characterSortRank.get(char) ?? 0),
      );
      results.imported++;
    }

    // ── 导入对话和消息 ──────────────────────────────────────────
    for (const conv of conversationsToImport) {
      // 解析 character_id：优先用 idMap 映射后的新 id
      const convCharId = asString(conv.character_id);
      const newCharId = target_character_id || idMap.get(convCharId) || convCharId;

      // 确认角色存在
      if (!characterExists(newCharId)) {
        results.conversationsSkipped++;
        continue;
      }

      const newConvId = crypto.randomUUID().slice(0, 12);

      insertConversation.run(
        newConvId,
        newCharId,
        asString(conv.title) || '导入的对话',
        asFlag(conv.ignore_memory),
        asString(conv.created_at) || now,
        asString(conv.updated_at) || now,
        // 备份里带了拖拽排序就沿用；旧备份没有该字段时全为 0，列表退回按最近更新排序
        Number.isSafeInteger(conv.sort_order) ? conv.sort_order as number : 0,
      );
      results.conversationsImported++;

      // 导入该对话的消息
      const messages = asRecordArray<Record<string, unknown>>(conv.messages);
      const conversationMessageIdMap = new Map<string, string>();
      const profileSourceCopies = profileSourceCopiesByCharacter.get(convCharId);
      // 始终按稳定顺序重建 1..N，避免外部重复/非整数/稀疏 seq 破坏游标分页。
      const seqByIndex = resolveImportMessageSeq(messages);
      for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
        const msg = messages[messageIndex];
        const newMsgId = crypto.randomUUID().slice(0, 12);
        const originalMsgId = asString(msg.id);
        if (originalMsgId) {
          messageIdMap.set(originalMsgId, newMsgId);
          conversationMessageIdMap.set(originalMsgId, newMsgId);
          profileSourceCopies?.get(originalMsgId)?.push(newMsgId);
        }

        // 导入包属于外部信任边界：不复用其中的 token_count/provenance，按当前
        // 服务端算法和实际 content/attachments 重新生成可信计数。
        const role = (asString(msg.role) || 'user') as (typeof MESSAGE_ROLES)[number];
        const content = asString(msg.content);
        const metadata = parseMessageMetadata(msg.metadata);
        // attachments 同样来自导入包：不是数组、或混有 null / 非对象元素时，token 计数和之后的
        // 聊天渲染都会在读取附件字段时抛 TypeError，这里按对象数组收口（合法附件原样保留）
        if (metadata.attachments !== undefined) {
          metadata.attachments = asRecordArray(metadata.attachments);
        }
        const tokenResult = createMessageTokenCount(content, role, metadata.attachments);
        const importedMetadata = metadataWithTokenCountProvenance(metadata, tokenResult.provenance);
        const metaStr = JSON.stringify(importedMetadata);
        if (metadata.summaryCoverageVersion === 1 && Array.isArray(metadata.summarizedIds)) {
          summaryMetadataToRemap.push({ messageId: newMsgId, metadata: importedMetadata, conversationMessageIdMap });
        }

        insertMessage.run(
          newMsgId,
          newConvId,
          role,
          content,
          tokenResult.tokenCount,
          asString(msg.created_at) || now,
          metaStr,
          seqByIndex[messageIndex],
        );
        results.messagesImported++;
      }
    }

    // 完成全部消息 ID 映射后恢复总结覆盖范围。链式对话导出会将祖先消息复制
    // 到每个独立对话，优先使用本对话的副本 ID，避免指向其他导入对话。
    if (summaryMetadataToRemap.length > 0) {
      const updateSummaryMetadata = db.prepare('UPDATE messages SET metadata = ? WHERE id = ?');
      for (const summary of summaryMetadataToRemap) {
        summary.metadata.summarizedIds = [...new Set((summary.metadata.summarizedIds ?? [])
          .flatMap(id => {
            const mapped = summary.conversationMessageIdMap.get(id) || messageIdMap.get(id);
            return mapped ? [mapped] : [];
          }))];
        updateSummaryMetadata.run(JSON.stringify(summary.metadata), summary.messageId);
      }
    }

    // ── 导入记忆 ────────────────────────────────────────────────
    // 同时建立 memoryIdMap，供后续 embedding 导入关联新记忆 id。
    // metadata 里的记忆引用可能指向数组里更靠后的条目，所以全部插入后再统一改写。
    const memoryMetadataToRemap: Array<{ memoryId: string; metadata: Record<string, unknown> }> = [];
    for (const mem of memoriesToImport) {
      const originalCharId = asString(mem.character_id);
      const newCharId = target_character_id || idMap.get(originalCharId) || originalCharId;

      if (!characterExists(newCharId)) continue;

      const newMemId = crypto.randomUUID().slice(0, 12);
      const originalMemId = asString(mem.id);
      if (originalMemId) memoryIdMap.set(originalMemId, newMemId);

      const category = normalizeMemoryCategory(asString(mem.category) || '话题历史');
      const defaults = inferMemoryDefaults(category);
      const metadataJson = jsonRecordString(mem.metadata);
      const metadata = JSON.parse(metadataJson) as Record<string, unknown>;
      if (hasMemoryMetadataReferences(metadata)) memoryMetadataToRemap.push({ memoryId: newMemId, metadata });
      const status = asString(mem.status) || 'active';
      if (status === 'active') importedActiveMemories.push({ memoryId: newMemId, characterId: newCharId });
      insertMemory.run(
        newMemId,
        newCharId,
        category,
        asString(mem.content),
        asNumber(mem.confidence) ?? 0.8,
        jsonArrayString(mem.tags),
        remapSourceMessageIds(mem.source_msg_ids, messageIdMap),
        asString(mem.memory_kind) || defaults.memory_kind,
        asNumber(mem.importance) ?? defaults.importance,
        asNumber(mem.emotional_weight) ?? defaults.emotional_weight,
        status,
        asFlag(mem.pinned),
        asString(mem.last_used_at) || null,
        asNumber(mem.usage_count) ?? 0,
        metadataJson,
        asString(mem.created_at) || now,
        now,
      );
      results.memoriesImported++;
    }

    if (memoryMetadataToRemap.length > 0) {
      const updateMemoryMetadata = db.prepare('UPDATE memories SET metadata = ? WHERE id = ?');
      const batchIdMap = new Map<string, string>();
      for (const { memoryId, metadata } of memoryMetadataToRemap) {
        const remapped = remapMemoryMetadataReferences(metadata, { memoryIdMap, messageIdMap, batchIdMap });
        updateMemoryMetadata.run(JSON.stringify(remapped), memoryId);
      }
    }

    // ── 导入作品片单 ────────────────────────────────────────────
    // 放在记忆和消息之后：依据要用完整的 memoryIdMap / messageIdMap 改写。
    // 每行换新 id，character_id 按 idMap / target_character_id 重映射；类型、状态不认识或名称为空的行跳过。
    // 墓碑 dismissed_at 保留（否则自动更新会把主人移除的作品加回来），first_seen_at 决定
    // 历史重新生成时片单截到哪里，也保留；这几个时间戳能解析时统一转成 ISO。
    // 文本字段按 WORK_FIELD_LIMITS 截断，与自动更新口径一致。
    // 有片单时才 prepare：片单表由 migrate 建立，没有片单的导入不依赖它。
    if (worksToImport.length > 0) {
      const insertWork = db.prepare(`
        INSERT INTO character_works (
          id, character_id, work_type, title, aliases, status, rating, progress, note,
          source_memory_ids, source_msg_ids, first_seen_at, dismissed_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const resolveWorkCharId = (work: Record<string, unknown>) => {
        const originalCharId = asString(work.character_id);
        return target_character_id || idMap.get(originalCharId) || originalCharId;
      };

      // 去重只对照本次导入之前目标里已有的条目（含已移除）：导入到已有角色、目标里已有这部作品时保留原条目。
      // 备份内部的多行原样写入、与源库一致——若把本次刚写入的行也算进去，备份里已移除的《Her》
      // 会挡掉同一份备份里在看的《她》（别名 Her）。循环前一次性按（角色, 类型）收好已有名称和别名的
      // 归一化结果，循环里只查内存，整体线性。
      const workKey = (characterId: string, workType: string) => `${characterId}\u0000${workType}`;
      const existingWorkNames = new Map<string, Set<string>>();
      const selectExistingWorks = db.prepare(
        'SELECT work_type, title, aliases, status FROM character_works WHERE character_id = ?',
      );
      for (const characterId of new Set(worksToImport.map(resolveWorkCharId))) {
        const rows = selectExistingWorks.all(characterId) as Array<{
          work_type: string;
          title: string;
          aliases: string;
          status: string;
        }>;
        for (const row of rows) {
          // 与 parseWorkRow 一致：类型或状态不认识的行不参与匹配
          if (!isWorkType(row.work_type) || !isWorkStatus(row.status)) continue;
          const key = workKey(characterId, row.work_type);
          let names = existingWorkNames.get(key);
          if (!names) {
            names = new Set();
            existingWorkNames.set(key, names);
          }
          for (const name of [row.title, ...(JSON.parse(jsonStringArray(row.aliases)) as string[])]) {
            const normalized = normalizeWorkTitle(name);
            if (normalized) names.add(normalized);
          }
        }
      }

      for (const work of worksToImport) {
        const newCharId = resolveWorkCharId(work);
        if (!characterExists(newCharId)) continue;
        if (!isWorkType(work.work_type) || !isWorkStatus(work.status)) continue;
        const title = clipWorkText(cleanWorkTitle(asString(work.title)), WORK_FIELD_LIMITS.title);
        if (!isUsableWorkTitle(title)) continue;
        const aliases = cleanWorkAliases(
          (JSON.parse(jsonStringArray(work.aliases)) as string[])
            .map(alias => clipWorkText(cleanWorkTitle(alias), WORK_FIELD_LIMITS.alias)),
          title,
        ).slice(0, WORK_FIELD_LIMITS.aliases);
        const existingNames = existingWorkNames.get(workKey(newCharId, work.work_type));
        if (existingNames && [title, ...aliases].some(name => existingNames.has(normalizeWorkTitle(name)))) continue;

        const createdAt = normalizeWorkTimestamp(work.created_at) || now;
        insertWork.run(
          crypto.randomUUID().slice(0, 12),
          newCharId,
          work.work_type,
          title,
          JSON.stringify(aliases),
          work.status,
          clipWorkText(asString(work.rating), WORK_FIELD_LIMITS.rating),
          clipWorkText(asString(work.progress), WORK_FIELD_LIMITS.progress),
          clipWorkText(asString(work.note), WORK_FIELD_LIMITS.note),
          remapWorkSourceIds(work.source_memory_ids, memoryIdMap),
          remapWorkSourceIds(work.source_msg_ids, messageIdMap),
          normalizeWorkTimestamp(work.first_seen_at) || createdAt,
          normalizeWorkTimestamp(work.dismissed_at) || null,
          createdAt,
          normalizeWorkTimestamp(work.updated_at) || createdAt,
        );
        results.worksImported++;
      }
    }

    // ── 导入记忆画像 ────────────────────────────────────────────
    // 画像跟角色绑定，character_id 重映射到新 id。
    // open_threads 在 DB 里是 JSON 字符串，导出时保持字符串形式，这里直接透传。
    for (const profile of profilesToImport) {
      const originalCharId = asString(profile.character_id);
      const newCharId = target_character_id || idMap.get(originalCharId) || originalCharId;

      if (!characterExists(newCharId)) continue;

      // 用 UPSERT 避免重复导入时主键冲突
      upsertProfile.run(
        newCharId,
        asString(profile.profile_name),
        asString(profile.relationship_state),
        asString(profile.recent_story_state),
        asString(profile.emotional_baseline),
        // open_threads 必须是合法 JSON 字符串，否则导入后读取会报错
        jsonStringArray(profile.open_threads),
        asString(profile.user_profile_summary),
        asString(profile.pinned_summary),
        asString(profile.updated_at) || now,
        // 画像的信息时刻（旧备份没有）：缺失时读取端退回 updated_at
        asString(profile.source_time) || null,
        remapProfileSourceMessageIds(profile.source_msg_ids, profileSourceCopiesByCharacter.get(originalCharId)),
      );
      results.profilesImported++;
    }

    // ── 导入画像版本历史 ────────────────────────────────────────
    // 版本历史跟角色绑定，character_id 重映射。
    // snapshot_json 是画像快照的 JSON 字符串，直接透传。
    // version_number 用原值，避免历史版本号断裂；导入后若与现有版本号冲突则跳过。
    for (const version of profileVersionsToImport) {
      const originalCharId = asString(version.character_id);
      const newCharId = target_character_id || idMap.get(originalCharId) || originalCharId;

      if (!characterExists(newCharId)) continue;

      const versionNumber = asNumber(version.version_number);
      if (versionNumber === undefined) continue;

      // 检查是否已存在同版本号，避免重复导入
      const existing = findProfileVersion.get(newCharId, versionNumber);
      if (existing) continue;

      // 事务前已校验 snapshot_json；这里规范化后再写入，避免字符串/对象混用。
      const snapshot = parseProfileSnapshotJson(version.snapshot_json);
      if (!snapshot.ok) {
        // 理论上不会到达：POST 入口已 Fail-Fast；作为防御保留。
        throw new Error(`Invalid profile snapshot at import time: ${snapshot.reason}`);
      }

      insertProfileVersion.run(
        newCharId,
        versionNumber,
        snapshot.normalized,
        asString(version.reason) || 'imported',
        asNumber(version.task_id) ?? null,
        asString(version.created_at) || now,
        asString(version.source_time) || null,
        remapProfileSourceMessageIds(version.source_msg_ids, profileSourceCopiesByCharacter.get(originalCharId)),
        version.superseded === 1 || version.superseded === true ? 1 : 0,
      );
      results.profileVersionsImported++;
    }

    // ── 导入记忆向量索引 ────────────────────────────────────────
    // embedding 跟记忆绑定，memory_id 必须能映射到新记忆 id，否则跳过（孤儿向量）。
    // embedding_blob 在导出时是 { type: 'Buffer', data: [...] } 对象，用 Buffer.from() 还原。
    for (const embedding of embeddingsToImport) {
      const originalMemId = asString(embedding.memory_id);
      const newMemId = memoryIdMap.get(originalMemId);
      if (!newMemId) continue; // 记忆没导入或没映射，跳过

      const originalCharId = asString(embedding.character_id);
      const newCharId = target_character_id || idMap.get(originalCharId) || originalCharId;

      if (!characterExists(newCharId)) continue;

      const embeddingBlob = bufferFromSerialized(embedding.embedding_blob);
      if (!embeddingBlob) continue;

      // 用 UPSERT 避免重复导入时唯一索引冲突
      upsertEmbedding.run(
        newMemId,
        newCharId,
        asString(embedding.provider) || 'openai-compatible',
        asString(embedding.model) || 'unknown',
        asNumber(embedding.dimension) ?? 0,
        embeddingBlob,
        // 仅缺省时默认 1；显式 0/false 必须保留，否则往返会把未归一化向量标成已归一化。
        embedding.normalized === undefined || embedding.normalized === null
          ? 1
          : asFlag(embedding.normalized),
        asString(embedding.embedding_text_hash) || '',
        asString(embedding.status) || 'ready',
        asString(embedding.error_message) || null,
        asString(embedding.created_at) || now,
        asString(embedding.updated_at) || now,
      );
      results.embeddingsImported++;
    }

    // 没带可用向量的活跃记忆排入索引任务，与记忆同一事务提交。否则开着向量检索时，
    // 这些记忆既召回不到，也当不了提取阶段二的冲突参照，只能等主人手动补索引。
    // 「可用」指与索引队列当前模型一致：备份里别的嵌入模型生成的向量检索时会被过滤掉。
    // 队列模型未知（未配置 embedding）时一律排队，配好后按届时的模型生成。
    if (importedActiveMemories.length > 0) {
      ensureMemoryEmbeddingTables(db);
      const indexTarget = resolveMemoryIndexTarget();
      const findTargetVector = indexTarget && db.prepare(`
        SELECT 1 FROM memory_embeddings
        WHERE memory_id = ? AND status = 'ready' AND provider = ? AND model = ?
          ${indexTarget.dimension > 0 ? 'AND dimension = ?' : ''}
        LIMIT 1
      `);
      const targetParams = indexTarget
        ? [indexTarget.provider, indexTarget.model, ...(indexTarget.dimension > 0 ? [indexTarget.dimension] : [])]
        : [];
      for (const { memoryId, characterId } of importedActiveMemories) {
        if (findTargetVector && findTargetVector.get(memoryId, ...targetParams)) continue;
        if (enqueueMemoryEmbeddingTask(memoryId, characterId, 'imported', db)) indexingQueued++;
      }
    }

    // ── 导入角色级记忆配置 ──────────────────────────────────────
    // 按 character_id 重映射；目标角色不存在则跳过。可空字段保持 null。
    for (const config of configsToImport) {
      const originalCharId = asString(config.character_id);
      const newCharId = target_character_id || idMap.get(originalCharId) || originalCharId;
      if (!characterExists(newCharId)) continue;

      upsertMemoryConfig.run(
        newCharId,
        asNumber(config.enabled) ?? null,
        asNumber(config.memory_package_token_budget) ?? null,
        asNumber(config.profile_token_budget) ?? null,
        asNumber(config.pinned_token_budget) ?? null,
        asNumber(config.open_threads_token_budget) ?? null,
        asNumber(config.retrieval_token_budget) ?? null,
        asNumber(config.memory_max_inject_override) ?? null,
        asNumber(config.vector_enabled_override) ?? null,
        asNumber(config.reranker_enabled_override) ?? null,
        asNumber(config.vector_top_k_override) ?? null,
        asNumber(config.reranker_top_k_override) ?? null,
        asString(config.embedding_model_override) || null,
        asString(config.reranker_model_override) || null,
        asString(config.updated_at) || now,
      );
      results.memoryConfigsImported++;
    }

    if (modelPresetBindingsToImport.length > 0) {
      const deleteBindings = db.prepare(
        'DELETE FROM character_model_preset_bindings WHERE character_id = ?',
      );
      const insertBinding = db.prepare(`
        INSERT INTO character_model_preset_bindings (
          character_id, model, preset_id, sort_order, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(character_id, model) DO UPDATE SET
          preset_id = excluded.preset_id,
          sort_order = excluded.sort_order,
          updated_at = excluded.updated_at
      `);
      const clearedCharacters = new Set<string>();
      let fallbackOrder = 0;

      for (const row of modelPresetBindingsToImport) {
        const originalCharId = asString(row.character_id);
        const newCharId = target_character_id || idMap.get(originalCharId) || originalCharId;
        if (!characterExists(newCharId)) continue;

        const normalized = normalizeImportedBinding(row);
        if (!normalized) continue;
        const presetId = resolvePresetId(normalized.preset_id);
        if (!presetId) continue;

        if (!clearedCharacters.has(newCharId)) {
          deleteBindings.run(newCharId);
          clearedCharacters.add(newCharId);
        }

        insertBinding.run(
          newCharId,
          normalized.model,
          presetId,
          asNumber(row.sort_order) ?? fallbackOrder,
          now,
          now,
        );
        fallbackOrder += 1;
        results.modelPresetBindingsImported++;
      }
    }

    // 任务系统提示词按模型全局共享：仅在包含角色导入时在事务内原子合并恢复
    // （只补缺失/空白模型键，不覆盖本地已有非空配置，且新备份不回读角色旧列）。
    if (includeCharacter) {
      mergeImportedTaskModelPrompts(db, rawPayload);
    }
  });

  importAll();

  return { results, resolvePresetId, indexingQueued };
}
