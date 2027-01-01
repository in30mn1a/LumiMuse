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
const { act, cleanup, render, renderHook, waitFor } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;
const originalFetch = global.fetch;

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
const translations = require('../src/lib/i18n.ts').default.zh;
const translate = key => key === 'chat.memoryExtractFailedDetail' ? translations[key] : key;
const toasts = [];
const showToast = (message, type) => toasts.push({ message, type });

let latestHeader = null;
let latestInput = null;
let latestList = null;
let latestModals = null;
let latestConfirmModals = [];
let latestSidebar = null;
let latestSearch = null;
let latestDrawer = null;
const abortedImageConvs = [];
const imageActions = { handleGenerateImage: noop, maybeAutoGenerateImageFromMessages: noop };

const scrollControllerStub = {
  highlightedId: null,
  activeScrollTargetId: null,
  messagesEndRef: { current: null },
  topSentinelRef: { current: null },
  scrollContainerRef: { current: null },
  markSkipNextScroll: noop,
  requestScrollToBottom: noop,
  markTargetForScroll: noop,
  markScrollToBottomOnLoad: noop,
  isMessageListNearBottom: () => true,
  scrollToBottom: noop,
};

const mocks = {
  '@/lib/i18n-context': { useTranslation: () => ({ t: translate }) },
  '@/components/ui/icons': new Proxy({}, { get: () => () => React.createElement('span') }),
  '@/components/ui/Toast': { useToast: () => ({ showToast }) },
  '@/components/sidebar/Sidebar': {
    __esModule: true,
    default: props => { latestSidebar = props; return null; },
  },
  '@/components/search/GlobalSearch': {
    __esModule: true,
    default: props => { latestSearch = props; return null; },
  },
  '@/components/ui/ConfirmModal': {
    __esModule: true,
    default: props => {
      latestConfirmModals.push(props);
      return null;
    },
  },
  '@/lib/token-counter-client': { estimateClientTokens: () => 1 },
  '@/lib/character-image-list-cache': { loadCharacterImageList: async () => [] },
  '@/lib/image-blob-cache': { forgetImageBlobs: async () => {} },
  '@/hooks/chat/useChatScrollController': { useChatScrollController: () => scrollControllerStub },
  '@/hooks/chat/useChatImageGeneration': {
    useChatImageGeneration: () => ({
      ...imageActions,
      generatingImageMessageIds: new Set(),
      handleDeleteImage: noop,
      handleEditImagePrompt: noop,
      handleSetPrimaryImage: noop,
      abortImageRequestsForConversation: convId => abortedImageConvs.push(convId),
    }),
  },
  'next/dynamic': { __esModule: true, default: () => () => null },
  './ImageManagerModal': { __esModule: true, default: () => null },
  './MessageBubble': {
    __esModule: true,
    default: props => React.createElement('div', { 'data-loading-label': props.loadingLabel || '' }),
  },
  './ChatToolbar': { __esModule: true, default: () => null },
  './ConversationListPanels': {
    ConversationDrawer: props => { latestDrawer = props; return null; },
  },
  './ChatHeader': {
    __esModule: true,
    default: props => {
      latestHeader = props;
      return null;
    },
  },
  './ChatInput': {
    __esModule: true,
    default: props => {
      latestInput = props;
      return null;
    },
  },
  './ChatMessageList': {
    __esModule: true,
    default: props => {
      latestList = props;
      return null;
    },
  },
  './ChatModals': {
    __esModule: true,
    default: props => {
      latestModals = props;
      return React.createElement(React.Fragment, null, props.children);
    },
  },
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
  return originalLoad.call(this, request, parent, isMain);
};

const ChatView = require(path.join(root, 'src/components/chat/ChatView.tsx')).default;
const Home = require(path.join(root, 'src/app/page.tsx')).default;
const { chatRuntimeStore } = require(path.join(root, 'src/lib/chat-runtime-store.ts'));
const { clearCharacterDetailCache } = require(path.join(root, 'src/lib/character-detail-cache.ts'));
const {
  clearCachedMessages,
  readCachedMessages,
  writeCachedMessages,
} = require(path.join(root, 'src/lib/chat-message-cache.ts'));
const {
  clearCharacterContext,
  readCharacterContext,
  writeCharacterContext,
} = require(path.join(root, 'src/lib/character-context-cache.ts'));

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createControllableSseResponse() {
  const encoder = new TextEncoder();
  let controllerRef;
  const stream = new ReadableStream({
    start(controller) {
      controllerRef = controller;
    },
  });
  return {
    response: new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    push(chunk) {
      controllerRef.enqueue(encoder.encode(chunk));
    },
    close() {
      controllerRef.close();
    },
  };
}

function makeCharacter(id, extra = {}) {
  return {
    id,
    name: `Char ${id}`,
    avatar_url: null,
    greeting: '',
    ...extra,
  };
}

function makeConversation(characterId, id, extra = {}) {
  return {
    id,
    character_id: characterId,
    title: `Title ${id}`,
    ignore_memory: 0,
    created_at: '2026-08-01T00:00:00.000Z',
    updated_at: '2026-08-01T00:00:00.000Z',
    ...extra,
  };
}

function makeMessage(conversationId, id, seq, role = 'user', content = `msg-${id}`) {
  return {
    id,
    conversation_id: conversationId,
    role,
    content,
    token_count: 2,
    created_at: `2026-08-01T00:00:${String(seq).padStart(2, '0')}.000Z`,
    seq,
    metadata: {},
  };
}

test.beforeEach(() => {
  toasts.length = 0;
  abortedImageConvs.length = 0;
  latestHeader = null;
  latestInput = null;
  latestList = null;
  latestModals = null;
  latestConfirmModals = [];
  latestSidebar = null;
  latestSearch = null;
  latestDrawer = null;
  clearCachedMessages();
  clearCharacterContext();
  chatRuntimeStore.reset();
});

test.afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
  clearCachedMessages();
  clearCharacterContext();
  chatRuntimeStore.reset();
});

test.after(() => {
  Module._load = originalLoad;
  Module._resolveFilename = originalResolveFilename;
  delete global.IS_REACT_ACT_ENVIRONMENT;
  restoreDom();
});

function renderHome(t) {
  const previousStorage = Object.getOwnPropertyDescriptor(global, 'sessionStorage');
  Object.defineProperty(global, 'sessionStorage', { configurable: true, value: window.sessionStorage });
  t.after(() => {
    if (previousStorage) Object.defineProperty(global, 'sessionStorage', previousStorage);
    else delete global.sessionStorage;
  });
  render(React.createElement(Home));
}

for (const action of ['sidebar selection', 'drawer selection', 'sidebar new chat', 'drawer new chat', 'header new chat', 'repeated sidebar new chat']) {
  test(`manual ${action} wins over a pending cross-character search`, async t => {
    const charA = makeCharacter('char-current');
    const charB = makeCharacter('char-search');
    const source = makeConversation(charA.id, 'conv-source');
    const sibling = makeConversation(charA.id, 'conv-sibling');
    const newChat = makeConversation(charA.id, 'conv-new');
    const searchChat = makeConversation(charB.id, 'conv-search');
    const searchGate = deferred();
    const createGate = deferred();
    let createRequests = 0;
    let created = false;
    let searchRequested = false;

    global.fetch = async (url, init = {}) => {
      const path = new URL(url, 'http://localhost');
      if (path.pathname === `/api/characters/${charA.id}`) return json(charA);
      if (path.pathname === `/api/characters/${charB.id}`) {
        searchRequested = true;
        await searchGate.promise;
        return json(charB);
      }
      if (path.pathname === '/api/settings') return json({ model: 'm' });
      if (path.pathname === '/api/conversations' && init.method === 'POST') {
        assert.equal(JSON.parse(init.body).character_id, charA.id);
        createRequests += 1;
        await createGate.promise;
        created = true;
        return json(newChat, 201);
      }
      if (path.pathname === '/api/conversations') {
        const rows = path.searchParams.get('character_id') === charB.id
          ? [searchChat]
          : created ? [newChat, source, sibling] : [source, sibling];
        return json(rows, 200, { 'X-Has-More': 'false' });
      }
      if (path.pathname === '/api/memories') return json({ count: 0, tokenEstimate: 0 });
      if (path.pathname === '/api/messages') return json({ messages: [], hasMore: false, oldestSeq: null });
      throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
    };

    renderHome(t);
    await act(async () => { latestSidebar.onCharacterSelect(charA.id, charA); });
    await waitFor(() => assert.equal(latestSidebar.chat?.activeConversationId, source.id));
    let searchJump;
    act(() => { searchJump = latestSearch.onConversationSelect(charB.id, searchChat.id, 'search-target'); });
    assert.equal(searchRequested, true);
    if (action.startsWith('drawer')) {
      act(() => { latestHeader.onOpenConvDrawer(); });
      await waitFor(() => assert.equal(latestDrawer?.open, true));
    }
    const navigate = {
      'sidebar selection': () => latestSidebar.chat.onSelectConversation(sibling.id),
      'drawer selection': () => latestDrawer.onSelect(sibling.id),
      'sidebar new chat': () => latestSidebar.chat.onNewChat(),
      'drawer new chat': () => latestDrawer.onNewChat(),
      'header new chat': () => latestHeader.onNewChat(),
      'repeated sidebar new chat': () => {
        latestSidebar.chat.onNewChat();
        latestSidebar.chat.onNewChat();
      },
    };
    act(() => { navigate[action](); });
    const selecting = action.endsWith('selection');
    assert.equal(createRequests, selecting ? 0 : 1);
    if (selecting) await waitFor(() => assert.equal(latestSidebar.chat?.activeConversationId, sibling.id));

    await act(async () => { searchGate.resolve(); await searchJump; });
    assert.equal(latestSidebar.selectedCharacterId, charA.id);
    await act(async () => { createGate.resolve(); });
    assert.equal(latestSidebar.chat?.activeConversationId, selecting ? sibling.id : newChat.id);
  });
}

for (const operation of ['new chat', 'linked branch']) {
  for (const scope of ['same conversation', 'another character']) {
    test(`a later search of ${scope} keeps its selection during ${operation}`, async t => {
      const charA = makeCharacter('char-current');
      const charB = makeCharacter('char-search');
      const source = makeConversation(charA.id, 'conv-source');
      const created = makeConversation(charA.id, 'conv-created');
      const searchConv = makeConversation(charB.id, 'conv-search');
      const createGate = deferred();
      const searchGate = deferred();
      let createStarted = false;
      let createFinished = false;
      let creationRefreshFinished = false;
      const otherCharacter = scope === 'another character';
      const targetConversation = otherCharacter ? searchConv : source;
      const createPath = operation === 'new chat' ? '/api/conversations' : `/api/conversations/${source.id}/duplicate`;

      global.fetch = async (url, init = {}) => {
        const path = new URL(url, 'http://localhost');
        if (path.pathname === `/api/characters/${charA.id}`) return json(charA);
        if (path.pathname === `/api/characters/${charB.id}`) {
          await searchGate.promise;
          return json(charB);
        }
        if (path.pathname === '/api/settings') return json({ model: 'm' });
        if (path.pathname === createPath && init.method === 'POST') {
          createStarted = true;
          await createGate.promise;
          createFinished = true;
          return json(created, 201);
        }
        if (path.pathname === '/api/conversations') {
          const rows = path.searchParams.get('character_id') === charB.id
            ? [searchConv]
            : createFinished ? [created, source] : [source];
          if (rows[0] === created) creationRefreshFinished = true;
          return json(rows, 200, { 'X-Has-More': 'false' });
        }
        if (path.pathname === '/api/memories') return json({ count: 0, tokenEstimate: 0 });
        if (path.pathname === '/api/messages') {
          const messages = path.searchParams.get('conversation_id') === targetConversation.id
            ? [makeMessage(targetConversation.id, 'target', 1)] : [];
          return json({ messages, hasMore: false, oldestSeq: messages[0]?.seq ?? null });
        }
        throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
      };

      renderHome(t);
      await act(async () => { latestSidebar.onCharacterSelect(charA.id, charA); });
      await waitFor(() => assert.equal(latestSidebar.chat?.activeConversationId, source.id));
      if (operation === 'linked branch') {
        act(() => { latestHeader.onDuplicate(); });
        await waitFor(() => assert.equal(latestModals.duplicateOpen, true));
        act(() => { void latestModals.onConfirmDuplicate('linked'); });
      } else {
        act(() => { latestHeader.onNewChat(); });
      }
      assert.equal(createStarted, true);

      let searchJump;
      act(() => {
        searchJump = latestSearch.onConversationSelect(targetConversation.character_id, targetConversation.id, 'target');
      });
      if (!otherCharacter) await act(() => searchJump);
      await act(async () => { createGate.resolve(); });
      await waitFor(() => {
        assert.equal(creationRefreshFinished, true);
        assert.ok(latestSidebar.chat.conversations.some(row => row.id === created.id));
      });
      assert.equal(latestSidebar.chat.activeConversationId, source.id);

      await act(async () => { searchGate.resolve(); await searchJump; });
      assert.equal(latestSidebar.chat.activeConversationId, targetConversation.id);
    });
  }
}

test('并发回复按对话隔离文本、用量、联网状态和停止操作，同一轮不重复发送或重载', async () => {
  const charA = makeCharacter('char-ws');
  const convA = makeConversation('char-ws', 'conv-a');
  const convB = makeConversation('char-ws', 'conv-b');
  const streamA = createControllableSseResponse();
  const streamB = createControllableSseResponse();
  const sends = [];
  const messageGets = [];
  let sidebarChat = null;

  global.fetch = async (url, init = {}) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/settings') return json({ model: 'm' });
    if (u.pathname === '/api/conversations') return json([convA, convB], 200, { 'X-Has-More': 'false' });
    if (u.pathname === '/api/memories') return json({ count: 0, tokenEstimate: 0 });
    if (u.pathname === '/api/messages') {
      messageGets.push(u.searchParams.get('conversation_id'));
      return json({ messages: [], hasMore: false, oldestSeq: null, unextractedCount: 0, totalTokens: 0 });
    }
    if (u.pathname === '/api/chat') {
      const body = JSON.parse(init.body);
      sends.push({ id: body.conversation_id, signal: init.signal });
      return body.conversation_id === 'conv-a' ? streamA.response : streamB.response;
    }
    throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
  };

  render(React.createElement(ChatView, {
    character: charA,
    conversationId: 'conv-a',
    onSidebarChatChange: chat => { sidebarChat = chat; },
  }));

  await waitFor(() => assert.equal(sidebarChat?.activeConversationId, 'conv-a'));

  let sendA;
  let sendB;
  act(() => {
    sendA = latestInput.onSend('hello a');
    void latestInput.onSend('duplicate');
  });
  assert.deepEqual(sends.map(s => s.id), ['conv-a']);

  act(() => {
    streamA.push('event: search\ndata: {"status":"searching"}\n\n');
  });
  await waitFor(() => assert.equal(latestList.webSearching, true));

  act(() => { sidebarChat.onSelectConversation('conv-b'); });
  await waitFor(() => assert.equal(sidebarChat.activeConversationId, 'conv-b'));
  assert.equal(latestInput.isGenerating, false);
  assert.equal(latestList.webSearching, false);

  act(() => { sendB = latestInput.onSend('hello b'); });
  assert.deepEqual(sends.map(s => s.id), ['conv-a', 'conv-b']);
  act(() => {
    streamB.push('event: search\ndata: {"status":"searching"}\n\n');
    streamB.push('event: search\ndata: {"status":"done"}\n\n');
    streamB.push('event: chunk\ndata: {"text":"reply b"}\n\n');
    streamB.push('event: usage\ndata: {"prompt_tokens":202,"completion_tokens":2}\n\n');
  });
  await waitFor(() => assert.equal(chatRuntimeStore.getStreamingText(latestList.activeConvId), 'reply b'));
  act(() => {
    streamA.push('event: chunk\ndata: {"text":"late a"}\n\n');
    streamA.push('event: usage\ndata: {"prompt_tokens":101,"completion_tokens":1}\n\n');
  });
  await waitFor(() => assert.equal(chatRuntimeStore.getConvSnapshot('conv-a').streamingText, 'late a'));
  assert.equal(chatRuntimeStore.getStreamingText(latestList.activeConvId), 'reply b');
  assert.equal(latestHeader.status.props.tokenCount, 202);
  assert.deepEqual(messageGets, ['conv-a', 'conv-b']);

  act(() => { latestInput.onStop(); });
  assert.deepEqual(sends.map(s => s.signal.aborted), [false, true]);
  act(() => { sidebarChat.onSelectConversation('conv-a'); });
  await waitFor(() => assert.equal(sidebarChat.activeConversationId, 'conv-a'));
  // 模拟 B 在切回 A 后才结束，不能清空 A 的流式气泡。
  await act(async () => { streamB.close(); await sendB; });
  assert.equal(latestInput.isGenerating, true);
  assert.equal(chatRuntimeStore.getStreamingText(latestList.activeConvId), 'late a');
  assert.equal(latestHeader.status.props.tokenCount, 101);
  assert.equal(latestList.webSearching, true);

  act(() => {
    streamA.push('event: chunk\ndata: {"text":"reply a"}\n\n');
    streamA.close();
  });
  await act(async () => { await sendA; });
  assert.equal(latestInput.isGenerating, false);
  assert.equal(chatRuntimeStore.getStreamingText(latestList.activeConvId), '');
  assert.equal(latestList.webSearching, false);
  assert.equal(latestHeader.status.props.tokenCount, 101);
});

function renderSingleConversation(routes) {
  const character = makeCharacter('char');
  const conversation = makeConversation(character.id, 'conv');
  global.fetch = async (url, init) => {
    const u = new URL(url, 'http://localhost');
    if (routes[u.pathname]) return routes[u.pathname](u, init);
    if (u.pathname === '/api/settings') return json({ model: 'm' });
    if (u.pathname === '/api/conversations') return json([conversation]);
    if (u.pathname === '/api/memories') return json({ count: 0, tokenEstimate: 0 });
    if (u.pathname === '/api/messages') return json([]);
    throw new Error(`Unexpected fetch ${url}`);
  };
  return render(React.createElement(ChatView, { character, conversationId: conversation.id }));
}

test('消息首屏加载失败时显示错误和提示，不能当成空对话', async () => {
  const gate = deferred();
  const view = renderSingleConversation({ '/api/messages': () => gate.promise });
  assert.equal(latestList.loadingThread, true);
  await act(async () => gate.resolve(json({ error: 'message offline' }, 503)));
  assert.match((await view.findByRole('alert')).textContent, /chat\.messageLoadFailed: message offline/);
  await waitFor(() => assert.equal(latestList.loadingThread, false));
  assert.equal(latestList.loadFailed, true);
  assert.deepEqual(toasts, [{ type: 'error', message: 'chat.messageLoadFailed: message offline' }]);
});

test('对话与消息后台刷新失败时保留缓存内容并报告错误', async () => {
  const conv = makeConversation('char', 'conv', { title: 'cached' });
  writeCharacterContext('char', {
    conversations: [conv],
    totalConversations: 1,
    hasMoreConversations: false,
    memorySummary: { count: 0, tokenEstimate: 0 },
  });
  writeCachedMessages('conv', { messages: [makeMessage('conv', 'cached', 1)], hasMore: false, oldestSeq: 1 });
  const view = renderSingleConversation({
    '/api/conversations': () => json({ error: 'list offline' }, 503),
    '/api/messages': () => json({ error: 'refresh offline' }, 503),
  });
  assert.match((await view.findByRole('alert')).textContent, /chat\.conversationLoadFailed: list offline/);
  await waitFor(() => assert.deepEqual(toasts, [{ type: 'error', message: 'chat.messageLoadFailed: refresh offline' }]));
  assert.equal(latestHeader.activeConversation.title, 'cached');
  assert.deepEqual(latestList.visibleMessages.map(m => m.id), ['cached']);
  assert.equal(latestList.loadFailed, true);
});

test('回到聊天页时只提示真实的计数刷新失败，取消请求不报错', async () => {
  let refreshes = 0;
  renderSingleConversation({
    '/api/messages': url => {
      if (url.searchParams.get('limit') !== '1') return json([makeMessage('conv', 'saved', 1)]);
      if (++refreshes === 1) throw new DOMException('Aborted', 'AbortError');
      return json({ error: 'count offline' }, 503);
    },
  });
  await waitFor(() => assert.equal(latestList.visibleMessages[0]?.id, 'saved'));
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  assert.deepEqual(toasts, []);
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  assert.deepEqual(toasts, [{ type: 'error', message: 'chat.messageLoadFailed: count offline' }]);
  assert.equal(latestList.visibleMessages[0].id, 'saved');
});

test('流式回复触发的记忆提取失败会显示原因和重试次数', async () => {
  const stream = createControllableSseResponse();
  renderSingleConversation({
    '/api/chat': () => stream.response,
    '/api/memory-tasks': () => json({ status: 'failed', errorMessage: '  invalid model  ', retryCount: 3 }),
  });
  await waitFor(() => assert.equal(latestHeader.activeConversation?.id, 'conv'));
  stream.push('event: memory\ndata: {"status":"extracting"}\n\n');
  stream.close();
  await act(async () => latestInput.onSend('hello'));
  await waitFor(() => assert.equal(latestHeader.status.props.memoryExtractStatus, 'failed'));
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].type, 'error');
  assert.match(toasts[0].message, /invalid model.*重试 3 次/);
});

test('发送完成后自动生图使用刷新后的助手回复，手动生图保留指定消息和参数', async t => {
  const auto = t.mock.method(imageActions, 'maybeAutoGenerateImageFromMessages');
  const manual = t.mock.method(imageActions, 'handleGenerateImage');
  const messages = [makeMessage('conv', 'previous', 1, 'assistant')];
  renderSingleConversation({
    '/api/messages': () => json(messages),
    '/api/chat': () => {
      messages.push(makeMessage('conv', 'question', 2), makeMessage('conv', 'answer', 3, 'assistant'));
      return new Response('event: chunk\ndata: {"text":"msg-answer"}\n\n');
    },
  });
  await waitFor(() => assert.equal(latestList.visibleMessages[0]?.id, 'previous'));
  assert.equal(auto.mock.callCount(), 0);
  await act(async () => latestInput.onSend('hello'));
  assert.equal(auto.mock.callCount(), 1);
  const [id, fresh, options] = auto.mock.calls[0].arguments;
  assert.equal(id, 'conv');
  assert.deepEqual(fresh.map(m => m.id), ['previous', 'question', 'answer']);
  assert.deepEqual(options, { assistantMessageId: 'answer', retry: false });
  latestList.onGenerateImage('previous', 'prompt', 'image');
  assert.deepEqual(manual.mock.calls[0].arguments, ['previous', 'prompt', 'image']);
});

test('deleting an auto-created streaming conversation aborts stream/image/polling without 404 refresh or send deadlock', async () => {
  const charA = makeCharacter('char-del-stream');
  const createdIds = [];
  let chatRequests = 0;
  let abortedSignals = 0;
  let postDeleteMessageFetches = 0;
  let deletedFirstConv = false;
  let sidebarChat = null;

  global.fetch = async (url, init = {}) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/settings') return json({ model: 'm' });
    if (u.pathname === '/api/conversations' && init.method === 'POST') {
      const id = `conv-auto-${createdIds.length + 1}`;
      createdIds.push(id);
      return json(makeConversation('char-del-stream', id), 201);
    }
    if (u.pathname === '/api/conversations') {
      const rows = createdIds
        .filter(id => !(deletedFirstConv && id === 'conv-auto-1'))
        .map(id => makeConversation('char-del-stream', id));
      return json(rows, 200, { 'X-Has-More': 'false' });
    }
    if (u.pathname === '/api/conversations/conv-auto-1' && init.method === 'DELETE') {
      deletedFirstConv = true;
      return json({ ok: true, deletedUrls: [] });
    }
    if (u.pathname === '/api/memories') return json({ count: 0, tokenEstimate: 0 });
    if (u.pathname === '/api/messages') {
      const cid = u.searchParams.get('conversation_id');
      if (deletedFirstConv && cid === 'conv-auto-1') {
        postDeleteMessageFetches += 1;
        return json({ error: 'Not found' }, 404);
      }
      return json({ messages: [], hasMore: false, oldestSeq: null, unextractedCount: 0, totalTokens: 0 });
    }
    if (u.pathname === '/api/chat') {
      chatRequests += 1;
      if (chatRequests === 1) {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            abortedSignals += 1;
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      const sse = createControllableSseResponse();
      sse.push('event: chunk\ndata: {"text":"second ok"}\n\n');
      sse.close();
      return sse.response;
    }
    throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
  };

  render(React.createElement(ChatView, {
    character: charA,
    conversationId: null,
    onSidebarChatChange: chat => { sidebarChat = chat; },
  }));

  await waitFor(() => assert.equal(sidebarChat?.characterId, 'char-del-stream'));

  // Send from empty character → auto-creates conv-auto-1 and starts streaming
  let firstSend;
  act(() => { firstSend = latestInput.onSend('first prompt'); });
  await waitFor(() => assert.equal(chatRuntimeStore.isStreaming('conv-auto-1'), true));

  // Delete conv-auto-1 mid-stream
  act(() => { latestHeader.onRequestDelete(); });
  await waitFor(() => assert.equal(latestModals.deleteOpen, true));
  await act(async () => { await latestModals.onConfirmDelete(); });
  await act(async () => { await firstSend; });

  assert.equal(abortedSignals, 1, 'deleting a streaming conversation must abort its active stream');
  assert.deepEqual(abortedImageConvs, ['conv-auto-1'], 'deleting must also abort per-conversation image requests');
  assert.equal(postDeleteMessageFetches, 0, 'deleted stream must not issue a post-abort GET /api/messages');
  assert.equal(readCachedMessages('conv-auto-1'), null, 'deleted conversation must not be resurrected in cache');
  assert.equal(sidebarChat.activeConversationId, null);

  // Sending again on the now-empty character must NOT be deadlocked by creating=true
  await act(async () => { await latestInput.onSend('second prompt'); });
  assert.equal(chatRequests, 2, 'second send after deleting the sole auto-created conversation must succeed');
  assert.deepEqual(createdIds, ['conv-auto-1', 'conv-auto-2']);
});

test('new chat greeting write is fenced from initial empty GET /api/messages overwrite', async () => {
  const charWithGreeting = makeCharacter('char-greet', { greeting: 'Welcome home!' });
  const greetingGate = deferred();
  const createdConvs = [];
  let emptyGetCallsForNewConv = 0;
  let sidebarChat = null;

  global.fetch = async (url, init = {}) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/settings') return json({ model: 'm' });
    if (u.pathname === '/api/conversations' && init.method === 'POST') {
      const conv = makeConversation('char-greet', 'conv-greet-1');
      createdConvs.unshift(conv);
      return json(conv, 201);
    }
    if (u.pathname === '/api/conversations') {
      return json(createdConvs, 200, { 'X-Has-More': 'false' });
    }
    if (u.pathname === '/api/memories') return json({ count: 0, tokenEstimate: 0 });
    if (u.pathname === '/api/messages' && init.method === 'POST') {
      await greetingGate.promise;
      return json(makeMessage('conv-greet-1', 'msg-greet', 1, 'assistant', 'Welcome home!'), 201);
    }
    if (u.pathname === '/api/messages') {
      if (u.searchParams.get('conversation_id') === 'conv-greet-1') {
        emptyGetCallsForNewConv += 1;
      }
      return json({ messages: [], hasMore: false, oldestSeq: null, unextractedCount: 0, totalTokens: 0 });
    }
    throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
  };

  render(React.createElement(ChatView, {
    character: charWithGreeting,
    conversationId: null,
    onSidebarChatChange: chat => { sidebarChat = chat; },
  }));
  await waitFor(() => assert.equal(sidebarChat?.characterId, 'char-greet'));

  act(() => { latestHeader.onNewChat(); });
  await waitFor(() => assert.equal(sidebarChat.activeConversationId, 'conv-greet-1'));
  assert.equal(latestHeader.creating, true);
  assert.equal(latestList.loadingThread, true, '开场白尚未落库时应保持加载态');
  // While greeting POST is still pending, useMessagePaging must skip redundant empty GET
  assert.equal(emptyGetCallsForNewConv, 0, 'initial empty GET must be suppressed while seedingGreeting is active');

  await act(async () => greetingGate.resolve());

  await waitFor(() => assert.deepEqual(latestList.visibleMessages.map(m => m.id), ['msg-greet']));
  assert.equal(latestList.loadingThread, false);
  assert.deepEqual(readCachedMessages('conv-greet-1')?.messages.map(m => m.id), ['msg-greet']);
});

for (const phase of ['creation', 'list refresh']) {
  test(`new chat preserves a later sibling selection during ${phase} and saves its greeting`, async () => {
    const character = makeCharacter('char-new-chat', { greeting: 'Welcome!' });
    const source = makeConversation(character.id, 'conv-source');
    const sibling = makeConversation(character.id, 'conv-sibling');
    const created = makeConversation(character.id, 'conv-created');
    const greeting = makeMessage(created.id, 'greeting', 1, 'assistant', character.greeting);
    const createGate = deferred();
    const refreshGate = deferred();
    let createdOnServer = false;
    let refreshing = false;
    let sidebarChat;

    global.fetch = async (url, init = {}) => {
      const path = new URL(url, 'http://localhost').pathname;
      if (path === '/api/settings') return json({ model: 'm' });
      if (path === '/api/conversations' && init.method === 'POST') {
        await createGate.promise;
        createdOnServer = true;
        return json(created, 201);
      }
      if (path === '/api/conversations') {
        if (!createdOnServer) return json([source, sibling], 200, { 'X-Has-More': 'false' });
        refreshing = true;
        await refreshGate.promise;
        return json([created, source, sibling], 200, { 'X-Has-More': 'false' });
      }
      if (path === '/api/memories') return json({ count: 0, tokenEstimate: 0 });
      if (path === '/api/messages' && init.method === 'POST') {
        assert.equal(JSON.parse(init.body).conversation_id, created.id);
        return json(greeting, 201);
      }
      if (path === '/api/messages') return json({ messages: [], hasMore: false, oldestSeq: null });
      throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
    };

    render(React.createElement(ChatView, {
      character,
      conversationId: source.id,
      onSidebarChatChange: chat => { sidebarChat = chat; },
    }));
    await waitFor(() => assert.equal(sidebarChat?.conversations.length, 2));
    act(() => { latestHeader.onNewChat(); });
    if (phase === 'list refresh') {
      await act(async () => { createGate.resolve(); });
      assert.equal(sidebarChat.activeConversationId, created.id);
      assert.equal(refreshing, true);
    }

    act(() => { sidebarChat.onSelectConversation(sibling.id); });
    await waitFor(() => assert.equal(sidebarChat.activeConversationId, sibling.id));
    await act(async () => { createGate.resolve(); refreshGate.resolve(); });
    assert.equal(sidebarChat.activeConversationId, sibling.id);
    assert.deepEqual(sidebarChat.conversations.map(row => row.id), [created.id, source.id, sibling.id]);
    assert.deepEqual(readCachedMessages(created.id)?.messages, [greeting]);
  });
}

test('older character revalidation keeps a new chat in the list while its greeting is pending', async () => {
  const character = makeCharacter('char-new-chat', { greeting: 'Welcome!' });
  const source = makeConversation(character.id, 'conv-source');
  const created = makeConversation(character.id, 'conv-created');
  const greeting = makeMessage(created.id, 'greeting', 1, 'assistant', character.greeting);
  const oldListGate = deferred();
  const greetingGate = deferred();
  let oldListRequested = false;
  let greetingRequested = false;
  let sidebarChat;

  writeCharacterContext(character.id, {
    conversations: [source],
    totalConversations: 1,
    hasMoreConversations: false,
    memorySummary: { count: 0, tokenEstimate: 0 },
  });
  global.fetch = async (url, init = {}) => {
    const path = new URL(url, 'http://localhost').pathname;
    if (path === '/api/settings') return json({ model: 'm' });
    if (path === '/api/conversations' && init.method === 'POST') return json(created, 201);
    if (path === '/api/conversations') {
      if (!oldListRequested) {
        oldListRequested = true;
        await oldListGate.promise;
        return json([source], 200, { 'X-Has-More': 'false' });
      }
      return json([created, source], 200, { 'X-Has-More': 'false' });
    }
    if (path === '/api/memories') return json({ count: 0, tokenEstimate: 0 });
    if (path === '/api/messages' && init.method === 'POST') {
      greetingRequested = true;
      await greetingGate.promise;
      return json(greeting, 201);
    }
    if (path === '/api/messages') return json({ messages: [], hasMore: false, oldestSeq: null });
    throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
  };

  render(React.createElement(ChatView, {
    character,
    conversationId: source.id,
    onSidebarChatChange: chat => { sidebarChat = chat; },
  }));
  await waitFor(() => {
    assert.equal(oldListRequested, true);
    assert.equal(sidebarChat?.activeConversationId, source.id);
  });
  act(() => { sidebarChat.onNewChat(); });
  await waitFor(() => {
    assert.equal(greetingRequested, true);
    assert.equal(sidebarChat?.activeConversationId, created.id);
  });

  await act(async () => { oldListGate.resolve(); });
  assert.deepEqual(sidebarChat.conversations.map(row => row.id), [created.id, source.id]);
  assert.equal(sidebarChat.activeConversationId, created.id);

  await act(async () => { greetingGate.resolve(); });
  assert.deepEqual(readCachedMessages(created.id)?.messages, [greeting]);
  assert.equal(sidebarChat.activeConversationId, created.id);
});

test('scoped confirmation modals automatically close when switching conversations', async () => {
  const charA = makeCharacter('char-modal');
  const convA = makeConversation('char-modal', 'conv-m1');
  const convB = makeConversation('char-modal', 'conv-m2');
  let sidebarChat = null;

  global.fetch = async (url) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/settings') return json({ model: 'm' });
    if (u.pathname === '/api/conversations') return json([convA, convB], 200, { 'X-Has-More': 'false' });
    if (u.pathname === '/api/memories') return json({ count: 0, tokenEstimate: 0 });
    if (u.pathname === '/api/messages') {
      const cid = u.searchParams.get('conversation_id');
      return json({
        messages: [makeMessage(cid, `msg-${cid}`, 1, 'user', 'hi')],
        hasMore: false,
        oldestSeq: 1,
        unextractedCount: 0,
        totalTokens: 2,
      });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  render(React.createElement(ChatView, {
    character: charA,
    conversationId: 'conv-m1',
    onSidebarChatChange: chat => { sidebarChat = chat; },
  }));
  await waitFor(() => assert.equal(sidebarChat?.activeConversationId, 'conv-m1'));

  // Open delete-conv modal on conv-m1, then switch to conv-m2 → must close automatically
  act(() => { latestHeader.onRequestDelete(); });
  await waitFor(() => assert.equal(latestModals.deleteOpen, true));

  act(() => { sidebarChat.onSelectConversation('conv-m2'); });
  await waitFor(() => assert.equal(sidebarChat.activeConversationId, 'conv-m2'));
  assert.equal(latestModals.deleteOpen, false, 'delete conversation modal must close when switching away');

  // Open single-message delete modal on conv-m2, then switch back to conv-m1 → must close automatically
  latestConfirmModals = [];
  act(() => { latestList.onDelete('msg-conv-m2'); });
  await waitFor(() => assert.equal(latestConfirmModals.some(m => m.open && m.title === 'message.deleteConfirmTitle'), true));

  latestConfirmModals = [];
  act(() => { sidebarChat.onSelectConversation('conv-m1'); });
  await waitFor(() => assert.equal(sidebarChat.activeConversationId, 'conv-m1'));
  assert.equal(
    latestConfirmModals.some(m => m.open && m.title === 'message.deleteConfirmTitle'),
    false,
    'message delete modal must close when switching conversations',
  );
});

test('duplicating a conversation does not hijack selection if user switches character mid-flight', async () => {
  const charA = makeCharacter('char-dup-a');
  const charB = makeCharacter('char-dup-b');
  const convA = makeConversation('char-dup-a', 'conv-a1');
  const convB1 = makeConversation('char-dup-b', 'conv-b1');
  const convB2 = makeConversation('char-dup-b', 'conv-b2');
  const dupGate = deferred();
  let sidebarChat = null;

  global.fetch = async (url, init = {}) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/settings') return json({ model: 'm' });
    if (u.pathname === '/api/conversations/conv-a1/duplicate' && init.method === 'POST') {
      await dupGate.promise;
      return json({ id: 'conv-a-copy', title: 'Copy' }, 201);
    }
    if (u.pathname === '/api/conversations') {
      const cid = u.searchParams.get('character_id');
      return json(cid === 'char-dup-a' ? [convA] : [convB1, convB2], 200, { 'X-Has-More': 'false' });
    }
    if (u.pathname === '/api/memories') return json({ count: 0, tokenEstimate: 0 });
    if (u.pathname === '/api/messages') {
      return json({ messages: [], hasMore: false, oldestSeq: null, unextractedCount: 0, totalTokens: 0 });
    }
    throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
  };

  const view = render(React.createElement(ChatView, {
    character: charA,
    conversationId: 'conv-a1',
    onSidebarChatChange: chat => { sidebarChat = chat; },
  }));
  await waitFor(() => assert.equal(sidebarChat?.activeConversationId, 'conv-a1'));

  let dupPromise;
  act(() => { latestHeader.onDuplicate(); });
  await waitFor(() => assert.equal(latestModals.duplicateOpen, true));
  act(() => { dupPromise = latestModals.onConfirmDuplicate('full'); });

  // Switch to Character B and select conv-b2 while Character A's duplicate is in flight
  view.rerender(React.createElement(ChatView, {
    character: charB,
    conversationId: 'conv-b2',
    onSidebarChatChange: chat => { sidebarChat = chat; },
  }));
  await waitFor(() => assert.equal(sidebarChat?.activeConversationId, 'conv-b2'));

  dupGate.resolve();
  await act(async () => { await dupPromise; });

  assert.equal(sidebarChat.characterId, 'char-dup-b');
  assert.equal(sidebarChat.activeConversationId, 'conv-b2', 'late duplicate of char A must not overwrite char B selection');
});

for (const change of ['during creation', 'during list refresh', 'away and back', 'none']) {
  test(`creating a linked branch respects same-character selection changes (${change})`, async () => {
    const character = makeCharacter('char-linked');
    const source = makeConversation(character.id, 'conv-source');
    const other = makeConversation(character.id, 'conv-other');
    const branch = makeConversation(character.id, 'conv-linked', { parent_conversation_id: source.id });
    const duplicateGate = deferred();
    const refreshGate = deferred();
    let created = false;
    let refreshing = false;
    let sidebarChat;

    global.fetch = async (url, init = {}) => {
      const path = new URL(url, 'http://localhost').pathname;
      if (path === '/api/settings') return json({ model: 'm' });
      if (path === `/api/conversations/${source.id}/duplicate` && init.method === 'POST') {
        assert.equal(JSON.parse(init.body).mode, 'linked');
        await duplicateGate.promise;
        created = true;
        return json({ id: branch.id, title: branch.title }, 201);
      }
      if (path === '/api/conversations') {
        if (!created) return json([source, other], 200, { 'X-Has-More': 'false' });
        refreshing = true;
        await refreshGate.promise;
        return json([branch, source, other], 200, { 'X-Has-More': 'false' });
      }
      if (path === '/api/memories') return json({ count: 0, tokenEstimate: 0 });
      if (path === '/api/messages') return json({ messages: [], hasMore: false, oldestSeq: null });
      throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
    };

    render(React.createElement(ChatView, {
      character,
      conversationId: source.id,
      onSidebarChatChange: chat => { sidebarChat = chat; },
    }));
    await waitFor(() => assert.equal(sidebarChat?.conversations.length, 2));
    act(() => { latestHeader.onDuplicate(); });
    await waitFor(() => assert.equal(latestModals.duplicateOpen, true));
    let duplicatePromise;
    act(() => { duplicatePromise = latestModals.onConfirmDuplicate('linked'); });

    const select = async (id) => {
      act(() => { sidebarChat.onSelectConversation(id); });
      await waitFor(() => assert.equal(sidebarChat.activeConversationId, id));
    };
    if (change === 'during creation' || change === 'away and back') await select(other.id);
    if (change === 'away and back') await select(source.id);

    await act(async () => { duplicateGate.resolve(); });
    await waitFor(() => assert.equal(refreshing, true));
    if (change === 'during list refresh') await select(other.id);

    await act(async () => { refreshGate.resolve(); await duplicatePromise; });
    assert.ok(sidebarChat.conversations.some(conversation => conversation.id === branch.id));
    const expectedActiveId = change === 'none' ? branch.id : change === 'away and back' ? source.id : other.id;
    assert.equal(sidebarChat.activeConversationId, expectedActiveId);
  });
}

test('a linked branch stays selected and discoverable after an older character list returns', async () => {
  const character = makeCharacter('char-branch-list');
  const source = makeConversation(character.id, 'conv-source');
  const sibling = makeConversation(character.id, 'conv-sibling');
  const branch = makeConversation(character.id, 'conv-branch', { parent_conversation_id: source.id });
  const oldListGate = deferred();
  let oldListRequested = false;
  let sidebarChat;

  writeCharacterContext(character.id, {
    conversations: [source, sibling],
    totalConversations: 2,
    hasMoreConversations: false,
    memorySummary: { count: 0, tokenEstimate: 0 },
  });
  global.fetch = async (url, init = {}) => {
    const path = new URL(url, 'http://localhost').pathname;
    if (path === '/api/settings') return json({ model: 'm' });
    if (path === `/api/conversations/${source.id}/duplicate` && init.method === 'POST') {
      return json({ id: branch.id, title: branch.title }, 201);
    }
    if (path === '/api/conversations') {
      if (!oldListRequested) {
        oldListRequested = true;
        await oldListGate.promise;
        return json([source, sibling], 200, { 'X-Has-More': 'false' });
      }
      return json([branch, source, sibling], 200, { 'X-Has-More': 'false' });
    }
    if (path === '/api/memories') return json({ count: 0, tokenEstimate: 0 });
    if (path === '/api/messages') return json({ messages: [], hasMore: false, oldestSeq: null });
    throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
  };

  render(React.createElement(ChatView, {
    character,
    conversationId: source.id,
    onSidebarChatChange: chat => { sidebarChat = chat; },
  }));
  await waitFor(() => {
    assert.equal(oldListRequested, true);
    assert.equal(sidebarChat?.activeConversationId, source.id);
  });
  act(() => { latestHeader.onDuplicate(); });
  await waitFor(() => assert.equal(latestModals.duplicateOpen, true));
  await act(async () => { await latestModals.onConfirmDuplicate('linked'); });
  assert.equal(sidebarChat.activeConversationId, branch.id);

  await act(async () => { oldListGate.resolve(); });
  assert.deepEqual(sidebarChat.conversations.map(row => row.id), [branch.id, source.id, sibling.id]);
  assert.equal(sidebarChat.activeConversationId, branch.id);
});

test('reset-extraction updates only its target conversation count without wiping another active conversation', async () => {
  const charA = makeCharacter('char-reset');
  const convA = makeConversation('char-reset', 'conv-r1');
  const convB = makeConversation('char-reset', 'conv-r2');
  const resetGate = deferred();
  let sidebarChat = null;

  writeCachedMessages('conv-r1', {
    messages: [makeMessage('conv-r1', 'u1', 1, 'user', 'hi')],
    hasMore: false,
    oldestSeq: 1,
    unextractedCount: 3,
    totalTokens: 10,
  });
  writeCachedMessages('conv-r2', {
    messages: [makeMessage('conv-r2', 'u2', 1, 'user', 'hello')],
    hasMore: false,
    oldestSeq: 1,
    unextractedCount: 7,
    totalTokens: 20,
  });

  global.fetch = async (url, init = {}) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/settings') return json({ model: 'm' });
    if (u.pathname === '/api/conversations') return json([convA, convB], 200, { 'X-Has-More': 'false' });
    if (u.pathname === '/api/memories') return json({ count: 0, tokenEstimate: 0 });
    if (u.pathname === '/api/conversations/conv-r1/reset-extraction' && init.method === 'POST') {
      await resetGate.promise;
      return json({ resetCount: 2, unextractedCount: 1 });
    }
    if (u.pathname === '/api/messages') {
      const cid = u.searchParams.get('conversation_id');
      return json(cid === 'conv-r1'
        ? { messages: [makeMessage('conv-r1', 'u1', 1, 'user', 'hi')], hasMore: false, oldestSeq: 1, unextractedCount: 3, totalTokens: 10 }
        : { messages: [makeMessage('conv-r2', 'u2', 1, 'user', 'hello')], hasMore: false, oldestSeq: 1, unextractedCount: 7, totalTokens: 20 });
    }
    throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
  };

  render(React.createElement(ChatView, {
    character: charA,
    conversationId: 'conv-r1',
    onSidebarChatChange: chat => { sidebarChat = chat; },
  }));
  await waitFor(() => assert.equal(sidebarChat?.activeConversationId, 'conv-r1'));

  let resetPromise;
  act(() => { resetPromise = latestModals.onSubmitResetExtraction(undefined, 'mark'); });
  // Switch to conv-r2 while conv-r1's reset-extraction request is in flight
  act(() => { sidebarChat.onSelectConversation('conv-r2'); });
  await waitFor(() => assert.equal(sidebarChat.activeConversationId, 'conv-r2'));

  resetGate.resolve();
  await act(async () => { await resetPromise; });

  assert.equal(readCachedMessages('conv-r1').unextractedCount, 1);
  assert.equal(latestModals.serverUnextractedCount, 7, 'conv-r2 unextracted count must remain intact');
});

for (const [scenario, cached, resetCount, unextractedCount] of [
  ['cold, no change', false, 0, 1],
  ['cold, reset one', false, 1, 2],
  ['stale cache, reset one', true, 1, 2],
]) {
  test(`a reset before the first page settles keeps the server count and accepts page tokens (${scenario})`, async () => {
    const { useMessagePaging } = require(path.join(root, 'src/hooks/chat/useMessagePaging.ts'));
    const { useChatConversationActions } = require(path.join(root, 'src/hooks/chat/useChatConversationActions.ts'));
    const activeConvId = 'conv-reset';
    const gate = deferred();
    const page = {
      messages: [makeMessage(activeConvId, 'm1', 1), makeMessage(activeConvId, 'm2', 2)],
      hasMore: false, oldestSeq: 1, unextractedCount: 1, totalTokens: 11,
    };
    if (cached) writeCachedMessages(activeConvId, { ...page, messages: page.messages.slice(0, 1), unextractedCount: 0, totalTokens: 10 });
    global.fetch = async url => {
      const u = new URL(url, 'http://localhost');
      if (u.pathname.endsWith('/reset-extraction')) return json({ resetCount, unextractedCount });
      if (u.pathname !== '/api/messages') throw new Error(`Unexpected fetch ${url}`);
      await gate.promise;
      return json(page);
    };
    const { result } = renderHook(() => {
      const paging = useMessagePaging({ activeConvId, pageSize: 60 });
      const { handleResetExtraction } = useChatConversationActions({
        updateMessagesForConversation: paging.updateMessagesForConversation, showToast, t: translate,
      });
      return { ...paging, handleResetExtraction };
    });
    await act(async () => { assert.equal(await result.current.handleResetExtraction(activeConvId), true); });
    if (!cached) assert.equal(readCachedMessages(activeConvId), null);
    await act(async () => { gate.resolve(); });
    assert.equal(result.current.messages.length, 2);
    assert.equal(result.current.serverUnextractedCount, unextractedCount);
    assert.equal(result.current.serverTotalTokens?.value, 11);
  });
}

test('a newer memory poll refresh wins over stale page counts without discarding the page', async () => {
  const { useMessagePaging } = require(path.join(root, 'src/hooks/chat/useMessagePaging.ts'));
  const { useMemoryTaskPolling } = require(path.join(root, 'src/hooks/chat/useMemoryTaskPolling.ts'));
  const activeConvId = 'conv-poll';
  const gate = deferred();
  const page = {
    messages: [makeMessage(activeConvId, 'm1', 1)],
    hasMore: false, oldestSeq: 1, unextractedCount: 1, totalTokens: 10,
  };
  writeCachedMessages(activeConvId, page);
  global.fetch = async url => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/memory-tasks') return json({ status: 'idle', mergeCount: 0 });
    if (u.pathname !== '/api/messages') throw new Error(`Unexpected fetch ${url}`);
    if (u.searchParams.get('limit') === '1') return json({ ...page, unextractedCount: 0, totalTokens: 12 });
    await gate.promise;
    return json({ ...page, messages: [...page.messages, makeMessage(activeConvId, 'm2', 2, 'assistant')] });
  };
  const { result } = renderHook(() => {
    const paging = useMessagePaging({ activeConvId, pageSize: 60 });
    const polling = useMemoryTaskPolling({
      activeConvId, showToast, t: translate,
      refreshMessageCountsForConversation: paging.refreshMessageCountsForConversation,
    });
    return { ...paging, ...polling };
  });
  await act(async () => { await result.current.pollMemoryTask(activeConvId); });
  assert.equal(result.current.serverUnextractedCount, 0);
  await act(async () => { gate.resolve(); });
  assert.deepEqual(result.current.messages.map(m => m.id), ['m1', 'm2']);
  assert.equal(result.current.serverUnextractedCount, 0);
  assert.equal(result.current.serverTotalTokens.value, 12);
});

test('SWR network refresh after cache hit does not re-emit initial-load scroll intent', async () => {
  const { useMessagePaging } = require(path.join(root, 'src/hooks/chat/useMessagePaging.ts'));
  const networkGate = deferred();
  const cachedMsg = makeMessage('conv-swr', 'm1', 1, 'user', 'cached');
  writeCachedMessages('conv-swr', {
    messages: [cachedMsg],
    hasMore: false,
    oldestSeq: 1,
    unextractedCount: 0,
    totalTokens: 2,
  });

  global.fetch = async (url) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/messages') {
      await networkGate.promise;
      return json({
        messages: [cachedMsg, makeMessage('conv-swr', 'm2', 2, 'assistant', 'fresh')],
        hasMore: false,
        oldestSeq: 1,
        unextractedCount: 0,
        totalTokens: 4,
      });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  const { result } = renderHook(() => useMessagePaging({
    activeConvId: 'conv-swr',
    pageSize: 60,
  }));

  await waitFor(() => assert.equal(result.current.scrollSignal?.kind, 'initial-load'));
  const cacheScrollSeq = result.current.scrollSignal.seq;

  networkGate.resolve();
  await waitFor(() => assert.equal(result.current.visibleMessages.length, 2));
  assert.equal(
    result.current.scrollSignal.seq,
    cacheScrollSeq,
    'background SWR refresh must not emit a second initial-load scroll that yanks a scrolled-up user',
  );
});

test('memory polling completion refreshes character memory summary across sibling conversations of the same character', async () => {
  const { useMemoryTaskPolling } = require(path.join(root, 'src/hooks/chat/useMemoryTaskPolling.ts'));
  const pollGate = deferred();
  const updatedSummary = { count: 1, tokenEstimate: 24 };

  writeCharacterContext('char-mem', {
    conversations: [makeConversation('char-mem', 'conv-1'), makeConversation('char-mem', 'conv-2')],
    totalConversations: 2,
    hasMoreConversations: false,
    memorySummary: { count: 0, tokenEstimate: 0 },
  });
  chatRuntimeStore.setActiveContext('char-mem', 'conv-1');

  global.fetch = async (url) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/memory-tasks') {
      await pollGate.promise;
      return json({ status: 'done', mergeCount: 1, updatedAt: '2026-08-01T00:01:00.000Z' });
    }
    if (u.pathname === '/api/memories') {
      return json(updatedSummary);
    }
    if (u.pathname === '/api/messages') {
      return json({ messages: [], hasMore: false, oldestSeq: null, unextractedCount: 0, totalTokens: 5 });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  const { result, rerender } = renderHook(
    ({ convId }) => useMemoryTaskPolling({
      activeConvId: convId,
      showToast,
      t: translate,
      refreshMessageCountsForConversation: async () => {},
    }),
    { initialProps: { convId: 'conv-1' } },
  );

  let pollPromise;
  act(() => { pollPromise = result.current.pollMemoryTask('conv-1', 'char-mem'); });

  // Switch to sibling conv-2 of the SAME character while extraction is running
  chatRuntimeStore.setActiveContext('char-mem', 'conv-2');
  rerender({ convId: 'conv-2' });

  pollGate.resolve();
  await act(async () => { await pollPromise; });

  assert.deepEqual(
    readCharacterContext('char-mem').memorySummary,
    updatedSummary,
    'character memory summary cache must still refresh when user switches to a sibling conversation of the same character',
  );
});

test('user-driven conversation switch consumes search target and resists late revalidate pull-back', async () => {
  const charA = makeCharacter('char-nav');
  const convA = makeConversation('char-nav', 'conv-n1');
  const convB = makeConversation('char-nav', 'conv-n2');
  const convListGate = deferred();
  let convFetchStarted = false;
  let convFetchResolved = false;
  const consumedIds = [];
  let sidebarChat = null;

  writeCharacterContext('char-nav', {
    conversations: [convA, convB],
    totalConversations: 2,
    hasMoreConversations: false,
    memorySummary: { count: 0, tokenEstimate: 0 },
  });

  global.fetch = async (url) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/settings') return json({ model: 'm' });
    if (u.pathname === '/api/conversations') {
      convFetchStarted = true;
      await convListGate.promise;
      convFetchResolved = true;
      return json([convA, convB], 200, { 'X-Has-More': 'false' });
    }
    if (u.pathname === '/api/memories') return json({ count: 0, tokenEstimate: 0 });
    if (u.pathname === '/api/messages') {
      return json({ messages: [], hasMore: false, oldestSeq: null, unextractedCount: 0, totalTokens: 0 });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  render(React.createElement(ChatView, {
    character: charA,
    conversationId: 'conv-n1',
    targetMessageId: 'msg-target',
    targetRequestId: 7,
    onSearchTargetConsumed: id => consumedIds.push(id),
    onSidebarChatChange: chat => { sidebarChat = chat; },
  }));

  await waitFor(() => assert.equal(sidebarChat?.activeConversationId, 'conv-n1'));
  await waitFor(() => assert.equal(convFetchStarted, true, 'revalidate GET /api/conversations must actually start'));

  act(() => { sidebarChat.onSelectConversation('conv-n2'); });
  await waitFor(() => assert.equal(sidebarChat.activeConversationId, 'conv-n2'));
  assert.deepEqual(consumedIds, [7]);

  // Late revalidate resolves after manual switch while parent prop still holds conversationId='conv-n1'
  await act(async () => { convListGate.resolve(); });
  assert.equal(convFetchResolved, true);
  assert.equal(sidebarChat.activeConversationId, 'conv-n2', 'late revalidate must keep the user manual conversation switch');
});

test('short conversation initial-load scroll settles via fitsInViewport and releases immediately on user wheel', async () => {
  const { useChatScrollController } = require(path.join(root, 'src/hooks/chat/useChatScrollController.ts'));
  const previousResizeObserver = global.ResizeObserver;
  const previousRaf = global.requestAnimationFrame;
  const previousCancelRaf = global.cancelAnimationFrame;
  const previousSetTimeout = global.setTimeout;
  const previousClearTimeout = global.clearTimeout;
  const rafQueue = [];
  const timers = new Map();
  let nextTimerId = 1;
  global.ResizeObserver = class { observe() {} disconnect() {} };
  global.requestAnimationFrame = cb => { rafQueue.push(cb); return rafQueue.length; };
  global.cancelAnimationFrame = noop;
  global.setTimeout = (cb, ms) => {
    const id = nextTimerId++;
    timers.set(id, { cb, ms });
    return id;
  };
  global.clearTimeout = id => { timers.delete(id); };

  try {
    const scroller = document.createElement('div');
    Object.defineProperty(scroller, 'scrollHeight', { value: 200, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    const endEl = document.createElement('div');
    endEl.scrollIntoView = noop;

    const { result, rerender } = renderHook(
      ({ scrollSignal }) => useChatScrollController({
        visibleMessages: [makeMessage('conv-short', 'm1', 1)],
        messages: [makeMessage('conv-short', 'm1', 1)],
        activeConvId: 'conv-short',
        streamingText: '',
        streamingTargetId: null,
        streamingConvId: null,
        hasOlderMessages: false,
        scrollSignal,
        loadOlderMessages: noop,
      }),
      { initialProps: { scrollSignal: null } },
    );

    result.current.scrollContainerRef.current = scroller;
    result.current.messagesEndRef.current = endEl;

    // 1. Short conversation fits in viewport -> tryScroll schedules the 300ms settle timer instead of waiting 3000ms
    rerender({ scrollSignal: { seq: 1, convId: 'conv-short', kind: 'initial-load' } });
    assert.equal(result.current.scrollToBottomOnLoadRef.current, true);
    act(() => {
      while (rafQueue.length > 0) rafQueue.shift()();
    });
    const settleEntry = [...timers.values()].find(entry => entry.ms === 300);
    assert.ok(settleEntry, 'fitsInViewport short conversation must schedule the 300ms settle timer');
    act(() => { settleEntry.cb(); });
    assert.equal(result.current.scrollToBottomOnLoadRef.current, false);

    // 2. User wheel interaction also releases initial-load lock immediately
    rerender({ scrollSignal: { seq: 2, convId: 'conv-short', kind: 'initial-load' } });
    assert.equal(result.current.scrollToBottomOnLoadRef.current, true);
    act(() => { scroller.dispatchEvent(new window.Event('wheel')); });
    assert.equal(result.current.scrollToBottomOnLoadRef.current, false);
  } finally {
    global.ResizeObserver = previousResizeObserver;
    global.requestAnimationFrame = previousRaf;
    global.cancelAnimationFrame = previousCancelRaf;
    global.setTimeout = previousSetTimeout;
    global.clearTimeout = previousClearTimeout;
  }
});

test('auto-created first stream releases creating flag immediately so New Chat stays enabled and post-stream refresh cannot resurrect deleted conv', async () => {
  const charA = makeCharacter('char-first-stream');
  const firstStream = createControllableSseResponse();
  const refreshGate = deferred();
  let deletedConv = false;
  let refreshAborted = false;
  let postStreamRefreshStarted = false;
  let refreshPending = false;
  let sidebarChat = null;

  global.fetch = async (url, init = {}) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/settings') return json({ model: 'm' });
    if (u.pathname === '/api/conversations' && init.method === 'POST') {
      return json(makeConversation('char-first-stream', 'conv-first'), 201);
    }
    if (u.pathname === '/api/conversations') {
      return json(deletedConv ? [] : [makeConversation('char-first-stream', 'conv-first')], 200, { 'X-Has-More': 'false' });
    }
    if (u.pathname === '/api/conversations/conv-first' && init.method === 'DELETE') {
      deletedConv = true;
      return json({ ok: true, deletedUrls: [] });
    }
    if (u.pathname === '/api/memories') return json({ count: 0, tokenEstimate: 0 });
    if (u.pathname === '/api/messages') {
      // Initial GET returns empty; post-stream refresh (after stream closes) is held by refreshGate
      if (postStreamRefreshStarted) {
        refreshPending = true;
        return new Promise((resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            refreshAborted = true;
            const err = new DOMException('Aborted', 'AbortError');
            reject(err);
          });
          refreshGate.promise.then(() => resolve(json({
            messages: [makeMessage('conv-first', 'ghost-msg', 1, 'assistant', 'should not resurrect')],
            hasMore: false,
            oldestSeq: 1,
            unextractedCount: 0,
            totalTokens: 5,
          })));
        });
      }
      return json({ messages: [], hasMore: false, oldestSeq: null, unextractedCount: 0, totalTokens: 0 });
    }
    if (u.pathname === '/api/chat') return firstStream.response;
    throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
  };

  render(React.createElement(ChatView, {
    character: charA,
    conversationId: null,
    onManualConversationNavigation: () => assert.fail('automatic conversation creation must not signal manual navigation'),
    onSidebarChatChange: chat => { sidebarChat = chat; },
  }));
  await waitFor(() => assert.equal(sidebarChat?.characterId, 'char-first-stream'));

  let sendPromise;
  act(() => { sendPromise = latestInput.onSend('hello'); });
  await waitFor(() => assert.equal(chatRuntimeStore.isStreaming('conv-first'), true));

  // creating must already be false during the first stream so the header New Chat button is NOT disabled
  assert.equal(latestHeader.creating, false, 'New Chat button must not stay disabled during the auto-created first stream');

  // Close SSE stream -> triggers post-stream refreshMessagesForConversation, which stays pending on refreshGate
  postStreamRefreshStarted = true;
  act(() => {
    firstStream.push('event: chunk\ndata: {"text":"done"}\n\n');
    firstStream.close();
  });
  await waitFor(() => assert.equal(refreshPending, true));

  // Delete conversation while post-stream refresh is still in flight
  act(() => { latestHeader.onRequestDelete(); });
  await waitFor(() => assert.equal(latestModals.deleteOpen, true));
  await act(async () => { await latestModals.onConfirmDelete(); });
  refreshGate.resolve();
  await act(async () => { await sendPromise; });

  assert.equal(refreshAborted, true, 'deleting conversation must abort in-flight post-stream refresh');
  assert.equal(readCachedMessages('conv-first'), null, 'late post-stream refresh must not resurrect deleted conversation in cache');
});

test('paging older during revalidation verifies the expanded message range and removes a concurrently deleted row', async () => {
  const { useMessagePaging } = require(path.join(root, 'src/hooks/chat/useMessagePaging.ts'));
  const allMessages = Array.from({ length: 190 }, (_, idx) => (
    makeMessage('conv-gap', `m-${idx + 1}`, idx + 1, idx % 2 === 0 ? 'user' : 'assistant', `msg ${idx + 1}`)
  ));
  // Initial cache has 61..120 (oldestSeq=61, hasMore=true)
  writeCachedMessages('conv-gap', {
    messages: allMessages.slice(60, 120),
    hasMore: true,
    oldestSeq: 61,
    unextractedCount: 0,
    totalTokens: 120,
  });

  const swrGate = deferred();
  const deletedSeq = 40;
  let serverMessages = allMessages;
  const requestedParams = [];
  global.fetch = async (url) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname !== '/api/messages') throw new Error(`Unexpected fetch ${url}`);
    const beforeSeq = u.searchParams.get('before_seq');
    const fromSeq = u.searchParams.get('from_seq');
    requestedParams.push({ beforeSeq, fromSeq, limit: u.searchParams.get('limit') });
    if (beforeSeq === '61') {
      return json({
        messages: allMessages.slice(0, 60),
        hasMore: false,
        oldestSeq: 1,
      });
    }
    if (fromSeq === '1') {
      return json({
        messages: serverMessages,
        hasMore: false,
        oldestSeq: 1,
        unextractedCount: 0,
        totalTokens: serverMessages.length * 2,
      });
    }
    if (fromSeq === '61') {
      await swrGate.promise;
      return json({
        messages: serverMessages.filter(message => message.seq >= 61),
        hasMore: true,
        oldestSeq: 61,
        unextractedCount: 0,
        totalTokens: serverMessages.length * 2,
      });
    }
    throw new Error(`Unexpected message page ${url}`);
  };

  const { result } = renderHook(() => useMessagePaging({
    activeConvId: 'conv-gap',
    pageSize: 60,
  }));

  await waitFor(() => assert.equal(result.current.visibleMessages.length, 60));

  // The 61..190 revalidation is in flight while the user loads 1..60.
  await act(async () => { await result.current.loadOlderMessages(); });
  assert.equal(result.current.visibleMessages.length, 120);
  assert.equal(result.current.hasOlderMessages, false);
  assert.ok(result.current.visibleMessages.some(message => message.seq === deletedSeq));

  // The original response only verifies 61..190, so the newly visible history also needs verification.
  serverMessages = allMessages.filter(message => message.seq !== deletedSeq);
  await act(async () => {
    swrGate.resolve();
  });
  await waitFor(() => assert.deepEqual(
    result.current.visibleMessages.map(message => message.id),
    serverMessages.map(message => message.id),
  ));
  assert.equal(result.current.hasOlderMessages, false);
  assert.deepEqual(requestedParams, [
    { beforeSeq: null, fromSeq: '61', limit: null },
    { beforeSeq: '61', fromSeq: null, limit: '60' },
    { beforeSeq: null, fromSeq: '1', limit: null },
  ]);
});

test('an empty older page keeps the range cursor and refresh removes a deleted oldest row', async () => {
  const { useMessagePaging } = require(path.join(root, 'src/hooks/chat/useMessagePaging.ts'));
  const conversationId = 'conv-empty-older-page';
  const allMessages = [1, 2, 3, 4, 5, 6].map(seq => (
    makeMessage(conversationId, `m-${seq}`, seq, 'user', `msg ${seq}`)
  ));
  const cached = allMessages.slice(2, 5);
  let serverMessages = allMessages.slice(0, 5);
  const requests = [];
  writeCachedMessages(conversationId, { messages: cached, hasMore: true, oldestSeq: 3 });

  global.fetch = async url => {
    const params = new URL(url, 'http://localhost').searchParams;
    const beforeSeq = params.get('before_seq');
    const fromSeq = params.get('from_seq');
    requests.push({ beforeSeq, fromSeq });
    if (beforeSeq === '3') {
      assert.equal(serverMessages.some(message => message.seq < 3), false);
      return json({ messages: [], hasMore: false, oldestSeq: null });
    }
    assert.equal(fromSeq, '3');
    const messages = serverMessages.filter(message => message.seq >= Number(fromSeq));
    return json({
      messages,
      hasMore: messages.length < serverMessages.length,
      oldestSeq: messages[0].seq,
      unextractedCount: serverMessages.length,
    });
  };

  const { result } = renderHook(() => useMessagePaging({ activeConvId: conversationId, pageSize: 3 }));
  await waitFor(() => assert.equal(result.current.serverUnextractedCount, 5));
  serverMessages = cached;
  await act(async () => { await result.current.loadOlderMessages(); });
  assert.deepEqual(result.current.visibleMessages.map(message => message.seq), [3, 4, 5]);
  assert.equal(result.current.hasOlderMessages, false);
  assert.equal(readCachedMessages(conversationId).oldestSeq, 3);

  serverMessages = allMessages.slice(3);
  await act(async () => { await result.current.refreshMessages(); });
  assert.deepEqual(result.current.visibleMessages.map(message => message.seq), [4, 5, 6]);
  assert.equal(result.current.hasOlderMessages, false);
  assert.equal(readCachedMessages(conversationId).oldestSeq, 4);
  assert.deepEqual(requests, [
    { beforeSeq: null, fromSeq: '3' },
    { beforeSeq: '3', fromSeq: null },
    { beforeSeq: null, fromSeq: '3' },
  ]);
});

test('P1 regression: HTTP 409 delete refusal keeps active stream running and resumes cleanly on rollback', async () => {
  const charA = makeCharacter('char-409');
  const convA = makeConversation('char-409', 'conv-parent');
  const convB = makeConversation('char-409', 'conv-other');
  const liveStream = createControllableSseResponse();
  let streamAborted = false;
  let chatRequested = false;
  let sidebarChat = null;

  global.fetch = async (url, init = {}) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/settings') return json({ model: 'm' });
    if (u.pathname === '/api/conversations') return json([convA, convB], 200, { 'X-Has-More': 'false' });
    if (u.pathname === '/api/memories') return json({ count: 0, tokenEstimate: 0 });
    if (u.pathname === '/api/conversations/conv-parent' && init.method === 'DELETE') {
      return json({ error: 'has linked children', code: 'HAS_LINKED_CHILDREN', children: ['conv-child'] }, 409);
    }
    if (u.pathname === '/api/messages') {
      const cid = u.searchParams.get('conversation_id');
      const messages = cid === 'conv-parent' && chatRequested
        ? [
            makeMessage('conv-parent', 'u-1', 1, 'user', 'keep streaming'),
            makeMessage('conv-parent', 'a-final', 2, 'assistant', 'part 1 + part 2'),
          ]
        : [];
      return json({
        messages,
        hasMore: false,
        oldestSeq: messages[0]?.seq ?? null,
        unextractedCount: 0,
        totalTokens: messages.length ? 6 : 0,
      });
    }
    if (u.pathname === '/api/chat') {
      chatRequested = true;
      init.signal?.addEventListener('abort', () => { streamAborted = true; });
      return liveStream.response;
    }
    throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
  };

  render(React.createElement(ChatView, {
    character: charA,
    conversationId: 'conv-parent',
    onSidebarChatChange: chat => { sidebarChat = chat; },
  }));
  await waitFor(() => assert.equal(sidebarChat?.activeConversationId, 'conv-parent'));

  let sendPromise;
  act(() => { sendPromise = latestInput.onSend('keep streaming'); });
  await waitFor(() => assert.equal(chatRuntimeStore.isStreaming('conv-parent'), true));
  act(() => { liveStream.push('event: chunk\ndata: {"text":"part 1"}\n\n'); });

  // Attempt delete -> server refuses with 409 HAS_LINKED_CHILDREN
  act(() => { latestHeader.onRequestDelete(); });
  await waitFor(() => assert.equal(latestModals.deleteOpen, true));
  await act(async () => { await latestModals.onConfirmDelete(); });

  assert.equal(streamAborted, false, 'refused 409 delete must NOT abort the active reply stream');
  assert.equal(sidebarChat.activeConversationId, 'conv-parent', 'UI must roll back to the original conversation');
  assert.equal(chatRuntimeStore.isStreaming('conv-parent'), true);

  // Stream continues receiving chunks and finishes cleanly
  act(() => {
    liveStream.push('event: chunk\ndata: {"text":" + part 2"}\n\n');
    liveStream.close();
  });
  await act(async () => { await sendPromise; });

  assert.equal(chatRuntimeStore.isStreaming('conv-parent'), false);
  assert.deepEqual(readCachedMessages('conv-parent')?.messages.map(m => m.id), ['u-1', 'a-final']);
});

test('P2 regression: search jump target load succeeds regardless of response order against concurrent normal refresh', async () => {
  const { useMessagePaging } = require(path.join(root, 'src/hooks/chat/useMessagePaging.ts'));
  const targetMsg = makeMessage('conv-jump', 'msg-early', 5, 'user', 'found early');
  const latestMsg = makeMessage('conv-jump', 'msg-latest', 200, 'assistant', 'latest reply');

  // Case A: normal refresh resolves first, target search load resolves second -> target must NOT be dropped
  {
    clearCachedMessages();
    const targetGate = deferred();
    const refreshGate = deferred();
    global.fetch = async (url) => {
      const u = new URL(url, 'http://localhost');
      if (u.searchParams.get('around_message_id') === 'msg-early') {
        await targetGate.promise;
        return json({
          messages: [targetMsg, latestMsg],
          hasMore: true,
          oldestSeq: 5,
          unextractedCount: 0,
          totalTokens: 10,
        });
      }
      await refreshGate.promise;
      return json({
        messages: [latestMsg],
        hasMore: true,
        oldestSeq: 141,
        unextractedCount: 0,
        totalTokens: 10,
      });
    };

    const { result, unmount } = renderHook(() => useMessagePaging({
      activeConvId: 'conv-jump',
      targetConversationId: 'conv-jump',
      targetMessageId: 'msg-early',
      targetRequestId: 1,
      pageSize: 60,
    }));

    let refreshPromise;
    act(() => { refreshPromise = result.current.refreshMessagesForConversation('conv-jump'); });
    await act(async () => {
      refreshGate.resolve();
      await refreshPromise;
    });
    await act(async () => {
      targetGate.resolve();
    });
    await waitFor(() => assert.equal(result.current.scrollSignal?.kind, 'target'));
    assert.equal(result.current.scrollSignal.targetMessageId, 'msg-early');
    assert.equal(result.current.visibleMessages.some(m => m.id === 'msg-early'), true);
    unmount();
  }

  // Case B: target search load resolves first, concurrent normal refresh resolves second -> refresh must NOT overwrite target window
  {
    clearCachedMessages();
    const targetGate = deferred();
    const refreshGate = deferred();
    global.fetch = async (url, init = {}) => {
      const u = new URL(url, 'http://localhost');
      if (u.searchParams.get('around_message_id') === 'msg-early') {
        await targetGate.promise;
        return json({
          messages: [targetMsg, latestMsg],
          hasMore: true,
          oldestSeq: 5,
          unextractedCount: 0,
          totalTokens: 10,
        });
      }
      return new Promise((resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        refreshGate.promise.then(() => resolve(json({
          messages: [latestMsg],
          hasMore: true,
          oldestSeq: 141,
          unextractedCount: 0,
          totalTokens: 10,
        })));
      });
    };

    const { result, unmount } = renderHook(() => useMessagePaging({
      activeConvId: 'conv-jump',
      targetConversationId: 'conv-jump',
      targetMessageId: 'msg-early',
      targetRequestId: 2,
      pageSize: 60,
    }));

    let refreshPromise;
    act(() => { refreshPromise = result.current.refreshMessagesForConversation('conv-jump'); });
    await act(async () => { targetGate.resolve(); });
    await waitFor(() => assert.equal(result.current.scrollSignal?.kind, 'target'));

    await act(async () => {
      refreshGate.resolve();
      await refreshPromise;
    });
    assert.equal(result.current.visibleMessages.some(m => m.id === 'msg-early'), true, 'late normal refresh must not wipe search target');
    unmount();
  }
});

test('P2 regression: slower memory summary refresh from conv A cannot overwrite newer memory summary from conv B of same character', async () => {
  const { useMemoryTaskPolling } = require(path.join(root, 'src/hooks/chat/useMemoryTaskPolling.ts'));
  const memFetchA = deferred();
  const memFetchB = deferred();
  let memFetchCount = 0;

  writeCharacterContext('char-mem-race', {
    conversations: [makeConversation('char-mem-race', 'conv-a'), makeConversation('char-mem-race', 'conv-b')],
    totalConversations: 2,
    hasMoreConversations: false,
    memorySummary: { count: 0, tokenEstimate: 0 },
  });
  chatRuntimeStore.setActiveContext('char-mem-race', 'conv-b');

  global.fetch = async (url) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/memory-tasks') {
      const cid = u.searchParams.get('conversation_id');
      return json({ status: 'done', mergeCount: 1, updatedAt: cid === 'conv-a' ? 't1' : 't2' });
    }
    if (u.pathname === '/api/memories') {
      memFetchCount += 1;
      if (memFetchCount === 1) {
        await memFetchA.promise;
        return json({ count: 1, tokenEstimate: 20 });
      }
      await memFetchB.promise;
      return json({ count: 2, tokenEstimate: 55 });
    }
    if (u.pathname === '/api/messages') {
      return json({ messages: [], hasMore: false, oldestSeq: null, unextractedCount: 0, totalTokens: 0 });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  const { result } = renderHook(() => useMemoryTaskPolling({
    activeConvId: 'conv-b',
    showToast,
    t: translate,
    refreshMessageCountsForConversation: async () => {},
  }));

  let pollA;
  let pollB;
  act(() => { pollA = result.current.pollMemoryTask('conv-a', 'char-mem-race'); });
  await waitFor(() => assert.equal(memFetchCount, 1));
  act(() => { pollB = result.current.pollMemoryTask('conv-b', 'char-mem-race'); });
  await waitFor(() => assert.equal(memFetchCount, 2));

  // B resolves first with 2 memories, A resolves later with 1 stale memory
  await act(async () => {
    memFetchB.resolve();
    await pollB;
  });
  assert.deepEqual(readCharacterContext('char-mem-race').memorySummary, { count: 2, tokenEstimate: 55 });

  await act(async () => {
    memFetchA.resolve();
    await pollA;
  });
  assert.deepEqual(
    readCharacterContext('char-mem-race').memorySummary,
    { count: 2, tokenEstimate: 55 },
    'slower stale memory summary refresh from conv A must not overwrite newer 2-memory summary from conv B',
  );
});

test('P2 regression: unmounting chat page still completes 5s replacement-failure restore PUT while confirmed delete cancels it', async () => {
  const { useChatImageGeneration } = require(path.join(root, 'src/hooks/chat/useChatImageGeneration.ts'));
  const previousSetTimeout = global.setTimeout;
  const previousClearTimeout = global.clearTimeout;
  const scheduled = new Map();
  let nextTimer = 1;
  global.setTimeout = (cb, ms) => {
    const id = nextTimer++;
    scheduled.set(id, { cb, ms });
    return id;
  };
  global.clearTimeout = id => { scheduled.delete(id); };

  try {
    const restoreRequests = [];
    const existingImg = { id: 'img-1', url: '/api/files/generated/old.png', prompt: 'old', status: 'ready' };
    const msg = {
      ...makeMessage('conv-img', 'msg-img', 1, 'assistant', 'pic'),
      metadata: { generatedImages: [existingImg] },
    };
    writeCachedMessages('conv-img', { messages: [msg], hasMore: false, oldestSeq: 1 });
    chatRuntimeStore.setActiveContext('char-img', 'conv-img');

    global.fetch = async (url, init = {}) => {
      const u = new URL(url, 'http://localhost');
      if (u.pathname === '/api/image-gen') {
        return json({ error: 'backend failed' }, 500);
      }
      if (u.pathname === '/api/messages/msg-img' && init.method === 'PUT') {
        const body = JSON.parse(init.body);
        if (body.imageCancellation?.restoreFailed) {
          restoreRequests.push(body.imageCancellation);
          return json({ ...msg, metadata: { generatedImages: [existingImg] } });
        }
        return json({ ...msg, metadata: body.metadata });
      }
      throw new Error(`Unexpected fetch ${init.method || 'GET'} ${url}`);
    };

    // 1. Unmounting ChatView (e.g. navigating to /settings) must NOT cancel the 5s restore timer
    const hook1 = renderHook(() => useChatImageGeneration({
      activeConvId: 'conv-img',
      updateMessagesForConversation: (cid, updater) => {
        const current = readCachedMessages(cid)?.messages ?? [];
        writeCachedMessages(cid, { messages: updater(current), hasMore: false, oldestSeq: 1 });
      },
      markSkipNextScroll: noop,
      showToast,
      t: translate,
    }));

    await act(async () => {
      await hook1.result.current.handleGenerateImage('msg-img', 'new prompt', 'img-1');
    });
    const restoreTimer = [...scheduled.values()].find(entry => entry.ms === 5000);
    assert.ok(restoreTimer, 'replacement failure must schedule a 5s restore timer');

    // Leave chat page (unmount) before 5s elapses
    hook1.unmount();
    assert.equal(scheduled.size, 1, 'unmounting chat page must keep the 5s server restore timer alive');

    // Fire the 5s timer -> server restore PUT with requestToken still executes
    await act(async () => { await restoreTimer.cb(); });
    assert.equal(restoreRequests.length, 1);
    assert.equal(restoreRequests[0].imageId, 'img-1');
    assert.equal(restoreRequests[0].restoreFailed, true);

    // 2. Confirmed conversation deletion DOES cancel the 5s restore timer for that conversation
    scheduled.clear();
    writeCachedMessages('conv-img', { messages: [msg], hasMore: false, oldestSeq: 1 });
    const hook2 = renderHook(() => useChatImageGeneration({
      activeConvId: 'conv-img',
      updateMessagesForConversation: (cid, updater) => {
        const current = readCachedMessages(cid)?.messages ?? [];
        writeCachedMessages(cid, { messages: updater(current), hasMore: false, oldestSeq: 1 });
      },
      markSkipNextScroll: noop,
      showToast,
      t: translate,
    }));
    await act(async () => {
      await hook2.result.current.handleGenerateImage('msg-img', 'new prompt', 'img-1');
    });
    assert.equal(scheduled.size, 1);
    hook2.result.current.abortImageRequestsForConversation('conv-img', { cancelRestoreTimers: true });
    assert.equal(scheduled.size, 0, 'confirmed conversation deletion must cancel pending restore timers');
    hook2.unmount();
  } finally {
    global.setTimeout = previousSetTimeout;
    global.clearTimeout = previousClearTimeout;
  }
});
