const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const React = require('react');
const ts = require('typescript');
const postcss = require('postcss');
const tailwindcss = require('@tailwindcss/postcss');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;

const { fireEvent, render } = require('@testing-library/react');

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

test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
});

function isInsideLayer(node) {
  let cur = node.parent;
  while (cur) {
    if (cur.type === 'atrule' && cur.name === 'layer') return true;
    cur = cur.parent;
  }
  return false;
}

function enclosingMediaParams(node) {
  const list = [];
  let cur = node.parent;
  while (cur) {
    if (cur.type === 'atrule' && cur.name === 'media') list.push(cur.params);
    cur = cur.parent;
  }
  return list;
}

// 解析用到的 CSS 长度表达式。jsdom 不会计算 rem 和 max() 的最终字号。
function evalCssLengthPx(expr, rootPx, declarations = {}) {
  const trimmed = expr.replace(/var\((--[\w-]+)(?:,\s*([^()]+))?\)/g, (_, prop, fallback) => {
    const value = declarations[prop] ?? fallback;
    assert.ok(value, `expected a value for ${prop}`);
    return value;
  }).trim();
  const maxMatch = trimmed.match(/^max\((.+)\)$/);
  if (maxMatch) {
    const args = maxMatch[1].split(',').map(part => evalCssLengthPx(part, rootPx));
    return Math.max(...args);
  }
  const pxMatch = trimmed.match(/^([0-9.]+)px$/);
  if (pxMatch) return Number(pxMatch[1]);
  const pctMatch = trimmed.match(/^([0-9.]+)%$/);
  if (pctMatch) return (Number(pctMatch[1]) / 100) * rootPx;
  const remMatch = trimmed.match(/^([0-9.]+)rem$/);
  if (remMatch) return Number(remMatch[1]) * rootPx;
  throw new Error(`Unsupported CSS length expression in test: ${expr}`);
}

let compiledGlobalsPromise;
function compileGlobalsCss() {
  if (!compiledGlobalsPromise) {
    const globalsPath = path.join(root, 'src/app/globals.css');
    const source = fs.readFileSync(globalsPath, 'utf8');
    compiledGlobalsPromise = postcss([tailwindcss()])
      .process(source, { from: globalsPath })
      .then(result => postcss.parse(result.css));
  }
  return compiledGlobalsPromise;
}

function findUnlayeredTouchInputRules(cssRoot) {
  const rules = [];
  cssRoot.walkRules(rule => {
    if (isInsideLayer(rule)) return;
    const media = enclosingMediaParams(rule);
    if (media.length !== 1) return;
    const queries = media[0].replace(/\s/g, '').split(',').sort();
    if (queries.join(',') !== '(hover:none),(pointer:coarse)') return;
    const decls = {};
    rule.walkDecls(decl => {
      decls[decl.prop] = decl.value;
    });
    if (decls['font-size'] || decls['touch-action']) {
      rules.push({ selector: rule.selector, decls });
    }
  });
  return rules;
}

function loadFormComponents() {
  const icon = () => React.createElement('span', { 'aria-hidden': 'true' });
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: key => key }) };
    }
    if (request === 'next/navigation') {
      return { useRouter: () => ({}), useSearchParams: () => new URLSearchParams() };
    }
    if (request === 'next/image') {
      return { __esModule: true, default: ({ src, alt }) => React.createElement('img', { src, alt }) };
    }
    if (request === '@/components/ui/icons') {
      return new Proxy({}, { get: () => icon });
    }
    if (request === '@/components/chat/ReservedChatImage') {
      return {
        __esModule: true,
        default: ({ src }) => React.createElement('img', { src }),
      };
    }
    if (request === '@/components/chat/ImageLightbox') {
      return { __esModule: true, default: () => null };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return {
      ImageGenCard: require('../src/components/chat/ImageGenCard.tsx').ImageGenCard,
      LoginPage: require('../src/app/login/page.tsx').default,
    };
  } finally {
    Module._load = originalLoad;
  }
}

const { ImageGenCard, LoginPage } = loadFormComponents();

test('body and app shell use the dynamic viewport minimum when supported', async () => {
  const css = await compileGlobalsCss();
  // iOS 主屏幕模式下，100vh 可能比聊天页的 100dvh 多出整个状态栏。
  for (const selector of ['body', '.app-shell']) {
    let fallback;
    let supported;
    css.walkRules(rule => {
      if (!rule.selectors.includes(selector)) return;
      const guard = rule.parent;
      rule.walkDecls('min-height', decl => {
        if (guard.name === 'supports') {
          if (guard.params === '(height: 100dvh)') supported = decl.value;
        } else {
          fallback = supported = decl.value;
        }
      });
    });
    assert.equal(fallback, '100vh', selector);
    assert.equal(supported, '100dvh', selector);
  }
});

test('compiled globals.css applies an unlayered >=16px and touch-manipulation rule to touch form controls across all font size tiers', async () => {
  const { FONT_SIZES } = require('../src/lib/font-stacks.ts');
  const cssRoot = await compileGlobalsCss();
  const touchRules = findUnlayeredTouchInputRules(cssRoot);

  assert.ok(
    touchRules.length > 0,
    'expected an unlayered rule matching only (hover: none) or (pointer: coarse)',
  );

  const shouldMatch = [
    Object.assign(document.createElement('textarea'), { className: 'text-xs' }),
    Object.assign(document.createElement('textarea'), { className: 'textarea-rich' }),
    Object.assign(document.createElement('select'), { className: 'select-rich text-xs' }),
    Object.assign(document.createElement('input'), { className: 'input-rich' }),
    Object.assign(document.createElement('input'), { type: 'text', className: 'text-sm' }),
    Object.assign(document.createElement('input'), { type: 'search', className: 'text-xs' }),
    Object.assign(document.createElement('input'), { type: 'number', className: 'input-rich' }),
    Object.assign(document.createElement('input'), { type: 'password', className: 'input-rich' }),
    Object.assign(document.createElement('input'), { type: 'url', className: 'input-rich' }),
    Object.assign(document.createElement('input'), { type: 'email', className: 'input-rich' }),
  ];

  const rootSizes = Object.entries(FONT_SIZES).map(([tier, px]) => [tier, evalCssLengthPx(px, 16)]);

  for (const el of shouldMatch) {
    const matching = touchRules.filter(rule => el.matches(rule.selector));
    assert.ok(
      matching.length > 0,
      `expected <${el.tagName.toLowerCase()} type="${el.getAttribute('type') || ''}"> to match touch anti-zoom rule`,
    );

    const declarations = Object.assign({}, ...matching.map(rule => rule.decls));
    const fontSizeExpr = declarations['font-size'];
    assert.ok(fontSizeExpr, `expected font-size declaration for <${el.tagName.toLowerCase()}>`);
    for (const [tier, rootPx] of rootSizes) {
      const computedPx = evalCssLengthPx(fontSizeExpr, rootPx, declarations);
      assert.ok(
        computedPx >= 16,
        `expected ${el.tagName.toLowerCase()} font-size >= 16px on "${tier}" (${rootPx}px root), got ${computedPx}px from "${fontSizeExpr}"`,
      );
    }
    const largeRootPx = evalCssLengthPx(FONT_SIZES.large, 16);
    assert.ok(
      evalCssLengthPx(fontSizeExpr, largeRootPx, declarations) > 16,
      `expected font-size "${fontSizeExpr}" to preserve scaling above 16px on "large" (${largeRootPx}px) font size`,
    );

    assert.equal(
      declarations['touch-action'],
      'manipulation',
      `expected touch-action: manipulation for <${el.tagName.toLowerCase()}> to suppress double-tap zoom while repositioning caret`,
    );
  }

  const nonTextInputTypes = ['checkbox', 'radio', 'range', 'file', 'hidden', 'button', 'submit', 'reset', 'color', 'image'];
  for (const type of nonTextInputTypes) {
    const el = document.createElement('input');
    el.type = type;
    const matching = touchRules.filter(rule => el.matches(rule.selector));
    assert.equal(
      matching.length,
      0,
      `non-text <input type="${type}"> should not be targeted by touch input font-size override`,
    );
  }
  const dragHandle = Object.assign(document.createElement('button'), { className: 'touch-none' });
  assert.ok(touchRules.every(rule => !dragHandle.matches(rule.selector)), 'expected buttons to keep their own touch-action');
});

test('ImageGenCard prompt editor textarea matches the unlayered touch anti-zoom rule', async () => {
  const cssRoot = await compileGlobalsCss();
  const touchRules = findUnlayeredTouchInputRules(cssRoot);

  const img = {
    id: 'img-1',
    url: '/api/files/generated/img-1.png',
    prompt: '1girl, starry sky, detailed background',
    status: 'ready',
    versions: [{ id: 'v-1', url: '/api/files/generated/img-1.png', prompt: '1girl, starry sky, detailed background' }],
    activeVersion: 0,
  };
  const view = render(React.createElement(ImageGenCard, {
    img,
    allImages: img.versions,
    initialIndex: 0,
    messageId: 'msg-1',
  }));

  fireEvent.click(view.getByTitle('message.editPromptTitle'));
  const textarea = view.container.querySelector('textarea');
  assert.ok(textarea, 'expected prompt editor textarea to render');
  assert.ok(
    touchRules.some(rule => textarea.matches(rule.selector) && rule.decls['font-size'] && rule.decls['touch-action'] === 'manipulation'),
    'expected ImageGenCard prompt editor textarea to match unlayered touch anti-zoom rule',
  );
  view.unmount();
});

test('login clamps the actual password input size only on touch devices', async () => {
  const { FONT_SIZES } = require('../src/lib/font-stacks.ts');
  const touchRules = findUnlayeredTouchInputRules(await compileGlobalsCss());
  const view = render(React.createElement(LoginPage));
  const password = view.getByLabelText('login.passwordPrompt');
  const fontSize = password.style.fontSize;
  assert.ok(fontSize, 'expected the login password input to declare an inline font size');
  const declarations = Object.assign({}, ...touchRules.filter(rule => password.matches(rule.selector)).map(rule => rule.decls));

  for (const [tier, rootSize] of Object.entries(FONT_SIZES)) {
    const rootPx = evalCssLengthPx(rootSize, 16);
    const preferredSize = rootPx * 1.1;
    assert.equal(evalCssLengthPx(fontSize, rootPx), preferredSize, `desktop login font size on ${tier}`);
    assert.equal(evalCssLengthPx(fontSize, rootPx, declarations), Math.max(16, preferredSize), `touch login font size on ${tier}`);
  }
  view.unmount();
});
