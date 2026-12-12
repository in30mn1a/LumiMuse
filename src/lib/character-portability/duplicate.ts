import { prepareWrite } from '@/lib/character-portability/write';
import type { Database } from 'better-sqlite3';
import * as crypto from 'crypto';
import { nextTopLevelSortOrder } from '@/lib/character-group-store';
import { MAX_NAME } from '@/lib/schemas';
import { parseMemoryMetadata } from '@/lib/metadata';
import { loadMessagesByConversation, type MessageRow } from '@/lib/character-portability/messages';
import { queueMissingIndexes } from '@/lib/character-portability/indexing';
import {
  createReferenceMaps,
  remapMemoryMetadataReferences,
  remapProfileSnapshotCharacterId,
  remapSourceMessageIds,
  remapWorkSourceIds,
} from '@/lib/character-portability/references';
import type { Character } from '@/types';
import {
  duplicateCharacterFilesInContent,
  copyLocalAssetUrl,
  rollbackCharacterFiles,
  duplicateCharacterFilesInMetadata,
} from '@/lib/character-file-utils';
import { triggerMemoryIndexProcessing } from '@/lib/memory-index-trigger';
import { presentCharacter, serializeReasoningMap } from '@/lib/character-task-models';
import { parseMessageMetadata } from '@/lib/messages';
import {
  createMessageTokenCount,
  metadataWithTokenCountProvenance,
} from '@/lib/message-token-provenance';
import { remapProfileSourceMessageIds } from '@/lib/profile-source-message-ids';

type ConversationRow = {
  id: string;
  character_id: string;
  title: string;
  ignore_memory?: number;
  created_at: string;
  updated_at: string;
  parent_id?: string | null;
  parent_seq_end?: number | null;
  sort_order?: number;
};

/**
 * 按 parent 链拓扑排序：父对话必须排在子对话之前。
 * 复制链式对话时要先建立父对话的新 ID，再写入子对话引用。
 * 环、缺失父对话或非法边界必须 fail-fast；静默断链会让仅持有增量消息的子对话
 * 成功复制却丢失全部继承历史。
 */
function sortConversationsByChain(rows: ConversationRow[]): ConversationRow[] {
  const byId = new Map(rows.map(row => [row.id, row]));
  const sorted: ConversationRow[] = [];
  const done = new Set<string>();

  for (const row of rows) {
    if (done.has(row.id)) continue;
    const path: ConversationRow[] = [];
    const pathIds = new Set<string>();
    let cursor = row;

    while (!done.has(cursor.id)) {
      if (pathIds.has(cursor.id)) {
        throw new Error(`Conversation chain cycle detected at: ${cursor.id}`);
      }
      pathIds.add(cursor.id);
      path.push(cursor);

      const parentId = cursor.parent_id ?? null;
      const parentSeqEnd = cursor.parent_seq_end ?? null;
      if (parentId === null && parentSeqEnd === null) break;
      if (!parentId
        || typeof parentSeqEnd !== 'number'
        || !Number.isInteger(parentSeqEnd)
        || parentSeqEnd < 0) {
        throw new Error(`Invalid conversation chain link at: ${cursor.id}`);
      }
      const parent = byId.get(parentId);
      if (!parent) {
        throw new Error(`Conversation chain parent not found: ${parentId}`);
      }
      cursor = parent;
    }

    for (let index = path.length - 1; index >= 0; index -= 1) {
      const segment = path[index];
      if (done.has(segment.id)) continue;
      done.add(segment.id);
      sorted.push(segment);
    }
  }
  return sorted;
}

type MemoryRow = {
  id: string;
  character_id: string;
  category: string;
  content: string;
  confidence: number;
  tags: string;
  source_msg_ids: string;
  memory_kind: string;
  importance: number;
  emotional_weight: number;
  status: string;
  pinned: number;
  last_used_at: string | null;
  usage_count: number;
  metadata: string;
  created_at: string;
  updated_at: string;
};

type MemoryEmbeddingRow = {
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
};

type MemoryProfileRow = {
  character_id: string;
  profile_name: string;
  relationship_state: string;
  recent_story_state: string;
  emotional_baseline: string;
  open_threads: string;
  user_profile_summary: string;
  pinned_summary: string;
  updated_at: string;
  source_time: string | null;
  source_msg_ids: string | null;
};

type MemoryProfileVersionRow = {
  id: number;
  character_id: string;
  version_number: number;
  snapshot_json: string;
  reason: string;
  task_id: number | null;
  created_at: string;
  source_time: string | null;
  source_msg_ids: string | null;
  superseded: number;
};

type CharacterMemoryConfigRow = {
  character_id: string;
  enabled: number | null;
  memory_package_token_budget: number | null;
  profile_token_budget: number | null;
  pinned_token_budget: number | null;
  open_threads_token_budget: number | null;
  retrieval_token_budget: number | null;
  memory_max_inject_override: number | null;
  vector_enabled_override: number | null;
  reranker_enabled_override: number | null;
  vector_top_k_override: number | null;
  reranker_top_k_override: number | null;
  embedding_model_override: string | null;
  reranker_model_override: string | null;
  updated_at: string;
};

type CharacterWorkRow = {
  id: string;
  work_type: string;
  title: string;
  aliases: string;
  status: string;
  rating: string;
  progress: string;
  note: string;
  source_memory_ids: string;
  source_msg_ids: string;
  first_seen_at: string;
  dismissed_at: string | null;
  created_at: string;
  updated_at: string;
};

// 旧版扩展把来源 id 同时存为键和值。正文和图片提示词即使恰好等于某个旧 id 也要保留。
function remapNestedIds(
  value: unknown,
  messageIdMap: ReadonlyMap<string, string>,
  memoryIdMap: ReadonlyMap<string, string>,
): unknown {
  if (typeof value === 'string') {
    return messageIdMap.get(value) ?? memoryIdMap.get(value) ?? value;
  }
  if (Array.isArray(value)) {
    return value.map(item => remapNestedIds(item, messageIdMap, memoryIdMap));
  }
  if (!value || typeof value !== 'object') return value;

  const result: Record<string, unknown> = Object.create(null);
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const remappedKey = messageIdMap.get(key) ?? memoryIdMap.get(key) ?? key;
    if (key === 'summarizedIds' && Array.isArray(item)) {
      result[key] = item.flatMap(id => messageIdMap.get(id) ?? []);
    } else if (key === 'content' || key === 'prompt' || key === 'inlineImagePrompt') {
      result[key] = item;
    } else {
      result[remappedKey] = remapNestedIds(item, messageIdMap, memoryIdMap);
    }
  }
  return result;
}

function readCharacterSnapshot(db: Database, id: string) {
  return db.transaction(() => {
    const original = db.prepare('SELECT * FROM characters WHERE id = ?').get(id) as Character | undefined;
    if (!original) return null;

    const conversations = db.prepare(
      'SELECT * FROM conversations WHERE character_id = ? ORDER BY created_at ASC, updated_at ASC'
    ).all(id) as ConversationRow[];

    const messagesByConversation = loadMessagesByConversation(db, conversations.map(row => row.id));
    const memories = db.prepare(
      'SELECT * FROM memories WHERE character_id = ? ORDER BY created_at ASC, updated_at ASC'
    ).all(id) as MemoryRow[];
    const embeddings = db.prepare(`
      SELECT * FROM memory_embeddings
      WHERE character_id = ? AND status = 'ready'
      ORDER BY memory_id, provider, model, dimension
    `).all(id) as MemoryEmbeddingRow[];
    const profile = db.prepare(
      'SELECT * FROM character_memory_profiles WHERE character_id = ?'
    ).get(id) as MemoryProfileRow | undefined;
    const profileVersions = db.prepare(`
      SELECT * FROM character_memory_profile_versions
      WHERE character_id = ?
      ORDER BY version_number ASC, id ASC
    `).all(id) as MemoryProfileVersionRow[];
    const memoryConfig = db.prepare(
      'SELECT * FROM character_memory_configs WHERE character_id = ?'
    ).get(id) as CharacterMemoryConfigRow | undefined;
    // 作品片单整份复制（含已移除条目的墓碑）；片单更新任务带认领与租约，与记忆索引任务一样不克隆。
    const works = db.prepare(
      'SELECT * FROM character_works WHERE character_id = ? ORDER BY first_seen_at ASC, id ASC'
    ).all(id) as CharacterWorkRow[];
    const modelPresetBindings = db.prepare(
      `SELECT model, preset_id, sort_order
       FROM character_model_preset_bindings
       WHERE character_id = ?
       ORDER BY sort_order ASC, model ASC`,
    ).all(id) as Array<{ model: string; preset_id: string; sort_order: number }>;

    return {
      original, conversations, messagesByConversation, memories, embeddings,
      profile, profileVersions, memoryConfig, works, modelPresetBindings,
    };
  })();
}

export async function duplicateCharacter(db: Database, id: string) {
  const snapshot = readCharacterSnapshot(db, id);
  if (!snapshot) return null;
  const {
    original, conversations, messagesByConversation, memories, embeddings,
    profile, profileVersions, memoryConfig, works, modelPresetBindings,
  } = snapshot;
  const copiedUrls = new Map<string, string>();
  const now = new Date().toISOString();
  const newCharacterId = crypto.randomUUID().slice(0, 12);
  const suffix = '（副本）';
  const newName = original.name.slice(0, MAX_NAME - suffix.length).replace(/[\uD800-\uDBFF]$/, '') + suffix;
  const fileCopyOptions = { generatedCharacterId: newCharacterId };
  let indexingQueued: number;

  try {
    // 链式对话共享时间轴，保留父子边界和原序号。独立对话仍连续重编号。
    const sortedConversations = sortConversationsByChain(conversations);
    const linkedConversationIds = new Set<string>();
    for (const conversation of sortedConversations) {
      if (conversation.parent_id) {
        linkedConversationIds.add(conversation.id);
        linkedConversationIds.add(conversation.parent_id);
      }
    }

    const preparedConversations = sortedConversations.map(conversation => {
      const parentOriginalId = conversation.parent_id ?? null;
      return {
        originalId: conversation.id,
        newId: crypto.randomUUID().slice(0, 12),
        title: conversation.title,
        ignoreMemory: conversation.ignore_memory ? 1 : 0,
        createdAt: conversation.created_at,
        updatedAt: conversation.updated_at,
        parentOriginalId,
        parentSeqEnd: conversation.parent_seq_end ?? null,
        preserveSeq: linkedConversationIds.has(conversation.id),
        sortOrder: conversation.sort_order ?? 0,
      };
    });

    const maps = createReferenceMaps();
    const { messageIdMap: newMessageIdMap, memoryIdMap: newMemoryIdMap } = maps;
    for (const conversation of preparedConversations) {
      for (const message of messagesByConversation.get(conversation.originalId) || []) {
        newMessageIdMap.set(message.id, crypto.randomUUID().slice(0, 12));
      }
    }
    for (const memory of memories) newMemoryIdMap.set(memory.id, crypto.randomUUID().slice(0, 12));

    const newAvatarUrl = await copyLocalAssetUrl(
      original.avatar_url,
      copiedUrls,
      fileCopyOptions,
    ) as string | null;

    const preparedMessages: MessageRow[] = [];
    for (const conversation of preparedConversations) {
      const messages = messagesByConversation.get(conversation.originalId) || [];
      for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index];
        const duplicatedMetadata = await duplicateCharacterFilesInMetadata(
          message.metadata,
          copiedUrls,
          fileCopyOptions,
        );
        const duplicatedContent = await duplicateCharacterFilesInContent(
          message.content,
          copiedUrls,
          fileCopyOptions,
        );
        const remappedMetadata = parseMessageMetadata(
          remapNestedIds(parseMessageMetadata(duplicatedMetadata), newMessageIdMap, newMemoryIdMap),
        );
        const tokenResult = createMessageTokenCount(
          duplicatedContent,
          message.role,
          Array.isArray(remappedMetadata.attachments) ? remappedMetadata.attachments : undefined,
        );
        preparedMessages.push({
          id: newMessageIdMap.get(message.id) as string,
          conversation_id: conversation.newId,
          role: message.role,
          content: duplicatedContent,
          token_count: tokenResult.tokenCount,
          created_at: message.created_at,
          seq: conversation.preserveSeq ? message.seq : index + 1,
          metadata: JSON.stringify(
            metadataWithTokenCountProvenance(remappedMetadata, tokenResult.provenance),
          ),
        });
      }
    }

    const preparedMemories = memories.map(memory => {
      const metadata = remapMemoryMetadataReferences(parseMemoryMetadata(memory.metadata), maps);
      return {
        ...memory,
        id: newMemoryIdMap.get(memory.id) as string,
        source_msg_ids: remapSourceMessageIds(memory.source_msg_ids, newMessageIdMap),
        metadata: JSON.stringify(remapNestedIds(metadata, newMessageIdMap, newMemoryIdMap)),
      };
    });
    const preparedEmbeddings = embeddings.flatMap(embedding => {
      const memoryId = newMemoryIdMap.get(embedding.memory_id);
      return memoryId ? [{ ...embedding, memory_id: memoryId }] : [];
    });
    const preparedWorks = works.map(work => ({
      ...work,
      id: crypto.randomUUID().slice(0, 12),
      source_memory_ids: remapWorkSourceIds(work.source_memory_ids, newMemoryIdMap),
      source_msg_ids: remapWorkSourceIds(work.source_msg_ids, newMessageIdMap),
    }));
    const active = preparedMemories
      .filter(memory => memory.status === 'active')
      .map(memory => ({ memoryId: memory.id, characterId: newCharacterId }));

    const copyAll = db.transaction(() => {
      prepareWrite(db, 'characters').run({
        id: newCharacterId,
        name: newName,
        avatar_url: newAvatarUrl,
        basic_info: original.basic_info || '',
        personality: original.personality,
        scenario: original.scenario,
        greeting: original.greeting,
        example_dialogue: original.example_dialogue,
        system_prompt: original.system_prompt,
        other_info: original.other_info || '',
        image_tags: original.image_tags || '',
        user_image_tags: original.user_image_tags || '',
        image_prompt_other_requirements: original.image_prompt_other_requirements || '',
        active_preset_id: original.active_preset_id ?? null,
        memory_chat_injection_mode: original.memory_chat_injection_mode,
        background_model: original.background_model || '',
        image_prompt_model: original.image_prompt_model || '',
        background_provider_id: original.background_provider_id || '',
        background_reasoning_by_model: serializeReasoningMap(original.background_reasoning_by_model),
        image_prompt_reasoning_by_model: serializeReasoningMap(original.image_prompt_reasoning_by_model),
        created_at: now,
        updated_at: now,
        group_id: null,
        sort_order: nextTopLevelSortOrder(db),
      });

      const insertConversation = prepareWrite(db, 'conversations');
      const newConversationIdByOriginal = new Map(
        preparedConversations.map(conversation => [conversation.originalId, conversation.newId]),
      );
      for (const conversation of preparedConversations) {
        insertConversation.run({
          id: conversation.newId,
          character_id: newCharacterId,
          title: conversation.title,
          ignore_memory: conversation.ignoreMemory,
          created_at: conversation.createdAt,
          updated_at: conversation.updatedAt,
          parent_id: conversation.parentOriginalId
            ? newConversationIdByOriginal.get(conversation.parentOriginalId) ?? null
            : null,
          parent_seq_end: conversation.parentSeqEnd,
          sort_order: conversation.sortOrder,
        });
      }

      const insertMessage = prepareWrite(db, 'messages');
      for (const message of preparedMessages) {
        insertMessage.run(message);
      }

      const insertMemory = prepareWrite(db, 'memories');
      for (const memory of preparedMemories) {
        insertMemory.run({
          ...memory,
          character_id: newCharacterId,
        });
      }

      const insertWork = prepareWrite(db, 'character_works');
      for (const work of preparedWorks) {
        insertWork.run({
          ...work,
          character_id: newCharacterId,
        });
      }

      if (profile) {
        prepareWrite(db, 'character_memory_profiles').run({
          ...profile,
          character_id: newCharacterId,
          source_time: profile.source_time ?? null,
          source_msg_ids: remapProfileSourceMessageIds(profile.source_msg_ids, newMessageIdMap),
        });
      }

      const insertProfileVersion = prepareWrite(db, 'character_memory_profile_versions');
      for (const version of profileVersions) {
        insertProfileVersion.run({
          ...version,
          character_id: newCharacterId,
          snapshot_json: remapProfileSnapshotCharacterId(version.snapshot_json, newCharacterId),
          task_id: null,
          source_time: version.source_time ?? null,
          source_msg_ids: remapProfileSourceMessageIds(version.source_msg_ids, newMessageIdMap),
          superseded: version.superseded ? 1 : 0,
        });
      }

      const insertEmbedding = prepareWrite(db, 'memory_embeddings');
      for (const embedding of preparedEmbeddings) {
        insertEmbedding.run({
          ...embedding,
          character_id: newCharacterId,
        });
      }

      if (modelPresetBindings.length > 0) {
        const insertBinding = prepareWrite(db, 'character_model_preset_bindings');
        for (const binding of modelPresetBindings) {
          insertBinding.run({
            ...binding,
            character_id: newCharacterId,
            created_at: now,
            updated_at: now,
          });
        }
      }

      if (memoryConfig) {
        prepareWrite(db, 'character_memory_configs').run({
          ...memoryConfig,
          character_id: newCharacterId,
        });
      }

      return queueMissingIndexes(db, active, 'rebuild');
    });

    indexingQueued = copyAll();
  } catch (err) {
    await rollbackCharacterFiles(copiedUrls, fileCopyOptions);
    throw err;
  }

  // 提交后的队列或响应读取失败不应清理副本已引用的文件。
  if (indexingQueued > 0) triggerMemoryIndexProcessing();
  const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(newCharacterId) as Record<string, unknown>;
  const copiedBindings = db.prepare(
    `SELECT model, preset_id
     FROM character_model_preset_bindings
     WHERE character_id = ?
     ORDER BY sort_order ASC, model ASC`,
  ).all(newCharacterId);
  return presentCharacter({ ...character, model_preset_bindings: copiedBindings });
}
