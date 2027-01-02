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
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 1 });
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 1 });
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1 });
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 1 });

const { cleanup, render, within } = require('@testing-library/react');
const userEvent = require('@testing-library/user-event').default;

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;
const t = key => key;

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

function loadTs(module, filename) {
  module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText, filename);
}
require.extensions['.ts'] = loadTs;
require.extensions['.tsx'] = loadTs;

const bubbleClicks = [];
const bubbleProps = new Map();
Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === '@/lib/i18n-context') return { useTranslation: () => ({ t }) };
  if (request === 'next/link') {
    return {
      __esModule: true,
      default: ({ children, href, ...props }) => React.createElement('a', { href, ...props }, children),
    };
  }
  if (request === './MessageBubble') {
    // 气泡替身：带一个自己的操作按钮，用来确认多选时它点不到
    return {
      __esModule: true,
      default: props => {
        const { message } = props;
        bubbleProps.set(message.id, props);
        return React.createElement('div', { 'data-testid': `bubble-${message.id}` },
          React.createElement('span', null, message.content),
          React.createElement('button', { type: 'button', onClick: () => bubbleClicks.push(message.id) }, `edit-${message.id}`),
        );
      },
    };
  }
  if (request === './StreamingMessageBubble') {
    return {
      __esModule: true,
      default: () => React.createElement('div', { 'data-testid': 'streaming-bubble' }),
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

let ChatMessageList;
let ChatHeader;
let MessageSelectionBar;
try {
  ChatMessageList = require('../src/components/chat/ChatMessageList.tsx').default;
  ChatHeader = require('../src/components/chat/ChatHeader.tsx').default;
  MessageSelectionBar = require('../src/components/chat/MessageSelectionBar.tsx').default;
} finally {
  Module._load = originalLoad;
}
const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');

function message(id, role, content) {
  return { id, conversation_id: 'conv-a', role, content, created_at: '2026-12-01T00:00:00.000Z', metadata: {} };
}

function listProps({ streaming, ...overrides } = {}) {
  return {
    visibleMessages: [
      message('m1', 'user', 'first question'),
      message('m2', 'assistant', 'first answer'),
      message('m3', 'user', 'second question'),
    ],
    showTimestamps: false,
    renderMarkdown: false,
    character: { id: 'character', name: 'Alice', avatar_url: null },
    versionInfoByMessageId: new Map(),
    history: { hasOlderMessages: false, loadingOlderMessages: false, onLoadOlder() {} },
    streaming: {
      isStreamingHere: false,
      hiddenMessageId: null,
      streamingTargetId: null,
      streamingInsertAfterUserId: null,
      ...streaming,
    },
    scroll: {
      messagesEndRef: { current: null },
      topSentinelRef: { current: null },
      scrollContainerRef: { current: null },
      highlightedId: null,
      activeScrollTargetId: null,
      searchHighlight: null,
    },
    actions: {
      onEdit() {}, onEditAndRegenerate() {}, onDelete() {}, onBranchFromHere() {}, onRegenerate() {},
      onRegenerateFromHere() {}, onSwitchVersion() {}, onDeleteWebSearch() {},
    },
    images: {
      generatingImageMessageIds: new Set(),
      onGenerateImage() {}, onDeleteImage() {}, onEditImagePrompt() {}, onSetPrimaryImage() {},
    },
    ...overrides,
  };
}

function headerProps(overrides = {}) {
  const noop = () => {};
  return {
    character: { id: 'character', name: 'Alice', avatar_url: null },
    activeConversation: { id: 'conv-a', title: 'Conversation' },
    memoryCount: 0,
    isStreamingHere: false,
    creating: false,
    summarizing: false,
    duplicating: false,
    canSelectMessages: true,
    onOpenConvDrawer: noop,
    onNewChat: noop,
    onRename: noop,
    onSummarize: noop,
    onDuplicate: noop,
    onSelectMessages: noop,
    onOpenImageManager: noop,
    onRequestDelete: noop,
    ...overrides,
  };
}

test.afterEach(() => {
  cleanup();
  bubbleClicks.length = 0;
  bubbleProps.clear();
});

test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
  Module._resolveFilename = originalResolveFilename;
});

test('outside select mode messages render as plain bubbles without checkboxes', () => {
  const view = render(React.createElement(ChatMessageList, listProps()));
  assert.ok(view.getByTestId('bubble-m1'));
  assert.equal(view.queryAllByRole('checkbox').length, 0);
});

test('a reply inserted after a user message has vertical separation from that bubble', () => {
  const view = render(React.createElement(ChatMessageList, listProps({
    streaming: { isStreamingHere: true, streamingInsertAfterUserId: 'm1' },
  })));
  const streamingBubble = view.getByTestId('streaming-bubble');
  assert.match(streamingBubble.parentElement.className, /\bpt-4\b/);
});

test('recreating the prop groups keeps bubble props identical and does not resubscribe to streaming text', t => {
  const subscribe = t.mock.method(chatRuntimeStore, 'subscribeStreamingText');
  const base = listProps({
    activeConvId: 'conv-a',
    streaming: { isStreamingHere: true, streamingInsertAfterUserId: 'm1' },
  });
  // ChatView 每次渲染都会新建组对象，组内的字段引用不变
  const regrouped = () => ({
    ...base,
    history: { ...base.history },
    streaming: { ...base.streaming },
    scroll: { ...base.scroll },
    actions: { ...base.actions },
    images: { ...base.images },
    quickReplies: { onSend() {} },
    selection: { selectMode: false },
  });
  const view = render(React.createElement(ChatMessageList, regrouped()));
  const before = new Map(bubbleProps);
  assert.deepEqual([...before.keys()], ['m1', 'm2', 'm3']);
  const { generatingImageMessageIds: _ids, ...imageCallbacks } = base.images;
  for (const [name, callback] of Object.entries({ ...base.actions, ...imageCallbacks })) {
    assert.equal(before.get('m2')[name], callback, `${name} must reach MessageBubble untouched`);
  }

  view.rerender(React.createElement(ChatMessageList, regrouped()));
  for (const [id, previous] of before) {
    const next = bubbleProps.get(id);
    assert.notEqual(next, previous, 'the list must have re-rendered');
    const changed = Object.keys(next).filter(name => !Object.is(next[name], previous[name]));
    assert.deepEqual(changed, [], `memo(MessageBubble) must be able to skip ${id}`);
  }
  assert.equal(subscribe.mock.callCount(), 1, 'the streaming measure effect must not re-run');
});

test('select mode turns every message into one checkbox and blocks the bubble actions', async () => {
  const user = userEvent.setup();
  const toggles = [];
  const view = render(React.createElement(ChatMessageList, listProps({
    selection: {
      selectMode: true,
      selectedIds: new Set(['m2']),
      onToggleSelect: (id, extendRange) => toggles.push([id, extendRange]),
    },
  })));

  const boxes = view.getAllByRole('checkbox');
  assert.equal(boxes.length, 3);
  assert.deepEqual(boxes.map(box => box.getAttribute('aria-checked')), ['false', 'true', 'false']);
  assert.equal(boxes[0].getAttribute('aria-label'), 'message.selectMessageLabel'.replace('{name}', 'message.you').replace('{preview}', 'first question'));
  assert.equal(boxes[1].getAttribute('aria-label'), 'message.selectMessageLabel'.replace('{name}', 'Alice').replace('{preview}', 'first answer'));

  // 气泡整体被 inert 包住，里面的按钮不进 Tab 序列
  const bubble = view.getByTestId('bubble-m1');
  assert.ok(bubble.closest('[inert]'), 'bubble content should be inert in select mode');

  await user.click(boxes[0]);
  await user.keyboard('{Shift>}');
  await user.click(boxes[2]);
  await user.keyboard('{/Shift}');
  assert.deepEqual(toggles, [['m1', false], ['m3', true]]);
  assert.deepEqual(bubbleClicks, []);
});

test('header menu offers message selection only when there is something to select', async () => {
  const user = userEvent.setup();
  let started = 0;
  const view = render(React.createElement(ChatHeader, headerProps({ onSelectMessages: () => { started += 1; } })));

  await user.click(view.getByRole('button', { name: 'common.more' }));
  await user.click(within(view.getByRole('menu')).getByRole('menuitem', { name: 'chat.selectMessages' }));
  assert.equal(started, 1);
  assert.equal(view.queryByRole('menu'), null);

  view.rerender(React.createElement(ChatHeader, headerProps({ canSelectMessages: false })));
  await user.click(view.getByRole('button', { name: 'common.more' }));
  const item = within(view.getByRole('menu')).getByRole('menuitem', { name: 'chat.selectMessages' });
  assert.equal(item.disabled, true);
});

test('selection bar reflects the count and wires select-all, cancel and delete', async () => {
  const user = userEvent.setup();
  const calls = [];
  const handlers = {
    onToggleAll: () => calls.push('toggle-all'),
    onCancel: () => calls.push('cancel'),
    onDelete: () => calls.push('delete'),
  };

  const view = render(React.createElement(MessageSelectionBar, {
    selectedCount: 0, selectableCount: 3, deleting: false, ...handlers,
  }));
  const toolbar = view.getByRole('toolbar', { name: 'message.selectToolbar' });
  assert.ok(within(toolbar).getByText('message.selectHint'));
  assert.equal(within(toolbar).getByRole('button', { name: 'common.delete' }).disabled, true);

  view.rerender(React.createElement(MessageSelectionBar, {
    selectedCount: 2, selectableCount: 3, deleting: false, ...handlers,
  }));
  assert.ok(within(toolbar).getByText('message.selectedCount'.replace('{count}', '2')));
  await user.click(within(toolbar).getByRole('button', { name: 'message.selectAll' }));
  await user.click(within(toolbar).getByRole('button', { name: 'common.delete' }));
  await user.click(within(toolbar).getByRole('button', { name: 'common.cancel' }));
  assert.deepEqual(calls, ['toggle-all', 'delete', 'cancel']);

  view.rerender(React.createElement(MessageSelectionBar, {
    selectedCount: 3, selectableCount: 3, deleting: true, ...handlers,
  }));
  assert.ok(within(toolbar).getByRole('button', { name: 'message.deselectAll' }));
  for (const button of within(toolbar).getAllByRole('button')) {
    assert.equal(button.disabled, true, 'nothing is clickable while the delete is in flight');
  }
});

test('chat view keeps the composer mounted while selecting so drafts survive', () => {
  const source = fs.readFileSync(path.join(root, 'src/components/chat/ChatView.tsx'), 'utf8');
  assert.match(source, /<div className=\{selectingMessages \? 'hidden' : 'contents'\}>\s*<ChatInput/);
  assert.match(source, /\{selectingMessages && \(\s*<MessageSelectionBar/);
});
