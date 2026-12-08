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
const translate = key => key;
const toasts = [];
const showToast = (message, type) => toasts.push({ message, type });

let latestHeader = null;
let latestInput = null;
let latestList = null;
let latestModals = null;
let latestConfirmModals = [];
const abortedImageConvs = [];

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
      handleGenerateImage: noop,
      generatingImageMessageIds: new Set(),
      maybeAutoGenerateImageFromMessages: noop,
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
  './ConversationListPanels': { ConversationDrawer: () => null },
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
      return props.streamingBubble || null;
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
const { chatRuntimeStore } = require(path.join(root, 'src/lib/chat-runtime-store.ts'));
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

test('concurrent streams isolate webSearching indicator across conversations in ChatView', async () => {
  const charA = makeCharacter('char-ws');
  const convA = makeConversation('char-ws', 'conv-a');
  const convB = makeConversation('char-ws', 'conv-b');
  const streamA = createControllableSseResponse();
  const streamB = createControllableSseResponse();
  let sidebarChat = null;

  global.fetch = async (url, init = {}) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/settings') return json({ model: 'm' });
    if (u.pathname === '/api/conversations') return json([convA, convB], 200, { 'X-Has-More': 'false' });
    if (u.pathname === '/api/memories') return json([]);
    if (u.pathname === '/api/messages') {
      return json({ messages: [], hasMore: false, oldestSeq: null, unextractedCount: 0, totalTokens: 0 });
    }
    if (u.pathname === '/api/chat') {
      const body = JSON.parse(init.body);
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
  act(() => { sendA = latestInput.onSend('hello a'); });
  await waitFor(() => assert.equal(chatRuntimeStore.isStreaming('conv-a'), true));

  act(() => {
    streamA.push('event: search\ndata: {"status":"searching"}\n\n');
  });
  await waitFor(() => assert.equal(chatRuntimeStore.getConvSnapshot('conv-a').webSearching, true));

  // Switch to conv-b, start concurrent search + finish conv-b
  act(() => { sidebarChat.onSelectConversation('conv-b'); });
  await waitFor(() => assert.equal(sidebarChat.activeConversationId, 'conv-b'));
  assert.equal(chatRuntimeStore.getConvSnapshot('conv-b').webSearching, false);

  act(() => { sendB = latestInput.onSend('hello b'); });
  await waitFor(() => assert.equal(chatRuntimeStore.isStreaming('conv-b'), true));
  act(() => {
    streamB.push('event: search\ndata: {"status":"searching"}\n\n');
    streamB.push('event: search\ndata: {"status":"done"}\n\n');
    streamB.push('event: chunk\ndata: {"text":"reply b"}\n\n');
    streamB.close();
  });
  await act(async () => { await sendB; });

  // Conv A must STILL show webSearching=true even after Conv B searched & finished
  assert.equal(chatRuntimeStore.getConvSnapshot('conv-a').webSearching, true);
  act(() => { sidebarChat.onSelectConversation('conv-a'); });
  await waitFor(() => assert.equal(sidebarChat.activeConversationId, 'conv-a'));
  assert.equal(latestList.streamingBubble.props.children.props.loadingLabel, 'chat.webSearching');

  act(() => {
    streamA.push('event: chunk\ndata: {"text":"reply a"}\n\n');
    streamA.close();
  });
  await act(async () => { await sendA; });
  assert.equal(chatRuntimeStore.getConvSnapshot('conv-a').webSearching, false);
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
    if (u.pathname === '/api/memories') return json([]);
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
    if (u.pathname === '/api/memories') return json([]);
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

  let creating;
  act(() => { creating = latestHeader.onNewChat(); });
  await waitFor(() => assert.equal(sidebarChat.activeConversationId, 'conv-greet-1'));
  // While greeting POST is still pending, useMessagePaging must skip redundant empty GET
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(emptyGetCallsForNewConv, 0, 'initial empty GET must be suppressed while seedingGreeting is active');

  greetingGate.resolve();
  await act(async () => { await creating; });

  await waitFor(() => assert.deepEqual(latestList.visibleMessages.map(m => m.id), ['msg-greet']));
  assert.deepEqual(readCachedMessages('conv-greet-1')?.messages.map(m => m.id), ['msg-greet']);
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
    if (u.pathname === '/api/memories') return json([]);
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
    if (u.pathname === '/api/memories') return json([]);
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
    if (u.pathname === '/api/memories') return json([]);
    if (u.pathname === '/api/conversations/conv-r1/reset-extraction' && init.method === 'POST') {
      await resetGate.promise;
      return json({ resetCount: 2 });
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

test('memory polling completion refreshes character memories across sibling conversations of the same character', async () => {
  const { useMemoryTaskPolling } = require(path.join(root, 'src/hooks/chat/useMemoryTaskPolling.ts'));
  const pollGate = deferred();
  const updatedMemories = [
    { id: 'mem-1', character_id: 'char-mem', category: 'fact', content: 'likes matcha', importance: 0.8 },
  ];

  writeCharacterContext('char-mem', {
    conversations: [makeConversation('char-mem', 'conv-1'), makeConversation('char-mem', 'conv-2')],
    memories: [],
  });
  chatRuntimeStore.setActiveContext('char-mem', 'conv-1');

  global.fetch = async (url) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/memory-tasks') {
      await pollGate.promise;
      return json({ status: 'done', mergeCount: 1, updatedAt: '2026-08-01T00:01:00.000Z' });
    }
    if (u.pathname === '/api/memories') {
      return json(updatedMemories);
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
      updateServerCounts: noop,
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
    readCharacterContext('char-mem').memories.map(m => m.id),
    ['mem-1'],
    'character memories cache must still refresh when user switches to a sibling conversation of the same character',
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

  writeCharacterContext('char-nav', { conversations: [convA, convB], memories: [] });

  global.fetch = async (url) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/settings') return json({ model: 'm' });
    if (u.pathname === '/api/conversations') {
      convFetchStarted = true;
      await convListGate.promise;
      convFetchResolved = true;
      return json([convA, convB], 200, { 'X-Has-More': 'false' });
    }
    if (u.pathname === '/api/memories') return json([]);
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
  await act(async () => {
    convListGate.resolve();
    await waitFor(() => assert.equal(convFetchResolved, true));
    await new Promise(resolve => setTimeout(resolve, 10));
  });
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
    if (u.pathname === '/api/memories') return json([]);
    if (u.pathname === '/api/messages') {
      // Initial GET returns empty; post-stream refresh (after stream closes) is held by refreshGate
      if (postStreamRefreshStarted) {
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
  await new Promise(resolve => setTimeout(resolve, 15));

  // Delete conversation while post-stream refresh is still in flight
  act(() => { latestHeader.onRequestDelete(); });
  await waitFor(() => assert.equal(latestModals.deleteOpen, true));
  await act(async () => { await latestModals.onConfirmDelete(); });
  refreshGate.resolve();
  await act(async () => { await sendPromise; });

  assert.equal(refreshAborted, true, 'deleting conversation must abort in-flight post-stream refresh');
  assert.equal(readCachedMessages('conv-first'), null, 'late post-stream refresh must not resurrect deleted conversation in cache');
});

test('P1 regression: paging older during SWR with 190 server messages refetches continuous range without missing 121-130', async () => {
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
        unextractedCount: 0,
        totalTokens: 380,
      });
    }
    if (fromSeq === '1') {
      return json({
        messages: allMessages,
        hasMore: false,
        oldestSeq: 1,
        unextractedCount: 0,
        totalTokens: 380,
      });
    }
    await swrGate.promise;
    // Latest page 131..190 (disjoint from cached 1..120)
    return json({
      messages: allMessages.slice(130, 190),
      hasMore: true,
      oldestSeq: 131,
      unextractedCount: 0,
      totalTokens: 380,
    });
  };

  const { result } = renderHook(() => useMessagePaging({
    activeConvId: 'conv-gap',
    pageSize: 60,
  }));

  await waitFor(() => assert.equal(result.current.visibleMessages.length, 60));

  // User loads older 1..60 while SWR limit=60 is still in flight
  await act(async () => { await result.current.loadOlderMessages(); });
  assert.equal(result.current.visibleMessages.length, 120);
  assert.equal(result.current.hasOlderMessages, false);

  // SWR returns 131..190 -> hook must detect gap & refetch from_seq=1 to get full continuous 1..190
  await act(async () => {
    swrGate.resolve();
  });
  await waitFor(() => assert.equal(result.current.visibleMessages.length, 190));

  assert.equal(result.current.visibleMessages[0].id, 'm-1');
  assert.equal(result.current.visibleMessages[120].id, 'm-121', 'messages 121-130 must not be missing');
  assert.equal(result.current.visibleMessages[189].id, 'm-190');
  assert.equal(result.current.hasOlderMessages, false);
  assert.equal(requestedParams.some(p => p.fromSeq === '1'), true);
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
    if (u.pathname === '/api/memories') return json([]);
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

test('P2 regression: slower memory list refresh from conv A cannot overwrite newer memory list from conv B of same character', async () => {
  const { useMemoryTaskPolling } = require(path.join(root, 'src/hooks/chat/useMemoryTaskPolling.ts'));
  const memFetchA = deferred();
  const memFetchB = deferred();
  let memFetchCount = 0;

  writeCharacterContext('char-mem-race', {
    conversations: [makeConversation('char-mem-race', 'conv-a'), makeConversation('char-mem-race', 'conv-b')],
    memories: [],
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
        return json([
          { id: 'mem-1', character_id: 'char-mem-race', category: 'fact', content: 'only one' },
        ]);
      }
      await memFetchB.promise;
      return json([
        { id: 'mem-1', character_id: 'char-mem-race', category: 'fact', content: 'only one' },
        { id: 'mem-2', character_id: 'char-mem-race', category: 'fact', content: 'second newer memory' },
      ]);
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
    updateServerCounts: noop,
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
  assert.deepEqual(readCharacterContext('char-mem-race').memories.map(m => m.id), ['mem-1', 'mem-2']);

  await act(async () => {
    memFetchA.resolve();
    await pollA;
  });
  assert.deepEqual(
    readCharacterContext('char-mem-race').memories.map(m => m.id),
    ['mem-1', 'mem-2'],
    'slower stale memory refresh from conv A must not overwrite newer 2-memory list from conv B',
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
