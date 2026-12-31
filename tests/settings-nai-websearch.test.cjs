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
const originalTsExtension = require.extensions['.ts'];
const originalTsxExtension = require.extensions['.tsx'];
const originalFetch = global.fetch;

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [
      mapped,
      `${mapped}.ts`,
      `${mapped}.tsx`,
      path.join(mapped, 'index.ts'),
      path.join(mapped, 'index.tsx'),
    ]) {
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

const { API_KEY_MASK } = require('../src/lib/constants.ts');
const { DEFAULT_SETTINGS, DEFAULT_WEB_SEARCH_SETTINGS } = require('../src/types/index.ts');
const { NaiAccountBalance } = require('../src/components/settings/NaiAccountBalance.tsx');
const { WebSearchSettingsSection } = require('../src/components/settings/WebSearchSettingsSection.tsx');

const TRANSLATIONS = {
  'settings.naiAccountExpires': 'expires:{date}',
  'settings.naiAccountAnlasBreakdown': ' ({subscription}+{purchased})',
  'settings.naiAccountOpusRefill': 'refill:{duration}',
  'settings.naiAccountDurationHm': '{h}h {m}m',
  'settings.naiAccountDurationM': '{m}m',
  'settings.webSearchApiKey': 'API Key ({provider})',
  'settings.webSearchApiKeyHint': 'Fallback env: {env}',
};
const t = key => TRANSLATIONS[key] ?? key;

const okJson = value => new Response(JSON.stringify(value), {
  status: 200,
  headers: { 'content-type': 'application/json' },
});

test.afterEach(() => {
  cleanup();
  if (originalFetch === undefined) delete global.fetch;
  else global.fetch = originalFetch;
});

test.after(async () => {
  Module._resolveFilename = originalResolveFilename;
  if (originalTsExtension === undefined) delete require.extensions['.ts'];
  else require.extensions['.ts'] = originalTsExtension;
  if (originalTsxExtension === undefined) delete require.extensions['.tsx'];
  else require.extensions['.tsx'] = originalTsxExtension;
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('NaiAccountBalance disables query button for empty or whitespace API keys', () => {
  const emptyView = render(React.createElement(NaiAccountBalance, { apiKey: '', t }));
  assert.equal(emptyView.getByRole('button', { name: 'settings.naiAccountQuery' }).disabled, true);
  assert.ok(emptyView.getByText('settings.naiAccountHint'));
  emptyView.unmount();

  const blankView = render(React.createElement(NaiAccountBalance, { apiKey: '   \t  ', t }));
  assert.equal(blankView.getByRole('button', { name: 'settings.naiAccountQuery' }).disabled, true);
});

test('NaiAccountBalance omits masked api_key and sends unmasked api_key in POST body', async () => {
  const requests = [];
  let releaseMasked;
  global.fetch = async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body) });
    if (requests.length === 1) {
      await new Promise(resolve => { releaseMasked = resolve; });
    }
    return okJson({
      account: {
        tier: 3,
        active: true,
        expires_at: null,
        anlas: { subscription: 10000, purchased: 0 },
        opus_usage: null,
      },
    });
  };

  const maskedView = render(React.createElement(NaiAccountBalance, { apiKey: API_KEY_MASK, t }));
  const maskedButton = maskedView.getByRole('button', { name: 'settings.naiAccountQuery' });
  assert.equal(maskedButton.disabled, false);

  act(() => {
    fireEvent.click(maskedButton);
  });
  await waitFor(() => assert.equal(typeof releaseMasked, 'function'));
  assert.equal(maskedButton.disabled, true);
  assert.ok(maskedView.container.querySelector('.spinner-sm'));

  await act(async () => {
    releaseMasked();
  });
  await waitFor(() => assert.ok(maskedView.getByRole('button', { name: 'settings.naiAccountRefresh' })));
  assert.equal(requests[0].url, '/api/image-gen/nai-account');
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(requests[0].body, {});
  maskedView.unmount();

  const unmaskedView = render(React.createElement(NaiAccountBalance, { apiKey: 'synthetic-nai-token', t }));
  await act(async () => {
    fireEvent.click(unmaskedView.getByRole('button', { name: 'settings.naiAccountQuery' }));
  });
  await waitFor(() => assert.equal(requests.length, 2));
  assert.deepEqual(requests[1].body, { api_key: 'synthetic-nai-token' });
});

test('NaiAccountBalance renders tier names, status labels, Anlas, Opus usage, and formatDuration branches', async () => {
  const scenarios = [
    {
      account: {
        tier: 3,
        active: true,
        expires_at: '2027-01-15',
        anlas: { subscription: 10000, purchased: 2500 },
        opus_usage: {
          remaining_percent: 87.46,
          is_negative: true,
          seconds_until_next_percent: 5400,
        },
      },
      verify: view => {
        const text = view.container.textContent;
        assert.match(text, /Opus · expires:2027-01-15/);
        assert.ok(text.includes((12500).toLocaleString()));
        assert.ok(text.includes(`(${(10000).toLocaleString()}+${(2500).toLocaleString()})`));
        assert.ok(text.includes('87.5%'));
        assert.ok(text.includes('settings.naiAccountOpusNegative'));
        assert.ok(text.includes('refill:1h 30m'));
      },
    },
    {
      account: {
        tier: 99,
        active: true,
        expires_at: null,
        anlas: null,
        opus_usage: {
          remaining_percent: 42,
          is_negative: false,
          seconds_until_next_percent: 900,
        },
      },
      verify: view => {
        const text = view.container.textContent;
        assert.match(text, /Tier 99 · settings\.naiAccountActive/);
        assert.ok(text.includes('settings.naiAccountUnknown'));
        assert.ok(text.includes('42%'));
        assert.equal(text.includes('settings.naiAccountOpusNegative'), false);
        assert.ok(text.includes('refill:15m'));
      },
    },
    {
      account: {
        tier: 0,
        active: false,
        expires_at: null,
        anlas: { subscription: 0, purchased: 500 },
        opus_usage: {
          remaining_percent: 99,
          is_negative: false,
          seconds_until_next_percent: 10,
        },
      },
      verify: view => {
        const text = view.container.textContent;
        assert.match(text, /Paper · settings\.naiAccountInactive/);
        assert.ok(text.includes('refill:1m'));
      },
    },
    {
      account: {
        tier: 2,
        active: true,
        expires_at: null,
        anlas: { subscription: 1000, purchased: 0 },
        opus_usage: {
          remaining_percent: 100,
          is_negative: false,
          seconds_until_next_percent: 0,
        },
      },
      verify: view => {
        const text = view.container.textContent;
        assert.match(text, /Scroll · settings\.naiAccountActive/);
        assert.ok(text.includes('100%'));
        assert.equal(text.includes('refill:'), false);
      },
    },
  ];

  for (const scenario of scenarios) {
    global.fetch = async () => okJson({ account: scenario.account });
    const view = render(React.createElement(NaiAccountBalance, { apiKey: 'synthetic-key', t }));
    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: 'settings.naiAccountQuery' }));
    });
    await waitFor(() => assert.ok(view.container.querySelector('dl')));
    scenario.verify(view);
    view.unmount();
  }
});

test('NaiAccountBalance clears previously loaded account and shows error on failure', async () => {
  let attempt = 0;
  global.fetch = async () => {
    attempt += 1;
    if (attempt === 1) {
      return okJson({
        account: {
          tier: 1,
          active: true,
          expires_at: null,
          anlas: { subscription: 1000, purchased: 200 },
          opus_usage: null,
        },
      });
    }
    return new Response(JSON.stringify({ error: 'Upstream account unavailable' }), {
      status: 502,
      headers: { 'content-type': 'application/json' },
    });
  };

  const view = render(React.createElement(NaiAccountBalance, { apiKey: 'synthetic-key', t }));
  await act(async () => {
    fireEvent.click(view.getByRole('button', { name: 'settings.naiAccountQuery' }));
  });
  await waitFor(() => assert.ok(view.container.querySelector('dl')));
  assert.match(view.container.textContent, /Tablet · settings\.naiAccountActive/);

  await act(async () => {
    fireEvent.click(view.getByRole('button', { name: 'settings.naiAccountRefresh' }));
  });
  await waitFor(() => assert.ok(view.getByText('Upstream account unavailable')));
  assert.ok(view.container.querySelector('dl') === null);
  assert.ok(view.queryByText('settings.naiAccountHint') === null);
  assert.ok(view.getByRole('button', { name: 'settings.naiAccountQuery' }));
});

test('WebSearchSettingsSection hides detail inputs when disabled and enables via update', () => {
  const updates = [];
  const settingsWithoutWebSearch = { ...DEFAULT_SETTINGS, web_search: undefined };
  const view = render(React.createElement(WebSearchSettingsSection, {
    settings: settingsWithoutWebSearch,
    update: (key, value) => updates.push([key, value]),
    t,
  }));

  assert.ok(view.container.querySelector('#settings-web-search-provider') === null);
  assert.ok(view.container.querySelector('#settings-web-search-key') === null);
  assert.ok(view.container.querySelector('#settings-web-search-summary') === null);
  assert.ok(view.container.querySelector('#settings-web-search-rounds') === null);

  const toggle = view.getByRole('checkbox', { name: 'settings.webSearchEnabled' });
  assert.equal(toggle.checked, false);
  fireEvent.click(toggle);

  assert.deepEqual(updates, [
    ['web_search', { ...DEFAULT_WEB_SEARCH_SETTINGS, enabled: true }],
  ]);
});

test('WebSearchSettingsSection switches providers, isolates api_keys, and updates env hints', () => {
  const updates = [];
  let currentWebSearch = {
    ...DEFAULT_WEB_SEARCH_SETTINGS,
    enabled: true,
    provider: 'deepseek',
    api_keys: {
      deepseek: 'ds-key-initial',
      tavily: 'tv-key-initial',
      exa: 'ex-key-initial',
    },
  };

  const renderSection = () => React.createElement(WebSearchSettingsSection, {
    settings: { ...DEFAULT_SETTINGS, web_search: currentWebSearch },
    update: (key, value) => {
      updates.push([key, value]);
      currentWebSearch = value;
    },
    t,
  });

  const view = render(renderSection());

  const checks = [
    {
      provider: 'deepseek',
      env: 'DEEPSEEK_API_KEY',
      nextKey: 'ds-key-updated',
      nextProvider: 'tavily',
    },
    {
      provider: 'tavily',
      env: 'TAVILY_API_KEY',
      nextKey: 'tv-key-updated',
      nextProvider: 'exa',
    },
    {
      provider: 'exa',
      env: 'EXA_API_KEY',
      nextKey: 'ex-key-updated',
      nextProvider: null,
    },
  ];

  for (const check of checks) {
    assert.ok(view.getByText(`API Key (settings.webSearchProvider.${check.provider})`));
    assert.ok(view.getByText(`Fallback env: ${check.env}`));

    const keyInput = view.container.querySelector('#settings-web-search-key');
    assert.equal(keyInput.value, currentWebSearch.api_keys[check.provider]);

    const expectedKeys = { ...currentWebSearch.api_keys, [check.provider]: check.nextKey };
    fireEvent.change(keyInput, { target: { value: check.nextKey } });
    assert.deepEqual(updates.at(-1)[1].api_keys, expectedKeys);
    view.rerender(renderSection());

    if (check.nextProvider) {
      const select = view.container.querySelector('#settings-web-search-provider');
      fireEvent.change(select, { target: { value: check.nextProvider } });
      assert.equal(updates.at(-1)[1].provider, check.nextProvider);
      view.rerender(renderSection());
    }
  }

  assert.deepEqual(currentWebSearch.api_keys, {
    deepseek: 'ds-key-updated',
    tavily: 'tv-key-updated',
    exa: 'ex-key-updated',
  });
});

test('WebSearchSettingsSection validates positive integers for summary_target_chars and max_rounds', () => {
  const updates = [];
  const view = render(React.createElement(WebSearchSettingsSection, {
    settings: {
      ...DEFAULT_SETTINGS,
      web_search: {
        ...DEFAULT_WEB_SEARCH_SETTINGS,
        enabled: true,
        summary_target_chars: 1500,
        max_rounds: 3,
      },
    },
    update: (key, value) => updates.push([key, value]),
    t,
  }));

  const summaryInput = view.container.querySelector('#settings-web-search-summary');
  const roundsInput = view.container.querySelector('#settings-web-search-rounds');

  for (const invalid of ['0', '-10', '2.5', '150.5', '']) {
    fireEvent.change(summaryInput, { target: { value: invalid } });
    fireEvent.change(roundsInput, { target: { value: invalid } });
  }
  assert.equal(updates.length, 0);

  fireEvent.change(summaryInput, { target: { value: '2400' } });
  assert.equal(updates.length, 1);
  assert.equal(updates[0][0], 'web_search');
  assert.equal(updates[0][1].summary_target_chars, 2400);

  fireEvent.change(roundsInput, { target: { value: '6' } });
  assert.equal(updates.length, 2);
  assert.equal(updates[1][0], 'web_search');
  assert.equal(updates[1][1].max_rounds, 6);
});
