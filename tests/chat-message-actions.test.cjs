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
const hookPath = path.join(root, 'src/hooks/chat/useChatMessageActions.ts');
const originalResolveFilename = Module._resolveFilename;
const originalFetch = global.fetch;
const originalConsoleWarn = console.warn;

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

require.extensions['.ts'] = loadTypeScript;
require.extensions['.tsx'] = loadTypeScript;

const imageBlobCache = require('../src/lib/image-blob-cache.ts');
const originalForgetImageBlobs = imageBlobCache.forgetImageBlobs;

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

function loadHook() {
  assert.ok(fs.existsSync(hookPath), 'useChatMessageActions hook should exist');
  delete require.cache[require.resolve(hookPath)];
  return require(hookPath).useChatMessageActions;
}

function message(id, role, content) {
  return {
    id,
    conversation_id: 'conv-a',
    role,
    content,
    created_at: '2026-07-10T00:00:00.000Z',
  };
}

function createOptions(overrides = {}) {
  const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');
  const { writeCachedMessages } = require('../src/lib/chat-message-cache.ts');
  const convId = overrides.activeConvId ?? 'conv-a';
  const initialMessages = overrides.messages ?? [
    message('user-older', 'user', 'older question'),
    message('assistant-older', 'assistant', 'older answer'),
    message('user-nearest', 'user', 'nearest question'),
    message('assistant-target', 'assistant', 'target answer'),
  ];
  chatRuntimeStore.setActiveContext('char-a', convId);
  writeCachedMessages(convId, {
    messages: initialMessages,
    hasMore: false,
    oldestSeq: 1,
  });

  return {
    pollMemoryTask: () => Promise.resolve(),
    refreshMessagesForConversation: () => Promise.resolve({ messages: [], hasMore: false, oldestSeq: null }),
    refreshMessageCountsForConversation: () => Promise.resolve(),
    touchConversation: () => {},
    updateMessagesForConversation: () => {},
    markSkipNextScroll: () => {},
    showToast: () => {},
    t: key => key,
    maybeAutoGenerateImageFromMessages: () => {},
    ...overrides,
  };
}

test.afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
  console.warn = originalConsoleWarn;
  imageBlobCache.forgetImageBlobs = originalForgetImageBlobs;
  const { clearCachedMessages } = require('../src/lib/chat-message-cache.ts');
  const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');
  clearCachedMessages();
  chatRuntimeStore.reset();
});

test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
  Module._resolveFilename = originalResolveFilename;
});

test('regenerate uses the latest translation after rerender when the network fails', async () => {
  const useChatMessageActions = loadHook();
  const toastMessages = [];
  global.fetch = async () => {
    throw new TypeError('network down');
  };

  const { result, rerender } = renderHook(
    ({ prefix }) => useChatMessageActions(createOptions({
      showToast: messageText => toastMessages.push(messageText),
      t: key => `${prefix}:${key}`,
    })),
    { initialProps: { prefix: 'old' } },
  );

  rerender({ prefix: 'new' });
  await act(async () => {
    await result.current.handleRegenerate('assistant-target');
  });

  assert.deepEqual(toastMessages, ['new:chat.errorNetwork']);
});

test('regenerate sends the nearest preceding user, target assistant, and skip-user-insert flag', async () => {
  const useChatMessageActions = loadHook();
  let requestBody;
  global.fetch = async (_url, init) => {
    requestBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ error: 'stop after capture' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const { result } = renderHook(() => useChatMessageActions(createOptions()));
  await act(async () => {
    await result.current.handleRegenerate('assistant-target');
  });

  assert.equal(requestBody.conversation_id, 'conv-a');
  assert.equal(requestBody.content, 'nearest question');
  assert.equal(requestBody.regenerate_assistant_id, 'assistant-target');
  assert.equal(requestBody.skip_user_insert, true);
});

test('regenerate-from-here targets the next assistant and skips reinserting the selected user', async () => {
  const useChatMessageActions = loadHook();
  let requestBody;
  global.fetch = async (_url, init) => {
    requestBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ error: 'stop after capture' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const { result } = renderHook(() => useChatMessageActions(createOptions()));
  await act(async () => {
    await result.current.handleRegenerateFromHere('user-nearest');
  });

  assert.equal(requestBody.content, 'nearest question');
  assert.equal(requestBody.regenerate_assistant_id, 'assistant-target');
  assert.equal(requestBody.skip_user_insert, true);
});

test('regenerate-from-here without a following assistant inserts after the selected user', async () => {
  const useChatMessageActions = loadHook();
  let requestBody;
  global.fetch = async (_url, init) => {
    requestBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ error: 'stop after capture' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const options = createOptions({
    messages: [
      message('user-older', 'user', 'older question'),
      message('user-gap', 'user', 'gap question'),
      message('user-after', 'user', 'later question'),
    ],
  });

  const { result } = renderHook(() => useChatMessageActions(options));
  await act(async () => {
    await result.current.handleRegenerateFromHere('user-gap');
  });

  assert.equal(requestBody.content, 'gap question');
  assert.equal(requestBody.insert_assistant_after_user_id, 'user-gap');
  assert.equal(requestBody.skip_user_insert, true);
  assert.equal(requestBody.regenerate_assistant_id, undefined);
});

test('regenerate-from-here ignores a later assistant when the next message is another user', async () => {
  const useChatMessageActions = loadHook();
  let requestBody;
  global.fetch = async (_url, init) => {
    requestBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ error: 'stop after capture' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const options = createOptions({
    messages: [
      message('user-gap', 'user', 'gap question'),
      message('user-after', 'user', 'later question'),
      message('assistant-bottom', 'assistant', 'bottom answer'),
    ],
  });

  const { result } = renderHook(() => useChatMessageActions(options));
  await act(async () => {
    await result.current.handleRegenerateFromHere('user-gap');
  });

  assert.equal(requestBody.insert_assistant_after_user_id, 'user-gap');
  assert.equal(requestBody.regenerate_assistant_id, undefined);
});

test('regenerate refreshes the stream owner even when the active conversation changes', async () => {
  const useChatMessageActions = loadHook();
  const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');
  const options = createOptions();
  const refreshed = [];
  global.fetch = async () => {
    chatRuntimeStore.setActiveConvId('conv-b');
    return new Response('', { status: 200 });
  };

  const { result } = renderHook(() => useChatMessageActions({
    ...options,
    refreshMessagesForConversation: async convId => {
      refreshed.push(convId);
      return { messages: [], hasMore: false, oldestSeq: null };
    },
  }));
  await act(async () => {
    await result.current.handleRegenerate('assistant-target');
  });

  assert.deepEqual(refreshed, ['conv-a']);
});

test('delete uses the response conversation id and refreshes its authoritative cache snapshot', async () => {
  const useChatMessageActions = loadHook();
  const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');
  const initialMessages = [
    message('user-older', 'user', 'older question'),
    message('assistant-older', 'assistant', 'older answer'),
    message('user-nearest', 'user', 'nearest question'),
    message('assistant-target', 'assistant', 'target answer'),
  ];
  const options = createOptions({ messages: initialMessages });
  const refreshed = [];
  const {
    cacheMessagesResponse,
    clearCachedMessages,
    readCachedMessages,
    writeCachedMessages,
  } = require('../src/lib/chat-message-cache.ts');
  clearCachedMessages();
  writeCachedMessages('conv-a', {
    messages: initialMessages,
    hasMore: false,
    oldestSeq: 1,
    unextractedCount: 1,
    totalTokens: 99,
  });
  global.fetch = async () => {
    chatRuntimeStore.setActiveConvId('conv-b');
    return new Response(JSON.stringify({
      ok: true,
      deleted: 'message',
      conversation_id: 'conv-a',
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const { result } = renderHook(() => useChatMessageActions({
    ...options,
    refreshMessagesForConversation: async convId => {
      refreshed.push(convId);
      cacheMessagesResponse(convId, {
        messages: initialMessages.filter(item => item.id !== 'assistant-target'),
        hasMore: false,
        oldestSeq: 1,
        unextractedCount: 0,
        totalTokens: 42,
      });
    },
  }));
  await act(async () => {
    await result.current.handleDeleteMessage('assistant-target');
  });

  assert.deepEqual(refreshed, ['conv-a']);
  const cached = readCachedMessages('conv-a');
  assert.equal(cached.messages.some(item => item.id === 'assistant-target'), false);
  assert.equal(cached.unextractedCount, 0);
  assert.equal(cached.totalTokens, 42);
});

test('delete waits for invalidating only server-confirmed image URLs before refreshing', async () => {
  const useChatMessageActions = loadHook();
  const events = [];
  let resolveForget;
  imageBlobCache.forgetImageBlobs = urls => {
    events.push({ type: 'forget-start', urls: [...urls] });
    return new Promise(resolve => { resolveForget = resolve; });
  };
  global.fetch = async () => new Response(JSON.stringify({
    ok: true,
    deleted: 'message',
    conversation_id: 'conv-a',
    deletedUrls: ['/api/files/generated/deleted.png'],
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

  const { result } = renderHook(() => useChatMessageActions(createOptions({
    refreshMessagesForConversation: async () => { events.push({ type: 'refresh' }); },
  })));
  let deletion;
  await act(async () => {
    deletion = result.current.handleDeleteMessage('assistant-target');
    await new Promise(resolve => setImmediate(resolve));
  });

  assert.deepEqual(events, [{
    type: 'forget-start',
    urls: ['/api/files/generated/deleted.png'],
  }]);
  await act(async () => {
    resolveForget();
    await deletion;
  });
  assert.deepEqual(events, [
    { type: 'forget-start', urls: ['/api/files/generated/deleted.png'] },
    { type: 'refresh' },
  ]);
});

test('successful delete still commits authoritative state when local image invalidation rejects', async () => {
  const useChatMessageActions = loadHook();
  const warnings = [];
  const toasts = [];
  const refreshed = [];
  let visibleMessages = [
    message('user-nearest', 'user', 'nearest question'),
    message('assistant-target', 'assistant', 'target answer'),
  ];
  imageBlobCache.forgetImageBlobs = async () => {
    throw new Error('cache storage unavailable');
  };
  console.warn = (...args) => warnings.push(args);
  global.fetch = async () => new Response(JSON.stringify({
    ok: true,
    deleted: 'message',
    conversation_id: 'conv-a',
    deletedUrls: ['/api/files/generated/deleted.png'],
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

  const { result } = renderHook(() => useChatMessageActions(createOptions({
    updateMessagesForConversation: (_convId, updater) => {
      visibleMessages = updater(visibleMessages);
    },
    refreshMessagesForConversation: async convId => { refreshed.push(convId); },
    showToast: (messageText, type) => toasts.push({ messageText, type }),
  })));
  await act(async () => {
    await result.current.handleDeleteMessage('assistant-target');
  });

  assert.deepEqual(visibleMessages.map(item => item.id), ['user-nearest']);
  assert.deepEqual(refreshed, ['conv-a']);
  assert.deepEqual(toasts, [], 'cache invalidation failure must not masquerade as an API delete failure');
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0][0]), /本地图片缓存失效失败/);
});

test('successful edit still refreshes and keeps deletedUrls out of the authoritative Message when invalidation rejects', async () => {
  const useChatMessageActions = loadHook();
  const warnings = [];
  const toasts = [];
  const refreshed = [];
  let committedMessage;
  imageBlobCache.forgetImageBlobs = async () => {
    throw new Error('cache storage unavailable');
  };
  console.warn = (...args) => warnings.push(args);
  global.fetch = async () => new Response(JSON.stringify({
    ...message('assistant-target', 'assistant', 'edited answer'),
    deletedUrls: ['/api/files/generated/deleted.png'],
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

  const { result } = renderHook(() => useChatMessageActions(createOptions({
    updateMessagesForConversation: (_convId, updater) => {
      committedMessage = updater([message('assistant-target', 'assistant', 'old answer')])[0];
    },
    refreshMessagesForConversation: async convId => { refreshed.push(convId); },
    showToast: (messageText, type) => toasts.push({ messageText, type }),
  })));
  await act(async () => {
    await result.current.handleEditMessage('assistant-target', 'edited answer');
  });

  assert.equal(committedMessage.content, 'edited answer');
  assert.equal(Object.hasOwn(committedMessage, 'deletedUrls'), false);
  assert.deepEqual(refreshed, ['conv-a']);
  assert.deepEqual(toasts, []);
  assert.equal(warnings.length, 1);
});

test('delete failure is consumed and shown as an error toast', async () => {
  const useChatMessageActions = loadHook();
  const toasts = [];
  global.fetch = async () => new Response(JSON.stringify({ error: 'delete denied' }), {
    status: 500,
    headers: { 'Content-Type': 'application/json' },
  });

  const { result } = renderHook(() => useChatMessageActions(createOptions({
    showToast: (messageText, type) => toasts.push({ messageText, type }),
  })));
  await act(async () => {
    await result.current.handleDeleteMessage('assistant-target');
  });

  assert.deepEqual(toasts, [{ messageText: 'delete denied', type: 'error' }]);
});

test('edit refreshes the message owner while version switch refreshes only its counts', async () => {
  const useChatMessageActions = loadHook();
  const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');
  const options = createOptions();
  const refreshed = [];
  const countRefreshes = [];
  imageBlobCache.forgetImageBlobs = async () => {};
  global.fetch = async (_url, init) => {
    chatRuntimeStore.setActiveConvId('conv-b');
    return new Response(JSON.stringify(message('assistant-target', 'assistant', init.method === 'PUT' ? 'updated' : 'unchanged')), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const { result } = renderHook(() => useChatMessageActions({
    ...options,
    refreshMessagesForConversation: async convId => { refreshed.push(convId); },
    refreshMessageCountsForConversation: async convId => { countRefreshes.push(convId); },
  }));
  await act(async () => {
    await result.current.handleEditMessage('assistant-target', 'updated');
    chatRuntimeStore.setActiveConvId('conv-a');
    await result.current.handleSwitchVersion('assistant-target', 0);
  });

  assert.deepEqual(refreshed, ['conv-a']);
  assert.deepEqual(countRefreshes, ['conv-a']);
});

test('inherited message mutations stay scoped to the linked conversation view', async () => {
  const useChatMessageActions = loadHook();
  const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');
  let childMessages = [{
    ...message('assistant-target', 'assistant', 'shared answer'),
    conversation_id: 'conv-child',
    source_conversation_id: 'conv-parent',
  }];
  const options = createOptions({ activeConvId: 'conv-child', messages: childMessages });
  const updatedConversationIds = [];
  const refreshed = [];
  const countRefreshes = [];
  const committedConversationIds = [];
  const committedSourceConversationIds = [];

  global.fetch = async (_url, init) => {
    if (init.method === 'DELETE') {
      return new Response(JSON.stringify({
        ok: true,
        deleted: 'version',
        conversation_id: 'conv-parent',
        message: {
          ...message('assistant-target', 'assistant', 'fallback version'),
          conversation_id: 'conv-parent',
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const body = JSON.parse(init.body);
    const response = {
      ...message('assistant-target', 'assistant', body.activeVersion === undefined ? 'edited' : 'version 0'),
      conversation_id: 'conv-parent',
      metadata: body.activeVersion === undefined ? {} : { activeVersion: 0 },
    };
    chatRuntimeStore.setActiveConvId('conv-other');
    return new Response(JSON.stringify(response), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const { result } = renderHook(() => useChatMessageActions({
    ...options,
    updateMessagesForConversation: (convId, updater) => {
      updatedConversationIds.push(convId);
      const next = updater(childMessages);
      childMessages = next;
      if (next[0]) {
        committedConversationIds.push(next[0].conversation_id);
        committedSourceConversationIds.push(next[0].source_conversation_id);
      }
    },
    refreshMessagesForConversation: async convId => { refreshed.push(convId); },
    refreshMessageCountsForConversation: async convId => { countRefreshes.push(convId); },
  }));

  await act(async () => {
    await result.current.handleEditMessage('assistant-target', 'edited');
  });

  chatRuntimeStore.setActiveConvId('conv-child');
  childMessages = [{
    ...message('assistant-target', 'assistant', 'shared answer'),
    conversation_id: 'conv-child',
    source_conversation_id: 'conv-parent',
  }];
  await act(async () => {
    await result.current.handleDeleteMessage('assistant-target');
  });

  chatRuntimeStore.setActiveConvId('conv-child');
  childMessages = [{
    ...message('assistant-target', 'assistant', 'shared answer'),
    conversation_id: 'conv-child',
    source_conversation_id: 'conv-parent',
  }];
  await act(async () => {
    await result.current.handleSwitchVersion('assistant-target', 0);
  });

  assert.deepEqual(updatedConversationIds, ['conv-child', 'conv-child', 'conv-child']);
  assert.deepEqual(refreshed, ['conv-child', 'conv-child']);
  assert.deepEqual(countRefreshes, ['conv-child']);
  assert.deepEqual(committedConversationIds, ['conv-child', 'conv-child', 'conv-child']);
  assert.deepEqual(committedSourceConversationIds, ['conv-parent', 'conv-parent', 'conv-parent']);
});

test('version switch keeps a search-loaded message outside the latest 200-message page', async () => {
  const useChatMessageActions = loadHook();
  const target = {
    ...message('assistant-target', 'assistant', 'current version'),
    token_count: 3,
    metadata: {
      activeVersion: 1,
      versions: [
        { content: 'older version', token_count: 2 },
        { content: 'current version', token_count: 3 },
      ],
    },
  };
  let visibleMessages = [
    target,
    ...Array.from({ length: 204 }, (_, index) => (
      message(`message-${index + 1}`, index % 2 === 0 ? 'user' : 'assistant', `content ${index + 1}`)
    )),
  ];
  const options = createOptions({ messages: visibleMessages });
  const refreshed = [];
  const countRefreshes = [];
  imageBlobCache.forgetImageBlobs = async () => {};
  global.fetch = async () => new Response(JSON.stringify({
    ...target,
    content: 'older version',
    token_count: 2,
    deletedUrls: ['/api/files/generated/removed-version.png'],
    metadata: {
      ...target.metadata,
      activeVersion: 0,
    },
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

  const { result } = renderHook(() => useChatMessageActions({
    ...options,
    updateMessagesForConversation: (_convId, updater) => {
      visibleMessages = updater(visibleMessages);
    },
    refreshMessagesForConversation: async convId => {
      refreshed.push(convId);
      visibleMessages = visibleMessages.slice(-200);
    },
    refreshMessageCountsForConversation: async convId => {
      countRefreshes.push(convId);
    },
  }));
  await act(async () => {
    await result.current.handleSwitchVersion('assistant-target', 0);
  });

  assert.equal(visibleMessages.length, 205);
  assert.equal(visibleMessages[0].id, 'assistant-target');
  assert.equal(visibleMessages[0].content, 'older version');
  assert.equal(visibleMessages[0].metadata.activeVersion, 0);
  assert.equal(Object.hasOwn(visibleMessages[0], 'deletedUrls'), false);
  assert.deepEqual(refreshed, []);
  assert.deepEqual(countRefreshes, ['conv-a']);
});

test('stream finish runs before auto-image, which reuses the refreshed page instead of refetching it', async () => {
  const useChatMessageActions = loadHook();
  const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');
  const events = [];
  const encoder = new TextEncoder();
  global.fetch = async url => {
    if (String(url).startsWith('/api/chat')) {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: chunk\ndata: {"text":"hi"}\n\n'));
          controller.close();
        },
      }), { status: 200 });
    }
    events.push(`unexpected-fetch ${url}`);
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const refreshedPage = {
    messages: [{ id: 'assistant-target', role: 'assistant', content: 'regenerated', metadata: {} }],
    hasMore: false,
    oldestSeq: 1,
  };

  let wasStreaming = false;
  const unsub = chatRuntimeStore.subscribeConv('conv-a', () => {
    const nowStreaming = chatRuntimeStore.getConvSnapshot('conv-a').streaming;
    if (wasStreaming && !nowStreaming) {
      events.push('finish');
    }
    wasStreaming = nowStreaming;
  });

  const autoImageCalls = [];
  const { result } = renderHook(() => useChatMessageActions(createOptions({
    refreshMessagesForConversation: async () => { events.push('refresh'); return refreshedPage; },
    maybeAutoGenerateImageFromMessages: (cid, messages, options) => {
      events.push('auto-image');
      autoImageCalls.push({ cid, messages, options });
    },
  })));
  await act(async () => {
    await result.current.handleRegenerate('assistant-target');
  });
  unsub();

  // finish 必须早于装饰性收尾（否则真实气泡与流式气泡并存），
  // 且只能执行一次（该窗口内同一对话可能已开新流，二次 finish 会清掉新流的状态）；
  // 收尾不得再为出图重拉一遍已加载范围。
  assert.deepEqual(events, ['refresh', 'finish', 'auto-image']);
  assert.equal(autoImageCalls.length, 1);
  assert.equal(autoImageCalls[0].cid, 'conv-a');
  assert.ok(autoImageCalls[0].messages === refreshedPage.messages, 'auto-image must reuse the page the refresh already fetched');
  assert.deepEqual(autoImageCalls[0].options, { assistantMessageId: 'assistant-target', retry: true });
});

test('batch delete sends the selection for the viewed conversation and drops only server-confirmed ids', async () => {
  const useChatMessageActions = loadHook();
  const refreshed = [];
  const forgotten = [];
  let requestInit;
  let requestUrl;
  let visibleMessages = [
    message('user-older', 'user', 'older question'),
    message('assistant-older', 'assistant', 'older answer'),
    message('user-nearest', 'user', 'nearest question'),
  ];
  imageBlobCache.forgetImageBlobs = async urls => { forgotten.push(...urls); };
  global.fetch = async (url, init) => {
    requestUrl = url;
    requestInit = init;
    // 服务端只确认删掉了其中两条（另一条已不在该对话范围内）
    return new Response(JSON.stringify({
      ok: true,
      conversation_id: 'conv-a',
      deleted: ['user-older', 'assistant-older'],
      deletedUrls: ['/api/files/generated/batch.png'],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const { result } = renderHook(() => useChatMessageActions(createOptions({
    updateMessagesForConversation: (_convId, updater) => {
      visibleMessages = updater(visibleMessages);
    },
    refreshMessagesForConversation: async convId => { refreshed.push(convId); },
  })));
  let deletedCount;
  await act(async () => {
    deletedCount = await result.current.handleDeleteMessages(['user-older', 'assistant-older', 'elsewhere']);
  });

  assert.equal(requestUrl, '/api/messages');
  assert.equal(requestInit.method, 'DELETE');
  assert.deepEqual(JSON.parse(requestInit.body), {
    conversation_id: 'conv-a',
    ids: ['user-older', 'assistant-older', 'elsewhere'],
  });
  assert.equal(deletedCount, 2);
  assert.deepEqual(visibleMessages.map(item => item.id), ['user-nearest']);
  assert.deepEqual(forgotten, ['/api/files/generated/batch.png']);
  assert.deepEqual(refreshed, ['conv-a']);
});

test('batch delete failure keeps the messages and reports the error', async () => {
  const useChatMessageActions = loadHook();
  const toasts = [];
  let updated = false;
  global.fetch = async () => new Response(JSON.stringify({ error: 'Conversation not found' }), {
    status: 404,
    headers: { 'Content-Type': 'application/json' },
  });

  const { result } = renderHook(() => useChatMessageActions(createOptions({
    updateMessagesForConversation: () => { updated = true; },
    showToast: (messageText, type) => toasts.push({ messageText, type }),
  })));
  let deletedCount;
  await act(async () => {
    deletedCount = await result.current.handleDeleteMessages(['user-older']);
  });

  assert.equal(deletedCount, null);
  assert.equal(updated, false);
  assert.deepEqual(toasts, [{ messageText: 'Conversation not found', type: 'error' }]);
});

test('web-search deletion updates the linked view and preserves a newer search received before the response', async () => {
  const useChatMessageActions = loadHook();
  const source = { title: '新闻', url: 'https://news.example/story' };
  const newerUser = {
    ...message('question', 'user', 'question'),
    metadata: { web_search: { search_id: 'new-search' } },
  };
  const newerReply = {
    ...message('reply', 'assistant', 'new reply'),
    metadata: { web_search_id: 'new-search', web_search_sources: [source] },
  };
  const previousReply = {
    ...message('other-reply', 'assistant', 'other reply'),
    metadata: { web_search_id: 'old-search', web_search_sources: [source], activeVersion: 0 },
  };
  let visibleMessages = [
    { ...newerUser, metadata: { web_search: { search_id: 'old-search' } } },
    { ...newerReply, metadata: { ...newerReply.metadata, web_search_id: 'old-search' } },
    previousReply,
  ];
  let finishDelete;
  let requestUrl;
  global.fetch = url => {
    requestUrl = url;
    return new Promise(resolve => { finishDelete = resolve; });
  };
  const { result } = renderHook(() => useChatMessageActions(createOptions({
    updateMessagesForConversation: (convId, updater) => {
      assert.equal(convId, 'conv child');
      visibleMessages = updater(visibleMessages);
    },
  })));

  const pending = result.current.handleDeleteWebSearch('reply', 'old-search', 'conv child');
  visibleMessages = [newerUser, newerReply, previousReply];
  finishDelete(new Response(JSON.stringify({
    ok: true,
    cleared: ['question', 'reply', 'other-reply'],
    clearedSearchData: true,
    searchId: 'old-search',
  }), { headers: { 'Content-Type': 'application/json' } }));
  await act(async () => pending);

  const params = new URL(requestUrl, 'http://localhost').searchParams;
  assert.equal(params.get('conversation_id'), 'conv child');
  assert.equal(params.get('search_id'), 'old-search');
  assert.deepEqual(visibleMessages, [
    newerUser,
    newerReply,
    { ...previousReply, metadata: { activeVersion: 0 } },
  ]);
});

test('web-search deletion sends the empty legacy identifier and refreshes the original view on conflict', async () => {
  const useChatMessageActions = loadHook();
  const refreshed = [];
  const toasts = [];
  let request;
  global.fetch = async (url, init) => {
    request = { params: new URL(url, 'http://localhost').searchParams, init };
    return new Response(JSON.stringify({ error: 'Search results changed' }), { status: 409 });
  };
  const { result } = renderHook(() => useChatMessageActions(createOptions({
    updateMessagesForConversation: () => assert.fail('a conflict must leave the cached messages alone'),
    refreshMessagesForConversation: async convId => { refreshed.push(convId); },
    showToast: (messageText, type) => toasts.push({ messageText, type }),
  })));

  await act(async () => result.current.handleDeleteWebSearch('reply', null, 'conv child'));

  assert.equal(request.params.get('conversation_id'), 'conv child');
  assert.equal(request.params.get('search_id'), '');
  assert.equal(request.init.headers['Content-Type'], 'application/json');
  assert.deepEqual(refreshed, ['conv child']);
  assert.deepEqual(toasts, [{ messageText: 'message.webSearchDeleteConflict', type: 'error' }]);
});

test('handleEditAndRegenerate saves via PUT and immediately triggers regeneration with the updated content', async () => {
  const useChatMessageActions = loadHook();
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
    if (url === '/api/messages/user-nearest') {
      return new Response(JSON.stringify({
        ...message('user-nearest', 'user', 'updated prompt'),
        deletedUrls: [],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: 'stop after capture' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const { result } = renderHook(() => useChatMessageActions(createOptions()));
  let saved;
  await act(async () => {
    saved = await result.current.handleEditAndRegenerate('user-nearest', 'updated prompt', []);
  });

  assert.equal(saved, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, '/api/messages/user-nearest');
  assert.equal(calls[0].method, 'PUT');
  assert.deepEqual(calls[0].body, { content: 'updated prompt', attachments: [] });
  assert.equal(calls[1].url, '/api/chat');
  assert.equal(calls[1].body.content, 'updated prompt');
  assert.equal(calls[1].body.regenerate_assistant_id, 'assistant-target');
  assert.equal(calls[1].body.skip_user_insert, true);
});

test('handleEditAndRegenerate inserts a new assistant reply when no assistant follows the edited user message', async () => {
  const useChatMessageActions = loadHook();
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
    if (url === '/api/messages/user-tail') {
      return new Response(JSON.stringify({
        ...message('user-tail', 'user', 'edited tail'),
        deletedUrls: [],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: 'stop after capture' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const options = createOptions({
    messages: [
      message('user-older', 'user', 'older'),
      message('user-tail', 'user', 'tail'),
    ],
  });
  const { result } = renderHook(() => useChatMessageActions(options));
  let saved;
  await act(async () => {
    saved = await result.current.handleEditAndRegenerate('user-tail', 'edited tail', []);
  });

  assert.equal(saved, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, '/api/chat');
  assert.equal(calls[1].body.content, 'edited tail');
  assert.equal(calls[1].body.insert_assistant_after_user_id, 'user-tail');
  assert.equal(calls[1].body.skip_user_insert, true);
});

test('handleEditAndRegenerate returns false and skips regeneration when PUT fails', async () => {
  const useChatMessageActions = loadHook();
  const calls = [];
  const toasts = [];
  global.fetch = async (url, init) => {
    calls.push({ url, method: init?.method });
    return new Response(JSON.stringify({ error: 'save failed' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const { result } = renderHook(() => useChatMessageActions(createOptions({
    showToast: (messageText, type) => toasts.push({ messageText, type }),
  })));
  let saved;
  await act(async () => {
    saved = await result.current.handleEditAndRegenerate('user-nearest', 'draft text', []);
  });

  assert.equal(saved, false);
  assert.deepEqual(calls, [{ url: '/api/messages/user-nearest', method: 'PUT' }]);
  assert.deepEqual(toasts, [{ messageText: 'save failed', type: 'error' }]);
});

test('handleEditAndRegenerate skips when conversation is streaming or duplicating', async () => {
  const useChatMessageActions = loadHook();
  const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');
  let fetchCalled = false;
  global.fetch = async () => {
    fetchCalled = true;
    return new Response('{}', { status: 200 });
  };

  const { result } = renderHook(() => useChatMessageActions(createOptions()));
  chatRuntimeStore.setCharFlag('char-a', 'duplicating', true);
  let saved;
  await act(async () => {
    saved = await result.current.handleEditAndRegenerate('user-nearest', 'draft', []);
  });
  assert.equal(saved, false);
  assert.equal(fetchCalled, false);
});
