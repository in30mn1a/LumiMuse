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
const previousSessionStorage = Object.getOwnPropertyDescriptor(global, 'sessionStorage');
const previousLocalStorage = Object.getOwnPropertyDescriptor(global, 'localStorage');
Object.defineProperty(global, 'sessionStorage', {
  configurable: true,
  writable: true,
  value: window.sessionStorage,
});
Object.defineProperty(global, 'localStorage', {
  configurable: true,
  writable: true,
  value: window.localStorage,
});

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

// 捕获 ChatView 的关键展示 props，其余重型子组件替换为轻量替身
let latestHeader = null;
let latestInput = null;
let latestList = null;
let latestToolbar = null;
let latestSidebar = null;
let latestSearch = null;
let homeMode = false;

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
    default: props => {
      latestSidebar = props;
      return null;
    },
  },
  '@/components/search/GlobalSearch': {
    __esModule: true,
    default: props => {
      latestSearch = props;
      return null;
    },
  },
  '@/components/ui/ConfirmModal': { __esModule: true, default: () => null },
  // token 估算直接按字符长度计算，便于断言「设定字段长度被算进去」
  '@/lib/token-counter-client': { estimateClientTokens: text => String(text || '').length },
  '@/lib/character-image-list-cache': { loadCharacterImageList: async () => [] },
  '@/lib/image-blob-cache': { forgetImageBlobs: async () => {} },
  '@/hooks/chat/useChatScrollController': { useChatScrollController: () => scrollControllerStub },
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
  'next/dynamic': { __esModule: true, default: () => () => null },
  './ImageManagerModal': { __esModule: true, default: () => null },
  './MessageBubble': { __esModule: true, default: () => null },
  './ChatToolbar': {
    __esModule: true,
    default: props => {
      latestToolbar = props;
      return null;
    },
  },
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
      return null;
    },
  },
  './ChatModals': {
    __esModule: true,
    default: props => React.createElement(React.Fragment, null, props.children),
  },
};

// React 需在 mocks 的 icons 工厂执行前就绪
const React = require('react');

Module._load = function loadWithMocks(request, parent, isMain) {
  // Home 测试里需要真实 ChatView 跑快捷回复与 token 统计，因此不替换 ChatView
  if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
  return originalLoad.call(this, request, parent, isMain);
};

const Home = require(path.join(root, 'src/app/page.tsx')).default;
const ChatView = require(path.join(root, 'src/components/chat/ChatView.tsx')).default;
const { useNewChat } = require(path.join(root, 'src/hooks/chat/useNewChat.ts'));
const { chatRuntimeStore } = require(path.join(root, 'src/lib/chat-runtime-store.ts'));
const { clearCharacterDetailCache } = require(path.join(root, 'src/lib/character-detail-cache.ts'));
const { clearCachedMessages, writeCachedMessages } = require(path.join(root, 'src/lib/chat-message-cache.ts'));
const { clearCharacterContext } = require(path.join(root, 'src/lib/character-context-cache.ts'));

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

function makeSummary(id, extra = {}) {
  return {
    id,
    name: `角色${id}`,
    avatar_url: null,
    sort_order: 0,
    group_id: null,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...extra,
  };
}

function makeFull(id, extra = {}) {
  return {
    ...makeSummary(id),
    basic_info: '基础设定',
    personality: '温柔',
    scenario: '日常',
    greeting: `你好，我是${id}`,
    example_dialogue: '',
    system_prompt: '你是陪伴型角色',
    other_info: '',
    image_tags: '',
    user_image_tags: '',
    active_preset_id: null,
    memory_chat_injection_mode: 'full',
    reply_suggestions_enabled: false,
    ...extra,
  };
}

function makeConversation(characterId, id) {
  return {
    id,
    character_id: characterId,
    title: `会话 ${id}`,
    ignore_memory: 0,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  };
}

function makeMessage(conversationId, id, seq, role = 'assistant', content = `内容-${id}`) {
  return {
    id,
    conversation_id: conversationId,
    role,
    content,
    token_count: content.length,
    created_at: `2026-12-01T00:00:${String(seq).padStart(2, '0')}.000Z`,
    seq,
    metadata: {},
  };
}

/**
 * 可控网络环境：角色详情请求挂起，由测试显式 resolve/reject。
 */
function createNetwork() {
  const detailCalls = [];
  const createConversationCalls = [];
  const greetingPosts = [];
  const settingsCalls = [];
  const handlers = new Map();
  const characterById = new Map();

  global.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const parsed = new URL(url, 'http://localhost');
    const method = (init.method || 'GET').toUpperCase();
    const charMatch = parsed.pathname.match(/^\/api\/characters\/([^/]+)$/);

    if (charMatch && method === 'GET') {
      const id = decodeURIComponent(charMatch[1]);
      detailCalls.push(id);
      const custom = handlers.get(id);
      if (custom) return custom();
      const found = characterById.get(id);
      return found ? json(found) : json({ error: 'Not found' }, 404);
    }
    if (parsed.pathname === '/api/settings' && method === 'GET') {
      settingsCalls.push(url);
      return json({ user_name: '主人', client_timezone: 'Asia/Shanghai', model: 'm' });
    }
    if (parsed.pathname === '/api/conversations' && method === 'POST') {
      const body = JSON.parse(init.body);
      createConversationCalls.push(body);
      const conv = makeConversation(body.character_id, `conv-new-${createConversationCalls.length}`);
      return json(conv, 201);
    }
    if (parsed.pathname === '/api/conversations' && method === 'GET') {
      const characterId = parsed.searchParams.get('character_id');
      const convs = [...conversationsByChar.get(characterId) || []];
      return json(convs, 200, { 'X-Has-More': 'false' });
    }
    if (parsed.pathname === '/api/memories' && method === 'GET') {
      return json({ count: 0, tokenEstimate: 0 });
    }
    if (parsed.pathname === '/api/messages' && method === 'POST') {
      const body = JSON.parse(init.body);
      greetingPosts.push(body);
      return json(makeMessage(body.conversation_id, `msg-greet-${greetingPosts.length}`, 1, body.role, body.content), 201);
    }
    if (parsed.pathname === '/api/messages' && method === 'GET') {
      const convId = parsed.searchParams.get('conversation_id');
      return json({
        messages: messagesByConv.get(convId) || [],
        hasMore: false,
        oldestSeq: null,
        unextractedCount: 0,
        totalTokens: 0,
      });
    }
    throw new Error(`Unexpected fetch ${method} ${url}`);
  };

  const conversationsByChar = new Map();
  const messagesByConv = new Map();

  return {
    detailCalls,
    createConversationCalls,
    greetingPosts,
    settingsCalls,
    conversationsByChar,
    messagesByConv,
    setCharacter(full) {
      characterById.set(full.id, full);
    },
    setDetailHandler(id, fn) {
      handlers.set(id, fn);
    },
    clearDetailHandler(id) {
      handlers.delete(id);
    },
  };
}

async function flush() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 10));
  });
}

function setupHomeDom() {
  window.localStorage.clear();
  window.sessionStorage.clear();
}

test.beforeEach(() => {
  toasts.length = 0;
  latestHeader = null;
  latestInput = null;
  latestList = null;
  latestToolbar = null;
  latestSidebar = null;
  latestSearch = null;
  homeMode = false;
  clearCachedMessages();
  clearCharacterContext();
  chatRuntimeStore.reset();
  setupHomeDom();
});

test.afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
  clearCachedMessages();
  clearCharacterContext();
  chatRuntimeStore.reset();
});

test.after(async () => {
  Module._load = originalLoad;
  Module._resolveFilename = originalResolveFilename;
  global.fetch = originalFetch;
  await cleanupReactDomTestEnvironment(restoreDom);
  if (previousSessionStorage) Object.defineProperty(global, 'sessionStorage', previousSessionStorage);
  else delete global.sessionStorage;
  if (previousLocalStorage) Object.defineProperty(global, 'localStorage', previousLocalStorage);
  else delete global.localStorage;
});

// ── 1. 摘要状态明确：不用空串冒充未加载 ─────────────────────────────────────

test('selecting a character shows a summary without pretending greeting is loaded as an empty string', async () => {
  const net = createNetwork();
  const fullA = makeFull('A', { greeting: '开场白A' });
  const gate = deferred();
  net.setDetailHandler('A', () => gate.promise.then(() => json(fullA)));

  render(React.createElement(Home));
  await act(async () => {
    latestSidebar.onCharacterSelect('A', makeSummary('A'));
  });

  // 侧栏选中 id 立即生效，但传给 ChatView 的 character 仍是摘要（不含 greeting 键）
  assert.equal(latestSidebar.selectedCharacterId, 'A');
  const current = readCurrentCharacter();
  assert.equal(current.id, 'A');
  assert.ok(!Object.prototype.hasOwnProperty.call(current, 'greeting'), 'summary must not masquerade as loaded greeting=""');
  assert.ok(!Object.prototype.hasOwnProperty.call(current, 'system_prompt'), 'summary must not contain system_prompt');

  await act(async () => { gate.resolve(); });
  await waitFor(() => assert.equal(readCurrentCharacter()?.greeting, '开场白A'));
});

// 读取最近一次传给 ChatView 的 character（通过 ChatHeader 的 character prop）
function readCurrentCharacter() {
  return latestHeader ? latestHeader.character : null;
}

// ── 2. 详情迟到：点「新对话」/ 点开已有会话导航代次加一也不丢弃；切到别的角色丢弃 ──

test('late detail still applies after clicking New Chat (navigation generation bumped)', async () => {
  const net = createNetwork();
  const fullA = makeFull('A', { greeting: '迟到的开场白A' });
  net.setCharacter(fullA);
  const gate = deferred();
  net.setDetailHandler('A', () => gate.promise.then(() => json(fullA)));

  render(React.createElement(Home));
  await act(async () => {
    latestSidebar.onCharacterSelect('A', makeSummary('A'));
  });
  assert.ok(!Object.prototype.hasOwnProperty.call(readCurrentCharacter(), 'greeting'));

  // 详情未返回就点「新对话」：内部会等待同一详情请求
  await act(async () => {
    latestHeader.onNewChat();
  });
  assert.equal(net.createConversationCalls.length, 0, 'must not create a conversation before detail arrives');

  await act(async () => {
    gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 20));
  });

  await waitFor(() => assert.equal(net.createConversationCalls.length, 1));
  await waitFor(() => assert.equal(net.greetingPosts.length, 1));
  assert.equal(net.greetingPosts[0].content, '迟到的开场白A');
  assert.equal(net.createConversationCalls[0].character_id, 'A');
  await waitFor(() => assert.equal(readCurrentCharacter()?.greeting, '迟到的开场白A'));
});

test('late detail still applies after opening an existing conversation of the same character', async () => {
  const net = createNetwork();
  const fullA = makeFull('A', { greeting: '开场白A', system_prompt: '完整设定' });
  const convA1 = makeConversation('A', 'conv-A1');
  const convA2 = makeConversation('A', 'conv-A2');
  net.conversationsByChar.set('A', [convA1, convA2]);
  const gate = deferred();
  net.setDetailHandler('A', () => gate.promise.then(() => json(fullA)));

  render(React.createElement(Home));
  await act(async () => {
    latestSidebar.onCharacterSelect('A', makeSummary('A'));
  });

  // 详情未到时从侧栏点开该角色已有对话（会触发 onManualConversationNavigation）
  await act(async () => {
    latestSidebar.chat.onSelectConversation(convA2.id);
    await new Promise(resolve => setTimeout(resolve, 10));
  });

  await act(async () => {
    gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 20));
  });

  await waitFor(() => assert.equal(readCurrentCharacter()?.system_prompt, '完整设定'));
  assert.equal(latestHeader.character.greeting, '开场白A');
  await waitFor(() => assert.equal(latestSidebar.chat.activeConversationId, convA2.id));
});

test('late detail is discarded once another character is selected', async () => {
  const net = createNetwork();
  const fullA = makeFull('A', { greeting: '开场白A' });
  const fullB = makeFull('B', { greeting: '开场白B' });
  net.setCharacter(fullB);
  const gateA = deferred();
  net.setDetailHandler('A', () => gateA.promise.then(() => json(fullA)));

  render(React.createElement(Home));
  await act(async () => {
    latestSidebar.onCharacterSelect('A', makeSummary('A'));
  });
  await act(async () => {
    latestSidebar.onCharacterSelect('B', makeSummary('B'));
    await new Promise(resolve => setTimeout(resolve, 5));
  });
  await act(async () => {
    gateA.resolve();
    await new Promise(resolve => setTimeout(resolve, 20));
  });

  assert.equal(readCurrentCharacter()?.id, 'B');
  assert.equal(readCurrentCharacter()?.greeting, '开场白B');
});

// ── 3. 详情请求失败：不建无开场白对话、明确提示错误、可重试成功 ─────────────────

test('detail failure blocks conversation creation with an error toast and allows retry', async () => {
  const net = createNetwork();
  const fullA = makeFull('A', { greeting: '重试后的开场白A' });
  net.setCharacter(fullA);
  let failDetail = true;
  const gate = deferred();
  net.setDetailHandler('A', async () => {
    await gate.promise;
    if (failDetail) return json({ error: 'boom detail' }, 500);
    return json(fullA);
  });

  render(React.createElement(Home));
  await act(async () => {
    latestSidebar.onCharacterSelect('A', makeSummary('A'));
  });
  assert.equal(net.detailCalls.length, 1);

  // 详情还没返回就点新对话，随后详情返回 500
  await act(async () => {
    latestHeader.onNewChat();
  });
  await act(async () => {
    gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 20));
  });

  assert.equal(net.createConversationCalls.length, 0, 'failed detail must not create a greeting-less conversation');
  assert.equal(net.greetingPosts.length, 0);
  assert.ok(
    toasts.some(entry => entry.type === 'error' && entry.message.includes('boom detail')),
    `expected error toast about failed detail, got ${JSON.stringify(toasts)}`,
  );

  // 角色详情失败横幅出现，重试后恢复完整详情
  const retryButtons = Array.from(document.querySelectorAll('button'))
    .filter(button => button.textContent === 'common.retry');
  assert.ok(retryButtons.length >= 1, 'expected a retry button on the detail error banner');

  failDetail = false;
  gate.resolve();
  await act(async () => {
    retryButtons[0].click();
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  await waitFor(() => assert.equal(readCurrentCharacter()?.greeting, '重试后的开场白A'));

  // 修复后再点新对话，开场白正常写入
  await act(async () => {
    latestHeader.onNewChat();
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  await waitFor(() => assert.equal(net.greetingPosts.length, 1));
  assert.equal(net.greetingPosts[0].content, '重试后的开场白A');
});

// ── 4. 快捷回复与角色设定 token 统计在详情到达后正确显示 ─────────────────────

test('quick reply suggestions and character token stats appear once full detail replaces the summary', async () => {
  const net = createNetwork();
  const convA = makeConversation('A', 'conv-A');
  const assistantMsg = makeMessage(convA.id, 'msg-1', 1, 'assistant', '角色回复正文');
  net.conversationsByChar.set('A', [convA]);
  net.messagesByConv.set(convA.id, [assistantMsg]);
  net.setCharacter(makeFull('A'));

  writeCachedMessages(convA.id, { messages: [assistantMsg], hasMore: false, oldestSeq: 1 });
  const stream = chatRuntimeStore.beginStream(convA.id);
  chatRuntimeStore.finishStream(convA.id, {
    token: stream.token,
    replySuggestions: {
      messageId: assistantMsg.id,
      version: 0,
      items: ['建议一', '建议二'],
      sourceContent: assistantMsg.content,
    },
  });

  const props = {
    conversationId: null,
    onSidebarChatChange: noop,
  };
  const view = render(React.createElement(ChatView, { ...props, character: makeSummary('A') }));
  await flush();

  assert.equal(latestList.quickReplies.items, undefined, 'summary must not enable suggestions before detail arrives');
  const summaryTokenCount = latestHeader.status.props.tokenCount;

  const fullA = makeFull('A', {
    reply_suggestions_enabled: true,
    system_prompt: 'S'.repeat(50),
    basic_info: 'B'.repeat(30),
    personality: '',
    scenario: '',
    other_info: '',
    example_dialogue: '',
  });
  view.rerender(React.createElement(ChatView, { ...props, character: fullA }));

  await waitFor(() => assert.deepEqual(latestList.quickReplies.items, ['建议一', '建议二']));
  await waitFor(() => assert.equal(
    latestHeader.status.props.tokenCount - summaryTokenCount,
    50 + 30,
    'character system prompt and basic info tokens must be counted after detail arrives',
  ));
});

// ── 5. useNewChat 直接单测：宏展开与 #126「等设置加载完」保留、切角色作废 ──────

function renderNewChatWithSummary(summary, extraOptions = {}) {
  const selected = [];
  const toastsLocal = [];
  const loadedDetails = [];
  const props = {
    character: summary,
    selectActiveConvId: id => selected.push(id),
    refreshConversationState: async () => {},
    showToast: (message, type) => toastsLocal.push({ message, type }),
    t: key => key,
    ensureCharacterDetail: async target => {
      const response = await fetch(`/api/characters/${target.id}`);
      if (!response.ok) return null;
      const full = await response.json();
      loadedDetails.push(full);
      return full;
    },
    ...extraOptions,
  };
  const hook = renderHook((options) => useNewChat(options), { initialProps: props });
  return { hook, selected, toasts: toastsLocal, loadedDetails };
}

test('summary-only useNewChat fetches detail first, waits for settings and expands greeting macros (#126)', async () => {
  const calls = [];
  global.fetch = async (input, init = {}) => {
    const url = String(input);
    const method = (init.method || 'GET').toUpperCase();
    calls.push(`${method} ${url}`);
    if (url === '/api/characters/char-m') {
      return json(makeFull('char-m', {
        name: '小梦',
        basic_info: '猫娘',
        greeting: '{{user}}好呀，我是{{char}}',
      }));
    }
    if (url === '/api/conversations' && method === 'POST') {
      return json(makeConversation('char-m', 'conv-m'), 201);
    }
    if (url === '/api/settings' && method === 'GET') {
      return json({ user_name: '主人' });
    }
    if (url === '/api/messages' && method === 'POST') {
      const body = JSON.parse(init.body);
      return json(makeMessage('conv-m', 'm1', 1, body.role, body.content), 201);
    }
    throw new Error(`Unexpected ${method} ${url}`);
  };

  const summary = makeSummary('char-m', { name: '小梦' });
  const { hook, selected } = renderNewChatWithSummary(summary);

  await act(async () => {
    await hook.result.current.handleNewChat();
  });

  const convIndex = calls.indexOf('POST /api/conversations');
  const detailIndex = calls.indexOf('GET /api/characters/char-m');
  const settingsIndex = calls.indexOf('GET /api/settings');
  const messageIndex = calls.indexOf('POST /api/messages');
  assert.ok(detailIndex >= 0 && detailIndex < convIndex, 'detail must be fetched before creating conversation');
  assert.ok(settingsIndex > convIndex && settingsIndex < messageIndex, 'settings must be awaited before persisting greeting when userName is undefined');
  assert.deepEqual(selected, ['conv-m']);
});

test('summary-only useNewChat aborts cleanly if user switches character while detail is loading', async () => {
  const detailGate = deferred();
  let postConversationCount = 0;
  global.fetch = async (input, init = {}) => {
    const url = String(input);
    const method = (init.method || 'GET').toUpperCase();
    if (url === '/api/characters/A' && method === 'GET') {
      await detailGate.promise;
      return json(makeFull('A', { greeting: 'A的开场白' }));
    }
    if (url === '/api/conversations' && method === 'POST') {
      postConversationCount += 1;
      return json(makeConversation('A', 'conv-late'), 201);
    }
    throw new Error(`Unexpected ${method} ${url}`);
  };

  const { hook } = renderNewChatWithSummary(makeSummary('A'));
  let pending;
  await act(async () => {
    pending = hook.result.current.handleNewChat();
  });
  // 切到角色 B：scope 变化、A 的 creating 标志由 cleanup 清理
  hook.rerender({
    character: makeSummary('B'),
    selectActiveConvId: () => {},
    refreshConversationState: async () => {},
    showToast: noop,
    t: key => key,
    ensureCharacterDetail: async target => {
      const response = await fetch(`/api/characters/${target.id}`);
      return response.ok ? response.json() : null;
    },
  });

  await act(async () => {
    detailGate.resolve();
    await pending;
  });

  assert.equal(postConversationCount, 0, 'abandoned character must not get a new conversation after detail arrives');
  assert.equal(chatRuntimeStore.getCharFlags('A').creating, false);
});

// ── 6. 详情结果不跨时间缓存：编辑设定回来/重复选中同一角色都拿到最新详情 ────────

test('leaving Home, editing character greeting and coming back then New Chat writes the new greeting', async () => {
  const net = createNetwork();
  net.setCharacter(makeFull('A', { greeting: '旧开场白', system_prompt: 'S'.repeat(10) }));
  let firstDetailRequests = net.detailCalls.length;

  const first = render(React.createElement(Home));
  await act(async () => {
    latestSidebar.onCharacterSelect('A', makeSummary('A'));
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  await waitFor(() => assert.equal(readCurrentCharacter()?.greeting, '旧开场白'));

  // 模拟进入 /characters/A 编辑并保存开场白，再客户端路由回到首页（卸载后重新挂载）
  act(() => { first.unmount(); });
  net.setCharacter(makeFull('A', { greeting: '新开场白（编辑后）', system_prompt: 'S'.repeat(80) }));

  const second = render(React.createElement(Home));
  await act(async () => {
    latestSidebar.onCharacterSelect('A', makeSummary('A'));
  });
  await act(async () => {
    latestHeader.onNewChat();
  });
  await waitFor(() => assert.equal(net.greetingPosts.length, 1));
  assert.equal(net.greetingPosts[0].content, '新开场白（编辑后）');
  assert.ok(net.detailCalls.length > firstDetailRequests, 'returning to Home must issue fresh character detail requests');
  act(() => { second.unmount(); });
});

test('reselecting the same character while mounted refetches detail, keeps showing old detail meanwhile and adopts new detail', async () => {
  const net = createNetwork();
  net.setCharacter(makeFull('A', { greeting: '第一版开场白', system_prompt: 'S'.repeat(10) }));

  render(React.createElement(Home));
  await act(async () => {
    latestSidebar.onCharacterSelect('A', makeSummary('A'));
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  await waitFor(() => assert.equal(readCurrentCharacter()?.greeting, '第一版开场白'));
  const callsBeforeSecondSelect = net.detailCalls.filter(id => id === 'A').length;

  // 模拟在别处改了角色开场白和设定；第二次选中时详情响应挂起，验证不会退回摘要或闪空
  const gate = deferred();
  net.setDetailHandler('A', () => gate.promise.then(() => json(makeFull('A', {
    greeting: '第二版开场白',
    system_prompt: 'S'.repeat(90),
  }))));

  await act(async () => {
    latestSidebar.onCharacterSelect('A', makeSummary('A'));
  });

  assert.ok(
    net.detailCalls.filter(id => id === 'A').length > callsBeforeSecondSelect,
    'reselecting the same character must trigger a fresh detail request',
  );
  assert.equal(readCurrentCharacter()?.id, 'A');
  assert.equal(readCurrentCharacter()?.greeting, '第一版开场白', 'must keep displaying the previously loaded detail while revalidating');
  const tokensWhileLoading = latestHeader.status.props.tokenCount;

  await act(async () => {
    gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  await waitFor(() => assert.equal(readCurrentCharacter()?.greeting, '第二版开场白'));
  assert.ok(latestHeader.status.props.tokenCount > tokensWhileLoading, 'token stats must update to the new character settings');
});
