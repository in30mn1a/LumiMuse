const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
const { act, cleanup, render } = require('@testing-library/react');

registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

const root = path.resolve(__dirname, '..');
const originalLoad = Module._load;
const originalResizeObserver = global.ResizeObserver;
const originalIntersectionObserver = global.IntersectionObserver;
const originalRaf = global.requestAnimationFrame;
const originalCancelRaf = global.cancelAnimationFrame;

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

const { splitStreamingMarkdownBlocks } = require(path.join(root, 'src/lib/streaming-markdown-blocks.ts'));

const CRASH_BLOCK = '流式解析爆栈块';
const parseLog = [];
let MessageMarkdown;
let StreamingMessageMarkdown;
let MessageBubble;

test.before(async () => {
  const reactMarkdown = await import('react-markdown');
  const remarkGfm = await import('remark-gfm');
  const esm = {
    'react-markdown': {
      ...reactMarkdown,
      default: props => {
        parseLog.push(String(props.children ?? ''));
        if (String(props.children ?? '').includes(CRASH_BLOCK)) {
          throw new RangeError('Maximum call stack size exceeded');
        }
        return React.createElement(reactMarkdown.default, props);
      },
    },
    'remark-gfm': remarkGfm,
  };

  Module._load = function loadWithMocks(request, parent, isMain) {
    if (esm[request]) return { __esModule: true, ...esm[request] };
    if (request === '@/lib/i18n-context') return { useTranslation: () => ({ t: key => key }) };
    if (request === '@/components/ui/icons') return new Proxy({}, { get: () => () => null });
    if (request.startsWith('@/components/chat/') && !request.endsWith('MessageMarkdown')) {
      return { __esModule: true, default: () => null };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const mdMod = require(path.join(root, 'src/components/chat/MessageMarkdown.tsx'));
    MessageMarkdown = mdMod.default;
    StreamingMessageMarkdown = mdMod.StreamingMessageMarkdown;
    MessageBubble = require(path.join(root, 'src/components/chat/MessageBubble.tsx')).default;
  } finally {
    Module._load = originalLoad;
  }
});

test.beforeEach(() => {
  parseLog.length = 0;
  global.IS_REACT_ACT_ENVIRONMENT = true;
});

test.afterEach(async () => {
  await cleanupReactDomTestEnvironment(() => {});
  global.requestAnimationFrame = originalRaf;
  global.cancelAnimationFrame = originalCancelRaf;
});

test.after(() => {
  Module._load = originalLoad;
  global.ResizeObserver = originalResizeObserver;
  global.IntersectionObserver = originalIntersectionObserver;
  global.requestAnimationFrame = originalRaf;
  global.cancelAnimationFrame = originalCancelRaf;
  delete global.IS_REACT_ACT_ENVIRONMENT;
  restoreDom();
});

test('splitStreamingMarkdownBlocks keeps fenced code blocks intact across blank lines and incremental prefixes', () => {
  const full = [
    '先看一段代码：',
    '',
    '```ts',
    'function greet(name: string) {',
    '',
    '  return `hello ${name}`;',
    '}',
    '```',
    '',
    '接下来是说明。',
  ].join('\n');

  // Unclosed fence with blank line inside must NOT split the code block
  const midFenceIdx = full.indexOf('return `hello');
  const midFence = splitStreamingMarkdownBlocks(full.slice(0, midFenceIdx));
  assert.deepEqual(midFence.completed, ['先看一段代码：']);
  assert.ok(midFence.active.startsWith('```ts\n'), 'open fence must stay intact in active tail');

  // Closing fence without trailing newline stays in active tail until newline arrives
  const closeFenceEnd = full.indexOf('\n}\n```') + '\n}\n```'.length;
  const atCloseFence = splitStreamingMarkdownBlocks(full.slice(0, closeFenceEnd));
  assert.deepEqual(atCloseFence.completed, ['先看一段代码：']);
  assert.ok(atCloseFence.active.endsWith('```'));

  // Once newline arrives after closing fence, code block locks into completed
  const afterCloseNewline = splitStreamingMarkdownBlocks(full.slice(0, closeFenceEnd + 1));
  assert.equal(afterCloseNewline.completed.length, 2);
  assert.equal(afterCloseNewline.completed[0], '先看一段代码：');
  assert.ok(afterCloseNewline.completed[1].startsWith('```ts\n') && afterCloseNewline.completed[1].endsWith('\n```'));
  assert.equal(afterCloseNewline.active, '');

  // Full document splits cleanly into 2 completed blocks + active tail
  const splitFull = splitStreamingMarkdownBlocks(full);
  assert.equal(splitFull.completed.length, 2);
  assert.equal(splitFull.active, '接下来是说明。');

  // Tilde fences and inline triple backticks
  const tilde = '前文\n\n~~~py\na = 1\n\nb = 2\n~~~\n后文';
  const tildeSplit = splitStreamingMarkdownBlocks(tilde);
  assert.deepEqual(tildeSplit.completed, ['前文', '~~~py\na = 1\n\nb = 2\n~~~']);
  assert.equal(tildeSplit.active, '后文');

  // Inline ```foo``` must not open a fenced block
  const inlineCode = '这里有 ```foo``` 代码\n\n下一段';
  assert.deepEqual(splitStreamingMarkdownBlocks(inlineCode), {
    completed: ['这里有 ```foo``` 代码'],
    active: '下一段',
  });
});

test('splitStreamingMarkdownBlocks keeps GFM tables, lists, blockquotes, and CJK dialogue intact', () => {
  // GFM table
  const tableDoc = '| 属性 | 数值 |\n| --- | --- |\n| 好感 | 80 |\n| 心情 | 开心 |\n\n**“太好了！”**她笑着说。';
  const midTable = splitStreamingMarkdownBlocks(tableDoc.slice(0, tableDoc.indexOf('| 心情')));
  assert.deepEqual(midTable.completed, []);
  assert.ok(midTable.active.includes('| 属性 | 数值 |'));

  const fullTable = splitStreamingMarkdownBlocks(tableDoc);
  assert.deepEqual(fullTable.completed, ['| 属性 | 数值 |\n| --- | --- |\n| 好感 | 80 |\n| 心情 | 开心 |']);
  assert.equal(fullTable.active, '**“太好了！”**她笑着说。');

  // Loose list and indented continuation stay in one block
  const looseList = '- 第一项\n\n  第一项续段\n\n- 第二项\n\n普通段落';
  // While trailing blank line has no following text yet, keep list in active tail
  const pendingList = splitStreamingMarkdownBlocks('- 第一项\n\n');
  assert.deepEqual(pendingList.completed, []);
  assert.equal(pendingList.active, '- 第一项\n\n');

  // Once non-list paragraph follows, list locks into completed as a single block
  const completedList = splitStreamingMarkdownBlocks(looseList);
  assert.deepEqual(completedList.completed, ['- 第一项\n\n  第一项续段\n\n- 第二项']);
  assert.equal(completedList.active, '普通段落');

  // Ordered list
  const orderedList = '1. 第一步\n2. 第二步\n\n3. 第三步\n\n完成！';
  assert.deepEqual(splitStreamingMarkdownBlocks(orderedList), {
    completed: ['1. 第一步\n2. 第二步\n\n3. 第三步'],
    active: '完成！',
  });

  // Blockquotes with internal > blank line
  const quoteDoc = '> 第一句\n>\n> 第二句\n\n*（她轻轻点头）*\n继续说话。';
  assert.deepEqual(splitStreamingMarkdownBlocks(quoteDoc), {
    completed: ['> 第一句\n>\n> 第二句'],
    active: '*（她轻轻点头）*\n继续说话。',
  });

  // Leading BOM and CRLF line endings
  const crlf = '\uFEFF第一段\r\n第二行\r\n\r\n第二段';
  assert.deepEqual(splitStreamingMarkdownBlocks(crlf), {
    completed: ['第一段\r\n第二行'],
    active: '第二段',
  });
});

test('completed blocks remain stable across incremental prefixes and match static MessageMarkdown DOM', () => {
  const fullDoc = [
    '# 序章',
    '',
    '他说**“你好”**然后*（轻轻靠近）*。\n第二行台词。',
    '',
    '> 引用第一行\n> 引用第二行',
    '',
    '- 列表一\n- 列表二',
    '',
    '| 角色 | 状态 |\n| --- | --- |\n| 艾莉丝 | 开心 |',
    '',
    '```js',
    'const x = 1;',
    '',
    'console.log(x);',
    '```',
    '',
    '最后一段**总结**。',
  ].join('\n');

  let prevCompleted = [];
  for (let len = 1; len <= fullDoc.length; len += 5) {
    const prefix = fullDoc.slice(0, len);
    const { completed } = splitStreamingMarkdownBlocks(prefix);
    assert.ok(completed.length >= prevCompleted.length, `completed count must be monotonic at len=${len}`);
    for (let i = 0; i < prevCompleted.length; i += 1) {
      assert.equal(completed[i], prevCompleted[i], `completed[${i}] must stay identical at len=${len}`);
    }
    prevCompleted = completed;
  }

  // Compare final DOM structure: single .message-markdown container with identical direct children
  const streamingHtml = renderToStaticMarkup(
    React.createElement(StreamingMessageMarkdown, { content: fullDoc }),
  );
  const staticHtml = renderToStaticMarkup(
    React.createElement(MessageMarkdown, { content: fullDoc }),
  );

  // Compare final DOM structure: single .message-markdown container with identical direct children.
  // remark-rehype inserts cosmetic '\n' text nodes between sibling block elements (ignored by
  // .message-markdown { white-space: normal }); preserve newlines inside <pre><code> while
  // normalizing only inter-tag newlines between top-level blocks.
  const normalizeInterBlockNewlines = html => html.replace(/>\n</g, '><');
  assert.equal(
    normalizeInterBlockNewlines(streamingHtml.replace('▍', '')),
    normalizeInterBlockNewlines(staticHtml),
  );
  assert.equal((streamingHtml.match(/class="message-markdown"/g) || []).length, 1);
});

test('completed MarkdownBlock components do not re-render when new characters append only to active tail', () => {
  const block0 = '第一段已完成，包含**“加粗台词”**。';
  const block1 = '```ts\nconst answer = 42;\n```';
  const prefix1 = `${block0}\n\n${block1}\n\n正在流式输入`;
  const prefix2 = `${prefix1}更多字符`;
  const prefix3 = `${prefix2}继续追加`;

  const view = render(React.createElement(StreamingMessageMarkdown, { content: prefix1 }));
  assert.deepEqual(parseLog, [block0, block1, '正在流式输入▍']);

  parseLog.length = 0;
  view.rerender(React.createElement(StreamingMessageMarkdown, { content: prefix2 }));
  assert.deepEqual(parseLog, ['正在流式输入更多字符▍'], 'only active tail may re-parse on frame 2');

  parseLog.length = 0;
  view.rerender(React.createElement(StreamingMessageMarkdown, { content: prefix3 }));
  assert.deepEqual(parseLog, ['正在流式输入更多字符继续追加▍'], 'only active tail may re-parse on frame 3');
});

test('StreamingMessageMarkdown keeps ErrorBoundary fallback protection when a block crashes', t => {
  t.mock.method(console, 'error', () => {});
  const content = `正常第一段\n\n${CRASH_BLOCK}`;
  const view = render(React.createElement(MessageBubble, {
    message: { id: 'streaming', conversation_id: 'c1', role: 'assistant', content, token_count: 0, created_at: '', metadata: {} },
    characterName: 'Alice',
    avatarUrl: null,
    renderMarkdown: true,
    isStreaming: true,
  }));
  assert.ok(
    view.container.textContent.includes(`${content}▍`),
    'crashing streaming markdown must fall back to raw text with caret',
  );
  assert.equal(view.container.querySelectorAll('.message-markdown').length, 0);
});

test('ChatMessageList measures active streaming row via tracked ref without per-frame findIndex or querySelector', () => {
  const measuredElements = [];
  const virtualizerMock = {
    getVirtualItems: () => [
      { key: 'conv-regen:m1', index: 0, start: 0, end: 100, size: 100 },
      { key: 'conv-regen:m2', index: 1, start: 100, end: 200, size: 100 },
      { key: 'conv-regen:m3', index: 2, start: 200, end: 300, size: 100 },
    ],
    getTotalSize: () => 300,
    measureElement: el => {
      if (el) measuredElements.push(el);
    },
    scrollToIndex: () => {},
    scrollToOffset: () => {},
    scrollOffset: 0,
    scrollAdjustments: 0,
    itemSizeCache: new Map(),
    measurementsCache: [],
    options: {},
  };

  let ChatMessageList;
  let chatRuntimeStore;
  const mocks = {
    '@/lib/i18n-context': { useTranslation: () => ({ t: key => key }) },
    '@/components/ui/icons': new Proxy({}, { get: () => () => React.createElement('span') }),
    './MessageBubble': {
      __esModule: true,
      default: ({ message }) => React.createElement('div', { 'data-testid': 'bubble' }, message.content),
    },
    '@tanstack/react-virtual': { useVirtualizer: () => virtualizerMock },
  };

  Module._load = function loadChatList(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    // Clear cached ChatMessageList so it picks up the mock virtualizer
    delete require.cache[require.resolve(path.join(root, 'src/components/chat/ChatMessageList.tsx'))];
    ChatMessageList = require(path.join(root, 'src/components/chat/ChatMessageList.tsx')).default;
    ({ chatRuntimeStore } = require(path.join(root, 'src/lib/chat-runtime-store.ts')));
  } finally {
    Module._load = originalLoad;
  }

  chatRuntimeStore.reset();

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
    const batch = [...rafQueue.values()];
    rafQueue.clear();
    for (const cb of batch) cb(performance.now());
  };

  const messages = [
    { id: 'm1', conversation_id: 'conv-regen', role: 'user', content: 'Hello', token_count: 1, created_at: '2026-01-01T00:00:00Z', metadata: {} },
    { id: 'm2', conversation_id: 'conv-regen', role: 'assistant', content: 'Old reply', token_count: 1, created_at: '2026-01-01T00:01:00Z', metadata: {} },
    { id: 'm3', conversation_id: 'conv-regen', role: 'user', content: 'Follow up', token_count: 1, created_at: '2026-01-01T00:02:00Z', metadata: {} },
  ];

  const scrollContainerRef = { current: null };
  const noop = () => {};

  const { token } = chatRuntimeStore.beginStream('conv-regen', { regenerateAssistantId: 'm2' });

  render(React.createElement(ChatMessageList, {
    activeConvId: 'conv-regen',
    visibleMessages: messages,
    showTimestamps: false,
    renderMarkdown: true,
    character: { id: 'c1', name: 'Alice', avatar_url: null },
    versionInfoByMessageId: new Map(),
    history: { hasOlderMessages: false, loadingOlderMessages: false, onLoadOlder: noop },
    streaming: {
      isStreamingHere: true,
      hiddenMessageId: 'm2',
      streamingTargetId: 'm2',
      streamingInsertAfterUserId: null,
      webSearching: false,
    },
    scroll: {
      messagesEndRef: noop,
      topSentinelRef: noop,
      scrollContainerRef,
      highlightedId: null,
      activeScrollTargetId: null,
      searchHighlight: null,
    },
    actions: {
      onEdit: noop,
      onDelete: noop,
      onRegenerate: noop,
      onRegenerateFromHere: noop,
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
  }));

  const activeRowEl = document.querySelector('[data-virtual-index="1"]');
  assert.ok(activeRowEl, 'active regeneration row must be rendered');

  measuredElements.length = 0;

  let querySelectorCalls = 0;
  let findIndexCalls = 0;
  const origQuerySelector = document.querySelector.bind(document);
  const origFindIndex = Array.prototype.findIndex;
  document.querySelector = (...args) => {
    querySelectorCalls += 1;
    return origQuerySelector(...args);
  };
  Array.prototype.findIndex = function wrappedFindIndex(...args) {
    findIndexCalls += 1;
    return origFindIndex.apply(this, args);
  };

  try {
    for (let frame = 1; frame <= 10; frame += 1) {
      act(() => {
        chatRuntimeStore.scheduleStreamingText('conv-regen', `Regenerated chunk ${frame}`, token);
        flushRaf();
        flushRaf();
      });
    }
  } finally {
    document.querySelector = origQuerySelector;
    Array.prototype.findIndex = origFindIndex;
    chatRuntimeStore.finishStream('conv-regen', { token, clearRegenerationState: true });
    chatRuntimeStore.reset();
    cleanup();
  }

  assert.equal(querySelectorCalls, 0, 'per-frame measurement must not call document.querySelector');
  assert.equal(findIndexCalls, 0, 'per-frame measurement must not call filtered.findIndex');
  assert.ok(measuredElements.length >= 10, `measureElement should run on streaming frames, got ${measuredElements.length}`);
  assert.ok(measuredElements.every(el => el === activeRowEl), 'measureElement must receive the tracked active row element');
});
