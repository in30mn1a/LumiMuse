const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
const React = require('react');
const { act, cleanup, render, waitFor } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;
const originalFetch = global.fetch;
const originalIntersectionObserver = global.IntersectionObserver;
const originalResizeObserver = global.ResizeObserver;

global.IntersectionObserver = class IntersectionObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
};

global.ResizeObserver = class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
};

if (typeof window !== 'undefined' && window.Element && !window.Element.prototype.scrollIntoView) {
  window.Element.prototype.scrollIntoView = () => {};
}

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
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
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

const noop = () => {};
const translate = key => key;
const renderCounts = {
  ChatView: 0,
  ChatHeader: 0,
  ChatToolbar: 0,
  ChatInput: 0,
  ChatModals: 0,
  MessageBubble: 0,
};

let latestInputProps = null;
let latestStreamingBubbleProps = null;

const mocks = {
  '@/lib/i18n-context': { useTranslation: () => ({ t: translate }) },
  '@/components/ui/icons': new Proxy({}, { get: () => () => React.createElement('span') }),
  '@/components/ui/Toast': { useToast: () => ({ showToast: noop }) },
  '@/components/ui/ConfirmModal': { __esModule: true, default: () => null },
  '@/lib/token-counter-client': { estimateClientTokens: () => 1 },
  '@/lib/character-image-list-cache': { loadCharacterImageList: async () => [] },
  '@/lib/image-blob-cache': { forgetImageBlobs: async () => {}, warmImageBlobs: () => {} },
  '@/hooks/chat/useChatImageGeneration': {
    useChatImageGeneration: () => ({
      handleGenerateImage: noop,
      maybeAutoGenerateImageFromMessages: noop,
      generatingImageMessageIds: new Set(),
      handleDeleteImage: noop,
      handleEditImagePrompt: noop,
      handleSetPrimaryImage: noop,
      abortImageRequestsForConversation: noop,
    }),
  },
  '@tanstack/react-virtual': {
    useVirtualizer: () => ({
      getVirtualItems: () => [],
      getTotalSize: () => 0,
      measureElement: noop,
      scrollToIndex: noop,
      scrollToOffset: noop,
      scrollOffset: 0,
      scrollAdjustments: 0,
      itemSizeCache: new Map(),
      measurementsCache: [],
      options: {},
    }),
  },
  'next/dynamic': { __esModule: true, default: () => () => null },
  'next/link': { __esModule: true, default: ({ children, ...props }) => React.createElement('a', props, children) },
  './ImageManagerModal': { __esModule: true, default: () => null },
  './ConversationListPanels': { ConversationDrawer: () => null },
  './MessageBubble': {
    __esModule: true,
    default: props => {
      renderCounts.MessageBubble += 1;
      latestStreamingBubbleProps = props;
      return React.createElement('div', { 'data-testid': 'streaming-bubble' }, props.message.content);
    },
  },
  './ChatHeader': {
    __esModule: true,
    default: React.memo(props => {
      renderCounts.ChatHeader += 1;
      return React.createElement('header', null, props.status);
    }),
  },
  './ChatToolbar': {
    __esModule: true,
    default: React.memo(() => {
      renderCounts.ChatToolbar += 1;
      return React.createElement('div', { 'data-testid': 'chat-toolbar' });
    }),
  },
  './ChatInput': {
    __esModule: true,
    default: props => {
      renderCounts.ChatInput += 1;
      latestInputProps = props;
      return null;
    },
  },
  './ChatModals': {
    __esModule: true,
    default: props => {
      renderCounts.ChatModals += 1;
      return React.createElement(React.Fragment, null, props.children);
    },
  },
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
  return originalLoad.call(this, request, parent, isMain);
};

const ChatView = require(path.join(root, 'src/components/chat/ChatView.tsx')).default;
const { chatRuntimeStore } = require(path.join(root, 'src/lib/chat-runtime-store.ts'));
const { useChatScrollController } = require(path.join(root, 'src/hooks/chat/useChatScrollController.ts'));
const { clearCachedMessages } = require(path.join(root, 'src/lib/chat-message-cache.ts'));
const { clearCharacterContext } = require(path.join(root, 'src/lib/character-context-cache.ts'));

function json(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function resetCounters() {
  for (const key of Object.keys(renderCounts)) renderCounts[key] = 0;
  latestInputProps = null;
  latestStreamingBubbleProps = null;
}

test.beforeEach(() => {
  resetCounters();
  chatRuntimeStore.reset();
  clearCachedMessages();
  clearCharacterContext();
});

test.afterEach(() => {
  cleanup();
  chatRuntimeStore.reset();
  clearCachedMessages();
  clearCharacterContext();
  global.fetch = originalFetch;
});

test.after(() => {
  Module._load = originalLoad;
  Module._resolveFilename = originalResolveFilename;
  global.IntersectionObserver = originalIntersectionObserver;
  global.ResizeObserver = originalResizeObserver;
  delete global.IS_REACT_ACT_ENVIRONMENT;
  restoreDom();
});

test('flushing 60 streamingText frames causes zero re-renders on ChatView, ChatHeader, ChatToolbar, ChatInput, and ChatModals', async () => {
  const character = {
    id: 'char-1',
    name: 'Alice',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
  const conversation = {
    id: 'conv-1',
    character_id: 'char-1',
    title: 'Streaming Chat',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };

  global.fetch = async url => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/settings') return json({ model: 'gpt-test' });
    if (u.pathname === '/api/conversations') return json([conversation]);
    if (u.pathname === '/api/memories' || u.pathname === '/api/messages') return json([]);
    throw new Error(`Unexpected fetch ${url}`);
  };

  function InstrumentedChatView(props) {
    renderCounts.ChatView += 1;
    return ChatView(props);
  }

  render(React.createElement(InstrumentedChatView, { character, conversationId: 'conv-1' }));

  await waitFor(() => {
    assert.equal(chatRuntimeStore.getActiveContext().convId, 'conv-1');
    assert.equal(latestInputProps?.currentModel, 'gpt-test');
  });

  const originalRaf = global.requestAnimationFrame;
  const originalCancelRaf = global.cancelAnimationFrame;
  let nextRafId = 1;
  const rafQueue = new Map();
  global.requestAnimationFrame = cb => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  global.cancelAnimationFrame = id => {
    rafQueue.delete(id);
  };
  const flushRaf = () => {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) cb();
  };

  try {
    let token;
    act(() => {
      ({ token } = chatRuntimeStore.beginStream('conv-1'));
    });

    assert.equal(latestStreamingBubbleProps?.isLoading, true, 'streaming bubble starts in loading state before first token');

    const beforeStream = { ...renderCounts };

    for (let frame = 1; frame <= 60; frame += 1) {
      act(() => {
        const text = frame === 60
          ? `Hello frame ${frame} [IMG]sunny meadow[/IMG]`
          : `Hello frame ${frame}`;
        chatRuntimeStore.scheduleStreamingText('conv-1', text, token);
        flushRaf();
      });
    }

    const deltas = {
      ChatView: renderCounts.ChatView - beforeStream.ChatView,
      ChatHeader: renderCounts.ChatHeader - beforeStream.ChatHeader,
      ChatToolbar: renderCounts.ChatToolbar - beforeStream.ChatToolbar,
      ChatInput: renderCounts.ChatInput - beforeStream.ChatInput,
      ChatModals: renderCounts.ChatModals - beforeStream.ChatModals,
      MessageBubble: renderCounts.MessageBubble - beforeStream.MessageBubble,
    };

    assert.equal(deltas.ChatView, 0, 'ChatView must not re-render on streamingText frames');
    assert.equal(deltas.ChatHeader, 0, 'ChatHeader must not re-render on streamingText frames');
    assert.equal(deltas.ChatToolbar, 0, 'ChatToolbar must not re-render on streamingText frames');
    assert.equal(deltas.ChatInput, 0, 'ChatInput must not re-render on streamingText frames');
    assert.equal(deltas.ChatModals, 0, 'ChatModals must not re-render on streamingText frames');
    assert.equal(deltas.MessageBubble, 60, 'StreamingMessageBubble must update on every streamed frame');

    assert.equal(latestStreamingBubbleProps?.isLoading, false, 'isLoading turns false once tokens arrive');
    assert.equal(
      latestStreamingBubbleProps?.message.content,
      'Hello frame 60',
      'StreamingMessageBubble must strip inline image prompts locally',
    );

    // Unrelated ChatView state changes must still keep memoized ChatHeader and ChatToolbar idle
    const beforeModalToggle = { ...renderCounts };
    act(() => {
      latestInputProps.onOpenPills();
    });
    assert.equal(renderCounts.ChatView - beforeModalToggle.ChatView, 1, 'opening pills modal re-renders ChatView');
    assert.equal(renderCounts.ChatHeader - beforeModalToggle.ChatHeader, 0, 'ChatHeader React.memo must hold across unrelated ChatView state changes');
    assert.equal(renderCounts.ChatToolbar - beforeModalToggle.ChatToolbar, 0, 'ChatToolbar React.memo must hold across unrelated ChatView state changes');

    act(() => {
      chatRuntimeStore.finishStream('conv-1', { token });
    });
  } finally {
    global.requestAnimationFrame = originalRaf;
    global.cancelAnimationFrame = originalCancelRaf;
    cleanup();
  }
});

test('useChatScrollController follows streamingText channel frames without re-rendering its host component', () => {
  const originalRaf = global.requestAnimationFrame;
  const originalCancelRaf = global.cancelAnimationFrame;
  let nextRafId = 1;
  const rafQueue = new Map();
  global.requestAnimationFrame = cb => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  global.cancelAnimationFrame = id => {
    rafQueue.delete(id);
  };
  const flushRaf = () => {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) cb();
  };

  let hostRenders = 0;
  let controller = null;
  const emptyMessages = [];

  function ScrollHost() {
    hostRenders += 1;
    controller = useChatScrollController({
      visibleMessages: emptyMessages,
      messages: emptyMessages,
      activeConvId: 'conv-scroll',
      streamingTargetId: null,
      streamingInsertAfterUserId: null,
      streamingConvId: 'conv-scroll',
      loadOlderMessages: noop,
    });
    return React.createElement('div', { ref: controller.scrollContainerRef });
  }

  try {
    render(React.createElement(ScrollHost));
    const scroller = controller.scrollContainerRef.current;
    const metrics = { clientHeight: 400, scrollHeight: 1000, scrollTop: 590 };
    Object.defineProperties(scroller, {
      clientHeight: { get: () => metrics.clientHeight, configurable: true },
      scrollHeight: { get: () => metrics.scrollHeight, configurable: true },
      scrollTop: {
        get: () => metrics.scrollTop,
        set: value => { metrics.scrollTop = value; },
        configurable: true,
      },
    });

    const { token } = chatRuntimeStore.beginStream('conv-scroll');
    const rendersBeforeStream = hostRenders;

    metrics.scrollHeight = 1120;
    chatRuntimeStore.scheduleStreamingText('conv-scroll', 'first token', token);
    flushRaf(); // flushes chatRuntimeStore pending text -> schedules scroll follow RAF
    flushRaf(); // flushes scroll follow RAF

    assert.equal(hostRenders, rendersBeforeStream, 'scroll controller host must not re-render on streamingText frames');
    assert.equal(metrics.scrollTop, 1120, 'scroll controller must follow to the new scrollHeight');

    // User scrolled far away from bottom -> must not yank scrollTop back to bottom
    metrics.scrollTop = 100;
    metrics.scrollHeight = 1300;
    chatRuntimeStore.scheduleStreamingText('conv-scroll', 'second token', token);
    flushRaf();
    flushRaf();
    assert.equal(metrics.scrollTop, 100, 'scroll controller must respect near-bottom guard');

    chatRuntimeStore.finishStream('conv-scroll', { token });
  } finally {
    global.requestAnimationFrame = originalRaf;
    global.cancelAnimationFrame = originalCancelRaf;
  }
});
