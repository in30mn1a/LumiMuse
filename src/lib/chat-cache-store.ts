// 聊天消息快照的浏览器本地持久层（IndexedDB）。
// 作为 chat-message-cache 内存 Map 的 write-through 副作用存在，用于重开浏览器后
// 进入会话时立即渲染上次的消息快照（stale-while-revalidate 的 stale 部分）。
// 失败不阻塞：任何一步出错即静默关闭持久化，内存缓存与网络加载完全不受影响。
// 工厂对 DB/store 名与快照校验做了参数化，character-context-cache 复用同一套持久化语义。

const DB_NAME = 'lumimuse-chat-cache';
const DB_VERSION = 1;
const STORE_NAME = 'conversations';
const RECORD_VERSION = 1;
const DEFAULT_PUT_DEBOUNCE_MS = 300;

export type StoredRecord<T> = {
  v: number;
  savedAt: number;
  snapshot: T;
};

export type ChatCacheBackend<T> = {
  getAll(): Promise<Array<{ id: string; record: StoredRecord<T> }>>;
  put(id: string, record: StoredRecord<T>): Promise<void>;
  delete(id: string): Promise<void>;
  clear(): Promise<void>;
};

export type ChatCachePersistence<T> = {
  /** 读取全部有效快照，按 savedAt 升序（最旧在前，便于按 LRU 顺序填充内存 Map）。只执行一次，结果 memoize。 */
  hydrate(): Promise<Array<{ id: string; snapshot: T }>>;
  /** 防抖落盘。触发时通过 getSnapshot 取最新快照，返回 null 表示已被清除则跳过。 */
  schedulePut(id: string, getSnapshot: () => T | null): void;
  remove(id: string): void;
  removeAll(): void;
};

function openDb(dbName: string, storeName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(storeName)) {
        db.createObjectStore(storeName);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('indexedDB open failed'));
  });
}

/** SSR 或浏览器不支持 IndexedDB 时返回 null，持久化整体退化为 no-op。 */
export function createIndexedDbBackend<T>(
  options?: { dbName?: string; storeName?: string },
): ChatCacheBackend<T> | null {
  if (typeof indexedDB === 'undefined') return null;

  const dbName = options?.dbName ?? DB_NAME;
  const storeName = options?.storeName ?? STORE_NAME;
  let dbPromise: Promise<IDBDatabase> | null = null;
  const getDb = () => {
    dbPromise ??= openDb(dbName, storeName);
    return dbPromise;
  };

  const withStore = async (
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest,
  ): Promise<void> => {
    const db = await getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const request = run(tx.objectStore(storeName));
      request.onerror = () => reject(request.error ?? new Error('indexedDB request failed'));
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('indexedDB transaction aborted'));
    });
  };

  return {
    async getAll() {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const keysRequest = store.getAllKeys();
        const valuesRequest = store.getAll();
        tx.oncomplete = () => {
          const values = valuesRequest.result as Array<StoredRecord<T>>;
          resolve(keysRequest.result.map((key, index) => ({ id: String(key), record: values[index] })));
        };
        tx.onerror = () => reject(tx.error ?? new Error('indexedDB getAll failed'));
        tx.onabort = () => reject(tx.error ?? new Error('indexedDB getAll aborted'));
      });
    },
    put: (id, record) => withStore('readwrite', store => store.put(record, id)),
    delete: id => withStore('readwrite', store => store.delete(id)),
    clear: () => withStore('readwrite', store => store.clear()),
  };
}

/** 默认快照校验：聊天消息快照必须带 messages 数组。 */
function hasMessagesArray(snapshot: object): boolean {
  return Array.isArray((snapshot as { messages?: unknown }).messages);
}

function isValidRecord<T>(
  record: unknown,
  validateSnapshot: (snapshot: object) => boolean,
): record is StoredRecord<T> {
  if (typeof record !== 'object' || record === null) return false;
  const candidate = record as Partial<StoredRecord<T>>;
  return candidate.v === RECORD_VERSION
    && typeof candidate.savedAt === 'number'
    && typeof candidate.snapshot === 'object'
    && candidate.snapshot !== null
    && validateSnapshot(candidate.snapshot);
}

export function createChatCachePersistence<T>(
  backend: ChatCacheBackend<T> | null,
  options?: { debounceMs?: number; validateSnapshot?: (snapshot: object) => boolean },
): ChatCachePersistence<T> {
  const debounceMs = options?.debounceMs ?? DEFAULT_PUT_DEBOUNCE_MS;
  const validateSnapshot = options?.validateSnapshot ?? hasMessagesArray;
  const pendingPuts = new Map<string, ReturnType<typeof setTimeout>>();
  let disabled = backend === null;
  let hydratePromise: Promise<Array<{ id: string; snapshot: T }>> | null = null;

  const disable = () => {
    disabled = true;
    for (const timer of pendingPuts.values()) clearTimeout(timer);
    pendingPuts.clear();
  };

  const cancelPendingPut = (id: string) => {
    const timer = pendingPuts.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingPuts.delete(id);
    }
  };

  return {
    hydrate() {
      hydratePromise ??= (async () => {
        if (disabled || !backend) return [];
        try {
          const rows = await backend.getAll();
          return rows
            .filter(row => isValidRecord<T>(row.record, validateSnapshot))
            .sort((a, b) => a.record.savedAt - b.record.savedAt)
            .map(row => ({ id: row.id, snapshot: row.record.snapshot }));
        } catch {
          disable();
          return [];
        }
      })();
      return hydratePromise;
    },

    schedulePut(id, getSnapshot) {
      if (disabled || !backend) return;
      cancelPendingPut(id);
      pendingPuts.set(id, setTimeout(() => {
        pendingPuts.delete(id);
        if (disabled) return;
        const snapshot = getSnapshot();
        if (snapshot === null) return;
        backend.put(id, { v: RECORD_VERSION, savedAt: Date.now(), snapshot }).catch(disable);
      }, debounceMs));
    },

    remove(id) {
      cancelPendingPut(id);
      if (disabled || !backend) return;
      backend.delete(id).catch(disable);
    },

    removeAll() {
      for (const timer of pendingPuts.values()) clearTimeout(timer);
      pendingPuts.clear();
      if (disabled || !backend) return;
      backend.clear().catch(disable);
    },
  };
}

export type PersistentLruStoreOptions<T> = {
  maxEntries: number;
  persistence: ChatCachePersistence<T>;
  /** 仅 set 时提供同一 key 的旧快照，可复用未变的内部引用；对外拷贝仍须完整克隆。 */
  clone: (value: T, previous?: T) => T;
  /** 可选：落盘前转换快照（如剥离临时乐观消息）；返回 null 时跳过持久化。 */
  beforePersist?: (value: T) => T | null;
};

export type PersistentLruStore<T> = {
  /** 纯只读快照（稳定引用，适配 useSyncExternalStore；不克隆、不触发 LRU 变更）。 */
  getSnapshot(key: string): T | null;
  getServerSnapshot(): null;
  /** 读取防御拷贝并将命中项移至 LRU 尾部。 */
  readCopy(key: string): T | null;
  /** 只判存在性，不做拷贝也不改变 LRU 顺序。 */
  has(key: string): boolean;
  /** 仅将已有 key 移至 LRU 尾部，不触发订阅通知。 */
  touch(key: string): void;
  /** 每 key 单调递增版本号（写入、水合填入、淘汰、删除或清空均会递增）。 */
  getRevision(key: string): number;
  /** 写入快照并置入 LRU 尾；默认触发 write-through 持久化与订阅通知。 */
  set(key: string, value: T, options?: { persist?: boolean }): T;
  /** 以防御拷贝计算下一份快照；updater 返回 null 时不做任何修改。 */
  update(key: string, updater: (previous: T | null) => T | null, options?: { persist?: boolean }): T | null;
  /** 单次从持久层水合尚未在内存中的快照（运行期已写入/已删除的条目优先，且活跃条目维持在 LRU 尾部）。 */
  hydrate(): Promise<void>;
  /** 等待首次持久层水合后再执行 readCopy。 */
  readCopyAsync(key: string): Promise<T | null>;
  /** 删除单个 key，同步移除持久记录并通知订阅者。 */
  delete(key: string): void;
  /** 清空全部内存条目与持久记录，并通知所有订阅者。 */
  clear(): void;
  /** 订阅单个 key 变化，返回取消订阅函数。 */
  subscribe(key: string, listener: () => void): () => void;
  /** 订阅任意 key 变化，返回取消订阅函数。 */
  subscribeAny(listener: () => void): () => void;
  size(): number;
  /** 仅供测试替换持久层并重置水合状态。 */
  setPersistenceForTests(next: ChatCachePersistence<T>): void;
};

/**
 * 内存 LRU + 异步持久层（IndexedDB）write-through + 按 key 订阅的统一缓存容器。
 * 供聊天消息缓存与角色上下文缓存共用，避免双份 LRU/水合逻辑漂移，并让缓存本身作为
 * UI 的单一真相源（useSyncExternalStore 直接订阅）。
 */
export function createPersistentLruStore<T>(
  options: PersistentLruStoreOptions<T>,
): PersistentLruStore<T> {
  const { maxEntries, clone, beforePersist } = options;
  let persistence = options.persistence;
  const entries = new Map<string, T>();
  const revisions = new Map<string, number>();
  const keyListeners = new Map<string, Set<() => void>>();
  const anyListeners = new Set<() => void>();
  let hydrationPromise: Promise<void> | null = null;
  let hydrated = false;
  // 记录水合完成前被显式删除/清空的条目，防止飞行中的 hydrate() 将已删除的陈旧记录回填复活。
  let clearedAllBeforeHydrate = false;
  const deletedBeforeHydrate = new Set<string>();

  const bumpRevision = (key: string) => {
    revisions.set(key, (revisions.get(key) ?? 0) + 1);
  };

  const emitKey = (key: string) => {
    const listeners = keyListeners.get(key);
    if (listeners) {
      for (const listener of [...listeners]) listener();
    }
    for (const listener of [...anyListeners]) listener();
  };

  const emitKeys = (keys: Iterable<string>) => {
    const notified = new Set<() => void>();
    let anyChanged = false;
    for (const key of keys) {
      anyChanged = true;
      const listeners = keyListeners.get(key);
      if (listeners) {
        for (const listener of [...listeners]) {
          if (!notified.has(listener)) {
            notified.add(listener);
            listener();
          }
        }
      }
    }
    if (anyChanged) {
      for (const listener of [...anyListeners]) listener();
    }
  };

  const emitAllSubscribers = () => {
    const notified = new Set<() => void>();
    for (const listeners of keyListeners.values()) {
      for (const listener of [...listeners]) {
        if (!notified.has(listener)) {
          notified.add(listener);
          listener();
        }
      }
    }
    for (const listener of [...anyListeners]) listener();
  };

  const schedulePersist = (key: string) => {
    persistence.schedulePut(key, () => {
      const snapshot = entries.get(key);
      if (!snapshot) return null;
      return beforePersist ? beforePersist(snapshot) : snapshot;
    });
  };

  const trim = (): string[] => {
    const evicted: string[] = [];
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
      persistence.remove(oldestKey);
      bumpRevision(oldestKey);
      evicted.push(oldestKey);
    }
    return evicted;
  };

  const writeInternal = (key: string, nextSnapshot: T, persist: boolean): T => {
    if (!hydrated) {
      deletedBeforeHydrate.delete(key);
    }
    entries.delete(key);
    entries.set(key, nextSnapshot);
    bumpRevision(key);
    const evicted = trim();
    if (persist) {
      schedulePersist(key);
    }
    if (evicted.length > 0) {
      emitKeys([key, ...evicted]);
    } else {
      emitKey(key);
    }
    return nextSnapshot;
  };

  const hydrate = (): Promise<void> => {
    hydrationPromise ??= persistence.hydrate().then(loaded => {
      hydrated = true;
      const deletedKeys = new Set(deletedBeforeHydrate);
      const clearedAll = clearedAllBeforeHydrate;
      deletedBeforeHydrate.clear();
      if (loaded.length === 0 || clearedAll) return;
      // 运行期已写入的条目比持久层快照新：填充后把它们移回 Map 尾部，
      // 维持「最旧在头、最新在尾」的 LRU 不变量——否则 trim 会先淘汰活跃条目并误删持久记录。
      const existing = [...entries.entries()];
      const insertedKeys: string[] = [];
      for (const { id, snapshot } of loaded) {
        if (deletedKeys.has(id) || entries.has(id)) continue;
        entries.set(id, clone(snapshot));
        bumpRevision(id);
        insertedKeys.push(id);
      }
      for (const [id, snapshot] of existing) {
        entries.delete(id);
        entries.set(id, snapshot);
      }
      const evicted = trim();
      const changed = new Set<string>([...insertedKeys, ...evicted]);
      if (changed.size > 0) {
        emitKeys(changed);
      }
    });
    return hydrationPromise;
  };

  const readCopy = (key: string): T | null => {
    const cached = entries.get(key);
    if (!cached) return null;
    entries.delete(key);
    entries.set(key, cached);
    return clone(cached);
  };

  return {
    getSnapshot(key) {
      return entries.get(key) ?? null;
    },

    getServerSnapshot() {
      return null;
    },

    readCopy,

    has(key) {
      return entries.has(key);
    },

    touch(key) {
      const cached = entries.get(key);
      if (!cached) return;
      entries.delete(key);
      entries.set(key, cached);
    },

    getRevision(key) {
      return revisions.get(key) ?? 0;
    },

    set(key, value, setOptions) {
      const cloned = clone(value, entries.get(key));
      return writeInternal(key, cloned, setOptions?.persist !== false);
    },

    update(key, updater, updateOptions) {
      const previous = entries.get(key);
      const next = updater(previous ? clone(previous) : null);
      if (next === null) return null;
      const cloned = clone(next);
      return writeInternal(key, cloned, updateOptions?.persist !== false);
    },

    hydrate,

    async readCopyAsync(key) {
      await hydrate();
      return readCopy(key);
    },

    delete(key) {
      if (!hydrated) {
        deletedBeforeHydrate.add(key);
      }
      const existed = entries.delete(key);
      persistence.remove(key);
      bumpRevision(key);
      if (existed) {
        emitKey(key);
      }
    },

    clear() {
      if (!hydrated) {
        clearedAllBeforeHydrate = true;
        deletedBeforeHydrate.clear();
      }
      const keys = [...entries.keys()];
      entries.clear();
      persistence.removeAll();
      for (const key of keys) {
        bumpRevision(key);
      }
      for (const key of keyListeners.keys()) {
        if (!keys.includes(key)) {
          bumpRevision(key);
        }
      }
      emitAllSubscribers();
    },

    subscribe(key, listener) {
      let set = keyListeners.get(key);
      if (!set) {
        set = new Set();
        keyListeners.set(key, set);
      }
      set.add(listener);
      return () => {
        const current = keyListeners.get(key);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) {
          keyListeners.delete(key);
        }
      };
    },

    subscribeAny(listener) {
      anyListeners.add(listener);
      return () => {
        anyListeners.delete(listener);
      };
    },

    size() {
      return entries.size;
    },

    setPersistenceForTests(next) {
      persistence = next;
      hydrationPromise = null;
      hydrated = false;
      clearedAllBeforeHydrate = false;
      deletedBeforeHydrate.clear();
    },
  };
}
