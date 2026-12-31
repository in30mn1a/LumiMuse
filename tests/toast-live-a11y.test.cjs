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

function loadModule(modulePath) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: key => key }) };
    }
    if (request === '@/components/ui/icons') {
      return new Proxy({}, { get: () => icon });
    }
    // 真实 next/link 的预取依赖浏览器的 requestIdleCallback
    if (request === 'next/link') {
      return {
        __esModule: true,
        default: ({ children, href, ...props }) => React.createElement('a', { href, ...props }, children),
      };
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
});

test('error toast uses alert semantics and a focusable 44px dismiss button', () => {
  const { ToastProvider, useToast } = loadModule('../src/components/ui/Toast.tsx');

  function Controls() {
    const { showToast } = useToast();
    return React.createElement('div', null,
      React.createElement('button', {
        type: 'button',
        onClick: () => showToast('saved settings', 'info'),
      }, 'show info'),
      React.createElement('button', {
        type: 'button',
        onClick: () => showToast('copied link', 'success'),
      }, 'show success'),
      React.createElement('button', {
        type: 'button',
        onClick: () => showToast('network failed', 'error'),
      }, 'show error'),
    );
  }

  const view = render(React.createElement(ToastProvider, null, React.createElement(Controls)));

  // ToastViewport stays mounted even when empty, exposing persistent polite and assertive live regions.
  const statusRegion = within(document.body).getByRole('status');
  const alertRegion = within(document.body).getByRole('alert');
  assert.equal(statusRegion.getAttribute('aria-live'), 'polite');
  assert.equal(statusRegion.getAttribute('aria-atomic'), 'false');
  assert.equal(statusRegion.textContent, '');
  assert.match(statusRegion.className, /\bsr-only\b/);
  assert.equal(alertRegion.getAttribute('aria-live'), 'assertive');
  assert.equal(alertRegion.getAttribute('aria-atomic'), 'false');
  assert.equal(alertRegion.textContent, '');
  assert.match(alertRegion.className, /\bsr-only\b/);

  const infoButton = within(view.container).getByRole('button', { name: 'show info' });
  const successButton = within(view.container).getByRole('button', { name: 'show success' });
  const errorButton = within(view.container).getByRole('button', { name: 'show error' });

  const originalSetTimeout = global.setTimeout;
  global.setTimeout = () => 0;
  try {
    infoButton.focus();
    fireEvent.click(infoButton);
    assert.ok(document.activeElement === infoButton, 'info toast must not move focus');
    assert.equal(statusRegion.textContent.includes('saved settings'), true);
    assert.equal(statusRegion.querySelectorAll('[role], [aria-live]').length, 0, 'cards must not duplicate live region attributes');

    fireEvent.click(successButton);
    assert.equal(statusRegion.textContent.includes('copied link'), true);

    // 容器 aria-atomic="false" 避免新提示重读旧提示；单条消息自身保持 atomic 以完整播报
    const messageSpans = statusRegion.querySelectorAll('span[aria-atomic="true"]');
    const messageTexts = Array.from(messageSpans).map(node => node.textContent);
    assert.ok(messageTexts.includes('saved settings'), `单条提示应完整播报，实际消息节点：${JSON.stringify(messageTexts)}`);
    assert.ok(messageTexts.includes('copied link'), `单条提示应完整播报，实际消息节点：${JSON.stringify(messageTexts)}`);

    errorButton.focus();
    fireEvent.click(errorButton);
    assert.ok(document.activeElement === errorButton, 'error toast must not move focus');
    const errorSpans = alertRegion.querySelectorAll('span[aria-atomic="true"]');
    assert.ok(Array.from(errorSpans).some(node => node.textContent === 'network failed'), '单条错误提示应保持完整播报');
  } finally {
    global.setTimeout = originalSetTimeout;
  }

  assert.equal(alertRegion.textContent.includes('network failed'), true);
  assert.equal(alertRegion.querySelectorAll('[role], [aria-live]').length, 0, 'error cards must not duplicate live region attributes');
  const dismiss = within(alertRegion).getByRole('button', { name: 'common.close' });
  assert.equal(dismiss.tagName, 'BUTTON');
  assert.match(dismiss.className, /min-h-11/);
  assert.match(dismiss.className, /min-w-11/);

  dismiss.focus();
  assert.ok(document.activeElement === dismiss, 'the dismiss button should hold focus');
  fireEvent.click(dismiss);
  // Persistent alert container remains mounted in the DOM, now empty and visually hidden via sr-only.
  const remainingAlert = within(document.body).getByRole('alert');
  assert.equal(remainingAlert.textContent, '');
  assert.equal(within(remainingAlert).queryByRole('button', { name: 'common.close' }), null);
  assert.match(remainingAlert.className, /\bsr-only\b/);
});

test('chat generation and memory extraction expose concise polite live status', () => {
  const ChatInput = loadModule('../src/components/chat/ChatInput.tsx').default;
  const ChatToolbar = loadModule('../src/components/chat/ChatToolbar.tsx').default;
  const inputView = render(React.createElement(ChatInput, {
    onSend() {},
    onStop() {},
    disabled: true,
    isGenerating: true,
    currentModel: 'model-a',
    onModelChange() {},
    modelList: ['model-a'],
  }));

  const generationStatus = inputView.container.querySelector('[aria-live="polite"]');
  assert.ok(generationStatus);
  assert.equal(generationStatus.textContent, 'status.streaming');
  assert.equal(generationStatus.getAttribute('aria-atomic'), 'true');

  const toolbarView = render(React.createElement(ChatToolbar, {
    activeConversation: { id: 'conv-a', title: 'Conversation' },
    unextractedCount: 1,
    memoryExtractStatus: 'extracting',
    tokenCount: 12,
    onOpenResetExtraction() {},
    onOpenTokenBreakdown() {},
  }));
  const extractionStatus = within(toolbarView.container).getByRole('status');
  assert.equal(extractionStatus.textContent.trim(), 'chat.extracting');
  assert.equal(extractionStatus.getAttribute('aria-live'), 'polite');
  assert.equal(extractionStatus.getAttribute('aria-atomic'), 'true');
});

test('explicit mobile chat icon controls expose 44px touch targets', () => {
  const ChatInput = loadModule('../src/components/chat/ChatInput.tsx').default;
  const ChatHeader = loadModule('../src/components/chat/ChatHeader.tsx').default;
  const inputView = render(React.createElement(ChatInput, {
    onSend() {},
    onStop() {},
    disabled: false,
    isGenerating: false,
    currentModel: 'model-a',
    onModelChange() {},
    modelList: ['model-a'],
  }));
  // 移动端输入框底行将动作图标、模型选择器与发送圆钮统一到 36px 同高居中
  const attachButton = within(inputView.container).getByRole('button', { name: 'input.attachFileLabel' });
  assert.match(attachButton.className, /\bh-9\b/);
  assert.match(attachButton.className, /\bw-9\b/);
  const sendButton = within(inputView.container).getByRole('button', { name: 'input.send' });
  assert.match(sendButton.className, /\bh-9\b/);
  assert.match(sendButton.className, /\bmin-h-9\b/);
  assert.match(sendButton.className, /\bw-9\b/);

  const headerView = render(React.createElement(ChatHeader, {
    character: { id: 'char-a', name: 'Alice', avatar_url: null },
    activeConversation: { id: 'conv-a', title: 'Conversation' },
    memoryCount: 1,
    isStreamingHere: false,
    creating: false,
    summarizing: false,
    duplicating: false,
    onOpenSidebar() {},
    onOpenSearch() {},
    onOpenConvDrawer() {},
    onNewChat() {},
    onRename() {},
    onSummarize() {},
    onDuplicate() {},
    onOpenImageManager() {},
    onRequestDelete() {},
  }));

  // 顶栏全断点共用一份 DOM；手机上常驻的图标按钮都要有 44px 触控面积
  const header = headerView.container.querySelector('header');
  assert.ok(header, 'chat header should render a single header element');
  for (const name of [
    'chat.openCharacterList',
    'chat.searchMessages',
    'chat.imageManagerTitle',
    'common.more',
  ]) {
    const button = within(header).getByRole('button', { name });
    assert.match(button.className, /min-h-11/, `${name} needs a 44px minimum height`);
    assert.match(button.className, /min-w-11/, `${name} needs a 44px minimum width`);
  }
  // 标题按钮是整行文字控件（min-w-0 以便截断），只约束高度
  assert.match(within(header).getByRole('button', { name: /chat\.switchConversation/ }).className, /min-h-11/);
});

test('the duplicate menu item blocks linked snapshots while the conversation is streaming', () => {
  const ChatHeader = loadModule('../src/components/chat/ChatHeader.tsx').default;
  let duplicateCalls = 0;
  const props = {
    character: { id: 'char-a', name: 'Alice', avatar_url: null },
    activeConversation: { id: 'conv-a', title: 'Conversation' },
    memoryCount: 1,
    isStreamingHere: true,
    creating: false,
    summarizing: false,
    duplicating: false,
    onOpenSidebar() {},
    onOpenSearch() {},
    onOpenConvDrawer() {},
    onNewChat() {},
    onRename() {},
    onSummarize() {},
    onDuplicate() { duplicateCalls += 1; },
    onOpenImageManager() {},
    onRequestDelete() {},
  };
  const view = render(React.createElement(ChatHeader, props));

  // 复制入口只剩 ⋯ 菜单里的一项
  fireEvent.click(within(view.container).getByRole('button', { name: 'common.more' }));
  const streamingItem = within(view.container).getByRole('menuitem', { name: 'chat.duplicate' });
  assert.equal(streamingItem.disabled, true);
  fireEvent.click(streamingItem);
  assert.equal(duplicateCalls, 0);

  view.rerender(React.createElement(ChatHeader, { ...props, isStreamingHere: false }));
  const idleItem = within(view.container).getByRole('menuitem', { name: 'chat.duplicate' });
  assert.equal(idleItem.disabled, false);
  fireEvent.click(idleItem);
  assert.equal(duplicateCalls, 1);
});
