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
    if (call.url.startsWith('/api/character-groups/')) return json({ ...groups[0], name: call.body.name });
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  };
  return calls;
}

function renderList({ characters, groups, selectedId = null }) {
  const calls = installServer({ characters, groups });
  const CharacterList = loadCharacterList();
  const view = render(React.createElement(CharacterList, { selectedId, onSelect() {} }));
  return { view, calls };
}

function card(view, name) {
  return view.getAllByRole('button').find(element => element.getAttribute('aria-roledescription') === 'sortable'
    && element.textContent.includes(name));
}

/** jsdom 没有布局：给每张卡片一个固定矩形（行高 40、间隔 4），dnd-kit 在拖拽开始时读取它们 */
function layOut(elements) {
  elements.forEach((element, index) => {
    const top = index * 44;
    element.getBoundingClientRect = () => ({ top, bottom: top + 40, left: 0, right: 200, width: 200, height: 40, x: 0, y: top, toJSON() {} });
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
  // 新分组直接展开
  const header = await waitFor(() => {
    const element = view.container.querySelector(`[data-character-group="${second.id}"]`);
    assert.ok(element);
    return element;
  });
  assert.equal(header.getAttribute('aria-expanded'), 'true');
  assert.ok(view.getByText('Alice'));
});

test('dragging past the middle still reorders like before', async () => {
  const { view, calls } = renderList({ characters: [character('alice', 0), character('bob', 1), character('carol', 2)] });
  await view.findByText('Carol');
  layOut(['Alice', 'Bob', 'Carol'].map(name => card(view, name)));

  // 落在 Carol 下 40%：排到 Carol 后面
  await pointerDrag(card(view, 'Alice'), 20, 122);

  const put = calls.find(call => call.url === '/api/characters/reorder');
  assert.deepEqual(put.body.items, ['bob', 'carol', 'alice'].map(id => ({ type: 'character', id })));
  assert.equal(view.container.querySelector('[data-character-group]'), null);
});

test('groups start collapsed, toggle on click and expand for the selected member', async () => {
  const characters = [character('alice', 0), character('xia', 0, 'g1'), character('yun', 1, 'g1')];
  const groups = [{ id: 'g1', name: '旅伴', sort_order: 1, created_at: '', updated_at: '' }];
  const first = renderList({ characters, groups });
  const header = await first.view.findByText('旅伴');
  const toggle = header.closest('[data-character-group]');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(first.view.queryByText('Xia'), null);

  fireEvent.click(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.ok(first.view.getByText('Xia'));
  fireEvent.click(toggle);
  assert.equal(first.view.queryByText('Xia'), null);
  cleanup();
  window.localStorage.clear();

  const selected = renderList({ characters, groups, selectedId: 'yun' });
  await selected.view.findByText('Yun');
  assert.equal(selected.view.container.querySelector('[data-character-group="g1"]').getAttribute('aria-expanded'), 'true');
});

test('the group editor renames and removes members in one save', async () => {
  const characters = [character('alice', 0), character('xia', 0, 'g1'), character('yun', 1, 'g1')];
  const groups = [{ id: 'g1', name: '旅伴', sort_order: 1, created_at: '', updated_at: '' }];
  const { view, calls } = renderList({ characters, groups });
  await view.findByText('旅伴');

  fireEvent.click(view.getByRole('button', { name: 'sidebar.groupEdit：旅伴' }));
  const dialog = await view.findByRole('dialog');
  const input = within(dialog).getByRole('textbox');
  fireEvent.change(input, { target: { value: '  远行的人  ' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'sidebar.groupRemoveMember：Xia' }));
  // 移出的角色出现在「添加角色」里，可以再加回来
  assert.ok(within(dialog).getByRole('button', { name: 'sidebar.groupAddMember：Xia' }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'common.save' }));

  await waitFor(() => assert.equal(view.queryByRole('dialog'), null));
  await waitFor(() => assert.ok(calls.some(call => call.url === '/api/characters/reorder')));
  const patch = calls.find(call => call.method === 'PATCH');
  assert.equal(patch.url, '/api/character-groups/g1');
  assert.deepEqual(patch.body, { name: '远行的人' });
  const put = calls.find(call => call.url === '/api/characters/reorder');
  assert.deepEqual(put.body.items, [
    { type: 'character', id: 'alice' },
    { type: 'group', id: 'g1', name: '远行的人', members: ['yun'] },
    { type: 'character', id: 'xia' },
  ]);
  assert.ok(view.getByText('远行的人'));
});

test('dissolving a group puts its members back in place', async () => {
  const characters = [character('alice', 0), character('xia', 0, 'g1'), character('yun', 1, 'g1'), character('bob', 2)];
  const groups = [{ id: 'g1', name: '旅伴', sort_order: 1, created_at: '', updated_at: '' }];
  const { view, calls } = renderList({ characters, groups });
  await view.findByText('旅伴');

  fireEvent.click(view.getByRole('button', { name: 'sidebar.groupEdit：旅伴' }));
  const dialog = await view.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'sidebar.groupDissolve' }));

  await waitFor(() => assert.ok(calls.some(call => call.url === '/api/characters/reorder')));
  const put = calls.find(call => call.url === '/api/characters/reorder');
  assert.deepEqual(put.body.items, ['alice', 'xia', 'yun', 'bob'].map(id => ({ type: 'character', id })));
  assert.equal(view.queryByText('旅伴'), null);
  assert.ok(view.getByText('Xia'));
});

test('dropping a character onto a collapsed group adds it to the end of that group', async () => {
  const characters = [character('alice', 0), character('xia', 0, 'g1'), character('yun', 1, 'g1'), character('bob', 2)];
  const groups = [{ id: 'g1', name: '旅伴', sort_order: 1, created_at: '', updated_at: '' }];
  const { view, calls } = renderList({ characters, groups });
  await view.findByText('旅伴');
  const groupNode = view.container.querySelector('[data-character-group="g1"]').parentElement;
  // alice [0,40]、分组 [44,84]、bob [88,128]
  layOut([card(view, 'Alice'), groupNode, card(view, 'Bob')]);

  // bob 中心 108 → 拖到 62（分组中段，从下往上）
  await pointerDrag(card(view, 'Bob'), 108, 62);

  const put = calls.find(call => call.url === '/api/characters/reorder');
  assert.deepEqual(put.body.items, [
    { type: 'character', id: 'alice' },
    { type: 'group', id: 'g1', name: '旅伴', members: ['xia', 'yun', 'bob'] },
  ]);
});

test('a member dragged above its group leaves the group', async () => {
  window.localStorage.setItem('lumimuse_expanded_character_groups', JSON.stringify(['g1']));
  const characters = [character('alice', 0), character('xia', 0, 'g1'), character('yun', 1, 'g1')];
  const groups = [{ id: 'g1', name: '旅伴', sort_order: 1, created_at: '', updated_at: '' }];
  const { view, calls } = renderList({ characters, groups });
  await view.findByText('Yun');
  const groupNode = view.container.querySelector('[data-character-group="g1"]').parentElement;
  const rect = (top, height) => () => ({ top, bottom: top + height, left: 0, right: 200, width: 200, height, x: 0, y: top, toJSON() {} });
  // alice [0,40]，分组整块 [44,172]：标题 [44,84]、xia [88,128]、yun [132,172]
  card(view, 'Alice').getBoundingClientRect = rect(0, 40);
  groupNode.getBoundingClientRect = rect(44, 128);
  card(view, 'Xia').getBoundingClientRect = rect(88, 40);
  card(view, 'Yun').getBoundingClientRect = rect(132, 40);

  // yun 中心 152 → 拖到 8：alice 上 25%，放到 alice 前面
  await pointerDrag(card(view, 'Yun'), 152, 8);

  const put = calls.find(call => call.url === '/api/characters/reorder');
  assert.deepEqual(put.body.items, [
    { type: 'character', id: 'yun' },
    { type: 'character', id: 'alice' },
    { type: 'group', id: 'g1', name: '旅伴', members: ['xia'] },
  ]);
});

test('Escape closes only the group editor, not an enclosing drawer modal', async () => {
  const characters = [character('alice', 0), character('xia', 0, 'g1'), character('yun', 1, 'g1')];
  const groups = [{ id: 'g1', name: '旅伴', sort_order: 1, created_at: '', updated_at: '' }];
  // 模拟移动端抽屉：比编辑弹窗更早在 document 上注册 ESC
  let drawerClosed = false;
  const drawerEscape = event => { if (event.key === 'Escape') drawerClosed = true; };
  document.addEventListener('keydown', drawerEscape);
  try {
    const { view } = renderList({ characters, groups });
    await view.findByText('旅伴');
    fireEvent.click(view.getByRole('button', { name: 'sidebar.groupEdit：旅伴' }));
    await view.findByRole('dialog');
    fireEvent.keyDown(document.activeElement || document.body, { key: 'Escape' });
    await waitFor(() => assert.equal(view.queryByRole('dialog'), null));
    assert.equal(drawerClosed, false);
  } finally {
    document.removeEventListener('keydown', drawerEscape);
  }
});
