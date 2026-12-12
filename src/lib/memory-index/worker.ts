import type { Database } from 'better-sqlite3';
import type { MemoryEngineSettings } from '@/types';
import { getDb } from '@/lib/db';
import { loadSettings } from '@/lib/settings';
import { resolveMemoryRuntimePolicy } from '@/lib/memory-runtime-policy';
import { structuredLog } from '@/lib/structured-log';
import { hasPendingMemoryIndexTasks, processMemoryEmbeddingTasks } from '@/lib/memory-embeddings';

const MEMORY_INDEX_PROCESS_BATCH_LIMIT = 8;
const MEMORY_INDEX_DRAIN_MAX_BATCHES = 32;
const MEMORY_INDEX_DRAIN_MAX_DURATION_MS = 25_000;
const MEMORY_INDEX_MIN_EMBEDDING_TIMEOUT_MS = 10_000;
const MEMORY_INDEX_DRAIN_RETRY_DELAY_MS = 30_000;

export type MemoryIndexProcessingBlockedReason =
  | 'memory_engine_disabled'
  | 'memory_index_disabled'
  | 'external_memory_payloads_disabled'
  | 'embedding_disabled'
  | 'embedding_api_base_missing'
  | 'embedding_model_missing';

/** 面板和清理按配置目标工作，只有能实际运行时才允许发请求、复用导入向量。 */
export function resolveIndexSettings(engine: MemoryEngineSettings) {
  const target = {
    provider: 'openai-compatible',
    model: engine.embedding_model?.trim() || '',
    dimension: Math.floor(Number(engine.embedding_dimension || 0)),
  };
  const apiBase = engine.embedding_api_base?.trim();
  let blockedReason: MemoryIndexProcessingBlockedReason | null = null;
  if (!resolveMemoryRuntimePolicy({ memory_engine: engine, limit_inject: false }).indexEnabled) {
    const explicit = Object.prototype.hasOwnProperty.call(engine, 'index_enabled');
    blockedReason = explicit ? 'memory_index_disabled'
      : engine.enabled ? 'embedding_disabled' : 'memory_engine_disabled';
  } else if (engine.allow_external_memory_payloads === false) {
    blockedReason = 'external_memory_payloads_disabled';
  } else if (!apiBase) {
    blockedReason = 'embedding_api_base_missing';
  } else if (!target.model) {
    blockedReason = 'embedding_model_missing';
  }
  const config = blockedReason ? null : {
    ...target,
    api_base: apiBase,
    api_key: engine.embedding_api_key,
    timeout_ms: Math.max(engine.embedding_timeout_ms || 0, MEMORY_INDEX_MIN_EMBEDDING_TIMEOUT_MS),
  };
  return { target, config, blockedReason };
}

function readIndexSettings(db: Database) {
  try {
    return resolveIndexSettings(loadSettings(db).memory_engine);
  } catch (error) {
    structuredLog('error', 'memory.index.config_resolve_failed', {
      operation: 'resolve_config', status: 'failed',
    }, error);
    return null;
  }
}

export function resolveMemoryIndexTarget(db: Database = getDb()) {
  const settings = readIndexSettings(db);
  return settings?.config ? settings.target : null;
}

// 只有当前循环能安排下一批。停止后迟到的回调不能覆盖随后重建的循环。
type Drain = { requested: boolean; timer?: ReturnType<typeof setTimeout>; stoppedForCharacter?: boolean };
const drains = new WeakMap<Database, Drain>();

export function stopMemoryIndexProcessing(db: Database, characterId?: string): boolean {
  const active = drains.get(db);
  if (!active) return false;
  if (active.timer !== undefined) clearTimeout(active.timer);
  // 立即允许重建。旧批次中的其他角色还可能因临时失败重新入队，结束时再检查一次。
  active.stoppedForCharacter = Boolean(characterId);
  return drains.delete(db);
}

async function drainMemoryIndexTasks(db: Database, drain: Drain): Promise<number> {
  const startedAt = Date.now();
  let totalHandled = 0;
  for (let batch = 0; batch < MEMORY_INDEX_DRAIN_MAX_BATCHES; batch++) {
    if (drains.get(db) !== drain || Date.now() - startedAt >= MEMORY_INDEX_DRAIN_MAX_DURATION_MS) break;
    // 发送每一批前重读设置，避免关闭索引或外发权限后继续使用旧配置。
    const config = readIndexSettings(db)?.config;
    if (!config) break;
    drain.requested = false;
    try {
      const result = await processMemoryEmbeddingTasks(config, {
        db,
        limit: MEMORY_INDEX_PROCESS_BATCH_LIMIT,
        isTargetCurrent: () => {
          const latest = readIndexSettings(db)?.target;
          const matches = latest?.model === config.model && latest.dimension === config.dimension;
          if (!matches && latest) drain.requested = true;
          return matches;
        },
      });
      const handled = result.processed + result.failed;
      totalHandled += handled;
      if (handled < MEMORY_INDEX_PROCESS_BATCH_LIMIT && !drain.requested) break;
    } catch (error) {
      structuredLog('error', 'memory.index.process_failed', {
        operation: 'process_batch', status: 'failed',
      }, error);
      break;
    }
  }
  return totalHandled;
}

export function triggerMemoryIndexProcessing(db: Database = getDb(), delayMs = 0): boolean {
  if (!readIndexSettings(db)?.config) return false;
  const current = drains.get(db);
  if (current) {
    current.requested = true;
    return true;
  }

  const drain: Drain = { requested: false };
  drains.set(db, drain);
  drain.timer = setTimeout(async () => {
    if (drains.get(db) !== drain) return;
    drain.timer = undefined;
    try {
      const handled = await drainMemoryIndexTasks(db, drain);
      if (drains.get(db) === drain) drains.delete(db);
      else if (!drain.stoppedForCharacter || drains.has(db)) return;
      if (hasPendingMemoryIndexTasks(db)) {
        triggerMemoryIndexProcessing(db, handled > 0 ? 0 : MEMORY_INDEX_DRAIN_RETRY_DELAY_MS);
      }
    } catch (error) {
      if (drains.get(db) === drain) drains.delete(db);
      structuredLog('error', 'memory.index.drain_failed', {
        operation: 'drain', status: 'failed',
      }, error);
    }
  }, delayMs);
  return true;
}
