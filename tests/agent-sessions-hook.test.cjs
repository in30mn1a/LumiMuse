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
const { act, cleanup, renderHook, waitFor } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;
const originalFetch = global.fetch;
const originalTsExtension = require.extensions['.ts'];

const forgetCalls = [];
let forgetImpl = async urls => {
  forgetCalls.push(urls);
};

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

Module._load = function load(request, parent, isMain) {
  if (request === '@/lib/image-blob-cache') {
    return {
      forgetImageBlobs: urls => forgetImpl(urls),
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

require.extensions['.ts'] = function loadTs(module, filename) {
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
};

const { useAgentSessions } = require('../src/hooks/agent/useAgentSessions.ts');

const okJson = value => new Response(JSON.stringify(value), {
  status: 200,
  headers: { 'content-type': 'application/json' },
});

function makeSession(id, title = `Session ${id}`) {
  return {
    id,
    title,
    character_id: null,
    conversation_id: null,
    created_at: '2026-11-01T08:00:00.000Z',
    updated_at: '2026-11-01T08:05:00.000Z',
  };
}

test.afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
  forgetCalls.length = 0;
  forgetImpl = async urls => {
    forgetCalls.push(urls);
  };
});

test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
  if (originalTsExtension) {
    require.extensions['.ts'] = originalTsExtension;
  } else {
    delete require.extensions['.ts'];
  }
});

test('useAgentSessions.remove URL-encodes the session ID, sends DELETE JSON headers, forgets deleted blobs, and removes the session', async () => {
  const specialId = 'session/with space?x=1';
  const s1 = makeSession(specialId, 'Encoded Session');
  const s2 = makeSession('session-2', 'Remaining Session');
  const deletedUrls = ['/api/files/a.png', '/api/files/b.png'];
  const calls = [];

  global.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith('/api/agent/sessions?')) {
      return okJson({ sessions: [s1, s2], has_more: false });
    }
    if (init?.method === 'DELETE') {
      return okJson({ ok: true, deletedUrls });
    }
    throw new Error(`unexpected fetch ${init?.method || 'GET'} ${url}`);
  };

  const { result } = renderHook(() => useAgentSessions());
  await waitFor(() => assert.equal(result.current.loading, false));
  assert.deepEqual(result.current.sessions.map(s => s.id), [specialId, 'session-2']);

  await act(() => result.current.remove(specialId));

  const deleteCall = calls.find(call => call.init?.method === 'DELETE');
  assert.ok(deleteCall, 'sends a DELETE request');
  assert.equal(deleteCall.url, `/api/agent/sessions/${encodeURIComponent(specialId)}`);
  assert.equal(deleteCall.init.headers['Content-Type'], 'application/json');
  assert.deepEqual(forgetCalls, [deletedUrls]);
  assert.deepEqual(result.current.sessions.map(s => s.id), ['session-2']);
});

test('useAgentSessions.remove defaults missing deletedUrls to [] and tolerates forgetImageBlobs rejections', async () => {
  const s1 = makeSession('session-1', 'First');
  const s2 = makeSession('session-2', 'Second');

  forgetImpl = async urls => {
    forgetCalls.push(urls);
    throw new Error('cache storage unavailable');
  };

  global.fetch = async (url, init) => {
    if (String(url).startsWith('/api/agent/sessions?')) {
      return okJson({ sessions: [s1, s2], has_more: false });
    }
    if (init?.method === 'DELETE') {
      return okJson({ ok: true });
    }
    throw new Error(`unexpected fetch ${init?.method || 'GET'} ${url}`);
  };

  const { result } = renderHook(() => useAgentSessions());
  await waitFor(() => assert.equal(result.current.loading, false));

  await act(() => result.current.remove('session-1'));

  assert.deepEqual(forgetCalls, [[]]);
  assert.deepEqual(result.current.sessions.map(s => s.id), ['session-2']);
});

test('useAgentSessions.remove rejects on HTTP failure without forgetting blobs or removing the session', async () => {
  const s1 = makeSession('session-1', 'First');

  global.fetch = async (url, init) => {
    if (String(url).startsWith('/api/agent/sessions?')) {
      return okJson({ sessions: [s1], has_more: false });
    }
    if (init?.method === 'DELETE') {
      return new Response(JSON.stringify({ error: 'delete forbidden' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected fetch ${init?.method || 'GET'} ${url}`);
  };

  const { result } = renderHook(() => useAgentSessions());
  await waitFor(() => assert.equal(result.current.loading, false));

  await assert.rejects(() => result.current.remove('session-1'), /delete forbidden/);
  assert.deepEqual(forgetCalls, []);
  assert.deepEqual(result.current.sessions.map(s => s.id), ['session-1']);
});

test('useAgentSessions.loadMore paginates by sessions.length, toggles loadingMore, deduplicates overlapping IDs, and updates hasMore', async t => {
  const s1 = makeSession('session-1', 'First');
  const s2 = makeSession('session-2', 'Second');
  const s2Overlap = makeSession('session-2', 'Second Duplicate');
  const s3 = makeSession('session-3', 'Third');
  const requestedUrls = [];
  let releasePage2;
  const page2Gate = new Promise(resolve => { releasePage2 = resolve; });
  t.after(() => releasePage2?.());

  global.fetch = async url => {
    const requestUrl = String(url);
    requestedUrls.push(requestUrl);
    if (requestUrl === '/api/agent/sessions?limit=50') {
      return okJson({ sessions: [s1, s2], has_more: true });
    }
    if (requestUrl === '/api/agent/sessions?limit=50&offset=2') {
      await page2Gate;
      return okJson({ sessions: [s2Overlap, s3], has_more: false });
    }
    throw new Error(`unexpected fetch ${requestUrl}`);
  };

  const { result } = renderHook(() => useAgentSessions());
  await waitFor(() => assert.equal(result.current.loading, false));
  assert.equal(result.current.hasMore, true);
  assert.equal(result.current.loadingMore, false);

  let pendingLoad;
  act(() => {
    pendingLoad = result.current.loadMore();
  });
  await waitFor(() => assert.equal(result.current.loadingMore, true));

  await act(async () => {
    releasePage2();
    await pendingLoad;
  });

  assert.deepEqual(requestedUrls, [
    '/api/agent/sessions?limit=50',
    '/api/agent/sessions?limit=50&offset=2',
  ]);
  assert.equal(result.current.loadingMore, false);
  assert.equal(result.current.hasMore, false);
  assert.equal(result.current.error, null);
  assert.deepEqual(result.current.sessions.map(s => s.id), ['session-1', 'session-2', 'session-3']);
  assert.equal(result.current.sessions[1].title, 'Second', 'existing session entry is preserved on duplicate ID');
});

test('useAgentSessions.loadMore records error, resets loadingMore, and preserves loaded sessions on failure', async () => {
  const s1 = makeSession('session-1', 'First');
  const s2 = makeSession('session-2', 'Second');

  global.fetch = async url => {
    const requestUrl = String(url);
    if (requestUrl === '/api/agent/sessions?limit=50') {
      return okJson({ sessions: [s1, s2], has_more: true });
    }
    if (requestUrl === '/api/agent/sessions?limit=50&offset=2') {
      return new Response(JSON.stringify({ error: 'page load failed' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected fetch ${requestUrl}`);
  };

  const { result } = renderHook(() => useAgentSessions());
  await waitFor(() => assert.equal(result.current.loading, false));

  await act(() => result.current.loadMore());

  assert.equal(result.current.loadingMore, false);
  assert.equal(result.current.error, 'page load failed');
  assert.equal(result.current.hasMore, true);
  assert.deepEqual(result.current.sessions.map(s => s.id), ['session-1', 'session-2']);
});

test('useAgentSessions.refresh sets error on HTTP and network failures and clears error on a successful retry', async () => {
  const s1 = makeSession('session-1', 'Recovered');
  let attempt = 0;

  global.fetch = async url => {
    assert.equal(String(url), '/api/agent/sessions?limit=50');
    attempt += 1;
    if (attempt === 1) {
      return new Response(JSON.stringify({ error: 'backend unavailable' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (attempt === 2) {
      throw new TypeError('network down');
    }
    return okJson({ sessions: [s1], has_more: true });
  };

  const { result } = renderHook(() => useAgentSessions());
  await waitFor(() => assert.equal(result.current.loading, false));
  assert.equal(result.current.error, 'backend unavailable');
  assert.deepEqual(result.current.sessions, []);

  await act(() => result.current.refresh());
  assert.equal(result.current.error, 'network down');
  assert.deepEqual(result.current.sessions, []);

  await act(() => result.current.refresh());
  assert.equal(result.current.error, null);
  assert.equal(result.current.hasMore, true);
  assert.deepEqual(result.current.sessions.map(s => s.id), ['session-1']);
});
