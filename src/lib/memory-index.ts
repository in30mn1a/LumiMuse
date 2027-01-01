import type { Database } from 'better-sqlite3';
import type { MemoryEngineSettings } from '@/types';
import { loadSettings } from '@/lib/settings';
import { structuredLog } from '@/lib/structured-log';
import {
  clearMemoryIndex,
  clearOtherTargetMemoryEmbeddings,
  enqueueMemoryEmbeddingTask,
  enqueueMissingMemoryEmbeddings,
  enqueueRebuildMemoryEmbeddings,
  enqueueStaleMemoryEmbeddings,
  enqueueUnindexedMemoryEmbeddings,
  getMemoryIndexStatus,
  hasPendingMemoryIndexTasks,
  retryFailedMemoryEmbeddings,
  stopCurrentMemoryIndexTasks,
} from '@/lib/memory-embeddings';
import {
  resolveIndexSettings,
  resolveMemoryIndexTarget,
  stopMemoryIndexProcessing,
  triggerMemoryIndexProcessing,
} from '@/lib/memory-index/worker';

export { triggerMemoryIndexProcessing };

type IndexTask = { memoryId: string; characterId: string; reason: 'created' | 'updated' };

/** 主写入已完成。单条入队失败不能中断后续记忆，也不能让调用方重试主写入。 */
export function scheduleMemoryIndex(db: Database, tasks: IndexTask | readonly IndexTask[]) {
  let queued = 0;
  for (const task of 'memoryId' in tasks ? [tasks] : tasks) {
    try {
      if (enqueueMemoryEmbeddingTask(task.memoryId, task.characterId, task.reason, db)) queued++;
    } catch (error) {
      structuredLog('error', 'memory.embedding.enqueue_failed', {
        taskId: task.memoryId, characterId: task.characterId, operation: task.reason, status: 'failed',
      }, error);
    }
  }
  return { queued, processing_started: queued > 0 && triggerMemoryIndexProcessing(db) };
}

type TransactionIndex = {
  queueMissing: (active: readonly { memoryId: string; characterId: string }[], reason: 'imported' | 'rebuild') => void;
  refreshStale: (characterId: string, memoryIds: readonly string[]) => void;
};

/** 向量的复用、作废及补建任务与原文一起提交。事务回滚时不会启动后台处理。 */
export function withMemoryIndexTransaction<T>(
  db: Database,
  write: (index: TransactionIndex) => T,
  options?: { deferTrigger?: boolean; onWakeNeeded?: () => void },
): T {
  let wake = false;
  const result = db.transaction(() => write({
    queueMissing(active, reason) {
      if (!active.length) return;
      const queued = enqueueMissingMemoryEmbeddings(db, active, reason, resolveMemoryIndexTarget(db));
      if (queued > 0) wake = true;
    },
    refreshStale(characterId, memoryIds) {
      if (enqueueStaleMemoryEmbeddings(db, characterId, memoryIds)) wake = true;
    },
  }))();
  if (wake) {
    if (options?.deferTrigger) {
      options.onWakeNeeded?.();
    } else {
      triggerMemoryIndexProcessing(db);
    }
  }
  return result;
}

export function readMemoryIndexStatus(db: Database, characterId?: string, visibleFailure?: (alias: string) => string) {
  const { target, blockedReason } = resolveIndexSettings(loadSettings(db).memory_engine);
  const status = getMemoryIndexStatus(characterId, db, target, visibleFailure);
  return status.pending > 0 && !status.processing && blockedReason
    ? { ...status, processing_blocked_reason: blockedReason }
    : status;
}

export type MemoryIndexAction =
  | 'clear_index' | 'clear_other_targets' | 'stop_current'
  | 'rebuild' | 'retry_failed' | 'index_unindexed';

export function runMemoryIndexCommand(db: Database, action: MemoryIndexAction, characterId?: string) {
  const scope = { ok: true, character_id: characterId || null };
  if (action === 'clear_index' || action === 'stop_current') {
    const wasRunning = stopMemoryIndexProcessing(db, characterId);
    try {
      // 删除认领记录使迟到的写回失效。只停止一个角色时，其他角色仍需继续。
      return action === 'clear_index'
        ? { ...scope, action, ...clearMemoryIndex(characterId, db) }
        : { ...scope, action, processing_started: false, ...stopCurrentMemoryIndexTasks(characterId, db) };
    } finally {
      if (wasRunning && hasPendingMemoryIndexTasks(db)) triggerMemoryIndexProcessing(db);
    }
  }

  const { target, blockedReason } = resolveIndexSettings(loadSettings(db).memory_engine);
  if (action === 'clear_other_targets') {
    return { ...scope, action, ...clearOtherTargetMemoryEmbeddings(characterId, target, db) };
  }
  if (action === 'index_unindexed' && !target.model) {
    return { ok: false, queued: 0, error: 'embedding model is required' };
  }
  const queued = action === 'retry_failed' ? retryFailedMemoryEmbeddings(characterId, db, target)
    : action === 'index_unindexed' ? enqueueUnindexedMemoryEmbeddings(characterId, { ...target, db })
    : enqueueRebuildMemoryEmbeddings(characterId, db);
  const processing_started = (action === 'rebuild' || queued > 0) && triggerMemoryIndexProcessing(db);
  return {
    ...scope,
    ...(action === 'rebuild' ? {} : { action }),
    queued,
    processing_started,
    ...(queued > 0 && blockedReason ? { processing_blocked_reason: blockedReason } : {}),
  };
}

/** 开启索引或切换模型后补齐缺失的活跃记忆。已排队的任务可能全部去重，仍须唤醒。 */
export function backfillMemoryIndexAfterSettingsChange(
  db: Database,
  previous: MemoryEngineSettings | undefined,
  next: MemoryEngineSettings,
) {
  const idle = { queued: 0, processing_started: false, reason: null };
  try {
    const before = previous && resolveIndexSettings(previous);
    const { target, config } = resolveIndexSettings(next);
    if (!config) return idle;
    if (before?.config && before.target.model === target.model && before.target.dimension === target.dimension) {
      return idle;
    }
    const queued = enqueueUnindexedMemoryEmbeddings(undefined, { ...target, db });
    const processing_started = (queued > 0 || hasPendingMemoryIndexTasks(db)) && triggerMemoryIndexProcessing(db);
    return { queued, processing_started, reason: before?.config ? 'target_changed' : 'index_enabled' };
  } catch (error) {
    structuredLog('error', 'memory.index.auto_backfill_failed', {
      operation: 'settings_auto_backfill', status: 'failed',
    }, error);
    return idle;
  }
}
