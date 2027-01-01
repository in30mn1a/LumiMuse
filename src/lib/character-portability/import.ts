import { serializeAlternateGreetings } from '@/lib/alternate-greetings';
import { prepareWrite } from '@/lib/character-portability/write';
import type { Database } from 'better-sqlite3';
import * as crypto from 'crypto';
import { remapPresetExtensions } from '@/lib/preset-extensions';
import { inferMemoryDefaults, normalizeMemoryCategory } from '@/lib/memory-category';
import { serializeReasoningMap } from '@/lib/character-task-models';
import { normalizeCharacterMemoryChatInjectionMode } from '@/lib/memory-runtime-policy';
import { parseMemoryMetadata } from '@/lib/metadata';
import { parseMessageMetadata } from '@/lib/messages';
import { createMessageTokenCount, metadataWithTokenCountProvenance } from '@/lib/message-token-provenance';
import {
  asArray, asNumber, asRecord, asRecordArray, asString, readReplySuggestionsEnabled, type BackupParts,
} from '@/lib/character-portability/format';
import { MESSAGE_ROLES, normalizeImportedBinding, prepareImport } from '@/lib/character-portability/prepare-import';
import {
  createReferenceMaps, parseSourceIds, remapMemoryMetadataReferences, remapMetadataReferences,
  remapProfileSnapshotCharacterId, remapSourceMessageIds, remapWorkSourceIds,
} from '@/lib/character-portability/references';
import { triggerMemoryIndexProcessing, withMemoryIndexTransaction } from '@/lib/memory-index';
import { parseStoredTimestamp } from '@/lib/memory-time-cutoff';
import {
  WORK_FIELD_LIMITS,
  cleanWorkAliases,
  cleanWorkTitle,
  clipWorkText,
  isUsableWorkTitle,
  isWorkStatus,
  isWorkType,
  normalizeWorkTitle,
} from '@/lib/works-catalog';
import { minTopLevelSortOrder } from '@/lib/character-group-store';
import { mergeImportedTaskModelPrompts } from '@/lib/task-model-prompts';
import { parseProfileSourceMessageIds, remapProfileSourceMessageIds } from '@/lib/profile-source-message-ids';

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

/**
 * 片单时间戳能解析时统一存成 ISO：first_seen_at 截断片单时用 Date.parse（SQLite 格式会被当成本地时间），
 * 排序按字符串比较，两种格式混存都会错位。解析不了时原样返回（缺失为空串），由调用方回退。
 */
function normalizeWorkTimestamp(value: unknown): string {
  const timestamp = parseStoredTimestamp(value);
  return timestamp === null ? asString(value) : new Date(timestamp).toISOString();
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

const DEFAULT_IMPORT_BATCH_SIZE = 100;
const DEFAULT_EMBEDDING_BATCH_SIZE = 20;

export interface ImportBackupOptions {
  batchSize?: number;
  embeddingBatchSize?: number;
  /** 仅用于测试：每个批次事务提交后回调，可用于模拟中途失败验证回滚清理。 */
  onBatchCommit?: (stage: string, batchIndex: number) => void;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

export async function importBackup(
  openDb: () => Database,
  input: unknown,
  parts: BackupParts,
  targetId = '',
  options?: ImportBackupOptions,
) {
  const batchSize = Math.max(1, options?.batchSize ?? DEFAULT_IMPORT_BATCH_SIZE);
  const embeddingBatchSize = Math.max(1, options?.embeddingBatchSize ?? DEFAULT_EMBEDDING_BATCH_SIZE);
  const messageBatchSize = Math.min(batchSize, 100);
  const prepared = prepareImport(input, parts, targetId);
  if (!prepared.ok) return prepared;
  const {
    payload, characterDraft,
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
  } = prepared;

  const db = openDb();
  const findCharacterById = db.prepare('SELECT id FROM characters WHERE id = ?');
  const characterExists = (id: string) => Boolean(findCharacterById.get(id));
  if (targetId && !characterExists(targetId)) {
    return { ok: false as const, missingTarget: true, details: { error: '目标角色不存在' } };
  }

  const now = new Date().toISOString();
  const results = createEmptyResults();
  const idMap = new Map<string, string>();
  const destination = (source: string) => targetId || idMap.get(source) || source;

  // 不同来源的角色可以使用相同的旧编号。即使合并到同一目标，引用也要按来源隔离。
  const bySource = new Map<string, ReturnType<typeof createReferenceMaps>>();
  // 早期单角色备份部分行缺少归属，只补全引用查找键，不改变写入目标。
  const implicitSource = !payload.characters?.length ? asString(payload.character?.id) : '';
  function references(id: string) {
    const sourceId = id || implicitSource;
    let maps = bySource.get(sourceId);
    if (!maps) {
      maps = createReferenceMaps();
      bySource.set(sourceId, maps);
    }
    return maps;
  }
  // 链式备份展开后，同一来源会在多份对话中出现。只为画像和片单的历史判断保留全部副本。
  function trackSources(row: Record<string, unknown>, ids: string[]) {
    if (!ids.length) return;
    const copiesById = references(asString(row.character_id)).sourceCopies;
    for (const id of ids) {
      if (!copiesById.has(id)) copiesById.set(id, []);
    }
  }
  for (const row of [...profilesToImport, ...profileVersionsToImport]) {
    trackSources(row, parseProfileSourceMessageIds(row.source_msg_ids)?.flat() ?? []);
  }
  for (const row of worksToImport) {
    trackSources(row, parseSourceIds(row.first_seen_msg_ids));
    trackSources(row, parseSourceIds(row.source_msg_ids));
  }
  const presetIdMap = new Map<string, string>();
  const missingPresetIds = new Set<string>();
  const findPreset = db.prepare('SELECT 1 FROM prompt_presets WHERE id = ?');
  const resolvePresetId = (value: unknown): string | null => {
    const oldId = asString(value);
    if (!oldId) return null;
    if (oldId === '__none__') return oldId;
    const mapped = presetIdMap.get(oldId);
    if (mapped) return mapped;
    // 旧备份没有预设本体时，只复用目标实例实际存在的预设。
    if (findPreset.get(oldId)) return oldId;
    if (!missingPresetIds.has(oldId)) {
      missingPresetIds.add(oldId);
      results.warnings.push({ type: 'preset_missing', presetId: oldId,
        message: `备份未包含预设 ${oldId}，目标实例也不存在；该预设选择未恢复，请从源实例重新导出完整备份。` });
    }
    return null;
  };

  // 跨批次事务回滚追踪：记录本次导入新建的所有行主键，以及叠加导入到已有角色前被覆盖行的快照。
  const createdPresetIds: string[] = [];
  const createdCharacterIds: string[] = [];
  const createdCharacterIdSet = new Set<string>();
  const createdConversationIds: string[] = [];
  const createdMemoryIds: string[] = [];
  const createdWorkIds: string[] = [];
  const createdProfileVersions: Array<{ characterId: string; versionNumber: number }> = [];
  const previousProfiles = new Map<string, Record<string, unknown> | null>();
  const previousConfigs = new Map<string, Record<string, unknown> | null>();
  const previousBindings = new Map<string, Record<string, unknown>[]>();
  let needsIndexWake = false;

  const commitBatch = <T>(stage: string, batchIndex: number, write: () => T): T => {
    const out = db.transaction(write)();
    options?.onBatchCommit?.(stage, batchIndex);
    return out;
  };

  const deleteByIdsInChunks = (table: string, column: string, ids: readonly string[]) => {
    for (let i = 0; i < ids.length; i += 500) {
      const slice = ids.slice(i, i + 500);
      const placeholders = slice.map(() => '?').join(',');
      db.prepare(`DELETE FROM ${table} WHERE ${column} IN (${placeholders})`).run(...slice);
    }
  };

  const restoreSnapshotRow = (table: string, row: Record<string, unknown>) => {
    const columns = Object.keys(row);
    const placeholders = columns.map(col => `@${col}`).join(', ');
    db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`).run(row);
  };

  const rollbackCommittedBatches = () => {
    db.transaction(() => {
      deleteByIdsInChunks('memory_embedding_tasks', 'memory_id', createdMemoryIds);
      deleteByIdsInChunks('memory_embeddings', 'memory_id', createdMemoryIds);
      deleteByIdsInChunks('character_works', 'id', createdWorkIds);

      if (createdProfileVersions.length > 0) {
        const deleteProfileVersion = db.prepare(
          'DELETE FROM character_memory_profile_versions WHERE character_id = ? AND version_number = ?',
        );
        for (const item of createdProfileVersions) {
          deleteProfileVersion.run(item.characterId, item.versionNumber);
        }
      }

      if (previousProfiles.size > 0) {
        const deleteProfile = db.prepare('DELETE FROM character_memory_profiles WHERE character_id = ?');
        for (const [characterId, prev] of previousProfiles) {
          deleteProfile.run(characterId);
          if (prev) restoreSnapshotRow('character_memory_profiles', prev);
        }
      }

      if (previousConfigs.size > 0) {
        const deleteConfig = db.prepare('DELETE FROM character_memory_configs WHERE character_id = ?');
        for (const [characterId, prev] of previousConfigs) {
          deleteConfig.run(characterId);
          if (prev) restoreSnapshotRow('character_memory_configs', prev);
        }
      }

      if (previousBindings.size > 0) {
        const deleteBindings = db.prepare('DELETE FROM character_model_preset_bindings WHERE character_id = ?');
        for (const [characterId, prevRows] of previousBindings) {
          deleteBindings.run(characterId);
          for (const prev of prevRows) restoreSnapshotRow('character_model_preset_bindings', prev);
        }
      }

      deleteByIdsInChunks('memories', 'id', createdMemoryIds);
      deleteByIdsInChunks('messages', 'conversation_id', createdConversationIds);
      deleteByIdsInChunks('conversations', 'id', createdConversationIds);
      deleteByIdsInChunks('characters', 'id', createdCharacterIds);
      deleteByIdsInChunks('prompt_preset_entries', 'preset_id', createdPresetIds);
      deleteByIdsInChunks('prompt_presets', 'id', createdPresetIds);
    })();
  };

  async function restorePresets() {
    if (presetsToImport.length === 0 && presetEntriesToImport.length === 0) return;
    // 新 ID 保留旧条目的相对顺序，同时用于恢复插件绑定。
    const orderedEntries = [...presetEntriesToImport].sort((a, b) => {
      const left = asString(a.id);
      const right = asString(b.id);
      return left < right ? -1 : left > right ? 1 : 0;
    });
    const entryIds = orderedEntries.map(() => crypto.randomUUID()).sort();
    const entryIdMap = new Map(orderedEntries.map((entry, index) => [asString(entry.id), entryIds[index]]));
    // 先恢复预设再写角色选择；创建独立 ID，避免覆盖目标实例同 ID 的预设。
    const insertPreset = prepareWrite(db, 'prompt_presets');
    for (let i = 0, batchIndex = 0; i < presetsToImport.length; i += batchSize, batchIndex++) {
      const batch = presetsToImport.slice(i, i + batchSize);
      commitBatch('presets', batchIndex, () => {
        for (const preset of batch) {
          const newId = crypto.randomUUID();
          presetIdMap.set(asString(preset.id), newId);
          insertPreset.run({
            id: newId,
            name: asString(preset.name),
            description: asString(preset.description),
            is_built_in: asFlag(preset.is_built_in),
            story_plot_strip: asFlag(preset.story_plot_strip),
            strip_tags: jsonArrayString(preset.strip_tags),
            import_warnings: asString(preset.import_warnings),
            extensions: JSON.stringify(remapPresetExtensions(preset.extensions, entryIdMap)),
            created_at: asString(preset.created_at) || now,
            updated_at: asString(preset.updated_at) || now,
          });
          createdPresetIds.push(newId);
        }
      });
      await yieldToEventLoop();
    }
    // 条目排序以 sort_order、id 为准；重新分配 UUID 时保留原 ID 的相对顺序，
    // 避免相同 sort_order 的条目在恢复后随机换序，改变角色指令。
    const insertEntry = prepareWrite(db, 'prompt_preset_entries');
    for (let i = 0, batchIndex = 0; i < orderedEntries.length; i += batchSize, batchIndex++) {
      const end = Math.min(i + batchSize, orderedEntries.length);
      commitBatch('preset_entries', batchIndex, () => {
        for (let index = i; index < end; index++) {
          const entry = orderedEntries[index];
          insertEntry.run({
            id: entryIds[index],
            preset_id: presetIdMap.get(asString(entry.preset_id))!,
            name: asString(entry.name),
            role: asString(entry.role),
            content: asString(entry.content),
            is_marker: asFlag(entry.is_marker),
            marker_key: asString(entry.marker_key) || null,
            is_system_prompt: asFlag(entry.is_system_prompt),
            injection_position: asNumber(entry.injection_position) ?? 0,
            injection_depth: asNumber(entry.injection_depth) ?? 4,
            injection_order: asNumber(entry.injection_order) ?? 100,
            forbid_overrides: asFlag(entry.forbid_overrides),
            injection_trigger: asString(entry.injection_trigger),
            enabled: entry.enabled === undefined ? 1 : asFlag(entry.enabled),
            sort_order: asNumber(entry.sort_order) ?? 0,
            created_at: asString(entry.created_at) || now,
            updated_at: asString(entry.updated_at) || now,
          });
        }
      });
      await yieldToEventLoop();
    }
  }

  async function restoreCharacters() {
    if (charactersToImport.length === 0) return;
    const findCharacterByName = db.prepare('SELECT id FROM characters WHERE name = ?');
    const characterExistsByName = (name: string) => Boolean(findCharacterByName.get(name));
    const insertCharacter = prepareWrite(db, 'characters');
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
    for (let i = 0, batchIndex = 0; i < charactersToImport.length; i += batchSize, batchIndex++) {
      const batch = charactersToImport.slice(i, i + batchSize);
      commitBatch('characters', batchIndex, () => {
        for (const char of batch) {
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

          insertCharacter.run({
            id: newId,
            name: finalName,
            avatar_url: asString(char.avatar_url) || null,
            basic_info: asString(char.basic_info),
            personality: asString(char.personality),
            scenario: asString(char.scenario),
            greeting: asString(char.greeting),
            alternate_greetings: serializeAlternateGreetings(char.alternate_greetings),
            example_dialogue: asString(char.example_dialogue),
            system_prompt: asString(char.system_prompt),
            other_info: asString(char.other_info),
            image_tags: asString(char.image_tags),
            user_image_tags: asString(char.user_image_tags),
            image_prompt_other_requirements: asString(char.image_prompt_other_requirements),
            memory_chat_injection_mode: normalizeCharacterMemoryChatInjectionMode(char.memory_chat_injection_mode),
            reply_suggestions_enabled: readReplySuggestionsEnabled(char.reply_suggestions_enabled) ? 1 : 0,
            created_at: asString(char.created_at) || now,
            updated_at: now,
            background_model: asString(char.background_model),
            image_prompt_model: asString(char.image_prompt_model),
            background_provider_id: asString(char.background_provider_id),
            background_reasoning_by_model: serializeReasoningMap(char.background_reasoning_by_model),
            image_prompt_reasoning_by_model: serializeReasoningMap(char.image_prompt_reasoning_by_model),
            active_preset_id: resolvePresetId(char.active_preset_id),
            sort_order: firstImportedSort + (characterSortRank.get(char) ?? 0),
            group_id: null,
          });
          createdCharacterIds.push(newId);
          createdCharacterIdSet.add(newId);
          results.imported++;
        }
      });
      await yieldToEventLoop();
    }
  }

  async function restoreConversations() {
    if (conversationsToImport.length === 0) return;
    const insertConversation = prepareWrite(db, 'conversations');
    const insertMessage = prepareWrite(db, 'messages');
    // 先分配所有消息编号，跨对话引用和指向后续消息的引用都能在插入时写对。
    const prepared: Array<{
      newConvId: string;
      messages: Record<string, unknown>[];
      messageIds: string[];
      maps: ReturnType<typeof createReferenceMaps> & { localMessageIds: Map<string, string> };
    }> = [];

    for (let i = 0, batchIndex = 0; i < conversationsToImport.length; i += batchSize, batchIndex++) {
      const batch = conversationsToImport.slice(i, i + batchSize);
      commitBatch('conversations', batchIndex, () => {
        for (const conv of batch) {
          // 解析 character_id：优先用 idMap 映射后的新 id
          const convCharId = asString(conv.character_id);
          const newCharId = destination(convCharId);

          // 确认角色存在
          if (!characterExists(newCharId)) {
            results.conversationsSkipped++;
            continue;
          }

          const newConvId = crypto.randomUUID().slice(0, 12);

          insertConversation.run({
            id: newConvId,
            character_id: newCharId,
            title: asString(conv.title) || '导入的对话',
            ignore_memory: asFlag(conv.ignore_memory),
            created_at: asString(conv.created_at) || now,
            updated_at: asString(conv.updated_at) || now,
            // 备份里带了拖拽排序就沿用；旧备份没有该字段时全为 0，列表退回按最近更新排序
            sort_order: Number.isSafeInteger(conv.sort_order) ? conv.sort_order as number : 0,
            parent_id: null,
            parent_seq_end: null,
          });
          createdConversationIds.push(newConvId);
          results.conversationsImported++;

          const messages = asRecordArray<Record<string, unknown>>(conv.messages);
          const localMessageIds = new Map<string, string>();
          const maps = references(convCharId);
          const messageIds = messages.map(msg => {
            const newMsgId = crypto.randomUUID().slice(0, 12);
            const originalMsgId = asString(msg.id);
            if (originalMsgId) {
              maps.messageIdMap.set(originalMsgId, newMsgId);
              localMessageIds.set(originalMsgId, newMsgId);
              maps.sourceCopies.get(originalMsgId)?.push(newMsgId);
            }
            return newMsgId;
          });
          prepared.push({ newConvId, messages, messageIds, maps: { ...maps, localMessageIds } });
        }
      });
      await yieldToEventLoop();
    }

    let messageBatchIndex = 0;
    let lastSliceYieldAt = performance.now();
    for (const { newConvId, messages, messageIds, maps } of prepared) {
      if (messages.length === 0) continue;
      // 始终按稳定顺序重建 1..N，避免外部重复/非整数/稀疏 seq 破坏游标分页。
      const seqByIndex = resolveImportMessageSeq(messages);
      for (let i = 0; i < messages.length; i += messageBatchSize) {
        const end = Math.min(i + messageBatchSize, messages.length);
        // 在事务外按时间片计算 token 计数与元数据重映射，避免慢速分词器长期占用 SQLite 写锁或事件循环。
        const preparedRows: Array<{
          id: string;
          conversation_id: string;
          role: (typeof MESSAGE_ROLES)[number];
          content: string;
          token_count: number;
          created_at: string;
          metadata: string;
          seq: number;
        }> = [];
        for (let messageIndex = i; messageIndex < end; messageIndex++) {
          const msg = messages[messageIndex];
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
          const remapped = remapMetadataReferences(metadata, maps);
          preparedRows.push({
            id: messageIds[messageIndex],
            conversation_id: newConvId,
            role,
            content,
            token_count: tokenResult.tokenCount,
            created_at: asString(msg.created_at) || now,
            metadata: JSON.stringify(metadataWithTokenCountProvenance(remapped, tokenResult.provenance)),
            seq: seqByIndex[messageIndex],
          });
          if (performance.now() - lastSliceYieldAt >= 4) {
            await yieldToEventLoop();
            lastSliceYieldAt = performance.now();
          }
        }
        commitBatch('messages', messageBatchIndex++, () => {
          for (const row of preparedRows) {
            insertMessage.run(row);
            results.messagesImported++;
          }
        });
        await yieldToEventLoop();
        lastSliceYieldAt = performance.now();
      }
    }
  }

  const uniqueMemorySource = new Map<string, string | null>();
  function prepareMemories() {
    return memoriesToImport.flatMap(mem => {
      const source = asString(mem.character_id);
      // 被跳过的角色也参与重号判定，避免它的向量覆盖另一位角色的同号记忆。
      const oldId = asString(mem.id);
      if (oldId) uniqueMemorySource.set(oldId, uniqueMemorySource.has(oldId) ? null : source);
      const newCharId = destination(source);
      if (!characterExists(newCharId)) return [];

      const newMemId = crypto.randomUUID().slice(0, 12);
      const maps = references(source);
      if (oldId) maps.memoryIdMap.set(oldId, newMemId);
      return [{ mem, newCharId, newMemId, maps }];
    });
  }

  async function restoreMemories(preparedMemories: ReturnType<typeof prepareMemories>) {
    const insertMemory = prepareWrite(db, 'memories');
    const importedActiveMemories: Array<{ memoryId: string; characterId: string }> = [];
    for (let i = 0, batchIndex = 0; i < preparedMemories.length; i += batchSize, batchIndex++) {
      const batch = preparedMemories.slice(i, i + batchSize);
      commitBatch('memories', batchIndex, () => {
        for (const { mem, newCharId, newMemId, maps } of batch) {
          const category = normalizeMemoryCategory(asString(mem.category) || '话题历史');
          const defaults = inferMemoryDefaults(category);
          const metadata = remapMemoryMetadataReferences(parseMemoryMetadata(mem.metadata), maps);
          const status = asString(mem.status) || 'active';
          if (status === 'active') importedActiveMemories.push({ memoryId: newMemId, characterId: newCharId });
          insertMemory.run({
            id: newMemId,
            character_id: newCharId,
            category,
            content: asString(mem.content),
            confidence: asNumber(mem.confidence) ?? 0.8,
            tags: jsonArrayString(mem.tags),
            source_msg_ids: remapSourceMessageIds(mem.source_msg_ids, maps.messageIdMap),
            memory_kind: asString(mem.memory_kind) || defaults.memory_kind,
            importance: asNumber(mem.importance) ?? defaults.importance,
            emotional_weight: asNumber(mem.emotional_weight) ?? defaults.emotional_weight,
            status,
            pinned: asFlag(mem.pinned),
            last_used_at: asString(mem.last_used_at) || null,
            usage_count: asNumber(mem.usage_count) ?? 0,
            metadata: JSON.stringify(metadata),
            created_at: asString(mem.created_at) || now,
            updated_at: asString(mem.updated_at) || now,
          });
          createdMemoryIds.push(newMemId);
          results.memoriesImported++;
        }
      });
      await yieldToEventLoop();
    }
    return importedActiveMemories;
  }

  async function restoreWorks() {
    // 放在记忆和消息之后：依据要用完整的 memoryIdMap / messageIdMap 改写。
    // 每行换新 id，character_id 按 idMap / targetId 重映射；类型、状态不认识或名称为空的行跳过。
    // 墓碑 dismissed_at 保留（否则自动更新会把主人移除的作品加回来），first_seen_at 决定
    // 历史重新生成时片单截到哪里，也保留；这几个时间戳能解析时统一转成 ISO。
    // 文本字段按 WORK_FIELD_LIMITS 截断，与自动更新口径一致。
    if (worksToImport.length > 0) {
      const insertWork = prepareWrite(db, 'character_works');
      const resolveWorkCharId = (work: Record<string, unknown>) => {
        const originalCharId = asString(work.character_id);
        return destination(originalCharId);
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

      for (let i = 0, batchIndex = 0; i < worksToImport.length; i += batchSize, batchIndex++) {
        const batch = worksToImport.slice(i, i + batchSize);
        commitBatch('works', batchIndex, () => {
          for (const work of batch) {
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

            const { memoryIdMap, messageIdMap, sourceCopies } = references(asString(work.character_id));
            const firstSeenIds = remapWorkSourceIds(work.first_seen_msg_ids, sourceCopies);
            const createdAt = normalizeWorkTimestamp(work.created_at) || now;
            const newWorkId = crypto.randomUUID().slice(0, 12);
            insertWork.run({
              id: newWorkId,
              character_id: newCharId,
              work_type: work.work_type,
              title,
              aliases: JSON.stringify(aliases),
              status: work.status,
              rating: clipWorkText(asString(work.rating), WORK_FIELD_LIMITS.rating),
              progress: clipWorkText(asString(work.progress), WORK_FIELD_LIMITS.progress),
              note: clipWorkText(asString(work.note), WORK_FIELD_LIMITS.note),
              source_memory_ids: remapWorkSourceIds(work.source_memory_ids, memoryIdMap),
              // 首次来源缺失时，历史判断会回查普通依据，每个展开的对话都要能找到自己的副本。
              source_msg_ids: remapWorkSourceIds(work.source_msg_ids, firstSeenIds === '[]' ? sourceCopies : messageIdMap),
              first_seen_msg_ids: firstSeenIds,
              first_seen_at: normalizeWorkTimestamp(work.first_seen_at) || createdAt,
              dismissed_at: normalizeWorkTimestamp(work.dismissed_at) || null,
              created_at: createdAt,
              updated_at: normalizeWorkTimestamp(work.updated_at) || createdAt,
            });
            createdWorkIds.push(newWorkId);
            results.worksImported++;
          }
        });
        await yieldToEventLoop();
      }
    }
  }

  async function restoreProfiles() {
    if (profilesToImport.length === 0 && profileVersionsToImport.length === 0) return;
    const selectExistingProfile = db.prepare('SELECT * FROM character_memory_profiles WHERE character_id = ?');
    const upsertProfile = prepareWrite(db, 'character_memory_profiles', `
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
    const insertProfileVersion = prepareWrite(db, 'character_memory_profile_versions');
    // 画像跟角色绑定，character_id 重映射到新 id。
    // open_threads 在 DB 里是 JSON 字符串，导出时保持字符串形式，这里直接透传。
    for (let i = 0, batchIndex = 0; i < profilesToImport.length; i += batchSize, batchIndex++) {
      const batch = profilesToImport.slice(i, i + batchSize);
      commitBatch('profiles', batchIndex, () => {
        for (const profile of batch) {
          const originalCharId = asString(profile.character_id);
          const newCharId = destination(originalCharId);

          if (!characterExists(newCharId)) continue;

          if (!createdCharacterIdSet.has(newCharId) && !previousProfiles.has(newCharId)) {
            const existing = selectExistingProfile.get(newCharId) as Record<string, unknown> | undefined;
            previousProfiles.set(newCharId, existing ?? null);
          }

          // 用 UPSERT 避免重复导入时主键冲突
          upsertProfile.run({
            character_id: newCharId,
            profile_name: asString(profile.profile_name),
            relationship_state: asString(profile.relationship_state),
            recent_story_state: asString(profile.recent_story_state),
            emotional_baseline: asString(profile.emotional_baseline),
            // open_threads 必须是合法 JSON 字符串，否则导入后读取会报错
            open_threads: jsonStringArray(profile.open_threads),
            user_profile_summary: asString(profile.user_profile_summary),
            pinned_summary: asString(profile.pinned_summary),
            updated_at: asString(profile.updated_at) || now,
            // 画像的信息时刻（旧备份没有）：缺失时读取端退回 updated_at
            source_time: asString(profile.source_time) || null,
            source_msg_ids: remapProfileSourceMessageIds(profile.source_msg_ids, references(originalCharId).sourceCopies),
          });
          results.profilesImported++;
        }
      });
      await yieldToEventLoop();
    }

    // 版本历史跟角色绑定，character_id 重映射。
    // 快照归属随角色一起迁移，源库的任务编号在目标库无效。
    // version_number 用原值，避免历史版本号断裂；导入后若与现有版本号冲突则跳过。
    for (let i = 0, batchIndex = 0; i < profileVersionsToImport.length; i += batchSize, batchIndex++) {
      const batch = profileVersionsToImport.slice(i, i + batchSize);
      commitBatch('profile_versions', batchIndex, () => {
        for (const version of batch) {
          const originalCharId = asString(version.character_id);
          const newCharId = destination(originalCharId);

          if (!characterExists(newCharId)) continue;

          const versionNumber = asNumber(version.version_number);
          if (versionNumber === undefined) continue;

          // 检查是否已存在同版本号，避免重复导入
          const existing = findProfileVersion.get(newCharId, versionNumber);
          if (existing) continue;

          insertProfileVersion.run({
            character_id: newCharId,
            version_number: versionNumber,
            snapshot_json: remapProfileSnapshotCharacterId(asString(version.snapshot_json), newCharId),
            reason: asString(version.reason) || 'imported',
            task_id: null,
            created_at: asString(version.created_at) || now,
            source_time: asString(version.source_time) || null,
            source_msg_ids: remapProfileSourceMessageIds(version.source_msg_ids, references(originalCharId).sourceCopies),
            superseded: version.superseded === 1 || version.superseded === true ? 1 : 0,
          });
          createdProfileVersions.push({ characterId: newCharId, versionNumber });
          results.profileVersionsImported++;
        }
      });
      await yieldToEventLoop();
    }
  }

  async function restoreEmbeddings() {
    if (embeddingsToImport.length === 0) return;
    const upsertEmbedding = prepareWrite(db, 'memory_embeddings', `
      ON CONFLICT(memory_id, provider, model, dimension) DO UPDATE SET
        embedding_blob = excluded.embedding_blob,
        normalized = excluded.normalized,
        embedding_text_hash = excluded.embedding_text_hash,
        status = excluded.status,
        error_message = excluded.error_message,
        updated_at = excluded.updated_at
    `);
    // embedding 跟记忆绑定，memory_id 必须能映射到新记忆 id，否则跳过（孤儿向量）。
    // embedding_blob 在导出时是 { type: 'Buffer', data: [...] } 对象，用 Buffer.from() 还原。
    for (let i = 0, batchIndex = 0; i < embeddingsToImport.length; i += embeddingBatchSize, batchIndex++) {
      const batch = embeddingsToImport.slice(i, i + embeddingBatchSize);
      const preparedRows: Array<{
        memory_id: string;
        character_id: string;
        provider: string;
        model: string;
        dimension: number;
        embedding_blob: Buffer;
        normalized: number;
        embedding_text_hash: string;
        status: string;
        error_message: string | null;
        created_at: string;
        updated_at: string;
      }> = [];
      let lastSliceYieldAt = performance.now();
      for (const embedding of batch) {
        const originalMemId = asString(embedding.memory_id);
        // 唯一编号按实际记忆归属修复过期的角色编号。重号时只接受明确匹配的来源。
        const source = uniqueMemorySource.get(originalMemId) ?? asString(embedding.character_id);
        const newMemId = bySource.get(source || implicitSource)?.memoryIdMap.get(originalMemId);
        if (!newMemId) continue;
        const newCharId = destination(source);

        const embeddingBlob = bufferFromSerialized(embedding.embedding_blob);
        if (!embeddingBlob) continue;

        preparedRows.push({
          memory_id: newMemId,
          character_id: newCharId,
          provider: asString(embedding.provider) || 'openai-compatible',
          model: asString(embedding.model) || 'unknown',
          dimension: asNumber(embedding.dimension) ?? 0,
          embedding_blob: embeddingBlob,
          // 仅缺省时默认 1；显式 0/false 必须保留，否则往返会把未归一化向量标成已归一化。
          normalized: embedding.normalized === undefined || embedding.normalized === null
            ? 1
            : asFlag(embedding.normalized),
          embedding_text_hash: asString(embedding.embedding_text_hash) || '',
          status: asString(embedding.status) || 'ready',
          error_message: asString(embedding.error_message) || null,
          created_at: asString(embedding.created_at) || now,
          updated_at: asString(embedding.updated_at) || now,
        });
        if (performance.now() - lastSliceYieldAt >= 4) {
          await yieldToEventLoop();
          lastSliceYieldAt = performance.now();
        }
      }
      if (preparedRows.length > 0) {
        commitBatch('embeddings', batchIndex, () => {
          for (const row of preparedRows) {
            // 用 UPSERT 避免重复导入时唯一索引冲突
            upsertEmbedding.run(row);
            results.embeddingsImported++;
          }
        });
      }
      await yieldToEventLoop();
    }
  }

  async function queueMissingEmbeddings(active: readonly { memoryId: string; characterId: string }[]) {
    const queueBatchSize = Math.min(batchSize, 50);
    for (let i = 0, batchIndex = 0; i < active.length; i += queueBatchSize, batchIndex++) {
      const batch = active.slice(i, i + queueBatchSize);
      withMemoryIndexTransaction(
        db,
        index => {
          index.queueMissing(batch, 'imported');
        },
        {
          deferTrigger: true,
          onWakeNeeded: () => {
            needsIndexWake = true;
          },
        },
      );
      options?.onBatchCommit?.('memory_index_queue', batchIndex);
      await yieldToEventLoop();
    }
  }

  async function restoreSettings() {
    const selectExistingConfig = db.prepare('SELECT * FROM character_memory_configs WHERE character_id = ?');
    const upsertMemoryConfig = prepareWrite(db, 'character_memory_configs', `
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
    // 按 character_id 重映射；目标角色不存在则跳过。可空字段保持 null。
    for (let i = 0, batchIndex = 0; i < configsToImport.length; i += batchSize, batchIndex++) {
      const batch = configsToImport.slice(i, i + batchSize);
      commitBatch('configs', batchIndex, () => {
        for (const config of batch) {
          const originalCharId = asString(config.character_id);
          const newCharId = destination(originalCharId);
          if (!characterExists(newCharId)) continue;

          if (!createdCharacterIdSet.has(newCharId) && !previousConfigs.has(newCharId)) {
            const existing = selectExistingConfig.get(newCharId) as Record<string, unknown> | undefined;
            previousConfigs.set(newCharId, existing ?? null);
          }

          upsertMemoryConfig.run({
            character_id: newCharId,
            enabled: asNumber(config.enabled) ?? null,
            memory_package_token_budget: asNumber(config.memory_package_token_budget) ?? null,
            profile_token_budget: asNumber(config.profile_token_budget) ?? null,
            pinned_token_budget: asNumber(config.pinned_token_budget) ?? null,
            open_threads_token_budget: asNumber(config.open_threads_token_budget) ?? null,
            retrieval_token_budget: asNumber(config.retrieval_token_budget) ?? null,
            memory_max_inject_override: asNumber(config.memory_max_inject_override) ?? null,
            vector_enabled_override: asNumber(config.vector_enabled_override) ?? null,
            reranker_enabled_override: asNumber(config.reranker_enabled_override) ?? null,
            vector_top_k_override: asNumber(config.vector_top_k_override) ?? null,
            reranker_top_k_override: asNumber(config.reranker_top_k_override) ?? null,
            embedding_model_override: asString(config.embedding_model_override) || null,
            reranker_model_override: asString(config.reranker_model_override) || null,
            updated_at: asString(config.updated_at) || now,
          });
          results.memoryConfigsImported++;
        }
      });
      await yieldToEventLoop();
    }

    if (modelPresetBindingsToImport.length > 0) {
      const selectExistingBindings = db.prepare(
        'SELECT * FROM character_model_preset_bindings WHERE character_id = ?',
      );
      const deleteBindings = db.prepare(
        'DELETE FROM character_model_preset_bindings WHERE character_id = ?',
      );
      const insertBinding = prepareWrite(db, 'character_model_preset_bindings', `
        ON CONFLICT(character_id, model) DO UPDATE SET
          preset_id = excluded.preset_id,
          sort_order = excluded.sort_order,
          updated_at = excluded.updated_at
      `);
      const bindingCounts = new Map<string, number>();

      for (let i = 0, batchIndex = 0; i < modelPresetBindingsToImport.length; i += batchSize, batchIndex++) {
        const batch = modelPresetBindingsToImport.slice(i, i + batchSize);
        commitBatch('model_preset_bindings', batchIndex, () => {
          for (const row of batch) {
            const originalCharId = asString(row.character_id);
            const newCharId = destination(originalCharId);
            if (!characterExists(newCharId)) continue;

            const normalized = normalizeImportedBinding(row);
            if (!normalized) continue;
            const presetId = resolvePresetId(normalized.preset_id);
            if (!presetId) continue;

            const fallbackOrder = bindingCounts.get(newCharId) ?? 0;
            if (!fallbackOrder) {
              if (!createdCharacterIdSet.has(newCharId) && !previousBindings.has(newCharId)) {
                previousBindings.set(
                  newCharId,
                  selectExistingBindings.all(newCharId) as Record<string, unknown>[],
                );
              }
              deleteBindings.run(newCharId);
            }

            insertBinding.run({
              character_id: newCharId,
              model: normalized.model,
              preset_id: presetId,
              sort_order: asNumber(row.sort_order) ?? fallbackOrder,
              created_at: now,
              updated_at: now,
            });
            bindingCounts.set(newCharId, fallbackOrder + 1);
            results.modelPresetBindingsImported++;
          }
        });
        await yieldToEventLoop();
      }
    }

    // 任务系统提示词按模型全局共享：仅在包含角色导入时在最终事务内原子合并恢复
    // （只补缺失/空白模型键，不覆盖本地已有非空配置，且新备份不回读角色旧列）。
    if (parts.includeCharacter) {
      commitBatch('task_model_prompts', 0, () => {
        mergeImportedTaskModelPrompts(db, payload);
      });
    }
  }

  // 消息与记忆互相引用：按有界批次事务提交并在批次间让出事件循环；
  // 任意批次失败时清理已提交的新建记录并恢复被覆盖行，且不唤醒后台向量索引任务。
  try {
    await restorePresets();
    await restoreCharacters();
    const preparedMemories = prepareMemories();
    await restoreConversations();
    const active = await restoreMemories(preparedMemories);
    await restoreWorks();
    await restoreProfiles();
    await restoreEmbeddings();
    await queueMissingEmbeddings(active);
    await restoreSettings();
  } catch (error) {
    rollbackCommittedBatches();
    throw error;
  }

  if (needsIndexWake) {
    triggerMemoryIndexProcessing(db);
  }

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
  return {
    ok: true as const,
    ...results,
    ...(mappedDraft ? { characterDraft: mappedDraft } : {}),
  };
}
