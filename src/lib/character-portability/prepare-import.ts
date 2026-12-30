import { MEMORY_KINDS, MEMORY_STATUSES } from '@/types';
import { presetImportWarningsSchema, presetInjectionTriggerSchema } from '@/lib/schemas';
import {
  asArray, asRecord, asRecordArray, asString, EXPORT_VERSION, extractEmbeddedCharacterBook, normalizeCharacterCard,
  type BackupParts, type CharacterDraft,
} from '@/lib/character-portability/format';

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
  // 世界书及绑定（可选兼容扩展字段；单角色导出仅包含该角色绑定的世界书）
  lorebooks?: Record<string, unknown>[];
  lorebook_entries?: Record<string, unknown>[];
  character_lorebook_bindings?: Record<string, unknown>[];
  lorebook_bindings?: Record<string, unknown>[];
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

export const MESSAGE_ROLES = ['user', 'assistant', 'system'] as const;

interface ImportEnumValidationError {
  collection: string;
  index: number;
  field: 'role' | 'status' | 'memory_kind';
  value: unknown;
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
    version.snapshot_json = result.normalized;
  }
  return undefined;
}

export function normalizeImportedBinding(row: Record<string, unknown>): { model: string; preset_id: string } | null {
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
  return normalizedCard ? [normalizedCard] : [];
}

function invalid<T extends { error: string }>(details: T) {
  return { ok: false as const, missingTarget: false, details };
}

/** 这里只检查和整理备份。所有校验通过后才打开数据库。 */
export function prepareImport(input: unknown, parts: BackupParts, targetId: string) {
  const payload: ImportPayload | undefined = asRecord(input);
  if (!payload) return invalid({ error: '导入数据必须是 JSON 对象' });

  // ── 版本号校验 ──────────────────────────────────────────────
  // 拒绝读不懂的未来版本，避免新格式字段被旧代码忽略后写出半成品数据。
  // 没有 version 字段视为 v1 兼容，老导出文件继续可用。
  if (typeof payload.version === 'number' && payload.version > EXPORT_VERSION) {
    return invalid({
      error: `导出文件版本（v${payload.version}）高于当前应用支持的版本（v${EXPORT_VERSION}），请升级应用后再导入`,
    });
  }

  const { includeCharacter, includeMemories, includeConversations, includeProfiles } = parts;
  const includeEmbeddings = includeMemories && parts.includeEmbeddings;
  const characterDraft = targetId && includeCharacter ? getCharacterDraft(payload) : null;

  const memoriesToImport: Record<string, unknown>[] = includeMemories
    ? asRecordArray<Record<string, unknown>>(payload.memories)
    : [];
  const conversationsToImport: ConversationWithMessages[] = includeConversations
    ? asRecordArray<ConversationWithMessages>(payload.conversations)
    : [];
  const charactersToImport: Record<string, unknown>[] = targetId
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
    ? asRecordArray<Record<string, unknown>>(payload.memory_profile_versions).map(row => ({ ...row }))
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
  // 与角色绑定；导入时按 idMap / targetId 重映射。可选字段，旧备份无此字段则空数组。
  const configsToImport: Record<string, unknown>[] = [
    ...asRecordArray<Record<string, unknown>>(payload.character_memory_configs),
    ...asRecordArray<Record<string, unknown>>([payload.character_memory_config]),
  ];
  const modelPresetBindingsToImport = collectModelPresetBindingsFromPayload(payload);
  const embeddedCharacterBook = includeCharacter ? extractEmbeddedCharacterBook(payload) : null;
  const lorebooksToImport = includeCharacter ? asRecordArray<Record<string, unknown>>(payload.lorebooks) : [];
  const lorebookEntriesToImport = includeCharacter ? asRecordArray<Record<string, unknown>>(payload.lorebook_entries) : [];
  const lorebookBindingsToImport = includeCharacter
    ? [
        ...asRecordArray<Record<string, unknown>>(payload.character_lorebook_bindings),
        ...asRecordArray<Record<string, unknown>>(payload.lorebook_bindings).map(row => {
          const impliedCharacterId = asString(asRecord(payload.character)?.id);
          return impliedCharacterId && !asString(row.character_id)
            ? { ...row, character_id: impliedCharacterId }
            : row;
        }),
      ]
    : [];
  const includePresets = includeCharacter || modelPresetBindingsToImport.length > 0;
  const presetsToImport = includePresets ? asRecordArray<Record<string, unknown>>(payload.prompt_presets).map(row => ({ ...row })) : [];
  const presetEntriesToImport = includePresets ? asRecordArray<Record<string, unknown>>(payload.prompt_preset_entries).map(row => ({ ...row })) : [];
  const presetIds = new Set(presetsToImport.map(row => asString(row.id)));
  if (presetsToImport.some(row => !asString(row.id) || !asString(row.name))
    || presetIds.size !== presetsToImport.length
    || presetEntriesToImport.some(row => !presetIds.has(asString(row.preset_id))
      || !MESSAGE_ROLES.includes(row.role as typeof MESSAGE_ROLES[number]))) {
    return invalid({ error: '导入数据包含非法预设或预设条目' });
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
          return invalid({ error: `导入数据 ${field.key}[${index}] JSON 无效` });
        }
      }
      const validated = field.schema.safeParse(value);
      if (!validated.success) {
        return invalid({ error: `导入数据 ${field.key}[${index}] 字段无效` });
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
        return invalid({ error: `导入数据 extensions[${index}] JSON 无效` });
      }
    }
    if (!asRecord(extensions)) {
      return invalid({ error: `导入数据 extensions[${index}] 字段无效` });
    }
    preset.extensions = extensions;
  }

  const enumValidationError = findImportEnumValidationError(conversationsToImport, memoriesToImport);
  if (enumValidationError) {
    return invalid({ error: '导入数据包含非法枚举值', ...enumValidationError });
  }

  const snapshotValidationError = findImportProfileSnapshotValidationError(profileVersionsToImport);
  if (snapshotValidationError) {
    return invalid({ error: '导入数据包含非法画像快照', ...snapshotValidationError });
  }

  if (
    targetId &&
    !characterDraft &&
    memoriesToImport.length === 0 &&
    conversationsToImport.length === 0 &&
    profilesToImport.length === 0 &&
    profileVersionsToImport.length === 0 &&
    embeddingsToImport.length === 0 &&
    worksToImport.length === 0 &&
    configsToImport.length === 0 &&
    modelPresetBindingsToImport.length === 0 &&
    lorebooksToImport.length === 0 &&
    !embeddedCharacterBook
  ) {
    return invalid({ error: '没有可导入的内容' });
  }

  return {
    ok: true as const,
    characterDraft,
    payload,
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
    embeddedCharacterBook,
    lorebooksToImport,
    lorebookEntriesToImport,
    lorebookBindingsToImport,
  };
}
