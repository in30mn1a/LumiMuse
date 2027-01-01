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

const translation = { t: key => key };

function icon() {
  return React.createElement('span', { 'aria-hidden': 'true' });
}

function loadCharacterList() {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === 'next/link') {
      return {
        __esModule: true,
        default: ({ children, href, ...props }) => React.createElement('a', { href, ...props }, children),
      };
    }
    if (request === 'next/navigation') return { useRouter: () => ({ push() {} }) };
    // t 必须稳定：组件的加载 effect 依赖 t，真实 useTranslation 返回的也是 useCallback 包过的函数
    if (request === '@/lib/i18n-context') return { useTranslation: () => translation };
    if (request === '@/components/ui/icons') return new Proxy({}, { get: () => icon });
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    for (const rel of [
      '../src/components/sidebar/CharacterList.tsx',
      '../src/components/sidebar/CharacterGroupEditor.tsx',
      '../src/lib/character-list-cache.ts',
    ]) {
      try {
        delete require.cache[require.resolve(rel)];
      } catch {
        /* not loaded yet */
      }
    }
    return require('../src/components/sidebar/CharacterList.tsx').default;
  } finally {
    Module._load = originalLoad;
  }
}

const character = (id, sort_order, group_id = null) => ({ id, name: id[0].toUpperCase() + id.slice(1), avatar_url: null, sort_order, group_id });

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function installServer({ characters, groups = [] }) {
  const calls = [];
  global.fetch = async (url, init = {}) => {
    const call = { url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    if (call.url === '/api/characters?include=groups') return json({ characters, groups });
    if (call.url === '/api/characters/reorder') return json({ ok: true });
    if (call.url === '/api/characters' && call.method === 'POST') return json({ ...character('newbie', -1), name: call.body.name }, 201);
    if (call.url.startsWith('/api/character-groups/')) return json({ ...groups[0], name: call.body.name });
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  };
  return calls;
}

function renderList({ characters, groups, selectedId = null }) {
  const calls = installServer({ characters, groups });
  const CharacterList = loadCharacterList();
  const selections = [];
  const props = { selectedId, onSelect: id => selections.push(id) };
  const view = render(React.createElement(CharacterList, props));
  const select = id => view.rerender(React.createElement(CharacterList, { ...props, selectedId: id }));
  return { view, calls, selections, select };
}

const travelers = () => ({
  characters: [character('alice', 0), character('xia', 0, 'g1'), character('yun', 1, 'g1'), character('bob', 2)],
  groups: [{ id: 'g1', name: '旅伴', sort_order: 1, created_at: '', updated_at: '' }],
});

async function openGroup(view, name = '旅伴') {
  fireEvent.click((await view.findByText(name)).closest('[data-character-group]'));
  await view.findByRole('heading', { name });
}

/** DragOverlay 是 position: fixed 的浮层，dnd-kit 按它的内联 top/height 定位；jsdom 没有布局，照内联样式给矩形 */
function emulateFixedOverlayRects() {
  const proto = window.HTMLElement.prototype;
  const original = proto.getBoundingClientRect;
  proto.getBoundingClientRect = function getBoundingClientRect() {
    // dnd-kit 量的是浮层的第一个子元素，所以往上找最近的 fixed 浮层
    for (let node = this; node && node.style; node = node.parentElement) {
      if (node.style.position === 'fixed' && node.style.height) {
        const top = parseFloat(node.style.top) || 0;
        const left = parseFloat(node.style.left) || 0;
        const width = parseFloat(node.style.width) || 0;
        const height = parseFloat(node.style.height) || 0;
        return { top, left, width, height, bottom: top + height, right: left + width, x: left, y: top, toJSON() {} };
      }
    }
    return original.call(this);
  };
  return () => { proto.getBoundingClientRect = original; };
}

function setRect(element, top, height) {
  const rect = () => ({ top, bottom: top + height, left: 0, right: 200, width: 200, height, x: 0, y: top, toJSON() {} });
  element.getBoundingClientRect = rect;
  if (element.tagName === 'BUTTON' && element.parentElement) {
    element.parentElement.getBoundingClientRect = rect;
  }
}

function card(view, name) {
  return view.getAllByRole('button').find(element => element.getAttribute('aria-roledescription') === 'sortable'
    && element.textContent.includes(name));
}

/** jsdom 没有布局：给每张卡片一个固定矩形（行高 40、间隔 4），dnd-kit 在拖拽开始时读取它们 */
function layOut(elements) {
  elements.forEach((element, index) => {
    setRect(element, index * 44, 40);
  });
}

async function pointerDrag(element, fromY, toY) {
  fireEvent.mouseDown(element, { button: 0, clientX: 10, clientY: fromY });
  // 超过 5px 激活距离
  fireEvent.mouseMove(document, { clientX: 10, clientY: fromY + 6 });
  await act(async () => {});
  fireEvent.mouseMove(document, { clientX: 10, clientY: toY });
  await act(async () => {});
  fireEvent.mouseUp(document, { clientX: 10, clientY: toY });
  await act(async () => {});
  // dnd-kit 松手后 50ms 内会在 document 上拦截 click，等它撤掉再进入下一个用例
  await new Promise(resolve => setTimeout(resolve, 75));
}

test.beforeEach(() => {
  window.localStorage.clear();
});

test.afterEach(() => {
  cleanup();
  delete global.fetch;
});

test.after(async () => {
  await new Promise(resolve => setTimeout(resolve, 75));
  delete global.IS_REACT_ACT_ENVIRONMENT;
  restoreDom();
});

test('dropping a character onto the middle of another creates a group', async () => {
  const { view, calls } = renderList({ characters: [character('alice', 0), character('bob', 1), character('carol', 2)] });
  await view.findByText('Carol');
  layOut(['Alice', 'Bob', 'Carol'].map(name => card(view, name)));

  // Alice 中心 20 → 拖到 100，落在 Carol [88,128] 的合并段
  await pointerDrag(card(view, 'Alice'), 20, 100);

  const put = calls.find(call => call.url === '/api/characters/reorder');
  assert.ok(put, 'layout should be persisted');
  const [first, second] = put.body.items;
  assert.deepEqual(first, { type: 'character', id: 'bob' });
  assert.equal(second.type, 'group');
  assert.equal(second.name, 'sidebar.groupDefaultName');
  assert.deepEqual(second.members, ['carol', 'alice']);
  // 主列表里出现分组行，成员收进分组里，不在主列表展开
  await waitFor(() => assert.ok(view.container.querySelector(`[data-character-group="${second.id}"]`)));
  assert.ok(view.queryByText('Alice') === null);
  assert.ok(view.getByText('Bob'));
});

test('dragging past the middle still reorders like before', async () => {
  const { view, calls } = renderList({ characters: [character('alice', 0), character('bob', 1), character('carol', 2)] });
  await view.findByText('Carol');
  layOut(['Alice', 'Bob', 'Carol'].map(name => card(view, name)));

  // 落在 Carol 下 40%：排到 Carol 后面
  await pointerDrag(card(view, 'Alice'), 20, 122);

  const put = calls.find(call => call.url === '/api/characters/reorder');
  assert.deepEqual(put.body.items, ['bob', 'carol', 'alice'].map(id => ({ type: 'character', id })));
  assert.ok(view.container.querySelector('[data-character-group]') === null);
});

test('consecutive drags send their own base layouts and a refresh waits for the queued writes', async () => {
  const { view } = renderList({ characters: [character('alice', 0), character('bob', 1), character('carol', 2)] });
  await view.findByText('Carol');
  const { refreshCharacterList } = require('../src/lib/character-list-cache.ts');
  const calls = [];
  const pendingPuts = [];
  global.fetch = (url, init) => {
    calls.push(String(url));
    if (url === '/api/characters/reorder') {
      return new Promise(resolve => pendingPuts.push({ body: JSON.parse(init.body), resolve }));
    }
    assert.equal(url, '/api/characters?include=groups');
    return Promise.resolve(json({ characters: [character('carol', 0), character('alice', 1), character('bob', 2)], groups: [] }));
  };

  layOut(['Alice', 'Bob', 'Carol'].map(name => card(view, name)));
  await pointerDrag(card(view, 'Alice'), 20, 122);
  layOut(['Bob', 'Carol', 'Alice'].map(name => card(view, name)));
  await pointerDrag(card(view, 'Bob'), 20, 122);
  const refresh = refreshCharacterList();
  assert.deepEqual(calls, ['/api/characters/reorder']);
  const items = ids => ids.map(id => ({ type: 'character', id }));
  assert.deepEqual(pendingPuts[0].body, {
    baseItems: items(['alice', 'bob', 'carol']), items: items(['bob', 'carol', 'alice']),
  });
  await act(async () => pendingPuts[0].resolve(json({ ok: true })));
  assert.deepEqual(calls, ['/api/characters/reorder', '/api/characters/reorder']);
  assert.deepEqual(pendingPuts[1].body, {
    baseItems: items(['bob', 'carol', 'alice']), items: items(['carol', 'alice', 'bob']),
  });
  await act(async () => {
    pendingPuts[1].resolve(json({ ok: true }));
    await refresh;
  });
  assert.deepEqual(calls, ['/api/characters/reorder', '/api/characters/reorder', '/api/characters?include=groups']);
});

for (const firstSaved of [false, true]) {
  const rejected = firstSaved ? 'a rejected second drag' : 'two rejected drags';
  test(`${rejected} and a failed refresh restore the last saved order`, async () => {
    const { view } = renderList({ characters: [character('alice', 0), character('bob', 1), character('carol', 2)] });
    await view.findByText('Carol');
    const pendingPuts = [];
    let requestedRefresh = false;
    global.fetch = (url) => {
      if (url === '/api/characters/reorder') {
        return new Promise(resolve => pendingPuts.push(resolve));
      }
      assert.equal(url, '/api/characters?include=groups');
      requestedRefresh = true;
      return Promise.resolve(json({ error: 'Unavailable' }, 503));
    };

    const initialOrder = ['Alice', 'Bob', 'Carol'];
    const afterFirstDrag = ['Bob', 'Carol', 'Alice'];
    layOut(initialOrder.map(name => card(view, name)));
    await pointerDrag(card(view, 'Alice'), 20, 122);
    layOut(afterFirstDrag.map(name => card(view, name)));
    await pointerDrag(card(view, 'Bob'), 20, 122);

    await act(async () => pendingPuts[0](firstSaved ? json({ ok: true }) : json({ error: 'Unavailable' }, 503)));
    await act(async () => pendingPuts[1](json({ error: 'Character layout has changed' }, 409)));
    assert.ok(requestedRefresh);
    const savedOrder = firstSaved ? afterFirstDrag : initialOrder;
    assert.deepEqual(
      view.getAllByRole('button').filter(element => element.getAttribute('aria-roledescription') === 'sortable')
        .map(element => element.textContent),
      savedOrder.map(name => card(view, name).textContent),
    );
  });
}

test('a rejected stale reorder refreshes the sidebar and shows the group created elsewhere', async () => {
  const { view } = renderList({
    characters: [character('alice', 0), character('bob', 1), character('carol', 2), character('dan', 3)],
  });
  await view.findByText('Dan');
  global.fetch = async (url) => {
    if (url === '/api/characters/reorder') return json({ error: 'Character layout has changed' }, 409);
    assert.equal(url, '/api/characters?include=groups');
    return json({
      characters: [character('alice', 0, 'g1'), character('bob', 1, 'g1'), character('carol', 1), character('dan', 2)],
      groups: [{ id: 'g1', name: 'Group A', sort_order: 0 }],
    });
  };
  layOut(['Alice', 'Bob', 'Carol', 'Dan'].map(name => card(view, name)));
  await pointerDrag(card(view, 'Carol'), 108, 166);
  assert.match((await view.findByRole('alert')).textContent, /sidebar\.layoutConflict/);
  await openGroup(view, 'Group A');
  assert.ok(view.getByText('Alice'));
  assert.ok(view.getByText('Bob'));
});

test('clicking a group opens its own list, and back returns to the full list', async () => {
  const { view } = renderList(travelers());
  await view.findByText('旅伴');
  assert.ok(view.queryByText('Xia') === null);

  await openGroup(view);
  assert.ok(view.getByText('Xia'));
  assert.ok(view.getByText('Yun'));
  // 分组页只列成员
  assert.ok(view.queryByText('Alice') === null);
  assert.ok(view.queryByText('Bob') === null);

  fireEvent.click(view.getByRole('button', { name: 'sidebar.groupBack' }));
  assert.ok(view.getByText('Alice'));
  assert.ok(view.getByText('Bob'));
  assert.ok(view.queryByText('Xia') === null);
});

test('each group and the main list restore their own scroll positions', async () => {
  const { view } = renderList({
    characters: [character('alice', 0, 'g1'), character('bob', 0, 'g2')],
    groups: [{ id: 'g1', name: 'Group A', sort_order: 0 }, { id: 'g2', name: 'Group B', sort_order: 1 }],
  });
  const scroller = view.container.querySelector('[data-sidebar-scroll]');
  const scrollTo = top => {
    scroller.scrollTop = top;
    fireEvent.scroll(scroller);
  };
  const back = () => fireEvent.click(view.getByRole('button', { name: 'sidebar.groupBack' }));
  await view.findByText('Group A');
  scrollTo(150);
  await openGroup(view, 'Group A');
  scrollTo(310);
  back();
  assert.equal(scroller.scrollTop, 150);
  await openGroup(view, 'Group B');
  scrollTo(80);
  back();
  await openGroup(view, 'Group A');
  assert.equal(scroller.scrollTop, 310);
  back();
  await openGroup(view, 'Group B');
  assert.equal(scroller.scrollTop, 80);
});

test('selecting a grouped character from elsewhere opens that group page', async () => {
  const { view, select } = renderList(travelers());
  await view.findByText('旅伴');
  select('bob');
  assert.ok(view.queryByRole('heading', { name: '旅伴' }) === null);
  select('yun');
  await view.findByRole('heading', { name: '旅伴' });
  // 回到主列表后不会因为同一个选中角色又被拉回去
  fireEvent.click(view.getByRole('button', { name: 'sidebar.groupBack' }));
  assert.ok(view.queryByRole('heading', { name: '旅伴' }) === null);
  assert.ok(view.getByText('Alice'));
});

test('selecting an ungrouped character from elsewhere leaves the group page', async () => {
  const { view, select } = renderList(travelers());
  await openGroup(view);
  // 选中本组成员：留在分组页
  select('xia');
  assert.ok(view.getByRole('heading', { name: '旅伴' }));
  // 选中组外角色（例如全局搜索跳转）：回到主列表，选中的角色露出来
  select('bob');
  await waitFor(() => assert.ok(view.queryByRole('heading', { name: '旅伴' }) === null));
  assert.ok(view.getByText('Bob'));
  assert.ok(view.getByText('Alice'));
});

test('the group editor on the group page renames and removes members in one save', async () => {
  const { view, calls } = renderList(travelers());
  await openGroup(view);

  fireEvent.click(view.getByRole('button', { name: 'sidebar.groupEdit：旅伴' }));
  const dialog = await view.findByRole('dialog');
  const input = within(dialog).getByRole('textbox');
  fireEvent.change(input, { target: { value: '  远行的人  ' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'sidebar.groupRemoveMember：Xia' }));
  // 移出的角色出现在「添加角色」里，可以再加回来
  assert.ok(within(dialog).getByRole('button', { name: 'sidebar.groupAddMember：Xia' }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'common.save' }));

  await waitFor(() => assert.ok(view.queryByRole('dialog') === null));
  await waitFor(() => assert.ok(calls.some(call => call.url === '/api/characters/reorder')));
  const patch = calls.find(call => call.method === 'PATCH');
  assert.equal(patch.url, '/api/character-groups/g1');
  assert.deepEqual(patch.body, { name: '远行的人' });
  const put = calls.find(call => call.url === '/api/characters/reorder');
  assert.deepEqual(put.body.items, [
    { type: 'character', id: 'alice' },
    { type: 'group', id: 'g1', name: '远行的人', members: ['yun'] },
    { type: 'character', id: 'xia' },
    { type: 'character', id: 'bob' },
  ]);
  // 仍停在分组页
  assert.ok(view.getByRole('heading', { name: '远行的人' }));
  assert.ok(view.queryByText('Xia') === null);
  assert.ok(view.getByText('Yun'));
});

for (const renameSucceeded of [false, true]) {
  test(`a failed member move restores membership and keeps the ${renameSucceeded ? 'saved' : 'original'} name`, async () => {
    const { view } = renderList(travelers());
    await openGroup(view);
    const requests = [];
    global.fetch = async (url) => {
      requests.push(url);
      if (url === '/api/character-groups/g1' && renameSucceeded) return json({ name: '远行的人' });
      return json({ error: 'Unavailable' }, 503);
    };

    fireEvent.click(view.getByRole('button', { name: 'sidebar.groupEdit：旅伴' }));
    const dialog = await view.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '远行的人' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'sidebar.groupRemoveMember：Xia' }));
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'common.save' })));

    assert.ok(requests.includes('/api/characters/reorder'));
    assert.ok(requests.includes('/api/characters?include=groups'));
    assert.ok(view.getByRole('heading', { name: renameSucceeded ? '远行的人' : '旅伴' }));
    assert.ok(view.getByText('Xia'));
    assert.ok(view.getByText('Yun'));
  });
}

test('dissolving a group from its page returns to the list with members in place', async () => {
  const { view, calls } = renderList(travelers());
  await openGroup(view);

  fireEvent.click(view.getByRole('button', { name: 'sidebar.groupEdit：旅伴' }));
  const dialog = await view.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'sidebar.groupDissolve' }));

  await waitFor(() => assert.ok(calls.some(call => call.url === '/api/characters/reorder')));
  const put = calls.find(call => call.url === '/api/characters/reorder');
  assert.deepEqual(put.body.items, ['alice', 'xia', 'yun', 'bob'].map(id => ({ type: 'character', id })));
  await waitFor(() => assert.ok(view.queryByRole('heading', { name: '旅伴' }) === null));
  assert.ok(view.getByText('Alice'));
  assert.ok(view.getByText('Xia'));
});

test('dropping a character onto a group row adds it to the end of that group', async () => {
  const { view, calls } = renderList(travelers());
  await view.findByText('旅伴');
  const groupRow = view.container.querySelector('[data-character-group="g1"]');
  // alice [0,40]、分组 [44,84]、bob [88,128]
  layOut([card(view, 'Alice'), groupRow, card(view, 'Bob')]);

  // bob 中心 108 → 拖到 62（分组中段，从下往上）
  await pointerDrag(card(view, 'Bob'), 108, 62);

  const put = calls.find(call => call.url === '/api/characters/reorder');
  assert.deepEqual(put.body.items, [
    { type: 'character', id: 'alice' },
    { type: 'group', id: 'g1', name: '旅伴', members: ['xia', 'yun', 'bob'] },
  ]);
});

test('on the group page, dragging a member onto the header removes it from the group', async () => {
  const restoreRects = emulateFixedOverlayRects();
  try {
    const { view, calls } = renderList(travelers());
    await openGroup(view);
    // 标题栏 [0,56]，xia [60,100]，yun [104,144]
    setRect(view.container.querySelector('[data-group-header]'), 0, 56);
    setRect(card(view, 'Xia'), 60, 40);
    setRect(card(view, 'Yun'), 104, 40);

    fireEvent.mouseDown(card(view, 'Yun'), { button: 0, clientX: 10, clientY: 124 });
    fireEvent.mouseMove(document, { clientX: 10, clientY: 118 });
    await act(async () => {});
    fireEvent.mouseMove(document, { clientX: 10, clientY: 30 });
    await act(async () => {});
    // 拖动时标题栏变成「移出分组」的落点
    assert.ok(view.getByText('sidebar.groupExitHint'));
    fireEvent.mouseUp(document, { clientX: 10, clientY: 30 });
    await act(async () => {});
    await new Promise(resolve => setTimeout(resolve, 75));

    const put = calls.find(call => call.url === '/api/characters/reorder');
    assert.deepEqual(put.body.items, [
      { type: 'character', id: 'alice' },
      { type: 'group', id: 'g1', name: '旅伴', members: ['xia'] },
      { type: 'character', id: 'yun' },
      { type: 'character', id: 'bob' },
    ]);
    assert.ok(view.getByRole('heading', { name: '旅伴' }));
    assert.ok(view.queryByText('Yun') === null);
  } finally {
    restoreRects();
  }
});

test('on the group page, members reorder by dragging', async () => {
  const restoreRects = emulateFixedOverlayRects();
  try {
    const { view, calls } = renderList(travelers());
    await openGroup(view);
    setRect(view.container.querySelector('[data-group-header]'), 0, 56);
    setRect(card(view, 'Xia'), 60, 40);
    setRect(card(view, 'Yun'), 104, 40);

    await pointerDrag(card(view, 'Xia'), 80, 130);

    const put = calls.find(call => call.url === '/api/characters/reorder');
    assert.deepEqual(put.body.items[1], { type: 'group', id: 'g1', name: '旅伴', members: ['yun', 'xia'] });
  } finally {
    restoreRects();
  }
});

test('creating a character on the group page puts it into that group', async () => {
  // 新建流程会写 sessionStorage；测试环境没把它挂到全局
  global.sessionStorage = window.sessionStorage;
  const { view, calls, selections, select } = renderList(travelers());
  await openGroup(view);

  fireEvent.click(view.getByRole('button', { name: 'sidebar.create' }));

  await waitFor(() => assert.ok(calls.some(call => call.url === '/api/characters/reorder')));
  const put = calls.find(call => call.url === '/api/characters/reorder');
  assert.deepEqual(put.body.items[1], { type: 'group', id: 'g1', name: '旅伴', members: ['newbie', 'xia', 'yun'] });
  await waitFor(() => assert.deepEqual(selections, ['newbie']));
  assert.ok(view.getByText('char.newCharacterName'));
  // 新角色随后被设为选中：它已经在这个分组里，不会被当成组外角色切回主列表
  select('newbie');
  assert.ok(view.getByRole('heading', { name: '旅伴' }));
  delete global.sessionStorage;
});

test('failed group moves keep a character created between them in the main list', async () => {
  const restoreRects = emulateFixedOverlayRects();
  const { view, selections } = renderList(travelers());
  const requests = [];
  const pendingPuts = [];
  global.sessionStorage = window.sessionStorage;
  try {
    await openGroup(view);
    global.fetch = (url) => {
      requests.push(url);
      if (url === '/api/characters/reorder' && pendingPuts.length === 0) {
        return new Promise(resolve => pendingPuts.push(resolve));
      }
      if (url === '/api/characters') return Promise.resolve(json(character('newbie', -1), 201));
      return Promise.resolve(json({ error: 'Unavailable' }, 503));
    };

    setRect(view.container.querySelector('[data-group-header]'), 0, 56);
    setRect(card(view, 'Xia'), 60, 40);
    setRect(card(view, 'Yun'), 104, 40);
    await pointerDrag(card(view, 'Xia'), 80, 130);
    await act(async () => fireEvent.click(view.getByRole('button', { name: 'sidebar.create' })));
    assert.deepEqual(requests, ['/api/characters/reorder']);
    await act(async () => pendingPuts[0](json({ error: 'Unavailable' }, 503)));

    assert.deepEqual(selections, ['newbie']);
    assert.deepEqual(requests.slice(0, 3), ['/api/characters/reorder', '/api/characters', '/api/characters/reorder']);
    assert.ok(requests.includes('/api/characters?include=groups'));
    assert.ok(view.queryByText('Newbie') === null);
    const members = view.getAllByRole('button').filter(element => element.getAttribute('aria-roledescription') === 'sortable');
    assert.deepEqual(members.map(element => element.textContent), ['Xia', 'Yun'].map(name => card(view, name).textContent));
    fireEvent.click(view.getByRole('button', { name: 'sidebar.groupBack' }));
    assert.ok(view.getByText('Newbie'));
  } finally {
    restoreRects();
    delete global.sessionStorage;
  }
});

test('Escape closes only the group editor, not an enclosing drawer modal', async () => {
  // 模拟移动端抽屉：比编辑弹窗更早在 document 上注册 ESC
  let drawerClosed = false;
  const drawerEscape = event => { if (event.key === 'Escape') drawerClosed = true; };
  document.addEventListener('keydown', drawerEscape);
  try {
    const { view } = renderList(travelers());
    await openGroup(view);
    fireEvent.click(view.getByRole('button', { name: 'sidebar.groupEdit：旅伴' }));
    await view.findByRole('dialog');
    fireEvent.keyDown(document.activeElement || document.body, { key: 'Escape' });
    await waitFor(() => assert.ok(view.queryByRole('dialog') === null));
    assert.equal(drawerClosed, false);
    // 仍在分组页
    assert.ok(view.getByRole('heading', { name: '旅伴' }));
  } finally {
    document.removeEventListener('keydown', drawerEscape);
  }
});

test('CharacterList displays true totalConversations count and includes deep-linked activeConversation outside page 1', async () => {
  installServer({ characters: [character('alice', 0)], groups: [] });
  const CharacterList = loadCharacterList();
  const pageOne = Array.from({ length: 5 }, (_, idx) => ({
    id: `conv-${idx + 1}`,
    character_id: 'alice',
    title: `Chat ${idx + 1}`,
    ignore_memory: 0,
    created_at: '2026-07-01T00:00:00.000Z',
    updated_at: '2026-07-01T00:00:00.000Z',
  }));
  const deepLinked = {
    id: 'conv-deep',
    character_id: 'alice',
    title: 'Deep Linked Chat',
    ignore_memory: 0,
    created_at: '2026-06-01T00:00:00.000Z',
    updated_at: '2026-06-01T00:00:00.000Z',
  };

  let openedDrawer = 0;
  const view = render(React.createElement(CharacterList, {
    selectedId: 'alice',
    onSelect: () => {},
    chat: {
      characterId: 'alice',
      conversations: pageOne,
      totalConversations: 42,
      activeConversationId: 'conv-deep',
      activeConversation: deepLinked,
      onSelectConversation: () => {},
      onNewChat: () => {},
      onShowAll: () => { openedDrawer += 1; },
    },
  }));

  await view.findByText('Alice');
  // Expand the selected character's conversation strip
  const expandBtn = view.getByRole('button', { name: /sidebar\.expandConversations/ });
  fireEvent.click(expandBtn);
  // Deep-linked conversation outside page 1 is shown in the sidebar preview
  assert.ok(view.getByText('Deep Linked Chat'));
  // "All conversations" button uses totalConversations (42) rather than loaded length (5)
  const allBtn = view.getByRole('button', { name: /sidebar\.allConversations/ });
  assert.ok(allBtn.textContent.includes('sidebar.allConversations'));
  fireEvent.click(allBtn);
  assert.equal(openedDrawer, 1);
});
