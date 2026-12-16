const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

const {
  createChatCachePersistence,
  createIndexedDbBackend,
  createPersistentLruStore,
} = require(path.resolve(__dirname, '../src/lib/chat-cache-store.ts'));
const {
  __setChatCachePersistenceForTests,
  cacheMessagesResponse,
  clearCachedMessages,
  getCachedMessagesSnapshot,
  readCachedMessages,
  subscribeCachedMessages,
  updateCachedMessageCounts,
  updateCachedMessages,
  writeCachedMessages,
} = require(path.resolve(__dirname, '../src/lib/chat-message-cache.ts'));

function createControlledPersistence() {
  const calls = { schedulePut: [], remove: [], removeAll: 0 };
  let hydrateResolver = null;
  let hydrateResult = [];
  let deferred = false;
  return {
    calls,
    setHydrateResult(entries) {
      hydrateResult = entries;
    },
    deferHydrate() {
      deferred = true;
    },
    resolveHydrate(entries) {
      hydrateResolver?.(entries ?? hydrateResult);
      hydrateResolver = null;
    },
    hydrate() {
      if (!deferred) return Promise.resolve(hydrateResult);
      return new Promise(resolve => {
        hydrateResolver = resolve;
      });
    },
    schedulePut(id, getSnapshot) {
      calls.schedulePut.push({ id, snapshot: getSnapshot() });
    },
    remove(id) {
      calls.remove.push(id);
    },
    removeAll() {
      calls.removeAll += 1;
    },
  };
}

function makeMessage(id, seq, convId = 'conv-1') {
  return {
    id,
    conversation_id: convId,
    role: 'user',
    content: `msg-${id}`,
    token_count: 1,
    created_at: `2026-08-01T00:00:${String(seq).padStart(2, '0')}.000Z`,
    seq,
    metadata: {},
  };
}

test.afterEach(() => {
  clearCachedMessages();
  __setChatCachePersistenceForTests(createChatCachePersistence(null));
});

test('createPersistentLruStore returns referentially stable snapshots until mutated and notifies key subscribers', () => {
  const persistence = createControlledPersistence();
  const store = createPersistentLruStore({
    maxEntries: 2,
    persistence,
    clone: v => ({ ...v, items: [...v.items] }),
  });

  let aEvents = 0;
  let bEvents = 0;
  let anyEvents = 0;
  const unsubA = store.subscribe('a', () => { aEvents += 1; });
  const unsubB = store.subscribe('b', () => { bEvents += 1; });
  const unsubAny = store.subscribeAny(() => { anyEvents += 1; });

  assert.equal(store.getSnapshot('a'), null);
  assert.equal(store.getServerSnapshot(), null);

  store.set('a', { items: [1] });
  const snap1 = store.getSnapshot('a');
  const snap2 = store.getSnapshot('a');
  assert.equal(snap1, snap2);
  assert.equal(aEvents, 1);
  assert.equal(bEvents, 0);
  assert.equal(anyEvents, 1);
  assert.equal(store.getRevision('a'), 1);

  // touch() promotes LRU without firing subscribers or changing snapshot identity
  store.set('b', { items: [2] });
  store.touch('a');
  assert.equal(store.getSnapshot('a'), snap1);
  assert.equal(aEvents, 1);

  // Adding 'c' evicts 'b' (since 'a' was touched) and notifies both 'c' and evicted 'b'
  store.set('c', { items: [3] });
  assert.equal(store.getSnapshot('b'), null);
  assert.equal(store.getSnapshot('a'), snap1);
  assert.equal(bEvents, 2);
  assert.deepEqual(persistence.calls.remove, ['b']);

  unsubA();
  unsubB();
  unsubAny();
});

test('createPersistentLruStore tombstones prevent in-flight hydrate from resurrecting deleted or cleared entries', async () => {
  const persistence = createControlledPersistence();
  persistence.deferHydrate();
  const store = createPersistentLruStore({
    maxEntries: 5,
    persistence,
    clone: v => ({ ...v }),
  });

  const hydratePromise = store.hydrate();
  // Delete 'k1' while IndexedDB getAll() is still in flight
  store.delete('k1');
  persistence.resolveHydrate([
    { id: 'k1', snapshot: { n: 1 } },
    { id: 'k2', snapshot: { n: 2 } },
  ]);
  await hydratePromise;

  assert.equal(store.getSnapshot('k1'), null);
  assert.deepEqual(store.getSnapshot('k2'), { n: 2 });

  // Full clear before hydrate resolves drops all hydrated entries
  const persistence2 = createControlledPersistence();
  persistence2.deferHydrate();
  const store2 = createPersistentLruStore({
    maxEntries: 5,
    persistence: persistence2,
    clone: v => ({ ...v }),
  });
  const hydrate2 = store2.hydrate();
  store2.clear();
  persistence2.resolveHydrate([{ id: 'k1', snapshot: { n: 1 } }]);
  await hydrate2;
  assert.equal(store2.getSnapshot('k1'), null);
});

test('chat-message-cache beforePersist strips optimistic temp-* messages from persisted snapshot while keeping them in memory', () => {
  clearCachedMessages();
  const fake = createControlledPersistence();
  __setChatCachePersistenceForTests(fake);

  const events = [];
  const unsub = subscribeCachedMessages('conv-opt', () => {
    events.push(getCachedMessagesSnapshot('conv-opt')?.messages.map(m => m.id) ?? null);
  });

  writeCachedMessages('conv-opt', {
    messages: [makeMessage('m1', 1, 'conv-opt')],
    hasMore: false,
    oldestSeq: 1,
  });
  updateCachedMessages('conv-opt', msgs => [
    ...msgs,
    {
      id: 'temp-user',
      conversation_id: 'conv-opt',
      role: 'user',
      content: 'sending...',
      token_count: 0,
      created_at: '2026-08-01T00:00:05.000Z',
      metadata: {},
    },
  ]);

  unsub();
  assert.deepEqual(getCachedMessagesSnapshot('conv-opt').messages.map(m => m.id), ['m1', 'temp-user']);
  const lastPersisted = fake.calls.schedulePut.at(-1).snapshot;
  assert.deepEqual(lastPersisted.messages.map(m => m.id), ['m1']);
  assert.deepEqual(events, [['m1'], ['m1', 'temp-user']]);
});

test('cacheMessagesResponse preserves earlier prepended history when preserveEarlierBeforeSeq is set', () => {
  clearCachedMessages();
  const fake = createControlledPersistence();
  __setChatCachePersistenceForTests(fake);

  // Cache already extended backward to seq 1..4 while an older refresh (fromSeq: 3) was in flight
  writeCachedMessages('conv-race', {
    messages: [
      makeMessage('m1', 1, 'conv-race'),
      makeMessage('m2', 2, 'conv-race'),
      makeMessage('m3', 3, 'conv-race'),
      makeMessage('m4', 4, 'conv-race'),
    ],
    hasMore: true,
    oldestSeq: 1,
  });

  // In-flight refresh returns seq 3..5 (with a newly saved assistant reply m5)
  cacheMessagesResponse(
    'conv-race',
    {
      messages: [
        makeMessage('m3', 3, 'conv-race'),
        makeMessage('m4', 4, 'conv-race'),
        makeMessage('m5', 5, 'conv-race'),
      ],
      hasMore: true,
      oldestSeq: 3,
    },
    { preserveEarlierBeforeSeq: 3 },
  );

  const snap = getCachedMessagesSnapshot('conv-race');
  assert.deepEqual(snap.messages.map(m => m.id), ['m1', 'm2', 'm3', 'm4', 'm5']);
  assert.equal(snap.oldestSeq, 1);
  assert.equal(snap.hasMore, true);
});

test('updateCachedMessages does not fabricate an empty snapshot for missing conversations on metadata-only updates', () => {
  clearCachedMessages();
  const fake = createControlledPersistence();
  __setChatCachePersistenceForTests(fake);

  const result = updateCachedMessages('conv-missing', msgs => msgs, { unextractedCount: 3, totalTokens: 42 });
  updateCachedMessageCounts('conv-missing', { unextractedCount: 3, totalTokens: 42 });
  assert.equal(result, null);
  assert.equal(getCachedMessagesSnapshot('conv-missing'), null);
  assert.equal(fake.calls.schedulePut.length, 0);
});

test('count-only writes persist once without cloning history or weakening defensive reads', t => {
  const fake = createControlledPersistence();
  __setChatCachePersistenceForTests(fake);
  writeCachedMessages('conv-1', {
    messages: [makeMessage('m1', 1), makeMessage('temp-user', 2)],
    hasMore: true, oldestSeq: 1, unextractedCount: 1, totalTokens: 42,
  });
  let notifications = 0;
  t.after(subscribeCachedMessages('conv-1', () => { notifications++; }));
  const clone = t.mock.method(global, 'structuredClone');
  updateCachedMessageCounts('conv-1', { unextractedCount: 0 });
  updateCachedMessageCounts('conv-1', { unextractedCount: 0, totalTokens: 42 });
  assert.equal(clone.mock.callCount(), 0);
  assert.equal(notifications, 1);
  assert.equal(fake.calls.schedulePut.length, 2);
  const persisted = fake.calls.schedulePut.at(-1).snapshot;
  assert.deepEqual(persisted.messages.map(m => m.id), ['m1']);
  assert.equal(persisted.unextractedCount, 0);
  assert.equal(persisted.totalTokens, 42);
  const copy = readCachedMessages('conv-1');
  copy.messages[0].metadata.changed = true;
  assert.deepEqual(getCachedMessagesSnapshot('conv-1').messages[0].metadata, {});
});

test('cacheMessagesResponse before-response mode avoids mid-history gaps on SWR + older-page race and lets fresh server rows win on fallback overlap', () => {
  clearCachedMessages();
  const fake = createControlledPersistence();
  __setChatCachePersistenceForTests(fake);

  // Initial cache had 4..6; while limit-3 SWR was in flight, user paged older 1..3 -> cache is 1..6.
  // Meanwhile server got new message 7, so SWR returns 5..7 (oldestSeq=5, hasMore=true).
  writeCachedMessages('conv-swr-gap', {
    messages: [1, 2, 3, 4, 5, 6].map(seq => makeMessage(`m${seq}`, seq, 'conv-swr-gap')),
    hasMore: false,
    oldestSeq: 1,
  });

  cacheMessagesResponse(
    'conv-swr-gap',
    {
      messages: [5, 6, 7].map(seq => makeMessage(`m${seq}`, seq, 'conv-swr-gap')),
      hasMore: true,
      oldestSeq: 5,
    },
    { preserveEarlierBeforeSeq: 4, preserveMode: 'before-response' },
  );

  const snap = getCachedMessagesSnapshot('conv-swr-gap');
  assert.deepEqual(snap.messages.map(m => m.id), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7']);
  assert.equal(snap.oldestSeq, 1);
  assert.equal(snap.hasMore, false);

  // Fallback overlap in before-cutoff mode: response.oldestSeq (2) < preserveCutoff (4).
  // Fresh server messages (seq 2..4) must overwrite cached copies, and earlier seq 1 is preserved.
  const freshM3 = { ...makeMessage('m3', 3, 'conv-swr-gap'), content: 'edited-on-server' };
  cacheMessagesResponse(
    'conv-swr-gap',
    {
      messages: [makeMessage('m2', 2, 'conv-swr-gap'), freshM3],
      hasMore: true,
      oldestSeq: 2,
    },
    { preserveEarlierBeforeSeq: 4, preserveMode: 'before-cutoff' },
  );
  const overlapSnap = getCachedMessagesSnapshot('conv-swr-gap');
  assert.deepEqual(overlapSnap.messages.map(m => m.id), ['m1', 'm2', 'm3']);
  assert.equal(overlapSnap.messages.find(m => m.id === 'm3').content, 'edited-on-server');

  // Disjoint before-response (e.g. cache 1..6 vs server 11..16 with gap 7..10):
  // must NOT splice a gapped history with stale hasMore=false.
  writeCachedMessages('conv-disjoint', {
    messages: [1, 2, 3, 4, 5, 6].map(seq => makeMessage(`d${seq}`, seq, 'conv-disjoint')),
    hasMore: false,
    oldestSeq: 1,
  });
  cacheMessagesResponse(
    'conv-disjoint',
    {
      messages: [11, 12, 13, 14, 15, 16].map(seq => makeMessage(`d${seq}`, seq, 'conv-disjoint')),
      hasMore: true,
      oldestSeq: 11,
    },
    { preserveEarlierBeforeSeq: 4, preserveMode: 'before-response' },
  );
  const disjointSnap = getCachedMessagesSnapshot('conv-disjoint');
  assert.deepEqual(disjointSnap.messages.map(m => m.id), ['d11', 'd12', 'd13', 'd14', 'd15', 'd16']);
  assert.equal(disjointSnap.oldestSeq, 11);
  assert.equal(disjointSnap.hasMore, true);
});

test('createIndexedDbBackend performs getAll/put/delete/clear against an IndexedDB mock', async () => {
  const prevIndexedDb = globalThis.indexedDB;
  const stores = new Map();

  globalThis.indexedDB = {
    open(_name) {
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      const db = {
        objectStoreNames: { contains: name => stores.has(name) },
        createObjectStore: name => { stores.set(name, new Map()); },
        transaction(storeName) {
          const map = stores.get(storeName);
          const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
          const finish = () => queueMicrotask(() => tx.oncomplete?.());
          tx.objectStore = () => ({
            getAllKeys() {
              const r = { result: [...map.keys()], error: null, onerror: null };
              return r;
            },
            getAll() {
              const r = { result: [...map.values()], error: null, onerror: null };
              finish();
              return r;
            },
            put(value, key) {
              map.set(key, value);
              const r = { result: key, error: null, onerror: null };
              finish();
              return r;
            },
            delete(key) {
              map.delete(key);
              const r = { result: undefined, error: null, onerror: null };
              finish();
              return r;
            },
            clear() {
              map.clear();
              const r = { result: undefined, error: null, onerror: null };
              finish();
              return r;
            },
          });
          return tx;
        },
      };
      req.result = db;
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };

  try {
    const backend = createIndexedDbBackend({ dbName: 'test-db', storeName: 'items' });
    assert.ok(backend);
    const persistence = createChatCachePersistence(backend, {
      debounceMs: 5,
      validateSnapshot: s => Array.isArray(s.messages),
    });
    await backend.put('c1', { v: 1, savedAt: 100, snapshot: { messages: [] } });
    await backend.put('c2', { v: 1, savedAt: 50, snapshot: { messages: [] } });
    const hydrated = await persistence.hydrate();
    assert.deepEqual(hydrated.map(entry => entry.id), ['c2', 'c1']);

    await backend.delete('c2');
    assert.deepEqual((await backend.getAll()).map(entry => entry.id), ['c1']);

    await backend.clear();
    assert.deepEqual(await backend.getAll(), []);
  } finally {
    globalThis.indexedDB = prevIndexedDb;
  }
});
