const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const originalLoad = Module._load;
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

require.extensions['.ts'] = function loadTs(module, filename) {
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

function requireFreshWithMocks(modulePath, mocks) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve(modulePath);
    delete require.cache[resolved];
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

function createHookRuntime(hookFactory, optionsFactory, { replayStateUpdaters = false } = {}) {
  const stateValues = [];
  const refValues = [];
  const callbackValues = [];
  const memoValues = [];
  const externalStores = [];
  let stateCursor = 0;
  let refCursor = 0;
  let callbackCursor = 0;
  let memoCursor = 0;
  let effectCursor = 0;
  let storeCursor = 0;
  const effects = [];
  let currentResult;
  let isRendering = false;

  function depsChanged(previousDeps, nextDeps) {
    if (!previousDeps || !nextDeps) return true;
    if (previousDeps.length !== nextDeps.length) return true;
    return nextDeps.some((dep, index) => !Object.is(dep, previousDeps[index]));
  }

  function runEffect(callback, deps) {
    const index = effectCursor;
    effectCursor += 1;
    const previous = effects[index];
    if (previous && !depsChanged(previous.deps, deps)) return;
    previous?.cleanup?.();
    effects[index] = { deps, cleanup: callback() };
  }

  const reactMock = {
    useCallback: (callback, deps) => {
      const index = callbackCursor;
      callbackCursor += 1;
      const previous = callbackValues[index];
      if (!previous || depsChanged(previous.deps, deps)) {
        callbackValues[index] = { deps, callback };
      }
      return callbackValues[index].callback;
    },
    useEffect: runEffect,
    useLayoutEffect: runEffect,
    useSyncExternalStore: (subscribe, getSnapshot) => {
      const index = storeCursor;
      storeCursor += 1;
      const previous = externalStores[index];
      const snapshot = getSnapshot();
      if (!previous || previous.subscribe !== subscribe) {
        previous?.unsubscribe?.();
        const entry = { subscribe, getSnapshot, snapshot, unsubscribe: null };
        externalStores[index] = entry;
        entry.unsubscribe = subscribe(() => {
          const next = entry.getSnapshot();
          if (Object.is(entry.snapshot, next)) return;
          entry.snapshot = next;
          if (!isRendering) render();
        });
      } else {
        previous.getSnapshot = getSnapshot;
        previous.snapshot = snapshot;
      }
      return snapshot;
    },
    useMemo: (factory, deps) => {
      const index = memoCursor;
      memoCursor += 1;
      const previous = memoValues[index];
      if (!previous || depsChanged(previous.deps, deps)) {
        memoValues[index] = { deps, value: factory() };
      }
      return memoValues[index].value;
    },
    useRef: initialValue => {
      const index = refCursor;
      refCursor += 1;
      if (!refValues[index]) {
        refValues[index] = { current: initialValue };
      }
      return refValues[index];
    },
    useState: initialValue => {
      const index = stateCursor;
      stateCursor += 1;
      if (stateValues.length <= index) {
        stateValues[index] = typeof initialValue === 'function' ? initialValue() : initialValue;
      }
      const setState = nextValue => {
        const previousValue = stateValues[index];
        let value;
        if (typeof nextValue === 'function') {
          value = nextValue(previousValue);
          if (replayStateUpdaters) value = nextValue(previousValue);
        } else {
          value = nextValue;
        }
        if (Object.is(previousValue, value)) return;
        stateValues[index] = value;
        if (!isRendering) render();
      };
      return [stateValues[index], setState];
    },
  };

  const hook = hookFactory(reactMock);

  function render() {
    isRendering = true;
    stateCursor = 0;
    refCursor = 0;
    callbackCursor = 0;
    memoCursor = 0;
    effectCursor = 0;
    storeCursor = 0;
    currentResult = hook(optionsFactory());
    isRendering = false;
    return currentResult;
  }

  return {
    get current() {
      return currentResult;
    },
    render,
    cleanup() {
      for (const entry of externalStores) {
        entry?.unsubscribe?.();
      }
      externalStores.length = 0;
      for (const effect of effects) {
        effect?.cleanup?.();
      }
      effects.length = 0;
    },
  };
}

test('message paging initial load is not restarted by parent callback identity churn', async () => {
  const originalDocument = global.document;
  global.document = {
    visibilityState: 'hidden',
    addEventListener() {},
    removeEventListener() {},
  };

  const activeConvIdRef = { current: 'conv-a' };
  const requests = [];
  const firstMessage = {
    id: 'msg-1',
    conversation_id: 'conv-a',
    role: 'user',
    content: 'hello',
    created_at: '2026-06-08T00:00:00.000Z',
    token_count: 1,
    metadata: {},
  };

  const fetchMessagesPage = (conversationId, options) => {
    requests.push({ conversationId, limit: options.limit, around: options.aroundMessageId ?? null });
    if (requests.length > 1) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }
    return Promise.resolve({
      messages: [firstMessage],
      hasMore: false,
      oldestSeq: 1,
      unextractedCount: 0,
      totalTokens: 1,
    });
  };

  let runtime;
  try {
    runtime = createHookRuntime(
      reactMock => {
        const realMessageCache = require('../src/lib/chat-message-cache.ts');
        const { useMessagePaging } = requireFreshWithMocks('../src/hooks/chat/useMessagePaging.ts', {
          react: reactMock,
          '@/lib/chat-stream-client': { fetchMessagesPage },
          '@/lib/chat-message-cache': {
            ...realMessageCache,
            readCachedMessages: () => null,
          },
        });
        return useMessagePaging;
      },
      () => ({
        activeConvId: 'conv-a',
        activeConvIdRef,
        targetMessageId: null,
        pageSize: 60,
        onTargetMessageLoaded: () => {},
        onInitialMessagesLoaded: () => {},
        onError: () => {},
      }),
    );

    runtime.render();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(requests.length, 1);
    assert.deepEqual(runtime.current.visibleMessages.map(message => message.id), ['msg-1']);
  } finally {
    await new Promise(resolve => setTimeout(resolve, 0));
    runtime?.cleanup();
    global.document = originalDocument;
  }
});

test('message paging restarts the same target for each distinct jump request', async () => {
  const originalDocument = global.document;
  global.document = {
    visibilityState: 'hidden',
    addEventListener() {},
    removeEventListener() {},
  };

  const activeConvIdRef = { current: 'conv-a' };
  const requests = [];
  const loadedTargets = [];
  let targetRequestId = 1;
  const targetMessage = {
    id: 'target',
    conversation_id: 'conv-a',
    role: 'user',
    content: 'needle',
    created_at: '2026-06-08T00:00:00.000Z',
    token_count: 1,
    metadata: {},
  };
  const fetchMessagesPage = (conversationId, options) => {
    requests.push({ conversationId, around: options.aroundMessageId ?? null });
    return Promise.resolve({
      messages: [targetMessage],
      hasMore: false,
      oldestSeq: 1,
      unextractedCount: 0,
      totalTokens: 1,
    });
  };

  let runtime;
  try {
    runtime = createHookRuntime(
      reactMock => {
        const realMessageCache = require('../src/lib/chat-message-cache.ts');
        realMessageCache.clearCachedMessages();
        const { useMessagePaging } = requireFreshWithMocks('../src/hooks/chat/useMessagePaging.ts', {
          react: reactMock,
          '@/lib/chat-stream-client': { fetchMessagesPage },
          '@/lib/chat-message-cache': realMessageCache,
        });
        return useMessagePaging;
      },
      () => ({
        activeConvId: 'conv-a',
        activeConvIdRef,
        targetConversationId: 'conv-a',
        targetMessageId: 'target',
        targetRequestId,
        pageSize: 60,
        onTargetMessageLoaded: id => loadedTargets.push(id),
        onInitialMessagesLoaded: () => {},
        onError: () => {},
      }),
    );

    runtime.render();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(requests, [{ conversationId: 'conv-a', around: 'target' }]);
    assert.deepEqual(runtime.current.scrollSignal, {
      seq: 1,
      convId: 'conv-a',
      kind: 'target',
      targetMessageId: 'target',
      targetImageId: null,
    });

    targetRequestId = 2;
    runtime.render();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(requests, [
      { conversationId: 'conv-a', around: 'target' },
      { conversationId: 'conv-a', around: 'target' },
    ]);
    assert.deepEqual(runtime.current.scrollSignal, {
      seq: 2,
      convId: 'conv-a',
      kind: 'target',
      targetMessageId: 'target',
      targetImageId: null,
    });
  } finally {
    await new Promise(resolve => setTimeout(resolve, 0));
    runtime?.cleanup();
    global.document = originalDocument;
  }
});

test('message paging applies a target only to its owning conversation', async () => {
  const originalDocument = global.document;
  global.document = {
    visibilityState: 'hidden',
    addEventListener() {},
    removeEventListener() {},
  };

  const activeConvIdRef = { current: 'conv-b' };
  const requests = [];
  let initialLoads = 0;
  const fetchMessagesPage = (conversationId, options) => {
    requests.push({ conversationId, around: options.aroundMessageId ?? null });
    return Promise.resolve({
      messages: [],
      hasMore: false,
      oldestSeq: null,
      unextractedCount: 0,
      totalTokens: 0,
    });
  };

  let runtime;
  try {
    runtime = createHookRuntime(
      reactMock => {
        const realMessageCache = require('../src/lib/chat-message-cache.ts');
        realMessageCache.clearCachedMessages();
        const { useMessagePaging } = requireFreshWithMocks('../src/hooks/chat/useMessagePaging.ts', {
          react: reactMock,
          '@/lib/chat-stream-client': { fetchMessagesPage },
          '@/lib/chat-message-cache': realMessageCache,
        });
        return useMessagePaging;
      },
      () => ({
        activeConvId: 'conv-b',
        activeConvIdRef,
        targetConversationId: 'conv-a',
        targetMessageId: 'target-in-a',
        targetRequestId: 1,
        pageSize: 60,
        onTargetMessageLoaded: () => assert.fail('another conversation must not consume the target'),
        onInitialMessagesLoaded: () => { initialLoads += 1; },
        onError: () => {},
      }),
    );

    runtime.render();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(requests, [{ conversationId: 'conv-b', around: null }]);
    assert.deepEqual(runtime.current.scrollSignal, {
      seq: 1,
      convId: 'conv-b',
      kind: 'initial-load',
    });
  } finally {
    await new Promise(resolve => setTimeout(resolve, 0));
    runtime?.cleanup();
    global.document = originalDocument;
  }
});

test('count-only refresh preserves a search-loaded 205-message window', async () => {
  const originalDocument = global.document;
  global.document = {
    visibilityState: 'hidden',
    addEventListener() {},
    removeEventListener() {},
  };

  const activeConvIdRef = { current: 'conv-a' };
  const messages = Array.from({ length: 205 }, (_, index) => ({
    id: index === 0 ? 'search-target' : `msg-${index}`,
    conversation_id: 'conv-a',
    role: index % 2 === 0 ? 'assistant' : 'user',
    content: `content ${index}`,
    created_at: '2026-08-02T00:00:00.000Z',
    token_count: 1,
    metadata: {},
    seq: index + 1,
  }));
  const requests = [];
  const fetchMessagesPage = (_conversationId, options) => {
    requests.push(options);
    if (requests.length === 1) {
      return Promise.resolve({
        messages,
        hasMore: false,
        oldestSeq: 1,
      });
    }
    return Promise.resolve({
      messages: messages.slice(-60),
      hasMore: true,
      oldestSeq: 146,
      unextractedCount: 7,
      totalTokens: 999,
    });
  };

  let runtime;
  const realMessageCache = require('../src/lib/chat-message-cache.ts');
  realMessageCache.clearCachedMessages();
  try {
    runtime = createHookRuntime(
      reactMock => {
        const { useMessagePaging } = requireFreshWithMocks('../src/hooks/chat/useMessagePaging.ts', {
          react: reactMock,
          '@/lib/chat-stream-client': { fetchMessagesPage },
          '@/lib/chat-message-cache': realMessageCache,
        });
        return useMessagePaging;
      },
      () => ({
        activeConvId: 'conv-a',
        activeConvIdRef,
        targetConversationId: 'conv-a',
        targetMessageId: 'search-target',
        pageSize: 60,
        onTargetMessageLoaded: () => {},
        onInitialMessagesLoaded: () => {},
        onError: () => {},
      }),
    );

    runtime.render();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(runtime.current.visibleMessages.length, 205);

    const before = realMessageCache.getCachedMessagesSnapshot('conv-a');
    await runtime.current.refreshMessageCountsForConversation('conv-a');

    const updated = realMessageCache.getCachedMessagesSnapshot('conv-a');
    assert.notEqual(updated, before);
    assert.ok(updated.messages === before.messages, 'counts must reuse the existing message array');
    assert.equal(before.unextractedCount, undefined, 'the previous snapshot remains immutable');
    await runtime.current.refreshMessageCountsForConversation('conv-a');
    assert.ok(realMessageCache.getCachedMessagesSnapshot('conv-a') === updated, 'unchanged counts skip the write');
    assert.equal(runtime.current.visibleMessages.length, 205);
    assert.equal(runtime.current.visibleMessages[0].id, 'search-target');
    assert.deepEqual(runtime.current.serverTotalTokens, { convId: 'conv-a', value: 999 });
    assert.equal(runtime.current.serverUnextractedCount, 7);
    const cached = realMessageCache.readCachedMessages('conv-a');
    assert.equal(cached.messages.length, 205);
    assert.equal(cached.totalTokens, 999);
    assert.equal(cached.unextractedCount, 7);
    assert.equal(requests[0].aroundMessageId, 'search-target');
    assert.equal(requests[1].limit, 1, 'a counts-only refresh must not download a page of messages');
  } finally {
    await new Promise(resolve => setTimeout(resolve, 0));
    runtime?.cleanup();
    realMessageCache.clearCachedMessages();
    global.document = originalDocument;
  }
});

test('message paging does not expose the previous conversation unextracted count while switching', async () => {
  const originalDocument = global.document;
  global.document = {
    visibilityState: 'hidden',
    addEventListener() {},
    removeEventListener() {},
  };

  const activeConvIdRef = { current: 'conv-a' };
  let activeConvId = 'conv-a';
  let resolveConversationB;
  const conversationBResponse = new Promise(resolve => {
    resolveConversationB = resolve;
  });
  const fetchMessagesPage = conversationId => {
    if (conversationId === 'conv-a') {
      return Promise.resolve({
        messages: [],
        hasMore: false,
        oldestSeq: null,
        unextractedCount: 7,
        totalTokens: 11,
      });
    }
    return conversationBResponse;
  };

  let runtime;
  try {
    runtime = createHookRuntime(
      reactMock => {
        const realMessageCache = require('../src/lib/chat-message-cache.ts');
        realMessageCache.clearCachedMessages();
        const { useMessagePaging } = requireFreshWithMocks('../src/hooks/chat/useMessagePaging.ts', {
          react: reactMock,
          '@/lib/chat-stream-client': { fetchMessagesPage },
          '@/lib/chat-message-cache': realMessageCache,
        });
        return useMessagePaging;
      },
      () => ({
        activeConvId,
        activeConvIdRef,
        targetMessageId: null,
        pageSize: 60,
        onTargetMessageLoaded: () => {},
        onInitialMessagesLoaded: () => {},
        onError: () => {},
      }),
    );

    runtime.render();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(runtime.current.serverUnextractedCount, 7);

    activeConvId = 'conv-b';
    activeConvIdRef.current = 'conv-b';
    runtime.render();
    assert.equal(runtime.current.serverUnextractedCount, 0);

    resolveConversationB({
      messages: [],
      hasMore: false,
      oldestSeq: null,
      unextractedCount: 2,
      totalTokens: 3,
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(runtime.current.serverUnextractedCount, 2);
  } finally {
    await new Promise(resolve => setTimeout(resolve, 0));
    runtime?.cleanup();
    global.document = originalDocument;
  }
});

test('initial message load stays loading until the active conversation settles and keeps failures distinct from empty', async () => {
  const originalDocument = global.document;
  global.document = {
    visibilityState: 'hidden',
    addEventListener() {},
    removeEventListener() {},
  };

  const activeConvIdRef = { current: 'conv-a' };
  let activeConvId = 'conv-a';
  const emptyResponse = { messages: [], hasMore: false, oldestSeq: null, unextractedCount: 0, totalTokens: 0 };
  let resolveConversationB;
  const conversationBResponse = new Promise(resolve => {
    resolveConversationB = resolve;
  });
  const fetchMessagesPage = conversationId => {
    if (conversationId === 'conv-b') return conversationBResponse;
    if (conversationId === 'conv-c') return Promise.reject(new Error('boom'));
    return Promise.resolve(emptyResponse);
  };
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));
  const switchTo = conversationId => {
    activeConvId = conversationId;
    activeConvIdRef.current = conversationId;
    runtime.render();
  };

  let runtime;
  try {
    runtime = createHookRuntime(
      reactMock => {
        const realMessageCache = require('../src/lib/chat-message-cache.ts');
        realMessageCache.clearCachedMessages();
        const { useMessagePaging } = requireFreshWithMocks('../src/hooks/chat/useMessagePaging.ts', {
          react: reactMock,
          '@/lib/chat-stream-client': { fetchMessagesPage },
          '@/lib/chat-message-cache': realMessageCache,
        });
        return useMessagePaging;
      },
      () => ({
        activeConvId,
        activeConvIdRef,
        targetMessageId: null,
        pageSize: 60,
        onTargetMessageLoaded: () => {},
        onInitialMessagesLoaded: () => {},
        onError: () => {},
      }),
    );

    runtime.render();
    assert.equal(runtime.current.initialMessagesLoading, true);
    await flush();
    // 真正为空的对话：加载落定后才允许显示空态。
    assert.equal(runtime.current.initialMessagesLoading, false);
    assert.equal(runtime.current.initialMessagesError, null);
    assert.deepEqual(runtime.current.visibleMessages, []);

    // 切到未缓存的对话：请求未返回前列表为空，但必须仍是加载中。
    switchTo('conv-b');
    await flush();
    assert.deepEqual(runtime.current.visibleMessages, []);
    assert.equal(runtime.current.initialMessagesLoading, true);

    resolveConversationB({
      messages: [{
        id: 'msg-b', conversation_id: 'conv-b', role: 'user', content: 'hello',
        created_at: '2026-10-12T00:00:00.000Z', token_count: 1, metadata: {},
      }],
      hasMore: false,
      oldestSeq: 1,
      unextractedCount: 0,
      totalTokens: 1,
    });
    await flush();
    assert.equal(runtime.current.initialMessagesLoading, false);
    assert.equal(runtime.current.visibleMessages.length, 1);

    // 加载失败：既不是加载中也不能被当成空对话。
    switchTo('conv-c');
    assert.equal(runtime.current.initialMessagesLoading, true);
    await flush();
    assert.equal(runtime.current.initialMessagesLoading, false);
    assert.equal(runtime.current.initialMessagesError, 'boom');

    // 切回已缓存的对话：缓存快照落定即结束加载，且不继承上一段对话的失败。
    switchTo('conv-a');
    await flush();
    assert.equal(runtime.current.initialMessagesLoading, false);
    assert.equal(runtime.current.initialMessagesError, null);
  } finally {
    await flush();
    runtime?.cleanup();
    global.document = originalDocument;
  }
});

test('older-page merge keeps the React updater pure and preserves cached server metadata', async () => {
  const originalDocument = global.document;
  global.document = {
    visibilityState: 'hidden',
    addEventListener() {},
    removeEventListener() {},
  };

  const activeConvIdRef = { current: 'conv-a' };
  const firstMessage = {
    id: 'msg-61',
    conversation_id: 'conv-a',
    role: 'user',
    content: 'newer',
    created_at: '2026-06-08T00:01:01.000Z',
    token_count: 1,
    seq: 61,
    metadata: {},
  };
  const olderMessage = {
    ...firstMessage,
    id: 'msg-1',
    content: 'older',
    created_at: '2026-06-08T00:00:01.000Z',
    seq: 1,
  };
  const optimisticMessage = {
    ...firstMessage,
    id: 'msg-temp',
    content: 'optimistic while older page is in flight',
    seq: 62,
  };
  let resolveOlderPage;
  const olderPage = new Promise(resolve => {
    resolveOlderPage = resolve;
  });
  let requestCount = 0;
  const fetchMessagesPage = () => {
    requestCount += 1;
    if (requestCount === 1) {
      return Promise.resolve({
        messages: [firstMessage],
        hasMore: true,
        oldestSeq: 61,
        unextractedCount: 4,
        totalTokens: 9,
      });
    }
    return olderPage;
  };
  const resolveOlder = () => {
    resolveOlderPage({
      messages: [olderMessage],
      hasMore: false,
      oldestSeq: 1,
    });
  };

  let runtime;
  try {
    const realMessageCache = require('../src/lib/chat-message-cache.ts');
    realMessageCache.clearCachedMessages();
    let pagingCacheWrites = 0;
    runtime = createHookRuntime(
      reactMock => {
        const { useMessagePaging } = requireFreshWithMocks('../src/hooks/chat/useMessagePaging.ts', {
          react: reactMock,
          '@/lib/chat-stream-client': { fetchMessagesPage },
          '@/lib/chat-message-cache': {
            ...realMessageCache,
            updateCachedMessages: (...args) => {
              pagingCacheWrites += 1;
              return realMessageCache.updateCachedMessages(...args);
            },
          },
        });
        return useMessagePaging;
      },
      () => ({
        activeConvId: 'conv-a',
        activeConvIdRef,
        targetMessageId: null,
        pageSize: 60,
        onTargetMessageLoaded: () => {},
        onInitialMessagesLoaded: () => {},
        onError: () => {},
      }),
      { replayStateUpdaters: true },
    );

    runtime.render();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(runtime.current.hasOlderMessages, true);

    const loadOlder = runtime.current.loadOlderMessages();
    runtime.current.updateMessagesForConversation('conv-a', current => [...current, optimisticMessage]);
    resolveOlder();
    await loadOlder;

    assert.equal(pagingCacheWrites, 2);
    assert.deepEqual(runtime.current.visibleMessages.map(message => message.id), ['msg-1', 'msg-61', 'msg-temp']);
    const cached = realMessageCache.readCachedMessages('conv-a');
    assert.deepEqual(cached.messages.map(message => message.id), ['msg-1', 'msg-61', 'msg-temp']);
    assert.equal(cached.unextractedCount, 4);
    assert.equal(cached.totalTokens, 9);
  } finally {
    await new Promise(resolve => setTimeout(resolve, 0));
    runtime?.cleanup();
    global.document = originalDocument;
  }
});

function deferred() {
  let resolve;
  const promise = new Promise(resolvePromise => { resolve = resolvePromise; });
  return { promise, resolve };
}

test('late visibility counts cannot undo a manual mark or a newer count refresh, even when it was a no-op', async t => {
  const originalDocument = global.document;
  const cache = require('../src/lib/chat-message-cache.ts');
  const activeConvId = 'conv-counts';
  const page = {
    messages: [{ id: 'm1', conversation_id: activeConvId, role: 'user', seq: 1, metadata: {} }],
    hasMore: false, oldestSeq: 1, unextractedCount: 1, totalTokens: 10,
  };
  let visible;
  global.document = {
    visibilityState: 'visible',
    addEventListener(name, handler) { if (name === 'visibilitychange') visible = handler; },
    removeEventListener() {},
  };
  const pending = [];
  const runtime = createHookRuntime(
    react => requireFreshWithMocks('../src/hooks/chat/useMessagePaging.ts', {
      react,
      '@/lib/chat-stream-client': {
        fetchMessagesPage: (_, options) => {
          if (options.limit !== 1) return Promise.resolve(page);
          const gate = deferred();
          pending.push(gate);
          return gate.promise;
        },
      },
    }).useMessagePaging,
    () => ({ activeConvId, pageSize: 60 }),
  );
  t.after(() => {
    runtime.cleanup();
    cache.clearCachedMessages(activeConvId);
    global.document = originalDocument;
  });
  runtime.render();
  await new Promise(resolve => setImmediate(resolve));
  visible();
  runtime.current.updateMessagesForConversation(
    activeConvId,
    messages => messages.map(message => ({ ...message, metadata: { memory_extracted: true } })),
    { unextractedCount: 0 },
  );
  pending[0].resolve({ ...page, totalTokens: 11 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.current.serverUnextractedCount, 0);
  assert.equal(runtime.current.serverTotalTokens.value, 11);
  assert.equal(runtime.current.messages[0].metadata.memory_extracted, true);

  visible();
  const fresh = runtime.current.refreshMessageCountsForConversation(activeConvId);
  pending[2].resolve({ ...page, unextractedCount: 0, totalTokens: 11 });
  await fresh;
  pending[1].resolve({ ...page, totalTokens: 5 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.current.serverUnextractedCount, 0);
  assert.equal(runtime.current.serverTotalTokens.value, 11);
});

for (const olderPageFirst of [false, true]) {
  test(`fully validated history wins when a stale older page applies ${olderPageFirst ? 'before' : 'after'} refresh`, async () => {
    const originalDocument = global.document;
    global.document = {
      addEventListener() {},
      removeEventListener() {},
    };
    const conversationId = 'conv-deleted-history';
    const makeMessage = seq => ({ id: `msg-${seq}`, conversation_id: conversationId, seq });
    const deleted = makeMessage(1);
    const retained = makeMessage(2);
    const initial = { messages: [retained], hasMore: true, oldestSeq: 2 };
    const authoritative = { ...initial, hasMore: false };
    const stalePage = { messages: [deleted], hasMore: false, oldestSeq: 1 };
    const readyToMergeOlder = deferred();
    const scrollIdle = deferred();
    const refresh = deferred();
    const realMessageCache = require('../src/lib/chat-message-cache.ts');
    realMessageCache.writeCachedMessages(conversationId, initial);
    let requestedInitial = false;
    const fetchMessagesPage = async (_, options) => {
      if (options.beforeSeq === 2) return stalePage;
      if (!requestedInitial) {
        requestedInitial = true;
        return initial;
      }
      return refresh.promise;
    };
    const runtime = createHookRuntime(
      reactMock => requireFreshWithMocks('../src/hooks/chat/useMessagePaging.ts', {
        react: reactMock,
        '@/lib/chat-stream-client': { fetchMessagesPage },
      }).useMessagePaging,
      () => ({ activeConvId: conversationId, pageSize: 1 }),
    );

    try {
      runtime.render();
      await new Promise(resolve => setImmediate(resolve));
      const loadOlder = runtime.current.loadOlderMessages(() => {
        readyToMergeOlder.resolve();
        return scrollIdle.promise;
      });
      await readyToMergeOlder.promise;
      const refreshing = runtime.current.refreshMessagesForConversation(conversationId);
      const applyOlder = async () => { scrollIdle.resolve(); await loadOlder; };
      const applyRefresh = async () => { refresh.resolve(authoritative); await refreshing; };
      if (olderPageFirst) {
        await applyOlder();
        assert.deepEqual(runtime.current.visibleMessages.map(message => message.id), [deleted.id, retained.id]);
        await applyRefresh();
      } else {
        await applyRefresh();
        await applyOlder();
      }
      assert.deepEqual(runtime.current.visibleMessages.map(message => message.id), [retained.id]);
      assert.equal(runtime.current.hasOlderMessages, false);
      const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');
      assert.equal(chatRuntimeStore.getConvSnapshot(conversationId).loadingOlder, false);
    } finally {
      runtime.cleanup();
      scrollIdle.resolve();
      refresh.resolve(authoritative);
      realMessageCache.clearCachedMessages(conversationId);
      global.document = originalDocument;
    }
  });
}

for (const cacheSource of ['memory', 'hydration', 'missing-cursor']) {
  test(`initial revalidation keeps the ${cacheSource} message range and removes deleted rows`, async () => {
    const originalDocument = global.document;
    global.document = {
      visibilityState: 'hidden',
      addEventListener() {},
      removeEventListener() {},
    };

    const conversationId = `conv-revalidate-${cacheSource}`;
    const makeMessage = seq => ({
      id: `msg-${seq}`,
      conversation_id: conversationId,
      role: 'user',
      content: `message ${seq}`,
      created_at: '2026-06-08T00:00:00.000Z',
      token_count: 1,
      seq,
      metadata: {},
    });
    const missingCursor = cacheSource === 'missing-cursor';
    const cached = {
      messages: [3, 4, 5, 6, 7, 8].map(makeMessage),
      hasMore: !missingCursor,
      oldestSeq: missingCursor ? null : 3,
    };
    const expectedRange = [3, 5, 6, 7, 8, 9, 10, 11];
    const serverMessages = (missingCursor ? expectedRange : [1, 2, ...expectedRange]).map(makeMessage);
    const network = deferred();
    const hydration = deferred();
    const requests = [];
    const realMessageCache = require('../src/lib/chat-message-cache.ts');
    realMessageCache.clearCachedMessages(conversationId);
    if (cacheSource !== 'hydration') realMessageCache.writeCachedMessages(conversationId, cached);

    const fetchMessagesPage = async (_, options) => {
      requests.push({ fromSeq: options.fromSeq ?? null, limit: options.limit ?? null });
      await network.promise;
      const messages = options.fromSeq === undefined
        ? serverMessages.slice(-options.limit)
        : serverMessages.filter(message => message.seq >= options.fromSeq);
      return { messages, hasMore: messages.length < serverMessages.length, oldestSeq: messages[0].seq };
    };

    const runtime = createHookRuntime(
      reactMock => requireFreshWithMocks('../src/hooks/chat/useMessagePaging.ts', {
        react: reactMock,
        '@/lib/chat-stream-client': { fetchMessagesPage },
        '@/lib/chat-message-cache': {
          ...realMessageCache,
          hydrateCachedMessages: async id => {
            await hydration.promise;
            realMessageCache.writeCachedMessages(id, cached);
            return realMessageCache.getCachedMessagesSnapshot(id);
          },
        },
      }).useMessagePaging,
      () => ({ activeConvId: conversationId, pageSize: 3 }),
    );

    try {
      runtime.render();
      if (cacheSource === 'hydration') {
        assert.deepEqual(requests, [{ fromSeq: null, limit: 3 }]);
        assert.equal(runtime.current.initialMessagesLoading, true);
        hydration.resolve();
      }
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(runtime.current.visibleMessages.map(message => message.seq), [3, 4, 5, 6, 7, 8]);
      const initialScroll = runtime.current.scrollSignal;
      assert.equal(initialScroll.kind, 'initial-load');

      network.resolve();
      await new Promise(resolve => setImmediate(resolve));

      assert.deepEqual(runtime.current.visibleMessages.map(message => message.seq), expectedRange);
      assert.deepEqual(runtime.current.scrollSignal, initialScroll);
      assert.deepEqual(requests, [
        ...(cacheSource === 'hydration' ? [{ fromSeq: null, limit: 3 }] : []),
        { fromSeq: 3, limit: null },
      ]);
    } finally {
      runtime.cleanup();
      network.resolve();
      realMessageCache.clearCachedMessages(conversationId);
      global.document = originalDocument;
    }
  });
}
