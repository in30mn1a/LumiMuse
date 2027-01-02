const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

const restoreDom = installDomTestEnvironment();
registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

global.IS_REACT_ACT_ENVIRONMENT = true;
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 1 });
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 1 });
if (typeof window !== 'undefined' && window.Element && !window.Element.prototype.scrollIntoView) {
  window.Element.prototype.scrollIntoView = () => {};
}
global.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
global.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };

const React = require('react');
// 这两个包只有 ESM 版本，Node 20.18 不能 require；本文件不测 Markdown 渲染，用桩代替。
const mocks = {
  'react-markdown': { __esModule: true, default: ({ children }) => React.createElement('div', null, children) },
  'remark-gfm': { __esModule: true, default: () => {} },
};
const originalLoad = Module._load;
Module._load = function load(request, ...args) {
  if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
  return originalLoad.call(this, request, ...args);
};
const { act, fireEvent, render, renderHook, waitFor, within } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const zh = require('../src/lib/i18n.ts').default.zh;
const en = require('../src/lib/i18n.ts').default.en;
const { chatRuntimeStore, resetChat, seedChat } = require('./helpers/chat-session-fixture.cjs');
const { useChatSession } = require('../src/hooks/chat/useChatSession.ts');
const ChatInput = require('../src/components/chat/ChatInput.tsx').default;
const ChatMessageList = require('../src/components/chat/ChatMessageList.tsx').default;
const { I18nProvider } = require('../src/lib/i18n-context.tsx');

test.afterEach(async () => {
  await cleanupReactDomTestEnvironment(() => {});
  global.IS_REACT_ACT_ENVIRONMENT = true;
  resetChat();
});

test.after(() => {
  delete global.IS_REACT_ACT_ENVIRONMENT;
  Module._load = originalLoad;
  restoreDom();
});

test('点击建议填入输入框：空草稿直接填入，已有草稿换行追加不丢失，焦点和光标在末尾', () => {
  const sent = [];
  let handle = null;
  function Harness() {
    const ref = React.useRef(null);
    handle = ref;
    return React.createElement(ChatInput, { ref, onSend: text => sent.push(text), onOpenPills: () => {} });
  }
  render(React.createElement(Harness));
  const textarea = document.querySelector('textarea');
  assert.ok(textarea);

  act(() => handle.current.insertDraft('第一条'));
  assert.equal(textarea.value, '第一条');
  assert.equal(document.activeElement === textarea, true);
  assert.equal(textarea.selectionStart, '第一条'.length);
  assert.equal(textarea.selectionEnd, '第一条'.length);

  act(() => handle.current.insertDraft('「第二条」'));
  assert.equal(textarea.value, '第一条\n「第二条」');
  assert.equal(document.activeElement === textarea, true);
  assert.equal(textarea.selectionStart, textarea.value.length);
  assert.equal(textarea.selectionEnd, textarea.value.length);

  // 模拟用户手改草稿后继续追加建议
  fireEvent.change(textarea, { target: { value: '我自己写的草稿' } });
  act(() => handle.current.insertDraft('第三句'));
  assert.equal(textarea.value, '我自己写的草稿\n第三句');
  assert.equal(textarea.selectionEnd, textarea.value.length);
  assert.deepEqual(sent, [], '点击填入绝不能触发发送');

  // 同一批次内连续点两条建议也不丢第一条
  fireEvent.change(textarea, { target: { value: '' } });
  act(() => {
    handle.current.insertDraft('甲');
    handle.current.insertDraft('乙');
  });
  assert.equal(textarea.value, '甲\n乙');
  assert.equal(textarea.selectionStart, textarea.value.length);
  assert.equal(textarea.selectionEnd, textarea.value.length);
});

test('建议按钮与刷新按钮：功能未开启且无建议时不显示；刷新/发送图标区点击区不小于 40×40', () => {
  const baseProps = {
    visibleMessages: [],
    showTimestamps: false,
    renderMarkdown: false,
    character: { id: 'c1', name: '小光' },
    versionInfoByMessageId: new Map(),
    history: {
      hasOlderMessages: false,
      loadingOlderMessages: false,
      onLoadOlder: () => {},
    },
    streaming: {
      isStreamingHere: false,
      hiddenMessageId: null,
      streamingTargetId: null,
      streamingInsertAfterUserId: null,
    },
    scroll: {
      messagesEndRef: React.createRef(),
      topSentinelRef: React.createRef(),
      scrollContainerRef: React.createRef(),
      highlightedId: null,
      activeScrollTargetId: null,
      searchHighlight: null,
    },
    actions: {
      onEdit: () => {},
      onDelete: () => {},
      onRegenerate: () => {},
      onSwitchVersion: () => {},
      onDeleteWebSearch: () => {},
    },
    images: {
      onGenerateImage: () => {},
      generatingImageMessageIds: new Set(),
      onDeleteImage: () => {},
      onEditImagePrompt: () => {},
      onSetPrimaryImage: () => {},
    },
  };

  // 未开启功能（canRefresh=false）且没有建议：整个建议区（含刷新、错误提示）都不渲染
  const renderList = props => render(React.createElement(I18nProvider, null, React.createElement(ChatMessageList, props)));
  const offView = renderList({
    ...baseProps,
    quickReplies: { canRefresh: false, onRefresh: undefined, status: 'idle', onSend: () => {} },
  });
  assert.ok(offView.queryByRole('button', { name: new RegExp(zh['chat.refreshSuggestions']) }) === null);
  assert.equal(offView.container.querySelector('[role="group"]') === null, true);
  offView.unmount();

  // 末条是用户发言（canRefresh=false）且加载中状态残留：没有建议也不显示刷新
  const tailUserView = renderList({
    ...baseProps,
    quickReplies: { canRefresh: false, onRefresh: undefined, status: 'loading', onSend: () => {} },
  });
  assert.equal(tailUserView.container.textContent.includes(zh['chat.refreshingSuggestions']), false);
  tailUserView.unmount();

  // 开启功能且有建议：刷新按钮 + 发送图标都有 min-h-10/min-w-10（40×40 起点）
  const onView = renderList({
    ...baseProps,
    quickReplies: {
      items: ['第一条', '第二条'],
      status: 'ready',
      canRefresh: true,
      onRefresh: () => {},
      onSend: () => {},
    },
  });
  const refreshBtn = onView.getByRole('button', { name: zh['chat.refreshSuggestions'] });
  assert.ok(refreshBtn.className.includes('min-h-[40px]'), `刷新按钮需 min-h-[40px]，实际: ${refreshBtn.className}`);
  assert.ok(refreshBtn.className.includes('min-w-[40px]'), `刷新按钮需 min-w-[40px]，实际: ${refreshBtn.className}`);

  const group = onView.getByRole('group', { name: zh['chat.quickReplies'] });
  const sendButtons = group.querySelectorAll('button[title]');
  for (const btn of group.querySelectorAll('button')) {
    if (btn.getAttribute('aria-label')?.startsWith('直接发送') || btn.title === zh['chat.sendSuggestion']) {
      assert.ok(btn.className.includes('min-h-[40px]') && btn.className.includes('min-w-[40px]'), `发送按钮点击区需 ≥40×40: ${btn.className}`);
    }
  }
  assert.ok(sendButtons.length >= 2);
  onView.unmount();
});

test('设置页「回复建议」提示文案中英文都与新行为一致，不再写「点击即可发送」', () => {
  assert.ok(!zh['editor.replySuggestionsHint'].includes('点击即可发送'));
  assert.ok(zh['editor.replySuggestionsHint'].includes('草稿'));
  assert.ok(!en['editor.replySuggestionsHint'].includes('Tap one to send it'));
  assert.ok(/draft/i.test(en['editor.replySuggestionsHint']));
});

function mockSessionFetch(t, initialMessages, refreshImpl) {
  const state = { messages: [...initialMessages] };
  t.mock.method(global, 'fetch', async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/settings') return Response.json({ model: 'gpt-test' });
    if (url.pathname === '/api/conversations') {
      return Response.json([{ id: 'conv-1', character_id: 'char-1', title: 'c', created_at: '', updated_at: '' }]);
    }
    if (url.pathname === '/api/memories') return Response.json({ count: 0, tokenEstimate: 0 });
    if (url.pathname === '/api/conversations/conv-1/reply-suggestions') {
      return refreshImpl(init?.signal);
    }
    if (url.pathname === '/api/messages') {
      return Response.json({ messages: state.messages, hasMore: false, oldestSeq: null, totalTokens: 10 });
    }
    throw new Error(`Unexpected fetch ${url.pathname}`);
  });
  return state;
}

function makeSessionMessages(tailContent = '角色最新台词') {
  const base = {
    conversation_id: 'conv-1',
    token_count: 5,
    created_at: '2026-06-06T12:00:00.000Z',
  };
  return [
    { ...base, id: 'u-last', role: 'user', content: '用户最后一句', metadata: {} },
    { ...base, id: 'a-last', role: 'assistant', content: tailContent, metadata: { activeVersion: 0 } },
  ];
}

test('useChatSession：刷新 loading 和刷新失败都保留原三条建议，只有成功才替换', async t => {
  const initial = makeSessionMessages();
  const originalSuggestions = {
    messageId: 'a-last',
    version: 0,
    sourceContent: '角色最新台词',
    items: ['原建议一', '原建议二', '原建议三'],
  };

  let deferredResolve = null;
  let mode = 'hang';
  mockSessionFetch(t, initial, signal => {
    if (mode === 'hang') {
      return new Promise(resolve => {
        deferredResolve = resolve;
        signal?.addEventListener('abort', () => resolve(Response.json({ error: 'aborted' }, { status: 499 })));
      });
    }
    if (mode === 'fail') {
      return Promise.resolve(Response.json({ error: 'upstream failed' }, { status: 502 }));
    }
    return Promise.resolve(Response.json({
      messageId: 'a-last',
      version: 0,
      items: ['新建议一', '新建议二', '新建议三'],
    }));
  });

  seedChat('char-1', 'conv-1', initial);
  const seedStream = chatRuntimeStore.beginStream('conv-1');
  chatRuntimeStore.finishStream('conv-1', {
    token: seedStream.token,
    replySuggestions: originalSuggestions,
    clearRegenerationState: true,
  });

  const character = { id: 'char-1', name: '小满', reply_suggestions_enabled: true };
  const { result } = renderHook(() => useChatSession({ character, conversationId: 'conv-1' }));
  await waitFor(() => assert.deepEqual(result.current.messageList.quickReplies.items, ['原建议一', '原建议二', '原建议三']));

  // 1. 开始刷新：进入 loading，但原三条建议仍在
  act(() => {
    void result.current.messageList.quickReplies.onRefresh();
  });
  await waitFor(() => assert.equal(result.current.messageList.quickReplies.status, 'loading'));
  assert.deepEqual(result.current.messageList.quickReplies.items, ['原建议一', '原建议二', '原建议三'], 'loading 期间原三条必须保留');

  // 2. 刷新失败：原三条仍保留，状态变 error
  mode = 'fail';
  deferredResolve(Response.json({ error: 'upstream failed' }, { status: 502 }));
  await waitFor(() => assert.equal(result.current.messageList.quickReplies.status, 'error'));
  assert.deepEqual(result.current.messageList.quickReplies.items, ['原建议一', '原建议二', '原建议三'], '失败期间原三条必须保留');

  // 3. 再次刷新成功：替换为新三条
  mode = 'ok';
  await act(async () => {
    await result.current.messageList.quickReplies.onRefresh();
  });
  assert.deepEqual(result.current.messageList.quickReplies.items, ['新建议一', '新建议二', '新建议三']);
  assert.equal(result.current.messageList.quickReplies.status, 'ready');
});

test('useChatSession：当前没有建议时（如重新打开页面后）点刷新也显示生成中，取消后恢复，成功后给出建议', async t => {
  const initial = makeSessionMessages();
  let resolveRefresh = null;
  mockSessionFetch(t, initial, () => new Promise(resolve => { resolveRefresh = resolve; }));
  seedChat('char-1', 'conv-1', initial);

  const character = { id: 'char-1', name: '小满', reply_suggestions_enabled: true };
  const { result } = renderHook(() => useChatSession({ character, conversationId: 'conv-1' }));
  await waitFor(() => assert.equal(result.current.messageList.quickReplies.canRefresh, true));
  assert.equal(result.current.messageList.quickReplies.items, undefined);

  act(() => { void result.current.messageList.quickReplies.onRefresh(); });
  assert.equal(result.current.messageList.quickReplies.status, 'loading');

  act(() => { chatRuntimeStore.abortSuggestionRefresh('conv-1'); });
  assert.equal(result.current.messageList.quickReplies.status, 'idle');
  assert.equal(chatRuntimeStore.getConvSnapshot('conv-1').replySuggestionTargetId, null);

  act(() => { void result.current.messageList.quickReplies.onRefresh(); });
  assert.equal(result.current.messageList.quickReplies.status, 'loading');
  await act(async () => {
    resolveRefresh(Response.json({ messageId: 'a-last', version: 0, items: ['新建议一', '新建议二', '新建议三'] }));
  });
  await waitFor(() => assert.deepEqual(result.current.messageList.quickReplies.items, ['新建议一', '新建议二', '新建议三']));
  assert.equal(result.current.messageList.quickReplies.status, 'ready');
});

test('useChatSession：角色未开启回复建议功能时，即使历史接口或运行时残留状态也不显示刷新', async t => {
  const initial = makeSessionMessages();
  mockSessionFetch(t, initial, () => Response.json({}));
  seedChat('char-1', 'conv-1', initial);

  const character = { id: 'char-1', name: '小满', reply_suggestions_enabled: false };
  const { result } = renderHook(() => useChatSession({ character, conversationId: 'conv-1' }));
  await waitFor(() => assert.equal(result.current.activeConversation?.id, 'conv-1'));
  assert.equal(result.current.messageList.quickReplies.canRefresh, false);
  assert.equal(result.current.messageList.quickReplies.items, undefined);
});
