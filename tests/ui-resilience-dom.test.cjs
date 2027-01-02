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

const { act, cleanup, fireEvent, render, within } = require('@testing-library/react');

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

function loadResilienceModules() {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: key => key }) };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const toastPath = require.resolve('../src/components/ui/Toast.tsx');
    const bootstrapToastPath = require.resolve('../src/components/ui/SettingsBootstrapToast.tsx');
    const eventsPath = require.resolve('../src/lib/settings-bootstrap-events.ts');
    const errorBoundaryPath = require.resolve('../src/components/ui/ErrorBoundary.tsx');

    for (const resolved of [toastPath, bootstrapToastPath, eventsPath, errorBoundaryPath]) {
      delete require.cache[resolved];
    }

    const { ToastProvider } = require(toastPath);
    const SettingsBootstrapToast = require(bootstrapToastPath).default;
    const {
      SETTINGS_BOOTSTRAP_FAILED_EVENT,
      notifySettingsBootstrapFailed,
    } = require(eventsPath);
    const ErrorBoundary = require(errorBoundaryPath).default;

    return {
      ToastProvider,
      SettingsBootstrapToast,
      SETTINGS_BOOTSTRAP_FAILED_EVENT,
      notifySettingsBootstrapFailed,
      ErrorBoundary,
    };
  } finally {
    Module._load = originalLoad;
  }
}

const {
  ToastProvider,
  SettingsBootstrapToast,
  SETTINGS_BOOTSTRAP_FAILED_EVENT,
  notifySettingsBootstrapFailed,
  ErrorBoundary,
} = loadResilienceModules();

function getErrorToastMessages() {
  const alertRegion = within(document.body).getByRole('alert');
  return Array.from(alertRegion.querySelectorAll('span[aria-atomic="true"]')).map(node => node.textContent);
}

function withSuppressedConsoleError(run) {
  const originalConsoleError = console.error;
  const calls = [];
  console.error = (...args) => {
    calls.push(args);
  };
  try {
    return run(calls);
  } finally {
    console.error = originalConsoleError;
  }
}

test.afterEach(() => cleanup());
test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('SettingsBootstrapToast shows one settings.loadFailed error toast after the 80ms coalescing delay', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    render(
      React.createElement(ToastProvider, null, React.createElement(SettingsBootstrapToast)),
    );

    assert.deepEqual(getErrorToastMessages(), []);

    act(() => {
      notifySettingsBootstrapFailed('i18n');
    });

    act(() => {
      t.mock.timers.tick(79);
    });
    assert.deepEqual(getErrorToastMessages(), [], 'toast must not appear before 80ms coalescing delay');

    act(() => {
      t.mock.timers.tick(1);
    });
    assert.deepEqual(getErrorToastMessages(), ['settings.loadFailed']);
  } finally {
    cleanup();
    t.mock.timers.reset();
  }
});

test('SettingsBootstrapToast coalesces rapid i18n and theme bootstrap failures into one toast', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    render(
      React.createElement(ToastProvider, null, React.createElement(SettingsBootstrapToast)),
    );

    act(() => {
      notifySettingsBootstrapFailed('i18n');
    });
    act(() => {
      t.mock.timers.tick(30);
    });
    act(() => {
      notifySettingsBootstrapFailed('theme');
    });
    act(() => {
      t.mock.timers.tick(50);
    });

    assert.deepEqual(getErrorToastMessages(), ['settings.loadFailed']);

    act(() => {
      t.mock.timers.tick(100);
    });
    assert.deepEqual(getErrorToastMessages(), ['settings.loadFailed']);
  } finally {
    cleanup();
    t.mock.timers.reset();
  }
});

test('SettingsBootstrapToast blocks duplicate toasts for later failure events in the same session', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    render(
      React.createElement(ToastProvider, null, React.createElement(SettingsBootstrapToast)),
    );

    act(() => {
      notifySettingsBootstrapFailed('i18n');
      t.mock.timers.tick(80);
    });
    assert.deepEqual(getErrorToastMessages(), ['settings.loadFailed']);

    const alertRegion = within(document.body).getByRole('alert');
    fireEvent.click(within(alertRegion).getByRole('button', { name: 'common.close' }));
    assert.deepEqual(getErrorToastMessages(), []);

    act(() => {
      notifySettingsBootstrapFailed('theme');
      notifySettingsBootstrapFailed('i18n');
      t.mock.timers.tick(200);
    });
    assert.deepEqual(getErrorToastMessages(), [], 'shownThisSessionRef must block repeat toasts in the same session');
  } finally {
    cleanup();
    t.mock.timers.reset();
  }
});

test('SettingsBootstrapToast cancels pending coalesce timer and removes window listener on unmount', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const addedListeners = [];
  const removedListeners = [];
  const originalAddEventListener = window.addEventListener.bind(window);
  const originalRemoveEventListener = window.removeEventListener.bind(window);

  window.addEventListener = (type, listener, options) => {
    if (type === SETTINGS_BOOTSTRAP_FAILED_EVENT) {
      addedListeners.push(listener);
    }
    return originalAddEventListener(type, listener, options);
  };
  window.removeEventListener = (type, listener, options) => {
    if (type === SETTINGS_BOOTSTRAP_FAILED_EVENT) {
      removedListeners.push(listener);
    }
    return originalRemoveEventListener(type, listener, options);
  };

  try {
    function Harness({ mounted }) {
      return React.createElement(
        ToastProvider,
        null,
        mounted ? React.createElement(SettingsBootstrapToast) : null,
      );
    }

    const view = render(React.createElement(Harness, { mounted: true }));
    assert.equal(addedListeners.length, 1);

    act(() => {
      notifySettingsBootstrapFailed('i18n');
      t.mock.timers.tick(40);
    });
    assert.deepEqual(getErrorToastMessages(), []);

    view.rerender(React.createElement(Harness, { mounted: false }));
    assert.equal(removedListeners.length, 1);
    assert.equal(removedListeners[0], addedListeners[0]);

    act(() => {
      t.mock.timers.tick(100);
    });
    assert.deepEqual(getErrorToastMessages(), [], 'pending coalesce timer must be cancelled on unmount');

    act(() => {
      notifySettingsBootstrapFailed('theme');
      t.mock.timers.tick(100);
    });
    assert.deepEqual(getErrorToastMessages(), [], 'removed window listener must ignore subsequent events');
  } finally {
    window.addEventListener = originalAddEventListener;
    window.removeEventListener = originalRemoveEventListener;
    cleanup();
    t.mock.timers.reset();
  }
});

test('ErrorBoundary renders DefaultFallback with thrown error message and logs componentDidCatch', () => {
  function ThrowingChild() {
    throw new Error('render explosion');
  }

  withSuppressedConsoleError(consoleCalls => {
    const view = render(
      React.createElement(ErrorBoundary, null, React.createElement(ThrowingChild)),
    );

    assert.ok(within(view.container).getByRole('heading', { name: 'errorBoundary.title' }));
    assert.ok(within(view.container).getByText('errorBoundary.body'));
    assert.ok(within(view.container).getByText('render explosion'));
    assert.ok(within(view.container).getByRole('button', { name: 'errorBoundary.recover' }));
    assert.ok(within(view.container).getByRole('button', { name: 'errorBoundary.reload' }));
    assert.ok(
      consoleCalls.some(args => args[0] === '[ErrorBoundary] 渲染崩溃：'),
      'componentDidCatch should log the boundary crash prefix',
    );
  });
});

test('ErrorBoundary renders errorBoundary.unknown when the thrown error message is empty', () => {
  function EmptyMessageCrash() {
    throw new Error('');
  }

  withSuppressedConsoleError(() => {
    const view = render(
      React.createElement(ErrorBoundary, null, React.createElement(EmptyMessageCrash)),
    );

    assert.ok(within(view.container).getByRole('heading', { name: 'errorBoundary.title' }));
    assert.ok(within(view.container).getByText('errorBoundary.body'));
    assert.ok(within(view.container).getByText('errorBoundary.unknown'));
  });
});

test('ErrorBoundary recovers and re-renders healthy child content when clicking recover', () => {
  let shouldThrow = true;
  function FlakyChild() {
    if (shouldThrow) {
      throw new Error('transient crash');
    }
    return React.createElement('div', { 'data-testid': 'healthy-child' }, 'Recovered content');
  }

  withSuppressedConsoleError(() => {
    const view = render(
      React.createElement(ErrorBoundary, null, React.createElement(FlakyChild)),
    );

    assert.ok(within(view.container).getByText('transient crash'));

    shouldThrow = false;
    fireEvent.click(within(view.container).getByRole('button', { name: 'errorBoundary.recover' }));

    assert.equal(within(view.container).getByTestId('healthy-child').textContent, 'Recovered content');
    assert.equal(within(view.container).queryByRole('heading', { name: 'errorBoundary.title' }), null);
  });
});

test('ErrorBoundary invokes window.location.reload when clicking reload', () => {
  function CrashingChild() {
    throw new Error('fatal crash');
  }

  withSuppressedConsoleError(() => {
    const view = render(
      React.createElement(ErrorBoundary, null, React.createElement(CrashingChild)),
    );

    let reloadCalls = 0;
    const originalWindow = global.window;
    const fakeLocation = {
      reload() {
        reloadCalls += 1;
      },
    };
    const proxyWindow = new Proxy(originalWindow, {
      get(target, prop) {
        if (prop === 'location') return fakeLocation;
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    Object.defineProperty(global, 'window', {
      configurable: true,
      writable: true,
      value: proxyWindow,
    });
    try {
      fireEvent.click(within(view.container).getByRole('button', { name: 'errorBoundary.reload' }));
    } finally {
      Object.defineProperty(global, 'window', {
        configurable: true,
        writable: true,
        value: originalWindow,
      });
    }

    assert.equal(reloadCalls, 1);
  });
});

test('ErrorBoundary renders custom fallback prop instead of DefaultFallback', () => {
  function CrashingChild() {
    throw new Error('custom fallback crash');
  }

  withSuppressedConsoleError(() => {
    const view = render(
      React.createElement(
        ErrorBoundary,
        { fallback: React.createElement('div', { 'data-testid': 'custom-fallback' }, 'Custom fallback UI') },
        React.createElement(CrashingChild),
      ),
    );

    assert.equal(within(view.container).getByTestId('custom-fallback').textContent, 'Custom fallback UI');
    assert.equal(within(view.container).queryByRole('heading', { name: 'errorBoundary.title' }), null);
  });
});
