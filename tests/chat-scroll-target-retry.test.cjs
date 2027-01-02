const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const React = require('react');
const ts = require('typescript');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;

const { act, cleanup, render } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`]) {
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

const {
  useChatScrollController,
  useScrollTargetVirtualizer,
} = require(path.join(root, 'src/hooks/chat/useChatScrollController.ts'));
const { chatRuntimeStore } = require(path.join(root, 'src/lib/chat-runtime-store.ts'));

test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
  Module._resolveFilename = originalResolveFilename;
});

/** 手动驱动的 rAF：让「逐帧重试」在测试里可以精确推进 */
function installManualRaf() {
  const previousRaf = global.requestAnimationFrame;
  const previousCancel = global.cancelAnimationFrame;
  let nextId = 1;
  const pending = new Map();

  global.requestAnimationFrame = callback => {
    const id = nextId++;
    pending.set(id, callback);
    return id;
  };
  global.cancelAnimationFrame = id => {
    pending.delete(id);
  };

  return {
    /** 推进一帧：只执行当前排队的回调，回调新排的帧留到下次 */
    flush() {
      const callbacks = [...pending.entries()];
      pending.clear();
      for (const [, callback] of callbacks) callback(0);
    },
    pendingCount: () => pending.size,
    restore() {
      global.requestAnimationFrame = previousRaf;
      global.cancelAnimationFrame = previousCancel;
    },
  };
}

function installManualTimers() {
  const previousSetTimeout = global.setTimeout;
  const previousClearTimeout = global.clearTimeout;
  let nextId = 1;
  const callbacks = new Map();
  const cleared = new Set();

  global.setTimeout = (callback, delay) => {
    const id = nextId++;
    callbacks.set(id, { callback, delay });
    return id;
  };
  global.clearTimeout = id => {
    cleared.add(id);
  };

  return {
    entries: () => [...callbacks.entries()],
    isCleared: id => cleared.has(id),
    invoke(id) {
      callbacks.get(id)?.callback();
    },
    restore() {
      global.setTimeout = previousSetTimeout;
      global.clearTimeout = previousClearTimeout;
    },
  };
}

const items = [{ id: 'a' }, { id: 'b' }, { id: 'target' }, { id: 'd' }];

function renderProbe({ isTargetSettled, targetMessageId = 'target', syncCalls }) {
  const calls = [];
  function Probe() {
    useScrollTargetVirtualizer({
      targetMessageId,
      items,
      scrollToIndex: (index, options) => calls.push({ index, align: options.align }),
      isTargetSettled,
      syncScrollOffset: () => syncCalls?.push(calls.length),
    });
    return null;
  }
  act(() => {
    render(React.createElement(Probe));
  });
  return calls;
}

test('retries scrollToIndex frame by frame while the target is not in view yet', () => {
  const raf = installManualRaf();
  try {
    const calls = renderProbe({ isTargetSettled: () => false });

    assert.equal(calls.length, 1, '挂载时立即尝试一次');
    assert.deepEqual(calls[0], { index: 2, align: 'center' });

    raf.flush();
    assert.equal(calls.length, 2, '目标未就位时继续重试');
    raf.flush();
    assert.equal(calls.length, 3);
  } finally {
    cleanup();
    raf.restore();
  }
});

test('stops retrying as soon as the target row is settled in view', () => {
  const raf = installManualRaf();
  try {
    let rendered = false;
    const calls = renderProbe({ isTargetSettled: () => rendered });

    assert.equal(calls.length, 1);
    raf.flush();
    assert.equal(calls.length, 2);

    rendered = true;
    raf.flush();
    assert.equal(calls.length, 2, '目标就位后不再滚动');
    assert.equal(raf.pendingCount(), 0, '不再排新的帧');
  } finally {
    cleanup();
    raf.restore();
  }
});

test('does not scroll at all when the target is already in view', () => {
  const raf = installManualRaf();
  try {
    const calls = renderProbe({ isTargetSettled: () => true });
    assert.equal(calls.length, 0);
    assert.equal(raf.pendingCount(), 0);
  } finally {
    cleanup();
    raf.restore();
  }
});

test('gives up after the retry budget instead of looping forever', () => {
  const raf = installManualRaf();
  try {
    const calls = renderProbe({ isTargetSettled: () => false });

    for (let i = 0; i < 500 && raf.pendingCount() > 0; i += 1) raf.flush();

    assert.ok(calls.length > 1, '确实重试过');
    assert.ok(calls.length <= 60, `重试次数应受上限约束，实际 ${calls.length}`);
    assert.equal(raf.pendingCount(), 0, '到达上限后不再排帧');
  } finally {
    cleanup();
    raf.restore();
  }
});

// scrollToIndex 靠给 scrollTop 赋值来滚动；重试时赋的是同一个值，浏览器不会派发 scroll 事件，
// 虚拟列表的内部 offset 就追不上 DOM。每次滚动后必须主动同步一次，否则重试只是空转。
test('syncs the virtual list offset after every scroll attempt', () => {
  const raf = installManualRaf();
  try {
    const syncCalls = [];
    const calls = renderProbe({ isTargetSettled: () => false, syncCalls });

    assert.equal(calls.length, 1);
    assert.equal(syncCalls.length, 1, '首次滚动后同步一次');

    raf.flush();
    assert.equal(calls.length, 2);
    assert.equal(syncCalls.length, 2, '每一帧重试都要同步');
    assert.deepEqual(syncCalls, [1, 2], '同步发生在对应的滚动之后');
  } finally {
    cleanup();
    raf.restore();
  }
});

test('does not sync when no scroll attempt happens', () => {
  const raf = installManualRaf();
  try {
    const syncCalls = [];
    renderProbe({ isTargetSettled: () => true, syncCalls });
    assert.equal(syncCalls.length, 0);
  } finally {
    cleanup();
    raf.restore();
  }
});

test('defers the synthetic scroll event beyond the React effect lifecycle', () => {
  const source = fs.readFileSync(
    path.join(root, 'src/components/chat/ChatMessageList.tsx'),
    'utf8',
  );
  const syncStart = source.indexOf('syncScrollOffset:');
  const syncBlock = source.slice(syncStart, source.indexOf('\n  });', syncStart));

  assert.ok(syncStart >= 0, 'ChatMessageList 应显式同步虚拟列表 offset');
  assert.match(syncBlock, /queueMicrotask\(\(\) => \{/);
  assert.ok(
    syncBlock.indexOf('queueMicrotask') < syncBlock.indexOf("dispatchEvent(new Event('scroll'))"),
    'scroll 事件必须在微任务中派发，避免 React lifecycle 内触发 flushSync',
  );
});

test('ignores targets that are not in the current message list', () => {
  const raf = installManualRaf();
  try {
    const calls = renderProbe({ isTargetSettled: () => false, targetMessageId: 'missing' });
    assert.equal(calls.length, 0);
    assert.equal(raf.pendingCount(), 0);
  } finally {
    cleanup();
    raf.restore();
  }
});

test('resets the retry budget after target -> null -> the same target', () => {
  const raf = installManualRaf();
  try {
    const calls = [];
    function Probe({ targetMessageId }) {
      useScrollTargetVirtualizer({
        targetMessageId,
        items,
        scrollToIndex: (index, options) => calls.push({ index, align: options.align }),
        isTargetSettled: () => false,
      });
      return null;
    }

    let view;
    act(() => {
      view = render(React.createElement(Probe, { targetMessageId: 'target' }));
    });
    while (raf.pendingCount() > 0) raf.flush();
    assert.equal(calls.length, 60, '首次定位耗尽预算');

    act(() => view.rerender(React.createElement(Probe, { targetMessageId: null })));
    act(() => view.rerender(React.createElement(Probe, { targetMessageId: 'target' })));

    assert.equal(calls.length, 61, '同一消息的新定位请求应获得全新的重试预算');
  } finally {
    cleanup();
    raf.restore();
  }
});

/** 推进到定位完成：目标要连续若干帧不再被挪动才收手 */
function flushUntilSettled(raf, probe, maxFrames = 60) {
  let frames = 0;
  while (probe.current.activeScrollTargetId !== null && frames < maxFrames) {
    act(() => raf.flush());
    frames += 1;
  }
  return frames;
}

function renderScrollControllerProbe({ getActiveConvId, getMessages, getStreamingText, renderTarget = true, scrollCalls }) {
  let current;
  const emptyMessages = [];
  function Probe() {
    const currentMessages = getMessages ? getMessages() : emptyMessages;
    current = useChatScrollController({
      visibleMessages: currentMessages,
      messages: currentMessages,
      activeConvId: getActiveConvId(),
      streamingTargetId: null,
      streamingConvId: getStreamingText ? getActiveConvId() : null,
      loadOlderMessages: () => {},
    });
    return React.createElement(
      'div',
      { ref: current.scrollContainerRef },
      renderTarget
        ? React.createElement('div', {
          id: 'msg-target',
          ref: node => {
            if (node) node.scrollIntoView = options => scrollCalls.push({ node: 'target', options });
          },
        })
        : null,
      React.createElement('div', {
        ref: node => {
          current.messagesEndRef.current = node;
          if (node) node.scrollIntoView = options => scrollCalls.push({ node: 'end', options });
        },
      }),
    );
  }

  let view;
  act(() => {
    view = render(React.createElement(Probe));
  });
  return {
    get current() {
      return current;
    },
    rerender() {
      act(() => view.rerender(React.createElement(Probe)));
    },
  };
}

test('keeps the new visual highlight when an older highlight timer fires', () => {
  const raf = installManualRaf();
  const timers = installManualTimers();
  const scrollCalls = [];
  try {
    const probe = renderScrollControllerProbe({
      getActiveConvId: () => 'conv-a',
      scrollCalls,
    });

    act(() => probe.current.markTargetForScroll('target'));
    flushUntilSettled(raf, probe);
    const [firstTimer] = timers.entries().filter(([, entry]) => entry.delay === 2500);
    assert.ok(firstTimer, '首次定位完成后应创建光环定时器');

    act(() => probe.current.markTargetForScroll('new-target'));
    assert.equal(probe.current.highlightedId, 'new-target');
    act(() => timers.invoke(firstTimer[0]));

    assert.equal(probe.current.highlightedId, 'new-target', '旧目标的回调不得清除新目标光环');
    assert.equal(timers.isCleared(firstTimer[0]), true, '开始新定位时应主动取消旧定时器');
  } finally {
    cleanup();
    timers.restore();
    raf.restore();
  }
});

test('clears the visual highlight timer when the scroll controller unmounts', () => {
  const raf = installManualRaf();
  const timers = installManualTimers();
  const scrollCalls = [];
  try {
    const probe = renderScrollControllerProbe({
      getActiveConvId: () => 'conv-a',
      scrollCalls,
    });
    act(() => probe.current.markTargetForScroll('target'));
    flushUntilSettled(raf, probe);
    const [highlightTimer] = timers.entries().filter(([, entry]) => entry.delay === 2500);
    assert.ok(highlightTimer);

    cleanup();

    assert.equal(timers.isCleared(highlightTimer[0]), true, '卸载必须取消仍在等待的光环定时器');
  } finally {
    cleanup();
    timers.restore();
    raf.restore();
  }
});

test('clears the active virtualizer target as soon as precise positioning completes', () => {
  const raf = installManualRaf();
  const timers = installManualTimers();
  const scrollCalls = [];
  try {
    const probe = renderScrollControllerProbe({
      getActiveConvId: () => 'conv-a',
      scrollCalls,
    });

    act(() => probe.current.markTargetForScroll('target'));
    assert.equal(probe.current.activeScrollTargetId, 'target');
    assert.equal(probe.current.highlightedId, 'target');

    flushUntilSettled(raf, probe);

    assert.equal(probe.current.activeScrollTargetId, null, '完成定位后虚拟列表不应继续追踪光环');
    assert.equal(probe.current.highlightedId, 'target', '视觉光环仍保留到自己的计时结束');
    assert.equal(raf.pendingCount(), 0, '用户之后手动滚动时不再有定位帧把它拉回');
  } finally {
    cleanup();
    timers.restore();
    raf.restore();
  }
});

test('centers the requested image and falls back to the message when the image card is missing', () => {
  const raf = installManualRaf();
  const timers = installManualTimers();
  const scrollCalls = [];
  const image = document.createElement('div');
  image.id = 'msg-target-img-image-1';
  image.scrollIntoView = options => scrollCalls.push({ node: 'image', options });
  document.body.append(image);
  try {
    const probe = renderScrollControllerProbe({
      getActiveConvId: () => 'conv-a',
      scrollCalls,
    });

    const scrolledNodes = () => [...new Set(scrollCalls.splice(0).map(call => call.node))];

    act(() => probe.current.markTargetForScroll('target', 'image-1'));
    flushUntilSettled(raf, probe);
    assert.deepEqual(scrolledNodes(), ['image']);
    assert.equal(probe.current.highlightedId, 'target', '光环仍套在整条消息上');

    act(() => probe.current.markTargetForScroll('target', 'image-missing'));
    flushUntilSettled(raf, probe);
    assert.deepEqual(scrolledNodes(), ['target']);

    act(() => probe.current.markTargetForScroll('target'));
    flushUntilSettled(raf, probe);
    assert.deepEqual(scrolledNodes(), ['target'], '搜索跳转不得沿用上一次的图片');
  } finally {
    cleanup();
    image.remove();
    timers.restore();
    raf.restore();
  }
});

/** 让 msg-target 的位置可控：centeredTop 是居中后的位置，drift 模拟虚拟列表在两帧之间把它挪走 */
function trackTargetPosition(scrollCalls) {
  const target = document.getElementById('msg-target');
  const position = { top: 0 };
  target.getBoundingClientRect = () => ({ top: position.top });
  target.scrollIntoView = options => {
    scrollCalls.push({ node: 'target', options });
    position.top = 0;
  };
  return position;
}

test('keeps correcting until the virtual list stops moving the target', () => {
  const raf = installManualRaf();
  const timers = installManualTimers();
  const scrollCalls = [];
  try {
    const probe = renderScrollControllerProbe({ getActiveConvId: () => 'conv-a', scrollCalls });

    act(() => probe.current.markTargetForScroll('target'));
    const position = trackTargetPosition(scrollCalls);
    for (let frame = 0; frame < 10; frame += 1) act(() => raf.flush());
    // 行高测量晚到，虚拟列表把目标挪出去：必须重新居中，并重新等它稳定
    position.top = 560;
    act(() => raf.flush());
    assert.equal(position.top, 0, '被挪走的目标应立刻重新居中');
    for (let frame = 0; frame < 15; frame += 1) act(() => raf.flush());
    assert.equal(probe.current.activeScrollTargetId, 'target', '挪动之后稳定帧数要重新累计');

    flushUntilSettled(raf, probe);
    assert.equal(probe.current.activeScrollTargetId, null);
    assert.equal(raf.pendingCount(), 0);
  } finally {
    cleanup();
    timers.restore();
    raf.restore();
  }
});

for (const eventType of ['wheel', 'pointerdown', 'touchstart']) {
  test(`stops correcting as soon as the user takes over (${eventType})`, () => {
    const raf = installManualRaf();
    const timers = installManualTimers();
    const scrollCalls = [];
    try {
      const probe = renderScrollControllerProbe({ getActiveConvId: () => 'conv-a', scrollCalls });

      act(() => probe.current.markTargetForScroll('target'));
      const position = trackTargetPosition(scrollCalls);
      act(() => raf.flush());
      const callsBefore = scrollCalls.length;
      act(() => { probe.current.scrollContainerRef.current.dispatchEvent(new window.Event(eventType)); });
      position.top = -300;
      act(() => raf.flush());

      assert.equal(scrollCalls.length, callsBefore, '用户开始滚动后不得再把他拉回目标');
      assert.equal(probe.current.activeScrollTargetId, null);
      assert.equal(raf.pendingCount(), 0);
    } finally {
      cleanup();
      timers.restore();
      raf.restore();
    }
  });
}

test('a message snapshot change cannot restart an interrupted jump', () => {
  const raf = installManualRaf();
  const timers = installManualTimers();
  const scrollCalls = [];
  let messages = [{ id: 'target' }];
  try {
    const probe = renderScrollControllerProbe({
      getActiveConvId: () => 'conv-a',
      getMessages: () => messages,
      scrollCalls,
    });
    act(() => probe.current.markTargetForScroll('target'));
    act(() => raf.flush());
    const callsBefore = scrollCalls.length;

    act(() => probe.current.scrollContainerRef.current.dispatchEvent(new window.Event('wheel')));
    messages = [{ id: 'target', metadata: { generatedImages: [] } }];
    probe.rerender();
    act(() => raf.flush());

    assert.equal(scrollCalls.length, callsBefore, '同帧收到新快照后也应留在用户手动选择的位置');
    assert.equal(probe.current.activeScrollTargetId, null);

    act(() => probe.current.markTargetForScroll('target'));
    act(() => raf.flush());
    assert.ok(scrollCalls.length > callsBefore, '再次选择同一目标应开启一次新的定位');
  } finally {
    cleanup();
    timers.restore();
    raf.restore();
  }
});

function mockScrollMetrics(scroller, metrics) {
  Object.defineProperties(scroller, {
    clientHeight: { get: () => metrics.clientHeight },
    scrollHeight: { get: () => metrics.scrollHeight },
    scrollTop: {
      get: () => metrics.scrollTop,
      set: value => { metrics.scrollTop = Math.max(0, Math.min(value, metrics.scrollHeight - metrics.clientHeight)); },
    },
  });
}

test('streaming chunks follow the bottom only outside a target jump', () => {
  const raf = installManualRaf();
  const timers = installManualTimers();
  const scrollCalls = [];
  try {
    chatRuntimeStore.reset();
    const { token } = chatRuntimeStore.beginStream('conv-a');
    const probe = renderScrollControllerProbe({
      getActiveConvId: () => 'conv-a',
      getStreamingText: () => chatRuntimeStore.getStreamingText('conv-a'),
      scrollCalls,
    });
    const scroller = probe.current.scrollContainerRef.current;
    mockScrollMetrics(scroller, { clientHeight: 400, scrollHeight: 1400, scrollTop: 880 });
    act(() => probe.current.markTargetForScroll('target'));
    act(() => raf.flush());
    act(() => {
      chatRuntimeStore.scheduleStreamingText('conv-a', 'first chunk', token);
      raf.flush();
      chatRuntimeStore.notifyStreamingCommit();
    });
    assert.equal(scroller.scrollTop, 880, '目标靠近底部时也不能被流式分片拉离');

    flushUntilSettled(raf, probe);
    act(() => {
      chatRuntimeStore.scheduleStreamingText('conv-a', 'first chunk, second chunk', token);
      raf.flush();
      chatRuntimeStore.notifyStreamingCommit();
    });
    assert.equal(scroller.scrollTop, 1000, '定位结束后，新的分片仍能跟随底部');
    act(() => chatRuntimeStore.finishStream('conv-a', { token }));
    chatRuntimeStore.reset();
  } finally {
    cleanup();
    chatRuntimeStore.reset();
    timers.restore();
    raf.restore();
  }
});

test('a scheduled bottom-follow frame yields to a newer target jump', () => {
  const raf = installManualRaf();
  const timers = installManualTimers();
  const scrollCalls = [];
  let messages = [{ id: 'target' }];
  try {
    const probe = renderScrollControllerProbe({
      getActiveConvId: () => 'conv-a',
      getMessages: () => messages,
      scrollCalls,
    });
    mockScrollMetrics(probe.current.scrollContainerRef.current, {
      clientHeight: 400, scrollHeight: 1400, scrollTop: 1000,
    });
    messages = [...messages, { id: 'new-message' }];
    probe.rerender();
    assert.equal(raf.pendingCount(), 1, '末尾追加已排入置底帧');

    act(() => probe.current.markTargetForScroll('target'));
    act(() => raf.flush());
    assert.deepEqual(scrollCalls.map(call => call.node), ['target']);
  } finally {
    cleanup();
    timers.restore();
    raf.restore();
  }
});

function installManualResizeObserver() {
  const previousResizeObserver = global.ResizeObserver;
  const observers = new Map();
  global.ResizeObserver = class FakeResizeObserver {
    elements = new Set();
    constructor(callback) { this.callback = callback; }
    observe(element) { this.elements.add(element); observers.set(element, this.callback); }
    disconnect() { for (const element of this.elements) observers.delete(element); }
  };
  return {
    notify(element) { act(() => observers.get(element)?.()); },
    restore() { global.ResizeObserver = previousResizeObserver; },
  };
}

test('shrinking the viewport preserves bottom pinning without moving history or a pending jump', () => {
  const raf = installManualRaf();
  const resize = installManualResizeObserver();
  try {
    const probe = renderScrollControllerProbe({ getActiveConvId: () => 'conv-a', scrollCalls: [] });
    const scroller = probe.current.scrollContainerRef.current;
    const metrics = { clientHeight: 400, scrollHeight: 2000, scrollTop: 1600 };
    mockScrollMetrics(scroller, metrics);
    const notifyResize = () => resize.notify(scroller);
    notifyResize();

    metrics.clientHeight = 300;
    notifyResize();
    assert.equal(scroller.scrollTop, 1700, '输入框变高后应该继续显示最新一条消息');

    scroller.scrollTop = 1650;
    metrics.clientHeight = 250;
    notifyResize();
    assert.equal(scroller.scrollTop, 1650, '用户在底部附近读历史时应留在当前行');

    scroller.scrollTop = 1750;
    act(() => probe.current.markTargetForScroll('target'));
    metrics.clientHeight = 200;
    notifyResize();
    assert.equal(scroller.scrollTop, 1750, '调整视口高度时待完成的目标定位仍优先');

    act(() => scroller.dispatchEvent(new window.Event('touchstart')));
    scroller.scrollTop = 1800;
    metrics.clientHeight = 160;
    metrics.scrollHeight = 2500;
    notifyResize();
    assert.equal(scroller.scrollTop, 2340, '缩窄和缩矮引起气泡重排仍应保持贴底');
  } finally {
    cleanup();
    resize.restore();
    raf.restore();
  }
});

for (const interruption of ['none', 'scroll up', 'wheel before scrolling', 'new target']) {
  test(`delayed list measurement after viewport shrink respects scrolling ownership (${interruption})`, () => {
    const raf = installManualRaf();
    const resize = installManualResizeObserver();
    try {
      const scrollCalls = [];
      const probe = renderScrollControllerProbe({ getActiveConvId: () => 'conv-a', scrollCalls });
      const scroller = probe.current.scrollContainerRef.current;
      const metrics = { clientHeight: 717, scrollHeight: 18704, scrollTop: 17987 };
      mockScrollMetrics(scroller, metrics);
      resize.notify(scroller);

      metrics.clientHeight = 357;
      metrics.scrollHeight = 18832;
      resize.notify(scroller);
      assert.equal(scroller.scrollTop, 18475);
      act(() => raf.flush());

      if (interruption === 'scroll up') {
        scroller.scrollTop = 18175;
        act(() => scroller.dispatchEvent(new window.Event('scroll')));
      } else if (interruption === 'wheel before scrolling') {
        act(() => scroller.dispatchEvent(new window.Event('wheel')));
      } else if (interruption === 'new target') {
        act(() => probe.current.markTargetForScroll('target'));
      }
      const stoppedAt = scroller.scrollTop;
      metrics.scrollHeight = 18870;
      resize.notify(scroller.firstElementChild);
      const expected = interruption === 'none' ? 18513 : stoppedAt;
      assert.equal(scroller.scrollTop, expected);

      act(() => raf.flush());
      assert.equal(scroller.scrollTop, expected);
      if (interruption === 'new target') {
        assert.ok(scrollCalls.some(call => call.node === 'target'));
      }
      if (interruption === 'none') {
        metrics.scrollHeight += 38;
        resize.notify(scroller.firstElementChild);
        assert.equal(scroller.scrollTop, expected, 'unrelated growth after the resize must not acquire bottom follow');
      }
    } finally {
      cleanup();
      resize.restore();
      raf.restore();
    }
  });
}

test('releases the virtual list exactly once when a positioning attempt ends', () => {
  const raf = installManualRaf();
  let released = 0;
  try {
    function Probe({ targetMessageId }) {
      useScrollTargetVirtualizer({
        targetMessageId,
        items: [{ id: 'target' }],
        scrollToIndex: () => {},
        isTargetSettled: () => true,
        releaseScroll: () => { released += 1; },
      });
      return null;
    }

    let view;
    act(() => { view = render(React.createElement(Probe, { targetMessageId: null })); });
    assert.equal(released, 0, '从未定位过就没有需要停手的滚动');
    act(() => view.rerender(React.createElement(Probe, { targetMessageId: 'target' })));
    assert.equal(released, 0);
    act(() => view.rerender(React.createElement(Probe, { targetMessageId: null })));
    act(() => view.rerender(React.createElement(Probe, { targetMessageId: null })));
    assert.equal(released, 1, '否则虚拟列表会在数秒内继续追整行居中，把往上翻的用户拽回来');
  } finally {
    cleanup();
    raf.restore();
  }
});

test('runs the deferred initial-bottom scroll after a pending target times out', () => {
  const raf = installManualRaf();
  const timers = installManualTimers();
  const scrollCalls = [];
  const previousResizeObserver = global.ResizeObserver;
  global.ResizeObserver = class FakeResizeObserver {
    observe() {}
    disconnect() {}
  };
  try {
    const probe = renderScrollControllerProbe({
      getActiveConvId: () => 'conv-a',
      renderTarget: false,
      scrollCalls,
    });

    act(() => {
      probe.current.markScrollToBottomOnLoad();
      probe.current.markTargetForScroll('missing');
    });
    for (let i = 0; i <= 180; i += 1) act(() => raf.flush());
    act(() => raf.flush());

    assert.equal(probe.current.activeScrollTargetId, null);
    assert.ok(
      scrollCalls.some(call => call.node === 'end' && call.options.behavior === 'instant'),
      'pending 超时后必须继续执行曾被阻塞的初始滚底',
    );
  } finally {
    cleanup();
    global.ResizeObserver = previousResizeObserver;
    timers.restore();
    raf.restore();
  }
});

test('cancels a pending target on conversation change and resumes initial-bottom scroll', () => {
  const raf = installManualRaf();
  const timers = installManualTimers();
  const scrollCalls = [];
  const previousResizeObserver = global.ResizeObserver;
  global.ResizeObserver = class FakeResizeObserver {
    observe() {}
    disconnect() {}
  };
  let activeConvId = 'conv-a';
  let messages = [];
  try {
    const probe = renderScrollControllerProbe({
      getActiveConvId: () => activeConvId,
      getMessages: () => messages,
      renderTarget: false,
      scrollCalls,
    });

    act(() => probe.current.markTargetForScroll('missing'));
    activeConvId = 'conv-b';
    probe.rerender();
    act(() => probe.current.markScrollToBottomOnLoad());
    messages = [{ id: 'new-message' }];
    probe.rerender();
    act(() => raf.flush());

    assert.equal(probe.current.activeScrollTargetId, null);
    assert.ok(
      scrollCalls.some(call => call.node === 'end' && call.options.behavior === 'instant'),
      '切换对话取消旧 pending 后应恢复新对话初始滚底',
    );
  } finally {
    cleanup();
    global.ResizeObserver = previousResizeObserver;
    timers.restore();
    raf.restore();
  }
});
