const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { setTimeout: sleep } = require('node:timers/promises');
const React = require('react');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];
const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;

// Fake ResizeObserver that lets tests deterministically flush layout measurements
// before async scroll events arrive (matching real browser layout-before-paint timing).
const activeResizeObservers = [];
class FakeResizeObserver {
  constructor(callback) {
    this.callback = callback;
    this.targets = new Set();
    activeResizeObservers.push(this);
  }
  observe(node) {
    this.targets.add(node);
  }
  unobserve(node) {
    this.targets.delete(node);
  }
  disconnect() {
    this.targets.clear();
  }
}
global.ResizeObserver = FakeResizeObserver;
window.ResizeObserver = FakeResizeObserver;

const { act, cleanup, fireEvent, render, waitFor } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const originalLoad = Module._load;

// Height table controlled by each test so we can simulate variable-height messages and late image loads.
const heightByMessageId = new Map();
const originalGetBoundingClientRect = window.HTMLElement.prototype.getBoundingClientRect;
window.HTMLElement.prototype.getBoundingClientRect = function patchedGetBoundingClientRect() {
  if (this.hasAttribute && this.hasAttribute('data-virtual-index')) {
    const msgEl = this.querySelector('[id^="msg-"]');
    const msgId = msgEl ? msgEl.id.slice('msg-'.length) : null;
    const height = (msgId && heightByMessageId.get(msgId)) || 320;
    return {
      width: 600,
      height,
      top: 0,
      bottom: height,
      left: 0,
      right: 600,
      x: 0,
      y: 0,
      toJSON() {},
    };
  }
  return originalGetBoundingClientRect.call(this);
};

function FakeMessageBubble({ message }) {
  return React.createElement('div', { 'data-bubble-id': message.id }, message.content);
}

Module._load = function loadWithLightUiMocks(request, parent, isMain) {
  if (request === '@/lib/i18n-context') return { useTranslation: () => ({ t: key => key }) };
  if (request === '@/lib/image-blob-cache') return { warmImageBlobs() {} };
  if (request === './MessageBubble') return { __esModule: true, default: FakeMessageBubble };
  return originalLoad.call(this, request, parent, isMain);
};

let ChatMessageList;
let useChatScrollController;
let shouldAdjustVirtualItemScroll;
try {
  ChatMessageList = require(path.join(root, 'src/components/chat/ChatMessageList.tsx')).default;
  ({
    useChatScrollController,
    shouldAdjustVirtualItemScroll,
  } = require(path.join(root, 'src/hooks/chat/useChatScrollController.ts')));
} finally {
  Module._load = originalLoad;
}
const { _resetIOSDetectionForTests } = require('@tanstack/react-virtual');
const { useConversationRuntime } = require('../src/hooks/chat/useConversationRuntime.ts');
const { useMessagePaging } = require('../src/hooks/chat/useMessagePaging.ts');
const { cacheMessagesResponse, getCachedMessagesSnapshot } = require('../src/lib/chat-message-cache.ts');

const CHARACTER = { id: 'char-1', name: 'Alice', avatar_url: null };
const EMPTY_MAP = new Map();
const EMPTY_SET = new Set();
const NOOP = () => {};

function makeMessages(start, count, convId = 'conv-1') {
  return Array.from({ length: count }, (_, idx) => {
    const num = start + idx;
    const id = `m-${num}`;
    heightByMessageId.set(id, 300 + (num % 3) * 90); // 300, 390, 480px (well above 120px estimate)
    return {
      id,
      conversation_id: convId,
      role: num % 2 === 0 ? 'assistant' : 'user',
      content: `message ${num}`,
      created_at: `2026-08-01T00:${String(Math.floor(num / 60)).padStart(2, '0')}:${String(num % 60).padStart(2, '0')}.000Z`,
      token_count: 10,
      seq: num,
      metadata: {},
    };
  });
}

function parseTranslateY(el) {
  const match = /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(el.style.transform || '');
  return match ? Number(match[1]) : 0;
}

function flushResizeObservers(scroller, predicate) {
  act(() => {
    for (const ro of activeResizeObservers) {
      const entries = [...ro.targets]
        .filter(el => el !== scroller && el.isConnected && (!predicate || predicate(el)))
        .map(target => ({ target }));
      if (entries.length) ro.callback(entries);
    }
  });
}

function findInnerContainer(scroller) {
  return [...scroller.children].find(el => el.style && el.style.position === 'relative') || null;
}

function getRowVisualTop(scroller, msgId) {
  const msgEl = scroller.querySelector(`#msg-${msgId}`);
  if (!msgEl) return null;
  const rowEl = msgEl.closest('[data-virtual-index]');
  const innerEl = findInnerContainer(scroller);
  if (!rowEl || !innerEl) return null;
  return innerEl.offsetTop + parseTranslateY(rowEl) - scroller.scrollTop;
}

function putMessageAtViewportTop(scroller, messageId, clippedHeight) {
  const visualTop = getRowVisualTop(scroller, messageId);
  assert.notEqual(visualTop, null, 'the anchor must be rendered before scrolling');
  act(() => {
    scroller.scrollTop += visualTop + clippedHeight;
    scroller.dispatchEvent(new window.Event('scroll'));
  });
  flushResizeObservers(scroller);
  assert.equal(getRowVisualTop(scroller, messageId), -clippedHeight);
}

function createChatListHarness({ initialMessages, hasOlderMessages = true, pagingConversationId }) {
  activeResizeObservers.length = 0;
  let scrollContainer = null;
  let cancelOlderPage;
  let headerOffsetTop = hasOlderMessages ? 77 : 17;

  function patchLayout(scroller, hasOlder) {
    headerOffsetTop = hasOlder ? 77 : 17;
    if (!scroller) return;
    if (!scroller._scrollPatched) {
      scroller._scrollPatched = true;
      Object.defineProperty(scroller, 'offsetHeight', { configurable: true, value: 800 });
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 800 });
      Object.defineProperty(scroller, 'offsetWidth', { configurable: true, value: 600 });
      Object.defineProperty(scroller, 'scrollHeight', {
        configurable: true,
        get: () => {
          const inner = findInnerContainer(scroller);
          const innerHeight = inner ? parseFloat(inner.style.height || '0') : 0;
          return headerOffsetTop + innerHeight;
        },
      });
      let currentTop = 0;
      Object.defineProperty(scroller, 'scrollTop', {
        configurable: true,
        get: () => currentTop,
        set: value => {
          const max = Math.max(0, scroller.scrollHeight - 800);
          currentTop = Math.max(0, Math.min(max, Number(value) || 0));
        },
      });
      scroller.scrollTo = arg => {
        const top = typeof arg === 'object' ? arg.top : arg;
        if (typeof top === 'number') scroller.scrollTop = top;
      };
    }
    const inner = findInnerContainer(scroller);
    if (inner && !inner._offsetPatched) {
      inner._offsetPatched = true;
      Object.defineProperty(inner, 'offsetTop', {
        configurable: true,
        get: () => headerOffsetTop,
      });
    }
  }

  function Wrapper({ messages, hasOlder, controller, loadingOlderMessages = false }) {
    const localScrollContainerRef = React.useRef(null);
    const scrollContainerRef = controller?.scrollContainerRef ?? localScrollContainerRef;
    const messagesEndRef = React.useRef(null);
    const topSentinelRef = React.useRef(null);

    React.useLayoutEffect(() => {
      scrollContainer = scrollContainerRef.current;
      patchLayout(scrollContainerRef.current, hasOlder);
    });

    // Ensure layout & row heights are patched before ChatMessageList's own ref/layout measurement
    const setScrollRef = React.useCallback(node => {
      scrollContainerRef.current = node;
      scrollContainer = node;
      patchLayout(node, hasOlder);
    }, [hasOlder]);

    // Proxy RefObject so ChatMessageList attaches our patched DOM element immediately on mount
    const proxyRef = React.useMemo(() => ({
      get current() {
        return scrollContainerRef.current;
      },
      set current(node) {
        setScrollRef(node);
      },
    }), [setScrollRef]);

    return React.createElement(ChatMessageList, {
      visibleMessages: messages,
      showTimestamps: false,
      renderMarkdown: false,
      character: CHARACTER,
      versionInfoByMessageId: EMPTY_MAP,
      history: {
        hasOlderMessages: hasOlder,
        loadingOlderMessages,
        onLoadOlder: controller?.loadOlderFromScroll ?? NOOP,
      },
      streaming: {
        isStreamingHere: false,
        hiddenMessageId: null,
        streamingTargetId: null,
        streamingInsertAfterUserId: null,
      },
      scroll: {
        messagesEndRef: controller?.messagesEndRef ?? messagesEndRef,
        topSentinelRef: controller?.topSentinelRef ?? topSentinelRef,
        scrollContainerRef: proxyRef,
        highlightedId: null,
        activeScrollTargetId: null,
        searchHighlight: null,
      },
      actions: {
        onEdit: NOOP,
        onDelete: NOOP,
        onRegenerate: NOOP,
        onRegenerateFromHere: NOOP,
        onSwitchVersion: NOOP,
        onDeleteWebSearch: NOOP,
      },
      images: {
        onGenerateImage: NOOP,
        generatingImageMessageIds: EMPTY_SET,
        onDeleteImage: NOOP,
        onEditImagePrompt: NOOP,
        onSetPrimaryImage: NOOP,
      },
    });
  }

  function PagedWrapper() {
    const { loadingOlder } = useConversationRuntime(pagingConversationId);
    const paging = useMessagePaging({ activeConvId: pagingConversationId, pageSize: 60 });
    const controller = useChatScrollController({
      activeConvId: pagingConversationId,
      messages: paging.messages,
      visibleMessages: paging.visibleMessages,
      streamingText: '',
      streamingTargetId: null,
      streamingConvId: null,
      loadOlderMessages: paging.loadOlderMessages,
    });
    cancelOlderPage = () => paging.cancelConversationPaging(pagingConversationId);
    return React.createElement(Wrapper, {
      messages: paging.visibleMessages,
      hasOlder: paging.hasOlderMessages,
      loadingOlderMessages: loadingOlder,
      controller,
    });
  }

  let view;
  act(() => {
    view = render(pagingConversationId
      ? React.createElement(PagedWrapper)
      : React.createElement(Wrapper, { messages: initialMessages, hasOlder: hasOlderMessages }));
  });
  // Trigger initial ResizeObserver on scrollContainer so virtualizer knows viewport height = 800
  act(() => {
    for (const ro of activeResizeObservers) {
      if (ro.targets.has(scrollContainer)) {
        ro.callback([{ target: scrollContainer, borderBoxSize: [{ inlineSize: 600, blockSize: 800 }] }]);
      }
    }
  });
  flushResizeObservers(scrollContainer);

  return {
    get scroller() {
      return scrollContainer;
    },
    cancelOlderPage: () => cancelOlderPage(),
    update(messages, hasOlder) {
      headerOffsetTop = hasOlder ? 77 : 17;
      act(() => {
        view.rerender(React.createElement(Wrapper, { messages, hasOlder }));
      });
      patchLayout(scrollContainer, hasOlder);
    },
  };
}

test('prepending older messages while paused at top preserves anchor visual position with 0px drift', () => {
  const initial = makeMessages(61, 60);
  const older = makeMessages(1, 60);
  try {
    const harness = createChatListHarness({ initialMessages: initial, hasOlderMessages: true });
    const { scroller } = harness;

    act(() => {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new window.Event('scroll'));
    });
    flushResizeObservers(scroller);

    const visualTopBefore = getRowVisualTop(scroller, 'm-61');
    assert.notEqual(visualTopBefore, null, 'm-61 must be rendered before prepend');

    harness.update([...older, ...initial], true);
    // Simulate ResizeObserver firing right after layout (before async scroll event)
    flushResizeObservers(scroller);
    act(() => { scroller.dispatchEvent(new window.Event('scroll')); });
    flushResizeObservers(scroller);

    const visualTopAfter = getRowVisualTop(scroller, 'm-61');
    assert.notEqual(visualTopAfter, null, 'm-61 must remain rendered in viewport instead of jumping 30+ messages back');
    assert.equal(visualTopAfter, visualTopBefore, 'm-61 must stay at the exact same pixel offset after prepend');
  } finally {
    cleanup();
  }
});

test('prepending older messages while actively scrolling near top (scrollTop=10) does not snap back to m-1', () => {
  const initial = makeMessages(61, 60);
  const older = makeMessages(1, 60);
  try {
    const harness = createChatListHarness({ initialMessages: initial, hasOlderMessages: true });
    const { scroller } = harness;

    // Simulate active upward scroll leaving scrollTop=10 (isScrolling=true)
    act(() => {
      scroller.scrollTop = 100;
      scroller.dispatchEvent(new window.Event('scroll'));
      scroller.scrollTop = 10;
      scroller.dispatchEvent(new window.Event('scroll'));
    });
    flushResizeObservers(scroller);

    const visualTopBefore = getRowVisualTop(scroller, 'm-61');
    assert.notEqual(visualTopBefore, null);

    harness.update([...older, ...initial], true);
    // ResizeObserver runs BEFORE the async scroll event for the prepend offset
    flushResizeObservers(scroller);
    act(() => { scroller.dispatchEvent(new window.Event('scroll')); });
    flushResizeObservers(scroller);

    const visualTopAfter = getRowVisualTop(scroller, 'm-61');
    assert.notEqual(visualTopAfter, null, 'm-61 must remain in viewport and never snap back to m-1');
    assert.equal(visualTopAfter, visualTopBefore, 'm-61 visual top must stay unchanged after active-scroll prepend');
  } finally {
    cleanup();
  }
});

test('consecutive upward page loads stay anchored even when the oldest page removes the load-older button', () => {
  const page3 = makeMessages(121, 60);
  const page2 = makeMessages(61, 60);
  const page1 = makeMessages(1, 30);
  try {
    const harness = createChatListHarness({ initialMessages: page3, hasOlderMessages: true });
    const { scroller } = harness;

    // First prepend: 121..180 -> 61..180 (button stays)
    act(() => {
      scroller.scrollTop = 20;
      scroller.dispatchEvent(new window.Event('scroll'));
    });
    flushResizeObservers(scroller);
    const topM121Before = getRowVisualTop(scroller, 'm-121');
    assert.notEqual(topM121Before, null);

    let current = [...page2, ...page3];
    harness.update(current, true);
    flushResizeObservers(scroller);
    act(() => { scroller.dispatchEvent(new window.Event('scroll')); });
    flushResizeObservers(scroller);
    assert.equal(getRowVisualTop(scroller, 'm-121'), topM121Before);

    // Scroll up to top of page2 (m-61) and load oldest page1 (hasOlderMessages flips true -> false)
    act(() => {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new window.Event('scroll'));
    });
    flushResizeObservers(scroller);
    const topM61Before = getRowVisualTop(scroller, 'm-61');
    assert.notEqual(topM61Before, null);

    current = [...page1, ...current];
    harness.update(current, false);
    flushResizeObservers(scroller);
    act(() => { scroller.dispatchEvent(new window.Event('scroll')); });
    flushResizeObservers(scroller);
    assert.equal(
      getRowVisualTop(scroller, 'm-61'),
      topM61Before,
      'disappearing load-older button on oldest page must be compensated so m-61 stays still',
    );
  } finally {
    cleanup();
  }
});

test('late image growth in an already-measured row strictly above viewport stays anchored while scrolling up', () => {
  const initial = makeMessages(61, 60);
  const older = makeMessages(1, 60);
  try {
    const harness = createChatListHarness({ initialMessages: initial, hasOlderMessages: true });
    const { scroller } = harness;

    act(() => {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new window.Event('scroll'));
    });
    flushResizeObservers(scroller);

    harness.update([...older, ...initial], true);
    flushResizeObservers(scroller);
    act(() => { scroller.dispatchEvent(new window.Event('scroll')); });
    flushResizeObservers(scroller);

    const visualTopBeforeScroll = getRowVisualTop(scroller, 'm-61');
    assert.notEqual(visualTopBeforeScroll, null);

    // Scroll UP slightly (scrollDirection = 'backward'), then an overscan row strictly above viewport (m-55) grows +220px
    act(() => {
      scroller.scrollTop = scroller.scrollTop - 40;
      scroller.dispatchEvent(new window.Event('scroll'));
    });
    heightByMessageId.set('m-55', (heightByMessageId.get('m-55') || 300) + 220);
    flushResizeObservers(scroller, el => Boolean(el.querySelector('#msg-m-55')));

    const visualTopAfter = getRowVisualTop(scroller, 'm-61');
    assert.equal(
      visualTopAfter,
      visualTopBeforeScroll + 40,
      'late height growth above viewport during backward scroll must not push current messages downward',
    );
  } finally {
    cleanup();
  }
});

test('late image growth in a partly visible row does not move it while scrolling up', () => {
  const messages = makeMessages(1, 60);
  try {
    const { scroller } = createChatListHarness({ initialMessages: messages });
    act(() => {
      scroller.scrollTop = 600;
      scroller.dispatchEvent(new window.Event('scroll'));
      scroller.scrollTop = 410;
      scroller.dispatchEvent(new window.Event('scroll'));
    });
    flushResizeObservers(scroller);

    const previousTop = getRowVisualTop(scroller, 'm-1');
    const previousHeight = heightByMessageId.get('m-1');
    assert.ok(previousTop < 0 && previousTop + previousHeight > 0, 'm-1 must cross the viewport top');

    heightByMessageId.set('m-1', previousHeight + 300);
    flushResizeObservers(scroller, el => Boolean(el.querySelector('#msg-m-1')));
    assert.equal(getRowVisualTop(scroller, 'm-1'), previousTop);
  } finally {
    cleanup();
  }
});

test('deleting the viewport anchor and earlier messages preserves the visible successor position', () => {
  const messages = makeMessages(1, 60);
  try {
    const harness = createChatListHarness({ initialMessages: messages });
    const { scroller } = harness;
    putMessageAtViewportTop(scroller, 'm-10', 20);
    const before = getRowVisualTop(scroller, 'm-11');
    assert.equal(before, 370);

    harness.update(messages.filter(message => message.seq === 1 || message.seq > 10), true);
    assert.equal(getRowVisualTop(scroller, 'm-11'), before, 'restore the anchor before the next scroll event');
    flushResizeObservers(scroller);
    act(() => scroller.dispatchEvent(new window.Event('scroll')));
    assert.equal(getRowVisualTop(scroller, 'm-11'), before);
  } finally {
    cleanup();
  }
});

test('deleting beyond the rendered rows brings the first surviving successor into view', () => {
  const messages = makeMessages(1, 60);
  try {
    const harness = createChatListHarness({ initialMessages: messages });
    const { scroller } = harness;
    putMessageAtViewportTop(scroller, 'm-10', 20);
    assert.equal(getRowVisualTop(scroller, 'm-26'), null);

    harness.update(messages.filter(message => message.seq === 1 || message.seq >= 26), true);
    const restoredTop = getRowVisualTop(scroller, 'm-26');
    assert.ok(restoredTop !== null && restoredTop >= 0 && restoredTop < scroller.clientHeight);
    flushResizeObservers(scroller);
    act(() => scroller.dispatchEvent(new window.Event('scroll')));
    assert.equal(getRowVisualTop(scroller, 'm-26'), restoredTop);
  } finally {
    cleanup();
  }
});

test('deleting through the end of the list keeps the nearest surviving predecessor visible', () => {
  const messages = makeMessages(1, 60);
  try {
    const harness = createChatListHarness({ initialMessages: messages });
    const { scroller } = harness;
    putMessageAtViewportTop(scroller, 'm-10', 20);

    harness.update(messages.slice(0, 9), true);
    flushResizeObservers(scroller);
    act(() => scroller.dispatchEvent(new window.Event('scroll')));
    assert.equal(scroller.scrollTop, scroller.scrollHeight - scroller.clientHeight);
    const predecessorTop = getRowVisualTop(scroller, 'm-9');
    assert.ok(predecessorTop !== null && predecessorTop >= 0 && predecessorTop < scroller.clientHeight);
  } finally {
    cleanup();
  }
});

test('deleting all messages leaves the list empty and clears its previous layout', () => {
  const messages = makeMessages(1, 60);
  try {
    const harness = createChatListHarness({ initialMessages: messages });
    const { scroller } = harness;
    putMessageAtViewportTop(scroller, 'm-10', 20);

    harness.update([], false);
    assert.equal(scroller.querySelectorAll('[data-virtual-index]').length, 0);
    act(() => {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new window.Event('scroll'));
    });
    harness.update(messages.slice(10), false);
    flushResizeObservers(scroller);
    assert.equal(getRowVisualTop(scroller, 'm-11'), 17);
  } finally {
    cleanup();
  }
});

test('switching to a shorter conversation with shared IDs does not restore a deleted anchor', () => {
  const messages = makeMessages(1, 60, 'conv-parent');
  try {
    const harness = createChatListHarness({ initialMessages: messages });
    const { scroller } = harness;
    putMessageAtViewportTop(scroller, 'm-10', 20);
    const previousOffset = scroller.scrollTop;

    const childMessages = messages.filter(message => message.seq === 1 || message.seq > 10)
      .map(message => ({ ...message, conversation_id: 'conv-child' }));
    harness.update(childMessages, true);
    assert.equal(scroller.scrollTop, previousOffset);
  } finally {
    cleanup();
  }
});

test('top sentinel gets a fresh observation after a target jump leaves it visible', () => {
  const observations = [];
  const originalIO = global.IntersectionObserver;
  const originalRaf = global.requestAnimationFrame;
  const originalCancel = global.cancelAnimationFrame;
  global.IntersectionObserver = class FakeIntersectionObserver {
    constructor(callback, options) {
      this.callback = callback;
      this.root = options.root;
    }
    observe() {
      observations.push(this);
    }
    disconnect() {}
  };
  const rafQueue = [];
  global.requestAnimationFrame = cb => {
    rafQueue.push(cb);
    return rafQueue.length;
  };
  global.cancelAnimationFrame = () => {};

  let loadOlderCalls = 0;
  let controller;
  function Probe() {
    controller = useChatScrollController({
      visibleMessages: [{ id: 'm-target' }],
      messages: [{ id: 'm-target' }],
      activeConvId: 'conv-1',
      streamingText: '',
      streamingTargetId: null,
      streamingConvId: null,
      loadOlderMessages: () => { loadOlderCalls += 1; },
    });
    return React.createElement(
      'div',
      { ref: controller.scrollContainerRef },
      React.createElement('div', { ref: controller.topSentinelRef }),
      React.createElement('div', { id: 'msg-m-target' }),
      React.createElement('div', { ref: controller.messagesEndRef }),
    );
  }

  try {
    act(() => { render(React.createElement(Probe)); });
    act(() => { controller.markTargetForScroll('m-target', 'img-1'); });

    // Target jump lands at index 0 -> topSentinel enters view while target positioning is still active
    const pendingObservation = observations.at(-1);
    assert.equal(pendingObservation.root, controller.scrollContainerRef.current);
    act(() => { pendingObservation.callback([{ isIntersecting: true }]); });
    assert.equal(loadOlderCalls, 0, 'top sentinel must not trigger loadOlderMessages while target jump is pending');

    // Once target positioning settles (interrupted by user wheel), top sentinel works normally again
    act(() => {
      controller.scrollContainerRef.current.dispatchEvent(new window.Event('wheel'));
    });
    while (rafQueue.length > 0) {
      const cb = rafQueue.shift();
      act(() => cb(0));
    }
    const settledObservation = observations.at(-1);
    assert.notEqual(
      settledObservation,
      pendingObservation,
      'a sentinel that stayed visible has no new threshold crossing and must be observed again',
    );
    act(() => { settledObservation.callback([{ isIntersecting: true }]); });
    assert.equal(loadOlderCalls, 1);
  } finally {
    cleanup();
    global.IntersectionObserver = originalIO;
    global.requestAnimationFrame = originalRaf;
    global.cancelAnimationFrame = originalCancel;
  }
});

test('same-conversation target jump clears pending initial-bottom scroll once target settles', () => {
  const originalRaf = global.requestAnimationFrame;
  const originalCancel = global.cancelAnimationFrame;
  let nextId = 1;
  const pendingRaf = new Map();
  global.requestAnimationFrame = cb => {
    const id = nextId++;
    pendingRaf.set(id, cb);
    return id;
  };
  global.cancelAnimationFrame = id => pendingRaf.delete(id);
  const flushFrame = () => {
    const entries = [...pendingRaf.entries()];
    pendingRaf.clear();
    for (const [, cb] of entries) cb(0);
  };

  const scrollCalls = [];
  let controller;
  function Probe() {
    controller = useChatScrollController({
      visibleMessages: [{ id: 'm-target' }],
      messages: [{ id: 'm-target' }],
      activeConvId: 'conv-1',
      streamingText: '',
      streamingTargetId: null,
      streamingConvId: null,
      loadOlderMessages: NOOP,
    });
    return React.createElement(
      'div',
      { ref: controller.scrollContainerRef },
      React.createElement('div', {
        id: 'msg-m-target',
        ref: node => {
          if (node) {
            node.getBoundingClientRect = () => ({ top: 100 });
            node.scrollIntoView = opts => scrollCalls.push({ node: 'target', opts });
          }
        },
      }),
      React.createElement('div', {
        ref: node => {
          controller.messagesEndRef.current = node;
          if (node) node.scrollIntoView = opts => scrollCalls.push({ node: 'end', opts });
        },
      }),
    );
  }

  try {
    act(() => { render(React.createElement(Probe)); });
    act(() => {
      controller.markScrollToBottomOnLoad();
      controller.markTargetForScroll('m-target');
    });

    for (let i = 0; i < 30 && controller.activeScrollTargetId !== null; i += 1) {
      act(() => flushFrame());
    }
    assert.equal(controller.activeScrollTargetId, null, 'target should settle');
    act(() => flushFrame());
    assert.equal(
      scrollCalls.filter(c => c.node === 'end').length,
      0,
      'settled target jump must not be yanked back to the bottom by an unfinished initial-load scroll',
    );
  } finally {
    cleanup();
    global.requestAnimationFrame = originalRaf;
    global.cancelAnimationFrame = originalCancel;
  }
});

test('末条重生成只在原先贴底且没有主动上翻时跟随新建议', t => {
  const frames = [];
  t.mock.method(global, 'requestAnimationFrame', callback => frames.push(callback));
  const messages = [{ id: 'tail' }];
  let controller;
  function Probe({ quickReplyMessageId }) {
    controller = useChatScrollController({
      visibleMessages: messages, messages, activeConvId: 'conv-a', quickReplyMessageId,
      streamingText: '', streamingTargetId: null, streamingConvId: null, loadOlderMessages: NOOP,
    });
    return React.createElement('div', { ref: controller.scrollContainerRef },
      React.createElement('div', { ref: controller.messagesEndRef }));
  }
  t.after(() => cleanup());
  const view = render(React.createElement(Probe));
  const scroller = controller.scrollContainerRef.current;
  let height = 1200;
  let top = 0;
  Object.defineProperties(scroller, {
    scrollHeight: { get: () => height },
    clientHeight: { value: 800 },
    scrollTop: { get: () => top, set: value => { top = Math.min(value, height - 800); } },
  });
  const scroll = t.mock.fn();
  controller.messagesEndRef.current.scrollIntoView = scroll;
  for (const scenario of ['away', 'wheel', 'keyboard', 'bottom']) {
    view.rerender(React.createElement(Probe));
    scroller.scrollTop = scenario === 'away' ? 0 : 400;
    controller.watchRegeneratedReplies('tail');
    if (scenario === 'wheel') fireEvent.wheel(scroller, { deltaY: -200 });
    if (scenario === 'keyboard') {
      fireEvent.keyDown(scroller, { key: 'PageUp' });
      scroller.scrollTop = 0;
      fireEvent.scroll(scroller);
    }
    view.rerender(React.createElement(Probe, { quickReplyMessageId: 'tail' }));
    while (frames.length) act(() => frames.shift()(0));
    assert.equal(scroll.mock.callCount(), scenario === 'bottom' ? 1 : 0, scenario);
  }
  flushResizeObservers(scroller);
  height += 400;
  flushResizeObservers(scroller);
  assert.equal(scroller.scrollTop, 800, '图片在建议上方加载后仍然贴底');
  fireEvent.wheel(scroller, { deltaY: -200 });
  scroller.scrollTop = 600;
  height += 400;
  flushResizeObservers(scroller);
  assert.equal(scroller.scrollTop, 600, '用户上翻之后不再追随图片高度');
});

for (const scrolledUp of [false, true]) {
  test(`滚动事件先看到内容长高时${scrolledUp ? '，用户已上翻则不补滚' : '仍补滚到底'}`, t => {
    let controller;
    const messages = [{ id: 'tail' }];
    function Probe() {
      controller = useChatScrollController({
        visibleMessages: messages, messages, activeConvId: 'conv-a', quickReplyMessageId: 'tail',
        streamingText: '', streamingTargetId: null, streamingConvId: null, loadOlderMessages: NOOP,
      });
      return React.createElement('div', { ref: controller.scrollContainerRef },
        React.createElement('div', { ref: controller.messagesEndRef }));
    }
    t.after(() => cleanup());
    render(React.createElement(Probe));
    const scroller = controller.scrollContainerRef.current;
    let height = 1200;
    let top = 400;
    Object.defineProperties(scroller, {
      scrollHeight: { get: () => height },
      clientHeight: { value: 800 },
      scrollTop: { get: () => top, set: value => { top = Math.min(value, height - 800); } },
    });
    flushResizeObservers(scroller);
    // 末条消息多出一行操作按钮：滚动监听里列表已重排，observer 随后才通知
    height += 42;
    if (scrolledUp) scroller.scrollTop = 300;
    fireEvent.scroll(scroller);
    flushResizeObservers(scroller);
    assert.equal(scroller.scrollTop, scrolledUp ? 300 : 442);
  });
}

for (const scrolledUp of [false, true]) {
  test(`滚底途中重新生成${scrolledUp ? '，用户已上翻则不跟随' : '仍跟随新建议'}`, t => {
    const frames = [];
    t.mock.method(global, 'requestAnimationFrame', callback => frames.push(callback));
    const flushFrames = () => { while (frames.length) act(() => frames.shift()(0)); };
    let controller;
    function Probe({ messages, quickReplyMessageId }) {
      controller = useChatScrollController({
        visibleMessages: messages, messages, activeConvId: 'conv-a', quickReplyMessageId,
        streamingText: '', streamingTargetId: null, streamingConvId: null, loadOlderMessages: NOOP,
      });
      return React.createElement('div', { ref: controller.scrollContainerRef },
        React.createElement('div', { ref: controller.messagesEndRef }));
    }
    t.after(() => cleanup());
    const before = [{ id: 'question' }];
    const after = [...before, { id: 'tail' }];
    const view = render(React.createElement(Probe, { messages: before }));
    const scroller = controller.scrollContainerRef.current;
    let height = 1200;
    let top = 400;
    Object.defineProperties(scroller, {
      scrollHeight: { get: () => height },
      clientHeight: { value: 800 },
      scrollTop: { get: () => top, set: value => { top = Math.min(value, height - 800); } },
    });
    fireEvent.scroll(scroller);
    const scroll = t.mock.fn();
    controller.messagesEndRef.current.scrollIntoView = scroll;

    height += 100;
    view.rerender(React.createElement(Probe, { messages: after }));
    flushFrames();
    assert.equal(scroll.mock.callCount(), 1, '新回复触发一次滚底');
    // 平滑滚动刚走一点，建议又把底部顶远，离底 250，超过 180 的阈值
    height += 160;
    scroller.scrollTop = 410;
    fireEvent.scroll(scroller);
    if (scrolledUp) {
      scroller.scrollTop = 380;
      fireEvent.scroll(scroller);
    }
    controller.watchRegeneratedReplies('tail');
    view.rerender(React.createElement(Probe, { messages: after, quickReplyMessageId: 'tail' }));
    flushFrames();
    assert.equal(scroll.mock.callCount(), scrolledUp ? 1 : 2);
  });
}

test('switching to another cached conversation does not trigger false tail-append smooth scroll to bottom', () => {
  const originalRaf = global.requestAnimationFrame;
  const originalCancel = global.cancelAnimationFrame;
  const rafQueue = [];
  global.requestAnimationFrame = cb => {
    rafQueue.push(cb);
    return rafQueue.length;
  };
  global.cancelAnimationFrame = () => {};

  const scrollCalls = [];
  let controller;
  function Probe({ activeConvId, messages }) {
    controller = useChatScrollController({
      visibleMessages: messages,
      messages,
      activeConvId,
      streamingText: '',
      streamingTargetId: null,
      streamingConvId: null,
      loadOlderMessages: NOOP,
    });
    return React.createElement(
      'div',
      { ref: controller.scrollContainerRef },
      React.createElement('div', {
        ref: node => {
          controller.messagesEndRef.current = node;
          if (node) node.scrollIntoView = opts => scrollCalls.push({ node: 'end', opts });
        },
      }),
    );
  }

  try {
    let view;
    act(() => {
      view = render(React.createElement(Probe, { activeConvId: 'conv-a', messages: [{ id: 'a-1' }] }));
    });
    // Switch to conv-b which already has cached messages (tail id b-1 was not in conv-a)
    act(() => {
      view.rerender(React.createElement(Probe, { activeConvId: 'conv-b', messages: [{ id: 'b-1' }] }));
    });
    while (rafQueue.length > 0) {
      const cb = rafQueue.shift();
      act(() => cb(0));
    }
    assert.equal(
      scrollCalls.length,
      0,
      'cross-conversation switch must not misclassify cached messages as a tail append',
    );
  } finally {
    cleanup();
    global.requestAnimationFrame = originalRaf;
    global.cancelAnimationFrame = originalCancel;
  }
});

test('chained parent-to-child conversation switch sharing message IDs does not falsely anchor scroll offset', () => {
  const parentMessages = makeMessages(1, 20, 'conv-parent');
  const childMessages = [
    ...makeMessages(1, 20, 'conv-child'), // inherited parent IDs scoped to conv-child
    ...makeMessages(21, 5, 'conv-child'),
  ];
  // Simulate parent viewing m-10 at scrollTop=0 (e.g. only m-10..m-20 loaded) then switching to child with m-1..m-25
  const parentSlice = parentMessages.slice(9); // m-10..m-20
  try {
    const harness = createChatListHarness({ initialMessages: parentSlice, hasOlderMessages: true });
    const { scroller } = harness;
    act(() => {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new window.Event('scroll'));
    });
    flushResizeObservers(scroller);

    // Switch conversation to conv-child which contains the same message id 'm-10' at index 9
    harness.update(childMessages, false);
    flushResizeObservers(scroller);
    assert.equal(
      scroller.scrollTop,
      0,
      'switching across chained conversations must not trigger prepend scroll anchoring for shared parent IDs',
    );
  } finally {
    cleanup();
  }
});

test('shouldAdjustVirtualItemScroll compensates first-measure above fold and strictly-above re-measures only', () => {
  // First measure: any item starting above viewport top adjusts; starting at/below does not
  assert.equal(shouldAdjustVirtualItemScroll(100, 400, 300, true), true);
  assert.equal(shouldAdjustVirtualItemScroll(300, 600, 300, true), false);
  // Re-measure (e.g. late image load): strictly above viewport adjusts even during upward scroll,
  // while spanning the viewport top (e.g. growing bubble) or below viewport does not
  assert.equal(shouldAdjustVirtualItemScroll(100, 300, 300, false), true);
  assert.equal(shouldAdjustVirtualItemScroll(100, 450, 300, false), false);
  assert.equal(shouldAdjustVirtualItemScroll(350, 600, 300, false), false);
});

for (const { releaseEvent, startOffset, atOldest, cancel } of [
  { releaseEvent: 'touchend', startOffset: 0, atOldest: false },
  { releaseEvent: 'touchcancel', startOffset: 10, atOldest: true },
  { releaseEvent: 'touchend', startOffset: 10, atOldest: false, cancel: true },
]) {
  const name = cancel ? 'aborted while waiting' : `${releaseEvent} at ${startOffset}px`;
  test(`iOS older page keeps the visible anchor through scroll settlement (${name})`, async () => {
    const originalUa = navigator.userAgent;
    const originalFetch = global.fetch;
    const originalObserver = global.IntersectionObserver;
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    });
    _resetIOSDetectionForTests();
    global.IntersectionObserver = class {
      observe() {}
      disconnect() {}
    };
    const convId = `ios-${releaseEvent}-${startOffset}`;
    const initial = makeMessages(61, 60, convId);
    const older = makeMessages(1, 60, convId);
    const initialPage = { messages: initial, oldestSeq: 61, hasMore: true };
    cacheMessagesResponse(convId, initialPage);
    let pageSignal;
    global.fetch = async (input, options) => {
      const url = new URL(input, document.baseURI);
      if (url.searchParams.get('before_seq') !== '61') return Response.json(initialPage);
      pageSignal = options.signal;
      return Response.json({ messages: older, oldestSeq: 1, hasMore: !atOldest });
    };

    try {
      const harness = createChatListHarness({ pagingConversationId: convId });
      await act(async () => {});
      const { scroller } = harness;
      act(() => {
        scroller.scrollTop = startOffset;
        scroller.dispatchEvent(new window.Event('scroll'));
        scroller.dispatchEvent(new window.Event('touchstart'));
      });
      flushResizeObservers(scroller);
      const before = getRowVisualTop(scroller, 'm-61');
      assert.notEqual(before, null);

      await act(async () => { fireEvent.click(scroller.querySelector('button')); });
      assert.ok(pageSignal, 'pagination is requested before the gesture ends');
      assert.equal(scroller.querySelector('button').disabled, true);
      assert.equal(getCachedMessagesSnapshot(convId).oldestSeq, 61, 'the returned page must wait while touched');
      assert.equal(getRowVisualTop(scroller, 'm-61'), before);

      if (cancel) {
        await act(async () => { harness.cancelOlderPage(); });
        assert.equal(pageSignal.aborted, true);
        assert.equal(scroller.querySelector('button').disabled, false);
      }
      act(() => {
        const release = new window.Event(releaseEvent);
        // touches also includes fingers on controls outside the chat scroller.
        Object.defineProperty(release, 'touches', { value: [{ target: document.body }] });
        scroller.dispatchEvent(release);
        scroller.dispatchEvent(new window.Event('scroll'));
        assert.equal(getCachedMessagesSnapshot(convId).oldestSeq, 61, 'scroll settling still precedes insertion');
      });

      if (cancel) {
        await act(async () => { await sleep(180); });
        assert.equal(getCachedMessagesSnapshot(convId).oldestSeq, 61, 'a canceled response cannot publish older rows');
      } else {
        await waitFor(() => assert.equal(getCachedMessagesSnapshot(convId).oldestSeq, 1));
      }
      flushResizeObservers(scroller);
      act(() => scroller.dispatchEvent(new window.Event('scroll')));
      flushResizeObservers(scroller);
      assert.equal(getRowVisualTop(scroller, 'm-61'), before);
      assert.equal(Boolean(scroller.querySelector('button')), !atOldest);
    } finally {
      cleanup();
      global.fetch = originalFetch;
      global.IntersectionObserver = originalObserver;
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUa });
      _resetIOSDetectionForTests();
    }
  });
}

test.after(async () => {
  window.HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
  await cleanupReactDomTestEnvironment(restoreDom);
});
