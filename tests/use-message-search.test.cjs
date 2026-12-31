const test = require('node:test');
const assert = require('node:assert/strict');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
registerTsLoader();

const { act, cleanup, renderHook } = require('@testing-library/react');
const { useMessageSearch } = require('../src/hooks/use-message-search.ts');

const originalFetch = global.fetch;

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function okJson(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeResult(id, overrides = {}) {
  return {
    messageId: `msg-${id}`,
    snippet: `Snippet ${id}`,
    role: 'assistant',
    createdAt: '2026-01-01T00:00:00.000Z',
    conversationId: `conv-${id}`,
    conversationTitle: `Conversation ${id}`,
    characterId: 'char-1',
    characterName: 'Lumi',
    avatarUrl: null,
    highlightRanges: [{ start: 0, end: 7 }],
    ...overrides,
  };
}

function parseSearchParams(url) {
  const parsed = new URL(url, 'http://localhost');
  assert.equal(parsed.pathname, '/api/messages/search');
  return parsed.searchParams;
}

function advanceTimers(ms) {
  act(() => {
    test.mock.timers.tick(ms);
  });
}

async function settleDeferred(fn) {
  await act(async () => {
    fn();
    await Promise.resolve();
  });
}

test.afterEach(() => {
  cleanup();
  test.mock.timers.reset();
  global.fetch = originalFetch;
});

test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('parseSearchPayload handles legacy arrays, structured responses, and invalid payloads', async () => {
  test.mock.timers.enable({ apis: ['setTimeout'] });

  const item1 = makeResult('1');
  const item2 = makeResult('2');
  const responses = [
    okJson([item1]),
    okJson({ results: [item2], hasMore: true }),
    okJson({ results: 'not-an-array', hasMore: false }),
    okJson(null),
  ];
  let callIndex = 0;

  global.fetch = async () => responses[callIndex++];

  const { result, rerender } = renderHook(
    ({ query }) => useMessageSearch(query, { debounceMs: 50 }),
    { initialProps: { query: 'legacy' } },
  );

  // 1. Legacy array payload -> hasMore: false
  advanceTimers(50);
  await act(async () => {});
  assert.deepEqual(result.current.results, [item1]);
  assert.equal(result.current.hasMore, false);
  assert.equal(result.current.error, null);
  assert.equal(result.current.loading, false);

  // 2. Structured { results, hasMore } payload
  rerender({ query: 'structured' });
  advanceTimers(50);
  await act(async () => {});
  assert.deepEqual(result.current.results, [item2]);
  assert.equal(result.current.hasMore, true);
  assert.equal(result.current.error, null);

  // 3. Malformed object payload -> error 'Invalid search response' and cleared results
  rerender({ query: 'malformed-object' });
  advanceTimers(50);
  await act(async () => {});
  assert.deepEqual(result.current.results, []);
  assert.equal(result.current.hasMore, false);
  assert.equal(result.current.error, 'Invalid search response');

  // 4. Null payload -> error 'Invalid search response'
  rerender({ query: 'malformed-null' });
  advanceTimers(50);
  await act(async () => {});
  assert.deepEqual(result.current.results, []);
  assert.equal(result.current.hasMore, false);
  assert.equal(result.current.error, 'Invalid search response');
  assert.equal(callIndex, 4);
});

test('debounces rapid query updates and only fetches once with the latest trimmed query', async () => {
  test.mock.timers.enable({ apis: ['setTimeout'] });

  const calls = [];
  const pending = createDeferred();
  global.fetch = (url, init) => {
    calls.push({ url, signal: init?.signal });
    return pending.promise;
  };

  const { result, rerender } = renderHook(
    ({ query }) => useMessageSearch(query),
    { initialProps: { query: 'h' } },
  );

  advanceTimers(100);
  rerender({ query: 'he' });
  advanceTimers(100);
  rerender({ query: '  hello world  ' });
  advanceTimers(219);

  assert.equal(calls.length, 0);
  assert.equal(result.current.loading, false);

  // Default debounceMs is 220
  advanceTimers(1);
  assert.equal(calls.length, 1);
  assert.equal(result.current.loading, true);

  const params = parseSearchParams(calls[0].url);
  assert.equal(params.get('q'), 'hello world');
  assert.equal(params.get('limit'), '15');
  assert.equal(params.get('offset'), '0');
  assert.equal(params.has('characterId'), false);

  const item = makeResult('hello');
  await settleDeferred(() => pending.resolve(okJson({ results: [item], hasMore: false })));
  assert.deepEqual(result.current.results, [item]);
  assert.equal(result.current.loading, false);
  assert.equal(result.current.error, null);
});

test('sends q, limit, offset, and optional characterId params and re-searches when characterId changes', async () => {
  test.mock.timers.enable({ apis: ['setTimeout'] });

  const calls = [];
  global.fetch = async url => {
    calls.push(url);
    const params = parseSearchParams(url);
    const cid = params.get('characterId') || 'all';
    return okJson({ results: [makeResult(cid, { characterId: cid })], hasMore: false });
  };

  const { result, rerender } = renderHook(
    ({ query, characterId, limit }) => useMessageSearch(query, { characterId, limit, debounceMs: 40 }),
    { initialProps: { query: 'memory', characterId: null, limit: 8 } },
  );

  advanceTimers(40);
  await act(async () => {});
  assert.equal(calls.length, 1);
  let params = parseSearchParams(calls[0]);
  assert.equal(params.get('q'), 'memory');
  assert.equal(params.get('limit'), '8');
  assert.equal(params.get('offset'), '0');
  assert.equal(params.has('characterId'), false);
  assert.equal(result.current.results[0].characterId, 'all');

  // Changing characterId triggers a fresh search with the new characterId
  rerender({ query: 'memory', characterId: 'char-42', limit: 8 });
  advanceTimers(40);
  await act(async () => {});
  assert.equal(calls.length, 2);
  params = parseSearchParams(calls[1]);
  assert.equal(params.get('q'), 'memory');
  assert.equal(params.get('limit'), '8');
  assert.equal(params.get('offset'), '0');
  assert.equal(params.get('characterId'), 'char-42');
  assert.equal(result.current.results[0].characterId, 'char-42');

  // Switching to another characterId triggers another search
  rerender({ query: 'memory', characterId: 'char-99', limit: 8 });
  advanceTimers(40);
  await act(async () => {});
  assert.equal(calls.length, 3);
  params = parseSearchParams(calls[2]);
  assert.equal(params.get('characterId'), 'char-99');
  assert.equal(result.current.results[0].characterId, 'char-99');
});

test('aborts overlapping searches, suppresses AbortError, and ignores late resolutions or errors from aborted signals', async () => {
  test.mock.timers.enable({ apis: ['setTimeout'] });

  const requests = [];
  global.fetch = (url, init) => {
    const deferred = createDeferred();
    requests.push({ url, signal: init.signal, deferred });
    return deferred.promise;
  };

  const { result, rerender } = renderHook(
    ({ query }) => useMessageSearch(query, { debounceMs: 30 }),
    { initialProps: { query: 'first' } },
  );

  // Start request 1
  advanceTimers(30);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].signal.aborted, false);
  assert.equal(result.current.loading, true);

  // Start request 2 while request 1 is still pending -> request 1 is aborted
  rerender({ query: 'second' });
  advanceTimers(30);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests[1].signal.aborted, false);
  assert.equal(result.current.loading, true);

  // Reject request 1 with DOMException AbortError -> suppressed, request 2 stays loading
  await settleDeferred(() => requests[0].deferred.reject(new DOMException('Aborted', 'AbortError')));
  assert.equal(result.current.loading, true);
  assert.equal(result.current.error, null);

  // Start request 3 while request 2 is still pending -> request 2 is aborted
  rerender({ query: 'third' });
  advanceTimers(30);
  assert.equal(requests.length, 3);
  assert.equal(requests[1].signal.aborted, true);
  assert.equal(requests[2].signal.aborted, false);

  // Late non-abort resolution on aborted request 2 -> ignored, does not overwrite state or clear loading
  const staleItem = makeResult('stale');
  await settleDeferred(() => requests[1].deferred.resolve(okJson({ results: [staleItem], hasMore: true })));
  assert.deepEqual(result.current.results, []);
  assert.equal(result.current.hasMore, false);
  assert.equal(result.current.loading, true);
  assert.equal(result.current.error, null);

  // Start request 4 while request 3 is pending -> request 3 is aborted
  rerender({ query: 'fourth' });
  advanceTimers(30);
  assert.equal(requests.length, 4);
  assert.equal(requests[2].signal.aborted, true);

  // Late non-abort error on aborted request 3 -> ignored
  await settleDeferred(() => requests[2].deferred.reject(new Error('Late network failure')));
  assert.equal(result.current.error, null);
  assert.equal(result.current.loading, true);

  // Start request 5 while request 4 is pending -> test plain Error with name 'AbortError'
  rerender({ query: 'fifth' });
  advanceTimers(30);
  assert.equal(requests.length, 5);
  assert.equal(requests[3].signal.aborted, true);
  const plainAbortError = new Error('Cancelled');
  plainAbortError.name = 'AbortError';
  await settleDeferred(() => requests[3].deferred.reject(plainAbortError));
  assert.equal(result.current.error, null);
  assert.equal(result.current.loading, true);

  // Resolve active request 5 -> updates state cleanly
  const latestItem = makeResult('latest');
  await settleDeferred(() => requests[4].deferred.resolve(okJson({ results: [latestItem], hasMore: true })));
  assert.deepEqual(result.current.results, [latestItem]);
  assert.equal(result.current.hasMore, true);
  assert.equal(result.current.loading, false);
  assert.equal(result.current.error, null);
});

test('loadMore appends pages with current offset, enforces re-entrancy guards, preserves results on error, and clears stale error on retry', async () => {
  test.mock.timers.enable({ apis: ['setTimeout'] });

  const requests = [];
  global.fetch = (url, init) => {
    const deferred = createDeferred();
    requests.push({ url, signal: init.signal, deferred });
    return deferred.promise;
  };

  const { result, rerender } = renderHook(
    ({ query }) => useMessageSearch(query, { limit: 2, debounceMs: 25 }),
    { initialProps: { query: '   ' } },
  );

  // Blank query: loadMore is a no-op
  act(() => {
    result.current.loadMore();
  });
  assert.equal(requests.length, 0);

  // Start initial search
  rerender({ query: 'topic' });
  advanceTimers(25);
  assert.equal(requests.length, 1);
  assert.equal(result.current.loading, true);

  // While initial search is loading: loadMore is blocked
  act(() => {
    result.current.loadMore();
  });
  assert.equal(requests.length, 1);

  // Resolve page 1 with hasMore: true
  const page1 = [makeResult('1'), makeResult('2')];
  await settleDeferred(() => requests[0].deferred.resolve(okJson({ results: page1, hasMore: true })));
  assert.deepEqual(result.current.results, page1);
  assert.equal(result.current.hasMore, true);
  assert.equal(result.current.loading, false);

  // Trigger loadMore -> offset should equal current results length (2)
  act(() => {
    result.current.loadMore();
  });
  assert.equal(requests.length, 2);
  assert.equal(result.current.loadingMore, true);
  assert.equal(parseSearchParams(requests[1].url).get('offset'), '2');
  assert.equal(parseSearchParams(requests[1].url).get('limit'), '2');

  // While loadingMore is true: re-entrant loadMore is blocked
  act(() => {
    result.current.loadMore();
  });
  assert.equal(requests.length, 2);

  // Fail page 2 -> existing results and hasMore are preserved, error is set
  await settleDeferred(() => requests[1].deferred.resolve(okJson({ error: 'Temporary timeout' }, 503)));
  assert.deepEqual(result.current.results, page1);
  assert.equal(result.current.hasMore, true);
  assert.equal(result.current.loadingMore, false);
  assert.equal(result.current.error, 'Temporary timeout');

  // Retry loadMore -> clears stale error immediately while loadingMore is true
  act(() => {
    result.current.loadMore();
  });
  assert.equal(requests.length, 3);
  assert.equal(result.current.loadingMore, true);
  assert.equal(result.current.error, null);
  assert.equal(parseSearchParams(requests[2].url).get('offset'), '2');

  // Resolve retry with page 2 and hasMore: false
  const page2 = [makeResult('3')];
  await settleDeferred(() => requests[2].deferred.resolve(okJson({ results: page2, hasMore: false })));
  assert.deepEqual(result.current.results, [...page1, ...page2]);
  assert.equal(result.current.hasMore, false);
  assert.equal(result.current.loadingMore, false);
  assert.equal(result.current.error, null);

  // When hasMore is false: loadMore is blocked
  act(() => {
    result.current.loadMore();
  });
  assert.equal(requests.length, 3);
});

test('initial search errors clear previous results and hasMore', async () => {
  test.mock.timers.enable({ apis: ['setTimeout'] });

  const item = makeResult('prev');
  let callCount = 0;
  global.fetch = async () => {
    callCount += 1;
    if (callCount === 1) {
      return okJson({ results: [item], hasMore: true });
    }
    return okJson({ error: 'Database offline' }, 500);
  };

  const { result, rerender } = renderHook(
    ({ query }) => useMessageSearch(query, { debounceMs: 20 }),
    { initialProps: { query: 'alpha' } },
  );

  advanceTimers(20);
  await act(async () => {});
  assert.deepEqual(result.current.results, [item]);
  assert.equal(result.current.hasMore, true);
  assert.equal(result.current.error, null);

  // New initial search fails -> previous results and hasMore are cleared
  rerender({ query: 'beta' });
  advanceTimers(20);
  await act(async () => {});
  assert.deepEqual(result.current.results, []);
  assert.equal(result.current.hasMore, false);
  assert.equal(result.current.loading, false);
  assert.equal(result.current.error, 'Database offline');
});

test('whitespace-only queries abort active requests and reset hook state after the zero-delay timer', async () => {
  test.mock.timers.enable({ apis: ['setTimeout'] });

  const requests = [];
  global.fetch = (url, init) => {
    const deferred = createDeferred();
    requests.push({ url, signal: init.signal, deferred });
    return deferred.promise;
  };

  const { result, rerender } = renderHook(
    ({ query }) => useMessageSearch(query, { debounceMs: 20 }),
    { initialProps: { query: 'populated' } },
  );

  // Populate initial results and hasMore
  advanceTimers(20);
  const item = makeResult('keep');
  await settleDeferred(() => requests[0].deferred.resolve(okJson({ results: [item], hasMore: true })));
  assert.deepEqual(result.current.results, [item]);
  assert.equal(result.current.hasMore, true);

  // Trigger an in-flight loadMore request
  act(() => {
    result.current.loadMore();
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].signal.aborted, false);
  assert.equal(result.current.loadingMore, true);

  // Switch to whitespace-only query -> aborts active request immediately
  rerender({ query: '   \t  ' });
  assert.equal(requests[1].signal.aborted, true);

  // Flush the setTimeout(..., 0) reset timer
  advanceTimers(0);
  assert.deepEqual(result.current.results, []);
  assert.equal(result.current.loading, false);
  assert.equal(result.current.loadingMore, false);
  assert.equal(result.current.hasMore, false);
  assert.equal(result.current.error, null);

  // Late settlement of aborted request does not restore results
  await settleDeferred(() => requests[1].deferred.resolve(okJson({ results: [makeResult('late')], hasMore: true })));
  assert.deepEqual(result.current.results, []);
  assert.equal(result.current.hasMore, false);
});

test('clearSearch and unmount abort active requests and reset state cleanly', async () => {
  test.mock.timers.enable({ apis: ['setTimeout'] });

  const requests = [];
  global.fetch = (url, init) => {
    const deferred = createDeferred();
    requests.push({ url, signal: init.signal, deferred });
    return deferred.promise;
  };

  const { result, rerender, unmount } = renderHook(
    ({ query }) => useMessageSearch(query, { debounceMs: 20 }),
    { initialProps: { query: 'initial' } },
  );

  // Populate results and trigger a loadMore that stays in-flight
  advanceTimers(20);
  await settleDeferred(() => requests[0].deferred.resolve(okJson({ results: [makeResult('1')], hasMore: true })));
  act(() => {
    result.current.loadMore();
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].signal.aborted, false);
  assert.equal(result.current.loadingMore, true);

  // clearSearch immediately aborts the active request and resets state
  act(() => {
    result.current.clearSearch();
  });
  assert.equal(requests[1].signal.aborted, true);
  assert.deepEqual(result.current.results, []);
  assert.equal(result.current.loading, false);
  assert.equal(result.current.loadingMore, false);
  assert.equal(result.current.hasMore, false);
  assert.equal(result.current.error, null);

  // Start another in-flight search and unmount before it settles
  rerender({ query: 'unmount-case' });
  advanceTimers(20);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].signal.aborted, false);
  assert.equal(result.current.loading, true);

  unmount();
  assert.equal(requests[2].signal.aborted, true);

  // Settling the aborted request after unmount does not throw or warn
  await settleDeferred(() => requests[2].deferred.resolve(okJson({ results: [makeResult('after-unmount')], hasMore: false })));
});
