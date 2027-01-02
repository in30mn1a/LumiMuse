const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const Database = require('better-sqlite3');
require('./helpers/register-ts-loader.cjs').registerTsLoader();

const {
  MAX_ERROR_RESPONSE_BYTES,
  MAX_LARGE_JSON_RESPONSE_BYTES,
  MAX_MEDIUM_JSON_RESPONSE_BYTES,
  MAX_SMALL_JSON_RESPONSE_BYTES,
  ResponseSizeLimitError,
  cancelResponseBody,
  readBoundedBytes,
  readBoundedJson,
  readBoundedText,
} = require('../src/lib/bounded-response.ts');
const dbModule = require('../src/lib/db.ts');
const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
const { getLlmRequestModel } = require('../src/lib/upstream-error.ts');

const originalLoad = Module._load;

// 错误正文超过上限时，调用方仍要看到开头的真实原因。
const OVERSIZED_ERROR = new TextEncoder().encode('quota exhausted ' + 'x'.repeat(MAX_ERROR_RESPONSE_BYTES));

function createStreamResponse(chunks, { status = 200, contentLength = null, contentType = 'application/json' } = {}) {
  let index = 0;
  let pulls = 0;
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      pulls += 1;
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index]);
      index += 1;
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 0 });
  const headers = new Headers({ 'content-type': contentType });
  if (contentLength !== null) headers.set('content-length', String(contentLength));
  return {
    response: new Response(body, { status, headers }),
    getPulls: () => pulls,
    isCancelled: () => cancelled,
  };
}

function loadFreshWithMocks(relativePath, mocks) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.hasOwn(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const resolved = require.resolve(relativePath);
    delete require.cache[resolved];
    return require(relativePath);
  } finally {
    Module._load = originalLoad;
  }
}

test('readBoundedBytes fails fast on oversized Content-Length and cancels the stream', async () => {
  const stream = createStreamResponse([new Uint8Array(64)], { contentLength: 1025 });
  await assert.rejects(
    readBoundedBytes(stream.response, 1024, { label: '测试响应' }),
    error => {
      assert.ok(error instanceof ResponseSizeLimitError);
      assert.equal(error.actualBytes, 1025);
      assert.equal(error.maxBytes, 1024);
      assert.match(error.message, /测试响应过大: 1025 字节超过上限 1024/);
      return true;
    },
  );
  assert.equal(stream.isCancelled(), true);
  assert.equal(stream.getPulls(), 0);
});

test('readBoundedBytes cancels chunked streams without Content-Length when overflow occurs', async () => {
  const chunk = new Uint8Array(600);
  const stream = createStreamResponse([chunk, chunk, chunk, chunk]);
  await assert.rejects(
    readBoundedBytes(stream.response, 1024),
    error => {
      assert.ok(error instanceof ResponseSizeLimitError);
      assert.equal(error.actualBytes, 1200);
      assert.equal(error.maxBytes, 1024);
      return true;
    },
  );
  assert.equal(stream.isCancelled(), true);
  assert.ok(stream.getPulls() <= 3);
});

test('readBoundedBytes accepts payloads up to exact byte boundary and rejects 1 byte over', async () => {
  const exact = createStreamResponse([new Uint8Array(512), new Uint8Array(512)]);
  const buf = await readBoundedBytes(exact.response, 1024);
  assert.equal(buf.byteLength, 1024);

  const over = createStreamResponse([new Uint8Array(512), new Uint8Array(513)]);
  await assert.rejects(readBoundedBytes(over.response, 1024), ResponseSizeLimitError);
  assert.equal(over.isCancelled(), true);
});

test('readBoundedText decodes multi-byte UTF-8 characters split across chunks', async () => {
  const encoded = new TextEncoder().encode('你好世界🚀');
  const part1 = encoded.slice(0, 4);
  const part2 = encoded.slice(4);
  const stream = createStreamResponse([part1, part2], { contentType: 'text/plain; charset=utf-8' });
  const text = await readBoundedText(stream.response, 64);
  assert.equal(text, '你好世界🚀');
});

test('readBoundedJson parses bounded JSON and rejects oversized JSON streams', async () => {
  const okStream = createStreamResponse([new TextEncoder().encode('{"ok":true}')]);
  assert.deepEqual(await readBoundedJson(okStream.response, 64), { ok: true });

  const bigChunk = new TextEncoder().encode('{"data":"' + 'a'.repeat(200) + '"}');
  const overStream = createStreamResponse([bigChunk]);
  await assert.rejects(readBoundedJson(overStream.response, 64), ResponseSizeLimitError);
  assert.equal(overStream.isCancelled(), true);
});

test('readBoundedBytes propagates pre-aborted and mid-stream AbortSignal cancellations', async () => {
  const preAborted = new AbortController();
  const reason = new DOMException('Request timed out', 'TimeoutError');
  preAborted.abort(reason);
  const stream1 = createStreamResponse([new Uint8Array(16)]);
  await assert.rejects(
    readBoundedBytes(stream1.response, 1024, { signal: preAborted.signal }),
    err => err === reason,
  );
  assert.equal(stream1.isCancelled(), true);

  const midAbort = new AbortController();
  let midCancelled = false;
  let releasePending;
  const pendingBody = new ReadableStream({
    pull() {
      return new Promise(resolve => {
        releasePending = resolve;
      });
    },
    cancel() {
      midCancelled = true;
      releasePending?.();
    },
  });
  const pendingResponse = new Response(pendingBody, { status: 200 });
  const readPromise = readBoundedBytes(pendingResponse, 1024, { signal: midAbort.signal });
  setTimeout(() => midAbort.abort(), 10);
  await assert.rejects(readPromise, err => err instanceof Error && err.name === 'AbortError');
  assert.equal(midCancelled, true);
});

test('cancelResponseBody cancels readable stream safely and ignores null/undefined', () => {
  const stream = createStreamResponse([new Uint8Array(16)]);
  cancelResponseBody(stream.response);
  assert.equal(stream.isCancelled(), true);
  assert.doesNotThrow(() => cancelResponseBody(null));
  assert.doesNotThrow(() => cancelResponseBody(undefined));
});

test('/api/models cancels non-OK bodies and rejects oversized model list responses', async () => {
  const db = new Database(':memory:');
  dbModule.__migrateForTests(db);
  try {
    const nonOkStream = createStreamResponse([new Uint8Array(128)], { status: 500 });
    const nonOkRoute = loadFreshWithMocks('../src/app/api/models/route.ts', {
      '@/lib/db': { getDb: () => db },
      '@/lib/settings': { loadSettings: () => ({ api_base: '', api_key: '', memory_engine: {} }) },
      '@/lib/ssrf-guard': { safeFetch: async () => nonOkStream.response },
    });
    const nonOkRes = await nonOkRoute.POST({
      nextUrl: new URL('http://test.local/api/models'),
      text: async () => JSON.stringify({ api_base: 'https://models.invalid/v1', api_key: 'k-test' }),
    });
    assert.equal(nonOkRes.status, 502);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(nonOkStream.isCancelled(), true);

    const oversizedStream = createStreamResponse(
      [new Uint8Array(1024 * 1024), new Uint8Array(1024 * 1024), new Uint8Array(1024 * 1024), new Uint8Array(1024 * 1024)],
    );
    const oversizedRoute = loadFreshWithMocks('../src/app/api/models/route.ts', {
      '@/lib/db': { getDb: () => db },
      '@/lib/settings': { loadSettings: () => ({ api_base: '', api_key: '', memory_engine: {} }) },
      '@/lib/ssrf-guard': { safeFetch: async () => oversizedStream.response },
    });
    const oversizedRes = await oversizedRoute.POST({
      nextUrl: new URL('http://test.local/api/models'),
      text: async () => JSON.stringify({ api_base: 'https://models.invalid/v1', api_key: 'k-test' }),
    });
    assert.equal(oversizedRes.status, 502);
    assert.equal(oversizedStream.isCancelled(), true);
  } finally {
    db.close();
  }
});

test('/api/image-gen/nai-account cancels non-OK bodies and rejects oversized responses', async () => {
  for (const status of [401, 500]) {
    const stream = createStreamResponse([new Uint8Array(64)], { status });
    const route = loadFreshWithMocks('../src/app/api/image-gen/nai-account/route.ts', {
      '@/lib/settings': { loadSettings: () => ({ image_gen: { nai_api_key: 'pst-test' } }) },
      '@/lib/ssrf-guard': { safeFetch: async () => stream.response },
    });
    const res = await route.POST({ json: async () => ({}) });
    assert.equal(res.status, 502);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stream.isCancelled(), true);
  }

  const oversized = createStreamResponse(
    [new Uint8Array(1024 * 1024)],
    { status: 200, contentLength: MAX_SMALL_JSON_RESPONSE_BYTES + 1 },
  );
  const route = loadFreshWithMocks('../src/app/api/image-gen/nai-account/route.ts', {
    '@/lib/settings': { loadSettings: () => ({ image_gen: { nai_api_key: 'pst-test' } }) },
    '@/lib/ssrf-guard': { safeFetch: async () => oversized.response },
  });
  const res = await route.POST({ json: async () => ({}) });
  assert.equal(res.status, 502);
  assert.equal(oversized.isCancelled(), true);
  assert.equal(oversized.getPulls(), 0);
});

test('postSearchJson enforces tight error cap and bounded success cap', async () => {
  const errStream = createStreamResponse(
    [OVERSIZED_ERROR.subarray(0, 40 * 1024), new Uint8Array(40 * 1024), new Uint8Array(40 * 1024)],
    { status: 500, contentType: 'text/plain' },
  );
  const { postSearchJson: postSearchErr } = loadFreshWithMocks('../src/lib/search/search-http.ts', {
    '@/lib/ssrf-guard': { safeFetch: async () => errStream.response },
  });
  await assert.rejects(
    postSearchErr('Search', 'https://search.invalid/v1', 'secret-key-1234', {}, { q: 'test' }),
    /API error 500: quota exhausted/,
  );
  assert.equal(errStream.isCancelled(), true);

  const okStream = createStreamResponse(
    [new Uint8Array(1024)],
    { status: 200, contentLength: MAX_MEDIUM_JSON_RESPONSE_BYTES + 1 },
  );
  const { postSearchJson: postSearchOk } = loadFreshWithMocks('../src/lib/search/search-http.ts', {
    '@/lib/ssrf-guard': { safeFetch: async () => okStream.response },
  });
  await assert.rejects(
    postSearchOk('Search', 'https://search.invalid/v1', 'secret-key-1234', {}, { q: 'test' }),
    ResponseSizeLimitError,
  );
  assert.equal(okStream.isCancelled(), true);
  assert.equal(okStream.getPulls(), 0);
});

test('rerankDocuments enforces error and success byte caps and cancels streams', async () => {
  const errStream = createStreamResponse(
    [OVERSIZED_ERROR, new Uint8Array(1024)],
    { status: 502, contentType: 'text/plain' },
  );
  const { rerankDocuments: rerankErr } = loadFreshWithMocks('../src/lib/memory-reranker.ts', {
    '@/lib/ssrf-guard': { safeFetch: async () => errStream.response },
  });
  await assert.rejects(
    rerankErr('query', [{ id: '1', text: 'doc' }], { api_base: 'https://rerank.invalid', model: 'm' }),
    /API error 502: quota exhausted/,
  );
  assert.equal(errStream.isCancelled(), true);

  const okStream = createStreamResponse(
    [new Uint8Array(16)],
    { status: 200, contentLength: MAX_MEDIUM_JSON_RESPONSE_BYTES + 1 },
  );
  const { rerankDocuments: rerankOk } = loadFreshWithMocks('../src/lib/memory-reranker.ts', {
    '@/lib/ssrf-guard': { safeFetch: async () => okStream.response },
  });
  await assert.rejects(
    rerankOk('query', [{ id: '1', text: 'doc' }], { api_base: 'https://rerank.invalid', model: 'm' }),
    ResponseSizeLimitError,
  );
  assert.equal(okStream.isCancelled(), true);
});

test('embedText enforces error and success byte caps and cancels streams', async () => {
  const errStream = createStreamResponse(
    [OVERSIZED_ERROR, new Uint8Array(1024)],
    { status: 500, contentType: 'text/plain' },
  );
  const { embedText: embedErr } = loadFreshWithMocks('../src/lib/memory-embeddings.ts', {
    '@/lib/ssrf-guard': { safeFetch: async () => errStream.response },
  });
  await assert.rejects(
    embedErr('hello', { api_base: 'https://embed.invalid/v1', model: 'm' }),
    /API error 500: quota exhausted/,
  );
  assert.equal(errStream.isCancelled(), true);

  const okStream = createStreamResponse(
    [new Uint8Array(16)],
    { status: 200, contentLength: MAX_LARGE_JSON_RESPONSE_BYTES + 1 },
  );
  const { embedText: embedOk } = loadFreshWithMocks('../src/lib/memory-embeddings.ts', {
    '@/lib/ssrf-guard': { safeFetch: async () => okStream.response },
  });
  await assert.rejects(
    embedOk('hello', { api_base: 'https://embed.invalid/v1', model: 'm' }),
    ResponseSizeLimitError,
  );
  assert.equal(okStream.isCancelled(), true);
});

test('api-client enforces bounded reads on error bodies and non-streaming JSON with model attribution', async () => {
  const settings = { ...DEFAULT_SETTINGS, api_base: 'https://llm.invalid/v1', api_key: 'sk-test-secret', model: 'test-model' };

  // chatCompletionStream non-OK oversized error
  const streamErr = createStreamResponse([OVERSIZED_ERROR, new Uint8Array(1024)], { status: 500 });
  const { chatCompletionStream } = loadFreshWithMocks('../src/lib/api-client.ts', {
    './ssrf-guard': { safeFetch: async () => streamErr.response },
  });
  let streamError;
  await chatCompletionStream(settings, [], { onChunk() {}, onDone() {}, onError(error) { streamError = error; } });
  assert.equal(streamError.status, 500);
  assert.match(streamError.message, /API error 500: quota exhausted/);
  assert.equal(getLlmRequestModel(streamError), 'test-model');
  assert.equal(streamErr.isCancelled(), true);

  // completeRequest non-streaming oversized JSON
  const completeOk = createStreamResponse([new Uint8Array(16)], {
    status: 200,
    contentLength: MAX_LARGE_JSON_RESPONSE_BYTES + 1,
  });
  const { completeRequest } = loadFreshWithMocks('../src/lib/api-client.ts', {
    './ssrf-guard': { safeFetch: async () => completeOk.response },
  });
  await assert.rejects(
    completeRequest(settings, { model: 'req-model', stream: false }),
    error => {
      assert.ok(error instanceof ResponseSizeLimitError);
      assert.equal(getLlmRequestModel(error), 'req-model');
      return true;
    },
  );
  assert.equal(completeOk.isCancelled(), true);

  // chatCompletion oversized error & oversized JSON
  const chatErr = createStreamResponse([OVERSIZED_ERROR, new Uint8Array(1024)], { status: 502 });
  const { chatCompletion: chatCompletionErr } = loadFreshWithMocks('../src/lib/api-client.ts', {
    './ssrf-guard': { safeFetch: async () => chatErr.response },
  });
  await assert.rejects(chatCompletionErr(settings, []), /API error 502: quota exhausted/);
  assert.equal(chatErr.isCancelled(), true);

  const chatOk = createStreamResponse([new Uint8Array(16)], {
    status: 200,
    contentLength: MAX_LARGE_JSON_RESPONSE_BYTES + 1,
  });
  const { chatCompletion: chatCompletionOk } = loadFreshWithMocks('../src/lib/api-client.ts', {
    './ssrf-guard': { safeFetch: async () => chatOk.response },
  });
  await assert.rejects(chatCompletionOk(settings, []), ResponseSizeLimitError);
  assert.equal(chatOk.isCancelled(), true);
});

test('background-llm summary enforces error byte cap even with injected mock transport', async t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  dbModule.__migrateForTests(db);
  db.prepare('INSERT INTO characters (id, name) VALUES (?, ?)').run('c1', 'Alice');

  const { prepareBackgroundTask } = require('../src/lib/background-llm.ts');
  const errStream = createStreamResponse(
    [OVERSIZED_ERROR.subarray(0, 40 * 1024), new Uint8Array(40 * 1024), new Uint8Array(40 * 1024)],
    { status: 500, contentType: 'text/plain' },
  );
  const task = prepareBackgroundTask({
    db,
    characterId: 'c1',
    settings: { ...DEFAULT_SETTINGS, api_base: 'https://llm.invalid/v1', api_key: 'sk-secret-1234', model: 'm' },
    task: 'summary',
  }, {
    safeFetch: async () => errStream.response,
  });
  await assert.rejects(
    task.complete([{ role: 'user', content: 'hi' }]),
    /API error 500: quota exhausted/,
  );
  assert.equal(errStream.isCancelled(), true);
});
