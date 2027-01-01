const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const React = require('react');
const ts = require('typescript');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 1 });
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 1 });

const { cleanup, fireEvent, render, waitFor, within } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'src/app/globals.css'), 'utf8');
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

function icon() {
  return React.createElement('span', { 'aria-hidden': 'true' });
}

function loadModule(modulePath, extraMocks = {}) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(extraMocks, request)) return extraMocks[request];
    if (request === '@/lib/i18n-context') return { useTranslation: () => ({ t: key => key }) };
    if (request === '@/lib/i18n') return { formatTemplate: template => template };
    if (request === '@/components/ui/icons') return new Proxy({}, { get: () => icon });
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve(modulePath);
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    Module._load = originalLoad;
  }
}

function rgb(hex) {
  return hex.slice(1).match(/../g).map(channel => parseInt(channel, 16));
}

function luminance(color) {
  const linear = color.map(channel => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

function contrastRatio(fg, bg) {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test.afterEach(() => cleanup());
test.after(() => {
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
  delete global.IS_REACT_ACT_ENVIRONMENT;
  restoreDom();
});

test('globals.css defines compliant focus-within, [role="option"], hover-reveal, and two-color photo focus rules', () => {
  // Base focus rule includes [role='option'] with inset outline
  assert.match(css, /:where\([^)]*\[role='option'\][^)]*\):focus-visible\s*\{/);
  assert.match(css, /:where\(\[role='option'\]\):focus-visible\s*\{[\s\S]*?outline:\s*2px solid var\(--color-accent\);[\s\S]*?outline-offset:\s*-2px;/);

  // label.chip:focus-within matches .input-rich:focus，且不能只写 .chip:focus-within（否则 chip 按钮本身残留光圈）
  assert.match(css, /label\.chip:focus-within\s*\{[\s\S]*?border-color:\s*var\(--color-accent\);[\s\S]*?box-shadow:\s*0 0 0 3px color-mix\(in srgb, var\(--color-accent\) 18%, transparent\);/);
  assert.doesNotMatch(css, /(^|[\s,}])\.chip:focus-within\s*\{/m, '不能保留未限定 label 的 .chip:focus-within');

  // Shared focus-within container rule
  assert.match(css, /\.focus-ring-within:focus-within\s*\{[\s\S]*?border-color:\s*var\(--color-accent\);[\s\S]*?box-shadow:\s*inset 0 0 0 2px var\(--color-accent\);/);
  assert.match(css, /\.focus-ring-within\s*\{[\s\S]*?border-top-left-radius:\s*inherit;[\s\S]*?border-top-right-radius:\s*inherit;[\s\S]*?border-bottom-left-radius:\s*0;[\s\S]*?border-bottom-right-radius:\s*0;/);

  // Shared hover-reveal utility covers hover, focus-visible, focus-within, and @media (hover: none)
  assert.match(css, /\.hover-reveal\s*\{\s*opacity:\s*0;\s*\}/);
  assert.match(css, /\.group:hover \.hover-reveal,[\s\S]*?\.group:focus-within \.hover-reveal,[\s\S]*?\.hover-reveal:hover,[\s\S]*?\.hover-reveal:focus-visible,[\s\S]*?\.hover-reveal:focus-within\s*\{\s*opacity:\s*1;\s*\}/);
  assert.match(css, /@media \(hover: none\)\s*\{\s*\.hover-reveal\s*\{\s*opacity:\s*1;\s*\}\s*\}/);

  // Narrow touch opacity: 0.6 override excludes .hover-reveal
  assert.match(css, /\.group \.opacity-0\.group-hover\\:opacity-100:not\(\.hover-reveal\)/);

  // Two-color focus indicators (WCAG C40)
  assert.match(css, /\.focus-ring-photo:focus-visible\s*\{[\s\S]*?outline:\s*2px solid #141020;[\s\S]*?box-shadow:\s*0 0 0 2px #ffffff;/);
  assert.match(css, /\.focus-ring-photo-inset:focus-visible::after\s*\{[\s\S]*?inset 0 0 0 2px #141020,[\s\S]*?inset 0 0 0 4px #ffffff;/);
});

test('accent focus indicator achieves >= 3:1 contrast against surface and surface-2 in light and dark themes', () => {
  const lightBlock = css.match(/@theme\s*\{([\s\S]*?)\n\}/)?.[1];
  const darkBlock = css.match(/\.dark\s*\{([\s\S]*?)\n\}/)?.[1];
  assert.ok(lightBlock && darkBlock);

  for (const [theme, block] of [['light', lightBlock], ['dark', darkBlock]]) {
    const tokens = Object.fromEntries(
      [...block.matchAll(/--color-([\w-]+):\s*(#[\da-f]{6});/gi)].map(([, name, color]) => [name, color]),
    );
    for (const surface of ['surface', 'surface-2']) {
      const ratio = contrastRatio(rgb(tokens.accent), rgb(tokens[surface]));
      assert.ok(ratio >= 3, `${theme} accent/${surface} focus ring contrast ${ratio.toFixed(2)} < 3.0`);
    }
  }
});

test('GlobalSearch search header applies focus-ring-within without layout-shifting border rules', () => {
  const GlobalSearch = loadModule('../src/components/search/GlobalSearch.tsx', {
    '@/hooks/use-message-search': {
      useMessageSearch: () => ({
        results: [],
        loading: false,
        loadingMore: false,
        hasMore: false,
        error: null,
        loadMore: () => {},
        clearSearch: () => {},
      }),
    },
  }).default;

  render(React.createElement(GlobalSearch, { open: true, onClose() {} }));
  const dialog = within(document.body).getByRole('dialog');
  const input = within(dialog).getByRole('textbox');
  assert.ok(input.parentElement.classList.contains('focus-ring-within'));
  // 圆角通过 CSS border-radius: inherit 逐层继承面板圆角（手机 16px、桌面 20px），不写死 19px
  assert.doesNotMatch(input.parentElement.className, /rounded-t-\[19px\]/);
  assert.ok(input.parentElement.parentElement.classList.contains('rounded-[inherit]'));
});

test('ComposerModelPickers options and dialog rows do not suppress focus outlines and reveal pin buttons', () => {
  const { ModelPicker, ReasoningEffortPicker } = loadModule('../src/components/ui/ComposerModelPickers.tsx');

  // 1. 带置顶回调：#97 的 dialog + li + 兄弟按钮（无嵌套交互控件），且选择按钮和星标都不吞焦点描边
  const modelView = render(React.createElement(ModelPicker, {
    currentModel: 'model-a',
    onModelChange() {},
    modelList: ['model-a', 'model-b'],
    pinnedModels: [],
    onTogglePinnedModel() {},
  }));
  fireEvent.click(modelView.getByRole('button', { name: 'model-a' }));

  const dialog = modelView.getByRole('dialog');
  assert.equal(modelView.queryByRole('option'), null);
  // 置顶会重排行，滚动锚定会跟着被移动的行跳回顶部
  assert.ok(dialog.classList.contains('[overflow-anchor:none]'));
  const rows = within(dialog).getAllByRole('listitem');
  assert.equal(rows.length, 2);
  for (const row of rows) {
    const [selectButton, pinButton] = row.querySelectorAll('button');
    assert.ok(selectButton && pinButton);
    assert.equal(row.querySelectorAll('button').length, 2);
    assert.doesNotMatch(selectButton.className, /\boutline-none\b/);
    assert.doesNotMatch(row.className, /\bfocus:bg-accent\/10\b/);
    assert.ok(pinButton.classList.contains('hover-reveal'));
    assert.doesNotMatch(pinButton.className, /\boutline-none\b/);
    // 整行可点：li 上不留内边距，py-1.5 放在选择按钮上
    assert.doesNotMatch(row.className, /\bp[xy]-/);
    assert.match(selectButton.className, /\bpy-1\.5\b/);
  }
  assert.match(rows[0].className, /\bbg-accent\/10\b/, 'selected row retains bg-accent/10');
  assert.doesNotMatch(rows[1].className, /\bbg-accent\/10\b/, 'unselected row does not use bg-accent/10');

  cleanup();

  // 2. 无置顶回调：严格 listbox/option，去掉 outline-none 和 focus:bg-accent/10
  const listView = render(React.createElement(ModelPicker, {
    currentModel: 'model-a',
    onModelChange() {},
    modelList: ['model-a', 'model-b'],
  }));
  fireEvent.click(listView.getByRole('button', { name: 'model-a' }));
  const listOptions = listView.getAllByRole('option');
  assert.equal(listOptions.length, 2);
  for (const option of listOptions) {
    assert.doesNotMatch(option.className, /\boutline-none\b/);
    assert.doesNotMatch(option.className, /\bfocus:bg-accent\/10\b/);
  }

  cleanup();

  const effortView = render(React.createElement(ReasoningEffortPicker, {
    reasoningEffort: 'medium',
    onReasoningEffortChange() {},
  }));
  fireEvent.click(effortView.getByRole('button'));
  const effortOptions = effortView.getAllByRole('option');
  assert.ok(effortOptions.length >= 2);
  for (const option of effortOptions) {
    assert.doesNotMatch(option.className, /\boutline-none\b/);
    assert.doesNotMatch(option.className, /\bfocus:bg-accent\/10\b/);
  }
});

test('ImageManagerModal gallery exposes aria-pressed with stable aria-label, hover-reveal, and two-color focus classes', async () => {
  const image = {
    url: '/api/files/generated/test.png',
    conversationId: 'conv-1',
    conversationTitle: 'Test conversation',
    messageId: 'msg-1',
    referenceCount: 1,
  };
  const ImageManagerModal = loadModule('../src/components/chat/ImageManagerModal.tsx', {
    '@/lib/image-blob-cache': {
      peekImageBlobUrl: url => url,
      warmImageBlob: async url => url,
      forgetImageBlobs() {},
    },
    '@/lib/character-image-list-cache': {
      DEFAULT_CHARACTER_IMAGE_PAGE_SIZE: 12,
      getCharacterImagePageCache: () => ({
        items: [image],
        total: 1,
        page: 1,
        pageSize: 12,
        totalPages: 1,
        hasMore: false,
      }),
      loadCharacterImagePage: async () => ({
        items: [image],
        total: 1,
        page: 1,
        pageSize: 12,
        totalPages: 1,
        hasMore: false,
      }),
      invalidateCharacterImageListCache() {},
      subscribeCharacterImagePage: () => () => {},
    },
    '@/components/ui/Modal': {
      __esModule: true,
      default: ({ open, children }) => (open ? React.createElement('section', null, children) : null),
    },
  }).default;

  const view = render(React.createElement(ImageManagerModal, {
    open: true,
    character: { id: 'char-1', name: 'Alice' },
    onClose() {},
    showToast() {},
  }));

  const previewButton = await waitFor(() => {
    assert.ok(view.container.querySelector('img'));
    return view.getByRole('button', { name: /^chat\.imageViewLarge/ });
  });
  assert.ok(previewButton.classList.contains('focus-ring-photo-inset'));

  const selectButton = view.getByRole('button', { name: 'chat.imageSelect' });
  assert.equal(selectButton.getAttribute('aria-pressed'), 'false');
  assert.ok(selectButton.classList.contains('focus-ring-photo'));
  assert.ok(selectButton.classList.contains('hover-reveal'));

  const caption = view.getByText('Test conversation').parentElement;
  assert.ok(caption.classList.contains('hover-reveal'));

  // Toggle selection: aria-pressed becomes "true" while aria-label stays stable
  fireEvent.click(selectButton);
  assert.equal(selectButton.getAttribute('aria-pressed'), 'true');
  assert.equal(selectButton.getAttribute('aria-label'), 'chat.imageSelect');

  // Toggle back: aria-pressed returns to "false"
  fireEvent.click(selectButton);
  assert.equal(selectButton.getAttribute('aria-pressed'), 'false');
});
