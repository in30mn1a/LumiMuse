import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { normalizeMemoryCategory } from '@/lib/memory-category';
import { EXPORT_VERSION } from '@/lib/export-version';
import { requireAuth } from '@/lib/route-auth';
import {
  ascendingMessageOrderSqlForChain,
  buildChainMessageScope,
  resolveConversationChain,
} from '@/lib/conversation-chain';
import { compareWorks, parseWorkRow } from '@/lib/works-catalog';
import { listCharacterGroups } from '@/lib/character-group-store';
import { orderCharactersByLayout, type LayoutCharacter } from '@/lib/character-groups';
import { loadTaskModelPromptsForCharacter } from '@/lib/character-task-models';
import { loadAllTaskModelPrompts } from '@/lib/task-model-prompts';
import { parseProfileSourceMessageIds } from '@/lib/profile-source-message-ids';
import type { WorkEntry } from '@/types';

/**
 * GET /api/export?type=character&id=xxx  — 导出单个角色（含记忆和对话）
 * GET /api/export?type=all               — 导出全部（角色、记忆、对话、消息）
 *
 * 可选过滤参数（type=all 时生效）：
 *   include_characters=1      是否包含角色（默认 1）
 *   include_memories=1        是否包含记忆（默认 1）
 *   include_conversations=1   是否包含对话和消息（默认 1）
 *   include_profiles=1        是否包含记忆画像及画像版本历史（默认 1）
 *   include_embeddings=1      是否包含记忆向量索引（默认 0，体积大且可重建）
 *
 * 单角色导出（type=character）始终尝试带上画像 / 画像版本 / embedding，
 * 并受 include_profiles / include_embeddings 控制；include_memories=0 时
 * embedding 自动跳过（没有记忆就没有向量索引）。
 *
 * 作品片单（works）跟着 include_memories 走，两种导出格式一致：片单是从记忆和对话里整理出来的
 * 「用户看过什么」，依据也指向记忆；只导出片单不导出记忆时依据全部悬空，只导出记忆不导出片单
 * 又会让迁移后的角色忘掉看过的作品。片单没有单独的开关，也不导出片单更新任务（任务带认领与租约，
 * 只对源实例有意义）。
 *
 * 路由内 requireAuth：与 import/maintenance/settings 对称的防御纵深。
 * export 是单请求即可拿走全部角色/对话/记忆/画像的最大批量读路径，
 * proxy matcher 若未来误配，未授权用户不得直接下载。
 */
export async function GET(request: NextRequest) {
  const unauthorized = await requireAuth(request);
  if (unauthorized) return unauthorized;

  const db = getDb();
  const { searchParams } = request.nextUrl;
  // 缺省 type 视为 all；显式传了未知 type 时必须 Fail-Fast，禁止静默扩大导出范围。
  const typeParam = searchParams.get('type');
  const type = typeParam || 'all';
  const id = searchParams.get('id');

  if (type !== 'all' && type !== 'character') {
    return NextResponse.json(
      { error: 'Invalid type. Expected "all" or "character".' },
      { status: 400 },
    );
  }

  if (type === 'character' && !id) {
    return NextResponse.json(
      { error: 'Missing id. Character export requires type=character&id=...' },
      { status: 400 },
    );
  }

  // 解析 include 参数，默认全部包含
  const includeCharacters = searchParams.get('include_characters') !== '0';
  const includeMemories = searchParams.get('include_memories') !== '0';
  const includeConversations = searchParams.get('include_conversations') !== '0';
  const includeProfiles = searchParams.get('include_profiles') !== '0';
  // embedding 默认不导出：向量索引是可重建的派生数据（从记忆内容 + embedding 模型重新生成），
  // 但体积庞大（每条记忆几千 float32 = 几十 KB），默认塞进备份会让文件膨胀到几十甚至上百 MB。
  // 需要保留索引的用户可显式传 include_embeddings=1。
  const includeEmbeddings = includeMemories && searchParams.get('include_embeddings') === '1';

  // ── 单角色导出 ──────────────────────────────────────────────
  if (type === 'character') {
    // 上方已保证 id 非空；此处再窄化类型给 SQLite 绑定使用。
    const characterId = id as string;
    const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(characterId);
    if (!character) return NextResponse.json({ error: 'Not found' }, { status: 404 });

    const memories = includeMemories
      ? (db.prepare('SELECT * FROM memories WHERE character_id = ?').all(characterId) as Record<string, unknown>[])
          .map(m => serializeMemory(m))
      : [];

    const conversations = includeConversations
      ? buildConversationsForCharacter(db, characterId)
      : [];

    // 画像与画像版本历史：跟角色绑定，导出后可在导入端直接还原，
    // 避免重新跑 LLM 画像提取（昂贵且会丢失人工 patch 历史）。
    const profile = includeProfiles ? loadProfileForCharacter(db, characterId) : null;
    const profileVersions = includeProfiles ? loadProfileVersionsForCharacter(db, characterId) : [];

    // 向量索引：跟记忆绑定，导出后避免重新跑 embedding（API 调用 + 时间成本）。
    // 只导出 ready 状态的向量，failed/pending 的让导入端按需重建。
    const embeddings = includeEmbeddings
      ? loadEmbeddingsForCharacter(db, characterId)
      : [];
    // 作品片单：含已移除条目（墓碑要跟着走，否则导入后自动更新会把主人移除的作品加回来）。
    const works = includeMemories ? loadWorksForCharacter(db, characterId) : [];
    // 角色级记忆引擎覆盖（token 预算 / 向量 / reranker 等），与角色绑定导出。
    const memoryConfig = loadMemoryConfigForCharacter(db, characterId);
    const modelPresetBindings = loadModelPresetBindingsForCharacter(db, characterId);
    const presetData = loadPresetData(db, [
      (character as Record<string, unknown>).active_preset_id,
      ...modelPresetBindings.map(row => row.preset_id),
    ]);

    const payload = {
      version: EXPORT_VERSION,
      exported_at: new Date().toISOString(),
      character,
      memories,
      conversations,
      // 画像可能为 null（角色从未生成过画像），导入端按「有则写入」处理。
      memory_profile: profile,
      memory_profile_versions: profileVersions,
      memory_embeddings: embeddings,
      works,
      character_memory_config: memoryConfig,
      model_preset_bindings: modelPresetBindings,
      // 单角色导出只带该角色实际所用模型的全局系统提示词，避免泄露或覆盖接收方其它无关模型。
      task_model_prompts: loadTaskModelPromptsForCharacter(db, character),
      ...presetData,
    };

    return new Response(JSON.stringify(payload), {
      headers: {
        'Content-Type': 'application/json',
        'Content-Disposition': `attachment; filename="lumimuse-character-${characterId}.json"`,
      },
    });
  }

  // ── 全量导出 ────────────────────────────────────────────────
  const characterRows = includeCharacters
    ? (db.prepare('SELECT * FROM characters ORDER BY updated_at DESC').all() as Array<Record<string, unknown> & LayoutCharacter>)
    : [];
  // 备份不含侧栏分组：sort_order 导出为侧栏展平后的位置，导入后按侧栏顺序排开（成员排在分组原位）。
  // 组内成员的 sort_order 是组内顺序，原样导出会在导入时和顶层条目混排。
  const displayRank = new Map(
    orderCharactersByLayout(characterRows, listCharacterGroups(db)).map((character, index) => [character.id, index]),
  );
  const characters = characterRows.map(character => ({ ...character, sort_order: displayRank.get(character.id) ?? character.sort_order }));

  const memories = includeMemories
    ? (db.prepare('SELECT * FROM memories ORDER BY character_id, updated_at DESC').all() as Record<string, unknown>[])
        .map(m => serializeMemory(m))
    : [];

  // 对话和消息：按角色分组，每条对话附带完整消息列表
  const conversations = includeConversations
    ? buildAllConversations(db)
    : [];

  const profiles = includeProfiles ? loadAllProfiles(db) : [];
  const profileVersions = includeProfiles ? loadAllProfileVersions(db) : [];
  const embeddings = includeEmbeddings ? loadAllEmbeddings(db) : [];
  // 作品片单跟着记忆走（见文件头注释），含已移除条目。
  const works = includeMemories ? loadAllWorks(db) : [];
  // 角色级记忆配置随角色导出；include_characters=0 时也不带配置行。
  const memoryConfigs = includeCharacters ? loadAllMemoryConfigs(db) : [];
  const modelPresetBindings = includeCharacters ? loadAllModelPresetBindings(db) : [];

  const payload = {
    version: EXPORT_VERSION,
    exported_at: new Date().toISOString(),
    characters,
    memories,
    conversations,
    memory_profiles: profiles,
    memory_profile_versions: profileVersions,
    memory_embeddings: embeddings,
    works,
    character_memory_configs: memoryConfigs,
    character_model_preset_bindings: modelPresetBindings,
    // 全局按模型的任务系统提示词（新增可选字段，旧代码忽略，无需升 EXPORT_VERSION）。
    task_model_prompts: includeCharacters
      ? loadAllTaskModelPrompts(db)
      : { background: {}, image_prompt: {} },
    ...loadPresetData(db, includeCharacters ? undefined : []),
  };

  // 根据实际包含内容生成文件名
  const parts = [
    includeCharacters && 'chars',
    includeMemories && 'mems',
    includeConversations && 'convs',
    includeProfiles && 'profiles',
    includeEmbeddings && 'embeds',
  ].filter(Boolean).join('-');
  const filename = `lumimuse-${parts}-${new Date().toISOString().slice(0, 10)}.json`;

  return new Response(JSON.stringify(payload), {
    headers: {
      'Content-Type': 'application/json',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
}

// ── 工具函数 ────────────────────────────────────────────────

function loadPresetData(db: ReturnType<typeof getDb>, referencedIds?: unknown[]) {
  if (!tableExists(db, 'prompt_presets') || !tableExists(db, 'prompt_preset_entries')) {
    return { prompt_presets: [], prompt_preset_entries: [] };
  }
  const ids = referencedIds ? new Set(referencedIds) : null;
  const presets = (db.prepare('SELECT * FROM prompt_presets ORDER BY created_at, id').all() as Record<string, unknown>[])
    .filter(row => !ids || ids.has(row.id));
  const exportedIds = new Set(presets.map(row => row.id));
  const entries = (db.prepare('SELECT * FROM prompt_preset_entries ORDER BY preset_id, sort_order, id').all() as Record<string, unknown>[])
    .filter(row => exportedIds.has(row.preset_id));
  return { prompt_presets: presets, prompt_preset_entries: entries };
}

function serializeMemory(m: Record<string, unknown>) {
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
function serializeProfile(row: Record<string, unknown>) {
  const profile: Record<string, unknown> = { ...row, source_msg_ids: parseProfileSourceMessageIds(row.source_msg_ids) };
  delete profile.rollback_revision;
  return profile;
}

/**
 * 序列化 embedding 行：embedding_blob 是 Float32Array 的二进制 Buffer，
 * JSON.stringify 会自动转成 { type: 'Buffer', data: [...] } 对象。
 * 导入端用 Buffer.from() 还原。保留所有字段以便导入端完整重建索引。
 */
function serializeEmbedding(row: Record<string, unknown>) {
  return { ...row };
}

function tableExists(db: ReturnType<typeof getDb>, tableName: string): boolean {
  const row = db.prepare(
    "SELECT 1 AS exists_flag FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
  ).get(tableName) as { exists_flag?: number } | undefined;
  return Boolean(row?.exists_flag);
}

function loadProfileForCharacter(db: ReturnType<typeof getDb>, characterId: string): Record<string, unknown> | null {
  if (!tableExists(db, 'character_memory_profiles')) return null;
  const row = db.prepare('SELECT * FROM character_memory_profiles WHERE character_id = ?').get(characterId) as
    | Record<string, unknown>
    | undefined;
  return row ? serializeProfile(row) : null;
}

function loadProfileVersionsForCharacter(db: ReturnType<typeof getDb>, characterId: string): Record<string, unknown>[] {
  if (!tableExists(db, 'character_memory_profile_versions')) return [];
  return (db.prepare(
    'SELECT * FROM character_memory_profile_versions WHERE character_id = ? ORDER BY version_number ASC',
  ).all(characterId) as Record<string, unknown>[]).map(serializeProfile);
}

function loadEmbeddingsForCharacter(db: ReturnType<typeof getDb>, characterId: string): Record<string, unknown>[] {
  if (!tableExists(db, 'memory_embeddings')) return [];
  // 只导出 ready 状态的向量，failed/pending 的让导入端按需重建
  return (db.prepare(
    "SELECT * FROM memory_embeddings WHERE character_id = ? AND status = 'ready' ORDER BY memory_id",
  ).all(characterId) as Record<string, unknown>[]).map(serializeEmbedding);
}

function loadAllProfiles(db: ReturnType<typeof getDb>): Record<string, unknown>[] {
  if (!tableExists(db, 'character_memory_profiles')) return [];
  return (db.prepare('SELECT * FROM character_memory_profiles ORDER BY character_id').all() as Record<string, unknown>[]).map(
    serializeProfile,
  );
}

function loadAllProfileVersions(db: ReturnType<typeof getDb>): Record<string, unknown>[] {
  if (!tableExists(db, 'character_memory_profile_versions')) return [];
  return (db.prepare(
    'SELECT * FROM character_memory_profile_versions ORDER BY character_id, version_number ASC',
  ).all() as Record<string, unknown>[]).map(serializeProfile);
}

function loadAllEmbeddings(db: ReturnType<typeof getDb>): Record<string, unknown>[] {
  if (!tableExists(db, 'memory_embeddings')) return [];
  return (db.prepare(
    "SELECT * FROM memory_embeddings WHERE status = 'ready' ORDER BY character_id, memory_id",
  ).all() as Record<string, unknown>[]).map(serializeEmbedding);
}

/**
 * 片单行按 parseWorkRow 序列化：aliases / source_memory_ids / source_msg_ids 导出为数组（与记忆的
 * tags、source_msg_ids 一致），dismissed_at 等时间原样保留。类型或状态不认识的行
 * （只可能来自手工改库）读取端本来就不显示，导出也跳过，导入端同样会拒收。
 */
function loadWorksForCharacter(db: ReturnType<typeof getDb>, characterId: string): WorkEntry[] {
  if (!tableExists(db, 'character_works')) return [];
  return (db.prepare('SELECT * FROM character_works WHERE character_id = ?').all(characterId) as Parameters<typeof parseWorkRow>[0][])
    .map(parseWorkRow)
    .filter((entry): entry is WorkEntry => entry !== null)
    .sort(compareWorks);
}

function loadAllWorks(db: ReturnType<typeof getDb>): WorkEntry[] {
  if (!tableExists(db, 'character_works')) return [];
  return (db.prepare('SELECT * FROM character_works').all() as Parameters<typeof parseWorkRow>[0][])
    .map(parseWorkRow)
    .filter((entry): entry is WorkEntry => entry !== null)
    .sort((a, b) => (a.character_id < b.character_id ? -1 : a.character_id > b.character_id ? 1 : compareWorks(a, b)));
}

function loadMemoryConfigForCharacter(
  db: ReturnType<typeof getDb>,
  characterId: string,
): Record<string, unknown> | null {
  if (!tableExists(db, 'character_memory_configs')) return null;
  const row = db.prepare(
    'SELECT * FROM character_memory_configs WHERE character_id = ?',
  ).get(characterId) as Record<string, unknown> | undefined;
  return row ? { ...row } : null;
}

function loadAllMemoryConfigs(db: ReturnType<typeof getDb>): Record<string, unknown>[] {
  if (!tableExists(db, 'character_memory_configs')) return [];
  return (db.prepare(
    'SELECT * FROM character_memory_configs ORDER BY character_id',
  ).all() as Record<string, unknown>[]).map(row => ({ ...row }));
}

function loadModelPresetBindingsForCharacter(
  db: ReturnType<typeof getDb>,
  characterId: string,
): Record<string, unknown>[] {
  if (!tableExists(db, 'character_model_preset_bindings')) return [];
  return db.prepare(
    `SELECT model, preset_id, sort_order
     FROM character_model_preset_bindings
     WHERE character_id = ?
     ORDER BY sort_order ASC, model ASC`,
  ).all(characterId) as Record<string, unknown>[];
}

function loadAllModelPresetBindings(db: ReturnType<typeof getDb>): Record<string, unknown>[] {
  if (!tableExists(db, 'character_model_preset_bindings')) return [];
  return db.prepare(
    `SELECT character_id, model, preset_id, sort_order
     FROM character_model_preset_bindings
     ORDER BY character_id, sort_order ASC, model ASC`,
  ).all() as Record<string, unknown>[];
}

function buildConversationsForCharacter(db: ReturnType<typeof import('@/lib/db').getDb>, characterId: string) {
  const convs = db.prepare(
    'SELECT * FROM conversations WHERE character_id = ? ORDER BY updated_at DESC'
  ).all(characterId) as Record<string, unknown>[];

  return convs.map(conv => {
    // 链式子对话的历史消息物理存放在父对话里。导出时沿链展开成全量消息并剥离链关系，
    // 让导出包自洽——任意实例（含不认识 parent_id 的旧版本）导入后都不会丢历史。
    // 代价：导入方会回到全量存储，需要时重新做一次「仅索引」复制。
    const chain = resolveConversationChain(db, conv.id as string);
    const scope = buildChainMessageScope(chain);
    const exported = { ...conv };
    delete exported.parent_id;
    delete exported.parent_seq_end;

    return {
      ...exported,
      messages: db.prepare(
        `SELECT * FROM messages WHERE ${scope.sql} ORDER BY ${ascendingMessageOrderSqlForChain(chain)}`
      ).all(...scope.params) as Record<string, unknown>[],
    };
  });
}

/**
 * 将数组按指定大小切分，用于绕过 SQLite SQLITE_LIMIT_VARIABLE_NUMBER (默认 999) 限制。
 */
function chunkArray<T>(arr: T[], size: number): T[][] {
  if (size <= 0) return [arr];
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

function buildAllConversations(db: ReturnType<typeof import('@/lib/db').getDb>) {
  const convs = db.prepare(
    'SELECT * FROM conversations ORDER BY character_id, updated_at DESC'
  ).all() as Record<string, unknown>[];

  if (convs.length === 0) return [];

  // 原先每个 conversation 都单独 SELECT 一次 messages，会话量大时 N+1 拖慢导出。
  // 改为单次 IN 查询拉全部消息，再按 conversation_id 在内存里分桶。
  // IN 列表分批，单批 500 个 id（留足余量避开 SQLite SQLITE_LIMIT_VARIABLE_NUMBER）。
  const conversationIds = convs.map(c => c.id as string);
  const messagesByConversation = new Map<string, Record<string, unknown>[]>();
  for (const id of conversationIds) messagesByConversation.set(id, []);

  for (const chunk of chunkArray(conversationIds, 500)) {
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT * FROM messages WHERE conversation_id IN (${placeholders}) ORDER BY created_at ASC, seq ASC`
    ).all(...chunk) as Record<string, unknown>[];
    for (const row of rows) {
      const bucket = messagesByConversation.get(row.conversation_id as string);
      if (bucket) bucket.push(row);
    }
  }

  return convs.map(conv => {
    // 与单角色导出一致：链式子对话沿链展开并剥离链关系，保证导出包自洽。
    // 消息已全部在内存里，这里按链分桶归并即可，不再回查数据库。
    const chain = resolveConversationChain(db, conv.id as string);
    const exported = { ...conv };
    delete exported.parent_id;
    delete exported.parent_seq_end;

    if (chain.length === 1) {
      return { ...exported, messages: messagesByConversation.get(conv.id as string) ?? [] };
    }

    const merged = chain.flatMap(segment => {
      const bucket = messagesByConversation.get(segment.conversationId) ?? [];
      return segment.seqEnd === null
        ? bucket
        : bucket.filter(row => (row.seq as number) <= segment.seqEnd!);
    });
    // 链内 seq 是权威顺序：插入式回复的 created_at 可能晚于它后面的祖先消息。
    merged.sort((a, b) => {
      const bySeq = (a.seq as number) - (b.seq as number);
      if (bySeq !== 0) return bySeq;
      const byTime = String(a.created_at).localeCompare(String(b.created_at));
      return byTime !== 0 ? byTime : String(a.id).localeCompare(String(b.id));
    });
    return { ...exported, messages: merged };
  });
}
