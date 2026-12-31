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
const { act, cleanup, fireEvent, render } = require('@testing-library/react');
const userEvent = require('@testing-library/user-event').default;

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

function icon() {
  return React.createElement('span', { 'aria-hidden': 'true' });
}

function loadChatInput() {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/lib/i18n-context') return { useTranslation: () => ({ t: key => key }) };
    if (request === '@/components/ui/icons') return new Proxy({}, { get: () => icon });
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const resolved = require.resolve('../src/components/chat/ChatInput.tsx');
    delete require.cache[resolved];
    return require(resolved).default;
  } finally {
    Module._load = originalLoad;
  }
}

const { sanitizePinnedModels, sortModelsByPinned, togglePinnedModel } = require('../src/lib/pinned-models.ts');

test.afterEach(() => cleanup());
test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('置顶排序：置顶组与其余组都保持上游原顺序，不在列表里的置顶项不出现', () => {
  assert.deepEqual(sortModelsByPinned(['a', 'b', 'c', 'd'], ['d', 'b', 'gone']), ['b', 'd', 'a', 'c']);
  assert.deepEqual(sortModelsByPinned(['a', 'b'], []), ['a', 'b']);
  assert.deepEqual(togglePinnedModel(['a'], 'b'), ['a', 'b']);
  assert.deepEqual(togglePinnedModel(['a', 'b'], 'a'), ['b']);
  assert.deepEqual(sanitizePinnedModels(['a', 'a', '', '  ', 3, null, 'b']), ['a', 'b']);
  assert.deepEqual(sanitizePinnedModels('a,b'), []);
});

function renderPicker(props = {}) {
  const ChatInput = loadChatInput();
  const calls = { selected: [], toggled: [] };
  const element = extra => React.createElement(ChatInput, {
    onSend() {},
    disabled: false,
    currentModel: 'model-a',
    onModelChange: model => calls.selected.push(model),
    modelList: ['model-a', 'model-b', 'model-c'],
    pinnedModels: [],
    onTogglePinnedModel: model => calls.toggled.push(model),
    ...props,
    ...extra,
  });
  const view = render(element());
  fireEvent.click(view.getByRole('button', { name: 'model-a' }));
  const optionNames = () => view.getAllByRole('listitem').map(item => item.querySelector('button').textContent);
  return { view, calls, optionNames, rerender: extra => view.rerender(element(extra)) };
}

// jsdom 没有 PointerEvent，fireEvent.pointerDown 带不上 pointerType；手动补上，React 会从原生事件读取
function pointerDown(element, pointerType) {
  const event = new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'pointerType', { value: pointerType });
  fireEvent(element, event);
}

const starFor = (view, model) => {
  const row = view.getAllByRole('listitem').find(item => item.querySelector('button').textContent === model);
  return row.querySelectorAll('button')[1];
};

test('置顶模型排在列表最前，星标常亮；未置顶星标默认隐藏、悬停才显示', () => {
  const { view, optionNames } = renderPicker({ pinnedModels: ['model-c'] });
  assert.deepEqual(optionNames(), ['model-c', 'model-a', 'model-b']);
  const pinnedStar = starFor(view, 'model-c');
  assert.equal(pinnedStar.getAttribute('aria-pressed'), 'true');
  assert.doesNotMatch(pinnedStar.className, /opacity-0/);
  const hiddenStar = starFor(view, 'model-a');
  assert.equal(hiddenStar.getAttribute('aria-pressed'), 'false');
  assert.match(hiddenStar.className, /opacity-0 group-hover:opacity-100/);
  assert.match(hiddenStar.className, /focus-visible:opacity-100/);
});

test('鼠标点星标只切换置顶，不选中模型也不关闭列表', () => {
  const { view, calls } = renderPicker();
  const star = starFor(view, 'model-b');
  pointerDown(star, 'mouse');
  fireEvent.click(star);
  assert.deepEqual(calls.toggled, ['model-b']);
  assert.deepEqual(calls.selected, []);
  assert.ok(view.getByRole('dialog', { name: 'input.modelSelect' }));
});

test('键盘在星标上按回车/空格不会当成选中模型，方向键加回车可选中模型', async () => {
  const { view, calls } = renderPicker();
  const user = userEvent.setup({ document });
  const star = starFor(view, 'model-b');
  for (const key of ['Enter', ' ']) {
    const event = fireEvent.keyDown(star, { key });
    assert.equal(event, true, `${JSON.stringify(key)} 不应被选项吞掉默认行为，让按钮自己触发 click`);
  }
  assert.deepEqual(calls.selected, []);

  // 键盘导航到 model-b 所在行后按回车选中（不拿鼠标点击替代）
  view.getAllByRole('listitem')[0].querySelector('button').focus();
  await user.keyboard('{ArrowDown}');
  const target = view.getAllByRole('listitem')[1].querySelector('button');
  assert.ok(document.activeElement === target, 'ArrowDown 后焦点应在 model-b 的选择按钮上');
  await user.keyboard('{Enter}');
  assert.deepEqual(calls.selected, ['model-b']);
  assert.ok(view.queryByRole('dialog') === null, '回车选中后下拉应关闭');
});

test('无置顶回调的 listbox 选项支持回车选中', async () => {
  const { view, calls } = renderPicker({ onTogglePinnedModel: undefined });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  const options = view.getAllByRole('option');
  const event = fireEvent.keyDown(options[1], { key: 'Enter' });
  assert.equal(event, false, '选项吞掉 Enter 默认行为并执行选中');
  assert.deepEqual(calls.selected, ['model-b']);
});

test('带置顶的模型行把内边距放在按钮上，整行可点且可点高度不低于 master（28px）', () => {
  const { view } = renderPicker();
  for (const row of view.getAllByRole('listitem')) {
    assert.doesNotMatch(row.className, /\bp[xy]-/, 'li 上不能留不可点击的横向/纵向内边距');
    const [selectButton, pinButton] = row.querySelectorAll('button');
    assert.match(selectButton.className, /\bpy-1\.5\b/, '上下内边距放在模型按钮上，可点高度为 16px 行高 + 12px = 28px（与 master 一致）');
    assert.match(selectButton.className, /\bpl-3\b/, '左内边距放在模型按钮上，左侧不再留不可点空隙');
    assert.match(selectButton.className, /\bmin-w-0\b/);
    assert.match(selectButton.className, /\bflex-1\b/);
    assert.match(pinButton.className, /\bh-7\b/, '星标按钮高 28px，撑满行高');
    assert.doesNotMatch(pinButton.className, /-my-/, '星标按钮不需要负纵向边距去挤出 li');
  }
});

test('置顶重排时焦点和滚动不被拉回当前选中模型；键盘焦点留在星标上', async () => {
  const ChatInput = loadChatInput();
  function ControlledPicker() {
    const [pinned, setPinned] = React.useState([]);
    return React.createElement(ChatInput, {
      onSend() {},
      disabled: false,
      currentModel: 'model-c',
      onModelChange() {},
      modelList: ['model-a', 'model-b', 'model-c', 'model-d', 'model-e'],
      pinnedModels: pinned,
      onTogglePinnedModel: model => setPinned(prev => prev.includes(model) ? prev.filter(m => m !== model) : [...prev, model]),
    });
  }
  const view = render(React.createElement(ControlledPicker));
  fireEvent.click(view.getByRole('button', { name: 'model-c' }));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });

  const popup = view.getByRole('dialog', { name: 'input.modelSelect' });
  const selectedModelButton = () => view.getAllByRole('listitem')
    .find(item => item.querySelector('button').textContent === 'model-c')
    .querySelector('button');

  // 部分浏览器（如 iOS Safari）手指/触控板点按钮不会把焦点移到按钮上，焦点仍停留在原位置。
  // 给选中模型按钮的 focus 装计数器：置顶后绝不允许主动 focus 回选中模型（那会连带把滚动拉回去）。
  popup.focus();
  popup.scrollTop = 40;
  let selectedFocusCalls = 0;
  const originalFocus = selectedModelButton().focus.bind(selectedModelButton());
  selectedModelButton().focus = (...args) => { selectedFocusCalls += 1; originalFocus(...args); };

  const star = starFor(view, 'model-e');
  pointerDown(star, 'mouse');
  fireEvent.click(star);

  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
  assert.deepEqual(view.getAllByRole('listitem')[0].querySelector('button').textContent, 'model-e', '置顶后列表已重排');
  assert.equal(selectedFocusCalls, 0, '置顶重排后不能主动 focus 回当前选中模型');
  assert.ok(document.activeElement !== selectedModelButton(), '置顶重排后焦点不能落到当前选中模型上');
  assert.equal(popup.scrollTop, 40, '弹层滚动位置不应因焦点跳转被改动');

  // 键盘场景：焦点在星标上按回车切换置顶，重排后焦点仍留在这颗星标上
  const keyboardStar = starFor(view, 'model-d');
  keyboardStar.focus();
  fireEvent.click(keyboardStar);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
  assert.ok(document.activeElement === keyboardStar, '键盘切换置顶后焦点继续停在这颗星标上');

  // #127 触屏一次点击生效后同样不能把焦点拉回当前选中模型（model-c）
  selectedFocusCalls = 0;
  popup.focus();
  const touchStar = starFor(view, 'model-a');
  pointerDown(touchStar, 'touch');
  fireEvent.click(touchStar);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
  assert.equal(selectedFocusCalls, 0, '触屏一次点击置顶后同样不能 focus 回当前选中模型');
  assert.ok(document.activeElement !== selectedModelButton(), '触屏置顶后焦点不在选中模型上');
});

test('触屏星标常显且点一次即置顶/取消，点模型名不触发置顶', () => {
  const { view, calls, rerender } = renderPicker();
  // #127 起未置顶星标使用 hover-reveal，触屏（hover: none）下满不透明度常显
  assert.match(starFor(view, 'model-a').className, /hover-reveal/, '未置顶星标使用 hover-reveal，触屏常显');

  const tap = model => {
    const star = starFor(view, model);
    pointerDown(star, 'touch');
    fireEvent.click(star);
  };
  tap('model-b');
  assert.deepEqual(calls.toggled, ['model-b'], '第一次点触屏星标立即置顶');
  assert.deepEqual(calls.selected, [], '点星标不选中模型');

  rerender({ pinnedModels: ['model-b'] });
  tap('model-b');
  assert.deepEqual(calls.toggled, ['model-b', 'model-b'], '再点一次立即取消置顶');

  // 点模型名仍只选中模型
  fireEvent.click(view.getAllByRole('listitem')[0].querySelector('button'));
  assert.deepEqual(calls.selected, ['model-b']);
});

test('没有置顶回调时不渲染星标', () => {
  const { view } = renderPicker({ onTogglePinnedModel: undefined });
  assert.equal(view.getByRole('listbox').querySelector('button'), null);
});

test('桌面端下拉相对触发按钮定位，宽度不能跟着按钮走', () => {
  const { view } = renderPicker();
  const popup = view.getByRole('dialog', { name: 'input.modelSelect' });
  assert.match(popup.parentElement.className, /\bmd:relative\b/);
  assert.match(popup.className, /\bmax-w-full\b/, '手机上相对输入框外框定位，不超出屏幕');
  assert.match(popup.className, /\bmd:max-w-none\b/);
});
