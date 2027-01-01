const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const React = require('react');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

const root = path.resolve(__dirname, '..');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function loadFresh(relativePath, mocks = {}) {
  const originalResolve = Module._resolveFilename;
  const originalLoad = Module._load;
  Module._resolveFilename = function resolveFilename(request, parent, ...args) {
    if (request.startsWith('@/')) {
      const base = path.join(root, 'src', request.slice(2));
      for (const file of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
        if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
      }
    }
    return originalResolve.call(this, request, parent, ...args);
  };
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.hasOwn(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const resolved = path.join(root, relativePath);
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    Module._resolveFilename = originalResolve;
    Module._load = originalLoad;
  }
}

test('fetchCachedJson coalesces concurrent requests, protects sibling aborts, and aborts sole caller', async t => {
  const cache = loadFresh('src/lib/client-fetch-cache.ts');
  const pending = [];
  t.mock.method(global, 'fetch', async (url, init = {}) => {
    const d = deferred();
    pending.push({ url, signal: init.signal, ...d });
    return d.promise;
  });

  // 1) Two concurrent callers share one in-flight request; aborting one does NOT abort the other.
  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = cache.fetchSettingsCached({ signal: c1.signal });
  const p2 = cache.fetchSettingsCached({ signal: c2.signal });

  assert.equal(pending.length, 1);
  c1.abort();
  await assert.rejects(p1, err => err && err.name === 'AbortError');
  assert.equal(pending[0].signal.aborted, false, 'aborting one sibling must not abort shared fetch');

  pending[0].resolve(Response.json({ theme: 'dark', language: 'en' }));
  const result = await p2;
  assert.deepEqual(result, { theme: 'dark', language: 'en' });

  // 2) Warm cache serves subsequent call without hitting fetch.
  const cachedResult = await cache.fetchSettingsCached();
  assert.deepEqual(cachedResult, { theme: 'dark', language: 'en' });
  assert.equal(pending.length, 1);

  // 3) Invalidating clears cache; aborting the sole caller DOES abort underlying fetch.
  cache.invalidateSettingsCache();
  const soleController = new AbortController();
  const solePromise = cache.fetchSettingsCached({ signal: soleController.signal });
  assert.equal(pending.length, 2);
  soleController.abort();
  await assert.rejects(solePromise, err => err && err.name === 'AbortError');
  assert.equal(pending[1].signal.aborted, true, 'aborting the sole caller should abort underlying fetch');
});

test('in-flight GET started before invalidation does not repopulate cache with stale data', async t => {
  const cache = loadFresh('src/lib/client-fetch-cache.ts');
  const pending = [];
  t.mock.method(global, 'fetch', async () => {
    const d = deferred();
    pending.push(d);
    return d.promise;
  });

  const stalePromise = cache.fetchSettingsCached();
  assert.equal(pending.length, 1);

  // Simulate PUT /api/settings completing while the initial GET is still in flight.
  cache.invalidateSettingsCache();

  // The old GET resolves with stale data.
  pending[0].resolve(Response.json({ model: 'old-model' }));
  assert.deepEqual(await stalePromise, { model: 'old-model' });

  // Next read must hit the network for fresh data rather than returning stale cached data.
  const freshPromise = cache.fetchSettingsCached();
  assert.equal(pending.length, 2);
  pending[1].resolve(Response.json({ model: 'new-model' }));
  assert.deepEqual(await freshPromise, { model: 'new-model' });
});

test('ThemeProvider and I18nProvider share one /api/settings request on mount and still retry twice on failure', async t => {
  const restore = installDomTestEnvironment();
  const prevCustomEvent = global.CustomEvent;
  global.CustomEvent = window.CustomEvent;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  t.after(async () => {
    global.CustomEvent = prevCustomEvent;
    await cleanupReactDomTestEnvironment(restore);
    delete global.IS_REACT_ACT_ENVIRONMENT;
  });

  const { render, act, waitFor, cleanup } = require('@testing-library/react');
  const { ThemeProvider } = loadFresh('src/lib/theme-provider.tsx');
  const { I18nProvider, useTranslation } = loadFresh('src/lib/i18n-context.tsx');
  const toastCalls = [];
  const SettingsBootstrapToast = loadFresh('src/components/ui/SettingsBootstrapToast.tsx', {
    '@/components/ui/Toast': { useToast: () => ({ showToast: (msg, type) => toastCalls.push({ msg, type }) }) },
  }).default;

  // Success path: shared single request
  let successCalls = 0;
  t.mock.method(global, 'fetch', async url => {
    if (url === '/api/settings') {
      successCalls += 1;
      return Response.json({ theme: 'dark', font_style: 'wenkai', font_size: 'large', language: 'en' });
    }
    return Response.json({});
  });

  function LangReadout() {
    const { lang } = useTranslation();
    return React.createElement('span', { 'data-testid': 'lang' }, lang);
  }

  const view1 = render(React.createElement(
    ThemeProvider,
    null,
    React.createElement(I18nProvider, null, React.createElement(LangReadout)),
  ));
  await waitFor(() => assert.ok(view1.getByTestId('lang').textContent === 'en'));
  assert.equal(successCalls, 1, 'ThemeProvider and I18nProvider must share one GET /api/settings');
  assert.equal(document.documentElement.classList.contains('dark'), true);
  cleanup();

  // Failure path: failed responses are never cached, retries happen, and bootstrap toast fires once
  let failCalls = 0;
  const warned = [];
  t.mock.method(console, 'warn', (...args) => warned.push(args.join(' ')));
  t.mock.method(global, 'fetch', async url => {
    if (url === '/api/settings') {
      failCalls += 1;
      return new Response(JSON.stringify({ error: 'db unavailable' }), { status: 500 });
    }
    return Response.json({});
  });

  render(React.createElement(
    ThemeProvider,
    null,
    React.createElement(I18nProvider, null, React.createElement(SettingsBootstrapToast)),
  ));

  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 150));
  });
  assert.ok(failCalls >= 2, `expected at least 2 retry attempts, got ${failCalls}`);
  assert.ok(warned.some(msg => msg.includes('[theme]')), 'ThemeProvider should log permanent failure');
  assert.ok(warned.some(msg => msg.includes('[i18n]')), 'I18nProvider should log permanent failure');
  assert.equal(toastCalls.length, 1, 'SettingsBootstrapToast should coalesce into one error toast');
  assert.equal(toastCalls[0].type, 'error');
  cleanup();
});

test('character editor shares prompt-presets fetch, lazily mounts CharacterTaskModelsField, and reuses warm settings/models cache', async t => {
  const restore = installDomTestEnvironment();
  global.IS_REACT_ACT_ENVIRONMENT = true;
  t.after(async () => {
    await cleanupReactDomTestEnvironment(restore);
    delete global.IS_REACT_ACT_ENVIRONMENT;
  });

  const { render, fireEvent, waitFor, cleanup } = require('@testing-library/react');
  const { ThemeProvider } = loadFresh('src/lib/theme-provider.tsx');
  const { I18nProvider } = loadFresh('src/lib/i18n-context.tsx');
  const { ToastProvider } = loadFresh('src/components/ui/Toast.tsx');
  const CharacterEditor = loadFresh('src/app/characters/[id]/page.tsx', {
    'next/navigation': { useRouter: () => ({ push() {}, replace() {}, back() {} }), usePathname: () => '/characters/c1' },
  }).default;

  const counts = {
    settingsGet: 0,
    presetsGet: 0,
    modelsGet: 0,
    modelsPost: 0,
    providersGet: 0,
    taskPromptsGet: 0,
  };

  t.mock.method(global, 'fetch', async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    if (url === '/api/settings' && method === 'GET') {
      counts.settingsGet += 1;
      return Response.json({ theme: 'light', language: 'en', model: 'gpt-4o' });
    }
    if (url === '/api/prompt-presets' && method === 'GET') {
      counts.presetsGet += 1;
      return Response.json({ presets: [{ id: 'p1', name: 'Default Preset', entry_count: 2 }] });
    }
    if (url === '/api/models' && method === 'GET') {
      counts.modelsGet += 1;
      return Response.json({ models: ['gpt-4o', 'claude-3-7'], error: null, cached: true });
    }
    if (url === '/api/models' && method === 'POST') {
      counts.modelsPost += 1;
      return Response.json({ models: ['gpt-4o', 'claude-3-7'], error: null, cached: false });
    }
    if (url === '/api/providers' && method === 'GET') {
      counts.providersGet += 1;
      return Response.json({ providers: [] });
    }
    if (url === '/api/task-model-prompts' && method === 'GET') {
      counts.taskPromptsGet += 1;
      return Response.json({ background: {}, image_prompt: {} });
    }
    if (url === '/api/characters/c1' && method === 'GET') {
      return Response.json({
        id: 'c1',
        name: 'Alice',
        avatar_url: null,
        basic_info: '',
        personality: '',
        scenario: '',
        greeting: 'Hello',
        alternate_greetings: [],
        example_dialogue: '',
        system_prompt: '',
        other_info: '',
        image_tags: '',
        user_image_tags: '',
        active_preset_id: 'p1',
        model_preset_bindings: [],
        memory_chat_injection_mode: 'full',
        background_provider_id: '',
        background_model: '',
        image_prompt_model: '',
        background_reasoning_by_model: {},
        image_prompt_reasoning_by_model: {},
        created_at: '2026-01-01',
        updated_at: '2026-01-01',
      });
    }
    return Response.json({});
  });

  const params = Object.assign(Promise.resolve({ id: 'c1' }), { status: 'fulfilled', value: { id: 'c1' } });
  const view = render(React.createElement(
    ThemeProvider,
    null,
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ToastProvider, null, React.createElement(CharacterEditor, { params })),
    ),
  ));

  await waitFor(() => assert.ok(view.container.querySelector('#editor-tab-models') !== null));
  await waitFor(() => assert.ok(counts.presetsGet === 1 && counts.modelsGet === 1));

  // On default tab: 1 settings GET, 1 presets GET, 1 models GET, 0 POST /api/models, 0 providers/task-prompts
  assert.equal(counts.settingsGet, 1);
  assert.equal(counts.presetsGet, 1);
  assert.equal(counts.modelsGet, 1);
  assert.equal(counts.modelsPost, 0);
  assert.equal(counts.providersGet, 0);
  assert.equal(counts.taskPromptsGet, 0);
  assert.equal(view.container.querySelector('#editor-panel-models').children.length, 0);

  // Opening the models tab lazily mounts CharacterTaskModelsField and reuses warm settings + default models cache
  fireEvent.click(view.container.querySelector('#editor-tab-models'));
  await waitFor(() => assert.ok(counts.providersGet === 1 && counts.taskPromptsGet === 1));
  assert.equal(counts.settingsGet, 1, 'models tab should reuse warm /api/settings cache');
  assert.equal(counts.modelsGet, 1, 'models tab should reuse warm default /api/models cache');
  assert.equal(counts.modelsPost, 0, 'models tab should not issue duplicate POST /api/models for default provider');

  // Switching away keeps CharacterTaskModelsField mounted
  fireEvent.click(view.container.querySelector('#editor-tab-identity'));
  assert.ok(view.container.querySelector('#editor-panel-models').children.length > 0);
  cleanup();
});
