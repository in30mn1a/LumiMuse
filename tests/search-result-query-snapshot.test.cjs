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

const staleResult = {
  messageId: 'message-old',
  snippet: 'old result',
  role: 'user',
  createdAt: '2026-08-01T00:00:00.000Z',
  conversationId: 'conversation-old',
  conversationTitle: 'Old conversation',
  characterId: 'character-old',
  characterName: 'Alice',
  avatarUrl: null,
  highlightRanges: [{ start: 0, end: 3, text: 'old' }],
};

function loadComponent(modulePath) {
  const clearSearch = () => {};
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/hooks/use-message-search') {
      return {
        useMessageSearch: () => ({
          results: [staleResult],
          loading: false,
          loadingMore: false,
          hasMore: false,
          error: null,
          loadMore: () => {},
          clearSearch,
        }),
      };
    }
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: key => key }) };
    }
    if (request === '@/components/ui/icons') {
      return new Proxy({}, { get: () => icon });
    }
    if (request === './CharacterList') {
      return { __esModule: true, default: () => React.createElement('div') };
    }
    if (request === 'next/link') {
      return { __esModule: true, default: props => React.createElement('a', props) };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve(modulePath);
    delete require.cache[resolved];
    return require(modulePath).default;
  } finally {
    Module._load = originalLoad;
  }
}

test.afterEach(() => cleanup());
test.after(() => {
  Module._resolveFilename = originalResolveFilename;
  delete global.IS_REACT_ACT_ENVIRONMENT;
  restoreDom();
});

test('GlobalSearch selects an old result with the query snapshot that produced it', async () => {
  const user = userEvent.setup({ document });
  const GlobalSearch = loadComponent('../src/components/search/GlobalSearch.tsx');
  let selection = null;
  render(React.createElement(GlobalSearch, {
    open: true,
    onClose: () => {},
    onConversationSelect: (...args) => { selection = args; },
  }));

  const dialog = within(document.body).getByRole('dialog');
  const input = within(dialog).getByRole('textbox');
  await waitFor(() => assert.equal(input.value, ''));
  await user.type(input, 'replacement query');
  await user.click(within(dialog).getByText('old result'));

  assert.deepEqual(selection, [
    'character-old',
    'conversation-old',
    'message-old',
    [{ start: 0, end: 3, text: 'old' }],
  ]);
});

test('date jump keeps the character scope and ignores stale keyword results, including Enter', async t => {
  const user = userEvent.setup({ document });
  const GlobalSearch = loadComponent('../src/components/search/GlobalSearch.tsx');
  const result = { ...staleResult, characterId: 'char-a', messageId: 'first', highlightRanges: [] };
  const requests = [];
  t.mock.method(global, 'fetch', async url => {
    requests.push(new URL(url, 'http://localhost').searchParams);
    return Response.json({ results: requests.length === 1 ? [] : [result] });
  });
  const selections = [];
  let closed = false;
  render(React.createElement(GlobalSearch, {
    open: true,
    characterId: 'char-a',
    onClose: () => { closed = true; },
    onConversationSelect: (...args) => selections.push(args),
  }));
  const dialog = within(document.body);
  await user.click(dialog.getByRole('button', { name: 'search.byDate' }));
  fireEvent.change(dialog.getByRole('spinbutton'), { target: { value: '2024' } });
  await user.selectOptions(dialog.getByRole('combobox'), '2');
  assert.equal(dialog.getAllByRole('radio').length, 29);
  await user.click(dialog.getByText('29'));
  await user.click(dialog.getByRole('button', { name: 'search.jump' }));
  await dialog.findByText('search.noMessagesOnDate');
  assert.equal(closed, false);
  assert.deepEqual(selections, []);
  assert.equal(requests[0].get('q'), '2024-02-29');
  assert.equal(requests[0].get('characterId'), 'char-a');
  assert.equal(requests[0].get('limit'), '1');
  assert.equal(requests[0].get('timeZone'), Intl.DateTimeFormat().resolvedOptions().timeZone);
  await user.click(dialog.getByText('28'));
  await user.keyboard('{Enter}');
  await waitFor(() => assert.equal(closed, true));
  assert.equal(requests[1].get('q'), '2024-02-28');
  assert.deepEqual(selections, [['char-a', result.conversationId, 'first', []]]);
});

test('closing the calendar cancels an in-flight date jump and restores keyword search', async t => {
  const user = userEvent.setup({ document });
  const GlobalSearch = loadComponent('../src/components/search/GlobalSearch.tsx');
  let resolveRequest;
  const fetch = t.mock.method(global, 'fetch', () => new Promise(resolve => { resolveRequest = resolve; }));
  const select = t.mock.fn();
  render(React.createElement(GlobalSearch, {
    open: true,
    characterId: 'char-a',
    onClose: () => {},
    onConversationSelect: select,
  }));
  const dialog = within(document.body);
  const input = dialog.getByRole('textbox');
  await user.type(input, 'original');
  await user.click(dialog.getByRole('button', { name: 'search.byDate' }));
  await user.click(dialog.getByRole('button', { name: 'search.jump' }));
  await user.keyboard('{Escape}');
  assert.equal(fetch.mock.calls[0].arguments[1].signal.aborted, true);
  await act(async () => resolveRequest(Response.json({ results: [staleResult] })));
  assert.equal(select.mock.callCount(), 0);
  assert.equal(input.value, 'original');
  assert.equal(dialog.queryByRole('combobox'), null);
});

test('Sidebar selects an old result with the query snapshot that produced it', async () => {
  const user = userEvent.setup({ document });
  const Sidebar = loadComponent('../src/components/sidebar/Sidebar.tsx');
  let selection = null;
  const view = render(React.createElement(Sidebar, {
    selectedCharacterId: null,
    onCharacterSelect: () => {},
    onConversationSelect: (...args) => { selection = args; },
  }));

  const input = within(view.container).getByRole('textbox');
  await user.click(input);
  await user.type(input, 'replacement query');
  await user.click(within(view.container).getByText('old result'));
  // Sidebar 延迟收起 blur 面板；在测试环境销毁前让该回调正常完成。
  await act(async () => new Promise(resolve => setTimeout(resolve, 180)));

  assert.deepEqual(selection, [
    'character-old',
    'conversation-old',
    'message-old',
    [{ start: 0, end: 3, text: 'old' }],
  ]);
});
