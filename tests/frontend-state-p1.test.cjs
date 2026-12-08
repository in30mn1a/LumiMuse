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

function loadTypeScript(module, filename) {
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
}

require.extensions['.ts'] = loadTypeScript;
require.extensions['.tsx'] = loadTypeScript;

function readProjectFile(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function sourceBlock(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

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

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createHookRuntime(hookFactory, optionsFactory) {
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
        const value = typeof nextValue === 'function' ? nextValue(previousValue) : nextValue;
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
    unmount() {
      for (const entry of externalStores) {
        entry?.unsubscribe?.();
      }
      externalStores.length = 0;
      for (const effect of effects) {
        effect?.cleanup?.();
      }
    },
  };
}

function createDelayedStateHookRuntime(hookFactory, optionsFactory) {
  const stateValues = [];
  const refValues = [];
  const queuedStateUpdates = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;
  let currentResult;

  const reactMock = {
    useCallback: callback => callback,
    useEffect: (callback) => {
      const index = effectCursor;
      effectCursor += 1;
      if (!queuedStateUpdates.some(update => update.type === 'effect' && update.index === index)) {
        queuedStateUpdates.push({ type: 'effect', index, callback });
      }
    },
    useLayoutEffect: callback => {
      callback();
    },
    useMemo: factory => factory(),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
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
        queuedStateUpdates.push({ type: 'state', index, nextValue });
      };
      return [stateValues[index], setState];
    },
  };

  const hook = hookFactory(reactMock);

  function render() {
    stateCursor = 0;
    refCursor = 0;
    effectCursor = 0;
    currentResult = hook(optionsFactory());
    return currentResult;
  }

  function flushStateUpdates() {
    while (queuedStateUpdates.length > 0) {
      const update = queuedStateUpdates.shift();
      if (update.type !== 'state') continue;
      stateValues[update.index] = typeof update.nextValue === 'function'
        ? update.nextValue(stateValues[update.index])
        : update.nextValue;
    }
    render();
  }

  return {
    get current() {
      return currentResult;
    },
    flushStateUpdates,
    render,
  };
}

function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

// 架构契约测试：当前 Node runner 没有 React DOM / Next page render infra，
// 所以这里只固定 Settings 初始化 effect 的依赖边界；不是完整的语言切换行为覆盖。
test('architecture contract: settings and auth initialization stay isolated from translation-driven memory panel reloads', () => {
  const source = readProjectFile('src/app/settings/page.tsx');
  const authHook = readProjectFile('src/hooks/settings/useSettingsAuth.ts');
  const settingsLoadBlock = sourceBlock(
    source,
    'const loadInitialSettingsAndAuth = useCallback',
    'const loadMemoryPanelState = useCallback',
  );

  assert.match(settingsLoadBlock, /useCallback\(\(\) => \{/);
  assert.match(settingsLoadBlock, /fetch\('\/api\/settings'\)/);
  assert.match(source, /useSettingsAuth\(\{/);
  assert.match(authHook, /fetch\('\/api\/auth'\)/);
  assert.doesNotMatch(
    settingsLoadBlock,
    /\],\s*\[[^\]]*\bt\b[^\]]*\]\);/,
    'the one-time settings/auth load must not depend on t, or language changes can overwrite unsaved edits',
  );
  assert.match(
    settingsLoadBlock,
    /\},\s*\[\s*applyServerSettings,\s*showToast\s*\]\);/,
    'first load should still run once and keep a stable visible error callback dependency',
  );

  assert.match(source, /useEffect\(\(\) => \{\s*loadInitialSettingsAndAuth\(\);\s*\}, \[loadInitialSettingsAndAuth\]\);/);
});

test('global error page is a client component with a reset action', () => {
  const source = readProjectFile('src/app/global-error.tsx');

  assert.match(source, /^'use client';/);
  assert.match(source, /export default function GlobalError\(/);
  assert.match(source, /reset: \(\) => void/);
  assert.match(source, /onClick=\{reset\}/);
});

test('ErrorBoundary returns children, fallback, and reset behavior through the real class contract', () => {
  class MockComponent {
    constructor(props) {
      this.props = props;
      this.state = {};
    }

    setState(nextState) {
      const patch = typeof nextState === 'function' ? nextState(this.state, this.props) : nextState;
      this.state = { ...this.state, ...patch };
    }
  }

  const { default: ErrorBoundary } = requireFreshWithMocks('../src/components/ui/ErrorBoundary.tsx', {
    react: { Component: MockComponent },
    'react/jsx-runtime': {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
    },
    '@/lib/i18n-context': { useTranslation: () => ({ t: key => key }) },
  });

  const boundary = new ErrorBoundary({ children: 'usable subtree', fallback: 'local fallback' });
  assert.equal(boundary.render(), 'usable subtree');

  const error = new Error('render failed');
  boundary.state = ErrorBoundary.getDerivedStateFromError(error);
  assert.equal(boundary.render(), 'local fallback');

  boundary.handleReset();
  assert.deepEqual(boundary.state, { hasError: false, error: null });
  assert.equal(boundary.render(), 'usable subtree');
});

test('conversation loader exposes refresh errors while preserving current state', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => {
    throw new Error('conversation backend down');
  };

  try {
    const character = { id: 'char-a', name: 'Alice' };
    const clearMessagesRef = { current: () => {} };
    const clearStreamingTextRef = { current: () => {} };
    const runtime = createHookRuntime(
      reactMock => {
        const { useConversationLoader } = requireFreshWithMocks('../src/hooks/chat/useConversationLoader.ts', {
          react: reactMock,
        });
        return useConversationLoader;
      },
      () => ({
        character,
        conversationId: 'conv-a',
        clearMessagesRef,
        clearStreamingTextRef,
      }),
    );

    const { clearCharacterContext, writeCharacterContext } = require('../src/lib/character-context-cache.ts');
    clearCharacterContext();
    writeCharacterContext('char-a', {
      conversations: [{ id: 'conv-a', character_id: 'char-a', title: 'current' }],
      memories: [{ id: 'mem-a', character_id: 'char-a', category: 'preference', content: 'keep me' }],
    });
    runtime.render();

    await runtime.current.refreshConversationState();

    assert.equal(runtime.current.conversationLoadError, 'conversation backend down');
    assert.deepEqual(runtime.current.conversations.map(item => item.id), ['conv-a']);
    assert.deepEqual(runtime.current.memories.map(item => item.id), ['mem-a']);
    runtime.unmount();
    clearCharacterContext();
  } finally {
    global.fetch = originalFetch;
  }
});

test('conversation loader rejects a failed memories response without replacing usable state', async () => {
  const originalFetch = global.fetch;
  global.fetch = async input => {
    const url = new URL(String(input), 'http://test.local');
    if (url.pathname === '/api/conversations') {
      return jsonResponse([{ id: 'conv-new', character_id: 'char-a', title: 'new' }], {
        headers: { 'X-Has-More': 'false' },
      });
    }
    if (url.pathname === '/api/memories') {
      return jsonResponse({ error: 'memory backend denied the request' }, { status: 500 });
    }
    throw new Error(`unexpected fetch: ${input}`);
  };

  try {
    const character = { id: 'char-a', name: 'Alice' };
    const clearMessagesRef = { current: () => {} };
    const clearStreamingTextRef = { current: () => {} };
    const runtime = createHookRuntime(
      reactMock => {
        const { useConversationLoader } = requireFreshWithMocks('../src/hooks/chat/useConversationLoader.ts', {
          react: reactMock,
        });
        return useConversationLoader;
      },
      () => ({
        character,
        conversationId: 'conv-old',
        clearMessagesRef,
        clearStreamingTextRef,
      }),
    );

    const { clearCharacterContext, writeCharacterContext } = require('../src/lib/character-context-cache.ts');
    clearCharacterContext();
    writeCharacterContext('char-a', {
      conversations: [{ id: 'conv-old', character_id: 'char-a', title: 'current' }],
      memories: [{ id: 'mem-old', character_id: 'char-a', category: 'preference', content: 'keep me' }],
    });
    runtime.render();

    await runtime.current.refreshConversationState();

    assert.equal(runtime.current.conversationLoadError, 'memory backend denied the request');
    assert.deepEqual(runtime.current.conversations.map(item => item.id), ['conv-old']);
    assert.deepEqual(runtime.current.memories.map(item => item.id), ['mem-old']);
    runtime.unmount();
    clearCharacterContext();
  } finally {
    global.fetch = originalFetch;
  }
});

test('memory task polling keeps old memories and reports a failed refresh', async () => {
  const originalFetch = global.fetch;
  const toasts = [];
  let memories = [{ id: 'mem-old', character_id: 'char-a', category: 'preference', content: 'keep me' }];

  global.fetch = async input => {
    const url = new URL(String(input), 'http://test.local');
    if (url.pathname === '/api/memory-tasks') {
      return jsonResponse({ status: 'done', mergeCount: 0, updatedAt: '2026-07-11T00:00:00.000Z' });
    }
    if (url.pathname === '/api/memories') {
      return jsonResponse({ error: 'memory refresh failed' }, { status: 500 });
    }
    throw new Error(`unexpected fetch: ${input}`);
  };

  try {
    const runtime = createHookRuntime(
      reactMock => {
        const { useMemoryTaskPolling } = requireFreshWithMocks('../src/hooks/chat/useMemoryTaskPolling.ts', {
          react: reactMock,
          '@/lib/chat-stream-client': { fetchMessagesPage: async () => ({ unextractedCount: 0, totalTokens: 0 }) },
        });
        return useMemoryTaskPolling;
      },
      () => ({
        activeConvIdRef: { current: 'conv-a' },
        characterRef: { current: { id: 'char-a', name: 'Alice' } },
        setMemories: next => {
          memories = typeof next === 'function' ? next(memories) : next;
        },
        showToast: (message, type) => toasts.push({ message, type }),
        t: key => key,
        updateServerCounts: () => {},
      }),
    );

    runtime.render();
    await runtime.current.pollMemoryTask('conv-a');

    assert.deepEqual(memories.map(item => item.id), ['mem-old']);
    assert.deepEqual(toasts, [{ message: 'common.loadFailed: memory refresh failed', type: 'error' }]);
    runtime.unmount();
  } finally {
    global.fetch = originalFetch;
  }
});

test('memory task polling owns abort controllers per conversation and cleans them all up', async () => {
  const originalFetch = global.fetch;
  const requests = [];
  const activeConvIdRef = { current: 'conv-a' };

  global.fetch = (input, init = {}) => {
    const url = new URL(String(input), 'http://test.local');
    assert.equal(url.pathname, '/api/memory-tasks');
    const deferred = createDeferred();
    const request = {
      convId: url.searchParams.get('conversation_id'),
      signal: init.signal,
      deferred,
    };
    requests.push(request);
    init.signal?.addEventListener('abort', () => {
      deferred.reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
    return deferred.promise;
  };

  try {
    const runtime = createHookRuntime(
      reactMock => {
        const { useMemoryTaskPolling } = requireFreshWithMocks('../src/hooks/chat/useMemoryTaskPolling.ts', {
          react: reactMock,
          '@/lib/chat-stream-client': { fetchMessagesPage: async () => ({ unextractedCount: 0, totalTokens: 0 }) },
        });
        return useMemoryTaskPolling;
      },
      () => ({
        activeConvIdRef,
        characterRef: { current: { id: 'char-a', name: 'Alice' } },
        setMemories: () => {},
        showToast: () => {},
        t: key => key,
        updateServerCounts: () => {},
      }),
    );

    runtime.render();
    const firstA = runtime.current.pollMemoryTask('conv-a');
    const pollB = runtime.current.pollMemoryTask('conv-b');

    assert.equal(requests.length, 2);
    assert.equal(requests[0].convId, 'conv-a');
    assert.equal(requests[0].signal.aborted, false, 'starting B must not cancel A');
    assert.equal(requests[1].convId, 'conv-b');
    assert.equal(requests[1].signal.aborted, false);

    const replacementA = runtime.current.pollMemoryTask('conv-a');
    assert.equal(requests.length, 3);
    assert.equal(requests[0].signal.aborted, true, 'restarting A must cancel the old A poll');
    assert.equal(requests[1].signal.aborted, false, 'restarting A must leave B running');
    assert.equal(requests[2].signal.aborted, false);

    runtime.unmount();
    assert.equal(requests[1].signal.aborted, true, 'unmount must cancel B');
    assert.equal(requests[2].signal.aborted, true, 'unmount must cancel replacement A');

    await Promise.all([firstA, pollB, replacementA]);
  } finally {
    global.fetch = originalFetch;
  }
});

test('memory task polling keeps extract status per conversation so switching away never leaves it stuck', async () => {
  const originalFetch = global.fetch;
  const pending = new Map();
  const activeConvIdRef = { current: 'conv-a' };

  global.fetch = input => {
    const url = new URL(String(input), 'http://test.local');
    assert.equal(url.pathname, '/api/memory-tasks', `unexpected fetch: ${input}`);
    const deferred = createDeferred();
    pending.set(url.searchParams.get('conversation_id'), deferred);
    return deferred.promise;
  };

  try {
    const runtime = createHookRuntime(
      reactMock => {
        const { useMemoryTaskPolling } = requireFreshWithMocks('../src/hooks/chat/useMemoryTaskPolling.ts', {
          react: reactMock,
          '@/lib/chat-stream-client': { fetchMessagesPage: async () => ({ unextractedCount: 0, totalTokens: 0 }) },
        });
        return useMemoryTaskPolling;
      },
      () => ({
        activeConvId: activeConvIdRef.current,
        activeConvIdRef,
        characterRef: { current: { id: 'char-a', name: 'Alice' } },
        setMemories: () => {},
        showToast: () => {},
        t: key => key,
        updateServerCounts: () => {},
      }),
    );

    runtime.render();
    const pollA = runtime.current.pollMemoryTask('conv-a');
    assert.equal(runtime.current.memoryExtractStatus, 'extracting');

    // 切到 B：A 的提取中状态不得带过来，否则 B 的手动提取按钮会被禁用
    activeConvIdRef.current = 'conv-b';
    runtime.render();
    assert.equal(runtime.current.memoryExtractStatus, 'idle');

    const pollB = runtime.current.pollMemoryTask('conv-b');
    assert.equal(runtime.current.memoryExtractStatus, 'extracting');

    // A 在后台完成：B 仍显示自己的状态，切回 A 能看到 A 的完成结果
    pending.get('conv-a').resolve(jsonResponse({ status: 'done', mergeCount: 0, updatedAt: '2026-11-29T00:00:00.000Z' }));
    await pollA;
    assert.equal(runtime.current.memoryExtractStatus, 'extracting');
    activeConvIdRef.current = 'conv-a';
    runtime.render();
    assert.equal(runtime.current.memoryExtractStatus, 'done');

    pending.get('conv-b').resolve(jsonResponse({ status: 'done', mergeCount: 0, updatedAt: '2026-11-29T00:00:01.000Z' }));
    await pollB;
    activeConvIdRef.current = 'conv-b';
    runtime.render();
    assert.equal(runtime.current.memoryExtractStatus, 'done');
    runtime.unmount();
  } finally {
    global.fetch = originalFetch;
  }
});

test('memory task polling consumes non-abort failures and exposes an error toast', async () => {
  const originalFetch = global.fetch;
  const toasts = [];
  const activeConvIdRef = { current: 'conv-a' };
  global.fetch = async () => {
    activeConvIdRef.current = 'conv-b';
    throw new Error('poll transport failed');
  };

  try {
    const runtime = createHookRuntime(
      reactMock => {
        const { useMemoryTaskPolling } = requireFreshWithMocks('../src/hooks/chat/useMemoryTaskPolling.ts', {
          react: reactMock,
          '@/lib/chat-stream-client': { fetchMessagesPage: async () => ({ unextractedCount: 0, totalTokens: 0 }) },
        });
        return useMemoryTaskPolling;
      },
      () => ({
        activeConvIdRef,
        characterRef: { current: { id: 'char-a', name: 'Alice' } },
        setMemories: () => {},
        showToast: (message, type) => toasts.push({ message, type }),
        t: key => key,
        updateServerCounts: () => {},
      }),
    );

    runtime.render();
    await assert.doesNotReject(runtime.current.pollMemoryTask('conv-a'));
    assert.deepEqual(toasts, [{ message: 'common.loadFailed: poll transport failed', type: 'error' }]);
    runtime.unmount();
  } finally {
    global.fetch = originalFetch;
  }
});

test('ChatView renders conversation loader errors inline without clearing usable chat state', () => {
  const source = readProjectFile('src/components/chat/ChatView.tsx');

  assert.match(source, /conversationLoadError/);
  assert.match(source, /chat\.conversationLoadFailed/);
  assert.match(source, /conversationLoadError &&/);
});

// 架构契约测试：确认高风险子树确实挂在局部边界下；
// ErrorBoundary 自身行为由上面的 class contract 测试覆盖。
test('architecture contract: ChatView and SettingsPage wrap high-risk subtrees with local error boundaries', () => {
  const chatView = readProjectFile('src/components/chat/ChatView.tsx');
  const settingsPage = readProjectFile('src/app/settings/page.tsx');

  assert.match(chatView, /import ErrorBoundary from '@\/components\/ui\/ErrorBoundary';/);
  assert.match(
    chatView,
    /<ErrorBoundary>\s*<ChatMessageList[\s\S]*?\/>\s*<\/ErrorBoundary>/,
    'ChatMessageList should fail locally instead of taking down the full chat shell',
  );
  assert.match(settingsPage, /import ErrorBoundary from '@\/components\/ui\/ErrorBoundary';/);
  assert.match(
    settingsPage,
    /<ErrorBoundary>\s*<ImageGenSettingsSection[\s\S]*?\/>\s*<\/ErrorBoundary>/,
    'the image generation settings panel should fail locally inside SettingsPage',
  );
});

test('SettingsPage extracts the image generation section into a focused settings component', () => {
  const settingsPage = readProjectFile('src/app/settings/page.tsx');
  const imageSection = readProjectFile('src/components/settings/ImageGenSettingsSection.tsx');

  assert.match(settingsPage, /import \{ ImageGenSettingsSection \} from '@\/components\/settings\/ImageGenSettingsSection';/);
  assert.doesNotMatch(settingsPage, /function ImageGenSettingsSection\(/);
  assert.match(imageSection, /export function ImageGenSettingsSection\(/);
  assert.match(imageSection, /DEFAULT_IMAGE_GEN_SETTINGS/);
  assert.match(imageSection, /ArtistString/);
});

test('chat streaming marks an active stream synchronously in the runtime store before React applies state updaters', () => {
  const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');
  chatRuntimeStore.reset();
  try {
    const runtime = createDelayedStateHookRuntime(
      reactMock => {
        const { useChatStreaming } = requireFreshWithMocks('../src/hooks/chat/useChatStreaming.ts', {
          react: reactMock,
        });
        return useChatStreaming;
      },
      () => ({ activeConvId: 'conv-a' }),
    );

    runtime.render();
    const { controller } = runtime.current.beginStream('conv-a');

    assert.equal(controller.signal.aborted, false);
    assert.equal(
      chatRuntimeStore.isStreaming('conv-a'),
      true,
      'duplicate-send guards read synchronous store state immediately after beginStream',
    );

    runtime.flushStateUpdates();
    assert.equal(runtime.current.activeStreams.has('conv-a'), true);
  } finally {
    chatRuntimeStore.reset();
  }
});

test('chat streaming restores the active conversation and ignores another stream finishing in the background', () => {
  const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');
  chatRuntimeStore.reset();
  let activeConvId = 'conv-a';
  let frameCallback = null;
  const originalRequestAnimationFrame = global.requestAnimationFrame;
  const originalCancelAnimationFrame = global.cancelAnimationFrame;
  global.requestAnimationFrame = callback => {
    frameCallback = callback;
    return 1;
  };
  global.cancelAnimationFrame = () => {
    frameCallback = null;
  };

  try {
    const runtime = createHookRuntime(
      reactMock => {
        const { useChatStreaming } = requireFreshWithMocks('../src/hooks/chat/useChatStreaming.ts', {
          react: reactMock,
        });
        return useChatStreaming;
      },
      () => ({ activeConvId }),
    );

    runtime.render();
    runtime.current.beginStream('conv-a');
    const scheduleFromAStart = runtime.current.scheduleStreamingText;
    const finishFromAStart = runtime.current.finishStream;
    scheduleFromAStart('conv-a', 'partial A');
    frameCallback();
    assert.equal(runtime.current.streamingText, 'partial A');

    activeConvId = 'conv-b';
    runtime.render();
    runtime.current.beginStream('conv-b');
    runtime.current.scheduleStreamingText('conv-b', 'partial B');
    frameCallback();
    assert.equal(runtime.current.streamingText, 'partial B');

    scheduleFromAStart('conv-a', 'continued A from old callback');
    frameCallback?.();
    assert.equal(runtime.current.streamingText, 'partial B', 'an old A callback must not overwrite visible B text');

    activeConvId = 'conv-a';
    runtime.render();
    assert.equal(runtime.current.streamingText, 'continued A from old callback');

    runtime.current.scheduleStreamingText('conv-a', 'continued A');
    frameCallback();
    assert.equal(runtime.current.streamingText, 'continued A');

    runtime.current.finishStream('conv-b');
    assert.equal(runtime.current.streamingText, 'continued A');
    assert.equal(runtime.current.isLoading, true);
    assert.equal(runtime.current.activeStreams.has('conv-a'), true);

    finishFromAStart('conv-a');
    assert.equal(runtime.current.streamingText, '');

    runtime.current.beginStream('conv-a');
    assert.equal(runtime.current.streamingText, '', 'finished streams must not retain their old buffer');
    runtime.unmount();
  } finally {
    chatRuntimeStore.reset();
    global.requestAnimationFrame = originalRequestAnimationFrame;
    global.cancelAnimationFrame = originalCancelAnimationFrame;
  }
});

test('chat streaming old finish callback cannot clear the newly active conversation', () => {
  const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');
  chatRuntimeStore.reset();
  let activeConvId = 'conv-a';
  let frameCallback = null;
  const originalRequestAnimationFrame = global.requestAnimationFrame;
  const originalCancelAnimationFrame = global.cancelAnimationFrame;
  global.requestAnimationFrame = callback => {
    frameCallback = callback;
    return 1;
  };
  global.cancelAnimationFrame = () => {
    frameCallback = null;
  };

  try {
    const runtime = createHookRuntime(
      reactMock => {
        const { useChatStreaming } = requireFreshWithMocks('../src/hooks/chat/useChatStreaming.ts', {
          react: reactMock,
        });
        return useChatStreaming;
      },
      () => ({ activeConvId }),
    );

    runtime.render();
    runtime.current.beginStream('conv-a');
    const finishFromAStart = runtime.current.finishStream;

    activeConvId = 'conv-b';
    runtime.render();
    runtime.current.beginStream('conv-b');
    runtime.current.scheduleStreamingText('conv-b', 'visible B');
    frameCallback();

    finishFromAStart('conv-a');
    assert.equal(runtime.current.streamingText, 'visible B');
    assert.equal(runtime.current.isLoading, true);
    assert.equal(runtime.current.activeStreams.has('conv-b'), true);
    runtime.unmount();
  } finally {
    chatRuntimeStore.reset();
    global.requestAnimationFrame = originalRequestAnimationFrame;
    global.cancelAnimationFrame = originalCancelAnimationFrame;
  }
});

test('scroll controller observes a top sentinel that appears after the first effect pass', () => {
  const observed = [];
  const originalIntersectionObserver = global.IntersectionObserver;
  const originalResizeObserver = global.ResizeObserver;
  const originalRequestAnimationFrame = global.requestAnimationFrame;
  const originalCancelAnimationFrame = global.cancelAnimationFrame;

  global.IntersectionObserver = class FakeIntersectionObserver {
    observe(node) {
      observed.push(node);
    }
    disconnect() {}
  };
  global.ResizeObserver = class FakeResizeObserver {
    observe() {}
    disconnect() {}
  };
  global.requestAnimationFrame = () => 1;
  global.cancelAnimationFrame = () => {};

  try {
    const runtime = createHookRuntime(
      reactMock => {
        const { useChatScrollController } = requireFreshWithMocks('../src/hooks/chat/useChatScrollController.ts', {
          react: reactMock,
        });
        return useChatScrollController;
      },
      () => ({
        visibleMessages: [],
        messages: [],
        activeConvId: 'conv-a',
        streamingText: '',
        streamingTargetId: null,
        streamingConvId: null,
        loadOlderMessages: () => {},
      }),
    );

    runtime.render();
    assert.equal(observed.length, 0);
    assert.equal(typeof runtime.current.topSentinelRef, 'function');

    const sentinel = {
      getBoundingClientRect: () => ({ top: 0 }),
    };
    runtime.current.topSentinelRef(sentinel);

    assert.deepEqual(observed, [sentinel]);
  } finally {
    global.IntersectionObserver = originalIntersectionObserver;
    global.ResizeObserver = originalResizeObserver;
    global.requestAnimationFrame = originalRequestAnimationFrame;
    global.cancelAnimationFrame = originalCancelAnimationFrame;
  }
});

test('chat image generation aborts on active conversation change and skips stale writes', async () => {
  const promptRequest = createDeferred();
  const messages = [{
    id: 'msg-a',
    conversation_id: 'conv-a',
    role: 'assistant',
    content: 'draw this',
    token_count: 0,
    created_at: '2026-06-07T00:00:00.000Z',
    metadata: {},
  }];
  const activeConvIdRef = { current: 'conv-a' };
  let activeConvId = 'conv-a';
  let capturedSignal = null;
  const messageWrites = [];
  const localWrites = [];
  const toasts = [];

  const originalFetch = global.fetch;
  global.fetch = async (url, init = {}) => {
    const parsedUrl = new URL(String(url), 'http://localhost');
    if (parsedUrl.pathname === '/api/image-gen/prompt') {
      capturedSignal = init.signal;
      return promptRequest.promise;
    }
    if (parsedUrl.pathname === '/api/messages/msg-a') {
      const body = JSON.parse(String(init.body));
      messageWrites.push(body);
      const metadata = body.metadata ?? { generatedImages: messageWrites[0].metadata.generatedImages.map(image => ({ ...image, status: 'failed' })) };
      return jsonResponse({ metadata });
    }
    if (parsedUrl.pathname === '/api/image-gen') {
      return jsonResponse({ url: '/generated/stale.png' });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  try {
    const runtime = createHookRuntime(
      reactMock => {
        const { useChatImageGeneration } = requireFreshWithMocks('../src/hooks/chat/useChatImageGeneration.ts', {
          react: reactMock,
        });
        return useChatImageGeneration;
      },
      () => ({
        activeConvId,
        activeConvIdRef,
        characterRef: { current: { id: 'char-a', name: 'Alice' } },
        messagesRef: { current: messages },
        updateMessagesForConversation: (conversationIdToUpdate, updater) => {
          const nextMessages = updater(messages);
          messages.splice(0, messages.length, ...nextMessages);
          localWrites.push({ conversationIdToUpdate, nextMessages });
        },
        markSkipNextScroll: () => {},
        showToast: (message, type) => toasts.push({ message, type }),
        t: key => key,
      }),
    );

    runtime.render();
    const generation = runtime.current.handleGenerateImage('msg-a');
    await new Promise(resolve => setImmediate(resolve));

    assert.ok(capturedSignal, 'image prompt fetch should receive an abort signal');
    assert.equal(capturedSignal.aborted, false);

    activeConvIdRef.current = 'conv-b';
    activeConvId = 'conv-b';
    runtime.render();

    assert.equal(capturedSignal.aborted, true, 'switching conversations should abort the in-flight image request');

    promptRequest.resolve(jsonResponse({ prompt: 'stale prompt' }));
    await generation;

    assert.equal(messageWrites.length, 2, 'cancellation must end the persisted placeholder');
    assert.ok(messageWrites[1].imageCancellation.requestToken);
    assert.equal(localWrites.length, 2);
    assert.ok(localWrites.every(write => write.conversationIdToUpdate === 'conv-a'), 'all cache writes retain the original conversation');
    assert.equal(localWrites.at(-1).nextMessages[0].metadata.generatedImages[0].status, 'failed');
    assert.deepEqual(toasts, [{ message: 'chat.imageGenStart', type: 'info' }]);
  } finally {
    global.fetch = originalFetch;
  }
});

test('chat auto image generation drops a settings-delayed stale inline callback and keeps current manual ownership', async () => {
  const settingsRequest = createDeferred();
  const messageA = {
    id: 'msg-a',
    conversation_id: 'conv-a',
    role: 'assistant',
    content: 'draw Alice',
    token_count: 0,
    created_at: '2026-06-07T00:00:00.000Z',
    metadata: { inlineImagePrompt: 'alice prompt' },
  };
  const messageB = {
    id: 'msg-b',
    conversation_id: 'conv-b',
    role: 'assistant',
    content: 'draw Bob',
    token_count: 0,
    created_at: '2026-06-07T00:01:00.000Z',
    metadata: {},
  };
  const activeConvIdRef = { current: 'conv-a' };
  const characterRef = { current: { id: 'char-a', name: 'Alice' } };
  const messagesRef = { current: [messageA] };
  let activeConvId = 'conv-a';
  const imageRequestBodies = [];
  const messageWrites = [];

  const originalFetch = global.fetch;
  global.fetch = async (url, init = {}) => {
    const parsedUrl = new URL(String(url), 'http://localhost');
    if (parsedUrl.pathname === '/api/settings') {
      return settingsRequest.promise;
    }
    if (parsedUrl.pathname.startsWith('/api/messages/')) {
      messageWrites.push(parsedUrl.pathname);
      return jsonResponse({ ok: true });
    }
    if (parsedUrl.pathname === '/api/image-gen') {
      imageRequestBodies.push(JSON.parse(String(init.body)));
      return jsonResponse({ url: '/api/files/generated/current.png' });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  try {
    const runtime = createHookRuntime(
      reactMock => {
        const { useChatImageGeneration } = requireFreshWithMocks('../src/hooks/chat/useChatImageGeneration.ts', {
          react: reactMock,
        });
        return useChatImageGeneration;
      },
      () => ({
        activeConvId,
        activeConvIdRef,
        characterRef,
        messagesRef,
        updateMessagesForConversation: (_conversationIdToUpdate, updater) => {
          messagesRef.current = updater(messagesRef.current);
        },
        markSkipNextScroll: () => {},
        showToast: () => {},
        t: key => key,
      }),
    );

    runtime.render();
    const staleAutoGeneration = runtime.current.maybeAutoGenerateImageFromMessages(
      'conv-a',
      [messageA],
      { assistantMessageId: 'msg-a' },
    );
    await new Promise(resolve => setImmediate(resolve));

    activeConvIdRef.current = 'conv-b';
    activeConvId = 'conv-b';
    characterRef.current = { id: 'char-b', name: 'Bob' };
    messagesRef.current = [messageB];
    runtime.render();

    settingsRequest.resolve(jsonResponse({
      image_gen: { enabled: true, inline_prompt: true, auto_generate: false },
    }));
    await staleAutoGeneration;

    assert.deepEqual(imageRequestBodies, [], 'stale inline callback must stop before POST /api/image-gen');
    assert.deepEqual(messageWrites, [], 'stale auto generation must not persist an image placeholder');

    const manualStarted = await runtime.current.handleGenerateImage('msg-b', 'bob manual prompt');
    assert.equal(manualStarted, true);
    assert.deepEqual(imageRequestBodies, [
      { prompt: 'bob manual prompt', character_id: 'char-b' },
    ], 'manual generation in the current conversation must retain the current character owner');
  } finally {
    global.fetch = originalFetch;
  }
});

test('chat image generation rechecks inline prompt freshness after a delayed placeholder write', async () => {
  const placeholderWrite = createDeferred();
  const messageA = {
    id: 'msg-a',
    conversation_id: 'conv-a',
    role: 'assistant',
    content: 'draw Alice',
    token_count: 0,
    created_at: '2026-06-07T00:00:00.000Z',
    metadata: { inlineImagePrompt: 'alice inline prompt' },
  };
  const activeConvIdRef = { current: 'conv-a' };
  const characterRef = { current: { id: 'char-a', name: 'Alice' } };
  let activeConvId = 'conv-a';
  const imageRequestBodies = [];

  const originalFetch = global.fetch;
  global.fetch = async (url, init = {}) => {
    const parsedUrl = new URL(String(url), 'http://localhost');
    if (parsedUrl.pathname === '/api/messages/msg-a') {
      const body = JSON.parse(init.body);
      if (body.imageCancellation) return jsonResponse({ metadata: { generatedImages: [] } });
      return placeholderWrite.promise;
    }
    if (parsedUrl.pathname === '/api/image-gen') {
      imageRequestBodies.push(JSON.parse(String(init.body)));
      return jsonResponse({ url: '/api/files/generated/stale.png' });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  try {
    const runtime = createHookRuntime(
      reactMock => {
        const { useChatImageGeneration } = requireFreshWithMocks('../src/hooks/chat/useChatImageGeneration.ts', {
          react: reactMock,
        });
        return useChatImageGeneration;
      },
      () => ({
        activeConvId,
        activeConvIdRef,
        characterRef,
        messagesRef: { current: [messageA] },
        updateMessagesForConversation: () => {},
        markSkipNextScroll: () => {},
        showToast: () => {},
        t: key => key,
      }),
    );

    runtime.render();
    const generation = runtime.current.handleGenerateImage('msg-a');
    await new Promise(resolve => setImmediate(resolve));

    activeConvIdRef.current = 'conv-b';
    activeConvId = 'conv-b';
    characterRef.current = { id: 'char-b', name: 'Bob' };
    runtime.render();

    placeholderWrite.resolve(jsonResponse({ ok: true }));
    await generation;

    assert.deepEqual(imageRequestBodies, [], 'an inline prompt must be revalidated immediately before image generation');
  } finally {
    global.fetch = originalFetch;
  }
});

test('chat image deletion waits for invalidating server-confirmed URLs before local mutation', async () => {
  const forgetRequest = createDeferred();
  const messagesRef = { current: [{
    id: 'msg-a',
    conversation_id: 'conv-a',
    role: 'assistant',
    content: 'image reply',
    token_count: 0,
    created_at: '2026-06-07T00:00:00.000Z',
    metadata: {
      generatedImages: [{
        id: 'img-a',
        url: '/api/files/generated/deleted.png',
        prompt: 'prompt',
      }],
    },
  }] };
  const invalidations = [];
  const localWrites = [];
  const originalFetch = global.fetch;
  global.fetch = async () => jsonResponse({
    id: 'msg-a',
    conversation_id: 'conv-a',
    metadata: { generatedImages: [] },
    deletedUrls: ['/api/files/generated/deleted.png'],
  });

  try {
    const runtime = createHookRuntime(
      reactMock => {
        const { useChatImageGeneration } = requireFreshWithMocks('../src/hooks/chat/useChatImageGeneration.ts', {
          react: reactMock,
          '@/lib/image-blob-cache': {
            forgetImageBlobs: urls => {
              invalidations.push([...urls]);
              return forgetRequest.promise;
            },
          },
        });
        return useChatImageGeneration;
      },
      () => ({
        activeConvId: 'conv-a',
        activeConvIdRef: { current: 'conv-a' },
        characterRef: { current: { id: 'char-a', name: 'Alice' } },
        messagesRef,
        updateMessagesForConversation: (conversationId, updater) => {
          localWrites.push({ conversationId, messages: updater(messagesRef.current) });
        },
        markSkipNextScroll: () => {},
        showToast: () => {},
        t: key => key,
      }),
    );

    runtime.render();
    const deletion = runtime.current.handleDeleteImage('msg-a', 'img-a');
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(invalidations, [['/api/files/generated/deleted.png']]);
    assert.deepEqual(localWrites, []);

    forgetRequest.resolve();
    await deletion;
    assert.equal(localWrites.length, 1);
    assert.equal(localWrites[0].conversationId, 'conv-a');
    assert.deepEqual(localWrites[0].messages[0].metadata.generatedImages, []);
  } finally {
    global.fetch = originalFetch;
  }
});

test('chat image edits send only the image keys and merge the server result into the latest state', async () => {
  const image = { id: 'img-a', url: '/api/files/generated/a.png', prompt: 'old prompt' };
  const messagesRef = { current: [{
    id: 'msg-a',
    conversation_id: 'conv-a',
    role: 'assistant',
    content: 'image reply',
    token_count: 0,
    created_at: '2026-06-07T00:00:00.000Z',
    metadata: { generatedImages: [image], last_usage: 'stale' },
  }] };
  // 请求期间别处写入的状态：服务端多了一张图，本地 metadata 的其它键也变了
  const serverImages = [{ ...image, prompt: 'new prompt' }, { id: 'img-b', url: '/api/files/generated/b.png', prompt: 'other' }];
  const latestLocal = [{ ...messagesRef.current[0], metadata: { generatedImages: [image], last_usage: 'fresh' } }];
  const requestBodies = [];
  const localWrites = [];
  const originalFetch = global.fetch;
  global.fetch = async (_url, init) => {
    requestBodies.push(JSON.parse(init.body));
    return jsonResponse({ id: 'msg-a', conversation_id: 'conv-a', metadata: { generatedImages: serverImages, last_usage: 'server' } });
  };

  try {
    const runtime = createHookRuntime(
      reactMock => requireFreshWithMocks('../src/hooks/chat/useChatImageGeneration.ts', { react: reactMock }).useChatImageGeneration,
      () => ({
        activeConvId: 'conv-a',
        activeConvIdRef: { current: 'conv-a' },
        characterRef: { current: { id: 'char-a', name: 'Alice' } },
        messagesRef,
        updateMessagesForConversation: (_conversationId, updater) => { localWrites.push(updater(latestLocal)); },
        markSkipNextScroll: () => {},
        showToast: message => { throw new Error(`unexpected toast: ${message}`); },
        t: key => key,
      }),
    );

    runtime.render();
    await runtime.current.handleEditImagePrompt('msg-a', 'img-a', 'new prompt');

    assert.deepEqual(Object.keys(requestBodies[0].metadata), ['generatedImages']);
    assert.equal(requestBodies[0].metadata.generatedImages[0].prompt, 'new prompt');
    assert.equal(localWrites.length, 1);
    assert.deepEqual(localWrites[0][0].metadata, { generatedImages: serverImages, last_usage: 'fresh' });
  } finally {
    global.fetch = originalFetch;
  }
});

test('chat image generation writes only its own image keys over the latest state instead of the start snapshot', async () => {
  const keptImage = { id: 'img-kept', url: '/api/files/generated/kept.png', prompt: 'kept' };
  const deletedImage = { id: 'img-deleted', url: '/api/files/generated/deleted.png', prompt: 'deleted' };
  const lateDeletedImage = { id: 'img-late-deleted', url: '/api/files/generated/late.png', prompt: 'late' };
  const startMessage = {
    id: 'msg-a',
    conversation_id: 'conv-a',
    role: 'assistant',
    content: 'reply v1',
    token_count: 0,
    created_at: '2026-06-07T00:00:00.000Z',
    metadata: { generatedImages: [keptImage, deletedImage, lateDeletedImage], versions: [{ content: 'reply v1' }], activeVersion: 0 },
  };
  const messagesRef = { current: [startMessage] };
  const messageBodies = [];
  const imageRequest = createDeferred();
  const originalFetch = global.fetch;
  global.fetch = async (url, init = {}) => {
    const parsedUrl = new URL(String(url), 'http://localhost');
    if (parsedUrl.pathname === '/api/messages/msg-a') {
      messageBodies.push(JSON.parse(String(init.body)));
      if (messageBodies.length === 2) {
        // 终态写入的 PUT 往返期间，主人又删了一张图（本地已应用删除）
        messagesRef.current = messagesRef.current.map(message => ({
          ...message,
          metadata: {
            ...message.metadata,
            generatedImages: message.metadata.generatedImages.filter(image => image.id !== lateDeletedImage.id),
          },
        }));
      }
      return jsonResponse({ ok: true });
    }
    if (parsedUrl.pathname === '/api/image-gen') return imageRequest.promise;
    throw new Error(`unexpected fetch: ${url}`);
  };

  try {
    const runtime = createHookRuntime(
      reactMock => requireFreshWithMocks('../src/hooks/chat/useChatImageGeneration.ts', { react: reactMock }).useChatImageGeneration,
      () => ({
        activeConvId: 'conv-a',
        activeConvIdRef: { current: 'conv-a' },
        characterRef: { current: { id: 'char-a', name: 'Alice' } },
        messagesRef,
        updateMessagesForConversation: (_conversationId, updater) => {
          messagesRef.current = updater(messagesRef.current);
        },
        markSkipNextScroll: () => {},
        showToast: () => {},
        t: key => key,
      }),
    );

    runtime.render();
    const pending = runtime.current.handleGenerateImage('msg-a', 'new prompt');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(messageBodies.length, 1, 'placeholder write happens before the image request');

    // 出图期间：主人删掉了另一张图，并重新生成了这条回复（versions/activeVersion 已在服务端与本地更新）
    messagesRef.current = messagesRef.current.map(message => ({
      ...message,
      content: 'reply v2',
      metadata: {
        ...message.metadata,
        generatedImages: message.metadata.generatedImages.filter(image => image.id !== deletedImage.id),
        versions: [{ content: 'reply v1' }, { content: 'reply v2' }],
        activeVersion: 1,
      },
    }));

    imageRequest.resolve(jsonResponse({ url: '/api/files/generated/new.png' }));
    assert.equal(await pending, true);

    for (const body of messageBodies) {
      assert.ok(
        Object.keys(body.metadata).every(key => key === 'generatedImages' || key === 'inlineImagePrompt'),
        `image writes must not send unrelated metadata keys: ${Object.keys(body.metadata).join(', ')}`,
      );
    }
    assert.equal(messageBodies.length, 2);
    const finalImages = messageBodies.at(-1).metadata.generatedImages;
    assert.equal(finalImages.filter(image => ![keptImage.id, deletedImage.id, lateDeletedImage.id].includes(image.id)).length, 1);
    assert.ok(!finalImages.some(image => image.id === deletedImage.id), 'an image deleted during generation must not be written back');
    assert.ok(finalImages.some(image => image.id === keptImage.id));
    assert.ok(finalImages.some(image => image.url === '/api/files/generated/new.png' && image.status === 'ready'));

    const localMeta = messagesRef.current[0].metadata;
    assert.equal(localMeta.activeVersion, 1, 'local metadata written elsewhere during generation must survive');
    assert.equal(localMeta.versions.length, 2);
    assert.ok(!localMeta.generatedImages.some(image => image.id === deletedImage.id));
    assert.ok(
      !localMeta.generatedImages.some(image => image.id === lateDeletedImage.id),
      'an image deleted during the final write round trip must not reappear locally',
    );
    assert.ok(localMeta.generatedImages.some(image => image.url === '/api/files/generated/new.png' && image.status === 'ready'));
  } finally {
    global.fetch = originalFetch;
  }
});

test('chat image deletion still applies the server-confirmed mutation when cache invalidation rejects', async () => {
  const messagesRef = { current: [{
    id: 'msg-a',
    conversation_id: 'conv-a',
    role: 'assistant',
    content: 'image reply',
    token_count: 0,
    created_at: '2026-06-07T00:00:00.000Z',
    metadata: {
      generatedImages: [{
        id: 'img-a',
        url: '/api/files/generated/deleted.png',
        prompt: 'prompt',
      }],
    },
  }] };
  const localWrites = [];
  const toasts = [];
  const warnings = [];
  const originalFetch = global.fetch;
  const originalConsoleWarn = console.warn;
  global.fetch = async () => jsonResponse({
    id: 'msg-a',
    conversation_id: 'conv-a',
    metadata: { generatedImages: [] },
    deletedUrls: ['/api/files/generated/deleted.png'],
  });
  console.warn = (...args) => warnings.push(args);

  try {
    const runtime = createHookRuntime(
      reactMock => {
        const { useChatImageGeneration } = requireFreshWithMocks('../src/hooks/chat/useChatImageGeneration.ts', {
          react: reactMock,
          '@/lib/image-blob-cache': {
            forgetImageBlobs: async () => { throw new Error('cache storage unavailable'); },
          },
        });
        return useChatImageGeneration;
      },
      () => ({
        activeConvId: 'conv-a',
        activeConvIdRef: { current: 'conv-a' },
        characterRef: { current: { id: 'char-a', name: 'Alice' } },
        messagesRef,
        updateMessagesForConversation: (conversationId, updater) => {
          localWrites.push({ conversationId, messages: updater(messagesRef.current) });
        },
        markSkipNextScroll: () => {},
        showToast: (message, type) => toasts.push({ message, type }),
        t: key => key,
      }),
    );

    runtime.render();
    await runtime.current.handleDeleteImage('msg-a', 'img-a');

    assert.equal(localWrites.length, 1);
    assert.deepEqual(localWrites[0].messages[0].metadata.generatedImages, []);
    assert.deepEqual(toasts, [], 'cache invalidation failure must not be presented as an image delete failure');
    assert.equal(warnings.length, 1);
  } finally {
    global.fetch = originalFetch;
    console.warn = originalConsoleWarn;
  }
});

test('chat image generation serializes the same message, keeps other messages concurrent, and clears busy state for retry', async () => {
  const imageRequests = [];
  const imageRequestBodies = [];
  const messages = ['msg-a', 'msg-b'].map((id, index) => ({
    id,
    conversation_id: 'conv-a',
    role: 'assistant',
    content: `draw ${id}`,
    token_count: 0,
    created_at: `2026-06-07T00:0${index}:00.000Z`,
    metadata: {},
  }));
  const currentMessagesRef = { current: messages };
  const messageWrites = [];

  const originalFetch = global.fetch;
  global.fetch = async (url, init = {}) => {
    const parsedUrl = new URL(String(url), 'http://localhost');
    if (parsedUrl.pathname.startsWith('/api/messages/')) {
      messageWrites.push(parsedUrl.pathname);
      return jsonResponse({ ok: true });
    }
    if (parsedUrl.pathname === '/api/image-gen') {
      const deferred = createDeferred();
      imageRequestBodies.push(JSON.parse(String(init.body)));
      imageRequests.push(deferred);
      return deferred.promise;
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  try {
    const runtime = createHookRuntime(
      reactMock => {
        const { useChatImageGeneration } = requireFreshWithMocks('../src/hooks/chat/useChatImageGeneration.ts', {
          react: reactMock,
        });
        return useChatImageGeneration;
      },
      () => ({
        activeConvId: 'conv-a',
        activeConvIdRef: { current: 'conv-a' },
        characterRef: { current: { id: 'char-a', name: 'Alice' } },
        messagesRef: currentMessagesRef,
        updateMessagesForConversation: (_conversationIdToUpdate, updater) => {
          currentMessagesRef.current = updater(currentMessagesRef.current);
        },
        markSkipNextScroll: () => {},
        showToast: () => {},
        t: key => key,
      }),
    );

    runtime.render();
    const firstA = runtime.current.handleGenerateImage('msg-a', 'prompt a');
    const duplicateA = runtime.current.handleGenerateImage('msg-a', 'prompt a duplicate');
    const firstB = runtime.current.handleGenerateImage('msg-b', 'prompt b');
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual([...runtime.current.generatingImageMessageIds].sort(), ['msg-a', 'msg-b']);
    assert.equal(imageRequests.length, 2, 'same-message duplicate must be rejected while another message may run concurrently');
    assert.deepEqual(imageRequestBodies, [
      { prompt: 'prompt a', character_id: 'char-a' },
      { prompt: 'prompt b', character_id: 'char-a' },
    ]);
    assert.equal(messageWrites.length, 2, 'only one placeholder write per message should occur');

    imageRequests[0].resolve(jsonResponse({ url: '/generated/a.png' }));
    imageRequests[1].resolve(jsonResponse({ url: '/generated/b.png' }));
    await Promise.all([firstA, duplicateA, firstB]);

    assert.deepEqual([...runtime.current.generatingImageMessageIds], []);

    const retryA = runtime.current.handleGenerateImage('msg-a', 'prompt a retry');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([...runtime.current.generatingImageMessageIds], ['msg-a']);
    assert.equal(imageRequests.length, 3, 'finally must clear the guard so the same message can retry');
    assert.deepEqual(imageRequestBodies[2], { prompt: 'prompt a retry', character_id: 'char-a' });

    imageRequests[2].resolve(jsonResponse({ url: '/generated/a-retry.png' }));
    await retryA;
    assert.deepEqual([...runtime.current.generatingImageMessageIds], []);
  } finally {
    global.fetch = originalFetch;
  }
});

test('chat image generation restores an existing image after replacement failure delay even after switching conversations', async () => {
  const messages = [{
    id: 'msg-a',
    conversation_id: 'conv-a',
    role: 'assistant',
    content: 'draw this',
    token_count: 0,
    created_at: '2026-06-07T00:00:00.000Z',
    metadata: {
      generatedImages: [{
        id: 'img-1',
        url: '/generated/old.png',
        prompt: 'old prompt',
        status: 'ready',
      }],
    },
  }];
  const currentMessagesRef = { current: messages };
  const activeConvIdRef = { current: 'conv-a' };
  let restoreTimer = null;
  let restoreDelay = null;
  const messageWrites = [];
  const localWrites = [];

  const originalFetch = global.fetch;
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (callback, delay) => {
    restoreTimer = callback;
    restoreDelay = delay;
    return 1;
  };
  global.fetch = async (url, init = {}) => {
    const parsedUrl = new URL(String(url), 'http://localhost');
    if (parsedUrl.pathname === '/api/messages/msg-a') {
      const body = JSON.parse(String(init.body));
      messageWrites.push(body);
      const metadata = body.metadata ?? { ...messages[0].metadata, generatedImages: messages[0].metadata.generatedImages.map(image =>
        image.id === body.imageCancellation.imageId && image.requestToken === body.imageCancellation.requestToken
          ? { ...image, status: 'ready', error: undefined } : image) };
      messages[0] = { ...messages[0], metadata };
      return jsonResponse({ metadata });
    }
    if (parsedUrl.pathname === '/api/image-gen') {
      return jsonResponse({ error: 'image backend down' });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  try {
    const runtime = createHookRuntime(
      reactMock => {
        const { useChatImageGeneration } = requireFreshWithMocks('../src/hooks/chat/useChatImageGeneration.ts', {
          react: reactMock,
        });
        return useChatImageGeneration;
      },
      () => ({
        activeConvId: 'conv-a',
        activeConvIdRef,
        characterRef: { current: { id: 'char-a', name: 'Alice' } },
        messagesRef: currentMessagesRef,
        updateMessagesForConversation: (conversationIdToUpdate, updater) => {
          const nextMessages = updater(messages);
          messages.splice(0, messages.length, ...nextMessages);
          localWrites.push({ conversationIdToUpdate, nextMessages });
        },
        markSkipNextScroll: () => {},
        showToast: () => {},
        t: key => key,
      }),
    );

    runtime.render();
    await runtime.current.handleGenerateImage('msg-a', 'new prompt', 'img-1');

    const failedImage = messages[0].metadata.generatedImages.find(image => image.id === 'img-1');
    assert.equal(failedImage.status, 'failed');
    assert.equal(restoreDelay, 5000);
    assert.equal(typeof restoreTimer, 'function');

    activeConvIdRef.current = 'conv-b';
    currentMessagesRef.current = [{
      id: 'msg-b',
      conversation_id: 'conv-b',
      role: 'assistant',
      content: 'new conversation',
      token_count: 0,
      created_at: '2026-06-07T00:01:00.000Z',
      metadata: {},
    }];

    const writesBeforeRestore = messageWrites.length;
    await restoreTimer();

    const restoredImage = messages[0].metadata.generatedImages.find(image => image.id === 'img-1');
    assert.ok(messageWrites.length > writesBeforeRestore);
    assert.ok(localWrites.length > 0);
    assert.equal(restoredImage.status, 'ready');
    assert.equal(restoredImage.error, undefined);
    assert.equal(restoredImage.url, '/generated/old.png');
  } finally {
    global.fetch = originalFetch;
    global.setTimeout = originalSetTimeout;
  }
});
