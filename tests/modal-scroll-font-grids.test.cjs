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
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 1 });
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 1 });

const { cleanup, fireEvent, render, within } = require('@testing-library/react');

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

require.extensions['.ts'] = loadTypeScript;
require.extensions['.tsx'] = loadTypeScript;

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

function loadComponent(modulePath, extraMocks = {}) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(extraMocks, request)) return extraMocks[request];
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: key => key }) };
    }
    if (request === '@/components/ui/icons') {
      return new Proxy({}, { get: () => () => React.createElement('span', { 'aria-hidden': 'true' }) });
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve(modulePath);
    delete require.cache[resolved];
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

test.afterEach(() => cleanup());
test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
  delete require.extensions['.ts'];
  delete require.extensions['.tsx'];
});

test('Modal applies default viewport height cap, vertical scroll, and backdrop padding', () => {
  const Modal = loadComponent('../src/components/ui/Modal.tsx').default;
  render(
    React.createElement(
      Modal,
      { open: true, onClose: () => {}, title: 'Test Dialog' },
      React.createElement('p', null, 'Body'),
    ),
  );

  const dialog = within(document.body).getByRole('dialog');
  assert.match(dialog.className, /\bmax-h-\[calc\(100dvh-2rem\)\]/);
  assert.match(dialog.className, /\boverflow-y-auto\b/);

  const overlay = dialog.parentElement;
  assert.ok(overlay);
  assert.match(overlay.className, /\bp-4\b/);
  assert.match(overlay.className, /\boverflow-y-auto\b/);
});

test('Modal preserves viewport height cap and scroll when custom dialogClassName omits them (ConfirmModal)', () => {
  const ConfirmModal = loadComponent('../src/components/ui/ConfirmModal.tsx').default;
  render(
    React.createElement(ConfirmModal, {
      open: true,
      title: 'Discard changes',
      message: 'Are you sure?',
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );

  const dialog = within(document.body).getByRole('dialog');
  assert.match(dialog.className, /\bsurface-panel\b/);
  assert.match(dialog.className, /\bmax-h-\[calc\(100dvh-2rem\)\]/);
  assert.match(dialog.className, /\boverflow-y-auto\b/);
});

test('Modal uses explicit viewportBound and scrollable props instead of parsing dialogClassName', () => {
  const Modal = loadComponent('../src/components/ui/Modal.tsx').default;

  const { unmount } = render(
    React.createElement(
      Modal,
      {
        open: true,
        onClose: () => {},
        ariaLabel: 'Drawer',
        viewportBound: false,
        scrollable: false,
        dialogClassName: 'fixed right-0 top-0 flex h-full w-80 flex-col bg-surface',
      },
      React.createElement('div', null, 'Drawer'),
    ),
  );
  const drawer = within(document.body).getByRole('dialog');
  assert.doesNotMatch(drawer.className, /max-h-\[calc\(100dvh-2rem\)\]/);
  assert.doesNotMatch(drawer.className, /\boverflow-y-auto\b/);
  unmount();

  const { unmount: unmountGallery } = render(
    React.createElement(
      Modal,
      {
        open: true,
        onClose: () => {},
        ariaLabel: 'Gallery',
        scrollable: false,
        dialogClassName: 'surface-panel flex w-full max-w-3xl flex-col overflow-hidden outline-none',
      },
      React.createElement('div', null, 'Gallery'),
    ),
  );
  const gallery = within(document.body).getByRole('dialog');
  assert.match(gallery.className, /max-h-\[calc\(100dvh-2rem\)\]/);
  assert.match(gallery.className, /\boverflow-hidden\b/);
  assert.doesNotMatch(gallery.className, /\boverflow-y-auto\b/);
  unmountGallery();

  // 类名里写了 h-full 但没有显式传 viewportBound={false} 时，仍保留默认视口高度上限
  render(
    React.createElement(
      Modal,
      {
        open: true,
        onClose: () => {},
        ariaLabel: 'Unflagged full height',
        dialogClassName: 'h-full w-full',
      },
      React.createElement('div', null, 'Body'),
    ),
  );
  const unflagged = within(document.body).getByRole('dialog');
  assert.match(unflagged.className, /max-h-\[calc\(100dvh-2rem\)\]/);
  assert.match(unflagged.className, /\boverflow-y-auto\b/);
});

test('Modal default dialog keeps the purple-tinted dark surface instead of neutral zinc', () => {
  const Modal = loadComponent('../src/components/ui/Modal.tsx').default;
  render(
    React.createElement(
      Modal,
      { open: true, onClose: () => {}, title: 'Surface check' },
      React.createElement('p', null, 'Body'),
    ),
  );

  const dialog = within(document.body).getByRole('dialog');
  assert.match(dialog.className, /\bbg-surface\b/);
  assert.doesNotMatch(dialog.className, /\bzinc-900\b/);
});

test('ConversationDrawer disables container scroll and viewport cap so surface shadow is not clipped', () => {
  const { ConversationDrawer } = loadComponent('../src/components/chat/ConversationListPanels.tsx', {
    '@/lib/chat-view-utils': {
      formatDateTime: () => '',
      formatShortDate: () => '',
    },
  });
  render(
    React.createElement(ConversationDrawer, {
      open: true,
      conversations: [],
      activeConvId: null,
      onSelect: () => {},
      onClose: () => {},
    }),
  );

  const dialog = within(document.body).getByRole('dialog');
  assert.doesNotMatch(dialog.className, /\boverflow-y-auto\b/);
  assert.doesNotMatch(dialog.className, /max-h-\[calc\(100dvh-2rem\)\]/);
});

test('FONT_SIZES uses relative percentage scales and applyFontSize assigns them to html', () => {
  const { FONT_SIZES, applyFontSize } = loadComponent('../src/lib/font-stacks.ts');
  assert.deepEqual(FONT_SIZES, {
    small: '87.5%',
    medium: '100%',
    large: '112.5%',
  });

  applyFontSize('small');
  assert.equal(document.documentElement.style.fontSize, '87.5%');
  applyFontSize('medium');
  assert.equal(document.documentElement.style.fontSize, '100%');
  applyFontSize('large');
  assert.equal(document.documentElement.style.fontSize, '112.5%');
});

test('globals.css uses percentage root font-size instead of hardcoded 16px', () => {
  const css = fs.readFileSync(path.join(root, 'src/app/globals.css'), 'utf8');
  assert.doesNotMatch(css, /html\s*\{[^}]*font-size:\s*16px/);
  assert.match(css, /html\s*\{[^}]*font-size:\s*100%/);
  assert.match(css, /@supports not \(height: 100dvh\)[\s\S]*\.modal-viewport-bound[\s\S]*max-height:\s*calc\(100vh - 2rem\)/);
});

test('DisplaySettingsSection renders relative percentage scale labels instead of px', () => {
  const { DisplaySettingsSection } = loadComponent('../src/components/settings/DisplaySettingsSection.tsx');
  const fontCalls = [];
  const view = render(
    React.createElement(DisplaySettingsSection, {
      settings: {
        theme: 'light',
        language: 'en',
        font_style: 'wenkai',
        font_size: 'medium',
        render_markdown: true,
      },
      update: () => {},
      t: key => key,
      applyFontSize: size => fontCalls.push(size),
      applyFontStyle: () => {},
    }),
  );

  assert.ok(view.getByText('87.5%'));
  assert.ok(view.getByText('100%'));
  assert.ok(view.getByText('112.5%'));
  assert.equal(view.queryByText('14px'), null);
  assert.equal(view.queryByText('16px'), null);
  assert.equal(view.queryByText('18px'), null);

  fireEvent.click(view.getByText('112.5%').closest('button'));
  assert.deepEqual(fontCalls, ['large']);
});

test('TokenBreakdownModal uses mobile-first grid-cols-1 sm:grid-cols-3 for real usage summary', () => {
  const TokenBreakdownModal = loadComponent('../src/components/chat/TokenBreakdownModal.tsx', {
    '@/lib/i18n': { formatTemplate: tpl => tpl },
    '@/lib/token-counter': {
      countMessageTokens: () => 10,
      countTokens: () => 5,
    },
  }).default;

  render(
    React.createElement(TokenBreakdownModal, {
      open: true,
      onClose: () => {},
      items: [{ labelKey: 'token.systemPrompt', tokens: 100 }],
      lastRealUsage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    }),
  );

  const dialog = within(document.body).getByRole('dialog');
  assert.match(dialog.className, /max-h-\[calc\(100dvh-2rem\)\]/);
  assert.match(dialog.className, /\boverflow-y-auto\b/);

  const summaryGrid = dialog.querySelector('.grid');
  assert.ok(summaryGrid);
  assert.match(summaryGrid.className, /\bgrid-cols-1\b/);
  assert.match(summaryGrid.className, /\bsm:grid-cols-3\b/);
});
