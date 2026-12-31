const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const React = require('react');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

const originalResolve = Module._resolveFilename;
const previousTs = require.extensions['.ts'];
const previousTsx = require.extensions['.tsx'];
require('./helpers/register-ts-loader.cjs').registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
const { act, cleanup, fireEvent, render, renderHook } = require('@testing-library/react');

const { useMemoryIndexPanel } = require('../src/hooks/settings/useMemoryIndexPanel.ts');
const { MemoryIndexPanel } = require('../src/components/settings/memory/MemoryIndexPanel.tsx');

const originalFetch = global.fetch;

const TEMPLATE_KEYS = {
  'settings.memoryIndexCurrentTarget': 'target:{model}:{dimension}',
  'settings.memoryIndexOtherTargetHint': 'other:{count}:rows:{rows}',
  'settings.memoryIndexProcessingBlocked': 'blocked:{reason}',
  'settings.memoryIndexClearOtherSuccess': 'cleared:{count}',
};

const t = key => TEMPLATE_KEYS[key] ?? key;

function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function installFakeIntervals() {
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  let nextId = 1;
  const activeIntervals = new Map();
  const created = [];
  const cleared = [];

  global.setInterval = (fn, delay) => {
    const id = nextId++;
    const entry = { id, fn, delay };
    activeIntervals.set(id, entry);
    created.push(entry);
    return id;
  };

  global.clearInterval = id => {
    cleared.push(id);
    activeIntervals.delete(id);
  };

  return {
    activeIntervals,
    created,
    cleared,
    restore() {
      global.setInterval = originalSetInterval;
      global.clearInterval = originalClearInterval;
    },
  };
}

test.afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
});

test.after(async () => {
  global.fetch = originalFetch;
  Module._resolveFilename = originalResolve;
  if (previousTs) require.extensions['.ts'] = previousTs;
  else delete require.extensions['.ts'];
  if (previousTsx) require.extensions['.tsx'] = previousTsx;
  else delete require.extensions['.tsx'];
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('useMemoryIndexPanel loads status, derives activeTasks and blockedReason, and handles silent or failed loads', async () => {
  const deferredFirst = createDeferred();
  const responses = [
    () => deferredFirst.promise,
    () => Promise.resolve(jsonResponse({
      indexed: 12,
      total: 20,
      failed: 1,
      queued: 4,
      processing: 2,
      processing_blocked_reason: 'embedding_model_missing',
    })),
    () => Promise.resolve(new Response('status unavailable', { status: 500 })),
  ];
  let fetchCount = 0;
  global.fetch = async url => {
    assert.equal(url, '/api/memory-index');
    const handler = responses[fetchCount++];
    assert.ok(handler, 'unexpected extra fetch');
    return handler();
  };

  const toasts = [];
  const { result } = renderHook(() => useMemoryIndexPanel({
    active: false,
    t,
    showToast: (...args) => toasts.push(args),
  }));

  let firstLoad;
  act(() => {
    firstLoad = result.current.loadMemoryIndexStatus();
  });
  assert.equal(result.current.loading, true);

  await act(async () => {
    deferredFirst.resolve(jsonResponse({
      indexed: 5,
      total: 10,
      failed: 0,
      pending: 3,
      queued: 99,
      processing: 1,
    }));
    await firstLoad;
  });

  assert.equal(result.current.loading, false);
  assert.equal(result.current.error, null);
  assert.equal(result.current.activeTasks, 4, 'pending takes precedence over queued');
  assert.equal(result.current.blockedReason, null);

  await act(async () => {
    await result.current.loadMemoryIndexStatus({ silent: true });
  });
  assert.equal(result.current.loading, false);
  assert.equal(result.current.activeTasks, 6, 'falls back to queued when pending is omitted');
  assert.equal(result.current.blockedReason, 'settings.memoryIndexBlocked.embedding_model_missing');

  await act(async () => {
    await result.current.loadMemoryIndexStatus();
  });
  assert.equal(result.current.loading, false);
  assert.match(result.current.error, /500|status unavailable/);
  assert.equal(toasts.length, 0);
});

test('useMemoryIndexPanel executes all six POST actions with expected payloads, toasts, and status reloads', async () => {
  const requests = [];
  global.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, headers: init.headers, body });
    if (method === 'POST') {
      if (body.action === 'clear_other_targets') {
        return jsonResponse({ ok: true, cleared_embeddings: 7 });
      }
      return jsonResponse({ ok: true, queued: 2 });
    }
    return jsonResponse({ indexed: 8, total: 10, failed: 0, queued: 0, processing: 0 });
  };

  const toasts = [];
  const { result } = renderHook(() => useMemoryIndexPanel({
    active: false,
    t,
    showToast: (message, type) => toasts.push({ message, type }),
  }));

  const actions = [
    {
      call: () => result.current.handleRebuildMemoryIndex(),
      action: 'rebuild',
      toast: 'settings.memoryIndexRebuildQueued',
    },
    {
      call: () => result.current.handleRetryFailedMemoryIndex(),
      action: 'retry_failed',
      toast: 'settings.memoryIndexRetryFailedQueued',
    },
    {
      call: () => result.current.handleIndexUnindexedMemoryIndex(),
      action: 'index_unindexed',
      toast: 'settings.memoryIndexIndexUnindexedQueued',
    },
    {
      call: () => result.current.handleClearMemoryIndex(),
      action: 'clear_index',
      toast: 'settings.memoryIndexClearSuccess',
    },
    {
      call: () => result.current.handleClearOtherTargetMemoryIndex(),
      action: 'clear_other_targets',
      toast: 'cleared:7',
    },
    {
      call: () => result.current.handleStopCurrentMemoryTask(),
      action: 'stop_current',
      toast: 'settings.memoryIndexStopCurrentSuccess',
    },
  ];

  for (const spec of actions) {
    requests.length = 0;
    toasts.length = 0;

    await act(async () => {
      await spec.call();
    });

    assert.equal(requests.length, 2, `${spec.action} should POST and then reload GET status`);
    assert.equal(requests[0].url, '/api/memory-index');
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].headers['Content-Type'], 'application/json');
    assert.deepEqual(requests[0].body, { action: spec.action });
    assert.equal(requests[1].url, '/api/memory-index');
    assert.equal(requests[1].method, 'GET');
    assert.deepEqual(toasts, [{ message: spec.toast, type: 'success' }]);
  }

  assert.equal(result.current.rebuilding, false);
  assert.equal(result.current.retrying, false);
  assert.equal(result.current.indexingUnindexed, false);
  assert.equal(result.current.clearing, false);
  assert.equal(result.current.clearingOther, false);
  assert.equal(result.current.stopping, false);
});

test('useMemoryIndexPanel reports processing_blocked_reason and HTTP errors for all six actions', async () => {
  const blockedActions = [
    {
      call: hook => hook.handleRebuildMemoryIndex(),
      reason: 'embedding_disabled',
    },
    {
      call: hook => hook.handleRetryFailedMemoryIndex(),
      reason: 'embedding_api_base_missing',
    },
    {
      call: hook => hook.handleIndexUnindexedMemoryIndex(),
      reason: 'external_memory_payloads_disabled',
    },
  ];

  const toasts = [];
  const { result } = renderHook(() => useMemoryIndexPanel({
    active: false,
    t,
    showToast: (message, type) => toasts.push({ message, type }),
  }));

  for (const spec of blockedActions) {
    toasts.length = 0;
    const deferredReload = createDeferred();
    global.fetch = async (_url, init = {}) => {
      if (init.method === 'POST') {
        return jsonResponse({ ok: true, processing_blocked_reason: spec.reason });
      }
      return deferredReload.promise;
    };

    let pendingAction;
    act(() => {
      pendingAction = spec.call(result.current);
    });
    // Wait for POST microtask to finish before GET resolves so we can inspect the blocked error banner
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const expectedMessage = `blocked:settings.memoryIndexBlocked.${spec.reason}`;
    assert.deepEqual(toasts, [{ message: expectedMessage, type: 'error' }]);

    await act(async () => {
      deferredReload.resolve(jsonResponse({
        indexed: 0,
        total: 3,
        failed: 0,
        queued: 3,
        processing: 0,
        processing_blocked_reason: spec.reason,
      }));
      await pendingAction;
    });
    assert.equal(result.current.blockedReason, `settings.memoryIndexBlocked.${spec.reason}`);
  }

  const failingActions = [
    { call: hook => hook.handleRebuildMemoryIndex(), prefix: 'settings.memoryIndexRebuildFailed' },
    { call: hook => hook.handleRetryFailedMemoryIndex(), prefix: 'settings.memoryIndexRetryFailedError' },
    { call: hook => hook.handleIndexUnindexedMemoryIndex(), prefix: 'settings.memoryIndexIndexUnindexedFailed' },
    { call: hook => hook.handleClearMemoryIndex(), prefix: 'settings.memoryIndexClearFailed' },
    { call: hook => hook.handleClearOtherTargetMemoryIndex(), prefix: 'settings.memoryIndexClearOtherFailed' },
    { call: hook => hook.handleStopCurrentMemoryTask(), prefix: 'settings.memoryIndexStopCurrentFailed' },
  ];

  global.fetch = async () => jsonResponse({ error: 'boom' }, { status: 500 });

  for (const spec of failingActions) {
    toasts.length = 0;
    await act(async () => {
      await spec.call(result.current);
    });
    assert.equal(result.current.error, 'boom');
    assert.deepEqual(toasts, [{ message: `${spec.prefix}: boom`, type: 'error' }]);
  }
});

test('useMemoryIndexPanel manages 2000ms polling only when active with pending work and cleans up on idle or unmount', async () => {
  const timers = installFakeIntervals();
  let getCalls = 0;
  let nextStatus = { indexed: 2, total: 5, failed: 0, queued: 3, processing: 0 };

  global.fetch = async () => {
    getCalls += 1;
    return jsonResponse(nextStatus);
  };

  try {
    const { result, rerender, unmount } = renderHook(
      ({ active }) => useMemoryIndexPanel({ active, t, showToast: () => {} }),
      { initialProps: { active: false } },
    );

    await act(async () => {
      await result.current.loadMemoryIndexStatus();
    });
    assert.equal(getCalls, 1);
    assert.equal(timers.created.length, 0, 'inactive panel must not start polling even when queued > 0');

    rerender({ active: true });
    assert.equal(timers.created.length, 1);
    assert.equal(timers.created[0].delay, 2000);
    assert.equal(timers.activeIntervals.size, 1);

    // Tick once while still processing
    nextStatus = { indexed: 4, total: 5, failed: 0, queued: 0, processing: 1 };
    await act(async () => {
      timers.created[0].fn();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(getCalls, 2);
    assert.equal(result.current.loading, false, 'polling reloads silently without toggling loading');
    assert.equal(timers.activeIntervals.size, 1);

    // Tick again and transition to idle
    nextStatus = { indexed: 5, total: 5, failed: 0, queued: 0, processing: 0 };
    await act(async () => {
      timers.created[0].fn();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(getCalls, 3);
    assert.equal(timers.activeIntervals.size, 0, 'polling clears when queue and processing reach 0');
    assert.deepEqual(timers.cleared, [timers.created[0].id]);

    // Restart polling with active work and verify unmount clears interval
    nextStatus = { indexed: 1, total: 5, failed: 0, queued: 0, processing: 2 };
    await act(async () => {
      await result.current.loadMemoryIndexStatus();
    });
    assert.equal(timers.created.length, 2);
    assert.equal(timers.activeIntervals.size, 1);

    unmount();
    assert.equal(timers.activeIntervals.size, 0, 'unmounting clears active polling interval');
    assert.deepEqual(timers.cleared, [timers.created[0].id, timers.created[1].id]);
  } finally {
    timers.restore();
  }
});

test('MemoryIndexPanel enforces button disabled guards, fires click callbacks, and renders spinners and alert banners', () => {
  const calls = [];
  const makeProps = (overrides = {}) => ({
    t,
    status: {
      indexed: 10,
      total: 15,
      failed: 2,
      queued: 1,
      processing: 1,
      embedding_rows: 14,
      other_target_ready: 3,
      target_model: 'text-embedding-3-small',
      target_dimension: 1536,
      latest_error: null,
    },
    loading: false,
    rebuilding: false,
    retrying: false,
    indexingUnindexed: false,
    clearing: false,
    clearingOther: false,
    stopping: false,
    error: null,
    activeTasks: 2,
    blockedReason: null,
    embeddingModel: 'text-embedding-3-small',
    onRetryFailed: () => calls.push('retry'),
    onRebuild: () => calls.push('rebuild'),
    onIndexUnindexed: () => calls.push('index_unindexed'),
    onClear: () => calls.push('clear'),
    onClearOtherTargets: () => calls.push('clear_other'),
    onStopCurrent: () => calls.push('stop'),
    ...overrides,
  });

  const view = render(React.createElement(MemoryIndexPanel, makeProps()));

  // Target label & metric cards
  assert.ok(view.getByText('target:text-embedding-3-small:1536'));
  assert.ok(view.getByText('other:3:rows:14'));
  assert.ok(view.queryByText(/common\.loadFailed/) === null);
  assert.ok(view.queryByText(/blocked:/) === null);
  assert.ok(view.queryByText(/settings\.memoryIndexLatestError/) === null);

  // All 6 buttons enabled and wired
  const buttonSpecs = [
    ['settings.memoryIndexRetryFailed', 'retry'],
    ['settings.memoryIndexRebuild', 'rebuild'],
    ['settings.memoryIndexIndexUnindexed', 'index_unindexed'],
    ['settings.memoryIndexClearOther', 'clear_other'],
    ['settings.memoryIndexClear', 'clear'],
    ['settings.memoryIndexStopCurrent', 'stop'],
  ];
  for (const [label, expected] of buttonSpecs) {
    const btn = view.getByRole('button', { name: label });
    assert.equal(btn.disabled, false, `${label} should be enabled`);
    fireEvent.click(btn);
    assert.equal(calls.at(-1), expected);
  }

  // Empty-state disabled guards
  view.rerender(React.createElement(MemoryIndexPanel, makeProps({
    status: {
      indexed: 0,
      total: 0,
      failed: 0,
      queued: 0,
      processing: 0,
      embedding_rows: 0,
      other_target_ready: 0,
      target_model: null,
      target_dimension: null,
      latest_error: 'timeout from provider',
    },
    activeTasks: 0,
    embeddingModel: '   ',
    error: 'network down',
    blockedReason: 'Embedding disabled',
  })));

  assert.equal(view.getByRole('button', { name: 'settings.memoryIndexRetryFailed' }).disabled, true);
  assert.equal(view.getByRole('button', { name: 'settings.memoryIndexRebuild' }).disabled, false);
  assert.equal(view.getByRole('button', { name: 'settings.memoryIndexIndexUnindexed' }).disabled, true);
  assert.equal(view.getByRole('button', { name: 'settings.memoryIndexClearOther' }).disabled, true);
  assert.equal(view.getByRole('button', { name: 'settings.memoryIndexClear' }).disabled, true);
  assert.equal(view.getByRole('button', { name: 'settings.memoryIndexStopCurrent' }).disabled, true);

  assert.ok(view.getByText('common.loadFailed: network down'));
  assert.ok(view.getByText('blocked:Embedding disabled'));
  assert.ok(view.getByText('settings.memoryIndexLatestError: timeout from provider'));
  assert.ok(view.queryByText(/other:/) === null);

  // Loading state displays '...' in all 6 metric cards and disables every button
  view.rerender(React.createElement(MemoryIndexPanel, makeProps({ loading: true })));
  assert.equal(view.getAllByText('...').length, 6);
  for (const btn of view.getAllByRole('button')) {
    assert.equal(btn.disabled, true);
  }

  // Each action busy flag renders a spinner, active label, and disables all buttons
  const busyStates = [
    ['retrying', 'settings.memoryIndexRetrying'],
    ['rebuilding', 'settings.memoryIndexRebuilding'],
    ['indexingUnindexed', 'settings.memoryIndexIndexingUnindexed'],
    ['clearingOther', 'settings.memoryIndexClearingOther'],
    ['clearing', 'settings.memoryIndexClearing'],
    ['stopping', 'settings.memoryIndexStopping'],
  ];
  for (const [prop, activeLabel] of busyStates) {
    view.rerender(React.createElement(MemoryIndexPanel, makeProps({ [prop]: true })));
    const activeButton = view.getByRole('button', { name: activeLabel });
    assert.ok(activeButton.querySelector('.spinner-sm'), `${prop} should render spinner-sm`);
    for (const btn of view.getAllByRole('button')) {
      assert.equal(btn.disabled, true, `all buttons must be disabled while ${prop} is true`);
    }
  }
});
