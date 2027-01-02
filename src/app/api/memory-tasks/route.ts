import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { enqueueExtraction } from '@/lib/memory-queue';
import { buildChainMessageScope, resolveConversationChain } from '@/lib/conversation-chain';
import { loadPendingMemoryExtractionBatch } from '@/lib/memory-extraction-scope';
import { readJsonObject } from '@/lib/request-json';
import { z } from 'zod';

const DEFAULT_STUCK_THRESHOLD_MS = 5 * 60 * 1000;
const memoryTasksPostBodySchema = z.object({
  conversation_id: z.string().min(1),
});

type MemoryTasksSchemaInfo = {
  hasRetryCount: boolean;
  hasErrorMessage: boolean;
  hasStartedAt: boolean;
  hasScopesTable: boolean;
};

type MemoryTaskRow = {
  id: number;
  status: string;
  merge_count: number;
  retry_count: number;
  error_message: string | null;
  started_at: string | null;
  updated_at: string;
};

const schemaInfoCache = new WeakMap<object, MemoryTasksSchemaInfo>();

function getMemoryTasksSchemaInfo(db: ReturnType<typeof getDb>): MemoryTasksSchemaInfo {
  const cached = schemaInfoCache.get(db);
  if (cached) return cached;

  const columns = db.prepare('PRAGMA table_info(memory_tasks)').all() as { name: string }[];
  const hasScopesTable = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_task_scopes'"
  ).get() !== undefined;

  const info: MemoryTasksSchemaInfo = {
    hasRetryCount: columns.some(column => column.name === 'retry_count'),
    hasErrorMessage: columns.some(column => column.name === 'error_message'),
    hasStartedAt: columns.some(column => column.name === 'started_at'),
    hasScopesTable,
  };
  schemaInfoCache.set(db, info);
  return info;
}

function buildDiagnosticSelectColumns(schemaInfo: MemoryTasksSchemaInfo): string {
  return [
    schemaInfo.hasRetryCount ? 'task.retry_count' : '0 AS retry_count',
    schemaInfo.hasErrorMessage ? 'task.error_message' : 'NULL AS error_message',
    schemaInfo.hasStartedAt ? 'task.started_at' : 'NULL AS started_at',
  ].join(',\n      ');
}

function isActiveTaskStatus(status: string): boolean {
  return status === 'pending' || status === 'processing';
}

function compareTaskPriority(a: MemoryTaskRow, b: MemoryTaskRow): number {
  const aActive = isActiveTaskStatus(a.status) ? 0 : 1;
  const bActive = isActiveTaskStatus(b.status) ? 0 : 1;
  if (aActive !== bActive) return aActive - bActive;
  if (a.updated_at !== b.updated_at) {
    return a.updated_at > b.updated_at ? -1 : 1;
  }
  return b.id - a.id;
}

function queryLatestMemoryTaskForConversation(
  db: ReturnType<typeof getDb>,
  conversationId: string,
  schemaInfo: MemoryTasksSchemaInfo,
): MemoryTaskRow | undefined {
  const diagnosticColumns = buildDiagnosticSelectColumns(schemaInfo);
  const chain = resolveConversationChain(db, conversationId);

  if (!schemaInfo.hasScopesTable) {
    const scope = buildChainMessageScope(chain);
    // 兼容无 memory_task_scopes 表的最小测试库/旧库：回退到按 messages 主键逐条校验的 OR EXISTS 查询。
    return db.prepare(`
      SELECT
        task.id,
        task.status,
        task.merge_count,
        ${diagnosticColumns},
        task.updated_at
      FROM memory_tasks AS task
      WHERE task.conversation_id = ?
        OR EXISTS (
          SELECT 1
          FROM json_each(
            CASE WHEN json_valid(task.message_ids) THEN task.message_ids ELSE '[]' END
          ) AS task_message
          CROSS JOIN messages AS visible_message
          WHERE task_message.type = 'text'
            AND visible_message.id = task_message.value
            AND ${scope.sql}
        )
      ORDER BY
        CASE WHEN task.status IN ('pending', 'processing') THEN 0 ELSE 1 END,
        task.updated_at DESC,
        task.id DESC
      LIMIT 1
    `).get(conversationId, ...scope.params) as MemoryTaskRow | undefined;
  }

  // 1. 直接按 conversation_id 走活跃部分索引 / 更新时间复合索引各取最多 1 条。
  const directActive = db.prepare(`
    SELECT
      task.id,
      task.status,
      task.merge_count,
      ${diagnosticColumns},
      task.updated_at
    FROM memory_tasks AS task
    WHERE task.conversation_id = ?
      AND task.status IN ('pending', 'processing')
    ORDER BY task.updated_at DESC, task.id DESC
    LIMIT 1
  `).get(conversationId) as MemoryTaskRow | undefined;

  const directBest = directActive ?? (db.prepare(`
    SELECT
      task.id,
      task.status,
      task.merge_count,
      ${diagnosticColumns},
      task.updated_at
    FROM memory_tasks AS task
    WHERE task.conversation_id = ?
    ORDER BY task.updated_at DESC, task.id DESC
    LIMIT 1
  `).get(conversationId) as MemoryTaskRow | undefined);

  // 2. 从 memory_task_scopes 收集跨对话候选任务与分叉祖先段候选任务。
  const candidateTaskIds = new Set<number>();
  const crossRows = db.prepare(`
    SELECT task_id
    FROM memory_task_scopes
    WHERE conversation_id = ?
      AND is_cross = 1
  `).all(conversationId) as { task_id: number }[];
  for (const row of crossRows) {
    candidateTaskIds.add(row.task_id);
  }

  if (chain.length > 1) {
    const ancestorScopeStmt = db.prepare(`
      SELECT task_id
      FROM memory_task_scopes
      WHERE conversation_id = ?
        AND min_seq <= ?
    `);
    for (const segment of chain) {
      if (segment.seqEnd === null) continue;
      const ancestorRows = ancestorScopeStmt.all(segment.conversationId, segment.seqEnd) as { task_id: number }[];
      for (const row of ancestorRows) {
        candidateTaskIds.add(row.task_id);
      }
    }
  }

  if (directBest) {
    candidateTaskIds.delete(directBest.id);
  }

  if (candidateTaskIds.size === 0) {
    return directBest;
  }

  // 3. 对候选任务逐条回查 visible_message（防止消息删除后的陈旧命中），再与 directBest 按优先级二选一。
  const scope = buildChainMessageScope(chain);
  const scopeBest = db.prepare(`
    SELECT
      task.id,
      task.status,
      task.merge_count,
      ${diagnosticColumns},
      task.updated_at
    FROM json_each(?) AS candidate
    CROSS JOIN memory_tasks AS task ON task.id = candidate.value
    WHERE EXISTS (
      SELECT 1
      FROM json_each(
        CASE WHEN json_valid(task.message_ids) THEN task.message_ids ELSE '[]' END
      ) AS task_message
      CROSS JOIN messages AS visible_message
      WHERE task_message.type = 'text'
        AND visible_message.id = task_message.value
        AND ${scope.sql}
    )
    ORDER BY
      CASE WHEN task.status IN ('pending', 'processing') THEN 0 ELSE 1 END,
      task.updated_at DESC,
      task.id DESC
    LIMIT 1
  `).get(JSON.stringify([...candidateTaskIds]), ...scope.params) as MemoryTaskRow | undefined;

  if (!directBest) return scopeBest;
  if (!scopeBest) return directBest;
  return compareTaskPriority(directBest, scopeBest) <= 0 ? directBest : scopeBest;
}

function parseStuckThreshold(value: string | null): number {
  if (!value) return DEFAULT_STUCK_THRESHOLD_MS;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_STUCK_THRESHOLD_MS;
}

function calculateStuckDiagnostics(
  status: string,
  startedAt: string | null,
  thresholdMs: number,
): { isStuck: boolean; stuckMs: number | null } {
  if (status !== 'processing' || !startedAt) {
    return { isStuck: false, stuckMs: null };
  }

  const startedTime = Date.parse(startedAt);
  if (!Number.isFinite(startedTime)) {
    return { isStuck: false, stuckMs: null };
  }

  const stuckMs = Math.max(0, Date.now() - startedTime);
  return { isStuck: stuckMs >= thresholdMs, stuckMs };
}

export async function GET(request: NextRequest) {
  const conversationId = request.nextUrl.searchParams.get('conversation_id')?.trim();
  const stuckThresholdMs = parseStuckThreshold(request.nextUrl.searchParams.get('stuck_threshold_ms'));

  if (!conversationId) {
    return NextResponse.json({ error: 'Missing conversation_id' }, { status: 400 });
  }

  const db = getDb();
  const schemaInfo = getMemoryTasksSchemaInfo(db);
  const row = queryLatestMemoryTaskForConversation(db, conversationId, schemaInfo);

  if (!row) {
    return NextResponse.json({
      status: 'idle',
      mergeCount: 0,
      retryCount: 0,
      errorMessage: null,
      startedAt: null,
      isStuck: false,
      stuckMs: null,
      stuckThresholdMs,
      updatedAt: null,
    });
  }

  const startedAt = row.started_at || null;
  const stuckDiagnostics = calculateStuckDiagnostics(row.status, startedAt, stuckThresholdMs);

  return NextResponse.json({
    status: row.status,
    mergeCount: row.merge_count || 0,
    retryCount: row.retry_count || 0,
    errorMessage: row.error_message || null,
    startedAt,
    isStuck: stuckDiagnostics.isStuck,
    stuckMs: stuckDiagnostics.stuckMs,
    stuckThresholdMs,
    updatedAt: row.updated_at,
  });
}

/**
 * POST /api/memory-tasks
 * 手动触发记忆提取
 * body: { conversation_id: string }
 */
export async function POST(request: NextRequest) {
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;

  const parsed = memoryTasksPostBodySchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Missing conversation_id' }, { status: 400 });
  }
  const { conversation_id } = parsed.data;

  const db = getDb();

  // 获取对话信息
  const conversation = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversation_id) as { id: string; character_id: string } | undefined;
  if (!conversation) {
    return NextResponse.json({ error: '对话不存在' }, { status: 404 });
  }

  const { unprocessedUsers, extractionMessages } = loadPendingMemoryExtractionBatch(db, conversation_id);
  if (unprocessedUsers.length === 0) {
    return NextResponse.json({ error: '没有待提取的消息' }, { status: 400 });
  }

  // 入队提取
  enqueueExtraction(conversation.character_id, conversation_id, extractionMessages);

  return NextResponse.json({ ok: true, messageCount: extractionMessages.length });
}
