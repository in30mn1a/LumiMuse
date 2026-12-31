const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

require.extensions['.ts'] = function loadTs(module, filename) {
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

const {
  buildClientTimePayload,
  fetchMessagesPage,
  handleChatSseEvent,
  messagesUrl,
  parseChatSsePart,
  readChatSseStream,
} = require(path.resolve(__dirname, '../src/lib/chat-stream-client.ts'));

function message(id, seq) {
  return {
    id,
    conversation_id: 'conv-a',
    role: 'user',
    content: `message ${id}`,
    token_count: 1,
    created_at: `2026-06-06T12:00:${String(seq).padStart(2, '0')}.000Z`,
    seq,
    metadata: {},
  };
}

function streamFromTextChunks(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

function createControlledTextStream() {
  const encoder = new TextEncoder();
  let streamController;
  const stream = new ReadableStream({
    start(controller) {
      streamController = controller;
    },
  });

  return {
    stream,
    enqueue(text) {
      streamController.enqueue(encoder.encode(text));
    },
    close() {
      streamController.close();
    },
  };
}

function waitForStreamRead() {
  return new Promise(resolve => setImmediate(resolve));
}

test('messagesUrl builds optional query parameters without empty values', () => {
  assert.equal(messagesUrl('conv a'), '/api/messages?conversation_id=conv+a');
  assert.equal(
    messagesUrl('conv-a', { limit: 60, beforeSeq: 12, aroundMessageId: 'msg 1' }),
    '/api/messages?conversation_id=conv-a&limit=60&before_seq=12&around_message_id=msg+1',
  );
  assert.equal(
    messagesUrl('conv-a', { limit: 0, beforeSeq: null, aroundMessageId: null }),
    '/api/messages?conversation_id=conv-a',
  );
});

test('fetchMessagesPage keeps legacy array responses compatible', async () => {
  const originalFetch = global.fetch;
  let requestedUrl = '';
  let requestedSignal = null;

  try {
    const signal = new AbortController().signal;
    global.fetch = async (url, options) => {
      requestedUrl = String(url);
      requestedSignal = options.signal;
      return new Response(JSON.stringify([message('a-1', 4), message('a-2', 5)]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const response = await fetchMessagesPage('conv-a', { limit: 2, signal });

    assert.equal(requestedUrl, '/api/messages?conversation_id=conv-a&limit=2');
    assert.equal(requestedSignal, signal);
    assert.deepEqual(response.messages.map(item => item.id), ['a-1', 'a-2']);
    assert.equal(response.hasMore, false);
    assert.equal(response.oldestSeq, 4);
  } finally {
    global.fetch = originalFetch;
  }
});

test('fetchMessagesPage scopes inherited rows to the requested conversation view', async () => {
  const originalFetch = global.fetch;

  try {
    global.fetch = async () => new Response(JSON.stringify({
      messages: [
        { ...message('parent-1', 1), conversation_id: 'conv-parent' },
        { ...message('child-2', 2), conversation_id: 'conv-child' },
      ],
      hasMore: false,
      oldestSeq: 1,
      unextractedCount: 0,
      totalTokens: 2,
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

    const response = await fetchMessagesPage('conv-child');

    assert.deepEqual(
      response.messages.map(item => ({
        id: item.id,
        conversation_id: item.conversation_id,
        source_conversation_id: item.source_conversation_id,
      })),
      [
        {
          id: 'parent-1',
          conversation_id: 'conv-child',
          source_conversation_id: 'conv-parent',
        },
        {
          id: 'child-2',
          conversation_id: 'conv-child',
          source_conversation_id: 'conv-child',
        },
      ],
    );
    assert.equal(response.totalTokens, 2);
  } finally {
    global.fetch = originalFetch;
  }
});

test('parseChatSsePart reads event names and multiline data', () => {
  assert.deepEqual(parseChatSsePart('event: chunk\ndata: {"text":"hello"}'), {
    eventType: 'chunk',
    eventData: '{"text":"hello"}',
  });
  assert.deepEqual(parseChatSsePart('event: chunk\ndata: first\ndata: second'), {
    eventType: 'chunk',
    eventData: 'first\nsecond',
  });
  assert.deepEqual(parseChatSsePart('event: chunk\r\ndata: {"text":"hello"}\r\n'), {
    eventType: 'chunk',
    eventData: '{"text":"hello"}',
  });
});

test('handleChatSseEvent dispatches chunks, memory status, and server errors', () => {
  const chunks = [];
  let memoryExtracting = 0;
  const handlers = {
    onChunk: text => chunks.push(text),
    onMemoryExtracting: () => { memoryExtracting += 1; },
    getErrorMessage: () => 'fallback error',
  };

  handleChatSseEvent('', '{"text":"a"}', handlers);
  handleChatSseEvent('chunk', '{"text":"b"}', handlers);
  handleChatSseEvent('memory', '{"status":"extracting"}', handlers);
  handleChatSseEvent('chunk', '{"text":', handlers);

  assert.deepEqual(chunks, ['a', 'b']);
  assert.equal(memoryExtracting, 1);
  assert.throws(
    () => handleChatSseEvent('error', '{"message":"server failed"}', handlers),
    /server failed/,
  );
  assert.throws(
    () => handleChatSseEvent('error', '{}', handlers),
    /fallback error/,
  );
});

test('handleChatSseEvent reports web search progress and ignores unknown statuses', () => {
  const seen = [];
  const handlers = {
    onChunk() {},
    onMemoryExtracting() {},
    getErrorMessage: () => 'fallback',
    onSearch: event => seen.push(event),
  };

  handleChatSseEvent('search', '{"status":"searching"}', handlers);
  handleChatSseEvent('search', '{"status":"done","sources":[{"title":"t","url":"https://a.example/"}]}', handlers);
  handleChatSseEvent('search', '{"status":"failed","message":"no key"}', handlers);
  handleChatSseEvent('search', '{"status":"other"}', handlers);
  // 没注册 onSearch 的调用方不受影响
  handleChatSseEvent('search', '{"status":"searching"}', { ...handlers, onSearch: undefined });

  assert.deepEqual(seen, [
    { status: 'searching' },
    { status: 'done' },
    { status: 'failed', message: 'no key' },
  ]);
});

test('readChatSseStream parses split SSE chunks in order', async () => {
  const chunks = [];
  let memoryExtracting = 0;

  await readChatSseStream(streamFromTextChunks([
    'event: chunk\ndata: {"text":"he',
    'llo"}\n\n',
    'event: memory\ndata: {"status":"extracting"}\n\n',
    'data: {"text":"!"}',
  ]), {
    onChunk: text => chunks.push(text),
    onMemoryExtracting: () => { memoryExtracting += 1; },
    getErrorMessage: () => 'stream failed',
  });

  assert.deepEqual(chunks, ['hello', '!']);
  assert.equal(memoryExtracting, 1);
});

test('readChatSseStream emits CRLF-delimited chunks before stream closes', async () => {
  const chunks = [];
  const controlled = createControlledTextStream();
  const reading = readChatSseStream(controlled.stream, {
    onChunk: text => chunks.push(text),
    onMemoryExtracting: () => {},
    getErrorMessage: () => 'stream failed',
  });

  try {
    controlled.enqueue('event: chunk\r\ndata: {"text":"hello"}\r\n\r\n');
    await waitForStreamRead();

    assert.deepEqual(chunks, ['hello']);
  } finally {
    controlled.close();
    await reading;
  }
});

test('buildClientTimePayload returns chat request time fields', () => {
  const payload = buildClientTimePayload();

  assert.match(payload.client_now_iso, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(typeof payload.client_timezone, 'string');
  assert.equal(typeof payload.client_utc_offset_minutes, 'number');
});

test('handleChatSseEvent accepts 1 to 3 valid suggestions, rejects empty/4-item/blank arrays, and reports suggestion_status', () => {
  const received = [];
  const statuses = [];
  const handlers = {
    onChunk() {},
    onMemoryExtracting() {},
    getErrorMessage: () => 'fallback',
    onSuggestions: value => received.push(value),
    onSuggestionStatus: value => statuses.push(value),
  };

  handleChatSseEvent('done', JSON.stringify({
    token_count: 10,
    suggestions: { messageId: 'm1', version: 0, items: ['一条'] },
    suggestion_status: 'parsed',
  }), handlers);
  handleChatSseEvent('done', JSON.stringify({
    token_count: 10,
    suggestions: { messageId: 'm2', version: 1, items: ['一条', '两条'] },
    suggestion_status: 'parsed',
  }), handlers);
  handleChatSseEvent('done', JSON.stringify({
    token_count: 10,
    suggestions: { messageId: 'm3', version: 0, items: ['一', '二', '三'] },
    suggestion_status: 'parsed',
  }), handlers);
  // Empty, 4-item, and blank-item arrays must not trigger onSuggestions
  handleChatSseEvent('done', JSON.stringify({
    token_count: 10,
    suggestions: { messageId: 'm4', version: 0, items: [] },
    suggestion_status: 'invalid_format',
  }), handlers);
  handleChatSseEvent('done', JSON.stringify({
    token_count: 10,
    suggestions: { messageId: 'm5', version: 0, items: ['一', '二', '三', '四'] },
  }), handlers);
  handleChatSseEvent('done', JSON.stringify({
    token_count: 10,
    suggestions: { messageId: 'm6', version: 0, items: ['一', '   '] },
  }), handlers);
  handleChatSseEvent('done', JSON.stringify({
    token_count: 10,
    suggestion_status: 'missing_marker',
  }), handlers);
  handleChatSseEvent('done', JSON.stringify({
    token_count: 10,
    suggestion_status: 'filtered',
  }), handlers);
  handleChatSseEvent('done', JSON.stringify({
    token_count: 10,
    suggestion_status: 'unknown_status',
  }), handlers);

  assert.deepEqual(received, [
    { messageId: 'm1', version: 0, items: ['一条'] },
    { messageId: 'm2', version: 1, items: ['一条', '两条'] },
    { messageId: 'm3', version: 0, items: ['一', '二', '三'] },
  ]);
  assert.deepEqual(statuses, ['parsed', 'parsed', 'parsed', 'invalid_format', 'missing_marker', 'filtered']);
});
