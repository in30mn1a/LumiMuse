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
const { act, cleanup, fireEvent, render, waitFor } = require('@testing-library/react');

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

const originalMatchMedia = window.matchMedia;

// 只让触屏媒体查询按场景返回，其余查询保持不匹配
function stubMatchMedia(coarse) {
  window.matchMedia = query => ({
    matches: coarse && query.includes('pointer: coarse'),
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  });
}

test.afterEach(() => {
  cleanup();
  window.matchMedia = originalMatchMedia;
});
// 上传相关用例有在 act 之外完成的状态更新，拆 DOM 前要等 React 调度排空
test.after(() => cleanupReactDomTestEnvironment(restoreDom));

function renderInput(sent, overrides = {}) {
  const ChatInput = loadChatInput();
  const view = render(React.createElement(ChatInput, {
    onSend(content) { sent.push(content); },
    onStop() {},
    disabled: false,
    isGenerating: false,
    currentModel: 'model-a',
    onModelChange() {},
    modelList: ['model-a'],
    ...overrides,
  }));
  const textarea = view.getByRole('textbox');
  fireEvent.change(textarea, { target: { value: 'hello' } });
  return { view, textarea };
}

test('pointer-fine devices send on plain Enter', () => {
  stubMatchMedia(false);
  const sent = [];
  const { textarea } = renderInput(sent);

  fireEvent.keyDown(textarea, { key: 'Enter' });

  assert.deepEqual(sent, ['hello']);
});

test('pointer-fine devices keep Shift+Enter as a newline', () => {
  stubMatchMedia(false);
  const sent = [];
  const { textarea } = renderInput(sent);

  fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });

  assert.deepEqual(sent, []);
});

test('touch devices treat Enter as a newline instead of sending', () => {
  stubMatchMedia(true);
  const sent = [];
  const { textarea } = renderInput(sent);

  const notPrevented = fireEvent.keyDown(textarea, { key: 'Enter' });

  assert.deepEqual(sent, []);
  // 未 preventDefault，浏览器才会插入换行
  assert.equal(notPrevented, true);
});

test('touch devices still send through the send button', () => {
  stubMatchMedia(true);
  const sent = [];
  const { view } = renderInput(sent);

  fireEvent.click(view.getByRole('button', { name: 'input.send' }));

  assert.deepEqual(sent, ['hello']);
  assert.equal(view.getByRole('textbox').value, '');
  assert.equal(view.getByRole('button', { name: 'input.send' }).disabled, true);
});

test('stop preserves the draft and does not invoke send', () => {
  const sent = [];
  let stopped = 0;
  const { view, textarea } = renderInput(sent, { isGenerating: true, onStop() { stopped += 1; } });
  fireEvent.click(view.getByRole('button', { name: 'input.stop' }));
  assert.equal(stopped, 1);
  assert.deepEqual(sent, []);
  assert.equal(textarea.value, 'hello');
});

test('disabled send preserves the draft', () => {
  const sent = [];
  const { view, textarea } = renderInput(sent, { disabled: true });
  fireEvent.click(view.getByRole('button', { name: 'input.send' }));
  assert.deepEqual(sent, []);
  assert.equal(textarea.value, 'hello');
});

test('model and reasoning pickers retain keyboard selection and trigger focus', async () => {
  const models = [];
  const efforts = [];
  const { view } = renderInput([], {
    modelList: ['model-a', 'model-b'],
    onModelChange: model => models.push(model),
    onReasoningEffortChange: effort => efforts.push(effort),
  });
  const modelTrigger = view.getByRole('button', { name: 'model-a' });
  fireEvent.click(modelTrigger);
  const selectedModel = view.getByRole('option', { name: 'model-a' });
  await waitFor(() => assert.ok(document.activeElement === selectedModel, 'selected model receives focus'));
  fireEvent.keyDown(selectedModel, { key: 'ArrowDown' });
  const nextModel = view.getByRole('option', { name: 'model-b' });
  assert.ok(document.activeElement === nextModel, 'ArrowDown moves focus to the next model');
  fireEvent.keyDown(nextModel, { key: 'Enter' });
  assert.deepEqual(models, ['model-b']);
  assert.ok(document.activeElement === modelTrigger, 'selection returns focus to the model trigger');
  const effortTrigger = view.getByRole('button', { name: /^input.reasoningEffort: / });
  fireEvent.click(effortTrigger);
  fireEvent.keyDown(view.getByRole('option', { name: 'high' }), { key: 'Enter' });
  assert.deepEqual(efforts, ['high']);
  assert.ok(document.activeElement === effortTrigger, 'selection returns focus to the reasoning trigger');
  assert.equal(view.queryByRole('listbox'), null);
});

test('desktop IME Enter preserves the draft until composition ends', () => {
  stubMatchMedia(false);
  const sent = [];
  const { textarea } = renderInput(sent);
  fireEvent.compositionStart(textarea);
  assert.equal(fireEvent.keyDown(textarea, { key: 'Enter' }), true);
  assert.deepEqual(sent, []);
  assert.equal(textarea.value, 'hello');
  fireEvent.compositionEnd(textarea);
  fireEvent.keyDown(textarea, { key: 'Enter' });
  assert.deepEqual(sent, ['hello']);
});

for (const event of [{ isComposing: true }, { keyCode: 229 }]) {
  test(`desktop IME native Enter guard ${JSON.stringify(event)}`, () => {
    stubMatchMedia(false);
    const sent = [];
    const { textarea } = renderInput(sent);
    assert.equal(fireEvent.keyDown(textarea, { key: 'Enter', ...event }), true);
    assert.deepEqual(sent, []);
    assert.equal(textarea.value, 'hello');
  });
}

// ---- 附件上传中 ----

// 卡住上传：返回的 finish 放行；请求被取消时按浏览器行为以 AbortError 失败。
function holdUploads(t) {
  const originalFetch = global.fetch;
  const originalReader = global.FileReader;
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  const uploaded = [];
  global.fetch = async (_url, init) => {
    const name = init.body.get('avatar').name;
    uploaded.push(name);
    await Promise.race([
      gate,
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
    ]);
    return new Response(JSON.stringify({ url: `/api/files/attachments/${name}` }), { headers: { 'Content-Type': 'application/json' } });
  };
  global.FileReader = class {
    readAsDataURL() { this.result = 'data:image/png;base64,QQ=='; this.onload(); }
  };
  t.after(() => {
    global.fetch = originalFetch;
    global.FileReader = originalReader;
  });
  return { finish: () => act(async () => { finish(); await gate; }), uploaded };
}

function attach(view, ...names) {
  const files = names.map(name => new File(['x'], name, { type: name.endsWith('.png') ? 'image/png' : 'text/plain' }));
  fireEvent.change(view.container.querySelector('input[type=file]'), { target: { files } });
}

test('a message cannot be sent while its image is still uploading, so the image is not left behind', async t => {
  stubMatchMedia(false);
  const upload = holdUploads(t);
  const sent = [];
  const { view, textarea } = renderInput([], { onSend: (content, attachments) => sent.push([content, attachments]) });
  attach(view, 'photo.png');
  await view.findByText('input.attachUploading');

  fireEvent.keyDown(textarea, { key: 'Enter' });
  const send = view.getByRole('button', { name: 'input.send' });
  assert.equal(send.disabled, true);
  fireEvent.click(send);
  assert.deepEqual(sent, []);
  assert.equal(textarea.value, 'hello', 'the draft stays');

  assert.equal(view.queryByRole('button', { name: 'input.attachFileLabel' }) === null, true, 'the attach button becomes the cancel button');

  await upload.finish();
  await view.findByText('photo.png');
  assert.equal(view.queryByText('input.attachUploading') === null, true);
  assert.equal(view.queryByRole('button', { name: 'input.attachFileLabel' }) !== null, true);
  fireEvent.keyDown(textarea, { key: 'Enter' });
  assert.deepEqual(sent, [['hello', [{ type: 'image', name: 'photo.png', url: '/api/files/attachments/photo.png', mimeType: 'image/png' }]]]);
  assert.equal(view.queryByText('photo.png') === null, true, 'nothing is left in the input');
});

test('cancelling a stuck upload allows sending again, keeps finished files and reports no error', async t => {
  stubMatchMedia(false);
  const upload = holdUploads(t);
  const sent = [];
  const { view, textarea } = renderInput([], { onSend: (content, attachments) => sent.push([content, attachments]) });
  attach(view, 'notes.txt', 'stuck.png', 'never-started.png');
  await view.findByText('input.attachUploading');

  fireEvent.click(view.getByRole('button', { name: 'input.attachCancelUpload' }));
  await view.findByText('notes.txt');
  assert.equal(view.queryByText('input.attachUploading') === null, true);
  assert.equal(view.queryByText('input.attachUploadFail') === null, true);
  assert.equal(view.queryByText('stuck.png') === null, true);
  assert.deepEqual(upload.uploaded, ['stuck.png'], 'files after the cancelled one are not uploaded');

  fireEvent.keyDown(textarea, { key: 'Enter' });
  assert.deepEqual(sent.map(([content, attachments]) => [content, attachments.map(item => item.name)]), [['hello', ['notes.txt']]]);
});
