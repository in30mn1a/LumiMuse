import type { Database } from 'better-sqlite3';
import { enqueueMemoryEmbeddingTask, ensureMemoryEmbeddingTables } from '@/lib/memory-embeddings';
import { resolveMemoryIndexTarget } from '@/lib/memory-index-trigger';

/** 在写入事务内为缺少当前模型向量的活跃记忆排队，提交成功后再唤醒后台处理。 */
export function queueMissingIndexes(
  db: Database,
  active: { memoryId: string; characterId: string }[],
  reason: 'imported' | 'rebuild',
): number {
  if (!active.length) return 0;
  let indexingQueued = 0;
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
  for (const { memoryId, characterId } of active) {
    if (findTargetVector && findTargetVector.get(memoryId, ...targetParams)) continue;
    if (enqueueMemoryEmbeddingTask(memoryId, characterId, reason, db)) indexingQueued++;
  }
  return indexingQueued;
}
