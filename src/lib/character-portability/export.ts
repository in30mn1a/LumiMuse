import type { Database } from 'better-sqlite3';
import { normalizeMemoryCategory } from '@/lib/memory-category';
import { ConversationChainError, resolveConversationChain } from '@/lib/conversation-chain';
import { EXPORT_VERSION, type BackupParts } from '@/lib/character-portability/format';
import { loadMessagesByConversation } from '@/lib/character-portability/messages';
import { compareWorks, parseWorkRow } from '@/lib/works-catalog';
import { listCharacterGroups } from '@/lib/character-group-store';
import { orderCharactersByLayout, type LayoutCharacter } from '@/lib/character-groups';
import { loadTaskModelPromptsForCharacter } from '@/lib/character-task-models';
import { loadAllTaskModelPrompts } from '@/lib/task-model-prompts';
import { parseProfileSourceMessageIds } from '@/lib/profile-source-message-ids';
import type { WorkEntry } from '@/types';

export {
  buildSillyTavernCard,
  exportSillyTavernCardJson,
  exportSillyTavernCardPng,
} from '@/lib/character-portability/sillytavern-card';

type Row = Record<string, unknown>;

/** 整份备份读取同一时刻的数据。单角色即使不导出角色卡，也需要验证角色存在。 */
export function exportBackup(db: Database, scope: 'all' | { id: string }, parts: BackupParts) {
  return db.transaction(() => {
    const single = scope !== 'all';
    const character = single
      ? db.prepare('SELECT * FROM characters WHERE id = ?').get(scope.id) as Row | undefined
      : undefined;
    if (single && !character) return null;

    const filter = single ? 'WHERE character_id = ?' : '';
    const params = single ? [scope.id] : [];
    const memories = parts.includeMemories
      ? (db.prepare(single
          ? 'SELECT * FROM memories WHERE character_id = ?'
          : 'SELECT * FROM memories ORDER BY character_id, updated_at DESC',
        ).all(...params) as Row[]).map(serializeMemory)
      : [];
    // 片单依据指向记忆，已移除条目也要随记忆迁移，防止后续自动加回。
    const works = parts.includeMemories
      ? (db.prepare(`SELECT * FROM character_works ${filter}`).all(...params) as Parameters<typeof parseWorkRow>[0][])
          .map(parseWorkRow)
          .filter((entry): entry is WorkEntry => entry !== null)
          .sort((a, b) => a.character_id < b.character_id ? -1 : a.character_id > b.character_id ? 1 : compareWorks(a, b))
      : [];
    const profiles = parts.includeProfiles
      ? (db.prepare(`SELECT * FROM character_memory_profiles ${filter} ORDER BY character_id`).all(...params) as Row[])
          .map(serializeProfile)
      : [];
    const versions = parts.includeProfiles
      ? (db.prepare(`SELECT * FROM character_memory_profile_versions ${filter} ORDER BY character_id, version_number`)
          .all(...params) as Row[]).map(serializeProfile)
      : [];
    // JSON.stringify 将向量 Buffer 序列化成 { type: 'Buffer', data: [...] }，导入时还原。
    const embeddings = parts.includeMemories && parts.includeEmbeddings
      ? db.prepare(`
          SELECT * FROM memory_embeddings WHERE status = 'ready' ${single ? 'AND character_id = ?' : ''}
          ORDER BY character_id, memory_id
        `).all(...params) as Row[]
      : [];
    const configs = parts.includeCharacter
      ? db.prepare(`SELECT * FROM character_memory_configs ${filter} ORDER BY character_id`).all(...params) as Row[]
      : [];
    const bindings = parts.includeCharacter
      ? db.prepare(`
          SELECT ${single ? '' : 'character_id,'} model, preset_id, sort_order
          FROM character_model_preset_bindings ${filter}
          ORDER BY character_id, sort_order, model
        `).all(...params) as Row[]
      : [];

    // 单角色只携带实际引用的预设和任务提示词。未选择角色卡时，也排除其依赖。
    const referencedIds = character ? [character.active_preset_id, ...bindings.map(row => row.preset_id)] : undefined;
    const common = {
      version: EXPORT_VERSION,
      exported_at: new Date().toISOString(),
      memories,
      conversations: parts.includeConversations ? buildConversations(db, scope) : [],
      works,
      memory_profile_versions: versions,
      memory_embeddings: embeddings,
      task_model_prompts: !parts.includeCharacter
        ? { background: {}, image_prompt: {} }
        : character ? loadTaskModelPromptsForCharacter(db, character) : loadAllTaskModelPrompts(db),
      ...loadPresetData(db, parts.includeCharacter ? referencedIds : []),
    };

    if (single) {
      return {
        ...common,
        ...(parts.includeCharacter ? { character } : {}),
        memory_profile: profiles[0] ?? null,
        character_memory_config: configs[0] ?? null,
        model_preset_bindings: bindings,
      };
    }

    return {
      ...common,
      characters: parts.includeCharacter ? loadAllCharacters(db) : [],
      memory_profiles: profiles,
      character_memory_configs: configs,
      character_model_preset_bindings: bindings,
    };
  })();
}

const EXPORT_ROW_BATCH_SIZE = 200;
const EXPORT_EMBEDDING_BATCH_SIZE = 8;
const EXPORT_FLUSH_THRESHOLD_CHARS = 64 * 1024;
const EXPORT_YIELD_INTERVAL_MS = 4;

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

/**
 * 流式导出备份 JSON（ReadableStream<Uint8Array>）：
 * - 与 exportBackup 保持完全一致的 JSON schema、字段顺序与 EXPORT_VERSION 契约；
 * - 按有界批次分块读取并序列化，批次间通过 setImmediate 让出事件循环，避免主线程卡顿与峰值堆膨胀；
 * - 不跨 await 持有 SQLite 事务，确保并发聊天写入不受阻塞。
 */
export function exportBackupStream(
  db: Database,
  scope: 'all' | { id: string },
  parts: BackupParts,
): { exportedAt: string; stream: ReadableStream<Uint8Array> } | null {
  const single = scope !== 'all';
  const character = single
    ? db.prepare('SELECT * FROM characters WHERE id = ?').get(scope.id) as Row | undefined
    : undefined;
  if (single && !character) return null;

  const filter = single ? 'WHERE character_id = ?' : '';
  const params = single ? [scope.id] : [];
  const exportedAt = new Date().toISOString();

  // 提前校验对话链完整性，避免响应头发出后才发现跨角色坏链。
  const preparedConversations = parts.includeConversations
    ? prepareConversationExports(db, scope)
    : [];

  const bindings = parts.includeCharacter
    ? db.prepare(`
        SELECT ${single ? '' : 'character_id,'} model, preset_id, sort_order
        FROM character_model_preset_bindings ${filter}
        ORDER BY character_id, sort_order, model
      `).all(...params) as Row[]
    : [];
  const referencedIds = character ? [character.active_preset_id, ...bindings.map(row => row.preset_id)] : undefined;

  async function* generateChunks(): AsyncGenerator<Uint8Array> {
    const encoder = new TextEncoder();
    let pending = '';
    let lastYieldAt = performance.now();

    const flushChunk = async function* (): AsyncGenerator<Uint8Array> {
      yield encoder.encode(pending);
      pending = '';
      if (performance.now() - lastYieldAt >= EXPORT_YIELD_INTERVAL_MS) {
        await yieldToEventLoop();
        lastYieldAt = performance.now();
      }
    };

    const maybeFlush = async function* (force = false): AsyncGenerator<Uint8Array> {
      if (force ? pending.length > 0 : pending.length >= EXPORT_FLUSH_THRESHOLD_CHARS) {
        yield* flushChunk();
      } else if (performance.now() - lastYieldAt >= EXPORT_YIELD_INTERVAL_MS) {
        await yieldToEventLoop();
        lastYieldAt = performance.now();
      }
    };

    const emitJsonArrayItems = async function* <T>(
      items: readonly T[],
      batchSize: number,
      transform?: (item: T) => unknown,
    ): AsyncGenerator<Uint8Array> {
      for (let i = 0; i < items.length; i += batchSize) {
        const end = Math.min(i + batchSize, items.length);
        for (let j = i; j < end; j++) {
          if (j > 0) pending += ',';
          const value = transform ? transform(items[j]) : items[j];
          pending += JSON.stringify(value);
          if (pending.length >= EXPORT_FLUSH_THRESHOLD_CHARS) {
            yield* flushChunk();
          }
        }
        yield* maybeFlush();
      }
    };

    const emitKeyedQueryArray = async function* (
      table: string,
      keyColumn: string,
      orderedKeysSql: string,
      queryParams: unknown[],
      batchSize: number,
      transform?: (row: Row) => unknown,
    ): AsyncGenerator<Uint8Array> {
      const keys = (db.prepare(orderedKeysSql).all(...queryParams) as Array<{ k: unknown }>).map(r => r.k);
      if (keys.length === 0) return;

      let written = 0;
      let cachedBatchSize = -1;
      let cachedStmt: ReturnType<Database['prepare']> | null = null;

      for (let i = 0; i < keys.length; i += batchSize) {
        const batchKeys = keys.slice(i, i + batchSize);
        if (batchKeys.length !== cachedBatchSize || !cachedStmt) {
          const placeholders = batchKeys.map(() => '?').join(',');
          cachedStmt = db.prepare(`SELECT * FROM ${table} WHERE ${keyColumn} IN (${placeholders})`);
          cachedBatchSize = batchKeys.length;
        }
        const rows = cachedStmt.all(batchKeys) as Row[];
        const byKey = new Map(rows.map(row => [row[keyColumn], row]));
        for (const key of batchKeys) {
          const row = byKey.get(key);
          if (!row) continue;
          if (written > 0) pending += ',';
          pending += JSON.stringify(transform ? transform(row) : row);
          written++;
          if (pending.length >= EXPORT_FLUSH_THRESHOLD_CHARS) {
            yield* flushChunk();
          }
        }
        if (i + batchSize < keys.length) {
          yield* maybeFlush();
          if (performance.now() - lastYieldAt >= EXPORT_YIELD_INTERVAL_MS) {
            await yieldToEventLoop();
            lastYieldAt = performance.now();
          }
        }
      }
    };

    pending += `{"version":${JSON.stringify(EXPORT_VERSION)},"exported_at":${JSON.stringify(exportedAt)}`;

    // 1. memories
    pending += ',"memories":[';
    if (parts.includeMemories) {
      yield* emitKeyedQueryArray(
        'memories',
        'id',
        single
          ? 'SELECT id AS k FROM memories WHERE character_id = ?'
          : 'SELECT id AS k FROM memories ORDER BY character_id, updated_at DESC',
        params,
        EXPORT_ROW_BATCH_SIZE,
        serializeMemory,
      );
    }
    pending += ']';
    yield* maybeFlush();

    // 2. conversations（每条对话的 messages 按批次流式序列化）
    pending += ',"conversations":[';
    if (parts.includeConversations) {
      for (let convIdx = 0; convIdx < preparedConversations.length; convIdx++) {
        const item = preparedConversations[convIdx];
        if (convIdx > 0) pending += ',';
        const headerJson = JSON.stringify(item.exported);
        pending += headerJson.length > 2
          ? `${headerJson.slice(0, -1)},"messages":[`
          : '{"messages":[';

        if (!item.chain) {
          yield* emitKeyedQueryArray(
            'messages',
            'id',
            'SELECT id AS k FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, seq ASC',
            [item.id],
            EXPORT_ROW_BATCH_SIZE,
          );
        } else {
          const chainIds = Array.from(new Set(item.chain.map(link => link.conversationId)));
          const messagesByConv = loadMessagesByConversation(db, chainIds);
          const merged = item.chain.flatMap(({ conversationId, seqEnd }) => {
            const bucket = messagesByConv.get(conversationId) ?? [];
            return seqEnd === null ? bucket : bucket.filter(row => row.seq <= seqEnd);
          });
          merged.sort((a, b) => {
            const bySeq = a.seq - b.seq;
            if (bySeq !== 0) return bySeq;
            const byTime = String(a.created_at).localeCompare(String(b.created_at));
            return byTime !== 0 ? byTime : String(a.id).localeCompare(String(b.id));
          });
          yield* emitJsonArrayItems(merged, EXPORT_ROW_BATCH_SIZE);
        }

        pending += ']}';
        yield* maybeFlush();
      }
    }
    pending += ']';
    yield* maybeFlush();

    // 3. works
    pending += ',"works":[';
    if (parts.includeMemories) {
      const works = (db.prepare(`SELECT * FROM character_works ${filter}`).all(...params) as Parameters<typeof parseWorkRow>[0][])
        .map(parseWorkRow)
        .filter((entry): entry is WorkEntry => entry !== null)
        .sort((a, b) => a.character_id < b.character_id ? -1 : a.character_id > b.character_id ? 1 : compareWorks(a, b));
      yield* emitJsonArrayItems(works, EXPORT_ROW_BATCH_SIZE);
    }
    pending += ']';
    yield* maybeFlush();

    // 4. memory_profile_versions
    pending += ',"memory_profile_versions":[';
    if (parts.includeProfiles) {
      yield* emitKeyedQueryArray(
        'character_memory_profile_versions',
        'id',
        `SELECT id AS k FROM character_memory_profile_versions ${filter} ORDER BY character_id, version_number`,
        params,
        EXPORT_ROW_BATCH_SIZE,
        serializeProfile,
      );
    }
    pending += ']';
    yield* maybeFlush();

    // 5. memory_embeddings（每行含浮点向量 Buffer，使用更小批次控制单次序列化时长与峰值堆）
    pending += ',"memory_embeddings":[';
    if (parts.includeMemories && parts.includeEmbeddings) {
      yield* emitKeyedQueryArray(
        'memory_embeddings',
        'memory_id',
        `SELECT memory_id AS k FROM memory_embeddings WHERE status = 'ready' ${single ? 'AND character_id = ?' : ''} ORDER BY character_id, memory_id`,
        params,
        EXPORT_EMBEDDING_BATCH_SIZE,
      );
    }
    pending += ']';
    yield* maybeFlush();

    // 6. task_model_prompts
    const taskModelPrompts = !parts.includeCharacter
      ? { background: {}, image_prompt: {} }
      : character ? loadTaskModelPromptsForCharacter(db, character) : loadAllTaskModelPrompts(db);
    pending += `,"task_model_prompts":${JSON.stringify(taskModelPrompts)}`;

    // 7. prompt_presets & prompt_preset_entries
    const presetData = loadPresetData(db, parts.includeCharacter ? referencedIds : []);
    pending += ',"prompt_presets":[';
    yield* emitJsonArrayItems(presetData.prompt_presets, EXPORT_ROW_BATCH_SIZE);
    pending += '],"prompt_preset_entries":[';
    yield* emitJsonArrayItems(presetData.prompt_preset_entries, EXPORT_ROW_BATCH_SIZE);
    pending += ']';
    yield* maybeFlush();

    // 8. scope-specific fields
    const profiles = parts.includeProfiles
      ? (db.prepare(`SELECT * FROM character_memory_profiles ${filter} ORDER BY character_id`).all(...params) as Row[])
          .map(serializeProfile)
      : [];
    const configs = parts.includeCharacter
      ? db.prepare(`SELECT * FROM character_memory_configs ${filter} ORDER BY character_id`).all(...params) as Row[]
      : [];

    if (single) {
      if (parts.includeCharacter) {
        pending += `,"character":${JSON.stringify(character)}`;
      }
      pending += `,"memory_profile":${JSON.stringify(profiles[0] ?? null)}`;
      pending += `,"character_memory_config":${JSON.stringify(configs[0] ?? null)}`;
      pending += ',"model_preset_bindings":[';
      yield* emitJsonArrayItems(bindings, EXPORT_ROW_BATCH_SIZE);
      pending += ']';
    } else {
      const characters = parts.includeCharacter ? loadAllCharacters(db) : [];
      pending += ',"characters":[';
      yield* emitJsonArrayItems(characters, EXPORT_ROW_BATCH_SIZE);
      pending += '],"memory_profiles":[';
      yield* emitJsonArrayItems(profiles, EXPORT_ROW_BATCH_SIZE);
      pending += '],"character_memory_configs":[';
      yield* emitJsonArrayItems(configs, EXPORT_ROW_BATCH_SIZE);
      pending += '],"character_model_preset_bindings":[';
      yield* emitJsonArrayItems(bindings, EXPORT_ROW_BATCH_SIZE);
      pending += ']';
    }

    pending += '}';
    yield* maybeFlush(true);
  }

  const iterator = generateChunks();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await iterator.next();
        if (done) {
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return?.(undefined);
    },
  });

  return { exportedAt, stream };
}

function prepareConversationExports(db: Database, scope: 'all' | { id: string }) {
  const convs = (scope === 'all'
    ? db.prepare('SELECT * FROM conversations ORDER BY character_id, updated_at DESC').all()
    : db.prepare('SELECT * FROM conversations WHERE character_id = ? ORDER BY updated_at DESC').all(scope.id)
  ) as Array<Row & { id: string; character_id: string }>;
  const owners = new Map(convs.map(conv => [conv.id, conv.character_id]));

  return convs.map(conv => {
    const exported = { ...conv };
    delete exported.parent_id;
    delete exported.parent_seq_end;

    if (conv.parent_id === null && conv.parent_seq_end === null) {
      return { id: conv.id, exported, chain: null };
    }

    const chain = resolveConversationChain(db, conv.id);
    for (const { conversationId } of chain) {
      if (owners.get(conversationId) !== conv.character_id) {
        throw new ConversationChainError(`Invalid conversation chain link at: ${conv.id}`);
      }
    }
    return { id: conv.id, exported, chain };
  });
}

function loadAllCharacters(db: Database) {
  const characterRows = db.prepare('SELECT * FROM characters ORDER BY updated_at DESC').all() as Array<Row & LayoutCharacter>;
  // 备份不含侧栏分组：sort_order 导出为侧栏展平后的位置，导入后按侧栏顺序排开（成员排在分组原位）。
  // 组内成员的 sort_order 是组内顺序，原样导出会在导入时和顶层条目混排。
  const displayRank = new Map(
    orderCharactersByLayout(characterRows, listCharacterGroups(db)).map((character, index) => [character.id, index]),
  );
  return characterRows.map(character => ({ ...character, sort_order: displayRank.get(character.id) ?? character.sort_order }));
}

function loadPresetData(db: Database, referencedIds?: unknown[]) {
  if (referencedIds?.length === 0) {
    return { prompt_presets: [], prompt_preset_entries: [] };
  }
  const ids = referencedIds ? new Set(referencedIds) : null;
  const presets = (db.prepare('SELECT * FROM prompt_presets ORDER BY created_at, id').all() as Row[])
    .filter(row => !ids || ids.has(row.id));
  const exportedIds = new Set(presets.map(row => row.id));
  const entries = (db.prepare('SELECT * FROM prompt_preset_entries ORDER BY preset_id, sort_order, id').all() as Row[])
    .filter(row => exportedIds.has(row.preset_id));
  return { prompt_presets: presets, prompt_preset_entries: entries };
}

function serializeMemory(m: Row) {
  return {
    ...m,
    tags: parseJsonArray(m.tags),
    source_msg_ids: parseJsonArray(m.source_msg_ids),
    category: normalizeMemoryCategory(String(m.category || '话题历史')),
  };
}

function parseJsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];

  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 画像字段与版本快照沿用原格式，来源消息导出为数组，运行时回滚计数不写入备份。 */
function serializeProfile(row: Row) {
  const profile: Row = { ...row, source_msg_ids: parseProfileSourceMessageIds(row.source_msg_ids) };
  delete profile.rollback_revision;
  return profile;
}

function buildConversations(db: Database, scope: 'all' | { id: string }) {
  // 备份将每条分支展开为独立对话，物理消息只需按对话分批读取一次。
  const convs = (scope === 'all'
    ? db.prepare('SELECT * FROM conversations ORDER BY character_id, updated_at DESC').all()
    : db.prepare('SELECT * FROM conversations WHERE character_id = ? ORDER BY updated_at DESC').all(scope.id)
  ) as Array<Row & { id: string; character_id: string }>;
  const owners = new Map(convs.map(conv => [conv.id, conv.character_id]));
  const messagesByConversation = loadMessagesByConversation(db, convs.map(conv => conv.id));

  return convs.map(conv => {
    const exported = { ...conv };
    delete exported.parent_id;
    delete exported.parent_seq_end;

    if (conv.parent_id === null && conv.parent_seq_end === null) {
      return { ...exported, messages: messagesByConversation.get(conv.id) ?? [] };
    }

    const chain = resolveConversationChain(db, conv.id);
    const merged = chain.flatMap(({ conversationId, seqEnd }) => {
      // 跨角色的坏链不能被当作空历史，也不能把其他角色的消息混入备份。
      if (owners.get(conversationId) !== conv.character_id) {
        throw new ConversationChainError(`Invalid conversation chain link at: ${conv.id}`);
      }
      const bucket = messagesByConversation.get(conversationId) ?? [];
      return seqEnd === null ? bucket : bucket.filter(row => row.seq <= seqEnd);
    });
    // 链内 seq 是权威顺序：插入式回复的 created_at 可能晚于它后面的祖先消息。
    merged.sort((a, b) => {
      const bySeq = a.seq - b.seq;
      if (bySeq !== 0) return bySeq;
      const byTime = String(a.created_at).localeCompare(String(b.created_at));
      return byTime !== 0 ? byTime : String(a.id).localeCompare(String(b.id));
    });
    return { ...exported, messages: merged };
  });
}
