const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
const React = require('react');
const { act, render } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;
const originalResizeObserver = global.ResizeObserver;
const originalIntersectionObserver = global.IntersectionObserver;
const originalRequestAnimationFrame = global.requestAnimationFrame;
const originalCancelAnimationFrame = global.cancelAnimationFrame;

global.ResizeObserver = class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
};

global.IntersectionObserver = class IntersectionObserverStub {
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
const mocks = {
  '@/lib/i18n-context': { useTranslation: () => ({ t: key => key }) },
  '@/components/ui/icons': new Proxy({}, { get: () => () => React.createElement('span') }),
  './MessageBubble': {
    __esModule: true,
    default: ({ message }) => React.createElement('div', { 'data-testid': 'bubble' }, message.content),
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
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
  return originalLoad.call(this, request, parent, isMain);
};

const ChatMessageList = require(path.join(root, 'src/components/chat/ChatMessageList.tsx')).default;
const { useChatScrollController } = require(path.join(root, 'src/hooks/chat/useChatScrollController.ts'));
const { useConversationRuntime } = require(path.join(root, 'src/hooks/chat/useConversationRuntime.ts'));
const { chatRuntimeStore } = require(path.join(root, 'src/lib/chat-runtime-store.ts'));

let nextRafId = 1;
let rafQueue = new Map();

function installManualRaf() {
  nextRafId = 1;
  rafQueue = new Map();
  global.requestAnimationFrame = cb => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  global.cancelAnimationFrame = id => {
    rafQueue.delete(id);
  };
}

function restoreRaf() {
  global.requestAnimationFrame = originalRequestAnimationFrame;
  global.cancelAnimationFrame = originalCancelAnimationFrame;
}

// 只跑当前已排队的这一帧回调；下一帧新排入的回调留到下一次调用。
function flushOneFrame() {
  const batch = [...rafQueue.values()];
  rafQueue.clear();
  for (const cb of batch) cb(performance.now());
}

function flushAllFrames() {
  let guard = 0;
  while (rafQueue.size > 0 && guard < 50) {
    flushOneFrame();
    guard += 1;
  }
}

const character = {
  id: 'char-1',
  name: 'TestChar',
  avatar_url: null,
};

function createHost(initialConvId = 'conv-1') {
  const state = { activeConvId: initialConvId };
  let setConv = () => {};

  function Host() {
    const [activeConvId, setActiveConvId] = React.useState(state.activeConvId);
    setConv = id => setActiveConvId(id);
    state.activeConvId = activeConvId;
    const runtime = useConversationRuntime(activeConvId);
    const emptyMessages = React.useMemo(() => [], []);
    const loadOlder = React.useCallback(() => {}, []);
    const scroll = useChatScrollController({
      visibleMessages: emptyMessages,
      messages: emptyMessages,
      activeConvId,
      streamingTargetId: runtime.regenerateAssistantId,
      streamingInsertAfterUserId: runtime.insertAfterUserId,
      streamingConvId: runtime.streaming ? activeConvId : null,
      loadOlderMessages: loadOlder,
    });

    return React.createElement(ChatMessageList, {
      activeConvId,
      visibleMessages: emptyMessages,
      showTimestamps: false,
      renderMarkdown: false,
      character,
      versionInfoByMessageId: new Map(),
      history: { hasOlderMessages: false, loadingOlderMessages: false, onLoadOlder: noop },
      streaming: {
        isStreamingHere: runtime.streaming,
        hiddenMessageId: runtime.regenerateAssistantId,
        streamingTargetId: runtime.regenerateAssistantId,
        streamingInsertAfterUserId: runtime.insertAfterUserId,
        webSearching: runtime.webSearching,
      },
      scroll: {
        messagesEndRef: scroll.messagesEndRef,
        topSentinelRef: scroll.topSentinelRef,
        scrollContainerRef: scroll.scrollContainerRef,
        highlightedId: scroll.highlightedId,
        activeScrollTargetId: scroll.activeScrollTargetId,
        searchHighlight: null,
      },
      actions: {
        onEdit: noop,
        onDelete: noop,
        onRegenerate: noop,
        onSwitchVersion: noop,
        onDeleteWebSearch: noop,
      },
      images: {
        onGenerateImage: noop,
        generatingImageMessageIds: new Set(),
        onDeleteImage: noop,
        onEditImagePrompt: noop,
        onSetPrimaryImage: noop,
      },
      quickReplies: { onSend: noop },
    });
  }

  render(React.createElement(Host));
  return {
    scroller: () => document.querySelector('.overflow-y-auto'),
    switchConversation: id => act(() => setConv(id)),
  };
}

function trackMetrics(scroller) {
  const metrics = {
    clientHeight: 400,
    baseScrollHeight: 1000,
    scrollTop: 600,
    writes: 0,
  };
  // scrollHeight 由已提交到 DOM 的文本长度决定：只有正文真正提交进 DOM 后 scrollHeight 才会增长。
  Object.defineProperties(scroller, {
    clientHeight: { get: () => metrics.clientHeight, configurable: true },
    scrollHeight: {
      get: () => metrics.baseScrollHeight + (scroller.textContent || '').length * 20,
      configurable: true,
    },
    scrollTop: {
      get: () => metrics.scrollTop,
      set: value => {
        metrics.scrollTop = Math.max(0, Math.min(value, scroller.scrollHeight - metrics.clientHeight));
        metrics.writes += 1;
        scroller.dispatchEvent(new window.Event('scroll'));
      },
      configurable: true,
    },
  });
  metrics.toBottom = () => {
    act(() => {
      metrics.scrollTop = Math.max(0, scroller.scrollHeight - metrics.clientHeight);
      scroller.dispatchEvent(new window.Event('scroll'));
    });
  };
  metrics.scrollAway = top => {
    act(() => {
      metrics.scrollTop = top;
      scroller.dispatchEvent(new window.Event('scroll'));
    });
  };
  metrics.toBottom();
  return metrics;
}

test.beforeEach(() => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
});

test.afterEach(async () => {
  await cleanupReactDomTestEnvironment(() => {});
  chatRuntimeStore.reset();
  restoreRaf();
});

test.after(() => {
  Module._load = originalLoad;
  Module._resolveFilename = originalResolveFilename;
  global.ResizeObserver = originalResizeObserver;
  global.IntersectionObserver = originalIntersectionObserver;
  restoreRaf();
  restoreDom();
});

test('真实流式气泡 + 滚动控制器：单次 RAF flush 内正文与滚动同时落位', () => {
  installManualRaf();
  const StreamingMessageBubble = require(path.join(root, 'src/components/chat/StreamingMessageBubble.tsx')).default;

  let controller = null;
  function RealHost() {
    const runtime = useConversationRuntime('conv-real');
    controller = useChatScrollController({
      visibleMessages: [],
      messages: [],
      activeConvId: 'conv-real',
      streamingTargetId: runtime.regenerateAssistantId,
      streamingInsertAfterUserId: runtime.insertAfterUserId,
      streamingConvId: runtime.streaming ? 'conv-real' : null,
      loadOlderMessages: noop,
    });
    return React.createElement(
      'div',
      { ref: controller.scrollContainerRef, className: 'overflow-y-auto' },
      runtime.streaming
        ? React.createElement(StreamingMessageBubble, {
          activeConvId: 'conv-real',
          characterName: 'TestChar',
          avatarUrl: null,
          renderMarkdown: false,
          isStreamingHere: runtime.streaming,
          webSearching: false,
        })
        : null,
    );
  }

  render(React.createElement(RealHost));
  const scroller = controller.scrollContainerRef.current;
  const metrics = trackMetrics(scroller);

  let token;
  act(() => {
    ({ token } = chatRuntimeStore.beginStream('conv-real'));
    flushAllFrames();
  });

  metrics.toBottom();
  const writesBefore = metrics.writes;

  // 只 flush 一次 RAF：store 的 pending text 在这一帧提交给 React，气泡 layout effect 当帧写 scrollTop，
  // 队列里不允许再剩下「滚动专用」的下一帧 RAF。
  act(() => {
    chatRuntimeStore.scheduleStreamingText('conv-real', 'one raf flush', token);
    flushOneFrame();
  });

  assert.ok(scroller.textContent.includes('one raf flush'), 'bubble text must be committed');
  assert.equal(rafQueue.size, 0, '正文提交后不得还残留等待下一帧的跟随 RAF');
  assert.ok(
    Math.abs(metrics.scrollTop - (scroller.scrollHeight - metrics.clientHeight)) < 1
      && metrics.writes > writesBefore,
    '同一次 RAF 回调结束后滚动位置必须已经贴到新底部',
  );

  act(() => {
    chatRuntimeStore.finishStream('conv-real', { token });
    flushAllFrames();
  });
});

test('贴底跟随与流式正文在同一帧生效（不多等一次 requestAnimationFrame）', () => {
  installManualRaf();
  const host = createHost('conv-1');
  const scroller = host.scroller();
  assert.ok(scroller, 'scroll container must be rendered');
  const metrics = trackMetrics(scroller);

  let token;
  act(() => {
    ({ token } = chatRuntimeStore.beginStream('conv-1'));
    flushAllFrames();
  });

  // 预先把滚动位置放在旧底部
  metrics.toBottom();
  const writesBefore = metrics.writes;

  act(() => {
    chatRuntimeStore.scheduleStreamingText('conv-1', '第一帧正文', token);
    flushOneFrame(); // 这一帧同时完成 store flush、React 提交与所有当帧回调
  });

  assert.ok(scroller.textContent.includes('第一帧正文'), 'streaming text should be committed to DOM');
  const expectedBottom = scroller.scrollHeight - metrics.clientHeight;
  assert.ok(
    Math.abs(metrics.scrollTop - expectedBottom) < 1 && metrics.writes > writesBefore,
    `贴底跟随必须和正文提交在同一帧完成：期望 scrollTop=${expectedBottom}，实际=${metrics.scrollTop}（若下一帧才滚底说明晚了一帧）`,
  );
});

test('用户往上滚动后流式正文不会把视口拉回底部', () => {
  installManualRaf();
  createHost('conv-1');
  const scroller = document.querySelector('.overflow-y-auto');
  const metrics = trackMetrics(scroller);

  let token;
  act(() => {
    ({ token } = chatRuntimeStore.beginStream('conv-1'));
    chatRuntimeStore.scheduleStreamingText('conv-1', 'first', token);
    flushAllFrames();
  });

  // 往上翻历史（距底部远超 180px 阈值）
  metrics.scrollAway(50);
  const writesBefore = metrics.writes;
  act(() => {
    chatRuntimeStore.scheduleStreamingText('conv-1', 'first plus more streamed content', token);
    flushAllFrames();
  });

  assert.equal(metrics.scrollTop, 50);
  assert.equal(metrics.writes, writesBefore);
});

test('并发流只跟随当前对话，切换对话后旧对话不再驱动当前滚动', () => {
  installManualRaf();
  const host = createHost('conv-1');
  const scroller = host.scroller();
  const metrics = trackMetrics(scroller);

  let tokenA;
  let tokenB;
  act(() => {
    ({ token: tokenA } = chatRuntimeStore.beginStream('conv-1'));
    ({ token: tokenB } = chatRuntimeStore.beginStream('conv-2'));
    flushAllFrames();
  });

  metrics.toBottom();

  // B 在后台流式输出，当前看的是 A：不得跟随 B 的文本
  const writesBeforeB = metrics.writes;
  act(() => {
    chatRuntimeStore.scheduleStreamingText('conv-2', 'background conversation output that is quite long', tokenB);
    flushAllFrames();
  });
  assert.equal(metrics.writes, writesBeforeB, '后台对话的流式文本不应触发当前滚动容器写入');

  // 切到 B：B 的已有正文继续贴底跟随
  host.switchConversation('conv-2');
  act(() => {
    flushAllFrames();
  });
  metrics.toBottom();
  act(() => {
    chatRuntimeStore.scheduleStreamingText('conv-2', 'background conversation output that is quite long + more', tokenB);
    flushAllFrames();
  });
  assert.ok(metrics.scrollTop > metrics.baseScrollHeight, '切到 B 后应跟随 B: scrollTop=' + metrics.scrollTop + ' base=' + metrics.baseScrollHeight + ' writes=' + metrics.writes + ' textLen=' + (scroller.textContent||'').length + ' storeText=' + chatRuntimeStore.getStreamingText('conv-2').length);

  // 切回 A 后，B 再更新也不能再动滚动
  host.switchConversation('conv-1');
  act(() => {
    flushAllFrames();
  });
  const writesAfterBack = metrics.writes;
  metrics.scrollAway(80);
  act(() => {
    chatRuntimeStore.scheduleStreamingText('conv-2', 'late background chunk', tokenB);
    flushAllFrames();
  });
  assert.equal(metrics.writes, writesAfterBack);
  assert.equal(metrics.scrollTop, 80);

  act(() => {
    chatRuntimeStore.finishStream('conv-1', { token: tokenA });
    chatRuntimeStore.finishStream('conv-2', { token: tokenB });
    flushAllFrames();
  });
});

test('重新生成与中段插入不强制贴底，收尾清空后不再跟随', () => {
  installManualRaf();
  createHost('conv-1');
  const scroller = document.querySelector('.overflow-y-auto');
  const metrics = trackMetrics(scroller);

  // 中段插入（streamingInsertAfterUserId）
  let insertToken;
  act(() => {
    ({ token: insertToken } = chatRuntimeStore.beginStream('conv-1', { insertAfterUserMessageId: 'user-1' }));
    flushAllFrames();
  });
  metrics.toBottom();
  let writesBefore = metrics.writes;
  act(() => {
    chatRuntimeStore.scheduleStreamingText('conv-1', 'inserted reply text', insertToken);
    flushAllFrames();
  });
  assert.equal(metrics.writes, writesBefore, '中段插入的气泡不在底部，不得拽回底部');

  act(() => {
    chatRuntimeStore.finishStream('conv-1', { token: insertToken, clearRegenerationState: true });
    flushAllFrames();
  });

  // 重新生成（streamingTargetId）
  let regenToken;
  act(() => {
    ({ token: regenToken } = chatRuntimeStore.beginStream('conv-1', { regenerateAssistantId: 'assistant-1' }));
    flushAllFrames();
  });
  metrics.toBottom();
  writesBefore = metrics.writes;
  act(() => {
    chatRuntimeStore.scheduleStreamingText('conv-1', 'regenerated reply text', regenToken);
    flushAllFrames();
  });
  assert.equal(metrics.writes, writesBefore, '重新生成旧气泡时不得拽回底部');

  act(() => {
    chatRuntimeStore.finishStream('conv-1', { token: regenToken, clearRegenerationState: true });
    flushAllFrames();
  });

  // 普通流收尾后：气泡卸载、文本清空、迟到分片不生效
  let token;
  act(() => {
    ({ token } = chatRuntimeStore.beginStream('conv-1'));
    chatRuntimeStore.scheduleStreamingText('conv-1', 'normal streaming', token);
    flushAllFrames();
  });
  assert.ok((scroller.textContent || '').includes('normal streaming'));

  act(() => {
    chatRuntimeStore.finishStream('conv-1', { token });
    flushAllFrames();
  });
  assert.equal(chatRuntimeStore.getStreamingText('conv-1'), '');
  assert.ok(!(scroller.textContent || '').includes('normal streaming'), '收尾后流式气泡应卸载');

  metrics.toBottom();
  writesBefore = metrics.writes;
  act(() => {
    chatRuntimeStore.scheduleStreamingText('conv-1', 'late token after finish', token);
    flushAllFrames();
    chatRuntimeStore.clearConversationRuntime('conv-1');
    chatRuntimeStore.reset();
    flushAllFrames();
  });
  assert.equal(metrics.writes, writesBefore, '收尾清空后不得再触发跟随写入');
});

test('useChatScrollController 不再声明未使用的 streamingText 参数', () => {
  const source = fs.readFileSync(path.join(root, 'src/hooks/chat/useChatScrollController.ts'), 'utf8');
  assert.ok(!/\bstreamingText\??\s*:/.test(source), 'options 类型中不应再保留 streamingText');
  assert.ok(!/^\s*streamingText,\s*$/m.test(source), '参数解构中不应再保留 streamingText');
});

test('单帧正文增长超过贴底阈值时后续小分片仍继续贴底（不因自身长高误判用户离开底部）', () => {
  installManualRaf();
  createHost('conv-1');
  const scroller = document.querySelector('.overflow-y-auto');
  const metrics = trackMetrics(scroller);

  let token;
  act(() => {
    ({ token } = chatRuntimeStore.beginStream('conv-1'));
    flushAllFrames();
  });
  metrics.toBottom();

  // 一次塞进 60 个字（1200px 高度增长，远超 180px 阈值），且浏览器此时还没派发任何新的用户滚动
  act(() => {
    chatRuntimeStore.scheduleStreamingText('conv-1', '字'.repeat(60), token);
    flushOneFrame();
  });
  assert.ok(Math.abs(metrics.scrollTop - (scroller.scrollHeight - metrics.clientHeight)) < 1, '首次大增长必须贴到新底');

  // 紧接着一个小分片，仍应继续贴底
  act(() => {
    chatRuntimeStore.scheduleStreamingText('conv-1', `${'字'.repeat(60)}下一句`, token);
    flushOneFrame();
  });
  assert.ok(Math.abs(metrics.scrollTop - (scroller.scrollHeight - metrics.clientHeight)) < 1, '后续小分片仍必须继续跟随');

  act(() => {
    chatRuntimeStore.finishStream('conv-1', { token });
    flushAllFrames();
  });
});
