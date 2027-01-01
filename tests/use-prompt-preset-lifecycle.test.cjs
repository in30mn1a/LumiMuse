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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

test.afterEach(() => {
  cleanup();
});

test.after(async () => {
  Module._resolveFilename = originalResolveFilename;
  delete require.extensions['.ts'];
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('usePromptPresetLifecycle enforces a synchronous single-flight action lock', async () => {
  const { usePromptPresetLifecycle } = require('../src/hooks/settings/usePromptPresetLifecycle.ts');
  const loaded = [];
  const loadData = async () => 'ready';

  const { result } = renderHook(() => usePromptPresetLifecycle({
    t: key => key,
    showToast() {},
    loadData,
    onLoaded: data => loaded.push(data),
  }));

  await waitFor(() => assert.equal(result.current.loading, false));
  assert.deepEqual(loaded, ['ready']);
  assert.equal(result.current.pendingAction, null);
  assert.equal(result.current.pendingActionRef.current, null);

  let firstStarted;
  let secondStarted;
  act(() => {
    firstStarted = result.current.beginAction('save:1');
    // 同步检查必须在 React 状态提交前立即生效，阻止双击重入。
    assert.equal(result.current.pendingActionRef.current, 'save:1');
    secondStarted = result.current.beginAction('delete:1');
  });

  assert.equal(firstStarted, true);
  assert.equal(secondStarted, false);
  assert.equal(result.current.pendingAction, 'save:1');
  assert.equal(result.current.pendingActionRef.current, 'save:1');

  act(() => {
    result.current.finishAction();
    assert.equal(result.current.pendingActionRef.current, null);
  });

  assert.equal(result.current.pendingAction, null);
  let thirdStarted;
  act(() => {
    thirdStarted = result.current.beginAction('delete:1');
  });
  assert.equal(thirdStarted, true);
  assert.equal(result.current.pendingAction, 'delete:1');
});

test('usePromptPresetLifecycle aborts superseded loads and ignores stale responses', async () => {
  const { usePromptPresetLifecycle } = require('../src/hooks/settings/usePromptPresetLifecycle.ts');
  const firstRequest = deferred();
  const secondRequest = deferred();
  const signals = [];
  const loaded = [];
  const toasts = [];
  let calls = 0;

  const loadData = signal => {
    signals.push(signal);
    calls += 1;
    return calls === 1 ? firstRequest.promise : secondRequest.promise;
  };

  const { result } = renderHook(() => usePromptPresetLifecycle({
    t: key => key,
    showToast: (...args) => toasts.push(args),
    loadData,
    onLoaded: data => loaded.push(data),
  }));

  await waitFor(() => assert.equal(signals.length, 1));
  assert.equal(signals[0].aborted, false);
  assert.equal(result.current.loading, true);

  let reloadPromise;
  act(() => {
    reloadPromise = result.current.load();
  });

  assert.equal(signals.length, 2);
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, false);

  await act(async () => {
    secondRequest.resolve('fresh');
    await reloadPromise;
  });

  assert.deepEqual(loaded, ['fresh']);
  assert.equal(result.current.loading, false);
  assert.equal(result.current.loadError, null);

  await act(async () => {
    firstRequest.resolve('stale');
    await firstRequest.promise;
  });

  assert.deepEqual(loaded, ['fresh']);
  assert.equal(toasts.length, 0);
});

test('usePromptPresetLifecycle aborts active requests on unmount and suppresses late callbacks', async () => {
  const { usePromptPresetLifecycle } = require('../src/hooks/settings/usePromptPresetLifecycle.ts');
  const request = deferred();
  let capturedSignal = null;
  const loaded = [];
  const toasts = [];

  const loadData = signal => {
    capturedSignal = signal;
    return request.promise;
  };

  const { unmount } = renderHook(() => usePromptPresetLifecycle({
    t: key => key,
    showToast: (...args) => toasts.push(args),
    loadData,
    onLoaded: data => loaded.push(data),
  }));

  await waitFor(() => assert.ok(capturedSignal));
  assert.equal(capturedSignal.aborted, false);

  unmount();
  assert.equal(capturedSignal.aborted, true);

  await act(async () => {
    request.resolve('after-unmount');
    await request.promise;
  });

  assert.deepEqual(loaded, []);
  assert.deepEqual(toasts, []);
});

test('usePromptPresetLifecycle reports errors with latest t and showToast without re-fetching on callback updates', async () => {
  const { usePromptPresetLifecycle } = require('../src/hooks/settings/usePromptPresetLifecycle.ts');
  let shouldFail = false;
  let loadCalls = 0;
  const loaded = [];
  const loadData = async () => {
    loadCalls += 1;
    if (shouldFail) throw new Error('HTTP 503');
    return `ok-${loadCalls}`;
  };

  const firstToasts = [];
  const secondToasts = [];
  const { result, rerender } = renderHook(
    ({ translate, showToast }) => usePromptPresetLifecycle({
      t: translate,
      showToast,
      loadData,
      onLoaded: data => loaded.push(data),
    }),
    {
      initialProps: {
        translate: key => `v1:${key}`,
        showToast: (...args) => firstToasts.push(args),
      },
    },
  );

  await waitFor(() => assert.equal(result.current.loading, false));
  assert.equal(loadCalls, 1);
  assert.deepEqual(loaded, ['ok-1']);

  rerender({
    translate: key => `v2:${key}`,
    showToast: (...args) => secondToasts.push(args),
  });
  await act(async () => {});
  assert.equal(loadCalls, 1, 'updating t/showToast must not trigger a reload');

  shouldFail = true;
  await act(async () => {
    await result.current.load();
  });

  assert.equal(result.current.loadError, 'HTTP 503');
  assert.equal(result.current.loading, false);
  assert.deepEqual(firstToasts, []);
  assert.deepEqual(secondToasts, [['v2:preset.loadError: HTTP 503', 'error']]);

  shouldFail = false;
  await act(async () => {
    await result.current.load();
  });
  assert.equal(result.current.loadError, null);
  assert.deepEqual(loaded, ['ok-1', 'ok-3']);
});

test('usePromptPresetLifecycle honors resetLoadingOnChange on loadData changes while keeping manual reloads non-flashing', async () => {
  const { usePromptPresetLifecycle } = require('../src/hooks/settings/usePromptPresetLifecycle.ts');
  const requests = new Map();
  const makeLoader = id => {
    const loader = async () => {
      const req = deferred();
      requests.set(id, req);
      return req.promise;
    };
    return loader;
  };

  const loaderA = makeLoader('a');
  const loaderB = makeLoader('b');
  const loaded = [];

  const { result, rerender } = renderHook(
    ({ loadData, resetLoadingOnChange }) => usePromptPresetLifecycle({
      t: key => key,
      showToast() {},
      loadData,
      onLoaded: data => loaded.push(data),
      resetLoadingOnChange,
    }),
    {
      initialProps: {
        loadData: loaderA,
        resetLoadingOnChange: true,
      },
    },
  );

  await waitFor(() => assert.ok(requests.has('a')));
  assert.equal(result.current.loading, true);

  await act(async () => {
    requests.get('a').resolve('data-a');
    await requests.get('a').promise;
  });
  await waitFor(() => assert.equal(result.current.loading, false));
  assert.deepEqual(loaded, ['data-a']);

  // 手动重新加载不能把 loading 闪回 true
  let manualReload;
  act(() => {
    manualReload = result.current.load();
  });
  assert.equal(result.current.loading, false);
  await act(async () => {
    requests.get('a').resolve('data-a-2');
    await manualReload;
  });
  assert.equal(result.current.loading, false);
  assert.deepEqual(loaded, ['data-a', 'data-a-2']);

  // loadData 变化（例如路由 id 切换）且 resetLoadingOnChange=true 时，应把 loading 重置为 true
  rerender({ loadData: loaderB, resetLoadingOnChange: true });
  await waitFor(() => assert.ok(requests.has('b')));
  assert.equal(result.current.loading, true);

  await act(async () => {
    requests.get('b').resolve('data-b');
    await requests.get('b').promise;
  });
  await waitFor(() => assert.equal(result.current.loading, false));
  assert.deepEqual(loaded, ['data-a', 'data-a-2', 'data-b']);

  // resetLoadingOnChange 为 false 时，loadData 变化不会把 loading 重置为 true
  const loaderC = makeLoader('c');
  rerender({ loadData: loaderC, resetLoadingOnChange: false });
  await waitFor(() => assert.ok(requests.has('c')));
  assert.equal(result.current.loading, false);

  await act(async () => {
    requests.get('c').resolve('data-c');
    await requests.get('c').promise;
  });
  await waitFor(() => assert.deepEqual(loaded, ['data-a', 'data-a-2', 'data-b', 'data-c']));
  assert.equal(result.current.loading, false);
});
