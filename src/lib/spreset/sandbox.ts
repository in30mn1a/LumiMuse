/**
 * 预设脚本在独立 Node.js worker_threads 池内的 QuickJS 解释器中运行，只通过结构化消息与 JSON 交换数据。
 * 不向解释器注入宿主对象或回调；构建、实际调用、Promise 作业和序列化均在工作线程内共享执行期限，
 * 避免同步脚本、Promise 忙等或超时死循环阻塞主线程事件循环。
 *
 * 每个回合的 SandboxScope 固定绑定到池中的一个工作线程直到 scope.dispose() 释放，
 * 同一作用域内复用单个 QuickJSRuntime / QuickJSContext 与 preset-bridge.js 引导。
 * 若工作线程超过宿主机超时宽限期或发生穿透到宿主的 WASM 故障，宿主会立即终止并替换该工作线程。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

const DEFAULT_TIMEOUT_MS = 2000;
const TIMEOUT_MESSAGE = '预设脚本执行超时';
const DEFAULT_HOST_TIMEOUT_GRACE_MS = 1000;
const INIT_TIMEOUT_MS = 15_000;
const MIN_POOL_SIZE = 2;
const MAX_POOL_SIZE = 4;
const MAX_QUEUE_DEPTH = 64;

export interface SandboxScope {
  dispose(): void;
}

export interface SandboxScopeOptions {
  signal?: AbortSignal;
}

export interface SandboxOptions {
  timeoutMs?: number;
  scope?: SandboxScope;
  signal?: AbortSignal;
  /** 兼容旧调用签名；隔离环境中的 console 始终静默，不注入宿主回调。 */
  onConsole?: (level: 'log' | 'warn' | 'error', args: unknown[]) => void;
}

export type SandboxFunction<TArg, TResult> = ((arg: TArg) => Promise<TResult>) & { dispose(): void };

interface WorkerResponse {
  id?: number;
  ok?: boolean;
  result?: unknown;
  error?: string;
  hostFault?: boolean;
}

interface QueuedRpc {
  id: number;
  payload: Record<string, unknown>;
  timeoutMs: number;
  signal?: AbortSignal;
  expectedGeneration?: number;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  onAbort?: () => void;
}

interface InFlightRpc extends QueuedRpc {
  timer: ReturnType<typeof setTimeout>;
}

interface WorkerSlot {
  index: number;
  worker: Worker | null;
  generation: number;
  queue: QueuedRpc[];
  inFlight: InFlightRpc | null;
  activeScopes: Set<ScopeState>;
}

interface ScopeState {
  id: number;
  implicit: boolean;
  signal?: AbortSignal;
  slot: WorkerSlot | null;
  generation: number;
  disposed: boolean;
  faulted: boolean;
  dispose: () => void;
}

interface EntryState {
  id: number;
  disposed: boolean;
  expired: boolean;
}

interface EvalFunctionResult {
  entryId: number;
  fnId: number;
}

interface EvalFactoryResult {
  entryId: number | null;
  value: unknown;
  fnKeys: Record<string, number> | null;
}

function resolveHostTimeoutGraceMs(): number {
  const raw = process.env.LUMIMUSE_SPRESET_HOST_GRACE_MS;
  if (!raw) return DEFAULT_HOST_TIMEOUT_GRACE_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 50 ? Math.floor(parsed) : DEFAULT_HOST_TIMEOUT_GRACE_MS;
}

function resolvePoolSize(): number {
  const cpus = typeof os.availableParallelism === 'function'
    ? os.availableParallelism()
    : os.cpus().length;
  return Math.min(MAX_POOL_SIZE, Math.max(MIN_POOL_SIZE, cpus || MIN_POOL_SIZE));
}

function resolveWorkerScriptPath(): string {
  const candidates = [
    path.join(__dirname, 'sandbox-worker.cjs'),
    path.join(process.cwd(), 'src', 'lib', 'spreset', 'sandbox-worker.cjs'),
    path.join(process.cwd(), '.next', 'spreset', 'sandbox-worker.cjs'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(/*turbopackIgnore: true*/ candidate)) return candidate;
  }
  throw new Error(`未找到预设脚本工作线程入口文件（已检查: ${candidates.join(', ')}）`);
}

class SandboxWorkerPool {
  private readonly slots: WorkerSlot[];
  private readonly workerScriptPath: string;
  private nextRpcId = 1;
  private nextScopeId = 1;

  constructor(size = resolvePoolSize()) {
    this.workerScriptPath = resolveWorkerScriptPath();
    this.slots = Array.from({ length: size }, (_, index) => ({
      index,
      worker: null,
      generation: 0,
      queue: [],
      inFlight: null,
      activeScopes: new Set(),
    }));
  }

  allocateScopeId(): number {
    return this.nextScopeId++;
  }

  private ensureWorker(slot: WorkerSlot): Worker {
    if (slot.worker) return slot.worker;
    const generation = slot.generation + 1;
    slot.generation = generation;
    const worker = new Worker(this.workerScriptPath);
    worker.unref();
    slot.worker = worker;

    worker.on('message', (message: WorkerResponse) => {
      this.onWorkerMessage(slot, generation, message);
    });
    worker.on('error', (error: Error) => {
      this.handleWorkerFailure(slot, generation, `预设脚本工作线程异常: ${scriptErrorMessage(error)}`);
    });
    worker.on('exit', (code: number) => {
      if (slot.worker !== worker || slot.generation !== generation) return;
      this.handleWorkerFailure(
        slot,
        generation,
        code === 0 ? '预设脚本工作线程已退出' : `预设脚本工作线程异常退出 (${code})`,
      );
    });
    return worker;
  }

  private onWorkerMessage(slot: WorkerSlot, generation: number, message: WorkerResponse): void {
    if (slot.generation !== generation) return;
    const current = slot.inFlight;
    if (!current || message.id !== current.id) return;

    clearTimeout(current.timer);
    slot.inFlight = null;

    if (message.hostFault) {
      const reason = message.error || '预设脚本解释器已故障';
      current.reject(new Error(reason));
      this.handleWorkerFailure(slot, generation, reason);
      return;
    }

    if (message.ok) {
      current.resolve(message.result);
    } else {
      current.reject(new Error(message.error || '预设脚本执行失败'));
    }

    this.pump(slot);
  }

  private handleWorkerFailure(slot: WorkerSlot, generation: number, reason: string): void {
    if (slot.generation !== generation) return;
    const deadWorker = slot.worker;
    slot.worker = null;
    slot.generation = generation + 1;

    const failure = new Error(reason);
    if (slot.inFlight) {
      clearTimeout(slot.inFlight.timer);
      const inflight = slot.inFlight;
      slot.inFlight = null;
      inflight.reject(failure);
    }

    for (const scope of slot.activeScopes) {
      scope.faulted = true;
    }
    slot.activeScopes.clear();

    const pending = slot.queue.splice(0);
    for (const item of pending) {
      if (item.signal && item.onAbort) {
        item.signal.removeEventListener('abort', item.onAbort);
      }
      item.reject(failure);
    }

    if (deadWorker) {
      deadWorker.removeAllListeners();
      void deadWorker.terminate().catch(() => {});
    }
  }

  private pump(slot: WorkerSlot): void {
    if (slot.inFlight) return;
    while (slot.queue.length > 0) {
      const next = slot.queue.shift()!;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      if (next.signal?.aborted) {
        next.reject(new Error('预设脚本执行已取消'));
        continue;
      }
      if (next.expectedGeneration !== undefined && next.expectedGeneration !== slot.generation) {
        next.reject(new Error('预设脚本解释器已故障'));
        continue;
      }

      let worker: Worker;
      try {
        worker = this.ensureWorker(slot);
      } catch (error) {
        next.reject(error instanceof Error ? error : new Error(String(error)));
        continue;
      }

      const generation = slot.generation;
      const hostDeadlineMs = next.timeoutMs + resolveHostTimeoutGraceMs();
      const timer = setTimeout(() => {
        if (slot.generation !== generation || slot.inFlight?.id !== next.id) return;
        this.handleWorkerFailure(slot, generation, TIMEOUT_MESSAGE);
      }, hostDeadlineMs);
      timer.unref?.();

      slot.inFlight = { ...next, timer };
      worker.ref();
      try {
        worker.postMessage({ id: next.id, ...next.payload });
      } catch (error) {
        clearTimeout(timer);
        slot.inFlight = null;
        next.reject(error instanceof Error ? error : new Error(String(error)));
        continue;
      }
      return;
    }

    if (slot.worker) {
      slot.worker.unref();
    }
  }

  pickSlot(): WorkerSlot {
    let best = this.slots[0];
    let bestScore = Infinity;
    for (const slot of this.slots) {
      const score = slot.activeScopes.size * 4 + slot.queue.length + (slot.inFlight ? 1 : 0);
      if (score < bestScore) {
        best = slot;
        bestScore = score;
      }
    }
    this.ensureWorker(best);
    return best;
  }

  call<T>(
    slot: WorkerSlot,
    payload: Record<string, unknown>,
    options: { timeoutMs: number; signal?: AbortSignal; expectedGeneration?: number },
  ): Promise<T> {
    if (options.signal?.aborted) {
      return Promise.reject(new Error('预设脚本执行已取消'));
    }
    if (options.expectedGeneration !== undefined && options.expectedGeneration !== slot.generation) {
      return Promise.reject(new Error('预设脚本解释器已故障'));
    }
    if (slot.queue.length >= MAX_QUEUE_DEPTH) {
      return Promise.reject(new Error('预设脚本执行队列已满'));
    }

    return new Promise<T>((resolve, reject) => {
      const rpc: QueuedRpc = {
        id: this.nextRpcId++,
        payload,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        expectedGeneration: options.expectedGeneration,
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      if (options.signal) {
        const onAbort = () => {
          const index = slot.queue.indexOf(rpc);
          if (index >= 0) {
            slot.queue.splice(index, 1);
            reject(new Error('预设脚本执行已取消'));
          }
        };
        rpc.onAbort = onAbort;
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
      slot.queue.push(rpc);
      this.pump(slot);
    });
  }

  postDispose(slot: WorkerSlot, generation: number, payload: Record<string, unknown>): void {
    if (!slot.worker || slot.generation !== generation) return;
    try {
      slot.worker.postMessage(payload);
    } catch {
      // 工作线程已关闭时无需再释放
    }
  }

  async initialize(): Promise<void> {
    await Promise.all(
      this.slots.map((slot) => {
        this.ensureWorker(slot);
        return this.call<void>(slot, { type: 'init' }, { timeoutMs: INIT_TIMEOUT_MS });
      }),
    );
  }

  async shutdown(): Promise<void> {
    const workers: Worker[] = [];
    for (const slot of this.slots) {
      if (slot.worker) workers.push(slot.worker);
      this.handleWorkerFailure(slot, slot.generation, '预设脚本池已关闭');
    }
    await Promise.all(workers.map(worker => worker.terminate().catch(() => {})));
  }
}

const POOL_SYMBOL = Symbol.for('lumimuse.spreset.sandboxPool');

function getPool(): SandboxWorkerPool {
  const globalStore = globalThis as Record<symbol, SandboxWorkerPool | undefined>;
  let pool = globalStore[POOL_SYMBOL];
  if (!pool) {
    pool = new SandboxWorkerPool();
    globalStore[POOL_SYMBOL] = pool;
  }
  return pool;
}

const scopes = new WeakMap<SandboxScope, ScopeState>();
const owners = new WeakMap<object, () => void>();

function createScopeState(implicit: boolean, signal?: AbortSignal): ScopeState {
  const pool = getPool();
  const state: ScopeState = {
    id: pool.allocateScopeId(),
    implicit,
    signal,
    slot: null,
    generation: 0,
    disposed: false,
    faulted: false,
    dispose() {
      if (state.disposed) return;
      state.disposed = true;
      if (state.slot) {
        const slot = state.slot;
        const generation = state.generation;
        slot.activeScopes.delete(state);
        state.slot = null;
        if (!state.faulted) {
          pool.postDispose(slot, generation, { type: 'disposeScope', scopeId: state.id });
        }
      }
    },
  };
  return state;
}

function pinScope(state: ScopeState): { slot: WorkerSlot; generation: number } {
  if (state.disposed) throw new Error('预设脚本作用域已释放');
  if (state.faulted) throw new Error('预设脚本解释器已故障');
  if (state.slot) {
    if (state.slot.generation !== state.generation) {
      state.faulted = true;
      throw new Error('预设脚本解释器已故障');
    }
    return { slot: state.slot, generation: state.generation };
  }
  const pool = getPool();
  const slot = pool.pickSlot();
  state.slot = slot;
  state.generation = slot.generation;
  slot.activeScopes.add(state);
  return { slot, generation: state.generation };
}

function bindRemoteFunction<TArg, TResult>(
  scopeState: ScopeState,
  entryState: EntryState,
  fnId: number,
  timeoutMs: number,
  disposeEntry: () => void,
  signal?: AbortSignal,
): SandboxFunction<TArg, TResult> {
  const pool = getPool();
  const wrapped = (async (arg: TArg): Promise<TResult> => {
    if (entryState.disposed || scopeState.disposed) {
      throw new Error('预设脚本作用域已释放');
    }
    if (scopeState.faulted) {
      throw new Error('预设脚本解释器已故障');
    }
    if (entryState.expired) {
      throw new Error(TIMEOUT_MESSAGE);
    }
    const slot = scopeState.slot;
    if (!slot || slot.generation !== scopeState.generation) {
      scopeState.faulted = true;
      throw new Error('预设脚本解释器已故障');
    }
    try {
      return await pool.call<TResult>(
        slot,
        { type: 'invoke', scopeId: scopeState.id, fnId, arg },
        { timeoutMs, signal: signal ?? scopeState.signal, expectedGeneration: scopeState.generation },
      );
    } catch (error) {
      if (error instanceof Error && error.message === TIMEOUT_MESSAGE) {
        entryState.expired = true;
      }
      throw error;
    }
  }) as SandboxFunction<TArg, TResult>;
  wrapped.dispose = disposeEntry;
  owners.set(wrapped, disposeEntry);
  return wrapped;
}

export async function initializeSandbox(): Promise<void> {
  await getPool().initialize();
}

export function createSandboxScope(options: SandboxScopeOptions = {}): SandboxScope {
  const state = createScopeState(false, options.signal);
  const scope: SandboxScope = {
    dispose() {
      state.dispose();
      scopes.delete(scope);
    },
  };
  scopes.set(scope, state);
  return scope;
}

export function disposeSandboxValue(value: unknown): void {
  if ((typeof value === 'object' && value !== null) || typeof value === 'function') {
    owners.get(value)?.();
  }
}

export async function evaluateFunction<TArg = unknown, TResult = unknown>(
  source: string,
  options: SandboxOptions = {},
): Promise<SandboxFunction<TArg, TResult> | null> {
  if (typeof source !== 'string' || !source.trim()) return null;
  const expression = source.trim().replace(/[\s;]+$/, '');
  if (!expression) return null;

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let scopeState: ScopeState;
  if (options.scope) {
    const existing = scopes.get(options.scope);
    if (!existing || existing.disposed || existing.faulted) return null;
    scopeState = existing;
  } else {
    scopeState = createScopeState(true, options.signal);
  }

  try {
    const { slot, generation } = pinScope(scopeState);
    const pool = getPool();
    const compiled = await pool.call<EvalFunctionResult | null>(
      slot,
      {
        type: 'evalFunction',
        scopeId: scopeState.id,
        implicit: scopeState.implicit,
        source: expression,
        timeoutMs,
      },
      { timeoutMs, signal: options.signal ?? scopeState.signal, expectedGeneration: generation },
    );
    if (!compiled || scopeState.disposed) {
      if (scopeState.implicit) scopeState.dispose();
      return null;
    }

    const entryState: EntryState = { id: compiled.entryId, disposed: false, expired: false };
    const disposeEntry = () => {
      if (entryState.disposed) return;
      entryState.disposed = true;
      if (scopeState.implicit) {
        scopeState.dispose();
      } else if (!scopeState.disposed && !scopeState.faulted && scopeState.slot) {
        pool.postDispose(scopeState.slot, scopeState.generation, {
          type: 'disposeEntry',
          scopeId: scopeState.id,
          entryId: entryState.id,
        });
      }
    };

    return bindRemoteFunction<TArg, TResult>(
      scopeState,
      entryState,
      compiled.fnId,
      timeoutMs,
      disposeEntry,
      options.signal,
    );
  } catch {
    if (scopeState.implicit) scopeState.dispose();
    return null;
  }
}

export async function evaluateFactory<TResult = unknown>(
  body: string,
  options: SandboxOptions = {},
): Promise<TResult | null> {
  if (typeof body !== 'string' || !body.trim()) return null;

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let scopeState: ScopeState;
  if (options.scope) {
    const existing = scopes.get(options.scope);
    if (!existing || existing.disposed || existing.faulted) return null;
    scopeState = existing;
  } else {
    scopeState = createScopeState(true, options.signal);
  }

  try {
    const { slot, generation } = pinScope(scopeState);
    const pool = getPool();
    const evaluated = await pool.call<EvalFactoryResult>(
      slot,
      {
        type: 'evalFactory',
        scopeId: scopeState.id,
        implicit: scopeState.implicit,
        source: body,
        timeoutMs,
      },
      { timeoutMs, signal: options.signal ?? scopeState.signal, expectedGeneration: generation },
    );
    if (!evaluated || evaluated.entryId === null || !evaluated.value || typeof evaluated.value !== 'object') {
      if (scopeState.implicit) scopeState.dispose();
      return (evaluated?.value ?? null) as TResult | null;
    }
    if (scopeState.disposed) {
      if (scopeState.implicit) scopeState.dispose();
      return null;
    }

    const entryState: EntryState = { id: evaluated.entryId, disposed: false, expired: false };
    const disposeEntry = () => {
      if (entryState.disposed) return;
      entryState.disposed = true;
      if (scopeState.implicit) {
        scopeState.dispose();
      } else if (!scopeState.disposed && !scopeState.faulted && scopeState.slot) {
        pool.postDispose(scopeState.slot, scopeState.generation, {
          type: 'disposeEntry',
          scopeId: scopeState.id,
          entryId: entryState.id,
        });
      }
    };

    const result = evaluated.value as Record<string, unknown>;
    if (evaluated.fnKeys) {
      for (const [key, fnId] of Object.entries(evaluated.fnKeys)) {
        const bound = bindRemoteFunction(
          scopeState,
          entryState,
          fnId,
          timeoutMs,
          disposeEntry,
          options.signal,
        );
        Object.defineProperty(result, key, { value: bound, enumerable: true, configurable: true });
      }
    }
    owners.set(result, disposeEntry);
    return result as TResult;
  } catch {
    if (scopeState.implicit) scopeState.dispose();
    return null;
  }
}

export function scriptErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 仅供测试/显式关闭场景使用：终止池内所有工作线程。 */
export async function __shutdownSandboxPoolForTests(): Promise<void> {
  const globalStore = globalThis as Record<symbol, SandboxWorkerPool | undefined>;
  const pool = globalStore[POOL_SYMBOL];
  if (!pool) return;
  delete globalStore[POOL_SYMBOL];
  await pool.shutdown();
}
