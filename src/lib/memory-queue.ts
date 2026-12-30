/**
 * 记忆提取队列 — 持久化版本
 *
 * 任务写入 memory_tasks 表，服务重启后自动恢复 pending/processing 任务，
 * 不再因热重载或进程崩溃而丢失。
 *
 * claim/lease/recover/drain 走 DbTaskQueue；同对话串行仍由进程内 inFlightConversations 负责。
 */
import { DEFAULT_BACKGROUND_TASK_LEASE_SECONDS } from '@/lib/background-task-recovery';
import { createDbTaskQueue } from '@/lib/db-task-queue';
import { extractMemories, getCommittedExtractionResult, retrieveRelevantMemories, type ExtractionReferenceProvider } from '@/lib/memory-engine';
import { buildExtractionOverview, buildLifecycleReference } from '@/lib/memory-extraction-reference';
import { getDb } from '@/lib/db';
import { Message } from '@/types';
import { loadSettings } from '@/lib/settings';
import { enqueueMemoryProfilePatchExtraction, triggerMemoryProfileQueue } from '@/lib/memory-profile';
import { parseStoredTimestamp } from '@/lib/memory-time-cutoff';
import { resolveMessageScope } from '@/lib/conversation-chain';
import { enqueueWorksCatalogUpdate, triggerWorksCatalogQueue } from '@/lib/works-catalog-update';
import { structuredLog } from '@/lib/structured-log';
import { formatExtractionTimestamp } from '@/lib/chat-time';
import { isMessageMemoryExtracted, parseMessageMetadata } from '@/lib/messages';
import { MEMORY_PROCESSED_SQL } from '@/lib/memory-extraction-scope';

export const DEFAULT_PROFILE_REFRESH_TURN_CADENCE = 6;
export const DEFAULT_WORKS_REFRESH_TURN_CADENCE = 6;

const extractionTaskQueue = createDbTaskQueue({
  table: 'memory_tasks',
  timestampMode: 'iso',
  defaultLeaseSeconds: DEFAULT_BACKGROUND_TASK_LEASE_SECONDS,
});

// 正在处理中的 conversationId，防止同一对话并发重复提取（业务层策略，非通用队列原语）
const inFlightConversations = new Set<string>();

type ExtractionTaskRow = {
  id: number;
  character_id: string;
  conversation_id: string;
  message_ids: string;
  claim_token: string | null;
  lease_expires_at: string | null;
  merge_count: number;
  retry_count: number;
  error_message: string | null;
  status: string;
};

type ExtractionMessage = {
  id: string;
  role: string;
  content: string;
  metadata: string;
  created_at: string;
  seq: number;
};

function captureProfileSource(
  db: ReturnType<typeof getDb>,
  conversationId: string,
  messages: readonly ExtractionMessage[],
  messageRefs: Record<string, string>,
): { sourceTime: string | null; sourceMessageIds: string[] } {
  const includedIds = new Set(Object.values(messageRefs));
  const sources = messages.filter(message => includedIds.has(message.id));
  const lastSource = sources.at(-1);
  if (!lastSource) return { sourceTime: null, sourceMessageIds: [] };

  // 导入历史中较晚的 seq 可能带有较早的时间戳。取前缀时间上界，避免
  // 这些来源在重生成时按时间放行。只有实际进入提取文本的消息才用作顺序证明。
  let sourceTime: string | null = null;
  let latestMs = -Infinity;
  let firstSeqAtLatest = Infinity;
  function observe({ seq, created_at }: Pick<ExtractionMessage, 'seq' | 'created_at'>) {
    const ms = parseStoredTimestamp(created_at);
    if (ms === null || ms < latestMs || (ms === latestMs && seq >= firstSeqAtLatest)) return;
    sourceTime = created_at;
    latestMs = ms;
    firstSeqAtLatest = seq;
  }
  for (const source of sources) observe(source);

  const scope = resolveMessageScope(db, conversationId);
  const earliestCandidateTime = Number.isFinite(latestMs) ? new Date(latestMs).toISOString() : null;
  // 先在 SQLite 筛掉较早的常见 UTC 格式，其他导入格式仍交给 parseStoredTimestamp。
  const history = db.prepare(`
    SELECT MIN(seq) AS seq, created_at FROM messages
    WHERE ${scope.sql} AND seq <= ? AND role IN ('user', 'assistant')
      AND CASE
        WHEN created_at GLOB '????-??-??T??:??:??.???Z' OR created_at GLOB '????-??-?? ??:??:??'
        THEN COALESCE(julianday(created_at) >= julianday(?), 1)
        ELSE 1
      END
    GROUP BY created_at
  `).iterate(...scope.params, lastSource.seq, earliestCandidateTime) as Iterable<Pick<ExtractionMessage, 'seq' | 'created_at'>>;
  for (const message of history) observe(message);

  return {
    sourceTime,
    sourceMessageIds: sources.filter(message => message.seq >= firstSeqAtLatest).map(message => message.id),
  };
}

function formatExtractionMessage(
  message: { role: string; content: string; created_at: string },
  characterName: string,
  timeZone: string,
): string {
  const speaker = message.role === 'user' ? '用户' : characterName;
  // 必须按用户时区渲染：提取 prompt 要求把日期前置写进记忆内容，
  // 而容器默认 UTC 会让凌晨的对话被记成前一天，这个错误日期会随记忆持久化。
  const ts = formatExtractionTimestamp(message.created_at, timeZone);
  return `${speaker} (${ts}): ${message.content}`;
}

function buildExtractionText(
  messages: Array<{ id: string; role: string; content: string; created_at: string }>,
  characterName: string,
  timeZone: string,
): { text: string; includedCompleteUserIds: Set<string>; messageRefs: Record<string, string> } {
  const lines: string[] = [];
  const includedCompleteUserIds = new Set<string>();
  const messageRefs: Record<string, string> = {};

  for (const message of messages) {
    if (!message.content) continue;

    const line = formatExtractionMessage(message, characterName, timeZone);
    const ref = `M${lines.length + 1}`;
    messageRefs[ref] = message.id;
    lines.push(`[${ref}] ${line}`);
    if (message.role === 'user') includedCompleteUserIds.add(message.id);
  }

  return { text: lines.join('\n'), includedCompleteUserIds, messageRefs };
}

function hasTable(db: ReturnType<typeof getDb>, tableName: string): boolean {
  const row = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(tableName);
  return Boolean(row);
}

function markIncludedUserMessagesProcessed(
  db: ReturnType<typeof getDb>,
  messages: Array<{ id: string; role: string; content: string; metadata: string }>,
  includedCompleteUserIds: Set<string>,
  noopExtractedAt?: string,
): void {
  for (const msg of messages) {
    if (msg.role !== 'user' || !includedCompleteUserIds.has(msg.id)) continue;
    // 写前重读最新 metadata：提取 LLM 窗口可达秒~分钟级，期间用户可能补附件/切版本/PATCH metadata。
    // 若用调用前快照整包覆写，会静默丢掉这些字段；只合并提取标记字段。
    const row = db.prepare('SELECT content, metadata FROM messages WHERE id = ?').get(msg.id) as
      | { content: string | null; metadata: string | null }
      | undefined;
    if (!row) continue;
    // 同一窗口内正文被编辑/切版本：本轮提取读到的是旧内容，新内容还没被提取过，
    // 不能标 extracted，否则它会从「未提取」里消失、永远进不了记忆；留给下一轮提取。
    if (row.content !== msg.content) continue;
    let meta: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.metadata || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        meta = parsed as Record<string, unknown>;
      }
    } catch {
      meta = {};
    }
    meta.memory_extracted = true;
    if (noopExtractedAt) {
      meta.memory_noop_extracted_at = noopExtractedAt;
    }
    db.prepare('UPDATE messages SET metadata = ? WHERE id = ?')
      .run(JSON.stringify(meta), msg.id);
  }
}

function hasRepairableExtractionCandidate(db: ReturnType<typeof getDb>, taskId: number): boolean {
  if (!hasTable(db, 'memory_extraction_candidates')) return false;
  const row = db.prepare(`
    SELECT id FROM memory_extraction_candidates
    WHERE task_id = ? AND status = 'repairable'
    LIMIT 1
  `).get(taskId);
  return Boolean(row);
}

type RefreshBoundary = {
  sourceMsgIds: string[];
  timestampMs: number | null;
};

function resolveTurnCadence(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1) {
    return value;
  }
  return fallback;
}

function isConversationMemoryIgnored(db: ReturnType<typeof getDb>, conversationId: string): boolean {
  if (!hasTable(db, 'conversations')) return false;
  const row = db.prepare('SELECT ignore_memory FROM conversations WHERE id = ?').get(conversationId) as
    | { ignore_memory: number | null }
    | undefined;
  return Boolean(row?.ignore_memory);
}

function hasActiveOpenThreads(db: ReturnType<typeof getDb>, characterId: string): boolean {
  if (!hasTable(db, 'character_memory_profiles')) return false;
  const row = db.prepare(
    'SELECT open_threads FROM character_memory_profiles WHERE character_id = ?'
  ).get(characterId) as { open_threads: string | null } | undefined;
  if (!row?.open_threads) return false;
  try {
    const parsed = JSON.parse(row.open_threads);
    return Array.isArray(parsed) && parsed.some(item => typeof item === 'string' && item.trim().length > 0);
  } catch {
    return false;
  }
}

function hasActiveProfileUpdateTask(db: ReturnType<typeof getDb>, characterId: string): boolean {
  if (!hasTable(db, 'character_memory_profile_update_tasks')) return false;
  const row = db.prepare(`
    SELECT id FROM character_memory_profile_update_tasks
    WHERE character_id = ? AND status IN ('pending', 'processing')
    LIMIT 1
  `).get(characterId);
  return Boolean(row);
}

function hasActiveWorksUpdateTask(db: ReturnType<typeof getDb>, characterId: string): boolean {
  if (!hasTable(db, 'character_works_update_tasks')) return false;
  const row = db.prepare(`
    SELECT id FROM character_works_update_tasks
    WHERE character_id = ? AND status IN ('pending', 'processing')
    LIMIT 1
  `).get(characterId);
  return Boolean(row);
}

function extractStringIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) {
      ids.push(item);
    } else if (Array.isArray(item)) {
      for (const nested of item) {
        if (typeof nested === 'string' && nested.trim()) ids.push(nested);
      }
    }
  }
  return ids;
}

function getLastProfileRefreshBoundary(db: ReturnType<typeof getDb>, characterId: string): RefreshBoundary | null {
  if (hasTable(db, 'character_memory_profile_update_tasks')) {
    const taskRow = db.prepare(`
      SELECT patch_json, source_time, created_at
      FROM character_memory_profile_update_tasks
      WHERE character_id = ? AND status = 'done'
      ORDER BY id DESC
      LIMIT 1
    `).get(characterId) as { patch_json: string | null; source_time: string | null; created_at: string | null } | undefined;
    if (taskRow) {
      let sourceMsgIds: string[] = [];
      if (taskRow.patch_json) {
        try {
          const parsed = JSON.parse(taskRow.patch_json) as { source_msg_ids?: unknown };
          sourceMsgIds = extractStringIds(parsed?.source_msg_ids);
        } catch {
          sourceMsgIds = [];
        }
      }
      return {
        sourceMsgIds,
        timestampMs: parseStoredTimestamp(taskRow.source_time) ?? parseStoredTimestamp(taskRow.created_at),
      };
    }
  }

  if (hasTable(db, 'character_memory_profiles')) {
    const profileRow = db.prepare(`
      SELECT source_time, source_msg_ids
      FROM character_memory_profiles
      WHERE character_id = ?
    `).get(characterId) as { source_time?: string | null; source_msg_ids?: string | null } | undefined;
    if (profileRow && (profileRow.source_time || profileRow.source_msg_ids)) {
      let sourceMsgIds: string[] = [];
      if (profileRow.source_msg_ids) {
        try {
          sourceMsgIds = extractStringIds(JSON.parse(profileRow.source_msg_ids));
        } catch {
          sourceMsgIds = [];
        }
      }
      const timestampMs = parseStoredTimestamp(profileRow.source_time);
      if (sourceMsgIds.length > 0 || timestampMs !== null) {
        return { sourceMsgIds, timestampMs };
      }
    }
  }

  return null;
}

function getLastWorksRefreshBoundary(db: ReturnType<typeof getDb>, characterId: string): RefreshBoundary | null {
  if (!hasTable(db, 'character_works_update_tasks')) return null;
  const taskRow = db.prepare(`
    SELECT source_msg_ids, source_time, created_at
    FROM character_works_update_tasks
    WHERE character_id = ? AND status = 'done'
    ORDER BY id DESC
    LIMIT 1
  `).get(characterId) as { source_msg_ids: string | null; source_time: string | null; created_at: string | null } | undefined;
  if (!taskRow) return null;

  let sourceMsgIds: string[] = [];
  if (taskRow.source_msg_ids) {
    try {
      sourceMsgIds = extractStringIds(JSON.parse(taskRow.source_msg_ids));
    } catch {
      sourceMsgIds = [];
    }
  }
  return {
    sourceMsgIds,
    timestampMs: parseStoredTimestamp(taskRow.source_time) ?? parseStoredTimestamp(taskRow.created_at),
  };
}

function countProcessedUserTurnsSince(
  db: ReturnType<typeof getDb>,
  conversationId: string,
  boundary: RefreshBoundary | null,
): number {
  const scope = resolveMessageScope(db, conversationId);

  if (boundary && boundary.sourceMsgIds.length > 0) {
    const row = db.prepare(`
      SELECT MAX(seq) AS max_seq
      FROM messages
      WHERE ${scope.sql}
        AND id IN (SELECT value FROM json_each(?))
    `).get(...scope.params, JSON.stringify(boundary.sourceMsgIds)) as { max_seq: number | null } | undefined;
    if (typeof row?.max_seq === 'number' && Number.isFinite(row.max_seq) && row.max_seq > 0) {
      const countRow = db.prepare(`
        SELECT COUNT(*) AS cnt
        FROM messages
        WHERE ${scope.sql}
          AND role = 'user'
          AND (${MEMORY_PROCESSED_SQL})
          AND seq > ?
      `).get(...scope.params, row.max_seq) as { cnt: number };
      return countRow.cnt;
    }
  }

  if (boundary && boundary.timestampMs !== null) {
    const rows = db.prepare(`
      SELECT created_at
      FROM messages
      WHERE ${scope.sql}
        AND role = 'user'
        AND (${MEMORY_PROCESSED_SQL})
    `).all(...scope.params) as { created_at: string }[];
    let count = 0;
    for (const row of rows) {
      const ms = parseStoredTimestamp(row.created_at);
      if (ms !== null && ms > boundary.timestampMs) count += 1;
    }
    return count;
  }

  const countRow = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM messages
    WHERE ${scope.sql}
      AND role = 'user'
      AND (${MEMORY_PROCESSED_SQL})
  `).get(...scope.params) as { cnt: number };
  return countRow.cnt;
}

function resolveZeroInsertProfileRefreshReason(
  db: ReturnType<typeof getDb>,
  characterId: string,
  conversationId: string,
  profileCadence: number,
): 'open_thread_check' | 'turn_cadence' | null {
  if (hasActiveProfileUpdateTask(db, characterId)) return null;
  if (hasActiveOpenThreads(db, characterId)) return 'open_thread_check';
  const boundary = getLastProfileRefreshBoundary(db, characterId);
  const turnsSinceRefresh = countProcessedUserTurnsSince(db, conversationId, boundary);
  return turnsSinceRefresh >= profileCadence ? 'turn_cadence' : null;
}

function shouldEnqueueWorksByCadence(
  db: ReturnType<typeof getDb>,
  characterId: string,
  conversationId: string,
  worksCadence: number,
): boolean {
  if (hasActiveWorksUpdateTask(db, characterId)) return false;
  const boundary = getLastWorksRefreshBoundary(db, characterId);
  const turnsSinceRefresh = countProcessedUserTurnsSince(db, conversationId, boundary);
  return turnsSinceRefresh >= worksCadence;
}

/**
 * 组装提取参考的两段材料。
 *
 * 放在队列层而不是 memory-engine 内部，是为了避开循环依赖：
 * memory-extraction-reference → memory-retrieval → memory-engine。
 * 队列层同时依赖两侧是安全的（两者都能独立完整加载）。
 *
 * 本地关键词检索作为向量召回失败时的兜底注入进去，同样是为了不让下层反向依赖 memory-engine。
 */
function buildExtractionReferenceProvider(
  characterId: string,
  settings: ReturnType<typeof loadSettings>,
): ExtractionReferenceProvider | undefined {
  try {
    const deps = { localRetrieve: retrieveRelevantMemories };
    const overview = buildExtractionOverview(characterId, settings, deps);

    return {
      overview,
      recallForLifecycle: async (candidates) => {
        const reference = await buildLifecycleReference(characterId, candidates, settings, deps);
        return {
          text: reference.text,
          profileText: overview.profileText,
          mode: reference.mode,
          // 顺序与 text 里的 E 编号严格一致，供模型指认的 target 映射回记忆 id
          memoryIds: reference.memories.map(memory => memory.id),
          diagnostics: reference.diagnostics,
        };
      },
    };
  } catch (error) {
    // 兜底：参考材料构建失败绝不能让提取任务整体失败重试。
    // 返回 undefined 时 extractMemories 退回「全量已有记忆」的旧路径，宁可多给也不丢记忆。
    structuredLog('warn', 'memory.extraction.reference_unavailable', {
      characterId,
      status: 'failed',
    }, error);
    return undefined;
  }
}

function markTaskStartedAt(db: ReturnType<typeof getDb>, task: ExtractionTaskRow): void {
  if (!task.claim_token) return;
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE memory_tasks
    SET started_at = ?, updated_at = ?
    WHERE id = ? AND claim_token = ? AND status = 'processing'
  `).run(now, now, task.id, task.claim_token);
}

function groupExtractionMessages(messages: Message[]): Message[][] {
  const groups: Message[][] = [];
  let pendingUserGroup: Message[] | null = null;

  for (const message of messages) {
    if (message.role === 'user') {
      pendingUserGroup = [message];
      groups.push(pendingUserGroup);
    } else if (message.role === 'assistant' && pendingUserGroup) {
      pendingUserGroup.push(message);
      pendingUserGroup = null;
    } else {
      groups.push([message]);
      pendingUserGroup = null;
    }
  }

  return groups;
}

/**
 * 把尚未出现在 active task 中的消息写入数据库。
 *
 * linked view 会共享祖先消息，不能按 conversation_id 去重；否则同一物理消息可从
 * 不同 view 重复排队，而同一 view 的后续新消息又会被旧任务误吞。单写实例事务内
 * 按 message id 取差集，既消除跨 view 重复，也保留真正的新消息。
 */
export function enqueueExtraction(
  characterId: string,
  conversationId: string,
  messages: Message[],
): void {
  const db = getDb();

  const uniqueMessages: Message[] = [];
  const inputIds = new Set<string>();
  for (const message of messages) {
    if (!message.id || inputIds.has(message.id)) continue;
    inputIds.add(message.id);
    uniqueMessages.push(message);
  }
  if (uniqueMessages.length === 0) return;
  const messageGroups = groupExtractionMessages(uniqueMessages);

  const insertTask = db.transaction(() => {
    const activeRows = db.prepare(`
      SELECT message_ids
      FROM memory_tasks
      WHERE status IN ('pending', 'processing')
    `).all() as { message_ids: string }[];
    const activeMessageIds = new Set<string>();
    for (const row of activeRows) {
      try {
        const ids = JSON.parse(row.message_ids);
        if (!Array.isArray(ids)) continue;
        for (const id of ids) {
          if (typeof id === 'string') activeMessageIds.add(id);
        }
      } catch {
        // 损坏的旧任务会在处理时进入失败诊断；不能让它阻断所有新任务入队。
      }
    }

    const inactiveGroups = messageGroups.filter(
      group => !group.some(message => activeMessageIds.has(message.id)),
    );
    const userIds = inactiveGroups
      .map(group => group.find(message => message.role === 'user')?.id)
      .filter((id): id is string => Boolean(id));
    const eligibleUserIds = new Set<string>();
    if (userIds.length > 0) {
      const userRows = db.prepare(`
        SELECT id, metadata
        FROM messages
        WHERE id IN (SELECT value FROM json_each(?))
      `).all(JSON.stringify(userIds)) as { id: string; metadata: string | null }[];
      for (const row of userRows) {
        if (!isMessageMemoryExtracted(parseMessageMetadata(row.metadata))) {
          eligibleUserIds.add(row.id);
        }
      }
    }

    const pendingMessages = inactiveGroups
      .filter(group => {
        const user = group.find(message => message.role === 'user');
        return !user || eligibleUserIds.has(user.id);
      })
      .flat();
    if (pendingMessages.length === 0) return false;

    const now = new Date().toISOString();
    const result = extractionTaskQueue.enqueue(db, {
      columns: {
        character_id: characterId,
        conversation_id: conversationId,
        message_ids: JSON.stringify(pendingMessages.map(message => message.id)),
        created_at: now,
        updated_at: now,
      },
    });
    return result.inserted;
  });
  const inserted = insertTask.immediate();
  if (!inserted) return;

  extractionDrainGate.trigger();
}

/** 服务启动时调用：仅回收租约已过期/缺失的 processing（崩溃孤儿），不抢另一实例 in-flight 任务 */
export function recoverStaleTasks(): void {
  const db = getDb();
  extractionTaskQueue.recoverStale(db);
  // 诊断字段 started_at：过期回收后清掉，避免 UI 把孤儿当仍在跑
  db.prepare(`
    UPDATE memory_tasks
    SET started_at = NULL
    WHERE status = 'pending'
      AND claim_token IS NULL
      AND started_at IS NOT NULL
  `).run();
}

/**
 * 领取并处理至多一条提取任务。
 * 同对话串行：SQL 层排除 inFlightConversations，避免误标 done 丢新消息。
 */
async function processOneExtractionTask(): Promise<{ claimed: number }> {
  const db = getDb();
  const inFlightList = [...inFlightConversations];
  const filters = inFlightList.length > 0
    ? [{
        sql: `conversation_id NOT IN (${inFlightList.map(() => '?').join(',')})`,
        params: inFlightList,
      }]
    : [];

  const tasks = extractionTaskQueue.claim<ExtractionTaskRow>(db, {
    limit: 1,
    filters,
  });
  const task = tasks[0];
  if (!task) return { claimed: 0 };

  inFlightConversations.add(task.conversation_id);

  try {
    // started_at 仅诊断用；写失败不得阻断提取（旧库/精简测试 fixture 可能无该列）
    try {
      markTaskStartedAt(db, task);
    } catch {
      // ignore diagnostic column write failures
    }

    const settings = loadSettings();
    const messageIds: string[] = JSON.parse(task.message_ids);

    // 从数据库重新读取消息内容（防止内容已被编辑），含 created_at 用于拼时间戳
    const messages = db.prepare(
      `SELECT * FROM messages
       WHERE id IN (SELECT value FROM json_each(?))
       ORDER BY seq ASC, created_at ASC`
    ).all(JSON.stringify(messageIds)) as ExtractionMessage[];

    if (messages.length > 0) {
      // 查询角色名称，用于拼装对话文本
      const charRow = db.prepare('SELECT name FROM characters WHERE id = ?').get(task.character_id) as { name: string } | undefined;
      const characterName = charRow?.name || '角色';

      const { text: convText, includedCompleteUserIds, messageRefs } = buildExtractionText(
        messages,
        characterName,
        settings.client_timezone,
      );
      if (!convText) {
        extractionTaskQueue.complete(db, task);
        return { claimed: 1 };
      }

      // 与提取正文同时读取，避免模型调用期间插入历史回复后，消息序号来自不同快照。
      let profileSource: ReturnType<typeof captureProfileSource> = { sourceTime: null, sourceMessageIds: [] };
      try {
        profileSource = captureProfileSource(db, task.conversation_id, messages, messageRefs);
      } catch (profileErr) {
        structuredLog('warn', 'memory.profile.source_unavailable', {
          taskId: task.id,
          characterId: task.character_id,
          conversationId: task.conversation_id,
          operation: 'capture_profile_source',
        }, profileErr);
      }

      // 崩溃恢复：若记忆结果已 durable 提交，只补齐 metadata 与 task 状态，不再次调用 LLM。
      const alreadyCommitted = getCommittedExtractionResult(task.id, db);
      let mergeCount = alreadyCommitted?.mergeCount ?? 0;
      let insertCount = alreadyCommitted?.insertCount ?? 0;

      if (!alreadyCommitted) {
        const extracted = await extractMemories(task.character_id, convText, settings, {
          messageIds,
          messageRefs,
          taskId: task.id,
          conversationId: task.conversation_id,
          reference: buildExtractionReferenceProvider(task.character_id, settings),
        });
        mergeCount = extracted.mergeCount;
        insertCount = extracted.insertCount;
      }

      if (insertCount === 0 && mergeCount === 0 && hasRepairableExtractionCandidate(db, task.id)) {
        throw new Error('repairable memory extraction candidate created; task remains retryable');
      }

      // 标记用户消息已处理：有实际写入时仅标 memory_extracted，无写入时保留 noop 时间戳语义，
      // 以便后续 cadence 统计把本轮已处理轮次计入，且不阻塞解耦后的画像/片单刷新判定。
      const hasAtomicMemoryChanges = insertCount > 0 || mergeCount > 0;
      if (hasAtomicMemoryChanges) {
        markIncludedUserMessagesProcessed(db, messages, includedCompleteUserIds);
      } else {
        markIncludedUserMessagesProcessed(db, messages, includedCompleteUserIds, new Date().toISOString());
      }

      const conversationIgnored = !hasAtomicMemoryChanges && isConversationMemoryIgnored(db, task.conversation_id);
      const profileCadence = resolveTurnCadence(
        settings.profile_refresh_turn_cadence,
        DEFAULT_PROFILE_REFRESH_TURN_CADENCE,
      );
      const worksCadence = resolveTurnCadence(
        settings.works_refresh_turn_cadence,
        DEFAULT_WORKS_REFRESH_TURN_CADENCE,
      );

      // 角色画像更新：有新记忆/合并时照常入队；无原子记忆写入时，非 ignore_memory 对话在
      // 存在活跃 open_threads 或距上次画像刷新达到轮次阈值（且无 pending/processing 重复任务）时触发刷新。
      const profileRefreshReason = hasAtomicMemoryChanges
        ? 'memory_extraction'
        : conversationIgnored
          ? null
          : resolveZeroInsertProfileRefreshReason(db, task.character_id, task.conversation_id, profileCadence);

      if (profileRefreshReason) {
        try {
          enqueueMemoryProfilePatchExtraction(task.character_id, convText, profileRefreshReason, db, profileSource);
          triggerMemoryProfileQueue();
        } catch (profileErr) {
          structuredLog('error', 'memory.profile.enqueue_failed', {
            taskId: task.id,
            characterId: task.character_id,
            conversationId: task.conversation_id,
            operation: 'enqueue_profile_update',
            status: 'failed',
          }, profileErr);
        }
      }

      // 作品片单更新：有新记忆/合并时照常入队；无原子记忆写入时按轮次阈值解耦触发。
      // 独立 try/catch：失败不得影响提取结果，也不得影响上面的画像入队。
      // 「不提取记忆」的对话由上面的 conversationIgnored 与 enqueueWorksCatalogUpdate 双重拦截。
      const shouldEnqueueWorks = hasAtomicMemoryChanges
        || (!conversationIgnored && shouldEnqueueWorksByCadence(db, task.character_id, task.conversation_id, worksCadence));

      if (shouldEnqueueWorks) {
        try {
          const worksTaskId = enqueueWorksCatalogUpdate(task.character_id, {
            sourceText: convText,
            sourceMsgIds: Object.values(messageRefs),
            // 与 messageRefs 的末条来源保持一致，空正文没有进入提取文本。
            sourceTime: messages.findLast(message => message.content)?.created_at ?? null,
            conversationId: task.conversation_id,
          }, db);
          if (worksTaskId !== null) triggerWorksCatalogQueue();
        } catch (worksErr) {
          structuredLog('error', 'memory.works_catalog.enqueue_failed', {
            taskId: task.id,
            characterId: task.character_id,
            conversationId: task.conversation_id,
            operation: 'enqueue_works_catalog_update',
            status: 'failed',
          }, worksErr);
        }
      }

      // 把合并数量写回任务，供外部轮询
      if (mergeCount > 0) {
        extractionTaskQueue.complete(db, task, { columns: { merge_count: mergeCount } });
      } else {
        extractionTaskQueue.complete(db, task);
      }
    } else {
      extractionTaskQueue.complete(db, task);
    }
  } catch (err) {
    structuredLog('error', 'memory.extraction.failed', {
      taskId: task.id,
      characterId: task.character_id,
      conversationId: task.conversation_id,
      operation: 'extract',
      status: 'failed',
    }, err);
    const errorMessage = err instanceof Error ? err.message : String(err);
    try {
      extractionTaskQueue.fail(db, task, errorMessage);
    } catch {
      // 极旧 schema 可能缺 retry_count/error_message：降级为按 claim 清状态
      try {
        db.prepare(`
          UPDATE memory_tasks
          SET status = 'failed', claim_token = NULL, lease_expires_at = NULL, updated_at = ?
          WHERE id = ? AND claim_token = ?
        `).run(new Date().toISOString(), task.id, task.claim_token);
      } catch {
        db.prepare(`
          UPDATE memory_tasks SET status = 'failed', updated_at = ? WHERE id = ?
        `).run(new Date().toISOString(), task.id);
      }
    }
  } finally {
    inFlightConversations.delete(task.conversation_id);
  }

  return { claimed: 1 };
}

const extractionDrainGate = extractionTaskQueue.createDrainGate(
  () => processOneExtractionTask(),
  {
    maxRounds: 100_000,
    onError: (err) => {
      structuredLog('error', 'memory.extraction.queue_failed', {
        operation: 'drain',
        status: 'failed',
      }, err);
    },
  },
);

/** 手动触发队列处理（用于外部调用） */
export function triggerQueue(): void {
  extractionDrainGate.trigger();
}

export function getQueueLength(): number {
  const db = getDb();
  const row = db.prepare(
    "SELECT COUNT(*) as cnt FROM memory_tasks WHERE status IN ('pending','processing')"
  ).get() as { cnt: number };
  return row.cnt;
}

export function isProcessing(): boolean {
  return extractionDrainGate.isActive();
}

export function __processQueueForTest(): Promise<void> {
  // 测试用：同步排空一轮（drain gate 是 fire-and-forget，这里直接循环）
  return (async () => {
    for (let i = 0; i < 1000; i += 1) {
      const result = await processOneExtractionTask();
      if (result.claimed === 0) break;
    }
  })();
}
