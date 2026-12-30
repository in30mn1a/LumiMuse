import { createHash } from 'crypto';
import type Database from 'better-sqlite3';
import { DEFAULT_BACKGROUND_TASK_LEASE_SECONDS } from '@/lib/background-task-recovery';
import { createDbTaskQueue } from '@/lib/db-task-queue';
import { getDb } from '@/lib/db';
import { sanitizeUpstreamError } from '@/lib/api-client';
import { safeFetch } from '@/lib/ssrf-guard';
import { normalizeMemoryRow } from '@/lib/memory-normalization';
import { Memory } from '@/types';
const embeddingTaskQueue = createDbTaskQueue({
  table: 'memory_embedding_tasks',
  timestampMode: 'iso',
  defaultLeaseSeconds: DEFAULT_BACKGROUND_TASK_LEASE_SECONDS,
});

export interface EmbeddingAdapterConfig {
  api_base?: string;
  api_key?: string;
  model?: string;
  dimension?: number;
  timeout_ms?: number;
  provider?: string;
  signal?: AbortSignal;
}

export interface MemoryEmbeddingRow {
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
}

export interface MemoryEmbeddingTask {
  id: number;
  memory_id: string;
  character_id: string;
  reason: string;
  status: 'pending' | 'processing' | 'done' | 'failed';
  claim_token: string | null;
  lease_expires_at: string | null;
  retry_count: number;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface MemoryIndexStatus {
  /** 活跃记忆条数（当前模型应覆盖的目标集合） */
  total: number;
  /** 当前 embedding target 下 ready 的活跃记忆数（DISTINCT memory_id） */
  ready: number;
  pending: number;
  processing: number;
  failed: number;
  latest_error?: string | null;
  /** memory_embeddings 表总行数（含各模型/维度，按行计） */
  embedding_rows: number;
  /** 非当前 target 的 ready 行数（换模型后残留，检索不会使用） */
  other_target_ready: number;
  target_provider?: string | null;
  target_model?: string | null;
  target_dimension?: number | null;
}

export interface MemoryEmbeddingTarget {
  provider?: string;
  model?: string;
  dimension?: number;
}

const MAX_RECOVERABLE_EMBEDDING_ATTEMPTS = 3;
const RECOVERABLE_EMBEDDING_RETRY_DELAY_MS = 30_000;
// 非聊天调用方未指定 limit 时保留历史默认值；聊天工作包会显式传 Infinity，
// 让全部 ready active 向量参与相关性排名，避免在 token 预算前静默截断候选。
const VECTOR_RETRIEVAL_SCAN_LIMIT = 5_000;
const HOST_IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function getEmbeddingErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecoverableEmbeddingError(message: string): boolean {
  const lower = message.toLowerCase();
  if (lower.includes('timed out') || lower.includes('aborted')) return true;
  if (lower.includes('fetch failed') || lower.includes('network')) return true;
  if (/\b(econnreset|etimedout|eai_again|und_err_)\b/i.test(message)) return true;
  const status = message.match(/embedding API error\s+(\d{3})/i)?.[1];
  if (!status) return false;
  const code = Number(status);
  return code === 429 || code >= 500;
}

function buildEmbeddingTargetFilter(
  target: MemoryEmbeddingTarget | undefined,
  columnPrefix = '',
  other = false,
): { sql: string; params: unknown[] } {
  // 没有有效模型时无法判断哪些向量属于其他目标。
  if (other && !target?.model?.trim()) return { sql: ' AND 1 = 0', params: [] };
  if (!target) return { sql: '', params: [] };

  const prefix = columnPrefix ? `${columnPrefix}.` : '';
  const provider = target.provider?.trim();
  const hasModel = Object.prototype.hasOwnProperty.call(target, 'model');
  const model = target.model?.trim();
  const dimension = Math.floor(Number(target.dimension || 0));
  const filters: string[] = [];
  const params: unknown[] = [];

  if (provider) {
    filters.push(`${prefix}provider = ?`);
    params.push(provider);
  }
  if (model) {
    filters.push(`${prefix}model = ?`);
    params.push(model);
  } else if (hasModel) {
    filters.push('1 = 0');
  }
  if (dimension > 0) {
    filters.push(`${prefix}dimension = ?`);
    params.push(dimension);
  }

  const match = filters.join(' AND ');
  if (!match) return { sql: '', params };
  return { sql: other ? ` AND NOT (${match})` : ` AND ${match}`, params };
}

/** 面板、最近错误、重试和 Agent 共用未解决失败的定义。额外条件仅由内部调用方构造。 */
function unresolvedFailures(
  characterId?: string,
  target?: MemoryEmbeddingTarget,
  visibleFailure?: (alias: string) => string,
) {
  const ready = buildEmbeddingTargetFilter(target, 'e');
  return {
    sql: `
      FROM memory_embedding_tasks t
      JOIN memories m ON m.id = t.memory_id AND m.character_id = t.character_id
      WHERE t.status = 'failed' AND m.status = 'active'
        ${characterId ? 'AND t.character_id = ?' : ''}
        ${visibleFailure ? `AND (${visibleFailure('t')})` : ''}
        AND NOT EXISTS (
          SELECT 1 FROM memory_embedding_tasks active
          WHERE active.memory_id = t.memory_id AND active.status IN ('pending', 'processing')
        )
        AND NOT EXISTS (
          SELECT 1 FROM memory_embeddings e
          WHERE e.memory_id = t.memory_id AND e.status = 'ready' ${ready.sql}
        )
    `,
    params: characterId ? [characterId, ...ready.params] : ready.params,
  };
}

export function normalizeEmbedding(vector: ArrayLike<number>): Float32Array {
  const result = new Float32Array(vector.length);
  let sumSquares = 0;

  for (let i = 0; i < vector.length; i += 1) {
    const value = Number(vector[i]);
    if (!Number.isFinite(value)) {
      throw new Error('embedding contains non-finite values');
    }
    result[i] = value;
    sumSquares += value * value;
  }

  const norm = Math.sqrt(sumSquares);
  if (norm === 0) return result;

  for (let i = 0; i < result.length; i += 1) {
    result[i] /= norm;
  }
  return result;
}

export function embeddingToBlob(vector: ArrayLike<number>): Buffer {
  const buffer = Buffer.alloc(vector.length * 4);
  for (let i = 0; i < vector.length; i += 1) {
    buffer.writeFloatLE(Number(vector[i]), i * 4);
  }
  return buffer;
}

export function blobToEmbedding(blob: Buffer | Uint8Array): Float32Array {
  if (blob.byteLength % 4 !== 0) {
    throw new Error('embedding blob byte length must be divisible by 4');
  }

  const bytes = Buffer.isBuffer(blob)
    ? blob
    : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  if (HOST_IS_LITTLE_ENDIAN && bytes.byteOffset % Float32Array.BYTES_PER_ELEMENT === 0) {
    return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / Float32Array.BYTES_PER_ELEMENT);
  }

  const vector = new Float32Array(bytes.byteLength / 4);
  for (let i = 0; i < vector.length; i += 1) {
    vector[i] = bytes.readFloatLE(i * 4);
  }
  return vector;
}

export interface DecodedEmbeddingRow<T> {
  row: T;
  embedding: Float32Array;
}

interface RankedHeapItem<T> {
  row: T;
  similarity: number;
  index: number;
}

function resolveRankingLimit(limit: number): number {
  if (Number.isFinite(limit)) {
    return Math.floor(limit);
  }
  return limit === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : 0;
}

function isWorseRankedItem<T>(a: RankedHeapItem<T>, b: RankedHeapItem<T>): boolean {
  return a.similarity < b.similarity || (a.similarity === b.similarity && a.index > b.index);
}

function siftUpMinHeap<T>(heap: RankedHeapItem<T>[], index: number): void {
  let current = index;
  while (current > 0) {
    const parent = (current - 1) >> 1;
    if (!isWorseRankedItem(heap[current], heap[parent])) break;
    const tmp = heap[parent];
    heap[parent] = heap[current];
    heap[current] = tmp;
    current = parent;
  }
}

function siftDownMinHeap<T>(heap: RankedHeapItem<T>[], index: number): void {
  const length = heap.length;
  let current = index;
  while (true) {
    const left = (current << 1) + 1;
    if (left >= length) break;
    const right = left + 1;
    let worst = left;
    if (right < length && isWorseRankedItem(heap[right], heap[left])) {
      worst = right;
    }
    if (!isWorseRankedItem(heap[worst], heap[current])) break;
    const tmp = heap[current];
    heap[current] = heap[worst];
    heap[worst] = tmp;
    current = worst;
  }
}

function dotProductFloat32(a: Float32Array, b: Float32Array): number {
  const len = a.length;
  if (b.length !== len) {
    throw new Error(`embedding dimension mismatch: ${len} vs ${b.length}`);
  }
  let total = 0;
  for (let i = 0; i < len; i += 1) {
    total += a[i] * b[i];
  }
  return total;
}

export function dotProduct(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a instanceof Float32Array && b instanceof Float32Array) {
    return dotProductFloat32(a, b);
  }
  if (a.length !== b.length) {
    throw new Error(`embedding dimension mismatch: ${a.length} vs ${b.length}`);
  }

  let total = 0;
  for (let i = 0; i < a.length; i += 1) {
    total += Number(a[i]) * Number(b[i]);
  }
  return total;
}

export function decodeEmbeddingRows<T extends { embedding_blob: Buffer | Uint8Array }>(
  rows: readonly T[],
): Array<DecodedEmbeddingRow<T>> {
  const decoded: Array<DecodedEmbeddingRow<T>> = [];
  for (const row of rows) {
    try {
      decoded.push({ row, embedding: blobToEmbedding(row.embedding_blob) });
    } catch {
      continue;
    }
  }
  return decoded;
}

function rankDecodedEmbeddingRowsWithNormalizedQuery<T>(
  normalizedQuery: Float32Array,
  decodedRows: readonly DecodedEmbeddingRow<T>[],
  effectiveLimit: number,
): Array<{ row: T; similarity: number }> {
  if (effectiveLimit >= decodedRows.length) {
    const scored: Array<{ row: T; similarity: number }> = [];
    for (let i = 0; i < decodedRows.length; i += 1) {
      const { row, embedding } = decodedRows[i];
      if (embedding.length !== normalizedQuery.length) continue;
      const similarity = dotProductFloat32(normalizedQuery, embedding);
      if (!Number.isFinite(similarity)) continue;
      scored.push({ row, similarity });
    }
    scored.sort((a, b) => b.similarity - a.similarity);
    return scored;
  }

  const heap: RankedHeapItem<T>[] = [];
  for (let i = 0; i < decodedRows.length; i += 1) {
    const { row, embedding } = decodedRows[i];
    if (embedding.length !== normalizedQuery.length) continue;
    const similarity = dotProductFloat32(normalizedQuery, embedding);
    if (!Number.isFinite(similarity)) continue;

    if (heap.length < effectiveLimit) {
      heap.push({ row, similarity, index: i });
      siftUpMinHeap(heap, heap.length - 1);
    } else if (similarity > heap[0].similarity) {
      heap[0] = { row, similarity, index: i };
      siftDownMinHeap(heap, 0);
    }
  }

  heap.sort((a, b) => (b.similarity - a.similarity) || (a.index - b.index));
  return heap.map(({ row, similarity }) => ({ row, similarity }));
}

export function rankDecodedEmbeddingRows<T>(
  queryEmbedding: ArrayLike<number>,
  decodedRows: readonly DecodedEmbeddingRow<T>[],
  limit: number,
): Array<{ row: T; similarity: number }> {
  const normalizedQuery = normalizeEmbedding(queryEmbedding);
  const effectiveLimit = resolveRankingLimit(limit);
  if (effectiveLimit <= 0 || decodedRows.length === 0) {
    return [];
  }
  return rankDecodedEmbeddingRowsWithNormalizedQuery(normalizedQuery, decodedRows, effectiveLimit);
}

export function rankEmbeddingRows<T extends { embedding_blob: Buffer | Uint8Array }>(
  queryEmbedding: ArrayLike<number>,
  rows: readonly T[],
  limit: number,
): Array<{ row: T; similarity: number }> {
  const normalizedQuery = normalizeEmbedding(queryEmbedding);
  const effectiveLimit = resolveRankingLimit(limit);
  if (effectiveLimit <= 0 || rows.length === 0) {
    return [];
  }
  return rankDecodedEmbeddingRowsWithNormalizedQuery(
    normalizedQuery,
    decodeEmbeddingRows(rows),
    effectiveLimit,
  );
}

export function buildMemoryEmbeddingText(memory: Memory): string {
  const tags = Array.isArray(memory.tags) ? memory.tags.filter(Boolean).join('、') : '';
  return [
    `分类：${memory.category}`,
    `内容：${memory.content}`,
    tags ? `标签：${tags}` : '',
  ].filter(Boolean).join('\n');
}

export function hashEmbeddingText(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function normalizeEmbeddingEndpoint(apiBase: string): string {
  const trimmed = apiBase.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/embeddings')) return trimmed;
  return `${trimmed}/embeddings`;
}

function parseEmbeddingResponse(data: unknown): number[] {
  const record = data as Record<string, unknown>;
  const first = Array.isArray(record.data) ? record.data[0] as Record<string, unknown> | undefined : undefined;
  const embedding = first?.embedding ?? record.embedding;
  if (!Array.isArray(embedding)) {
    throw new Error('embedding response missing data[0].embedding');
  }
  return embedding.map(Number);
}

function parseEmbeddingBatchResponse(data: unknown, expectedCount: number): number[][] {
  const record = data as Record<string, unknown>;
  if (!Array.isArray(record.data)) {
    if (expectedCount === 1) return [parseEmbeddingResponse(data)];
    throw new Error('embedding response missing data array');
  }

  const rows = [...record.data] as Array<Record<string, unknown>>;
  rows.sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0));
  const embeddings = rows.map(row => row.embedding);
  if (embeddings.length !== expectedCount) {
    throw new Error(`embedding response count mismatch: expected ${expectedCount}, got ${embeddings.length}`);
  }
  return embeddings.map(embedding => {
    if (!Array.isArray(embedding)) {
      throw new Error('embedding response missing data[].embedding');
    }
    return embedding.map(Number);
  });
}

async function requestEmbeddings(input: string | string[], config: EmbeddingAdapterConfig): Promise<unknown> {
  const apiBase = config.api_base?.trim();
  const model = config.model?.trim();
  if (!apiBase) throw new Error('embedding api_base is required');
  if (!model) throw new Error('embedding model is required');

  const controller = new AbortController();
  const timeoutMs = Math.max(1, config.timeout_ms || 1500);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const externalSignal = config.signal;
  const abortFromExternalSignal = () => controller.abort();
  if (externalSignal?.aborted) {
    controller.abort();
  } else {
    externalSignal?.addEventListener('abort', abortFromExternalSignal, { once: true });
  }

  try {
    const body: Record<string, unknown> = { model, input, encoding_format: 'float' };
    // 仅在用户显式设置了 dimension 时才发送，某些模型不支持该参数
    if (config.dimension && config.dimension > 0) {
      body.dimensions = config.dimension;
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.api_key) headers.Authorization = `Bearer ${config.api_key}`;

    const response = await safeFetch(normalizeEmbeddingEndpoint(apiBase), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      // 与聊天适配器同一脱敏边界：这条 message 会落进任务表 error_message、索引状态 API 和日志
      throw new Error(`embedding API error ${response.status}: ${sanitizeUpstreamError(errorText, config.api_key)}`);
    }

    return await response.json();
  } catch (error) {
    if (controller.signal.aborted) {
      if (externalSignal?.aborted) {
        throw new Error('embedding request aborted');
      }
      throw new Error(`embedding request timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', abortFromExternalSignal);
  }
}

export async function embedText(text: string, config: EmbeddingAdapterConfig): Promise<Float32Array> {
  const vector = normalizeEmbedding(parseEmbeddingResponse(await requestEmbeddings(text, config)));
  if (config.dimension && config.dimension > 0 && vector.length !== config.dimension) {
    throw new Error(`embedding dimension mismatch: expected ${config.dimension}, got ${vector.length}`);
  }
  return vector;
}

export async function embedTexts(texts: string[], config: EmbeddingAdapterConfig): Promise<Float32Array[]> {
  if (texts.length === 0) return [];
  const data = await requestEmbeddings(texts, config);
  return parseEmbeddingBatchResponse(data, texts.length).map((embedding, index) => {
    const vector = normalizeEmbedding(embedding);
    if (config.dimension && config.dimension > 0 && vector.length !== config.dimension) {
      throw new Error(`embedding dimension mismatch at index ${index}: expected ${config.dimension}, got ${vector.length}`);
    }
    return vector;
  });
}

export function fakeEmbeddingForText(text: string, dimension: number = 16): Float32Array {
  const size = Math.max(1, dimension);
  const values = new Float32Array(size);
  let offset = 0;

  while (offset < size) {
    const hash = createHash('sha256').update(`${text}:${offset}`).digest();
    for (let i = 0; i < hash.length && offset < size; i += 2) {
      values[offset] = (hash.readUInt16LE(i) / 65535) * 2 - 1;
      offset += 1;
    }
  }

  return normalizeEmbedding(values);
}

export function upsertMemoryEmbedding(params: {
  memoryId: string;
  characterId: string;
  provider: string;
  model: string;
  embedding: ArrayLike<number>;
  embeddingTextHash: string;
  status?: string;
  errorMessage?: string | null;
  db?: Database.Database;
}): void {
  const db = params.db || getDb();
  const normalized = normalizeEmbedding(params.embedding);
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO memory_embeddings (
      memory_id, character_id, provider, model, dimension, embedding_blob,
      normalized, embedding_text_hash, status, error_message, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
    ON CONFLICT(memory_id, provider, model, dimension) DO UPDATE SET
      character_id = excluded.character_id,
      embedding_blob = excluded.embedding_blob,
      normalized = excluded.normalized,
      embedding_text_hash = excluded.embedding_text_hash,
      status = excluded.status,
      error_message = excluded.error_message,
      updated_at = excluded.updated_at
  `).run(
    params.memoryId,
    params.characterId,
    params.provider,
    params.model,
    normalized.length,
    embeddingToBlob(normalized),
    params.embeddingTextHash,
    params.status || 'ready',
    params.errorMessage || null,
    now,
    now,
  );
}

export function loadReadyMemoryEmbeddings(
  characterId: string,
  options: { provider?: string; model?: string; dimension?: number; limit?: number; db?: Database.Database } = {},
): MemoryEmbeddingRow[] {
  const db = options.db || getDb();

  const unlimited = options.limit === Number.POSITIVE_INFINITY;
  const scanLimit = Number.isFinite(options.limit) && Number(options.limit) > 0
    ? Math.floor(Number(options.limit))
    : VECTOR_RETRIEVAL_SCAN_LIMIT;
  const target = buildEmbeddingTargetFilter(options, 'e');
  const params: unknown[] = [characterId, ...target.params];
  let sql = `
    SELECT e.*
    FROM memory_embeddings e
    JOIN memories m ON m.id = e.memory_id
    WHERE e.character_id = ?
      AND e.status = 'ready'
      AND m.status = 'active'
      ${target.sql}
    ORDER BY
      COALESCE(m.pinned, 0) DESC,
      COALESCE(m.importance, 0) DESC,
      e.updated_at DESC,
      e.memory_id ASC
  `;
  if (!unlimited) {
    sql += ' LIMIT ?';
    params.push(scanLimit);
  }
  const stmt = db.prepare(sql);
  return stmt.all(...params) as MemoryEmbeddingRow[];
}

export function enqueueMemoryEmbeddingTask(
  memoryId: string,
  characterId: string,
  reason: 'created' | 'updated' | 'imported' | 'rebuild' | 'retry_failed' | 'semantic_backfill' = 'created',
  db: Database.Database = getDb(),
): boolean {
  const now = new Date().toISOString();
  const result = embeddingTaskQueue.enqueue(db, {
    columns: {
      memory_id: memoryId,
      character_id: characterId,
      reason,
      created_at: now,
      updated_at: now,
    },
    dedupeKey: { column: 'memory_id', value: memoryId },
    reviveFailed: true,
    reviveColumns: {
      character_id: characterId,
      reason,
      retry_count: 0,
    },
  });
  return result.inserted || result.revived;
}

/** 在恢复归档原文的事务内作废过时向量并安排重建，正文未变的向量可以直接复用。 */
export function enqueueStaleMemoryEmbeddings(
  db: Database.Database,
  characterId: string,
  memoryIds: readonly string[],
): boolean {
  if (memoryIds.length === 0) return false;
  const memories = db.prepare(`
    SELECT m.* FROM memories m
    WHERE m.character_id = ? AND m.status = 'active'
      AND m.id IN (SELECT value FROM json_each(?))
      AND EXISTS (SELECT 1 FROM memory_embeddings e WHERE e.memory_id = m.id)
  `).all(characterId, JSON.stringify(memoryIds)) as Memory[];
  const removeStale = db.prepare('DELETE FROM memory_embeddings WHERE memory_id = ? AND embedding_text_hash != ?');
  let needsProcessing = false;
  for (const memory of memories) {
    const currentHash = hashEmbeddingText(buildMemoryEmbeddingText(normalizeMemoryRow(memory)));
    if (removeStale.run(memory.id, currentHash).changes === 0) continue;
    enqueueMemoryEmbeddingTask(memory.id, characterId, 'updated', db);
    needsProcessing = true;
  }
  return needsProcessing;
}

export function enqueueRebuildMemoryEmbeddings(
  characterId: string | undefined,
  db: Database.Database = getDb(),
): number {
  return db.transaction(() => {
    const rows = db.prepare(`
      SELECT id, character_id FROM memories WHERE status = 'active'
        ${characterId ? 'AND character_id = ?' : "AND character_id != ''"}
    `).all(...(characterId ? [characterId] : [])) as Array<{ id: string; character_id: string }>;

    let queued = 0;
    for (const row of rows) {
      if (enqueueMemoryEmbeddingTask(row.id, row.character_id, 'rebuild', db)) queued += 1;
    }
    return queued;
  })();
}

/** 导入和复制只复用当前队列能生成的向量，未配置时保留 pending。 */
export function enqueueMissingMemoryEmbeddings(
  db: Database.Database,
  active: readonly { memoryId: string; characterId: string }[],
  reason: 'imported' | 'rebuild',
  target: MemoryEmbeddingTarget | null,
): number {
  const filter = buildEmbeddingTargetFilter(target ?? undefined);
  const find = target && db.prepare(`
    SELECT 1 FROM memory_embeddings WHERE memory_id = ? AND status = 'ready' ${filter.sql} LIMIT 1
  `);
  let queued = 0;
  for (const { memoryId, characterId } of active) {
    if (find?.get(memoryId, ...filter.params)) continue;
    if (enqueueMemoryEmbeddingTask(memoryId, characterId, reason, db)) queued++;
  }
  return queued;
}

export function hasPendingMemoryIndexTasks(db: Database.Database): boolean {
  return Boolean(db.prepare("SELECT 1 FROM memory_embedding_tasks WHERE status = 'pending' LIMIT 1").get());
}

export function enqueueUnindexedMemoryEmbeddings(
  characterId: string | undefined,
  options: {
    provider: string;
    model: string;
    dimension?: number;
    db?: Database.Database;
  },
): number {
  const db = options.db || getDb();
  if (!options.provider.trim() || !options.model.trim()) return 0;
  const characterFilter = characterId ? 'AND m.character_id = ?' : '';
  const { sql, params } = buildEmbeddingTargetFilter(options, 'e');
  if (characterId) params.push(characterId);

  const rows = db.prepare(`
    SELECT m.id, m.character_id
    FROM memories m
    WHERE m.status = 'active'
      AND NOT EXISTS (
      SELECT 1
      FROM memory_embeddings e
      WHERE e.memory_id = m.id
        AND e.status = 'ready'
        ${sql}
    )
    ${characterFilter}
    ORDER BY
      CASE WHEN EXISTS (
        SELECT 1 FROM memory_embeddings existing
        WHERE existing.memory_id = m.id AND existing.status = 'ready'
      ) THEN 0 ELSE 1 END,
      m.updated_at ASC,
      m.id ASC
  `).all(...params) as Array<{ id: string; character_id: string }>;

  return db.transaction(() => {
    let queued = 0;
    for (const row of rows) {
      if (enqueueMemoryEmbeddingTask(row.id, row.character_id, 'semantic_backfill', db)) queued += 1;
    }
    return queued;
  })();
}

export function clearMemoryIndex(
  characterId?: string,
  db: Database.Database = getDb(),
): { cleared_embeddings: number; cleared_tasks: number } {
  return db.transaction(() => {
    const embeddingResult = characterId
      ? db.prepare('DELETE FROM memory_embeddings WHERE character_id = ?').run(characterId)
      : db.prepare('DELETE FROM memory_embeddings').run();
    const taskResult = characterId
      ? db.prepare('DELETE FROM memory_embedding_tasks WHERE character_id = ?').run(characterId)
      : db.prepare('DELETE FROM memory_embedding_tasks').run();

    return {
      cleared_embeddings: embeddingResult.changes,
      cleared_tasks: taskResult.changes,
    };
  })();
}

/**
 * 删除非当前 embedding target 的残留索引行（换模型/维度后旧向量）。
 * 不碰 tasks；不碰当前 target 的 ready 行。
 */
export function clearOtherTargetMemoryEmbeddings(
  characterId: string | undefined,
  target: MemoryEmbeddingTarget,
  db: Database.Database = getDb(),
): { cleared_embeddings: number } {
  const otherFilter = buildEmbeddingTargetFilter(target, '', true);
  const characterFilter = characterId ? 'AND character_id = ?' : '';
  const params: unknown[] = [...otherFilter.params];
  if (characterId) params.push(characterId);

  const result = db.prepare(`
    DELETE FROM memory_embeddings
    WHERE 1 = 1
      ${otherFilter.sql}
      ${characterFilter}
  `).run(...params);

  return { cleared_embeddings: result.changes };
}

export function stopCurrentMemoryIndexTasks(
  characterId?: string,
  db: Database.Database = getDb(),
): { stopped_tasks: number } {
  const result = characterId
    ? db.prepare("DELETE FROM memory_embedding_tasks WHERE character_id = ? AND status IN ('pending', 'processing')")
      .run(characterId)
    : db.prepare("DELETE FROM memory_embedding_tasks WHERE status IN ('pending', 'processing')")
      .run();

  return { stopped_tasks: result.changes };
}

export function recoverStaleMemoryEmbeddingTasks(db: Database.Database = getDb()): number {
  // 仅回收 lease_expires_at 已过期/缺失的 processing（崩溃孤儿）；另一实例 in-flight 不抢。
  return embeddingTaskQueue.recoverStale(db);
}

export function retryFailedMemoryEmbeddings(
  characterId?: string,
  db: Database.Database = getDb(),
  target?: MemoryEmbeddingTarget,
): number {
  const now = new Date().toISOString();
  const failures = unresolvedFailures(characterId, target);
  const rows = db.prepare(`
    SELECT t.id ${failures.sql}
      AND t.id = (
        SELECT latest.id
        FROM memory_embedding_tasks latest
        WHERE latest.memory_id = t.memory_id
          AND latest.status = 'failed'
        ORDER BY latest.updated_at DESC, latest.id DESC
        LIMIT 1
      )
    ORDER BY t.updated_at ASC, t.id ASC
  `).all(...failures.params) as Array<{ id: number }>;
  if (rows.length === 0) return 0;

  return db.transaction(() => {
    const update = db.prepare(`
      UPDATE memory_embedding_tasks
      SET reason = 'retry_failed', status = 'pending', claim_token = NULL,
          lease_expires_at = NULL, retry_count = 0, error_message = NULL, updated_at = ?
      WHERE id = ?
    `);
    for (const row of rows) {
      update.run(now, row.id);
    }
    return rows.length;
  })();
}

export function getMemoryIndexStatus(
  characterId?: string,
  db: Database.Database = getDb(),
  target?: MemoryEmbeddingTarget,
  visibleFailure?: (alias: string) => string,
): MemoryIndexStatus {
  const memoryWhere = characterId
    ? "WHERE character_id = ? AND status = 'active'"
    : "WHERE status = 'active'";
  const memoryParams = characterId ? [characterId] : [];
  const taskCharacterFilter = characterId ? 'AND t.character_id = ?' : '';
  const taskParams = characterId ? [characterId] : [];
  const readyTarget = buildEmbeddingTargetFilter(target, 'e');
  const failures = unresolvedFailures(characterId, target, visibleFailure);
  const otherTarget = buildEmbeddingTargetFilter(target, '', true);
  const readyParams: unknown[] = [...readyTarget.params];
  if (characterId) readyParams.push(characterId);
  const embeddingRowsParams = characterId ? [characterId] : [];
  const otherTargetParams: unknown[] = [...otherTarget.params];
  if (characterId) otherTargetParams.push(characterId);

  const total = (db.prepare(`SELECT COUNT(*) as n FROM memories ${memoryWhere}`).get(...memoryParams) as { n: number }).n;
  const ready = (db.prepare(`
    SELECT COUNT(DISTINCT e.memory_id) as n
    FROM memory_embeddings e
    INNER JOIN memories m ON m.id = e.memory_id AND m.status = 'active'
    WHERE e.status = 'ready'
      ${readyTarget.sql}
      ${characterId ? 'AND e.character_id = ?' : ''}
  `).get(...readyParams) as { n: number }).n;
  const embeddingRows = (db.prepare(`
    SELECT COUNT(*) as n
    FROM memory_embeddings
    ${characterId ? 'WHERE character_id = ?' : ''}
  `).get(...embeddingRowsParams) as { n: number }).n;
  const otherTargetReady = (db.prepare(`
    SELECT COUNT(*) as n
    FROM memory_embeddings
    WHERE status = 'ready'
      ${otherTarget.sql}
      ${characterId ? 'AND character_id = ?' : ''}
  `).get(...otherTargetParams) as { n: number }).n;
  const activeTasks = db.prepare(`
    SELECT t.status, COUNT(DISTINCT t.memory_id) as n
    FROM memory_embedding_tasks
    t
    WHERE t.status IN ('pending', 'processing') ${taskCharacterFilter}
    GROUP BY t.status
  `).all(...taskParams) as Array<{ status: string; n: number }>;
  const unresolvedFailed = db.prepare(`
    SELECT COUNT(DISTINCT t.memory_id) as n ${failures.sql}
  `).get(...failures.params) as { n: number };
  const latestFailed = db.prepare(`
    SELECT t.error_message ${failures.sql}
      AND t.error_message IS NOT NULL AND t.error_message != ''
    ORDER BY t.updated_at DESC, t.id DESC
    LIMIT 1
  `).get(...failures.params) as { error_message: string } | undefined;

  const byStatus = new Map(activeTasks.map(row => [row.status, row.n]));
  const targetModel = target?.model?.trim() || null;
  const targetProvider = target?.provider?.trim() || null;
  const targetDimension = target && Object.prototype.hasOwnProperty.call(target, 'dimension')
    ? Math.floor(Number(target.dimension || 0))
    : null;
  return {
    total,
    ready,
    pending: byStatus.get('pending') || 0,
    processing: byStatus.get('processing') || 0,
    failed: unresolvedFailed.n || 0,
    latest_error: latestFailed?.error_message || null,
    embedding_rows: embeddingRows,
    other_target_ready: otherTargetReady,
    target_provider: targetProvider,
    target_model: targetModel,
    target_dimension: targetDimension,
  };
}

export async function processMemoryEmbeddingTasks(
  config: EmbeddingAdapterConfig,
  options: {
    limit?: number;
    leaseSeconds?: number;
    db?: Database.Database;
    isTargetCurrent?: () => boolean;
    embed?: (text: string, config: EmbeddingAdapterConfig) => Promise<ArrayLike<number>>;
    embedBatch?: (texts: string[], config: EmbeddingAdapterConfig) => Promise<ArrayLike<number>[]>;
  } = {},
): Promise<{ processed: number; failed: number }> {
  const db = options.db || getDb();
  const limit = Math.max(1, Math.min(options.limit || 8, 64));
  const leaseSeconds = Math.max(
    1,
    Math.floor(options.leaseSeconds ?? DEFAULT_BACKGROUND_TASK_LEASE_SECONDS),
  );
  const provider = config.provider || 'openai-compatible';
  const model = config.model?.trim() || '';
  const embed = options.embed || embedText;
  const embedBatch = options.embedBatch || (options.embed ? null : embedTexts);
  let processed = 0;
  let failed = 0;

  // 可恢复失败后的冷却：retry_count>0 时需等 updated_at 过了延迟才可再 claim
  const retryReadyBefore = new Date(Date.now() - RECOVERABLE_EMBEDDING_RETRY_DELAY_MS).toISOString();
  const tasks = embeddingTaskQueue.claim<MemoryEmbeddingTask>(db, {
    limit,
    leaseSeconds,
    filters: [{
      sql: `(retry_count = 0 OR updated_at <= ?)`,
      params: [retryReadyBefore],
    }],
  });

  // 原始行的 tags 是 JSON 字符串，必须归一化后再构建 embedding 文本，否则标签永远进不了向量。
  const loadTaskMemory = (task: MemoryEmbeddingTask): Memory | undefined => {
    const row = db.prepare("SELECT * FROM memories WHERE id = ? AND character_id = ? AND status = 'active'")
      .get(task.memory_id, task.character_id) as Memory | undefined;
    return row ? normalizeMemoryRow(row) : undefined;
  };

  const finishMissingMemoryTask = (task: MemoryEmbeddingTask) => {
    if (embeddingTaskQueue.complete(db, task)) processed += 1;
  };

  // 切换模型时，补齐操作会对正在运行的任务去重。旧请求成功或失败都要让新目标接手。
  const requeueIfTargetChanged = (batch: MemoryEmbeddingTask[]) => {
    if (!options.isTargetCurrent || options.isTargetCurrent()) return false;
    for (const task of batch) embeddingTaskQueue.requeue(db, task, { columns: { retry_count: 0 } });
    return true;
  };

  const failTask = (task: MemoryEmbeddingTask, error: unknown) => {
    const errorMessage = getEmbeddingErrorMessage(error);
    const nextRetryCount = task.retry_count + 1;
    const shouldRetry = isRecoverableEmbeddingError(errorMessage)
      && nextRetryCount < MAX_RECOVERABLE_EMBEDDING_ATTEMPTS;
    if (shouldRetry) {
      embeddingTaskQueue.requeue(db, task, {
        errorMessage,
        incrementRetry: true,
      });
      return;
    }
    if (embeddingTaskQueue.fail(db, task, errorMessage)) failed += 1;
  };

  const completeTask = (task: MemoryEmbeddingTask, text: string, embedding: ArrayLike<number>) => {
    const completed = db.transaction(() => {
      if (!embeddingTaskQueue.confirmClaim(db, task)) return false;
      const latestMemory = loadTaskMemory(task);
      if (!latestMemory) return embeddingTaskQueue.complete(db, task);
      if (buildMemoryEmbeddingText(latestMemory) !== text) {
        embeddingTaskQueue.requeue(db, task, { errorMessage: 'memory changed during embedding generation' });
        return false;
      }

      upsertMemoryEmbedding({
        memoryId: task.memory_id,
        characterId: task.character_id,
        provider,
        model,
        embedding,
        embeddingTextHash: hashEmbeddingText(text),
        db,
      });

      return embeddingTaskQueue.complete(db, task);
    })();
    if (completed) processed += 1;
  };

  if (embedBatch) {
    const batchItems: Array<{ task: MemoryEmbeddingTask; text: string }> = [];
    for (const task of tasks) {
      const memory = loadTaskMemory(task);
      if (!memory) {
        finishMissingMemoryTask(task);
        continue;
      }
      batchItems.push({ task, text: buildMemoryEmbeddingText(memory) });
    }

    if (batchItems.length > 0) {
      try {
        const embeddings = await embedBatch(batchItems.map(item => item.text), config);
        if (requeueIfTargetChanged(tasks)) return { processed, failed };
        if (embeddings.length !== batchItems.length) {
          throw new Error(`embedding response count mismatch: expected ${batchItems.length}, got ${embeddings.length}`);
        }
        for (let index = 0; index < batchItems.length; index += 1) {
          const item = batchItems[index];
          completeTask(item.task, item.text, embeddings[index]);
        }
      } catch (error) {
        if (requeueIfTargetChanged(tasks)) return { processed, failed };
        for (const item of batchItems) {
          failTask(item.task, error);
        }
      }
    }

    return { processed, failed };
  }

  for (const task of tasks) {
    try {
      const memory = loadTaskMemory(task);
      if (!memory) {
        finishMissingMemoryTask(task);
        continue;
      }

      const text = buildMemoryEmbeddingText(memory);
      const embedding = await embed(text, config);
      if (!requeueIfTargetChanged([task])) completeTask(task, text, embedding);
    } catch (error) {
      if (!requeueIfTargetChanged([task])) failTask(task, error);
    }
  }

  return { processed, failed };
}
