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
const previousSessionStorage = Object.getOwnPropertyDescriptor(global, 'sessionStorage');
Object.defineProperty(global, 'sessionStorage', {
  configurable: true,
  writable: true,
  value: window.sessionStorage,
});

const { act, cleanup, render } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;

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
}

require.extensions['.ts'] = loadTypeScript;
require.extensions['.tsx'] = loadTypeScript;

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function character(id, suffix = '') {
  return {
    id,
    name: `Character ${id}${suffix}`,
    avatar_url: null,
    description: '',
    personality: '',
    system_prompt: `system ${id}${suffix}`,
    first_message: '',
    example_dialogues: [],
    tags: [],
    created_at: '2026-07-11T00:00:00.000Z',
    updated_at: '2026-07-11T00:00:00.000Z',
  };
}

function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createFetchHarness() {
  const requests = [];
  const fetch = input => {
    const deferred = createDeferred();
    requests.push({ url: String(input), deferred, settled: false });
    return deferred.promise;
  };

  function pending(characterId) {
    const request = requests.find(candidate => (
      !candidate.settled && candidate.url === `/api/characters/${characterId}`
    ));
    assert.ok(request, `missing pending character request for ${characterId}`);
    return request;
  }

  async function resolve(characterId, body = character(characterId, ' full')) {
    const request = pending(characterId);
    request.settled = true;
    await act(async () => {
      request.deferred.resolve(jsonResponse(body));
      await new Promise(resolveImmediate => setImmediate(resolveImmediate));
    });
  }

  async function reject(characterId, error = new Error(`failed ${characterId}`)) {
    const request = pending(characterId);
    request.settled = true;
    await act(async () => {
      request.deferred.reject(error);
      await new Promise(resolveImmediate => setImmediate(resolveImmediate));
    });
  }

  async function resolveHttpError(characterId) {
    const request = pending(characterId);
    request.settled = true;
    await act(async () => {
      request.deferred.resolve(jsonResponse({ error: `failed ${characterId}` }, { status: 500 }));
      await new Promise(resolveImmediate => setImmediate(resolveImmediate));
    });
  }

  async function settleAllPending() {
    const pendingRequests = requests.filter(request => !request.settled);
    for (const request of pendingRequests) request.settled = true;
    if (pendingRequests.length > 0) {
      await act(async () => {
        for (const request of pendingRequests) {
          request.deferred.resolve(jsonResponse({ error: 'aborted by test cleanup' }, { status: 499 }));
        }
        await new Promise(resolveImmediate => setImmediate(resolveImmediate));
      });
    }
  }

  return { fetch, pending, reject, requests, resolve, resolveHttpError, settleAllPending };
}

function loadHome() {
  let sidebarProps = null;
  let chatViewProps = null;

  function SidebarProbe(props) {
    sidebarProps = props;
    return React.createElement('div', {
      'data-testid': 'home-sidebar',
      'data-character-id': props.selectedCharacterId ?? '',
    });
  }

  function ChatViewProbe(props) {
    chatViewProps = props;
    return React.createElement('div', {
      'data-testid': 'home-chat',
      'data-character-id': props.character?.id ?? '',
      'data-conversation-id': props.conversationId ?? '',
      'data-target-message-id': props.targetMessageId ?? '',
    });
  }

  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/components/sidebar/Sidebar') {
      return { __esModule: true, default: SidebarProbe };
    }
    if (request === '@/components/chat/ChatView') {
      return { __esModule: true, default: ChatViewProbe };
    }
    if (request === '@/components/search/GlobalSearch') {
      return { __esModule: true, default: () => null };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve('../src/app/page.tsx');
    delete require.cache[resolved];
    const Home = require('../src/app/page.tsx').default;
    return {
      Home,
      getSidebarProps() {
        assert.ok(sidebarProps, 'Sidebar should have rendered');
        return sidebarProps;
      },
      getChatViewProps() {
        assert.ok(chatViewProps, 'ChatView should have rendered');
        return chatViewProps;
      },
    };
  } finally {
    Module._load = originalLoad;
  }
}

function readSelection(view) {
  const sidebar = view.getByTestId('home-sidebar');
  const chat = view.getByTestId('home-chat');
  return {
    selectedCharacterId: sidebar.dataset.characterId || null,
    characterId: chat.dataset.characterId || null,
    conversationId: chat.dataset.conversationId || null,
    targetMessageId: chat.dataset.targetMessageId || null,
  };
}

function assertSelection(view, expected) {
  assert.deepEqual(readSelection(view), expected);
  assert.equal(
    expected.selectedCharacterId,
    expected.characterId,
    'the selected character id and rendered character must stay in the same generation',
  );
  if (expected.conversationId) {
    assert.equal(
      expected.conversationId,
      `conv-${expected.characterId}`,
      'the rendered conversation must belong to the rendered character',
    );
  }
}

async function renderInitializedHome(fetchHarness) {
  const { Home, getChatViewProps, getSidebarProps } = loadHome();
  const view = render(React.createElement(Home));

  act(() => {
    getSidebarProps().onCharacterSelect('A', character('A', ' snapshot'));
  });
  assertSelection(view, {
    selectedCharacterId: 'A',
    characterId: 'A',
    conversationId: null,
    targetMessageId: null,
  });
  await fetchHarness.resolve('A');

  let conversationSelection;
  act(() => {
    conversationSelection = getSidebarProps().onConversationSelect('A', 'conv-A', 'message-A');
  });
  await act(async () => {
    await conversationSelection;
  });
  assertSelection(view, {
    selectedCharacterId: 'A',
    characterId: 'A',
    conversationId: 'conv-A',
    targetMessageId: 'message-A',
  });

  return { getChatViewProps, getSidebarProps, view };
}

for (const responseOrder of ['older-first', 'newer-first']) {
  test(`home selection keeps character then conversation promises consistent (${responseOrder})`, async () => {
    const fetchHarness = createFetchHarness();
    const originalFetch = global.fetch;
    global.fetch = fetchHarness.fetch;

    try {
      const { getSidebarProps, view } = await renderInitializedHome(fetchHarness);

      act(() => {
        getSidebarProps().onCharacterSelect('B', character('B', ' snapshot'));
      });
      assertSelection(view, {
        selectedCharacterId: 'B',
        characterId: 'B',
        conversationId: null,
        targetMessageId: null,
      });

      let selectConversation;
      act(() => {
        selectConversation = getSidebarProps().onConversationSelect('C', 'conv-C', 'message-C');
      });
      assertSelection(view, {
        selectedCharacterId: 'B',
        characterId: 'B',
        conversationId: null,
        targetMessageId: null,
      });

      if (responseOrder === 'older-first') {
        await fetchHarness.resolve('B');
        assertSelection(view, {
          selectedCharacterId: 'B',
          characterId: 'B',
          conversationId: null,
          targetMessageId: null,
        });
        await fetchHarness.resolve('C');
        await selectConversation;
      } else {
        await fetchHarness.resolve('C');
        await selectConversation;
        assertSelection(view, {
          selectedCharacterId: 'C',
          characterId: 'C',
          conversationId: 'conv-C',
          targetMessageId: 'message-C',
        });
        await fetchHarness.resolve('B');
      }

      assertSelection(view, {
        selectedCharacterId: 'C',
        characterId: 'C',
        conversationId: 'conv-C',
        targetMessageId: 'message-C',
      });
    } finally {
      cleanup();
      await fetchHarness.settleAllPending();
      global.fetch = originalFetch;
    }
  });

  test(`home selection keeps conversation then character promises consistent (${responseOrder})`, async () => {
    const fetchHarness = createFetchHarness();
    const originalFetch = global.fetch;
    global.fetch = fetchHarness.fetch;

    try {
      const { getSidebarProps, view } = await renderInitializedHome(fetchHarness);

      let selectConversation;
      act(() => {
        selectConversation = getSidebarProps().onConversationSelect('B', 'conv-B', 'message-B');
      });
      assertSelection(view, {
        selectedCharacterId: 'A',
        characterId: 'A',
        conversationId: 'conv-A',
        targetMessageId: 'message-A',
      });

      act(() => {
        getSidebarProps().onCharacterSelect('C', character('C', ' snapshot'));
      });
      assertSelection(view, {
        selectedCharacterId: 'C',
        characterId: 'C',
        conversationId: null,
        targetMessageId: null,
      });

      if (responseOrder === 'older-first') {
        await fetchHarness.resolve('B');
        await selectConversation;
        assertSelection(view, {
          selectedCharacterId: 'C',
          characterId: 'C',
          conversationId: null,
          targetMessageId: null,
        });
        await fetchHarness.resolve('C');
      } else {
        await fetchHarness.resolve('C');
        await fetchHarness.resolve('B');
        await selectConversation;
      }

      assertSelection(view, {
        selectedCharacterId: 'C',
        characterId: 'C',
        conversationId: null,
        targetMessageId: null,
      });
    } finally {
      cleanup();
      await fetchHarness.settleAllPending();
      global.fetch = originalFetch;
    }
  });
}

test('home selection failures preserve the previous complete selection', async () => {
  const fetchHarness = createFetchHarness();
  const originalFetch = global.fetch;
  global.fetch = fetchHarness.fetch;

  try {
    const { getSidebarProps, view } = await renderInitializedHome(fetchHarness);
    const previousSelection = {
      selectedCharacterId: 'A',
      characterId: 'A',
      conversationId: 'conv-A',
      targetMessageId: 'message-A',
    };

    let conversationSelection;
    act(() => {
      conversationSelection = getSidebarProps().onConversationSelect('B', 'conv-B', 'message-B');
    });
    assertSelection(view, previousSelection);
    await fetchHarness.resolveHttpError('B');
    await conversationSelection;
    assertSelection(view, previousSelection);

    act(() => {
      getSidebarProps().onCharacterSelect('C');
    });
    assertSelection(view, previousSelection);
    await fetchHarness.reject('C');
    assertSelection(view, previousSelection);
  } finally {
    cleanup();
    await fetchHarness.settleAllPending();
    global.fetch = originalFetch;
  }
});

test('reselecting the same search result creates a distinct jump request that can be consumed safely', async () => {
  const fetchHarness = createFetchHarness();
  const originalFetch = global.fetch;
  global.fetch = fetchHarness.fetch;

  try {
    const { getChatViewProps, getSidebarProps, view } = await renderInitializedHome(fetchHarness);
    const firstRequestId = getChatViewProps().targetRequestId;
    assert.equal(typeof firstRequestId, 'number');

    act(() => {
      getSidebarProps().onConversationSelect('A', 'conv-A', 'message-A', [
        { start: 0, end: 6, text: 'needle' },
      ]);
    });
    const secondRequestId = getChatViewProps().targetRequestId;
    assert.equal(typeof secondRequestId, 'number');
    assert.notEqual(secondRequestId, firstRequestId, 'the same message id must still represent a new jump');

    act(() => {
      getChatViewProps().onSearchTargetConsumed(firstRequestId);
    });
    assert.equal(readSelection(view).targetMessageId, 'message-A', 'a stale consume callback must not clear a newer jump');

    act(() => {
      getChatViewProps().onSearchTargetConsumed(secondRequestId);
    });
    assert.equal(readSelection(view).targetMessageId, null);
  } finally {
    cleanup();
    await fetchHarness.settleAllPending();
    global.fetch = originalFetch;
  }
});

test('jumping to an image targets its card, and a later search jump drops the image target', async () => {
  const fetchHarness = createFetchHarness();
  const originalFetch = global.fetch;
  global.fetch = fetchHarness.fetch;

  try {
    const { getChatViewProps, getSidebarProps, view } = await renderInitializedHome(fetchHarness);
    const previousRequestId = getChatViewProps().targetRequestId;
    const requestCount = fetchHarness.requests.length;

    act(() => { getChatViewProps().onJumpToImage('conv-A', 'message-image', 'image-1'); });
    assert.equal(readSelection(view).characterId, 'A');
    assert.equal(readSelection(view).targetMessageId, 'message-image');
    assert.equal(getChatViewProps().targetImageId, 'image-1');
    assert.notEqual(getChatViewProps().targetRequestId, previousRequestId);
    assert.equal(fetchHarness.requests.length, requestCount, 'the gallery belongs to the open character, no refetch');

    act(() => { getSidebarProps().onConversationSelect('A', 'conv-A', 'message-image'); });
    assert.equal(getChatViewProps().targetImageId, undefined, 'a search jump must center the message, not the old image');
  } finally {
    cleanup();
    await fetchHarness.settleAllPending();
    global.fetch = originalFetch;
  }
});

async function withLastChatStorage(run, { desktop = true } = {}) {
  const fetchHarness = createFetchHarness();
  const originalFetch = global.fetch;
  const previousLocalStorage = Object.getOwnPropertyDescriptor(global, 'localStorage');
  const previousMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');
  global.fetch = fetchHarness.fetch;
  Object.defineProperty(global, 'localStorage', { configurable: true, writable: true, value: window.localStorage });
  // 只有侧栏常驻的 lg+ 布局才恢复上次对话
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: query => ({
      matches: desktop && query === '(min-width: 1024px)',
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }),
  });
  window.localStorage.clear();
  try {
    await run(fetchHarness);
  } finally {
    cleanup();
    await fetchHarness.settleAllPending();
    window.localStorage.clear();
    global.fetch = originalFetch;
    if (previousLocalStorage) Object.defineProperty(global, 'localStorage', previousLocalStorage);
    else delete global.localStorage;
    if (previousMatchMedia) Object.defineProperty(window, 'matchMedia', previousMatchMedia);
    else delete window.matchMedia;
  }
}

test('home reopens the last chat on the desktop layout and keeps it updated from the chat view', async () => {
  await withLastChatStorage(async fetchHarness => {
    window.localStorage.setItem('lumimuse_last_chat', JSON.stringify({ characterId: 'A', conversationId: 'conv-A' }));
    const { Home, getChatViewProps } = loadHome();
    const view = render(React.createElement(Home));
    assert.equal(readSelection(view).characterId, null, 'nothing is selected until the character loads');

    await fetchHarness.resolve('A');
    assertSelection(view, {
      selectedCharacterId: 'A',
      characterId: 'A',
      conversationId: 'conv-A',
      targetMessageId: null,
    });

    act(() => {
      getChatViewProps().onSidebarChatChange({
        characterId: 'A',
        conversations: [],
        activeConversationId: 'conv-other',
        onSelectConversation() {},
        onNewChat() {},
        onShowAll() {},
      });
    });
    assert.deepEqual(JSON.parse(window.localStorage.getItem('lumimuse_last_chat')), {
      characterId: 'A',
      conversationId: 'conv-other',
    });
  });
});

test('returning from the gallery opens the source image, shares the detail request and beats the last chat', async () => {
  await withLastChatStorage(async fetchHarness => {
    window.localStorage.setItem('lumimuse_last_chat', JSON.stringify({ characterId: 'B', conversationId: 'conv-B' }));
    sessionStorage.setItem('lumimuse_gallery_jump', JSON.stringify({
      characterId: 'A', conversationId: 'conv-A', messageId: 'message-image', imageId: 'image-1',
    }));
    const { Home, getChatViewProps } = loadHome();
    const view = render(React.createElement(Home));
    assert.deepEqual(fetchHarness.requests.map(request => request.url), ['/api/characters/A']);
    assert.equal(sessionStorage.getItem('lumimuse_gallery_jump'), null, 'a jump is consumed once');

    await fetchHarness.resolve('A');
    assertSelection(view, {
      selectedCharacterId: 'A',
      characterId: 'A',
      conversationId: 'conv-A',
      targetMessageId: 'message-image',
    });
    assert.equal(getChatViewProps().targetImageId, 'image-1');
    cleanup();

    // 跳转还没加载完就点了同一个角色：共用在途请求，并以用户后来的选择为准
    sessionStorage.setItem('lumimuse_gallery_jump', JSON.stringify({ characterId: 'A', conversationId: 'conv-A' }));
    const second = loadHome();
    const secondView = render(React.createElement(second.Home));
    const requestCount = fetchHarness.requests.length;
    act(() => { second.getSidebarProps().onCharacterSelect('A', character('A', ' snapshot')); });
    assert.equal(fetchHarness.requests.length, requestCount, 'no duplicate detail request');
    await fetchHarness.resolve('A', { ...character('A', ' full'), greeting: '你好' });
    assert.equal(readSelection(secondView).conversationId, null);
    assert.equal(second.getChatViewProps().character.greeting, '你好');
  });
});

test('a selection made while the last chat is still loading wins over the restore', async () => {
  await withLastChatStorage(async fetchHarness => {
    window.localStorage.setItem('lumimuse_last_chat', JSON.stringify({ characterId: 'A', conversationId: 'conv-A' }));
    const { Home, getSidebarProps } = loadHome();
    const view = render(React.createElement(Home));
    const restoreRequest = fetchHarness.pending('A');

    act(() => {
      getSidebarProps().onCharacterSelect('B', character('B', ' snapshot'));
    });
    await fetchHarness.resolve('B');
    restoreRequest.settled = true;
    await act(async () => {
      restoreRequest.deferred.resolve(jsonResponse(character('A', ' full')));
      await new Promise(resolveImmediate => setImmediate(resolveImmediate));
    });

    assertSelection(view, {
      selectedCharacterId: 'B',
      characterId: 'B',
      conversationId: null,
      targetMessageId: null,
    });
  });
});

test('the drawer layout stays on the home screen instead of reopening the last chat', async () => {
  await withLastChatStorage(async fetchHarness => {
    window.localStorage.setItem('lumimuse_last_chat', JSON.stringify({ characterId: 'A', conversationId: 'conv-A' }));
    const { Home } = loadHome();
    const view = render(React.createElement(Home));
    await act(async () => {
      await new Promise(resolveImmediate => setImmediate(resolveImmediate));
    });
    assert.equal(fetchHarness.requests.length, 0);
    assert.equal(readSelection(view).characterId, null);
  }, { desktop: false });
});

for (const desktop of [true, false]) {
  test(`returning from the character editor ${desktop ? 'never locks the desktop page behind a hidden drawer' : 'reopens the character drawer on narrow screens'}`, async () => {
    await withLastChatStorage(async () => {
      sessionStorage.setItem('lumimuse_open_sidebar', '1');
      const { Home } = loadHome();
      const view = render(React.createElement(Home));
      await act(async () => {
        await new Promise(resolveFrame => requestAnimationFrame(() => setTimeout(resolveFrame, 0)));
      });
      const locked = view.container.hasAttribute('inert') || view.container.querySelector('[inert]') !== null;
      assert.equal(document.querySelectorAll('[role="dialog"]').length, desktop ? 0 : 1);
      assert.equal(locked, !desktop);
      assert.equal(sessionStorage.getItem('lumimuse_open_sidebar'), null);
    }, { desktop });
  });
}

test('a missing or malformed last chat leaves the home screen empty without fetching', async () => {
  await withLastChatStorage(async fetchHarness => {
    window.localStorage.setItem('lumimuse_last_chat', '{"characterId":42}');
    const { Home } = loadHome();
    const view = render(React.createElement(Home));
    await act(async () => {
      await new Promise(resolveImmediate => setImmediate(resolveImmediate));
    });
    assert.equal(fetchHarness.requests.length, 0);
    assert.equal(readSelection(view).characterId, null);
  });
});

test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
  if (previousSessionStorage) {
    Object.defineProperty(global, 'sessionStorage', previousSessionStorage);
  } else {
    delete global.sessionStorage;
  }
  Module._resolveFilename = originalResolveFilename;
});
