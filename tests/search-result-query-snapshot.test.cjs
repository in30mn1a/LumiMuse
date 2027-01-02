const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const React = require('react');
const ts = require('typescript');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
const { installFakeTimers } = require('./helpers/fake-timers.cjs');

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
test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
  Module._resolveFilename = originalResolveFilename;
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
    const params = new URL(url, 'http://localhost').searchParams;
    if (params.has('month')) return Response.json({ days: [28, 29] });
    requests.push(params);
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
  const radios = dialog.getAllByRole('radio');
  await waitFor(() => assert.equal(radios[28].disabled, false));
  assert.equal(radios[26].disabled, true);
  await user.click(dialog.getByText('27'));
  assert.equal(radios[26].checked, false);
  assert.equal(dialog.getByRole('button', { name: 'search.jump' }).disabled, true);
  await user.click(dialog.getByText('29'));
  await user.click(dialog.getByRole('button', { name: 'search.jump' }));
  await dialog.findByText('search.noMessagesOnDate');
  assert.equal(radios[28].disabled, true);
  assert.equal(radios[28].checked, false);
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

test('月历只允许选择有消息的日期，切月时禁选，迟到的响应不能覆盖空月份', async t => {
  const user = userEvent.setup({ document });
  const GlobalSearch = loadComponent('../src/components/search/GlobalSearch.tsx');
  const pending = new Map();
  t.mock.method(global, 'fetch', (url, { signal }) => {
    const params = new URL(url, 'http://localhost').searchParams;
    return new Promise(resolve => pending.set(params.get('month'), { resolve, signal, params }));
  });
  render(React.createElement(GlobalSearch, {
    open: true, characterId: 'char-a', onClose: () => {},
  }));
  const dialog = within(document.body);
  await user.click(dialog.getByRole('button', { name: 'search.byDate' }));
  fireEvent.change(dialog.getByRole('spinbutton'), { target: { value: '2024' } });
  const month = dialog.getByRole('combobox');
  await user.selectOptions(month, '2');
  const february = pending.get('2024-02');
  assert.equal(february.params.get('characterId'), 'char-a');
  assert.equal(february.params.get('timeZone'), Intl.DateTimeFormat().resolvedOptions().timeZone);
  await act(async () => february.resolve(Response.json({ days: [10] })));
  await user.click(dialog.getByText('10'));
  const jump = dialog.getByRole('button', { name: 'search.jump' });
  assert.equal(jump.disabled, false);
  await user.selectOptions(month, '3');
  assert.equal(jump.disabled, true);
  assert.ok(dialog.getAllByRole('radio').every(radio => radio.disabled && !radio.checked));
  await user.selectOptions(month, '4');
  const march = pending.get('2024-03');
  assert.equal(march.signal.aborted, true);
  await act(async () => pending.get('2024-04').resolve(Response.json({ days: [] })));
  await act(async () => march.resolve(Response.json({ days: [10] })));
  assert.ok(dialog.getByText('search.noMessagesInMonth'));
  assert.ok(dialog.getAllByRole('radio').every(radio => radio.disabled && !radio.checked));
  assert.equal(jump.disabled, true);
});

test('月历查询失败时保持禁选，重试成功后只开放有消息的日期', async t => {
  const user = userEvent.setup({ document });
  const GlobalSearch = loadComponent('../src/components/search/GlobalSearch.tsx');
  const fetch = t.mock.method(global, 'fetch', async () => Response.json({ days: [1] }));
  fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 500 }));
  render(React.createElement(GlobalSearch, {
    open: true, characterId: 'char-a', onClose: () => {},
  }));
  const dialog = within(document.body);
  await user.click(dialog.getByRole('button', { name: 'search.byDate' }));
  const retry = await dialog.findByRole('button', { name: 'common.retry' });
  assert.ok(dialog.getAllByRole('radio').every(radio => radio.disabled));
  await user.click(retry);
  await waitFor(() => assert.equal(dialog.getAllByRole('radio')[0].disabled, false));
  assert.ok(dialog.getAllByRole('radio').slice(1).every(radio => radio.disabled));
  assert.equal(dialog.queryByRole('alert'), null);
});

test('closing the calendar cancels an in-flight date jump and restores keyword search', async t => {
  const user = userEvent.setup({ document });
  const GlobalSearch = loadComponent('../src/components/search/GlobalSearch.tsx');
  let resolveRequest;
  const fetch = t.mock.method(global, 'fetch', async url => {
    if (new URL(url, 'http://localhost').searchParams.has('month')) return Response.json({ days: [1] });
    return new Promise(resolve => { resolveRequest = resolve; });
  });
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
  await user.click(dialog.getByText('1'));
  await user.click(dialog.getByRole('button', { name: 'search.jump' }));
  await user.keyboard('{Escape}');
  assert.equal(fetch.mock.calls.at(-1).arguments[1].signal.aborted, true);
  await act(async () => resolveRequest(Response.json({ results: [staleResult] })));
  assert.equal(select.mock.callCount(), 0);
  assert.equal(input.value, 'original');
  assert.equal(dialog.queryByRole('combobox'), null);
});

test('Sidebar selects an old result with the query snapshot that produced it', async t => {
  const fakeTimers = installFakeTimers(t);
  const Sidebar = loadComponent('../src/components/sidebar/Sidebar.tsx');
  let selection = null;
  const view = render(React.createElement(Sidebar, {
    selectedCharacterId: null,
    onCharacterSelect: () => {},
    onConversationSelect: (...args) => { selection = args; },
  }));

  const input = within(view.container).getByRole('textbox');
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: 'replacement query' } });
  fireEvent.click(within(view.container).getByText('old result'));
  // Sidebar 延迟收起 blur 面板；在测试环境销毁前通过虚拟时钟推进让该回调正常完成。
  act(() => {
    fakeTimers.tick(180);
  });

  assert.deepEqual(selection, [
    'character-old',
    'conversation-old',
    'message-old',
    [{ start: 0, end: 3, text: 'old' }],
  ]);
});
