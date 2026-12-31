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

    // 单角色只携带实际引用的预设、世界书和任务提示词。未选择角色卡时，也排除其依赖。
    const referencedIds = character ? [character.active_preset_id, ...bindings.map(row => row.preset_id)] : undefined;
    const lorebookData = loadLorebookData(db, parts.includeCharacter, single ? scope.id : undefined);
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
      ...lorebookData,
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

function loadLorebookData(db: Database, includeCharacter: boolean, singleCharacterId?: string) {
  if (!includeCharacter) {
    return { lorebooks: [], lorebook_entries: [], character_lorebook_bindings: [] };
  }
  const bindings = (singleCharacterId
    ? db.prepare(`
        SELECT character_id, lorebook_id, sort_order, created_at
        FROM character_lorebook_bindings
        WHERE character_id = ?
        ORDER BY sort_order ASC, lorebook_id ASC
      `).all(singleCharacterId)
    : db.prepare(`
        SELECT character_id, lorebook_id, sort_order, created_at
        FROM character_lorebook_bindings
        ORDER BY character_id ASC, sort_order ASC, lorebook_id ASC
      `).all()) as Row[];

  const referencedBookIds = singleCharacterId ? new Set(bindings.map(b => b.lorebook_id)) : null;
  const lorebooks = (db.prepare('SELECT * FROM lorebooks ORDER BY created_at ASC, id ASC').all() as Row[])
    .filter(row => !referencedBookIds || referencedBookIds.has(row.id));
  const exportedBookIds = new Set(lorebooks.map(row => row.id));
  const lorebookEntries = (db.prepare('SELECT * FROM lorebook_entries ORDER BY lorebook_id ASC, sort_order ASC, id ASC').all() as Row[])
    .filter(row => exportedBookIds.has(row.lorebook_id));

  return {
    lorebooks,
    lorebook_entries: lorebookEntries,
    character_lorebook_bindings: bindings,
  };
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
