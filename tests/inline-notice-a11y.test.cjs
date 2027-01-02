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
const originalResolve = Module._resolveFilename;
const originalLoad = Module._load;

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolve.call(this, request, parent, isMain, options);
};

function loadTs(module, filename) {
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
}

require.extensions['.ts'] = loadTs;
require.extensions['.tsx'] = loadTs;

const en = require('../src/lib/i18n.ts').default.en;
const t = key => en[key] ?? key;

function icon() {
  return React.createElement('span', { 'aria-hidden': 'true' });
}

function loadComponent(modulePath, extraMocks = {}) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(extraMocks, request)) {
      return extraMocks[request];
    }
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t }) };
    }
    if (request === '@/components/ui/Toast') {
      return { useToast: () => ({ showToast() {} }) };
    }
    if (request === '@/components/ui/icons') {
      return new Proxy({}, { get: () => icon });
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
  Module._resolveFilename = originalResolve;
  Module._load = originalLoad;
  delete require.extensions['.ts'];
  delete require.extensions['.tsx'];
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('InlineNotice keeps a persistent live region when empty and maps tones to ARIA roles when populated', () => {
  const InlineNotice = loadComponent('../src/components/ui/InlineNotice.tsx').default;

  const view = render(
    React.createElement(InlineNotice, { tone: 'error', id: 'demo-error', className: 'mt-2 text-red-500' }, null),
  );
  const emptyNode = view.container.querySelector('#demo-error');
  assert.ok(emptyNode, 'empty InlineNotice must remain mounted in the DOM');
  assert.equal(emptyNode.tagName, 'P');
  assert.equal(emptyNode.getAttribute('aria-live'), 'assertive');
  assert.equal(emptyNode.getAttribute('aria-atomic'), 'true');
  assert.equal(emptyNode.getAttribute('role'), null);
  assert.equal(emptyNode.className, 'sr-only');
  assert.equal(view.queryByRole('alert'), null);

  view.rerender(
    React.createElement(InlineNotice, { tone: 'error', id: 'demo-error', className: 'mt-2 text-red-500' }, 'Upload failed'),
  );
  const alert = view.getByRole('alert');
  assert.equal(alert.id, 'demo-error');
  assert.equal(alert.getAttribute('aria-live'), 'assertive');
  assert.equal(alert.getAttribute('aria-atomic'), 'true');
  assert.equal(alert.className, 'mt-2 text-red-500');
  assert.equal(alert.textContent, 'Upload failed');

  for (const tone of ['status', 'warning', 'success']) {
    view.rerender(
      React.createElement(InlineNotice, { tone, as: 'span', className: 'text-xs' }, `${tone} message`),
    );
    const status = view.getByRole('status');
    assert.equal(status.tagName, 'SPAN');
    assert.equal(status.getAttribute('aria-live'), 'polite');
    assert.equal(status.getAttribute('aria-atomic'), 'true');
    assert.equal(status.textContent, `${tone} message`);
  }
});

test('AgentModelSettings links #agent-context-window to #agent-context-window-error when invalid', () => {
  const AgentModelSettings = loadComponent('../src/components/agent/AgentModelSettings.tsx').default;
  const originalFetch = global.fetch;
  global.fetch = async url => {
    if (String(url).includes('/api/settings')) {
      return new Response(JSON.stringify({ model: 'gpt-4o', agent_context_window: 272000 }), { status: 200 });
    }
    if (String(url).includes('/api/providers')) {
      return new Response(JSON.stringify({ providers: [] }), { status: 200 });
    }
    if (String(url).includes('/api/models')) {
      return new Response(JSON.stringify({ models: ['gpt-4o'] }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  try {
    function Harness() {
      const [state, setState] = React.useState({
        saved: {
          agent_provider_id: '',
          agent_model: '',
          agent_reasoning_effort: 'default',
          agent_context_window: '272000',
        },
        value: {
          agent_provider_id: '',
          agent_model: '',
          agent_reasoning_effort: 'default',
          agent_context_window: '272000',
        },
      });
      return React.createElement(AgentModelSettings, {
        state,
        onStateChange: setState,
        onSaved() {},
        saving: false,
        onSaveStart: () => true,
        onSaveEnd() {},
      });
    }

    const view = render(React.createElement(Harness));
    const input = view.container.querySelector('#agent-context-window');
    assert.ok(input);
    assert.equal(input.getAttribute('aria-invalid'), 'false');
    assert.equal(input.getAttribute('aria-describedby'), 'agent-context-window-hint');
    assert.equal(view.queryByRole('alert'), null);

    fireEvent.change(input, { target: { value: '0' } });
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    assert.equal(input.getAttribute('aria-describedby'), 'agent-context-window-error agent-context-window-hint');
    const errorEl = view.getByRole('alert');
    assert.equal(errorEl.id, 'agent-context-window-error');
    assert.match(errorEl.textContent, /1/);
    assert.match(errorEl.textContent, /100,000,000/);

    fireEvent.change(input, { target: { value: '128000' } });
    assert.equal(input.getAttribute('aria-invalid'), 'false');
    assert.equal(input.getAttribute('aria-describedby'), 'agent-context-window-hint');
    assert.equal(view.queryByRole('alert'), null);
  } finally {
    global.fetch = originalFetch;
  }
});

test('WorksEntryEditor sets aria-invalid, aria-describedby, and moves focus to invalid title or aliases field', () => {
  const WorksEntryEditor = loadComponent('../src/components/memories/WorksEntryEditor.tsx').default;
  const { WORK_FIELD_LIMITS } = require('../src/lib/works-catalog-text.ts');

  const view = render(React.createElement(WorksEntryEditor, {
    entry: null,
    onClose() {},
    onSave: async () => null,
  }));

  const dialog = within(document.body).getByRole('dialog');
  const titleInput = within(dialog).getByLabelText(t('works.field.title'));
  const aliasesInput = within(dialog).getByLabelText(t('works.field.aliases'));
  const saveButton = within(dialog).getByRole('button', { name: t('common.save') });

  // Submit with empty title: title gets aria-invalid + aria-describedby + focus
  saveButton.focus();
  fireEvent.click(saveButton);
  const titleError = within(dialog).getByRole('alert');
  assert.equal(titleError.id, 'works-entry-error');
  // 提示在固定底栏里，不在滚动区内：矮屏上焦点回到名称时也看得见
  const scrollArea = dialog.querySelector('form .overflow-y-auto');
  assert.ok(scrollArea && !scrollArea.contains(titleError));
  assert.equal(titleInput.getAttribute('aria-invalid'), 'true');
  assert.equal(titleInput.getAttribute('aria-describedby'), 'works-entry-error');
  assert.equal(aliasesInput.getAttribute('aria-invalid'), null);
  assert.ok(document.activeElement === titleInput, 'focus should move to invalid title input');

  // Provide valid title + too many aliases: aliases gets aria-invalid + aria-describedby + focus
  fireEvent.change(titleInput, { target: { value: 'Spirited Away' } });
  const tooManyAliases = Array.from({ length: WORK_FIELD_LIMITS.aliases + 1 }, (_, i) => `Alias ${i + 1}`).join('\n');
  fireEvent.change(aliasesInput, { target: { value: tooManyAliases } });
  saveButton.focus();
  fireEvent.click(saveButton);

  const aliasesError = within(dialog).getByRole('alert');
  assert.equal(aliasesError.id, 'works-entry-error');
  assert.equal(aliasesInput.getAttribute('aria-invalid'), 'true');
  assert.equal(aliasesInput.getAttribute('aria-describedby'), 'works-entry-error');
  assert.equal(titleInput.getAttribute('aria-invalid'), null);
  assert.ok(document.activeElement === aliasesInput, 'focus should move to invalid aliases textarea');
});

test('all 14 inline status and error locations adopt InlineNotice', () => {
  const files = [
    'src/components/chat/ChatInput.tsx',
    'src/components/chat/ImageGenCard.tsx',
    'src/components/agent/AgentComposer.tsx',
    'src/components/agent/AgentModelSettings.tsx',
    'src/components/settings/ApiSettingsSection.tsx',
    'src/components/settings/memory/MemoryEngineSection.tsx',
    'src/components/settings/memory/MemoryIndexPanel.tsx',
    'src/components/settings/memory/MemoryProfilePanel.tsx',
    'src/components/settings/NaiAccountBalance.tsx',
    'src/components/memories/MemoryList.tsx',
    'src/app/characters/[id]/page.tsx',
    'src/components/settings/MaintenanceSection.tsx',
    'src/components/sidebar/Sidebar.tsx',
    'src/components/search/GlobalSearch.tsx',
  ];

  for (const rel of files) {
    const source = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.match(source, /import InlineNotice from '@\/components\/ui\/InlineNotice';/, `${rel} should import InlineNotice`);
    assert.match(source, /<InlineNotice\b/, `${rel} should render InlineNotice`);
  }
});

function loadImageGenCard() {
  return loadComponent('../src/components/chat/ImageGenCard.tsx', {
    '@/components/chat/ReservedChatImage': {
      __esModule: true,
      default: () => React.createElement('div', { 'data-testid': 'image' }),
    },
    '@/components/chat/ImageLightbox': {
      __esModule: true,
      default: () => null,
    },
  }).ImageGenCard;
}

test('ImageGenCard only announces a failure with role=alert when it happens after mount, not on historical failures', () => {
  const ImageGenCard = loadImageGenCard();
  const baseProps = {
    allImages: [],
    initialIndex: 0,
    messageId: 'msg-1',
  };

  // 1) 历史失败（打开对话/滚动时直接以 failed 挂载）：照常显示文字，但不带 role="alert"
  const historical = render(React.createElement(ImageGenCard, {
    ...baseProps,
    img: { id: 'img-hist', prompt: 'sunset', status: 'failed', error: 'historical upstream error' },
  }));
  const textMatches = historical.getAllByText('historical upstream error');
  assert.ok(textMatches.length >= 1, '历史失败原因仍应在界面上可见');
  for (const node of textMatches) {
    assert.ok(node.closest('[role="alert"]') === null, '历史失败文案不能位于 role="alert" 内');
    assert.ok(node.closest('[aria-live="assertive"]') === null, '历史失败文案不能位于 aria-live="assertive" 内');
  }
  assert.equal(historical.queryByRole('alert'), null);
  historical.unmount();

  // 2) 当前会话内生成：pending_image -> failed，转为失败时播报一次
  const live = render(React.createElement(ImageGenCard, {
    ...baseProps,
    img: { id: 'img-live', prompt: 'sunset', status: 'pending_image' },
  }));
  assert.equal(live.queryByRole('alert'), null);

  live.rerender(React.createElement(ImageGenCard, {
    ...baseProps,
    img: { id: 'img-live', prompt: 'sunset', status: 'failed', error: 'upstream timeout' },
  }));
  const alert = live.getByRole('alert');
  assert.ok(alert.textContent.includes('upstream timeout'), `role="alert" 应包含失败原因，实际：${alert.textContent}`);

  // 再次因无关状态重渲染，不能产生第二个 alert 或清空后重播
  live.rerender(React.createElement(ImageGenCard, {
    ...baseProps,
    isGenerating: true,
    img: { id: 'img-live', prompt: 'sunset', status: 'failed', error: 'upstream timeout' },
  }));
  assert.equal(live.getAllByRole('alert').length, 1);
  live.unmount();

  // 3) 已有图片重生成失败（带兜底 URL 的失败条）：首次挂载为 failed 不播报，重生成 pending -> failed 播报
  const fallbackHistory = render(React.createElement(ImageGenCard, {
    ...baseProps,
    img: { id: 'img-regen-hist', url: '/generated/old.png', prompt: 'sunset', status: 'failed', error: 'old regen error' },
  }));
  assert.equal(fallbackHistory.queryByRole('alert'), null);
  assert.ok(fallbackHistory.getByText('old regen error'));
  fallbackHistory.unmount();

  const fallbackLive = render(React.createElement(ImageGenCard, {
    ...baseProps,
    img: { id: 'img-regen-live', url: '/generated/old.png', prompt: 'sunset', status: 'pending_image' },
  }));
  fallbackLive.rerender(React.createElement(ImageGenCard, {
    ...baseProps,
    img: { id: 'img-regen-live', url: '/generated/old.png', prompt: 'sunset', status: 'failed', error: 'regen boom' },
  }));
  const fallbackAlert = fallbackLive.getByRole('alert');
  assert.ok(fallbackAlert.textContent.includes('regen boom'), '重生成刚失败时应播报一次');
});

test('persistent Toast viewport stays clickable and exposed to screen readers when opened before or during a Modal', () => {
  const { ToastProvider, useToast } = loadComponent('../src/components/ui/Toast.tsx');
  const Modal = loadComponent('../src/components/ui/Modal.tsx').default;

  function ToastControls() {
    const { showToast } = useToast();
    return React.createElement('div', null,
      React.createElement('button', { type: 'button', onClick: () => showToast('pre-modal info', 'success') }, 'pre toast'),
    );
  }

  function InModalActions() {
    const { showToast } = useToast();
    return React.createElement('div', null,
      React.createElement('button', { type: 'button', onClick: () => showToast('in-modal saved', 'success') }, 'in-modal toast'),
      React.createElement('button', { type: 'button', onClick: () => showToast('in-modal error', 'error') }, 'in-modal error'),
    );
  }

  function Harness() {
    const [modalOpen, setModalOpen] = React.useState(false);
    return React.createElement(ToastProvider, null,
      React.createElement('div', { id: 'app-root' },
        React.createElement('button', { type: 'button', onClick: () => setModalOpen(true) }, 'open modal'),
        React.createElement(ToastControls),
      ),
      modalOpen ? React.createElement(Modal, { open: true, onClose: () => setModalOpen(false), title: 'Dialog' },
        React.createElement(InModalActions),
      ) : null,
    );
  }

  const originalSetTimeout = global.setTimeout;
  global.setTimeout = () => 0;
  try {
    render(React.createElement(Harness));

    // Toast 容器常驻且作为 body 直接子节点带 data-modal-exempt
    const bodyToastRoot = Array.from(document.body.children).find(el => el.getAttribute('data-modal-exempt') === 'true');
    assert.ok(bodyToastRoot, '常驻 Toast 根节点必须直接挂在 body 下并带 data-modal-exempt="true"');

    // 弹窗打开前先触发一条提示，再打开弹窗
    fireEvent.click(within(document.body).getByRole('button', { name: 'pre toast' }));
    fireEvent.click(within(document.body).getByRole('button', { name: 'open modal' }));

    const dialog = within(document.body).getByRole('dialog');
    assert.ok(dialog !== null, '弹窗已打开');

    const assertToastExposed = () => {
      assert.equal(bodyToastRoot.hasAttribute('inert'), false, 'Toast 容器不能被 inert');
      assert.equal(bodyToastRoot.getAttribute('aria-hidden'), null, 'Toast 容器不能带 aria-hidden');
      assert.ok(bodyToastRoot.closest('[aria-hidden="true"]') === null, 'Toast 容器祖先不能被 aria-hidden');
      for (const region of [within(document.body).getByRole('status'), within(document.body).getByRole('alert')]) {
        assert.equal(region.closest('[aria-hidden="true"]'), null, 'Toast live region 不能被 aria-hidden 祖先遮蔽');
        assert.equal(region.hasAttribute('inert'), false);
      }
    };
    assertToastExposed();

    // 弹窗打开前出现的提示：弹窗期间仍可被读屏读到，关闭按钮仍可点击
    const statusRegion = within(document.body).getByRole('status');
    assert.ok(statusRegion.textContent.includes('pre-modal info'));
    fireEvent.click(within(statusRegion).getByRole('button', { name: t('common.close') }));
    assert.ok(statusRegion.textContent.trim() === '', '弹窗打开期间应能关闭弹窗前出现的提示');

    // 弹窗内触发的成功与错误提示：播报容器不被遮蔽，且都能点击关闭
    fireEvent.click(within(dialog).getByRole('button', { name: 'in-modal toast' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'in-modal error' }));
    assertToastExposed();
    assert.ok(statusRegion.textContent.includes('in-modal saved'));
    const alertRegion = within(document.body).getByRole('alert');
    assert.ok(alertRegion.textContent.includes('in-modal error'));

    for (const region of [statusRegion, alertRegion]) {
      fireEvent.click(within(region).getByRole('button', { name: t('common.close') }));
      assert.equal(region.textContent.trim(), '', '弹窗打开期间弹出的提示应能点击关闭');
    }
  } finally {
    global.setTimeout = originalSetTimeout;
  }
});

test('WorksEntryEditor avoids nested scrollbar containers on short screens', () => {
  const WorksEntryEditor = loadComponent('../src/components/memories/WorksEntryEditor.tsx').default;
  render(React.createElement(WorksEntryEditor, {
    entry: null,
    onClose() {},
    onSave: async () => null,
  }));

  const dialog = within(document.body).getByRole('dialog');
  const overlay = dialog.parentElement;
  assert.ok(overlay !== null, 'dialog has an overlay parent');

  // 外层 dialog / overlay 不应同时挂 overflow-y-auto，只保留表单内部一层纵向滚动
  assert.doesNotMatch(dialog.className, /\boverflow-y-auto\b/, `dialog 不应再带 overflow-y-auto：${dialog.className}`);

  const scrollContainers = Array.from(dialog.querySelectorAll('form, form *')).filter(el =>
    el.className.split(/\s+/).some(cls => cls === 'overflow-y-auto' || cls === 'overflow-auto'),
  );
  assert.equal(scrollContainers.length, 1, `片单编辑器内部应恰好有一个纵向滚动容器，实际 ${scrollContainers.length} 个`);
  const scroller = scrollContainers[0];
  assert.ok(/\bmin-h-0\b/.test(scroller.className), '滚动容器需要 min-h-0 才能在 flex 高度约束下收缩');

  // 底部保存/取消按钮位于滚动容器之外的固定底栏，不被滚走
  const saveButton = within(dialog).getByRole('button', { name: t('common.save') });
  assert.ok(!scroller.contains(saveButton), '保存按钮应在内部滚动区之外，避免跟随滚动或被双滚动条裁切');
});
