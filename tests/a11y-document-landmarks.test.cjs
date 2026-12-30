const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
require('./helpers/register-ts-loader.cjs').registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

const restoreDom = installDomTestEnvironment();
const prevLocalStorage = Object.getOwnPropertyDescriptor(global, 'localStorage');
const prevCustomEvent = Object.getOwnPropertyDescriptor(global, 'CustomEvent');
Object.defineProperty(global, 'localStorage', { configurable: true, writable: true, value: window.localStorage });
Object.defineProperty(global, 'CustomEvent', { configurable: true, writable: true, value: window.CustomEvent });
global.IS_REACT_ACT_ENVIRONMENT = true;

const { act, cleanup, fireEvent, render, waitFor } = require('@testing-library/react');
const { I18nProvider, useTranslation } = require('../src/lib/i18n-context.tsx');
const { formatDocumentTitle, useDocumentTitle } = require('../src/lib/use-document-title.ts');
const SkipLink = require('../src/components/ui/SkipLink.tsx').default;

const root = path.resolve(__dirname, '..');

function readProjectFile(relPath) {
  return fs.readFileSync(path.join(root, relPath), 'utf8');
}

test.afterEach(() => {
  cleanup();
  window.localStorage.clear();
  document.documentElement.lang = 'zh';
  document.title = 'LumiMuse';
});

test.after(() => {
  delete global.IS_REACT_ACT_ENVIRONMENT;
  if (prevLocalStorage) Object.defineProperty(global, 'localStorage', prevLocalStorage);
  else delete global.localStorage;
  if (prevCustomEvent) Object.defineProperty(global, 'CustomEvent', prevCustomEvent);
  else delete global.CustomEvent;
  restoreDom();
});

test('formatDocumentTitle formats static and dynamic route titles consistently', () => {
  assert.equal(formatDocumentTitle('Settings'), 'Settings - LumiMuse');
  assert.equal(formatDocumentTitle('设置'), '设置 - LumiMuse');
  assert.equal(formatDocumentTitle('Edit character', 'Aria'), 'Aria - Edit character - LumiMuse');
  assert.equal(formatDocumentTitle('编辑角色', '  '), '编辑角色 - LumiMuse');
  assert.equal(formatDocumentTitle('  ', 'Aria'), 'Aria - LumiMuse');
  assert.equal(formatDocumentTitle('  ', null), 'LumiMuse');
});

test('I18nProvider syncs documentElement.lang, localStorage, document.title, and SkipLink across language switches', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ language: 'en' }),
  });

  function Harness({ entityName }) {
    const { lang, setLang } = useTranslation();
    useDocumentTitle('title.settings', entityName);
    return React.createElement(
      React.Fragment,
      null,
      React.createElement(SkipLink),
      React.createElement('main', { id: 'main-content', tabIndex: -1 }, `lang:${lang}`),
      React.createElement('button', { type: 'button', onClick: () => setLang('zh') }, 'to-zh'),
      React.createElement('button', { type: 'button', onClick: () => setLang('en') }, 'to-en'),
    );
  }

  try {
    const view = render(
      React.createElement(I18nProvider, null, React.createElement(Harness, { entityName: null })),
    );

    await waitFor(() => {
      assert.equal(document.documentElement.lang, 'en');
      assert.equal(window.localStorage.getItem('lumimuse_lang'), 'en');
      assert.equal(document.title, 'Settings - LumiMuse');
    });

    const skipLink = view.getByRole('link', { name: 'Skip to main content' });
    assert.equal(skipLink.getAttribute('href'), '#main-content');
    assert.match(skipLink.className, /\bsr-only\b/);
    assert.match(skipLink.className, /\bfocus:not-sr-only\b/);

    fireEvent.click(skipLink);
    assert.equal(document.activeElement, document.getElementById('main-content'));

    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: 'to-zh' }));
    });
    assert.equal(document.documentElement.lang, 'zh');
    assert.equal(window.localStorage.getItem('lumimuse_lang'), 'zh');
    assert.equal(document.title, '设置 - LumiMuse');
    assert.ok(view.getByRole('link', { name: '跳到主要内容' }));

    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: 'to-en' }));
    });
    assert.equal(document.documentElement.lang, 'en');
    assert.equal(window.localStorage.getItem('lumimuse_lang'), 'en');
    assert.equal(document.title, 'Settings - LumiMuse');
  } finally {
    global.fetch = originalFetch;
  }
});

test('I18nProvider preserves stored localStorage language when /api/settings fails', async () => {
  const originalFetch = global.fetch;
  const originalWarn = console.warn;
  window.localStorage.setItem('lumimuse_lang', 'en');
  global.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
  console.warn = () => {};

  function Harness() {
    useDocumentTitle('title.login');
    return React.createElement(SkipLink);
  }

  try {
    const view = render(React.createElement(I18nProvider, null, React.createElement(Harness)));

    await waitFor(() => {
      assert.equal(document.documentElement.lang, 'en');
      assert.equal(document.title, 'Sign in - LumiMuse');
      assert.ok(view.getByRole('link', { name: 'Skip to main content' }));
    });
  } finally {
    global.fetch = originalFetch;
    console.warn = originalWarn;
  }
});

test('layout.tsx bootstraps lumimuse_lang before hydration and mounts SkipLink inside I18nProvider', () => {
  const source = readProjectFile('src/app/layout.tsx');
  assert.match(source, /localStorage\.getItem\('lumimuse_lang'\)/);
  assert.match(source, /document\.documentElement\.lang=l/);
  assert.match(source, /<I18nProvider>\s*<SkipLink \/>/);
});

test('global-error.tsx includes a descriptive title and focusable main-content landmark', () => {
  const source = readProjectFile('src/app/global-error.tsx');
  assert.match(source, /<head>\s*<title>应用遇到错误 - LumiMuse<\/title>\s*<\/head>/);
  assert.match(source, /<main id="main-content" tabIndex=\{-1\}/);
});

test('all eight app routes wire useDocumentTitle and a focusable #main-content landmark', () => {
  const routes = [
    'src/app/page.tsx',
    'src/app/agent/page.tsx',
    'src/app/characters/[id]/page.tsx',
    'src/app/memories/page.tsx',
    'src/app/settings/page.tsx',
    'src/app/login/page.tsx',
    'src/app/settings/prompt-presets/page.tsx',
    'src/app/settings/prompt-presets/[id]/page.tsx',
  ];

  for (const route of routes) {
    const source = readProjectFile(route);
    assert.match(source, /useDocumentTitle\(/, `${route} must call useDocumentTitle`);
    assert.match(source, /<main\b[^>]*id="main-content"[^>]*tabIndex=\{-1\}/, `${route} must render <main id="main-content" tabIndex={-1}>`);
  }
});
