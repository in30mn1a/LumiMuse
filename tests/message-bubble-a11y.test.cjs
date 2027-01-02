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

const { act, cleanup, fireEvent, render, waitFor, within } = require('@testing-library/react');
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

function icon() {
  return React.createElement('span', { 'aria-hidden': 'true' });
}

function loadMessageBubble() {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: key => key }) };
    }
    if (request === '@/components/ui/icons') {
      return new Proxy({}, { get: () => icon });
    }
    if (request === '@/components/chat/ReservedChatImage') {
      return {
        __esModule: true,
        default: ({ src, alt = '', className = '', maxWidth, maxHeight, minWidth, onClick }) => React.createElement('img', {
          src: `blob:${src}`,
          alt,
          className,
          'data-max-width': maxWidth ?? '',
          'data-max-height': maxHeight ?? '',
          'data-min-width': minWidth ?? '',
          onClick,
        }),
      };
    }
    if (request === 'react-markdown') {
      return { __esModule: true, default: ({ children }) => React.createElement('span', null, children) };
    }
    if (request === 'remark-gfm') {
      return { __esModule: true, default: () => {} };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve('../src/components/chat/MessageBubble.tsx');
    delete require.cache[resolved];
    return require('../src/components/chat/MessageBubble.tsx').default;
  } finally {
    Module._load = originalLoad;
  }
}

function assistantMessage() {
  return {
    id: 'assistant-1',
    conversation_id: 'conv-a',
    role: 'assistant',
    content: 'response',
    token_count: 1,
    created_at: '2026-07-10T00:00:00.000Z',
    seq: 1,
    metadata: {
      generatedImages: [{
        id: 'image-1',
        url: '/api/files/generated/image-1.png',
        prompt: 'portrait',
        status: 'ready',
        versions: [
          { id: 'version-1', url: '/api/files/generated/image-1.png', prompt: 'portrait' },
          { id: 'version-2', url: '/api/files/generated/image-2.png', prompt: 'portrait two' },
        ],
        activeVersion: 0,
      }],
    },
  };
}

function renderBubble(overrides = {}) {
  const MessageBubble = loadMessageBubble();
  return render(React.createElement(MessageBubble, {
    message: assistantMessage(),
    characterName: 'Alice',
    avatarUrl: null,
    onSetPrimaryImage() {},
    onDeleteImage() {},
    ...overrides,
  }));
}

test.afterEach(() => cleanup());
test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('generated image thumbnail is keyboard operable and opens the lightbox', async () => {
  const user = userEvent.setup({ document });
  const view = renderBubble();
  const image = await waitFor(() => {
    const element = view.container.querySelector('.generated-image-card img');
    assert.ok(element, 'expected a generated image thumbnail');
    return element;
  });
  const trigger = image.closest('button');
  assert.ok(trigger, 'generated image thumbnail must be rendered as a real button');
  trigger.focus();
  await user.keyboard('{Enter}');

  assert.ok(within(document.body).getByRole('dialog', { name: 'message.imagePreviewTitle' }));
  assert.ok(within(document.body).getByRole('img', { name: 'message.imagePreviewAlt' }));
});

test('image generation controls expose busy state and reject repeated activation for the same message', async () => {
  let generations = 0;
  const view = renderBubble({
    isGeneratingImage: true,
    onGenerateImage: () => { generations += 1; },
  });

  const generateButton = view.getByRole('button', { name: 'imageGen.button' });
  assert.equal(generateButton.disabled, true);
  assert.equal(generateButton.getAttribute('aria-busy'), 'true');

  generateButton.click();
  assert.equal(generations, 0);
});

test('image lightbox traps focus, closes with Escape, and restores thumbnail focus', async () => {
  const user = userEvent.setup({ document });
  const view = renderBubble();
  const image = await waitFor(() => {
    const element = view.container.querySelector('.generated-image-card img');
    assert.ok(element, 'expected a generated image thumbnail');
    return element;
  });
  await user.click(image);
  const dialog = within(document.body).getByRole('dialog', { name: 'message.imagePreviewTitle' });
  const buttons = within(dialog).getAllByRole('button');
  assert.ok(buttons.length >= 2, 'lightbox should expose navigation and close controls');
  const enabledButtons = buttons.filter(button => !button.disabled);

  enabledButtons.at(-1).focus();
  await user.tab();
  assert.ok(document.activeElement === enabledButtons[0], 'Tab from the final control should loop to the first enabled control');

  await user.keyboard('{Escape}');
  assert.equal(within(document.body).queryByRole('dialog'), null);
  assert.ok(document.activeElement === image.closest('button'), 'focus should return to the lightbox trigger');
});

// 用 http://局域网IP 访问时不是安全上下文，浏览器不提供 navigator.clipboard。
function withoutClipboardApi(t, execCommand) {
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const originalExecCommand = document.execCommand;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  document.execCommand = execCommand;
  t.after(() => {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else delete navigator.clipboard;
    document.execCommand = originalExecCommand;
  });
}

// 复制在 await 之后才 setState。点击不包 act 时这次更新走 React 真实的调度器，排进的任务一开头就读
// window.event；机器慢时任务会拖到文件末尾拆掉 jsdom 之后才跑，抛 window is not defined。
async function clickInAct(element) {
  await act(async () => { element.click(); });
}

test('copy falls back to execCommand when the page has no clipboard API', async t => {
  const copied = [];
  withoutClipboardApi(t, command => {
    copied.push({ command, text: document.activeElement?.value });
    return true;
  });
  const view = renderBubble();
  await clickInAct(view.getByRole('button', { name: 'message.copy' }));

  await waitFor(() => assert.ok(view.getByRole('button', { name: 'message.copied' })));
  assert.deepEqual(copied, [{ command: 'copy', text: 'response' }]);
  assert.equal(document.querySelector('textarea'), null, 'the temporary textarea must be removed');
});

test('copy reports failure instead of throwing when every copy method is rejected', async t => {
  withoutClipboardApi(t, () => false);
  const view = renderBubble();
  await clickInAct(view.getByRole('button', { name: 'message.copy' }));

  await waitFor(() => assert.ok(view.getByRole('button', { name: 'message.copyFailed' })));
  assert.equal(document.querySelector('textarea'), null, 'the temporary textarea must be removed');
});

test('selection mode hides the bubble action buttons that touch screens otherwise always show', () => {
  const MessageBubble = loadMessageBubble();
  const props = {
    message: assistantMessage(),
    characterName: 'Alice',
    avatarUrl: null,
    onSetPrimaryImage() {},
    onDeleteImage() {},
    onDelete() {},
    onRegenerate() {},
  };
  const view = render(React.createElement(MessageBubble, props));
  assert.ok(view.getByRole('button', { name: 'message.delete' }));
  assert.ok(view.getByRole('button', { name: 'message.copy' }));

  view.rerender(React.createElement(MessageBubble, { ...props, selectionMode: true }));
  assert.equal(view.queryByRole('button', { name: 'message.delete' }), null);
  assert.equal(view.queryByRole('button', { name: 'message.copy' }), null);
  assert.equal(view.queryByRole('button', { name: 'message.edit' }), null);
});

test('selection mode hides the summary card edit and delete buttons', () => {
  const summary = {
    ...assistantMessage(),
    id: 'summary-1',
    content: 'summary text',
    metadata: { isSummary: true },
  };
  const view = renderBubble({ message: summary, onDelete() {}, onEdit() {} });
  assert.ok(view.getByTitle('memory.delete'));

  const selecting = renderBubble({ message: summary, onDelete() {}, onEdit() {}, selectionMode: true });
  assert.equal(within(selecting.container).queryByTitle('memory.delete'), null);
  assert.equal(within(selecting.container).queryByTitle('memory.edit'), null);
});

test('root viewport permits pinch zoom for image previews', () => {
  const layout = fs.readFileSync(path.join(root, 'src/app/layout.tsx'), 'utf8');
  assert.doesNotMatch(layout, /\bmaximumScale\s*:\s*1(?:\.0+)?\s*[,}]|\buserScalable\s*:\s*false\b/);
});

test('generated image card bounds tall/wide ratios, keeps fallback retry bar outside floating actions, and lightbox allows pinch zoom & backdrop close', async () => {
  const user = userEvent.setup({ document });
  const fallbackMessage = {
    ...assistantMessage(),
    metadata: {
      generatedImages: [{
        id: 'image-1',
        url: '/api/files/generated/image-1.png',
        prompt: 'tall scene',
        status: 'failed',
        error: 'upstream timeout with very long error details that must not widen card',
        versions: [
          { id: 'version-1', url: '/api/files/generated/image-1.png', prompt: 'tall scene' },
        ],
        activeVersion: 0,
      }],
    },
  };
  const view = renderBubble({ message: fallbackMessage });
  const card = view.container.querySelector('.generated-image-card');
  assert.ok(card);
  assert.ok(card.className.includes('w-fit'), 'card should shrink-wrap tall images instead of leaving blank space');

  const thumb = card.querySelector('img');
  assert.equal(thumb.getAttribute('data-max-width'), '22rem');
  assert.equal(thumb.getAttribute('data-max-height'), '28rem');
  assert.equal(thumb.getAttribute('data-min-width'), '7.5rem');

  const retryButton = view.getByRole('button', { name: 'message.imageRetry' });
  const retryBar = retryButton.parentElement;
  assert.ok(retryBar.className.includes('w-0') && retryBar.className.includes('min-w-full'));
  const editPromptButton = view.getByTitle('message.editPromptTitle');
  assert.notEqual(
    retryBar.parentElement,
    editPromptButton.parentElement.parentElement,
    'floating actions must anchor to the image wrapper so they do not cover the top retry bar',
  );

  // 打开灯箱，验证移动端双指缩放与点击空白黑底关闭
  await user.click(thumb);
  const dialog = within(document.body).getByRole('dialog', { name: 'message.imagePreviewTitle' });
  const previewImg = within(dialog).getByRole('img', { name: 'message.imagePreviewAlt' });
  assert.equal(previewImg.getAttribute('data-max-height'), '82dvh');
  assert.ok(previewImg.parentElement.className.includes('touch-pinch-zoom'));

  // 点击图片本体不应关闭灯箱
  await user.click(previewImg);
  assert.ok(within(document.body).getByRole('dialog', { name: 'message.imagePreviewTitle' }));

  // 点击黑底容器关闭灯箱
  await user.click(dialog.firstElementChild);
  assert.equal(within(document.body).queryByRole('dialog', { name: 'message.imagePreviewTitle' }), null);
});

test('user image attachment row uses items-start so mixed ratios do not stretch shorter thumbnails', () => {
  const userMessage = {
    ...assistantMessage(),
    id: 'user-1',
    role: 'user',
    content: 'look at these',
    metadata: {
      attachments: [
        { type: 'image', name: 'wide.png', url: '/api/files/attachments/wide.png' },
        { type: 'image', name: 'tall.png', url: '/api/files/attachments/tall.png' },
      ],
    },
  };
  const view = renderBubble({ message: userMessage });
  const wideImg = view.getByAltText('wide.png');
  assert.ok(wideImg.parentElement.className.includes('items-start'));
});

test('generated image preview switches versions on single swipes and leaves multi-touch or zoom gestures to the browser', async t => {
  const previousViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  const viewport = Object.assign(new window.EventTarget(), { scale: 1 });
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
  t.after(() => {
    cleanup();
    if (previousViewport) Object.defineProperty(window, 'visualViewport', previousViewport);
    else delete window.visualViewport;
  });
  const zoomTo = scale => act(() => {
    viewport.scale = scale;
    viewport.dispatchEvent(new window.Event('resize'));
  });

  const user = userEvent.setup({ document });
  const view = renderBubble();
  await user.click(view.getByRole('button', { name: 'message.imageOpenTitle: portrait' }));
  const dialog = within(document.body).getByRole('dialog', { name: 'message.imagePreviewTitle' });
  const preview = () => within(dialog).getByRole('img', { name: 'message.imagePreviewAlt' });
  preview().parentElement.getBoundingClientRect = () => ({ left: 100, width: 200 });
  const source = () => preview().getAttribute('src');
  const pointer = (type, x, isPrimary = true) => {
    const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: 100 });
    Object.defineProperty(event, 'isPrimary', { value: isPrimary });
    fireEvent(preview(), event);
  };
  const swipe = () => {
    pointer('pointerdown', 200);
    pointer('pointerup', 110);
  };

  assert.match(source(), /image-1\.png$/);
  pointer('pointerdown', 200);
  pointer('pointerdown', 300, false);
  pointer('pointerup', 110);
  pointer('pointerup', 390, false);
  fireEvent.click(preview(), { clientX: 240 });
  assert.match(source(), /image-1\.png$/);

  zoomTo(2);
  assert.ok(!preview().parentElement.classList.contains('touch-pan-y'));
  swipe();
  fireEvent.click(preview(), { clientX: 240 });
  assert.match(source(), /image-1\.png$/);

  zoomTo(1);
  assert.ok(preview().parentElement.classList.contains('touch-pan-y'));
  pointer('pointerdown', 200);
  pointer('pointercancel', 160);
  pointer('pointerup', 110);
  assert.match(source(), /image-1\.png$/);
  swipe();
  fireEvent.click(preview(), { clientX: 110 });
  assert.match(source(), /image-2\.png$/);

  pointer('pointerdown', 110);
  pointer('pointerup', 110);
  fireEvent.click(preview(), { clientX: 110 });
  assert.match(source(), /image-1\.png$/);
});

test('generated image card exposes prompt-derived alt text, truncates long prompts, falls back when blank, and labels hover icon buttons', () => {
  const longPrompt = `  ${'sunset over snowy mountains '.repeat(8)}  `;
  const expectedTruncated = `${longPrompt.trim().replace(/\s+/g, ' ').slice(0, 119)}…`;
  assert.equal(expectedTruncated.length, 120);

  const longPromptMessage = {
    ...assistantMessage(),
    metadata: {
      generatedImages: [{
        id: 'image-long',
        url: '/api/files/generated/long.png',
        prompt: longPrompt,
        status: 'ready',
        versions: [{ id: 'v1', url: '/api/files/generated/long.png', prompt: longPrompt }],
        activeVersion: 0,
      }],
    },
  };
  const longView = renderBubble({ message: longPromptMessage });
  const longImg = longView.getByRole('img', { name: expectedTruncated });
  assert.equal(longImg.getAttribute('alt'), expectedTruncated);
  assert.ok(longView.getByRole('button', { name: `message.imageOpenTitle: ${expectedTruncated}` }));

  for (const label of ['message.editPromptTitle', 'message.regenerateTitle', 'message.imageDeleteTitle']) {
    const button = longView.getByRole('button', { name: label });
    assert.equal(button.getAttribute('type'), 'button');
    assert.equal(button.getAttribute('aria-label'), label);
  }
  longView.unmount();

  const blankPromptMessage = {
    ...assistantMessage(),
    metadata: {
      generatedImages: [{
        id: 'image-blank',
        url: '/api/files/generated/blank.png',
        prompt: '   \n\t  ',
        status: 'ready',
        versions: [{ id: 'v1', url: '/api/files/generated/blank.png', prompt: '   \n\t  ' }],
        activeVersion: 0,
      }],
    },
  };
  const blankView = renderBubble({ message: blankPromptMessage });
  const blankImg = blankView.getByRole('img', { name: 'message.imageOpenTitle' });
  assert.equal(blankImg.getAttribute('alt'), 'message.imageOpenTitle');
  assert.ok(blankView.getByRole('button', { name: 'message.imageOpenTitle' }));
});

test('summary card edit and delete icon buttons expose accessible names and button type', () => {
  const summary = {
    ...assistantMessage(),
    id: 'summary-a11y',
    content: 'summary text',
    metadata: { isSummary: true },
  };
  const view = renderBubble({ message: summary, onEdit() {}, onDelete() {} });
  for (const label of ['memory.edit', 'memory.delete']) {
    const button = view.getByRole('button', { name: label });
    assert.equal(button.getAttribute('type'), 'button');
    assert.equal(button.getAttribute('aria-label'), label);
  }
});

test('branch button renders for user and assistant messages, respects branchDisabled, and is omitted on summary cards', async () => {
  const user = userEvent.setup({ document });
  const branchedIds = [];

  const assistantView = renderBubble({
    onBranchFromHere: id => branchedIds.push(id),
  });
  const assistantBranchBtn = assistantView.getByRole('button', { name: 'message.branchFromHere' });
  assert.equal(assistantBranchBtn.disabled, false);
  await user.click(assistantBranchBtn);
  assert.deepEqual(branchedIds, ['assistant-1']);
  assistantView.unmount();

  const disabledView = renderBubble({
    message: { ...assistantMessage(), id: 'user-1', role: 'user', metadata: {} },
    onBranchFromHere: id => branchedIds.push(id),
    branchDisabled: true,
  });
  const userBranchBtn = disabledView.getByRole('button', { name: 'message.branchFromHere' });
  assert.equal(userBranchBtn.disabled, true);
  await user.click(userBranchBtn);
  assert.deepEqual(branchedIds, ['assistant-1']);
  disabledView.unmount();

  const summaryView = renderBubble({
    message: { ...assistantMessage(), id: 'sum-1', role: 'system', metadata: { isSummary: true } },
    onBranchFromHere: id => branchedIds.push(id),
  });
  assert.equal(summaryView.queryByRole('button', { name: 'message.branchFromHere' }), null);
});

test('inline edit shows Save & Regenerate only on user messages, supports Ctrl+Shift+Enter, and keeps draft on failure', async () => {
  const user = userEvent.setup({ document });
  const editCalls = [];
  const regenCalls = [];
  let regenResult = false;

  const userMsg = {
    id: 'user-edit-1',
    conversation_id: 'conv-a',
    role: 'user',
    content: 'original prompt',
    token_count: 2,
    created_at: '2026-07-10T00:00:00.000Z',
    seq: 1,
    metadata: {},
  };

  const view = renderBubble({
    message: userMsg,
    onEdit: (id, content) => {
      editCalls.push({ id, content });
      return true;
    },
    onEditAndRegenerate: (id, content) => {
      regenCalls.push({ id, content });
      return regenResult;
    },
  });

  await user.click(view.getByRole('button', { name: 'message.edit' }));
  const textarea = view.getByRole('textbox');
  const saveRegenBtn = view.getByRole('button', { name: 'message.saveAndRegenerate' });
  assert.ok(saveRegenBtn);

  // Edit draft and click Save & Regenerate when save fails -> keeps editor open with draft
  fireEvent.change(textarea, { target: { value: 'revised draft' } });
  await act(async () => {
    fireEvent.click(saveRegenBtn);
  });
  assert.deepEqual(regenCalls, [{ id: 'user-edit-1', content: 'revised draft' }]);
  assert.equal(view.getByRole('textbox').value, 'revised draft');

  // Now allow save to succeed and trigger via Ctrl+Shift+Enter -> closes editor
  regenResult = true;
  await act(async () => {
    fireEvent.keyDown(view.getByRole('textbox'), { key: 'Enter', ctrlKey: true, shiftKey: true });
  });
  assert.equal(view.queryByRole('textbox'), null);
  assert.equal(regenCalls.length, 2);
  assert.equal(editCalls.length, 0);

  // Re-open editor and trigger Ctrl+Enter (without Shift) -> calls onEdit only
  await user.click(view.getByRole('button', { name: 'message.edit' }));
  await act(async () => {
    fireEvent.keyDown(view.getByRole('textbox'), { key: 'Enter', ctrlKey: true });
  });
  assert.equal(view.queryByRole('textbox'), null);
  assert.equal(editCalls.length, 1);
  assert.equal(regenCalls.length, 2);
  view.unmount();

  // Assistant message must NOT render Save & Regenerate button
  const assistantView = renderBubble({
    onEdit: () => true,
    onEditAndRegenerate: () => true,
  });
  await user.click(assistantView.getByRole('button', { name: 'message.edit' }));
  assert.equal(assistantView.queryByRole('button', { name: 'message.saveAndRegenerate' }), null);
});

test('inline edit hides keyboard shortcut hints on mobile across user, assistant, and summary editors', async () => {
  const postcss = require('postcss');
  const tailwindcss = require('@tailwindcss/postcss');
  const user = userEvent.setup({ document });

  // 1. User message editor
  const userView = renderBubble({
    message: {
      ...assistantMessage(),
      id: 'user-mobile-hint',
      role: 'user',
      content: 'hello',
      metadata: {},
    },
    onEdit: () => true,
    onEditAndRegenerate: () => true,
  });
  await user.click(userView.getByRole('button', { name: 'message.edit' }));
  const userHint = userView.getByText('message.editKeyHintUser');
  assert.ok(userHint.classList.contains('hidden'));
  assert.ok(userHint.classList.contains('md:inline'));
  assert.ok(userHint.classList.contains('desktop-key-hint'));
  userView.unmount();

  // 2. Assistant message editor
  const assistantView = renderBubble({
    onEdit: () => true,
  });
  await user.click(assistantView.getByRole('button', { name: 'message.edit' }));
  const assistantHint = assistantView.getByText('message.editKeyHint');
  assert.ok(assistantHint.classList.contains('hidden'));
  assert.ok(assistantHint.classList.contains('md:inline'));
  assert.ok(assistantHint.classList.contains('desktop-key-hint'));
  assistantView.unmount();

  // 3. Summary card editor
  const summaryView = renderBubble({
    message: {
      ...assistantMessage(),
      id: 'sum-mobile-hint',
      role: 'system',
      content: 'summary body',
      metadata: { isSummary: true },
    },
    onEdit: () => true,
  });
  await user.click(summaryView.getByRole('button', { name: 'memory.edit' }));
  const summaryHintContainer = summaryView.getByText('message.editKeyHint').parentElement;
  assert.ok(summaryHintContainer);
  assert.ok(summaryHintContainer.classList.contains('hidden'));
  assert.ok(summaryHintContainer.classList.contains('md:flex'));
  assert.ok(summaryHintContainer.classList.contains('desktop-key-hint'));
  summaryView.unmount();

  // 4. Compiled globals.css hides .desktop-key-hint outside @layer for narrow viewports and touch-only devices
  const globalsPath = path.join(root, 'src/app/globals.css');
  const compiled = await postcss([tailwindcss()]).process(fs.readFileSync(globalsPath, 'utf8'), { from: globalsPath });
  const cssRoot = postcss.parse(compiled.css);
  let foundHideRule = false;
  cssRoot.walkRules(rule => {
    if (!rule.selectors.includes('.desktop-key-hint')) return;
    let inLayer = false;
    const media = [];
    for (let cur = rule.parent; cur; cur = cur.parent) {
      if (cur.type === 'atrule' && cur.name === 'layer') inLayer = true;
      if (cur.type === 'atrule' && cur.name === 'media') media.push(cur.params.replace(/\s+/g, ' ').trim());
    }
    if (inLayer || media.length !== 1) return;
    const branches = media[0].split(',').map(part => part.replace(/\s/g, '')).sort();
    if (branches.join(',') !== '(hover:none)and(pointer:coarse),(max-width:767px)') return;
    rule.walkDecls('display', decl => {
      if (decl.value === 'none') foundHideRule = true;
    });
  });
  assert.ok(
    foundHideRule,
    'expected an unlayered globals.css rule hiding .desktop-key-hint under @media (max-width: 767px), (hover: none) and (pointer: coarse)',
  );
});
