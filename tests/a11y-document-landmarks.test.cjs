const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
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

test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
  if (prevLocalStorage) Object.defineProperty(global, 'localStorage', prevLocalStorage);
  else delete global.localStorage;
  if (prevCustomEvent) Object.defineProperty(global, 'CustomEvent', prevCustomEvent);
  else delete global.CustomEvent;
});

test('formatDocumentTitle formats static and dynamic route titles consistently', () => {
  assert.equal(formatDocumentTitle('Settings'), 'Settings - LumiMuse');
  assert.equal(formatDocumentTitle('设置'), '设置 - LumiMuse');
  assert.equal(formatDocumentTitle('Edit character', 'Aria'), 'Aria - Edit character - LumiMuse');
  assert.equal(formatDocumentTitle('编辑角色', '  '), '编辑角色 - LumiMuse');
  assert.equal(formatDocumentTitle('  ', 'Aria'), 'Aria - LumiMuse');
  assert.equal(formatDocumentTitle('  ', null), 'LumiMuse');
  // 浏览器 document.title getter 会合并连续空白，写入值必须先做同样的规范化
  assert.equal(formatDocumentTitle('Edit\n  character', '  Aria  \n Smith\t'), 'Aria Smith - Edit character - LumiMuse');
  assert.equal(formatDocumentTitle('  编辑角色  ', ' 阿  丽丝\n'), '阿 丽丝 - 编辑角色 - LumiMuse');
});

test('useDocumentTitle does not loop on whitespace names or later <head> mutations', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ language: 'zh' }) });

  // 给写入次数设硬上限：超过 HARD_CAP 后吞掉写入使旧实现的循环立即失去燃料并退出，
  // 避免复现测试把机器拖死；随后用断言明确失败。
  const HARD_CAP = 50;
  const MAX_ALLOWED_WRITES = 10;
  const proto = Object.getPrototypeOf(document);
  const desc = Object.getOwnPropertyDescriptor(proto, 'title');
  let writes = 0;
  let observersCreated = 0;
  const NativeObserver = global.MutationObserver;

  class TrackingObserver extends NativeObserver {
    constructor(callback) {
      observersCreated += 1;
      super(callback);
    }
  }

  Object.defineProperty(proto, 'title', {
    configurable: true,
    enumerable: desc.enumerable,
    get: desc.get,
    set(value) {
      writes += 1;
      if (writes > HARD_CAP) return;
      desc.set.call(this, value);
    },
  });
  global.MutationObserver = TrackingObserver;
  window.MutationObserver = TrackingObserver;

  function Harness({ entityName }) {
    useDocumentTitle('title.characterEdit', entityName);
    return React.createElement('main', { id: 'main-content', tabIndex: -1 }, entityName);
  }

  try {
    const view = render(
      React.createElement(I18nProvider, null, React.createElement(Harness, { entityName: '  阿  丽丝\n\t小  姐  ' })),
    );
    const expectedTitle = '阿 丽丝 小 姐 - 编辑角色 - LumiMuse';

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 60));
    });
    assert.equal(document.title, expectedTitle);
    const writesAfterInitial = writes;

    // 模拟挂载后 <head> 继续发生变动（字体/样式/meta 插入、属性修改、路由元数据更新）
    await act(async () => {
      const meta = document.createElement('meta');
      meta.setAttribute('name', 'x-late-metadata');
      meta.setAttribute('content', '1');
      document.head.appendChild(meta);
      await new Promise(resolve => setTimeout(resolve, 20));
      meta.setAttribute('content', '2');
      const link = document.createElement('link');
      link.setAttribute('rel', 'stylesheet');
      document.head.appendChild(link);
      view.rerender(
        React.createElement(I18nProvider, null, React.createElement(Harness, { entityName: '  阿  丽丝\n\t小  姐  ' })),
      );
      await new Promise(resolve => setTimeout(resolve, 60));
    });

    assert.equal(document.title, expectedTitle);
    assert.ok(
      writes <= MAX_ALLOWED_WRITES,
      `document.title 写入次数过多（疑似死循环）：writes=${writes}，上限=${MAX_ALLOWED_WRITES}（硬上限=${HARD_CAP}）`,
    );
    assert.ok(writes === writesAfterInitial || writes <= MAX_ALLOWED_WRITES, `无关 <head> 变动不应反复写标题，writes=${writes}`);

    // 模拟 Next.js 流式 metadata 晚到、在 <head> 最前面插入自己的 <title>
    const lateTitle = document.createElement('title');
    lateTitle.textContent = 'LumiMuse';
    // 先换名字让复查定时器重新计时，再插入；机器忙时也不会错过复查
    act(() => {
      view.rerender(React.createElement(I18nProvider, null, React.createElement(Harness, { entityName: '小夏' })));
      document.head.insertBefore(lateTitle, document.head.firstChild);
    });
    // waitFor 自己会创建 MutationObserver，先记下组件创建的数量
    const observersFromHook = observersCreated;
    await waitFor(
      () => assert.equal(document.title, '小夏 - 编辑角色 - LumiMuse', '流式 metadata 插入 <title> 后应恢复页面标题'),
      { timeout: 5000 },
    );
    assert.ok(
      writes <= MAX_ALLOWED_WRITES,
      `包含流式 metadata 兜底在内写入次数仍应受限：writes=${writes}，上限=${MAX_ALLOWED_WRITES}`,
    );
    assert.ok(observersFromHook === 0, `不应再使用 MutationObserver 监听标题（实际创建 ${observersFromHook} 个）`);

    cleanup();
    const writesAfterUnmount = writes;
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 400));
    });
    assert.equal(writes, writesAfterUnmount, '卸载后不应残留定时器继续写标题');
  } finally {
    global.fetch = originalFetch;
    global.MutationObserver = NativeObserver;
    window.MutationObserver = NativeObserver;
    Object.defineProperty(proto, 'title', desc);
  }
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

test('all nine app routes wire useDocumentTitle and a focusable #main-content landmark', () => {
  const routes = [
    'src/app/page.tsx',
    'src/app/agent/page.tsx',
    'src/app/characters/[id]/page.tsx',
    'src/app/memories/page.tsx',
    'src/app/settings/page.tsx',
    'src/app/login/page.tsx',
    'src/app/settings/prompt-presets/page.tsx',
    'src/app/settings/prompt-presets/[id]/page.tsx',
    'src/components/gallery/GalleryView.tsx',
  ];

  for (const route of routes) {
    const source = readProjectFile(route);
    assert.match(source, /useDocumentTitle\(/, `${route} must call useDocumentTitle`);
    assert.match(source, /<main\b[^>]*id="main-content"[^>]*tabIndex=\{-1\}/, `${route} must render <main id="main-content" tabIndex={-1}>`);
  }
});
