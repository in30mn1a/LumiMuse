const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const React = require('react');
const Database = require('better-sqlite3');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');

require('./helpers/register-ts-loader.cjs').registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

const dbModule = require('../src/lib/db.ts');
const { runChat } = require('../src/lib/chat-engine.ts');
const { loadPendingMemoryExtractionBatch } = require('../src/lib/memory-extraction-scope.ts');
const { buildExtractionText } = require('../src/lib/memory-queue.ts');
const { applyMessageEdit } = require('../src/lib/message-mutations.ts');
const { parseMessageMetadata } = require('../src/lib/messages.ts');
const { PUT: putMessageRoute } = require('../src/app/api/messages/[id]/route.ts');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;

const { act, cleanup, fireEvent, render, renderHook } = require('@testing-library/react');
const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');
const { writeCachedMessages, clearCachedMessages } = require('../src/lib/chat-message-cache.ts');
const { useChatMessageActions } = require('../src/hooks/chat/useChatMessageActions.ts');

const originalFetch = global.fetch;
const originalLoad = Module._load;

function setupDb() {
  const database = new Database(':memory:');
  dbModule.__migrateForTests(database);
  database.prepare("INSERT INTO characters (id, name) VALUES ('char-a', 'Alice')").run();
  database.prepare("INSERT INTO conversations (id, character_id) VALUES ('conv-a', 'char-a')").run();
  dbModule.__setDbForTests(database);
  return database;
}

function insertMessage(database, {
  id,
  conversationId = 'conv-a',
  role,
  content,
  seq,
  tokenCount = 5,
  createdAt = `2026-07-10T00:00:${String(seq).padStart(2, '0')}.000Z`,
  metadata = {},
}) {
  database.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, conversationId, role, content, tokenCount, createdAt, seq, JSON.stringify(metadata));
}

function baseSettings(overrides = {}) {
  return {
    streaming: true,
    context_window: 100000,
    max_tokens: 512,
    example_dialogue: false,
    memory_inject: false,
    memory_trigger_interval_enabled: true,
    memory_interval: 1,
    memory_trigger_time_enabled: false,
    memory_trigger_keyword_enabled: false,
    show_timestamps: false,
    image_gen: { enabled: false, inline_prompt: false },
    memory_engine: { memory_package_token_budget: 12000, chat_injection_mode: 'full' },
    ...overrides,
  };
}

function loadMessageBubble() {
  const icon = () => React.createElement('span', { 'aria-hidden': 'true' });
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: key => key }) };
    }
    if (request === '@/components/ui/icons') {
      return new Proxy({}, { get: () => icon });
    }
    if (request === '@/components/chat/ReservedChatImage') {
      return { __esModule: true, default: () => React.createElement('img') };
    }
    if (request === 'react-markdown') {
      return { __esModule: true, default: ({ children }) => React.createElement('span', null, children) };
    }
    if (request === 'remark-gfm') {
      return { __esModule: true, default: () => {} };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve('../src/components/chat/MessageBubble.tsx');
    delete require.cache[resolved];
    return require('../src/components/chat/MessageBubble.tsx').default;
  } finally {
    Module._load = originalLoad;
  }
}

test.afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
  clearCachedMessages();
  chatRuntimeStore.reset();
  dbModule.__resetDbForTests();
});

test.after(() => {
  restoreDom();
  delete global.IS_REACT_ACT_ENVIRONMENT;
});

test('stopping a stream saves per-version and top-level abort flags and skips memory extraction', async () => {
  const db = setupDb();
  const controller = new AbortController();
  let memoryNotified = false;

  await runChat(
    'conv-a',
    'Tell me a long story',
    baseSettings(),
    {
      onChunk: () => {},
      onDone: () => {},
      onError: err => { throw err; },
      onMemory: () => { memoryNotified = true; },
    },
    { signal: controller.signal },
    {
      async chatCompletion() { throw new Error('unused'); },
      async chatCompletionStream(_settings, _messages, callbacks) {
        callbacks.onChunk('Once upon a');
        controller.abort();
        await callbacks.onDone('Once upon a');
      },
      async completeRequest() { throw new Error('unused'); },
    },
  );

  const row = db.prepare("SELECT content, metadata FROM messages WHERE role = 'assistant'").get();
  assert.equal(row.content, 'Once upon a');
  const meta = parseMessageMetadata(row.metadata);
  assert.equal(meta.generation_stopped, true);
  assert.equal(meta.generation_stop_reason, 'abort');
  assert.equal(meta.versions.length, 1);
  assert.equal(meta.versions[0].generation_stopped, true);
  assert.equal(meta.versions[0].generation_stop_reason, 'abort');
  assert.equal(memoryNotified, false);
  const taskCount = db.prepare('SELECT COUNT(*) AS count FROM memory_tasks').get().count;
  assert.equal(taskCount, 0);
});

test('stream error via onPartial saves per-version and top-level error flags and skips memory extraction', async () => {
  const db = setupDb();
  let memoryNotified = false;

  await runChat(
    'conv-a',
    'Tell me something',
    baseSettings(),
    {
      onChunk: () => {},
      onDone: () => {},
      onError: () => {},
      onMemory: () => { memoryNotified = true; },
    },
    {},
    {
      async chatCompletion() { throw new Error('unused'); },
      async chatCompletionStream(_settings, _messages, callbacks) {
        callbacks.onChunk('Partial before drop');
        await callbacks.onPartial('Partial before drop');
        callbacks.onError(new Error('upstream disconnected'));
      },
      async completeRequest() { throw new Error('unused'); },
    },
  );

  const row = db.prepare("SELECT content, metadata FROM messages WHERE role = 'assistant'").get();
  assert.equal(row.content, 'Partial before drop');
  const meta = parseMessageMetadata(row.metadata);
  assert.equal(meta.generation_stopped, true);
  assert.equal(meta.generation_stop_reason, 'error');
  assert.equal(meta.versions[0].generation_stopped, true);
  assert.equal(meta.versions[0].generation_stop_reason, 'error');
  assert.equal(memoryNotified, false);
  const taskCount = db.prepare('SELECT COUNT(*) AS count FROM memory_tasks').get().count;
  assert.equal(taskCount, 0);
});

test('loadPendingMemoryExtractionBatch and buildExtractionText omit stopped assistant replies while keeping user turns queued', () => {
  const db = setupDb();
  insertMessage(db, { id: 'u1', role: 'user', content: 'I love matcha', seq: 1 });
  insertMessage(db, {
    id: 'a1',
    role: 'assistant',
    content: 'Matcha is grea',
    seq: 2,
    metadata: {
      versions: [{ content: 'Matcha is grea', token_count: 3, generation_stopped: true, generation_stop_reason: 'abort' }],
      activeVersion: 0,
      generation_stopped: true,
      generation_stop_reason: 'abort',
    },
  });
  insertMessage(db, { id: 'u2', role: 'user', content: 'And I live in Kyoto', seq: 3 });
  insertMessage(db, {
    id: 'a2',
    role: 'assistant',
    content: 'Kyoto is wonderful!',
    seq: 4,
    metadata: {
      versions: [{ content: 'Kyoto is wonderful!', token_count: 4 }],
      activeVersion: 0,
    },
  });

  const batch = loadPendingMemoryExtractionBatch(db, 'conv-a');
  assert.deepEqual(batch.unprocessedUsers.map(m => m.id), ['u1', 'u2']);
  assert.deepEqual(batch.extractionMessages.map(m => m.id), ['u1', 'u2', 'a2']);

  const rows = db.prepare('SELECT * FROM messages ORDER BY seq ASC').all();
  const built = buildExtractionText(rows, 'Alice', 'UTC');
  assert.ok(built.text.includes('I love matcha'));
  assert.ok(!built.text.includes('Matcha is grea'));
  assert.ok(built.text.includes('Kyoto is wonderful!'));
  assert.deepEqual([...built.includedCompleteUserIds], ['u1', 'u2']);
});

test('runChat continuation passes partial prefix, updates active version in place, clears stop flags, and schedules memory extraction', async () => {
  const db = setupDb();
  insertMessage(db, { id: 'u1', role: 'user', content: 'Finish the poem', seq: 1 });
  insertMessage(db, {
    id: 'a1',
    role: 'assistant',
    content: 'Roses are red,',
    seq: 2,
    metadata: {
      versions: [
        { content: 'Old complete version', token_count: 4 },
        { content: 'Roses are red,', token_count: 4, generation_stopped: true, generation_stop_reason: 'abort' },
      ],
      activeVersion: 1,
      generation_stopped: true,
      generation_stop_reason: 'abort',
    },
  });

  let capturedMessages = [];
  let donePayload = null;
  let memoryNotified = false;

  await runChat(
    'conv-a',
    '',
    baseSettings(),
    {
      onChunk: () => {},
      onDone: (fullText, tokenCount) => { donePayload = { fullText, tokenCount }; },
      onError: err => { throw err; },
      onMemory: () => { memoryNotified = true; },
    },
    { continueAssistantId: 'a1', skipUserInsert: true },
    {
      async chatCompletion() { throw new Error('unused'); },
      async chatCompletionStream(_settings, messages, callbacks) {
        capturedMessages = messages;
        callbacks.onChunk(' violets are blue.');
        await callbacks.onDone(' violets are blue.');
      },
      async completeRequest() { throw new Error('unused'); },
    },
  );

  // Prompt ends with the partial assistant content as continuation prefix
  assert.equal(capturedMessages.at(-1).role, 'assistant');
  assert.equal(capturedMessages.at(-1).content, 'Roses are red,');

  const row = db.prepare("SELECT content, metadata FROM messages WHERE id = 'a1'").get();
  assert.equal(row.content, 'Roses are red, violets are blue.');
  assert.equal(donePayload.fullText, 'Roses are red, violets are blue.');

  const meta = parseMessageMetadata(row.metadata);
  assert.equal(meta.versions.length, 2, 'continuation must update active version in place without pushing a duplicate');
  assert.equal(meta.activeVersion, 1);
  assert.equal(meta.versions[0].content, 'Old complete version');
  assert.equal(meta.versions[1].content, 'Roses are red, violets are blue.');
  assert.equal(meta.versions[1].generation_stopped, undefined);
  assert.equal(meta.versions[1].generation_stop_reason, undefined);
  assert.equal(meta.generation_stopped, undefined);
  assert.equal(meta.generation_stop_reason, undefined);
  assert.equal(memoryNotified, true);
});

test('PUT /api/messages/[id] syncs top-level stop metadata across version switches and preserves legacy stopped version on regenerate', async () => {
  const db = setupDb();
  insertMessage(db, { id: 'u1', role: 'user', content: 'Hi', seq: 1 });
  // Legacy stopped message without versions array
  insertMessage(db, {
    id: 'a1',
    role: 'assistant',
    content: 'Legacy partial',
    seq: 2,
    metadata: {
      generation_stopped: true,
      generation_stop_reason: 'abort',
    },
  });

  // Regenerate creates version 0 (preserving legacy stop flag) and version 1 (complete)
  await runChat(
    'conv-a',
    'Hi',
    baseSettings(),
    {
      onChunk: () => {},
      onDone: () => {},
      onError: err => { throw err; },
    },
    { regenerateAssistantId: 'a1', skipUserInsert: true },
    {
      async chatCompletion() { throw new Error('unused'); },
      async chatCompletionStream(_settings, _messages, callbacks) {
        await callbacks.onDone('Fresh complete reply');
      },
      async completeRequest() { throw new Error('unused'); },
    },
  );

  let row = db.prepare("SELECT content, metadata FROM messages WHERE id = 'a1'").get();
  let meta = parseMessageMetadata(row.metadata);
  assert.equal(meta.activeVersion, 1);
  assert.equal(meta.generation_stopped, undefined);
  assert.equal(meta.versions[0].generation_stopped, true);
  assert.equal(meta.versions[0].generation_stop_reason, 'abort');
  assert.equal(meta.versions[1].generation_stopped, undefined);

  // Switch back to version 0 (stopped)
  const switchToStoppedReq = new Request('http://localhost/api/messages/a1', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ activeVersion: 0 }),
  });
  const stoppedRes = await putMessageRoute(switchToStoppedReq, { params: Promise.resolve({ id: 'a1' }) });
  assert.equal(stoppedRes.status, 200);
  const stoppedJson = await stoppedRes.json();
  assert.equal(stoppedJson.metadata.generation_stopped, true);
  assert.equal(stoppedJson.metadata.generation_stop_reason, 'abort');

  // Switch forward to version 1 (complete)
  const switchToCompleteReq = new Request('http://localhost/api/messages/a1', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ activeVersion: 1 }),
  });
  const completeRes = await putMessageRoute(switchToCompleteReq, { params: Promise.resolve({ id: 'a1' }) });
  assert.equal(completeRes.status, 200);
  const completeJson = await completeRes.json();
  assert.equal(completeJson.metadata.generation_stopped, undefined);
  assert.equal(completeJson.metadata.generation_stop_reason, undefined);
});

test('applyMessageEdit clears generation_stopped and makes the edited reply eligible for memory extraction', () => {
  const db = setupDb();
  insertMessage(db, { id: 'u1', role: 'user', content: 'Where should we go?', seq: 1 });
  insertMessage(db, {
    id: 'a1',
    role: 'assistant',
    content: 'Let us go to the',
    seq: 2,
    metadata: {
      versions: [{ content: 'Let us go to the', token_count: 4, generation_stopped: true, generation_stop_reason: 'error' }],
      activeVersion: 0,
      generation_stopped: true,
      generation_stop_reason: 'error',
    },
  });

  // Before edit: excluded from extraction
  assert.deepEqual(
    loadPendingMemoryExtractionBatch(db, 'conv-a').extractionMessages.map(m => m.id),
    ['u1'],
  );

  const existing = db.prepare("SELECT * FROM messages WHERE id = 'a1'").get();
  applyMessageEdit(db, existing, { content: 'Let us go to the park.' });

  const updated = db.prepare("SELECT content, metadata FROM messages WHERE id = 'a1'").get();
  const meta = parseMessageMetadata(updated.metadata);
  assert.equal(updated.content, 'Let us go to the park.');
  assert.equal(meta.generation_stopped, undefined);
  assert.equal(meta.generation_stop_reason, undefined);
  assert.equal(meta.versions[0].generation_stopped, undefined);
  assert.equal(meta.versions[0].generation_stop_reason, undefined);

  // After edit: included in extraction
  assert.deepEqual(
    loadPendingMemoryExtractionBatch(db, 'conv-a').extractionMessages.map(m => m.id),
    ['u1', 'a1'],
  );
});

test('useChatMessageActions skips triggerAutoImage on AbortError and wires handleContinue cleanly', async () => {
  chatRuntimeStore.setActiveContext('char-a', 'conv-a');
  writeCachedMessages('conv-a', {
    messages: [
      { id: 'u1', conversation_id: 'conv-a', role: 'user', content: 'Hello', token_count: 2, created_at: '2026-07-10T00:00:01.000Z', metadata: {} },
      {
        id: 'a1',
        conversation_id: 'conv-a',
        role: 'assistant',
        content: 'Halfway ',
        token_count: 2,
        created_at: '2026-07-10T00:00:02.000Z',
        metadata: { generation_stopped: true, generation_stop_reason: 'abort' },
      },
    ],
    hasMore: false,
    oldestSeq: 1,
  });

  const autoImageCalls = [];
  let refreshCount = 0;

  // 1) AbortError must NOT call maybeAutoGenerateImageFromMessages
  global.fetch = async () => {
    const err = new Error('aborted');
    err.name = 'AbortError';
    throw err;
  };

  const { result } = renderHook(() => useChatMessageActions({
    pollMemoryTask: () => {},
    refreshMessagesForConversation: async () => {
      refreshCount += 1;
      return {
        messages: [
          { id: 'a1', conversation_id: 'conv-a', role: 'assistant', content: 'Halfway there.', token_count: 3, created_at: '2026-07-10T00:00:02.000Z', metadata: {} },
        ],
        hasMore: false,
        oldestSeq: 1,
      };
    },
    refreshMessageCountsForConversation: async () => {},
    touchConversation: () => {},
    updateMessagesForConversation: () => {},
    markSkipNextScroll: () => {},
    showToast: () => {},
    t: key => key,
    maybeAutoGenerateImageFromMessages: (...args) => { autoImageCalls.push(args); },
  }));

  await act(async () => {
    await result.current.sendChatStream({ mode: 'new', convId: 'conv-a', content: 'Hi' });
  });
  assert.equal(refreshCount, 1);
  assert.equal(autoImageCalls.length, 0, 'AbortError must not trigger auto-image generation');

  // 2) handleContinue sends continue_assistant_id and appends streamed chunks onto partial prefix
  let capturedBody = null;
  let observedInitialText = null;
  global.fetch = async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    observedInitialText = chatRuntimeStore.getConvSnapshot('conv-a').streamingText;
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('event: chunk\ndata: {"text":"there."}\n\n'));
        controller.enqueue(encoder.encode('event: done\ndata: {"token_count":3}\n\n'));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  await act(async () => {
    await result.current.handleContinue('a1');
  });

  assert.equal(capturedBody.continue_assistant_id, 'a1');
  assert.equal(capturedBody.skip_user_insert, true);
  assert.equal(observedInitialText, 'Halfway ');
  assert.equal(autoImageCalls.length, 1);
  assert.equal(autoImageCalls[0][2].assistantMessageId, 'a1');
});

test('MessageBubble renders interrupted footer with Continue/Retry and respects selectionMode & streaming guards', () => {
  const MessageBubble = loadMessageBubble();
  const continued = [];
  const retried = [];

  const stoppedMessage = {
    id: 'a1',
    conversation_id: 'conv-a',
    role: 'assistant',
    content: 'Partial answer',
    token_count: 3,
    created_at: '2026-07-10T00:00:02.000Z',
    metadata: { generation_stopped: true, generation_stop_reason: 'abort' },
  };

  const view = render(React.createElement(MessageBubble, {
    message: stoppedMessage,
    characterName: 'Alice',
    avatarUrl: null,
    onContinue: id => continued.push(id),
    onRegenerate: id => retried.push(id),
  }));

  assert.ok(view.getByText('message.stopped'));
  fireEvent.click(view.getByRole('button', { name: 'message.continue' }));
  fireEvent.click(view.getByRole('button', { name: 'message.retry' }));
  assert.deepEqual(continued, ['a1']);
  assert.deepEqual(retried, ['a1']);

  // Error reason displays interruptedByError
  view.rerender(React.createElement(MessageBubble, {
    message: { ...stoppedMessage, metadata: { generation_stopped: true, generation_stop_reason: 'error' } },
    characterName: 'Alice',
    avatarUrl: null,
    onContinue: id => continued.push(id),
    onRegenerate: id => retried.push(id),
  }));
  assert.ok(view.getByText('message.interruptedByError'));
  assert.ok(view.getByRole('button', { name: 'message.continue' }));

  // selectionMode hides Continue/Retry buttons
  view.rerender(React.createElement(MessageBubble, {
    message: stoppedMessage,
    characterName: 'Alice',
    avatarUrl: null,
    onContinue: id => continued.push(id),
    onRegenerate: id => retried.push(id),
    selectionMode: true,
  }));
  assert.ok(view.getByText('message.stopped'));
  assert.equal(view.queryByRole('button', { name: 'message.continue' }), null);
  assert.equal(view.queryByRole('button', { name: 'message.retry' }), null);

  // isConversationStreaming hides Continue/Retry buttons
  view.rerender(React.createElement(MessageBubble, {
    message: stoppedMessage,
    characterName: 'Alice',
    avatarUrl: null,
    onContinue: id => continued.push(id),
    onRegenerate: id => retried.push(id),
    isConversationStreaming: true,
  }));
  assert.ok(view.getByText('message.stopped'));
  assert.equal(view.queryByRole('button', { name: 'message.continue' }), null);
  assert.equal(view.queryByRole('button', { name: 'message.retry' }), null);

  // Complete message hides footer entirely
  view.rerender(React.createElement(MessageBubble, {
    message: { ...stoppedMessage, metadata: {} },
    characterName: 'Alice',
    avatarUrl: null,
    onContinue: id => continued.push(id),
    onRegenerate: id => retried.push(id),
  }));
  assert.equal(view.queryByText('message.stopped'), null);
  assert.equal(view.queryByText('message.interruptedByError'), null);
});
