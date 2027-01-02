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
const { act, cleanup, renderHook } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};
require.extensions['.ts'] = function loadTs(module, filename) {
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

const character = {
  id: 'char-a',
  name: 'Alice',
  avatar_url: null,
  basic_info: '',
  personality: '',
  scenario: '',
  greeting: '欢迎回来',
  example_dialogue: '',
  system_prompt: '',
  other_info: '',
  image_tags: '',
  user_image_tags: '',
  created_at: '2026-07-11T00:00:00.000Z',
  updated_at: '2026-07-11T00:00:00.000Z',
};

const conversation = {
  id: 'conv-new',
  character_id: 'char-a',
  title: '新的对话',
  ignore_memory: 0,
  created_at: '2026-07-11T00:00:00.000Z',
  updated_at: '2026-07-11T00:00:00.000Z',
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function renderNewChatHook(overrides = {}) {
  const { writeCharacterContext } = require('../src/lib/character-context-cache.ts');
  writeCharacterContext(character.id, {
    conversations: [{ ...conversation, id: 'conv-old' }],
    memories: [],
  });
  const selected = [];
  const refreshed = [];
  const toasts = [];

  const { useNewChat } = require('../src/hooks/chat/useNewChat.ts');
  const { result } = renderHook(() => useNewChat({
    character,
    selectActiveConvId: id => selected.push(id),
    refreshConversationState: async id => { refreshed.push(id); },
    showToast: (message, type) => toasts.push({ message, type }),
    t: key => key,
    ...overrides,
  }));

  return {
    result,
    selected,
    refreshed,
    toasts,
  };
}

test.afterEach(() => {
  cleanup();
  delete global.fetch;
  const { clearCachedMessages } = require('../src/lib/chat-message-cache.ts');
  const { clearCharacterContext } = require('../src/lib/character-context-cache.ts');
  const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');
  clearCachedMessages();
  clearCharacterContext();
  chatRuntimeStore.reset();
});

test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('useNewChat validates the conversation shape before mutating visible state', async () => {
  global.fetch = async url => {
    assert.equal(url, '/api/conversations');
    return jsonResponse({ title: 'missing required identity fields' }, 201);
  };
  const state = renderNewChatHook({ character: { ...character, greeting: '' } });

  await act(() => state.result.current.handleNewChat());

  const { readCharacterContext } = require('../src/lib/character-context-cache.ts');
  assert.deepEqual(readCharacterContext(character.id).conversations.map(item => item.id), ['conv-old']);
  assert.deepEqual(state.selected, []);
  assert.deepEqual(state.refreshed, []);
  assert.deepEqual(state.toasts, [{ message: 'common.operationFailed: Invalid conversation response', type: 'error' }]);
});

test('useNewChat keeps a validated conversation and an empty cache when greeting creation fails', async () => {
  global.fetch = async url => {
    if (url === '/api/conversations') return jsonResponse(conversation, 201);
    if (url === '/api/messages') return jsonResponse({ error: 'greeting write failed' }, 500);
    throw new Error(`unexpected fetch ${url}`);
  };
  const state = renderNewChatHook();

  await act(() => state.result.current.handleNewChat());

  const { readCachedMessages } = require('../src/lib/chat-message-cache.ts');
  const { readCharacterContext } = require('../src/lib/character-context-cache.ts');
  const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');
  assert.deepEqual(readCharacterContext(character.id).conversations.map(item => item.id), ['conv-new', 'conv-old']);
  assert.deepEqual(state.selected, ['conv-new']);
  assert.equal(chatRuntimeStore.getConvSnapshot('conv-new').seedingGreeting, false);
  assert.deepEqual(readCachedMessages('conv-new'), {
    messages: [],
    hasMore: false,
    oldestSeq: null,
    unextractedCount: 0,
    totalTokens: 0,
  });
  assert.deepEqual(state.refreshed, ['conv-new']);
  assert.deepEqual(state.toasts, [{
    message: 'chat.greetingCreateFailed: greeting write failed',
    type: 'error',
  }]);
});

test('useNewChat applies a validated greeting after initializing the new conversation', async () => {
  const greetingMessage = {
    id: 'msg-greeting',
    conversation_id: 'conv-new',
    role: 'assistant',
    content: '欢迎回来',
    token_count: 4,
    created_at: '2026-07-11T00:00:01.000Z',
    seq: 1,
    metadata: {},
  };
  const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');
  let seedingDuringGreetingPost = false;
  global.fetch = async url => {
    if (url === '/api/conversations') return jsonResponse(conversation, 201);
    if (url === '/api/messages') {
      seedingDuringGreetingPost = chatRuntimeStore.getConvSnapshot('conv-new').seedingGreeting;
      return jsonResponse(greetingMessage, 201);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const state = renderNewChatHook();

  await act(() => state.result.current.handleNewChat());

  const { readCachedMessages } = require('../src/lib/chat-message-cache.ts');
  assert.equal(seedingDuringGreetingPost, true, 'greeting POST must run under seedingGreeting fence');
  assert.equal(chatRuntimeStore.getConvSnapshot('conv-new').seedingGreeting, false);
  assert.deepEqual(readCachedMessages('conv-new'), {
    messages: [greetingMessage],
    hasMore: false,
    oldestSeq: 1,
    unextractedCount: 0,
    totalTokens: 4,
  });
  assert.deepEqual(state.toasts, []);
});

test('useNewChat expands {{user}}, {{char}}, and {{time}} in greeting while leaving character.greeting intact', async () => {
  const templateGreeting = '你好 {{user}}，我是 {{char}}，现在是 {{time}}。';
  const cardCharacter = { ...character, name: '露米', greeting: templateGreeting };
  let postedBody = null;
  global.fetch = async (url, init) => {
    if (url === '/api/conversations') return jsonResponse(conversation, 201);
    if (url === '/api/messages') {
      postedBody = JSON.parse(init.body);
      return jsonResponse({
        id: 'msg-greeting-expanded',
        conversation_id: 'conv-new',
        role: 'assistant',
        content: postedBody.content,
        token_count: 10,
        created_at: '2026-07-11T00:00:01.000Z',
        seq: 1,
        metadata: {},
      }, 201);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const state = renderNewChatHook({
    character: cardCharacter,
    userName: '星野',
    clientTimezone: 'Asia/Tokyo',
  });

  await act(() => state.result.current.handleNewChat());

  assert.ok(postedBody, 'expected POST /api/messages');
  assert.match(postedBody.content, /^你好 星野，我是 露米，现在是 \d{2}:\d{2}。$/);
  assert.doesNotMatch(postedBody.content, /\{\{(user|char|time)\}\}/i);
  assert.equal(cardCharacter.greeting, templateGreeting, 'character.greeting template must remain unmodified');
});

test('useNewChat waits for settings before persisting greeting when display name has not loaded yet', async () => {
  const templateGreeting = '你好 {{user}}，我是 {{char}}。';
  const cardCharacter = { ...character, name: '露米', greeting: templateGreeting };
  let releaseSettings;
  const settingsGate = new Promise(resolve => { releaseSettings = resolve; });
  let postedGreeting = null;
  const calls = [];

  global.fetch = async (url, init) => {
    calls.push(`${init?.method || 'GET'} ${url}`);
    if (url === '/api/conversations') return jsonResponse(conversation, 201);
    if (url === '/api/settings') {
      await settingsGate;
      return jsonResponse({ user_name: '晚风', client_timezone: 'Asia/Tokyo' }, 200);
    }
    if (url === '/api/messages') {
      postedGreeting = JSON.parse(init.body).content;
      return jsonResponse({
        id: 'msg-greeting-deferred',
        conversation_id: 'conv-new',
        role: 'assistant',
        content: postedGreeting,
        token_count: 10,
        created_at: '2026-07-11T00:00:01.000Z',
        seq: 1,
        metadata: {},
      }, 201);
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  // 模拟 ChatView 首屏还没拉到 /api/settings：未传 userName / clientTimezone
  const state = renderNewChatHook({ character: cardCharacter });
  let done = false;
  const runPromise = act(async () => {
    await state.result.current.handleNewChat();
    done = true;
  });

  // 给已发出的微任务让路，检查设置请求未完成前绝不写入开场白
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(postedGreeting, null, '设置未加载完成前不得把开场白落库');
  assert.equal(done, false, '新建对话流程仍在等待设置加载');
  assert.ok(calls.includes('GET /api/settings'), '应主动拉取一次设置');

  releaseSettings();
  await runPromise;
  assert.equal(done, true);
  assert.ok(postedGreeting, '设置加载完成后应写入开场白');
  assert.equal(postedGreeting, '你好 晚风，我是 露米。', '开场白必须按真实显示名展开，而不是默认的「用户」');
});
