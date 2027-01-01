'use client';

import { parseJsonResponse } from '@/lib/http';
import type { Settings } from '@/types';

const DEFAULT_TTL_MS = 5_000;

export const SETTINGS_CACHE_KEY = 'GET:/api/settings';
export const PROMPT_PRESETS_CACHE_KEY = 'GET:/api/prompt-presets';
export const DEFAULT_MODELS_CACHE_KEY = 'GET:/api/models';

interface CacheEntry {
  data: unknown;
  expiresAt: number;
}

interface InFlightEntry {
  promise: Promise<unknown>;
  controller: AbortController;
  subscribers: number;
  version: number;
}

interface CacheStore {
  entries: Map<string, CacheEntry>;
  inFlight: Map<string, InFlightEntry>;
  versions: Map<string, number>;
}

// 按 globalThis.fetch 引用隔离缓存：浏览器中 window.fetch 恒定，所有组件共享同一份内存缓存；
// 测试里每次替换 global.fetch 时自动获得干净缓存，避免跨用例串扰。
const storesByFetch = new WeakMap<typeof fetch, CacheStore>();
let fallbackStore: CacheStore | null = null;

function createStore(): CacheStore {
  return {
    entries: new Map(),
    inFlight: new Map(),
    versions: new Map(),
  };
}

function getStore(): CacheStore {
  const fetchImpl = typeof globalThis.fetch === 'function' ? globalThis.fetch : null;
  if (!fetchImpl) {
    if (!fallbackStore) fallbackStore = createStore();
    return fallbackStore;
  }
  let store = storesByFetch.get(fetchImpl);
  if (!store) {
    store = createStore();
    storesByFetch.set(fetchImpl, store);
  }
  return store;
}

function createAbortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

function getVersion(store: CacheStore, key: string): number {
  return store.versions.get(key) ?? 0;
}

function bumpVersion(store: CacheStore, key: string): number {
  const next = getVersion(store, key) + 1;
  store.versions.set(key, next);
  return next;
}

export interface FetchCachedJsonOptions {
  ttlMs?: number;
  signal?: AbortSignal;
  bypassCache?: boolean;
}

async function readJsonPayload<T>(response: Response): Promise<T> {
  if (typeof response.text === 'function') {
    return parseJsonResponse<T>(response);
  }
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return await response.json() as T;
}

function attachCallerSignal<T>(
  store: CacheStore,
  key: string,
  entry: InFlightEntry,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) {
    return entry.promise as Promise<T>;
  }
  if (signal.aborted) {
    entry.subscribers = Math.max(0, entry.subscribers - 1);
    if (entry.subscribers === 0) {
      if (store.inFlight.get(key) === entry) {
        store.inFlight.delete(key);
      }
      entry.controller.abort();
    }
    return Promise.reject(createAbortError());
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      entry.subscribers = Math.max(0, entry.subscribers - 1);
      // 仅当所有等待方都已取消时才中止底层请求，避免卸载单个组件打断其他兄弟组件。
      if (entry.subscribers === 0) {
        if (store.inFlight.get(key) === entry) {
          store.inFlight.delete(key);
        }
        entry.controller.abort();
      }
      if (settled) return;
      settled = true;
      reject(createAbortError());
    };

    signal.addEventListener('abort', onAbort, { once: true });

    entry.promise.then(
      value => {
        if (settled) return;
        settled = true;
        resolve(value as T);
      },
      error => {
        if (settled) return;
        settled = true;
        reject(error);
      },
    );
  });
}

/**
 * 内存级客户端 JSON 请求缓存与在途去重：
 * - 相同 key 的并发请求合并为一次底层请求，并保持各调用方的 AbortSignal 独立安全；
 * - 仅缓存成功响应（短 TTL），失败响应和异常绝不缓存，保留上层重试与错误提示逻辑；
 * - 写操作通过 invalidateClientFetchCache 递增版本并清理缓存，阻止在途旧 GET 回填脏数据。
 */
export function fetchCachedJson<T>(
  key: string,
  fetcher: (signal: AbortSignal) => Promise<T>,
  options: FetchCachedJsonOptions = {},
): Promise<T> {
  const { ttlMs = DEFAULT_TTL_MS, signal, bypassCache = false } = options;

  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  const store = getStore();
  const now = Date.now();

  if (!bypassCache) {
    const cached = store.entries.get(key);
    if (cached) {
      if (now < cached.expiresAt) {
        return Promise.resolve(cached.data as T);
      }
      store.entries.delete(key);
    }

    const existing = store.inFlight.get(key);
    if (existing) {
      existing.subscribers += 1;
      return attachCallerSignal<T>(store, key, existing, signal);
    }
  }

  const requestController = new AbortController();
  const versionAtStart = getVersion(store, key);

  if (bypassCache) {
    const onCallerAbort = () => requestController.abort();
    signal?.addEventListener('abort', onCallerAbort, { once: true });
    return fetcher(requestController.signal)
      .then(data => {
        if (!requestController.signal.aborted && getVersion(store, key) === versionAtStart) {
          store.entries.set(key, { data, expiresAt: Date.now() + ttlMs });
        }
        return data;
      })
      .finally(() => {
        signal?.removeEventListener('abort', onCallerAbort);
      });
  }

  const entry: InFlightEntry = {
    promise: Promise.resolve(),
    controller: requestController,
    subscribers: 1,
    version: versionAtStart,
  };

  let rawPromise: Promise<T>;
  try {
    rawPromise = Promise.resolve(fetcher(requestController.signal));
  } catch (error) {
    return Promise.reject(error);
  }

  const sharedPromise = rawPromise
    .then(data => {
      if (store.inFlight.get(key) === entry) {
        store.inFlight.delete(key);
      }
      if (!requestController.signal.aborted && getVersion(store, key) === versionAtStart) {
        store.entries.set(key, { data, expiresAt: Date.now() + ttlMs });
      }
      return data;
    })
    .catch(error => {
      if (store.inFlight.get(key) === entry) {
        store.inFlight.delete(key);
      }
      throw error;
    });

  entry.promise = sharedPromise;
  store.inFlight.set(key, entry);

  return attachCallerSignal<T>(store, key, entry, signal);
}

export function invalidateClientFetchCache(key: string): void {
  const store = getStore();
  bumpVersion(store, key);
  store.entries.delete(key);
  store.inFlight.delete(key);
}

export function clearClientFetchCache(): void {
  const store = getStore();
  for (const key of new Set([...store.entries.keys(), ...store.inFlight.keys(), ...store.versions.keys()])) {
    bumpVersion(store, key);
  }
  store.entries.clear();
  store.inFlight.clear();
}

export function fetchSettingsCached<T = Partial<Settings>>(
  options?: FetchCachedJsonOptions,
): Promise<T> {
  return fetchCachedJson<T>(
    SETTINGS_CACHE_KEY,
    async signal => readJsonPayload<T>(await fetch('/api/settings', { signal })),
    options,
  );
}

export function invalidateSettingsCache(): void {
  invalidateClientFetchCache(SETTINGS_CACHE_KEY);
}

export function fetchPromptPresetsCached<T = { presets?: unknown[] }>(
  options?: FetchCachedJsonOptions,
): Promise<T> {
  return fetchCachedJson<T>(
    PROMPT_PRESETS_CACHE_KEY,
    async signal => readJsonPayload<T>(await fetch('/api/prompt-presets', { signal })),
    options,
  );
}

export function invalidatePromptPresetsCache(): void {
  invalidateClientFetchCache(PROMPT_PRESETS_CACHE_KEY);
}

export function fetchDefaultModelsCached<T = { models?: unknown[]; error?: string | null; cached?: boolean }>(
  options?: FetchCachedJsonOptions,
): Promise<T> {
  return fetchCachedJson<T>(
    DEFAULT_MODELS_CACHE_KEY,
    async signal => readJsonPayload<T>(await fetch('/api/models', { signal })),
    options,
  );
}

export function invalidateDefaultModelsCache(): void {
  invalidateClientFetchCache(DEFAULT_MODELS_CACHE_KEY);
}
