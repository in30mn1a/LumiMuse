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
const originalScrollTo = window.scrollTo;

window.scrollTo = () => {};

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

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function formatTemplate(template, values) {
  return Object.entries(values).reduce(
    (result, [key, value]) => result.replaceAll(`{${key}}`, String(value)),
    template,
  );
}

function loadUiModule(relativePath, { unwrapParams = false, translations = {}, extraMocks = {} } = {}) {
  const toastCalls = [];
  const translate = key => translations[key] ?? key;
  const showToast = (...args) => toastCalls.push(args);
  const reactForPage = unwrapParams
    ? { ...React, use: value => value.value }
    : React;

  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(extraMocks, request)) return extraMocks[request];
    if (request === 'react' && unwrapParams) return reactForPage;
    if (request === 'next/link') {
      return {
        __esModule: true,
        default: ({ children, href, ...props }) => React.createElement('a', { href, ...props }, children),
      };
    }
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: translate }) };
    }
    if (request === '@/lib/i18n') return { formatTemplate };
    if (request === '@/components/ui/Toast') {
      return { useToast: () => ({ showToast }) };
    }
    if (request === '@/components/ui/icons') {
      return new Proxy({}, {
        get: () => ({ className }) => React.createElement('span', { className, 'aria-hidden': 'true' }),
      });
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const absolutePath = path.join(root, relativePath);
    delete require.cache[require.resolve(absolutePath)];
    const loaded = require(absolutePath);
    return { Component: loaded.default, toastCalls };
  } finally {
    Module._load = originalLoad;
  }
}

const PRESET = {
  id: 'preset-a',
  name: 'Preset A',
  description: '',
  story_plot_strip: false,
};
const ENTRY = {
  id: 'entry-a',
  preset_id: PRESET.id,
  name: 'Entry A',
  role: 'user',
  content: 'entry content',
  is_marker: false,
  marker_key: null,
  is_system_prompt: false,
  injection_position: 0,
  injection_depth: 4,
  injection_order: 100,
  forbid_overrides: false,
  enabled: true,
  sort_order: 10,
};

const REPORT_TRANSLATIONS = {
  'preset.importReport': 'Import report',
  'preset.importReportName': 'Imported "{name}"',
  'preset.importSuccess': 'Imported: {total} entries, {enabled} enabled',
  'preset.entryCount': '{total} entries, {enabled} enabled',
  'preset.compatibilityReport': 'Preset compatibility',
  'preset.importWarnings': 'Import compatibility notes',
  'preset.importWarningsHint': 'These notes describe the import, not a new analysis of edited entries.',
  'preset.noEnabledEntries': 'No entries are enabled. These entries will not participate in chat.',
};

function selectImportFile(view, name = 'Standard.json') {
  const input = view.container.querySelector('input[type="file"]');
  assert.ok(input, 'import input exists');
  fireEvent.change(input, {
    target: { files: [{ name, text: async () => JSON.stringify({ prompts: [] }) }] },
  });
  return input;
}

test.afterEach(() => {
  cleanup();
  delete global.fetch;
  window.confirm = () => true;
});

test.after(async () => {
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
  delete require.extensions['.ts'];
  delete require.extensions['.tsx'];
  window.scrollTo = originalScrollTo;
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('预设列表把非 2xx 加载失败显示在页面上，而不是伪装成空列表', async () => {
  global.fetch = async url => {
    if (String(url) === '/api/prompt-presets') return jsonResponse({ error: 'boom' }, 503);
    throw new Error(`unexpected fetch: ${url}`);
  };
  const { Component, toastCalls } = loadUiModule('src/app/settings/prompt-presets/page.tsx');
  const view = render(React.createElement(Component));

  const alert = await view.findByRole('alert');
  assert.match(alert.textContent, /preset\.loadError/);
  assert.match(alert.textContent, /HTTP 503/);
  assert.equal(view.queryByText('preset.empty'), null);
  assert.deepEqual(toastCalls.at(-1), [
    'preset.loadError: /api/prompt-presets: HTTP 503',
    'error',
  ]);
});

test('预设列表慢加载先显示可访问占位，成功空列表才显示空态', async () => {
  const request = deferred();
  global.fetch = () => request.promise;
  const { Component } = loadUiModule('src/app/settings/prompt-presets/page.tsx');
  const view = render(React.createElement(Component));
  assert.ok(view.getByRole('status', { name: 'preset.loading' }));
  assert.equal(view.queryByText('preset.empty'), null);
  await act(async () => { request.resolve(jsonResponse({ presets: [] })); });
  await view.findByText('preset.empty');
  assert.equal(view.queryByRole('status'), null);
});

test('预设详情慢加载不提前显示不存在或空条目', async () => {
  const request = deferred();
  global.fetch = () => request.promise.then(response => response.clone());
  const { Component } = loadUiModule('src/app/settings/prompt-presets/[id]/page.tsx', { unwrapParams: true });
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  assert.ok(view.getByRole('status', { name: 'preset.loading' }));
  assert.equal(view.queryByText('preset.notFound'), null);
  assert.equal(view.queryByText('preset.noEntries'), null);
  await act(async () => { request.resolve(jsonResponse({ ...PRESET, entries: [] })); });
  await view.findByRole('heading', { name: PRESET.name });
  assert.equal(view.queryByRole('status'), null);
  assert.equal(view.getAllByText('preset.noEntries').length, 2);
});

test('预设列表创建使用同步 pending guard，快速双击只发送一次 POST', async () => {
  const createRequest = deferred();
  let createCalls = 0;
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    const method = init.method || 'GET';
    if (requestUrl === '/api/prompt-presets' && method === 'GET') {
      return jsonResponse({ presets: [] });
    }
    if (requestUrl === '/api/prompt-presets' && method === 'POST') {
      createCalls += 1;
      return createRequest.promise;
    }
    throw new Error(`unexpected fetch: ${method} ${requestUrl}`);
  };

  const { Component } = loadUiModule('src/app/settings/prompt-presets/page.tsx');
  const view = render(React.createElement(Component));
  await waitFor(() => assert.ok(view.getByText('preset.empty')));

  fireEvent.change(view.getByPlaceholderText('preset.newNamePlaceholder'), {
    target: { value: 'New preset' },
  });
  const createButton = view.getByRole('button', { name: 'preset.create' });
  fireEvent.click(createButton);
  fireEvent.click(createButton);

  assert.equal(createCalls, 1);
  assert.equal(createButton.disabled, true);

  await act(async () => {
    createRequest.resolve(jsonResponse({ id: 'created' }, 201));
    await createRequest.promise;
  });
  await waitFor(() => assert.equal(createButton.disabled, true));
});

test('预设列表忽略刷新前的迟到响应', async () => {
  const oldPresets = deferred();
  let presetReads = 0;
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    const method = init.method || 'GET';
    if (requestUrl === '/api/prompt-presets' && method === 'POST') {
      return jsonResponse({ id: 'created' }, 201);
    }
    if (requestUrl === '/api/prompt-presets') {
      presetReads += 1;
      return presetReads === 1
        ? oldPresets.promise
        : jsonResponse({ presets: [{ ...PRESET, name: 'New preset', entry_count: 1, enabled_count: 1 }] });
    }
    throw new Error(`unexpected fetch: ${method} ${requestUrl}`);
  };

  const { Component } = loadUiModule('src/app/settings/prompt-presets/page.tsx');
  const view = render(React.createElement(Component));
  fireEvent.change(view.getByPlaceholderText('preset.newNamePlaceholder'), {
    target: { value: 'Refresh' },
  });
  fireEvent.click(view.getByRole('button', { name: 'preset.create' }));

  await view.findByText('New preset');
  await act(async () => {
    oldPresets.resolve(jsonResponse({
      presets: [{ ...PRESET, name: 'Old preset', entry_count: 1, enabled_count: 1 }],
    }));
    await oldPresets.promise;
  });

  assert.ok(!view.queryByText('Old preset'));
  assert.ok(view.getByText('New preset'));
});

test('预设列表在删除期间阻止重复删除', async () => {
  const deleteRequest = deferred();
  let deleteCalls = 0;
  window.confirm = () => true;
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    const method = init.method || 'GET';
    if (requestUrl === '/api/prompt-presets' && method === 'GET') {
      return jsonResponse({
        presets: [{ ...PRESET, entry_count: 1, enabled_count: 1, is_built_in: false }],
      });
    }
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && method === 'DELETE') {
      deleteCalls += 1;
      return deleteRequest.promise;
    }
    throw new Error(`unexpected fetch: ${method} ${requestUrl}`);
  };

  const { Component } = loadUiModule('src/app/settings/prompt-presets/page.tsx');
  const view = render(React.createElement(Component));
  const deleteButton = await view.findByTitle('preset.delete');
  fireEvent.click(deleteButton);
  fireEvent.click(deleteButton);

  assert.equal(deleteCalls, 1);
  assert.equal(deleteButton.disabled, true);

  await act(async () => {
    deleteRequest.resolve(jsonResponse({ ok: true }));
    await deleteRequest.promise;
  });
  await waitFor(() => assert.equal(deleteButton.disabled, false));
});

test('预设详情把非 2xx 加载失败显示为 alert', async () => {
  global.fetch = async url => {
    const requestUrl = String(url);
    if (requestUrl.endsWith('/entries')) return jsonResponse({ entries: [] });
    return jsonResponse({ error: 'unavailable' }, 502);
  };

  const { Component, toastCalls } = loadUiModule(
    'src/app/settings/prompt-presets/[id]/page.tsx',
    { unwrapParams: true },
  );
  const params = { value: { id: 'broken' } };
  const view = render(React.createElement(Component, { params }));

  const alert = await view.findByRole('alert');
  assert.match(alert.textContent, /HTTP 502/);
  assert.equal(view.queryByText('preset.notFound'), null);
  assert.deepEqual(toastCalls.at(-1), [
    'preset.loadError: /api/prompt-presets/broken: HTTP 502',
    'error',
  ]);
});

test('预设详情忽略旧 id 的迟到响应', async () => {
  const oldPreset = deferred();
  const oldEntries = deferred();
  global.fetch = async url => {
    const requestUrl = String(url);
    if (requestUrl === '/api/prompt-presets/old') return oldPreset.promise;
    if (requestUrl === '/api/prompt-presets/old/entries') return oldEntries.promise;
    if (requestUrl === '/api/prompt-presets/new') {
      return jsonResponse({ ...PRESET, id: 'new', name: 'New preset' });
    }
    if (requestUrl === '/api/prompt-presets/new/entries') {
      return jsonResponse({ entries: [{ ...ENTRY, id: 'new-entry', preset_id: 'new', name: 'New entry' }] });
    }
    throw new Error(`unexpected fetch: ${requestUrl}`);
  };

  const { Component } = loadUiModule(
    'src/app/settings/prompt-presets/[id]/page.tsx',
    { unwrapParams: true },
  );
  const view = render(React.createElement(Component, { params: { value: { id: 'old' } } }));
  view.rerender(React.createElement(Component, { params: { value: { id: 'new' } } }));

  await view.findByRole('heading', { name: 'New preset' });
  assert.ok(view.getByText('New entry'));

  await act(async () => {
    oldPreset.resolve(jsonResponse({ ...PRESET, id: 'old', name: 'Old preset' }));
    oldEntries.resolve(jsonResponse({ entries: [{ ...ENTRY, id: 'old-entry', name: 'Old entry' }] }));
    await Promise.all([oldPreset.promise, oldEntries.promise]);
  });

  assert.equal(view.queryByRole('heading', { name: 'Old preset' }), null);
  assert.equal(view.queryByText('Old entry'), null);
  assert.ok(view.getByRole('heading', { name: 'New preset' }));
});

test('预设详情新增 strip tag：PATCH 失败保留输入，重试成功后才清空', async () => {
  let patchCalls = 0;
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    const method = init.method || 'GET';
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && method === 'GET') {
      return jsonResponse({
        ...PRESET,
        story_plot_strip: true,
        strip_tags: [],
      });
    }
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries` && method === 'GET') {
      return jsonResponse({ entries: [] });
    }
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && method === 'PATCH') {
      patchCalls += 1;
      return patchCalls === 1
        ? jsonResponse({ error: 'write failed' }, 500)
        : jsonResponse({ ok: true });
    }
    throw new Error(`unexpected fetch: ${method} ${requestUrl}`);
  };

  const { Component, toastCalls } = loadUiModule(
    'src/app/settings/prompt-presets/[id]/page.tsx',
    { unwrapParams: true },
  );
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  const input = await view.findByPlaceholderText('preset.stripTagPlaceholder');
  const addButton = view.getByRole('button', { name: 'preset.stripTagAdd' });

  fireEvent.change(input, { target: { value: 'content' } });
  fireEvent.click(addButton);

  await waitFor(() => assert.deepEqual(toastCalls.at(-1), [
    'preset.stripTagsUpdateError: write failed',
    'error',
  ]));
  assert.equal(input.value, 'content', '失败后应保留输入，允许原样重试');
  assert.equal(addButton.disabled, false, '失败请求结束后应恢复重试按钮');

  fireEvent.click(addButton);

  await waitFor(() => assert.equal(patchCalls, 2));
  await waitFor(() => assert.equal(input.value, ''));
  assert.ok(view.getByText('content'));
  assert.deepEqual(toastCalls.at(-1), [
    'preset.stripTagsUpdateSuccess',
    'success',
  ]);
});

test('剥离规则保存失败优先展示字段原因，并保留输入与原规则', async () => {
  const originalTags = ['content'];
  let patchBody = null;
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && !init.method) {
      return jsonResponse({ ...PRESET, story_plot_strip: true, strip_tags: originalTags });
    }
    if (requestUrl.endsWith('/entries') && !init.method) return jsonResponse({ entries: [] });
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && init.method === 'PATCH') {
      patchBody = JSON.parse(init.body);
      return jsonResponse({
        error: 'Invalid request body',
        fieldErrors: { strip_tags: ['Invalid tag name', 'Conflicting strip rule'] },
      }, 400);
    }
    throw new Error(`unexpected fetch: ${requestUrl}`);
  };

  const { Component, toastCalls } = loadUiModule(
    'src/app/settings/prompt-presets/[id]/page.tsx',
    { unwrapParams: true },
  );
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  const input = await view.findByPlaceholderText('preset.stripTagPlaceholder');
  const addButton = view.getByRole('button', { name: 'preset.stripTagAdd' });
  fireEvent.change(input, { target: { value: '#bad tag' } });
  fireEvent.click(addButton);

  await waitFor(() => assert.deepEqual(toastCalls.at(-1), [
    'preset.stripTagsUpdateError: Invalid tag name; Conflicting strip rule',
    'error',
  ]));
  assert.deepEqual(patchBody, { strip_tags: ['content', '#bad tag'] });
  assert.equal(input.value, '#bad tag');
  assert.ok(view.getByText('content'), '失败后应保留已保存的规则');
  assert.equal(view.queryByText('#bad tag'), null, '失败规则不应显示为已保存');
  assert.equal(addButton.disabled, false);
});

test('剥离规则保存返回非 JSON 时回退 HTTP 状态并保留重试输入', async () => {
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && !init.method) {
      return jsonResponse({ ...PRESET, story_plot_strip: true, strip_tags: [] });
    }
    if (requestUrl.endsWith('/entries') && !init.method) return jsonResponse({ entries: [] });
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && init.method === 'PATCH') {
      return new Response('<html>Bad gateway</html>', { status: 502 });
    }
    throw new Error(`unexpected fetch: ${requestUrl}`);
  };

  const { Component, toastCalls } = loadUiModule(
    'src/app/settings/prompt-presets/[id]/page.tsx',
    { unwrapParams: true },
  );
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  const input = await view.findByPlaceholderText('preset.stripTagPlaceholder');
  fireEvent.change(input, { target: { value: '#draft_notes~' } });
  fireEvent.click(view.getByRole('button', { name: 'preset.stripTagAdd' }));

  await waitFor(() => assert.deepEqual(toastCalls.at(-1), [
    'preset.stripTagsUpdateError: HTTP 502',
    'error',
  ]));
  assert.equal(input.value, '#draft_notes~');
  assert.equal(view.queryByText('#draft_notes~'), null);
});

test('剥离规则输入保留波浪号，并通过真实更新 schema 后才显示保存成功', async () => {
  const { promptPresetUpdateSchema, formatZodFieldErrors } = require('../src/lib/schemas.ts');
  let patchBody = null;
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && !init.method) {
      return jsonResponse({ ...PRESET, story_plot_strip: true, strip_tags: [] });
    }
    if (requestUrl.endsWith('/entries') && !init.method) return jsonResponse({ entries: [] });
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && init.method === 'PATCH') {
      patchBody = JSON.parse(init.body);
      const parsed = promptPresetUpdateSchema.safeParse(patchBody);
      return parsed.success
        ? jsonResponse({ ...PRESET, ...parsed.data })
        : jsonResponse({ error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) }, 400);
    }
    throw new Error(`unexpected fetch: ${requestUrl}`);
  };

  const { Component, toastCalls } = loadUiModule(
    'src/app/settings/prompt-presets/[id]/page.tsx',
    { unwrapParams: true },
  );
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  const input = await view.findByPlaceholderText('preset.stripTagPlaceholder');
  fireEvent.change(input, { target: { value: '  #draft_notes~  ' } });
  fireEvent.click(view.getByRole('button', { name: 'preset.stripTagAdd' }));

  await waitFor(() => assert.deepEqual(toastCalls.at(-1), [
    'preset.stripTagsUpdateSuccess',
    'success',
  ]));
  assert.deepEqual(patchBody, { strip_tags: ['#draft_notes~'] });
  assert.equal(input.value, '');
  assert.ok(view.getByText('#draft_notes~'));
});

test('预设详情新增和保存都用 pending guard 防止重复写请求', async () => {
  const addRequest = deferred();
  const saveRequest = deferred();
  let addCalls = 0;
  let saveCalls = 0;
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    const method = init.method || 'GET';
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && method === 'GET') return jsonResponse(PRESET);
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries` && method === 'GET') {
      return jsonResponse({ entries: [ENTRY] });
    }
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries` && method === 'POST') {
      addCalls += 1;
      return addRequest.promise;
    }
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries/${ENTRY.id}` && method === 'PATCH') {
      saveCalls += 1;
      return saveRequest.promise;
    }
    throw new Error(`unexpected fetch: ${method} ${requestUrl}`);
  };

  const { Component } = loadUiModule(
    'src/app/settings/prompt-presets/[id]/page.tsx',
    { unwrapParams: true },
  );
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  await view.findByRole('heading', { name: PRESET.name });

  const addButton = view.getByRole('button', { name: 'preset.addEntry' });
  fireEvent.click(addButton);
  fireEvent.click(addButton);
  assert.equal(addCalls, 1);
  assert.equal(addButton.disabled, true);

  await act(async () => {
    addRequest.resolve(jsonResponse({ id: 'new-entry' }, 201));
    await addRequest.promise;
  });
  await waitFor(() => assert.equal(addButton.disabled, false));

  fireEvent.click(view.getByRole('button', { name: `preset.edit: ${ENTRY.name}` }));
  const saveButton = view.getByRole('button', { name: 'preset.save' });
  fireEvent.click(saveButton);
  fireEvent.click(saveButton);
  assert.equal(saveCalls, 1);
  assert.equal(saveButton.disabled, true);

  await act(async () => {
    saveRequest.resolve(jsonResponse({ ok: true }));
    await saveRequest.promise;
  });
  await waitFor(() => assert.equal(view.queryByRole('button', { name: 'preset.save' }), null));
});

test('预设详情条目编辑器通过共享 Modal 渲染，支持 ESC 关闭并具备移动端响应式网格', async () => {
  const inChatEntry = { ...ENTRY, id: 'entry-inchat', name: 'In-chat Entry', injection_position: 1 };
  global.fetch = async url => {
    const requestUrl = String(url);
    if (requestUrl === `/api/prompt-presets/${PRESET.id}`) return jsonResponse(PRESET);
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries`) {
      return jsonResponse({ entries: [inChatEntry] });
    }
    throw new Error(`unexpected fetch: ${requestUrl}`);
  };
  const { Component } = loadUiModule('src/app/settings/prompt-presets/[id]/page.tsx', { unwrapParams: true });
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  const editButton = await view.findByRole('button', { name: `preset.edit: ${inChatEntry.name}` });

  fireEvent.click(editButton);

  const dialog = view.getByRole('dialog');
  assert.equal(dialog.getAttribute('aria-modal'), 'true');
  assert.match(dialog.className, /max-h-\[calc\(100dvh-2rem\)\]/);
  assert.match(dialog.className, /\boverflow-y-auto\b/);

  const grids = Array.from(dialog.querySelectorAll('.grid'));
  assert.equal(grids.length, 2);
  assert.match(grids[0].className, /\bgrid-cols-1\b/);
  assert.match(grids[0].className, /\bsm:grid-cols-3\b/);
  assert.match(grids[1].className, /\bgrid-cols-1\b/);
  assert.match(grids[1].className, /\bsm:grid-cols-2\b/);

  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => assert.equal(view.queryByRole('dialog'), null));
});

test('预设条目编辑器打开时聚焦容器，点遮罩不关，Esc/取消遇脏草稿先确认且可保留草稿', async () => {
  let patchCalls = 0;
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    if ((init.method || 'GET') === 'PATCH') {
      patchCalls += 1;
      return jsonResponse({ ok: true });
    }
    if (requestUrl === `/api/prompt-presets/${PRESET.id}`) return jsonResponse(PRESET);
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries`) {
      return jsonResponse({ entries: [ENTRY] });
    }
    throw new Error(`unexpected fetch: ${requestUrl}`);
  };
  const { Component } = loadUiModule('src/app/settings/prompt-presets/[id]/page.tsx', { unwrapParams: true });
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  const editButton = await view.findByRole('button', { name: `preset.edit: ${ENTRY.name}` });

  fireEvent.click(editButton);
  const dialog = view.getByRole('dialog');
  // 打开时聚焦 dialog 容器本身而不是名称输入框（手机上不弹键盘）
  await waitFor(() => assert.ok(document.activeElement === dialog));

  const nameInput = view.getByRole('textbox', { name: 'preset.entryName' });
  fireEvent.change(nameInput, { target: { value: '未保存的名称' } });

  // 点遮罩不关闭编辑器，也不弹确认
  fireEvent.click(dialog.parentElement);
  assert.ok(view.getByRole('dialog'));
  assert.ok(view.queryByRole('button', { name: 'common.discardChanges' }) === null);
  assert.equal(view.getByRole('textbox', { name: 'preset.entryName' }).value, '未保存的名称');

  // 有脏草稿时 Esc 打开放弃确认；先取消确认应回到编辑器且草稿仍在
  fireEvent.keyDown(document, { key: 'Escape' });
  const discardConfirm = await view.findByRole('button', { name: 'common.discardChanges' });
  assert.ok(view.getByText('common.unsavedChanges'));
  fireEvent.click(view.getByRole('button', { name: 'common.cancel' }));
  await waitFor(() => assert.ok(view.queryByRole('button', { name: 'common.discardChanges' }) === null));
  assert.equal(view.getByRole('textbox', { name: 'preset.entryName' }).value, '未保存的名称');

  // 点「取消」按钮遇到脏草稿同样先确认；确认放弃后编辑器关闭、不写库
  fireEvent.click(view.getByRole('button', { name: 'preset.cancel' }));
  const confirmDiscard = await view.findByRole('button', { name: 'common.discardChanges' });
  fireEvent.click(confirmDiscard);
  await waitFor(() => assert.ok(view.queryByRole('dialog') === null));
  assert.equal(patchCalls, 0);

  // 重新打开后草稿已重置为原始值
  fireEvent.click(editButton);
  assert.equal(view.getByRole('textbox', { name: 'preset.entryName' }).value, ENTRY.name);

  // 仅修改触发条件（勾选复选框）同样视为脏草稿：Esc 先弹确认、取消确认后勾选保留
  const regenCheckbox = view.getByLabelText('preset.triggerRegenerate');
  assert.equal(regenCheckbox.checked, false);
  fireEvent.click(regenCheckbox);
  assert.equal(regenCheckbox.checked, true);
  fireEvent.keyDown(document, { key: 'Escape' });
  await view.findByRole('button', { name: 'common.discardChanges' });
  fireEvent.click(view.getByRole('button', { name: 'common.cancel' }));
  await waitFor(() => assert.ok(view.queryByRole('button', { name: 'common.discardChanges' }) === null));
  assert.equal(view.getByLabelText('preset.triggerRegenerate').checked, true);
});

test('预设详情条目使用移动端友好的可访问图标操作', async () => {
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    const method = init.method || 'GET';
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && method === 'GET') {
      return jsonResponse(PRESET);
    }
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries` && method === 'GET') {
      return jsonResponse({ entries: [ENTRY] });
    }
    throw new Error(`unexpected fetch: ${method} ${requestUrl}`);
  };

  const { Component } = loadUiModule(
    'src/app/settings/prompt-presets/[id]/page.tsx',
    { unwrapParams: true },
  );
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  const entryName = await view.findByText(ENTRY.name);
  const row = entryName.closest('li');

  assert.match(row.className, /\bflex-col\b/);
  assert.match(row.className, /\bsm:flex-row\b/);
  assert.match(entryName.className, /\bline-clamp-2\b/);
  assert.match(entryName.className, /\bbasis-full\b/);

  const labels = [
    `preset.enabled: ${ENTRY.name}`,
    `preset.edit: ${ENTRY.name}`,
    `preset.delete: ${ENTRY.name}`,
  ];
  const buttons = labels.map(label => view.getByRole('button', { name: label }));

  assert.equal(buttons[0].getAttribute('aria-pressed'), 'true');
  assert.match(buttons[0].parentElement.className, /\bself-end\b/);
  for (const [index, button] of buttons.entries()) {
    assert.equal(button.type, 'button');
    assert.equal(button.title, labels[index]);
    assert.equal(button.textContent, '');
    assert.ok(button.querySelector('[aria-hidden="true"]'));
    assert.match(button.className, /\bh-11\b/);
    assert.match(button.className, /\bw-11\b/);
    assert.match(button.className, /\bmin-h-11\b/);
    assert.match(button.className, /\bmin-w-11\b/);
    assert.match(button.className, /\bfocus-visible:ring-2\b/);
    assert.match(button.className, /\bdisabled:opacity-40\b/);
  }
});

test('预设详情切换条目时保持行 DOM 节点稳定', async () => {
  const toggleRequest = deferred();
  let toggleCalls = 0;
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    const method = init.method || 'GET';
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && method === 'GET') {
      return jsonResponse(PRESET);
    }
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries` && method === 'GET') {
      return jsonResponse({ entries: [ENTRY] });
    }
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries/${ENTRY.id}` && method === 'PATCH') {
      toggleCalls += 1;
      return toggleRequest.promise;
    }
    throw new Error(`unexpected fetch: ${method} ${requestUrl}`);
  };

  const { Component } = loadUiModule(
    'src/app/settings/prompt-presets/[id]/page.tsx',
    { unwrapParams: true },
  );
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  const toggleButton = await view.findByRole('button', { name: `preset.enabled: ${ENTRY.name}` });
  const rowBeforeToggle = view.getByText(ENTRY.name).closest('li');

  fireEvent.click(toggleButton);

  await waitFor(() => assert.equal(toggleCalls, 1));
  assert.equal(view.getByText(ENTRY.name).closest('li'), rowBeforeToggle);
  assert.equal(rowBeforeToggle.isConnected, true);

  await act(async () => {
    toggleRequest.resolve(jsonResponse({ ok: true }));
    await toggleRequest.promise;
  });

  const disabledButton = await view.findByRole('button', { name: `preset.disabled: ${ENTRY.name}` });
  assert.equal(view.getByText(ENTRY.name).closest('li'), rowBeforeToggle);
  assert.equal(rowBeforeToggle.isConnected, true);
  assert.equal(disabledButton.disabled, false);
  assert.equal(disabledButton.getAttribute('aria-pressed'), 'false');
});

test('角色预设选择器保持 none / explicit 两态并在卸载时 abort', async () => {
  let capturedSignal;
  global.fetch = async (url, init = {}) => {
    assert.equal(String(url), '/api/prompt-presets');
    capturedSignal = init.signal;
    return jsonResponse({
      presets: [
        { id: 'preset-a', name: 'Preset A', entry_count: 2 },
        { id: 'preset-b', name: 'Preset B', entry_count: 3 },
      ],
    });
  };

  const changes = [];
  const { Component } = loadUiModule('src/components/ui/PresetSelectField.tsx');
  const view = render(React.createElement(Component, {
    value: null,
    onChange: value => changes.push(value),
  }));

  const select = await view.findByLabelText('preset.fieldLabel');
  await waitFor(() => assert.equal(select.disabled, false));
  assert.equal(select.value, '__none__');

  fireEvent.change(select, { target: { value: 'preset-b' } });
  fireEvent.change(select, { target: { value: '__none__' } });
  assert.deepEqual(changes, ['preset-b', '__none__']);

  view.unmount();
  assert.equal(capturedSignal.aborted, true);
});

test('RONG 旧协议预设：不生效的 strip_tags 被划掉并给出模式提示', async () => {
  const rongPreset = {
    ...PRESET,
    story_plot_strip: true,
    // story_plot 令整个预设走 RONG 硬编码剥离，#thinking / content 都不会参与
    strip_tags: ['story_plot', 'story_body', '#thinking', 'content'],
  };
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    const method = init.method || 'GET';
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && method === 'GET') return jsonResponse(rongPreset);
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries` && method === 'GET') {
      return jsonResponse({ entries: [ENTRY] });
    }
    throw new Error(`unexpected fetch: ${method} ${requestUrl}`);
  };

  const { Component } = loadUiModule(
    'src/app/settings/prompt-presets/[id]/page.tsx',
    { unwrapParams: true },
  );
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));

  await view.findByText('preset.stripTagsLegacyHint');

  const chipClass = tag => view.getByText(tag).closest('span').className;
  assert.ok(!chipClass('story_plot').includes('line-through'), 'story_plot 由旧逻辑处理，应正常显示');
  assert.ok(!chipClass('story_body').includes('line-through'), 'story_body 由旧逻辑处理，应正常显示');
  assert.ok(chipClass('#thinking').includes('line-through'), '#thinking 在旧协议下不生效，应划掉');
  assert.ok(chipClass('content').includes('line-through'), 'content 在旧协议下不生效，应划掉');
});

test('预设详情页头在窄屏纵向堆叠，避免导出按钮挤扁剥离规则', async () => {
  const kedaiPreset = {
    ...PRESET,
    story_plot_strip: true,
    strip_tags: ['content', 'scene', '#think', '#thinking', '#output-template'],
  };
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    const method = init.method || 'GET';
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && method === 'GET') return jsonResponse(kedaiPreset);
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries` && method === 'GET') {
      return jsonResponse({ entries: [] });
    }
    throw new Error(`unexpected fetch: ${method} ${requestUrl}`);
  };

  const { Component } = loadUiModule(
    'src/app/settings/prompt-presets/[id]/page.tsx',
    { unwrapParams: true },
  );
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  const heading = await view.findByRole('heading', { name: PRESET.name });
  const header = heading.closest('header');
  assert.ok(header);
  assert.match(header.className, /\bmin-w-0\b/);

  const headerStack = header.firstElementChild;
  assert.match(headerStack.className, /\bflex-col\b/);
  assert.match(headerStack.className, /\bmin-w-0\b/);

  const titleRow = heading.parentElement.parentElement;
  assert.match(titleRow.className, /\bflex-col\b/);
  assert.match(titleRow.className, /\bsm:flex-row\b/);
  assert.equal(heading.parentElement.className.includes('flex-1'), true);

  const backLink = view.getByRole('link', { name: /preset.backList/ });
  const exportLumi = view.getByRole('link', { name: 'preset.exportLumiMuse' });
  const exportSt = view.getByRole('link', { name: 'preset.exportSt' });
  assert.equal(backLink.parentElement, exportLumi.parentElement);
  assert.equal(backLink.parentElement, exportSt.parentElement);
  assert.match(backLink.parentElement.className, /\bflex-wrap\b/);
  assert.match(backLink.parentElement.className, /\bmin-w-0\b/);
  assert.notEqual(
    backLink.parentElement,
    heading.parentElement,
    '导出按钮不得与标题/剥离规则挤在同一个未换行 flex 子项里',
  );

  const hint = view.getByText('preset.stripTagsHint');
  assert.match(hint.className, /\bbreak-words\b/);
  assert.match(hint.className, /\bmin-w-0\b/);
  assert.equal(hint.closest('header'), header);

  const labelText = view.getByText('preset.storyPlotStripLabel');
  assert.equal(labelText.tagName, 'SPAN');
  assert.match(labelText.className, /\bbreak-words\b/);

  const addInput = view.getByPlaceholderText('preset.stripTagPlaceholder');
  assert.match(addInput.className, /\bflex-1\b/);
  assert.match(addInput.className, /\bmin-w-0\b/);
  assert.ok(!/\bw-48\b/.test(addInput.className), '固定 w-48 会在窄屏溢出或把相邻按钮挤出视口');

  const longTag = view.getByText('#output-template');
  assert.match(longTag.className, /\bbreak-all\b/);
  assert.match(longTag.closest('span').className, /\bmax-w-full\b/);

  const addEntry = view.getByRole('button', { name: 'preset.addEntry' });
  const relativeHeading = view.getByRole('heading', { name: 'preset.relativeEntries' });
  assert.match(relativeHeading.className, /\bmin-w-0\b/);
  assert.match(relativeHeading.className, /\bflex-1\b/);
  assert.match(addEntry.className, /\bshrink-0\b/);
  assert.equal(addEntry.parentElement, relativeHeading.parentElement);
});

test('参数化预设：strip_tags 全部生效，不显示旧协议提示', async () => {
  const kedaiPreset = {
    ...PRESET,
    story_plot_strip: true,
    strip_tags: ['content', 'scene', '#think'],
  };
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    const method = init.method || 'GET';
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && method === 'GET') return jsonResponse(kedaiPreset);
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries` && method === 'GET') {
      return jsonResponse({ entries: [ENTRY] });
    }
    throw new Error(`unexpected fetch: ${method} ${requestUrl}`);
  };

  const { Component } = loadUiModule(
    'src/app/settings/prompt-presets/[id]/page.tsx',
    { unwrapParams: true },
  );
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));

  await view.findByText('content');
  assert.equal(view.queryByText('preset.stripTagsLegacyHint'), null);
  for (const tag of ['content', 'scene', '#think']) {
    assert.ok(
      !view.getByText(tag).closest('span').className.includes('line-through'),
      `${tag} 走参数化路径应生效`,
    );
  }
});

test('预设响应缺 strip_tags 时详情页仍能增删规则（入口归一化）', async () => {
  // 老响应形状：story_plot_strip=true 但整个 strip_tags 字段缺失
  const legacyResponse = { id: PRESET.id, name: PRESET.name, description: '', story_plot_strip: true };
  let patchBody = null;
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    const method = init.method || 'GET';
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && method === 'GET') return jsonResponse(legacyResponse);
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries` && method === 'GET') {
      return jsonResponse({ entries: [ENTRY] });
    }
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && method === 'PATCH') {
      patchBody = JSON.parse(init.body);
      return jsonResponse({ ok: true });
    }
    throw new Error(`unexpected fetch: ${method} ${requestUrl}`);
  };

  const { Component } = loadUiModule(
    'src/app/settings/prompt-presets/[id]/page.tsx',
    { unwrapParams: true },
  );
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));

  const input = await view.findByPlaceholderText('preset.stripTagPlaceholder');
  fireEvent.change(input, { target: { value: 'content' } });
  fireEvent.click(view.getByRole('button', { name: 'preset.stripTagAdd' }));

  // 归一化前这里会 TypeError: Cannot read properties of undefined (reading 'includes')
  await waitFor(() => assert.deepEqual(patchBody, { strip_tags: ['content'] }));
  await waitFor(() => assert.equal(input.value, ''));
});

test('导入报告持续显示0启用及兼容警告，刷新列表失败也不会只留下成功toast', async () => {
  let reads = 0;
  global.fetch = async (url, init = {}) => {
    if (String(url) === '/api/prompt-presets/import') {
      return jsonResponse({
        preset_id: 'imported-zero',
        preset_name: 'Zero preset',
        total: 3,
        enabled: 0,
        markers_recognized: 0,
        markers_disabled: 3,
        warnings: ['No worldbook data is available.', 'Plugin scripts are not executed.'],
      }, 201);
    }
    if (String(url) === '/api/prompt-presets' && !init.method) {
      reads += 1;
      return reads === 1 ? jsonResponse({ presets: [] }) : jsonResponse({ error: 'offline' }, 503);
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  const { Component, toastCalls } = loadUiModule('src/app/settings/prompt-presets/page.tsx', {
    translations: REPORT_TRANSLATIONS,
  });
  const view = render(React.createElement(Component));
  await view.findByText('preset.empty');
  const input = selectImportFile(view);

  await view.findByRole('heading', { name: 'Import report' });
  assert.ok(view.getByRole('status', { name: 'Import report' }));
  await view.findByText('preset.loadError: /api/prompt-presets: HTTP 503');
  assert.ok(view.getByText('Imported "Zero preset"'));
  assert.ok(view.getByText('3 entries, 0 enabled'));
  assert.ok(view.getByText(REPORT_TRANSLATIONS['preset.noEnabledEntries']));
  assert.ok(view.getByText('No worldbook data is available.'));
  assert.ok(view.getByText('Plugin scripts are not executed.'));
  assert.equal(view.getByRole('link', { name: 'preset.manage' }).getAttribute('href'), '/settings/prompt-presets/imported-zero');
  assert.ok(toastCalls.some(([message, type]) => message === 'Imported: 3 entries, 0 enabled' && type === 'info'));
  assert.ok(!toastCalls.some(([, type]) => type === 'success'));
  await waitFor(() => assert.equal(input.disabled, false));
});

test('有启用条目但有兼容警告时使用info提示，下一次无警告导入替换旧报告', async () => {
  let imports = 0;
  global.fetch = async url => {
    if (String(url) === '/api/prompt-presets/import') {
      imports += 1;
      return jsonResponse({
        preset_id: `imported-${imports}`,
        preset_name: imports === 1 ? 'Warning preset' : 'Clean preset',
        total: 2,
        enabled: 2,
        markers_recognized: 0,
        markers_disabled: 0,
        ...(imports === 1 ? { warnings: ['Unsupported macro remains as text.'] } : {}),
      }, 201);
    }
    if (String(url) === '/api/prompt-presets') return jsonResponse({ presets: [] });
    throw new Error(`unexpected fetch: ${url}`);
  };
  const { Component, toastCalls } = loadUiModule('src/app/settings/prompt-presets/page.tsx', {
    translations: REPORT_TRANSLATIONS,
  });
  const view = render(React.createElement(Component));
  await view.findByText('preset.empty');
  const input = selectImportFile(view);

  await view.findByText('Unsupported macro remains as text.');
  await waitFor(() => assert.equal(input.disabled, false));
  assert.ok(toastCalls.some(([message, type]) => message === 'Imported: 2 entries, 2 enabled' && type === 'info'));

  selectImportFile(view, 'Clean.json');
  await view.findByText('Imported "Clean preset"');
  await waitFor(() => assert.equal(input.disabled, false));
  assert.ok(!view.queryByText('Unsupported macro remains as text.'));
  assert.ok(!view.queryByText('Imported "Warning preset"'));
  assert.ok(!view.queryByText(REPORT_TRANSLATIONS['preset.noEnabledEntries']));
  assert.ok(toastCalls.some(([message, type]) => message === 'Imported: 2 entries, 2 enabled' && type === 'success'));
});

test('导入期间同步guard阻止重复POST，报告保留服务端实际启用数', async () => {
  const importing = deferred();
  let imports = 0;
  global.fetch = async url => {
    if (String(url) === '/api/prompt-presets/import') {
      imports += 1;
      return importing.promise;
    }
    if (String(url) === '/api/prompt-presets') return jsonResponse({ presets: [] });
    throw new Error(`unexpected fetch: ${url}`);
  };
  const { Component } = loadUiModule('src/app/settings/prompt-presets/page.tsx', {
    translations: REPORT_TRANSLATIONS,
  });
  const view = render(React.createElement(Component));
  await view.findByText('preset.empty');
  const input = selectImportFile(view);
  selectImportFile(view);
  await waitFor(() => assert.equal(imports, 1));
  assert.equal(input.disabled, true);
  await act(async () => {
    importing.resolve(jsonResponse({ preset_id: 'guarded', preset_name: 'Guarded preset', total: 7, enabled: 4 }, 201));
    await importing.promise;
  });
  await view.findByText('7 entries, 4 enabled');
  await waitFor(() => assert.equal(input.disabled, false));
});

test('详情直接加载及重新挂载仍显示导入警告，脚本样式内容只作为文字', async () => {
  const scriptText = '<script>window.__presetExecuted = true</script><img src=x onerror="alert(1)">';
  global.fetch = async url => {
    if (String(url).endsWith('/entries')) return jsonResponse({ entries: [ENTRY] });
    return jsonResponse({ ...PRESET, import_warnings: [scriptText, 'story_content tools are not supported.'] });
  };
  const { Component } = loadUiModule('src/app/settings/prompt-presets/[id]/page.tsx', {
    unwrapParams: true,
    translations: REPORT_TRANSLATIONS,
  });
  const props = { params: { value: { id: PRESET.id } } };
  const firstView = render(React.createElement(Component, props));
  await firstView.findByText(scriptText);
  assert.ok(firstView.getByText('story_content tools are not supported.'));
  assert.ok(firstView.getByText(REPORT_TRANSLATIONS['preset.importWarningsHint']));
  assert.ok(!firstView.container.querySelector('script, img'));
  assert.equal(window.__presetExecuted, undefined);
  firstView.unmount();

  const reloadedView = render(React.createElement(Component, props));
  await reloadedView.findByText(scriptText);
  assert.ok(reloadedView.getByRole('heading', { name: 'Preset compatibility' }));
  assert.ok(!reloadedView.container.querySelector('script, img'));
});

test('详情0启用提示随切换更新，但不重写导入兼容快照或其他条目', async () => {
  const dormantEntry = { ...ENTRY, id: 'dormant', name: 'Dormant entry', enabled: false, sort_order: 20 };
  const patches = [];
  global.fetch = async (url, init = {}) => {
    if (init.method === 'PATCH') {
      patches.push({ url: String(url), body: JSON.parse(init.body) });
      return jsonResponse({ ok: true });
    }
    if (String(url).endsWith('/entries')) return jsonResponse({ entries: [ENTRY, dormantEntry] });
    return jsonResponse({ ...PRESET, import_warnings: ['Import snapshot warning.'] });
  };
  const { Component } = loadUiModule('src/app/settings/prompt-presets/[id]/page.tsx', {
    unwrapParams: true,
    translations: REPORT_TRANSLATIONS,
  });
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  const toggle = await view.findByRole('button', { name: 'preset.enabled: Entry A' });
  assert.ok(!view.queryByText(REPORT_TRANSLATIONS['preset.noEnabledEntries']));
  fireEvent.click(toggle);
  await view.findByText(REPORT_TRANSLATIONS['preset.noEnabledEntries']);
  assert.ok(view.getByText('2 entries, 0 enabled'));
  assert.ok(view.getByText('Import snapshot warning.'));
  fireEvent.click(view.getByRole('button', { name: 'preset.disabled: Entry A' }));
  await waitFor(() => assert.ok(!view.queryByText(REPORT_TRANSLATIONS['preset.noEnabledEntries']), '0-enabled notice is removed'));
  assert.ok(view.getByText('2 entries, 1 enabled'));
  assert.deepEqual(patches, [
    { url: `/api/prompt-presets/${PRESET.id}/entries/${ENTRY.id}`, body: { enabled: false } },
    { url: `/api/prompt-presets/${PRESET.id}/entries/${ENTRY.id}`, body: { enabled: true } },
  ]);
  assert.equal(view.getByRole('button', { name: 'preset.disabled: Dormant entry' }).getAttribute('aria-pressed'), 'false');
});

test('详情忽略旧响应中的采样参数，不显示参数覆盖面板或文案', async () => {
  global.fetch = async url => {
    if (String(url).endsWith('/entries')) return jsonResponse({ entries: [ENTRY] });
    return jsonResponse({
      ...PRESET,
      import_warnings: ['Legacy preset compatibility note.'],
      sampling_params: { temperature: 0, top_p: 0.8, max_tokens: 2048, streaming: false, seed: null },
    });
  };
  const { Component } = loadUiModule('src/app/settings/prompt-presets/[id]/page.tsx', {
    unwrapParams: true,
    translations: REPORT_TRANSLATIONS,
  });
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  await view.findByText('Legacy preset compatibility note.');
  assert.ok(view.getByRole('heading', { name: 'Preset compatibility' }));
  assert.ok(view.getByText('1 entries, 1 enabled'));
  assert.ok(!view.container.querySelector('dl'), 'legacy sampling parameters have no display panel');
  assert.doesNotMatch(view.container.textContent, /temperature|max_tokens|Chat parameters for this preset|Only overrides|preset\.samplingParams/);
});

test('导入报告忽略旧响应中的采样参数，保留兼容说明和管理链接', async () => {
  global.fetch = async url => {
    if (String(url) === '/api/prompt-presets/import') {
      return jsonResponse({
        preset_id: 'legacy-sampling',
        preset_name: 'Legacy preset',
        total: 2,
        enabled: 1,
        warnings: ['Legacy import compatibility note.'],
        sampling_params: { temperature: 0, max_tokens: 2048, streaming: false },
      }, 201);
    }
    if (String(url) === '/api/prompt-presets') return jsonResponse({ presets: [] });
    throw new Error(`unexpected fetch: ${url}`);
  };
  const { Component, toastCalls } = loadUiModule('src/app/settings/prompt-presets/page.tsx', {
    translations: REPORT_TRANSLATIONS,
  });
  const view = render(React.createElement(Component));
  await view.findByText('preset.empty');
  selectImportFile(view);

  await view.findByText('Legacy import compatibility note.');
  assert.ok(view.getByText('Imported "Legacy preset"'));
  assert.ok(view.getByText('2 entries, 1 enabled'));
  assert.equal(view.getByRole('link', { name: 'preset.manage' }).getAttribute('href'), '/settings/prompt-presets/legacy-sampling');
  assert.ok(toastCalls.some(([message, type]) => message === 'Imported: 2 entries, 1 enabled' && type === 'info'));
  assert.ok(!view.container.querySelector('dl'), 'legacy import sampling parameters have no display panel');
  assert.doesNotMatch(view.container.textContent, /temperature|max_tokens|Chat parameters for this preset|Only overrides|preset\.samplingParams/);
});

const WARNING_TRANSLATIONS = {
  ...REPORT_TRANSLATIONS,
  'preset.warning.unsupported_macro': 'Entry {entry} contains the unsupported macro or syntax {{{macro}}}.',
  'preset.warning.unsupported_fields': 'These preset fields are not applied: {fields}.',
  'preset.warning.unknown': 'Other compatibility note: {code} {details}',
};

test('code 型兼容说明按当前语言渲染，未知 code 兜底显示，旧字符串原样保留', async () => {
  global.fetch = async url => {
    if (String(url) === '/api/prompt-presets/import') {
      return jsonResponse({
        preset_id: 'coded', preset_name: 'Coded preset', total: 1, enabled: 1,
        warnings: [
          { code: 'unsupported_macro', params: { entry: 'Main', macro: 'random' } },
          { code: 'unsupported_fields', params: { fields: 'wi_format, impersonation_prompt' } },
          { code: 'future_code', params: { key: 'value' } },
          'Legacy plain note.',
        ],
      }, 201);
    }
    if (String(url) === '/api/prompt-presets') return jsonResponse({ presets: [] });
    throw new Error(`unexpected fetch: ${url}`);
  };
  const { Component } = loadUiModule('src/app/settings/prompt-presets/page.tsx', { translations: WARNING_TRANSLATIONS });
  const view = render(React.createElement(Component));
  await view.findByText('preset.empty');
  selectImportFile(view);

  await view.findByText('Entry Main contains the unsupported macro or syntax {{random}}.');
  assert.ok(view.getByText('These preset fields are not applied: wi_format, impersonation_prompt.'));
  assert.ok(view.getByText('Other compatibility note: future_code key=value'));
  assert.ok(view.getByText('Legacy plain note.'));
  assert.doesNotMatch(view.container.textContent, /preset\.warning\./);
});

test('删除刚导入的预设会清掉报告，避免管理链接指向不存在的页面', async () => {
  let deleted = false;
  window.confirm = () => true;
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    if (requestUrl === '/api/prompt-presets/import') {
      return jsonResponse({ preset_id: PRESET.id, preset_name: PRESET.name, total: 1, enabled: 1 }, 201);
    }
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && init.method === 'DELETE') {
      deleted = true;
      return jsonResponse({ ok: true });
    }
    if (requestUrl === '/api/prompt-presets') {
      return jsonResponse({ presets: deleted ? [] : [{ ...PRESET, entry_count: 1, enabled_count: 1, is_built_in: false }] });
    }
    throw new Error(`unexpected fetch: ${init.method || 'GET'} ${requestUrl}`);
  };
  const { Component } = loadUiModule('src/app/settings/prompt-presets/page.tsx', { translations: REPORT_TRANSLATIONS });
  const view = render(React.createElement(Component));
  const input = selectImportFile(view);
  await view.findByRole('heading', { name: 'Import report' });
  await waitFor(() => assert.equal(input.disabled, false));

  fireEvent.click(await view.findByTitle('preset.delete'));
  await view.findByText('preset.empty');
  assert.equal(view.queryByRole('heading', { name: 'Import report' }), null);
  assert.equal(view.queryByRole('link', { name: 'preset.manage' }), null);
});

test('重新导入失败时不保留上一次的导入报告', async () => {
  let imports = 0;
  global.fetch = async url => {
    if (String(url) === '/api/prompt-presets/import') {
      imports += 1;
      return imports === 1
        ? jsonResponse({ preset_id: 'first', preset_name: 'First preset', total: 1, enabled: 1 }, 201)
        : jsonResponse({ error: 'broken file' }, 400);
    }
    if (String(url) === '/api/prompt-presets') return jsonResponse({ presets: [] });
    throw new Error(`unexpected fetch: ${url}`);
  };
  const { Component, toastCalls } = loadUiModule('src/app/settings/prompt-presets/page.tsx', { translations: REPORT_TRANSLATIONS });
  const view = render(React.createElement(Component));
  await view.findByText('preset.empty');
  const input = selectImportFile(view);
  await view.findByText('Imported "First preset"');
  await waitFor(() => assert.equal(input.disabled, false));

  selectImportFile(view, 'Broken.json');
  await waitFor(() => assert.ok(toastCalls.some(([message, type]) => message === 'preset.importError: broken file' && type === 'error')));
  await waitFor(() => assert.equal(input.disabled, false));
  assert.equal(view.queryByText('Imported "First preset"'), null);
  assert.equal(view.queryByRole('heading', { name: 'Import report' }), null);
});

test('新建的空预设详情不显示兼容报告', async () => {
  global.fetch = async url => {
    if (String(url).endsWith('/entries')) return jsonResponse({ entries: [] });
    return jsonResponse({ ...PRESET, import_warnings: [] });
  };
  const { Component } = loadUiModule('src/app/settings/prompt-presets/[id]/page.tsx', {
    unwrapParams: true,
    translations: REPORT_TRANSLATIONS,
  });
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  await view.findByRole('heading', { name: PRESET.name });
  assert.equal(view.queryByRole('heading', { name: 'Preset compatibility' }), null);
  assert.equal(view.queryByText(REPORT_TRANSLATIONS['preset.noEnabledEntries']), null);
});

test('预设详情支持搜索与筛选，筛选激活时暂停拖拽排序并在清除后恢复', async () => {
  const entries = [
    { ...ENTRY, id: 'e1', name: 'System Prompt', role: 'system', content: 'core rules', enabled: true, sort_order: 0, token_count: 12, injection_trigger: [] },
    { ...ENTRY, id: 'e2', name: 'Regen Guard', role: 'user', content: 'retry hint', enabled: false, sort_order: 10, token_count: 8, injection_trigger: ['regenerate'] },
  ];
  global.fetch = async url => {
    const requestUrl = String(url);
    if (requestUrl === `/api/prompt-presets/${PRESET.id}`) return jsonResponse(PRESET);
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries`) return jsonResponse({ entries, total_enabled_tokens: 12 });
    throw new Error(`unexpected fetch: ${requestUrl}`);
  };

  const { Component } = loadUiModule('src/app/settings/prompt-presets/[id]/page.tsx', {
    unwrapParams: true,
    translations: {
      'preset.dragHandleLabel': 'Drag to reorder: {name}',
      'preset.dragPausedLabel': 'Clear filters to reorder: {name}',
      'preset.tokenCount': '{count} tokens',
      'preset.enabledTokensSummary': '{enabled} / {total} entries enabled · {tokens} tokens',
      'preset.triggerBadge': 'trigger: {trigger}',
    },
  });
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));

  await view.findByText('System Prompt');
  assert.ok(view.getByText('Regen Guard'));
  assert.ok(view.getByText('1 / 2 entries enabled · 12 tokens'));
  assert.ok(view.getByText('12 tokens'));
  assert.ok(view.getByText('8 tokens'));
  assert.ok(view.getByText('trigger: regenerate'));

  // Drag handle enabled when no filter is active
  const dragHandle = view.getByRole('button', { name: 'Drag to reorder: System Prompt' });
  assert.equal(dragHandle.disabled, false);

  // Filter by search query
  const searchInput = view.getByPlaceholderText('preset.searchPlaceholder');
  fireEvent.change(searchInput, { target: { value: 'Regen' } });
  assert.equal(view.queryByText('System Prompt'), null);
  assert.ok(view.getByText('Regen Guard'));
  assert.ok(view.getByText('preset.filterActiveDragHint'));

  // Drag handle disabled while filter is active
  const pausedHandle = view.getByRole('button', { name: 'Clear filters to reorder: Regen Guard' });
  assert.equal(pausedHandle.disabled, true);

  // Clear filters restores full list and re-enables drag handles
  fireEvent.click(view.getByRole('button', { name: 'preset.clearFilters' }));
  assert.ok(view.getByText('System Prompt'));
  assert.equal(view.getByRole('button', { name: 'Drag to reorder: System Prompt' }).disabled, false);
});

test('预设详情编辑弹窗支持配置 injection_trigger 并通过 PATCH 持久化', async () => {
  let savedPayload = null;
  let currentEntries = [
    { ...ENTRY, id: 'e1', name: 'Reminder', role: 'system', content: 'stay sharp', enabled: true, sort_order: 10, token_count: 5, injection_trigger: [] },
  ];
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    const method = init.method || 'GET';
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && method === 'GET') return jsonResponse(PRESET);
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries` && method === 'GET') {
      return jsonResponse({ entries: currentEntries });
    }
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries/e1` && method === 'PATCH') {
      savedPayload = JSON.parse(init.body);
      currentEntries = currentEntries.map(item => ({ ...item, ...savedPayload }));
      return jsonResponse(currentEntries[0]);
    }
    throw new Error(`unexpected fetch: ${method} ${requestUrl}`);
  };

  const { Component } = loadUiModule('src/app/settings/prompt-presets/[id]/page.tsx', {
    unwrapParams: true,
    translations: {
      'preset.triggerNormal': 'normal',
      'preset.triggerRegenerate': 'regenerate',
      'preset.triggerBadge': 'trigger: {trigger}',
    },
  });
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  await view.findByText('Reminder');

  fireEvent.click(view.getByRole('button', { name: 'preset.edit: Reminder' }));
  const regenCheckbox = await view.findByLabelText('regenerate');
  assert.equal(regenCheckbox.checked, false);
  fireEvent.click(regenCheckbox);
  assert.equal(regenCheckbox.checked, true);

  fireEvent.click(view.getByRole('button', { name: 'preset.save' }));
  await waitFor(() => assert.deepEqual(savedPayload?.injection_trigger, ['regenerate']));
  await view.findByText('trigger: regenerate');
});

test('组装调试器面板默认折叠，展开后加载角色与对话并展示干跑组装结果', async () => {
  let previewRequestBody = null;
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    const method = init.method || 'GET';
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && method === 'GET') return jsonResponse(PRESET);
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries` && method === 'GET') {
      return jsonResponse({ entries: [{ ...ENTRY, token_count: 6 }] });
    }
    if (requestUrl === '/api/characters' && method === 'GET') {
      return jsonResponse([{ id: 'char-1', name: 'Luna' }]);
    }
    if (requestUrl.startsWith('/api/conversations?character_id=char-1') && method === 'GET') {
      return jsonResponse([{ id: 'conv-1', title: 'Moonlit Chat' }]);
    }
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/preview` && method === 'POST') {
      previewRequestBody = JSON.parse(init.body);
      return jsonResponse({
        presetId: PRESET.id,
        characterId: 'char-1',
        conversationId: 'conv-1',
        generationType: 'regenerate',
        messages: [
          { index: 0, role: 'system', content: 'Assembled system prompt for Luna', tokenCount: 15 },
          { index: 1, role: 'user', content: 'Hello Luna!', tokenCount: 4 },
        ],
        markers: [
          { key: 'charDescription', present: true, enabled: true, hasContent: true, expanded: true },
          { key: 'chatHistory', present: true, enabled: true, hasContent: true, expanded: true },
        ],
        totals: {
          messageCount: 2,
          totalTokens: 19,
          enabledEntryCount: 1,
          enabledEntryTokens: 6,
        },
      });
    }
    throw new Error(`unexpected fetch: ${method} ${requestUrl}`);
  };

  const { Component } = loadUiModule('src/app/settings/prompt-presets/[id]/page.tsx', {
    unwrapParams: true,
    translations: {
      'preset.debuggerSummaryMessages': '{count} assembled messages',
      'preset.debuggerSummaryTokens': '{tokens} total tokens',
      'preset.tokenCount': '{count} tokens',
    },
  });
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  await view.findByRole('heading', { name: PRESET.name });

  // Expand debugger panel
  fireEvent.click(view.getByRole('button', { name: 'preset.debuggerExpand' }));
  await view.findByRole('option', { name: 'Luna' });
  await view.findByRole('option', { name: 'Moonlit Chat' });

  fireEvent.change(view.getByLabelText('preset.debuggerConversation'), { target: { value: 'conv-1' } });
  fireEvent.change(view.getByLabelText('preset.debuggerGenerationType'), { target: { value: 'regenerate' } });
  fireEvent.click(view.getByRole('button', { name: 'preset.debuggerRun' }));

  await view.findByText('Assembled system prompt for Luna');
  assert.ok(view.getByText('Hello Luna!'));
  assert.ok(view.getByText('2 assembled messages'));
  assert.ok(view.getByText('19 total tokens'));
  assert.deepEqual(previewRequestBody, {
    characterId: 'char-1',
    conversationId: 'conv-1',
    generationType: 'regenerate',
  });
});

test('组装调试器展开后说明预览不执行 SPreset 请求脚本（中英文文案齐全）', () => {
  const { zh, en } = require('../src/lib/i18n.ts').default;
  assert.equal(typeof zh['preset.debuggerScriptNotice'], 'string');
  assert.equal(typeof en['preset.debuggerScriptNotice'], 'string');
  assert.ok(zh['preset.debuggerScriptNotice'].includes('SPreset'));
  assert.ok(zh['preset.debuggerScriptNotice'].includes('不会执行'));
  assert.ok(en['preset.debuggerScriptNotice'].includes('SPreset'));
  assert.ok(en['preset.debuggerScriptNotice'].includes('does not'));

  const AssemblyDebuggerPanel = require('../src/components/presets/AssemblyDebuggerPanel.tsx').default;
  const originalFetch = global.fetch;
  global.fetch = async () => jsonResponse([]);
  try {
    const viewZh = render(React.createElement(AssemblyDebuggerPanel, {
      presetId: 'preset-a',
      t: key => zh[key] || key,
    }));
    fireEvent.click(viewZh.getByRole('button', { name: zh['preset.debuggerExpand'] }));
    assert.ok(viewZh.getByText(zh['preset.debuggerScriptNotice']));
    viewZh.unmount();

    const viewEn = render(React.createElement(AssemblyDebuggerPanel, {
      presetId: 'preset-a',
      t: key => en[key] || key,
    }));
    fireEvent.click(viewEn.getByRole('button', { name: en['preset.debuggerExpand'] }));
    assert.ok(viewEn.getByText(en['preset.debuggerScriptNotice']));
    viewEn.unmount();
  } finally {
    global.fetch = originalFetch;
  }
});

test('聊天内注入分区拖拽排序只提交本分区顺序，且乐观更新不改动其他分区的 sort_order', async () => {
  const originalDndCore = require('@dnd-kit/core');
  const dragHandlers = [];
  const dndCoreMock = {
    ...originalDndCore,
    DndContext: ({ children, onDragEnd }) => {
      dragHandlers.push(onDragEnd);
      return React.createElement('div', null, children);
    },
  };

  let currentEntries = [
    { ...ENTRY, id: 'r1', name: 'R1', injection_position: 0, sort_order: 0 },
    { ...ENTRY, id: 'c1', name: 'C1', injection_position: 1, sort_order: 10 },
    { ...ENTRY, id: 'r2', name: 'R2', injection_position: 0, sort_order: 20 },
    { ...ENTRY, id: 'c2', name: 'C2', injection_position: 1, sort_order: 30 },
    { ...ENTRY, id: 'r3', name: 'R3', injection_position: 0, sort_order: 40 },
  ];
  let reorderBody = null;
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    const method = init.method || 'GET';
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && method === 'GET') return jsonResponse(PRESET);
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries` && method === 'GET') {
      return jsonResponse({ entries: currentEntries });
    }
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries/reorder` && method === 'PUT') {
      reorderBody = JSON.parse(init.body);
      // 后端按槽位语义返回排序后的全量条目
      const posMap = new Map();
      const all = [...currentEntries].sort((a, b) => a.sort_order - b.sort_order);
      const movedSet = new Set(reorderBody.ids);
      const slots = all.filter(e => movedSet.has(e.id)).map(e => e.sort_order).sort((a, b) => a - b);
      const reorderedItems = reorderBody.ids.map((id, i) => {
        const found = currentEntries.find(e => e.id === id);
        return { ...found, sort_order: slots[i] };
      });
      reorderedItems.forEach(item => posMap.set(item.id, item.sort_order));
      currentEntries = all.map(e => posMap.has(e.id) ? { ...e, sort_order: posMap.get(e.id) } : e).sort((a, b) => a.sort_order - b.sort_order);
      return jsonResponse({ ok: true, entries: currentEntries });
    }
    throw new Error(`unexpected fetch: ${method} ${requestUrl}`);
  };

  const { Component } = loadUiModule('src/app/settings/prompt-presets/[id]/page.tsx', {
    unwrapParams: true,
    extraMocks: { '@dnd-kit/core': dndCoreMock },
  });
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  await view.findByText('R1');
  assert.equal(dragHandlers.length, 2);

  // 触发普通分区（第 1 个 DndContext）把 R3 拖到 R1 的位置
  await act(async () => {
    await dragHandlers[0]({ active: { id: 'r3' }, over: { id: 'r1' } });
  });

  assert.deepEqual(reorderBody, { ids: ['r3', 'r1', 'r2'] });
  // 其他分区条目 sort_order 不变（c1=10, c2=30），R 分区占据 0/20/40 槽位
  assert.deepEqual(currentEntries.map(e => [e.id, e.sort_order]), [
    ['r3', 0], ['c1', 10], ['r1', 20], ['c2', 30], ['r2', 40],
  ]);
});

test('dragging entries that share a sort_order shows the new order before the server replies', async () => {
  const originalDndCore = require('@dnd-kit/core');
  const dragHandlers = [];
  const dndCoreMock = {
    ...originalDndCore,
    DndContext: ({ children, onDragEnd }) => {
      dragHandlers.push(onDragEnd);
      return React.createElement('div', null, children);
    },
  };
  const entries = [
    { ...ENTRY, id: 'e1', name: 'Alpha', injection_position: 0, sort_order: 10 },
    { ...ENTRY, id: 'e2', name: 'Bravo', injection_position: 0, sort_order: 10 },
    { ...ENTRY, id: 'e3', name: 'Charlie', injection_position: 0, sort_order: 20 },
  ];
  let failSave = null;
  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    const method = init.method || 'GET';
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && method === 'GET') return jsonResponse(PRESET);
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries` && method === 'GET') return jsonResponse({ entries });
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries/reorder` && method === 'PUT') {
      return new Promise(resolve => { failSave = () => resolve(jsonResponse({ error: 'save failed' }, 500)); });
    }
    throw new Error(`unexpected fetch: ${method} ${requestUrl}`);
  };

  const { Component } = loadUiModule('src/app/settings/prompt-presets/[id]/page.tsx', {
    unwrapParams: true,
    extraMocks: { '@dnd-kit/core': dndCoreMock },
  });
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  await view.findByText('Alpha');
  const shownOrder = () => ['Alpha', 'Bravo', 'Charlie']
    .sort((a, b) => view.container.textContent.indexOf(a) - view.container.textContent.indexOf(b));
  assert.deepEqual(shownOrder(), ['Alpha', 'Bravo', 'Charlie']);

  let saving;
  await act(async () => {
    saving = dragHandlers[0]({ active: { id: 'e2' }, over: { id: 'e1' } });
  });
  assert.deepEqual(shownOrder(), ['Bravo', 'Alpha', 'Charlie']);

  await act(async () => {
    failSave();
    await saving;
  });
  assert.deepEqual(shownOrder(), ['Alpha', 'Bravo', 'Charlie']);
});

test('usePromptPresetLifecycle 忽略迟到的成功与失败响应并中止旧请求', async () => {
  const { usePromptPresetLifecycle } = require('../src/hooks/settings/usePromptPresetLifecycle.ts');
  const requests = [];
  const applied = [];
  const toastCalls = [];
  let api = null;

  function Harness() {
    const loader = React.useCallback(async (signal, isCurrent) => {
      const req = deferred();
      requests.push({ req, signal, isCurrent });
      const value = await req.promise;
      if (!isCurrent()) return;
      applied.push(value);
    }, []);
    api = usePromptPresetLifecycle({
      t: key => key,
      showToast: (...args) => toastCalls.push(args),
      loader,
    });
    return React.createElement('div', null, api.loading ? 'loading' : (api.loadError || 'ready'));
  }

  const view = render(React.createElement(Harness));
  await waitFor(() => assert.equal(requests.length, 1));
  assert.equal(view.container.textContent, 'loading');

  // 触发第二次加载：应立即 abort 第一次请求
  let secondLoad;
  await act(async () => {
    secondLoad = api.load();
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests[0].isCurrent(), false);
  assert.equal(requests[1].signal.aborted, false);
  assert.equal(requests[1].isCurrent(), true);

  // 第二次加载先成功
  await act(async () => {
    requests[1].req.resolve('fresh');
    await secondLoad;
  });
  assert.deepEqual(applied, ['fresh']);
  assert.equal(api.loading, false);
  assert.equal(api.loadError, null);

  // 第一次加载迟到成功应被忽略
  await act(async () => {
    requests[0].req.resolve('stale');
    await requests[0].req.promise;
  });
  assert.deepEqual(applied, ['fresh']);

  // 再触发第三次和第四次加载，第三次迟到失败也不得污染 loadError 或弹 toast
  let thirdLoad;
  let fourthLoad;
  await act(async () => {
    thirdLoad = api.load();
    fourthLoad = api.load();
  });
  assert.equal(requests.length, 4);
  assert.equal(requests[2].signal.aborted, true);

  await act(async () => {
    requests[3].req.resolve('latest');
    await fourthLoad;
  });
  await act(async () => {
    requests[2].req.reject(new Error('stale network failure'));
    await thirdLoad;
  });
  assert.deepEqual(applied, ['fresh', 'latest']);
  assert.equal(api.loadError, null);
  assert.deepEqual(toastCalls, []);
});

test('usePromptPresetLifecycle 在卸载和 AbortError 时静默取消且不弹错误提示', async () => {
  const { usePromptPresetLifecycle } = require('../src/hooks/settings/usePromptPresetLifecycle.ts');
  const requests = [];
  const toastCalls = [];
  let api = null;

  function Harness() {
    const loader = React.useCallback(async (signal) => {
      const req = deferred();
      requests.push({ req, signal });
      await req.promise;
    }, []);
    api = usePromptPresetLifecycle({
      t: key => key,
      showToast: (...args) => toastCalls.push(args),
      loader,
    });
    return React.createElement('div', null, api.loadError || (api.loading ? 'loading' : 'ready'));
  }

  const view = render(React.createElement(Harness));
  await waitFor(() => assert.equal(requests.length, 1));

  // 直接抛出 AbortError 不应设置 loadError 或弹 toast
  await act(async () => {
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    requests[0].req.reject(abortErr);
    await Promise.resolve();
  });
  assert.equal(api.loadError, null);
  assert.deepEqual(toastCalls, []);

  // 启动新请求后卸载组件：应 abort 信号且后续拒绝静默忽略
  let pendingLoad;
  await act(async () => {
    pendingLoad = api.load();
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].signal.aborted, false);

  view.unmount();
  assert.equal(requests[1].signal.aborted, true);

  await act(async () => {
    requests[1].req.reject(new Error('unmounted rejection'));
    await pendingLoad;
  });
  assert.deepEqual(toastCalls, []);
});

test('usePromptPresetLifecycle 同步锁住并发操作并在完成后释放', async () => {
  const { usePromptPresetLifecycle } = require('../src/hooks/settings/usePromptPresetLifecycle.ts');
  let api = null;

  function Harness() {
    const loader = React.useCallback(async () => {}, []);
    api = usePromptPresetLifecycle({
      t: key => key,
      showToast: () => {},
      loader,
    });
    return React.createElement('div', null, api.pendingAction || 'idle');
  }

  const view = render(React.createElement(Harness));
  await waitFor(() => assert.equal(api.loading, false));

  let firstAcquired;
  let secondAcquired;
  await act(async () => {
    firstAcquired = api.beginAction('save:1');
    secondAcquired = api.beginAction('delete:1');
  });
  assert.equal(firstAcquired, true);
  assert.equal(secondAcquired, false);
  assert.equal(api.pendingActionRef.current, 'save:1');
  assert.equal(api.pendingAction, 'save:1');
  assert.equal(view.container.textContent, 'save:1');

  await act(async () => {
    api.finishAction();
  });
  assert.equal(api.pendingActionRef.current, null);
  assert.equal(api.pendingAction, null);
  assert.equal(view.container.textContent, 'idle');

  let thirdAcquired;
  await act(async () => {
    thirdAcquired = api.beginAction('delete:1');
  });
  assert.equal(thirdAcquired, true);
  assert.equal(api.pendingActionRef.current, 'delete:1');
});

test('取消删除确认不会锁死操作，详情页切换路由 id 重置加载态而变更后刷新保持静默', async () => {
  const secondPreset = deferred();
  const secondEntries = deferred();
  const refreshPreset = deferred();
  const refreshEntries = deferred();
  let confirmCalls = 0;
  let firstPresetReads = 0;

  window.confirm = () => {
    confirmCalls += 1;
    return false;
  };

  global.fetch = async (url, init = {}) => {
    const requestUrl = String(url);
    const method = init.method || 'GET';
    if (requestUrl === `/api/prompt-presets/${PRESET.id}` && method === 'GET') {
      firstPresetReads += 1;
      return firstPresetReads === 1 ? jsonResponse(PRESET) : refreshPreset.promise;
    }
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries` && method === 'GET') {
      return firstPresetReads === 1 ? jsonResponse({ entries: [ENTRY] }) : refreshEntries.promise;
    }
    if (requestUrl === `/api/prompt-presets/${PRESET.id}/entries` && method === 'POST') {
      return jsonResponse({ id: 'entry-b' }, 201);
    }
    if (requestUrl === '/api/prompt-presets/preset-b' && method === 'GET') {
      return secondPreset.promise;
    }
    if (requestUrl === '/api/prompt-presets/preset-b/entries' && method === 'GET') {
      return secondEntries.promise;
    }
    throw new Error(`unexpected fetch: ${method} ${requestUrl}`);
  };

  const { Component } = loadUiModule(
    'src/app/settings/prompt-presets/[id]/page.tsx',
    { unwrapParams: true },
  );
  const view = render(React.createElement(Component, { params: { value: { id: PRESET.id } } }));
  const deleteButton = await view.findByRole('button', { name: `preset.delete: ${ENTRY.name}` });
  const addButton = view.getByRole('button', { name: 'preset.addEntry' });

  // 取消确认后不能锁死按钮
  fireEvent.click(deleteButton);
  assert.equal(confirmCalls, 1);
  assert.equal(deleteButton.disabled, false);
  assert.equal(addButton.disabled, false);

  // 新增条目后的刷新应保持静默，不退回 loading 占位
  fireEvent.click(addButton);
  await waitFor(() => assert.equal(firstPresetReads, 2));
  assert.equal(view.queryByRole('status', { name: 'preset.loading' }), null);
  assert.ok(view.getByRole('heading', { name: PRESET.name }));

  await act(async () => {
    refreshPreset.resolve(jsonResponse(PRESET));
    refreshEntries.resolve(jsonResponse({ entries: [ENTRY] }));
    await Promise.all([refreshPreset.promise, refreshEntries.promise]);
  });
  await waitFor(() => assert.equal(addButton.disabled, false));

  // 路由 id 切换时应重置 loading 为 true
  view.rerender(React.createElement(Component, { params: { value: { id: 'preset-b' } } }));
  assert.ok(view.getByRole('status', { name: 'preset.loading' }));

  await act(async () => {
    secondPreset.resolve(jsonResponse({ ...PRESET, id: 'preset-b', name: 'Preset B' }));
    secondEntries.resolve(jsonResponse({ entries: [] }));
    await Promise.all([secondPreset.promise, secondEntries.promise]);
  });
  await view.findByRole('heading', { name: 'Preset B' });
  assert.equal(view.queryByRole('status', { name: 'preset.loading' }), null);
});
