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

const { cleanup, fireEvent, render, waitFor, within } = require('@testing-library/react');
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

const translations = require('../src/lib/i18n.ts').default;
const { createCharacterGroup } = require('../src/lib/character-groups.ts');

const enTranslation = {
  t: (key) => translations.en[key] ?? key,
};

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
    if (request === '@/lib/i18n-context') return { useTranslation: () => enTranslation };
    if (request === '@/components/ui/icons') return new Proxy({}, { get: () => icon });
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    for (const rel of [
      '../src/components/sidebar/CharacterList.tsx',
      '../src/components/sidebar/CharacterGroupEditor.tsx',
      '../src/components/ui/ActionMenu.tsx',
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

const character = (id, sort_order, group_id = null) => ({
  id,
  name: id[0].toUpperCase() + id.slice(1),
  avatar_url: null,
  sort_order,
  group_id,
});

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

function renderList({ characters, groups = [], selectedId = null }) {
  const calls = installServer({ characters, groups });
  const CharacterList = loadCharacterList();
  const selections = [];
  const props = { selectedId, onSelect: id => selections.push(id) };
  const view = render(React.createElement(CharacterList, props));
  return { view, calls, selections };
}

function politeStatus(view) {
  const region = view.getAllByRole('status').find(el => el.getAttribute('aria-live') === 'polite');
  assert.ok(region, 'expected a role="status" aria-live="polite" region');
  return region;
}

const travelers = () => ({
  characters: [character('alice', 0), character('xia', 0, 'g1'), character('yun', 1, 'g1'), character('bob', 2)],
  groups: [{ id: 'g1', name: 'Travelers', sort_order: 1, created_at: '', updated_at: '' }],
});

test.beforeEach(() => {
  window.localStorage.clear();
});

test.afterEach(() => {
  cleanup();
  delete global.fetch;
});

test.after(async () => {
  await new Promise(resolve => setTimeout(resolve, 75));
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
  delete global.IS_REACT_ACT_ENVIRONMENT;
  restoreDom();
});

test('createCharacterGroup places a new group at the anchor character position and detaches members', () => {
  const layout = [
    { type: 'character', id: 'alice' },
    { type: 'character', id: 'bob' },
    { type: 'group', id: 'g1', name: 'Old', members: ['xia', 'yun'] },
    { type: 'character', id: 'carol' },
  ];

  const created = createCharacterGroup(layout, {
    id: 'g2',
    name: 'Squad',
    memberIds: ['bob', 'carol', 'xia'],
    anchorCharacterId: 'bob',
  });

  assert.deepEqual(created, [
    { type: 'character', id: 'alice' },
    { type: 'group', id: 'g2', name: 'Squad', members: ['bob', 'carol', 'xia'] },
    { type: 'group', id: 'g1', name: 'Old', members: ['yun'] },
  ]);

  assert.deepEqual(
    createCharacterGroup(layout, { id: 'empty', name: 'Empty', memberIds: [] }),
    layout,
  );
});

test('every top-level character, group row, and group member row has a descriptive action menu button', async () => {
  const { view } = renderList(travelers());
  await view.findByText('Travelers');

  const aliceTrigger = view.getByRole('button', { name: 'Actions for Alice' });
  const groupTrigger = view.getByRole('button', { name: 'Actions for Travelers' });
  const bobTrigger = view.getByRole('button', { name: 'Actions for Bob' });

  for (const trigger of [aliceTrigger, groupTrigger, bobTrigger]) {
    assert.equal(trigger.getAttribute('aria-haspopup'), 'menu');
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    assert.match(trigger.className, /\bmin-h-11\b/);
    assert.match(trigger.className, /\bmin-w-11\b/);
  }

  // Open the group to verify group member rows also have descriptive menu buttons
  fireEvent.click(view.getByText('Travelers').closest('[data-character-group]'));
  await view.findByRole('heading', { name: 'Travelers' });

  assert.ok(view.getByRole('button', { name: 'Actions for Xia' }));
  assert.ok(view.getByRole('button', { name: 'Actions for Yun' }));
});

test('ActionMenu supports keyboard navigation (Enter, Space, Arrow keys, Home, End, Escape) without triggering card select or drag', async () => {
  const user = userEvent.setup({ document });
  const { view, selections } = renderList({
    characters: [character('alice', 0), character('bob', 1), character('carol', 2)],
  });
  await view.findByText('Carol');

  const aliceTrigger = view.getByRole('button', { name: 'Actions for Alice' });
  const aliceCard = view.getByText('Alice').closest('[aria-roledescription="sortable"]');

  // Open with Space: must NOT start dnd-kit keyboard drag or select Alice
  aliceTrigger.focus();
  await user.keyboard(' ');

  const menu = view.getByRole('menu');
  assert.equal(aliceTrigger.getAttribute('aria-expanded'), 'true');
  assert.notEqual(aliceCard.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(selections, []);

  // First item is Edit character link
  const editItem = within(menu).getByRole('menuitem', { name: 'Edit character' });
  assert.equal(editItem.getAttribute('href'), '/characters/alice');
  assert.equal(document.activeElement, editItem);

  // Move up is disabled on first item; ArrowDown skips disabled Move up and lands on Move down
  const moveUp = within(menu).getByRole('menuitem', { name: 'Move up' });
  const moveDown = within(menu).getByRole('menuitem', { name: 'Move down' });
  const createGroup = within(menu).getByRole('menuitem', { name: 'Create group' });
  assert.equal(moveUp.disabled, true);
  assert.equal(moveDown.disabled, false);

  await user.keyboard('{ArrowDown}');
  assert.equal(document.activeElement, moveDown);

  // End jumps to last enabled item, Home jumps back to first enabled item
  await user.keyboard('{End}');
  assert.equal(document.activeElement, createGroup);
  await user.keyboard('{Home}');
  assert.equal(document.activeElement, editItem);

  // ArrowUp wraps to last enabled item
  await user.keyboard('{ArrowUp}');
  assert.equal(document.activeElement, createGroup);

  // Escape closes menu and restores focus to trigger
  await user.keyboard('{Escape}');
  assert.equal(view.queryByRole('menu'), null);
  assert.equal(document.activeElement, aliceTrigger);
  assert.deepEqual(selections, []);
});

test('reordering top-level entries via Move up / Move down persists layout, updates status region, and disables boundary actions', async () => {
  const user = userEvent.setup({ document });
  const { view, calls, selections } = renderList(travelers());
  await view.findByText('Travelers');

  // Move Bob (last item) up above Travelers
  const bobTrigger = view.getByRole('button', { name: 'Actions for Bob' });
  await user.click(bobTrigger);

  const menu = view.getByRole('menu');
  assert.equal(within(menu).getByRole('menuitem', { name: 'Move down' }).disabled, true);
  const moveUp = within(menu).getByRole('menuitem', { name: 'Move up' });
  assert.equal(moveUp.disabled, false);

  await user.click(moveUp);

  await waitFor(() => assert.equal(calls.filter(c => c.url === '/api/characters/reorder').length, 1));
  assert.deepEqual(calls.find(c => c.url === '/api/characters/reorder').body.items, [
    { type: 'character', id: 'alice' },
    { type: 'character', id: 'bob' },
    { type: 'group', id: 'g1', name: 'Travelers', members: ['xia', 'yun'] },
  ]);
  assert.equal(politeStatus(view).textContent, 'Moved Bob to position 2 of 3');
  assert.deepEqual(selections, []);

  // Menu stays open for repeated moves; move Bob up again to position 1
  await user.click(within(view.getByRole('menu')).getByRole('menuitem', { name: 'Move up' }));

  await waitFor(() => assert.equal(calls.filter(c => c.url === '/api/characters/reorder').length, 2));
  const secondPut = calls.filter(c => c.url === '/api/characters/reorder')[1];
  assert.deepEqual(secondPut.body.items, [
    { type: 'character', id: 'bob' },
    { type: 'character', id: 'alice' },
    { type: 'group', id: 'g1', name: 'Travelers', members: ['xia', 'yun'] },
  ]);
  assert.equal(politeStatus(view).textContent, 'Moved Bob to position 1 of 3');
  // At top position, Move up is now disabled and focus did not fall to document.body
  assert.equal(within(view.getByRole('menu')).getByRole('menuitem', { name: 'Move up' }).disabled, true);
  assert.ok(view.getByRole('menu').contains(document.activeElement));

  await user.keyboard('{Escape}');
  assert.equal(document.activeElement, view.getByRole('button', { name: 'Actions for Bob' }));
});

test('reordering group members and removing a member from an open group via row menu', async () => {
  const user = userEvent.setup({ document });
  const { view, calls } = renderList(travelers());
  await view.findByText('Travelers');

  fireEvent.click(view.getByText('Travelers').closest('[data-character-group]'));
  await view.findByRole('heading', { name: 'Travelers' });

  // Move Xia (index 0) down below Yun
  await user.click(view.getByRole('button', { name: 'Actions for Xia' }));
  const menu = view.getByRole('menu');
  assert.equal(within(menu).getByRole('menuitem', { name: 'Move up' }).disabled, true);
  await user.click(within(menu).getByRole('menuitem', { name: 'Move down' }));

  await waitFor(() => assert.equal(calls.filter(c => c.url === '/api/characters/reorder').length, 1));
  assert.deepEqual(calls.find(c => c.url === '/api/characters/reorder').body.items[1], {
    type: 'group',
    id: 'g1',
    name: 'Travelers',
    members: ['yun', 'xia'],
  });
  assert.equal(politeStatus(view).textContent, 'Moved Xia to position 2 of 2');

  // Now remove Xia from the group -> placed right below Travelers
  await user.click(within(view.getByRole('menu')).getByRole('menuitem', { name: 'Remove from group' }));
  await waitFor(() => assert.equal(calls.filter(c => c.url === '/api/characters/reorder').length, 2));
  const removePut = calls.filter(c => c.url === '/api/characters/reorder')[1];
  assert.deepEqual(removePut.body.items, [
    { type: 'character', id: 'alice' },
    { type: 'group', id: 'g1', name: 'Travelers', members: ['yun'] },
    { type: 'character', id: 'xia' },
    { type: 'character', id: 'bob' },
  ]);
  assert.equal(politeStatus(view).textContent, 'Removed Xia from "Travelers"');
});

test('keyboard user creates a new group from a top-level character via the creation modal', async () => {
  const user = userEvent.setup({ document });
  const { view, calls } = renderList({
    characters: [character('alice', 0), character('bob', 1), character('carol', 2)],
  });
  await view.findByText('Carol');

  const aliceTrigger = view.getByRole('button', { name: 'Actions for Alice' });
  aliceTrigger.focus();
  await user.keyboard('{Enter}');

  const createItem = within(view.getByRole('menu')).getByRole('menuitem', { name: 'Create group' });
  createItem.focus();
  await user.keyboard('{Enter}');

  const dialog = await view.findByRole('dialog');
  assert.equal(view.queryByRole('menu'), null);
  assert.ok(within(dialog).getByRole('heading', { name: 'Create group' }));
  // Dissolve button is hidden in creation mode
  assert.equal(within(dialog).queryByRole('button', { name: 'Dissolve group' }), null);

  // Default name is prefilled and Alice is preselected
  const input = within(dialog).getByRole('textbox');
  assert.equal(input.value, 'New group');
  assert.ok(within(dialog).getByRole('button', { name: 'Remove from group：Alice' }));

  // Rename and add Carol
  fireEvent.change(input, { target: { value: 'Night Owls' } });
  await user.click(within(dialog).getByRole('button', { name: 'Add to group：Carol' }));
  await user.click(within(dialog).getByRole('button', { name: 'Create group' }));

  await waitFor(() => assert.equal(view.queryByRole('dialog'), null));
  await waitFor(() => assert.equal(calls.filter(c => c.url === '/api/characters/reorder').length, 1));
  const put = calls.find(c => c.url === '/api/characters/reorder');
  assert.equal(put.body.items.length, 2);
  assert.equal(put.body.items[0].type, 'group');
  assert.equal(put.body.items[0].name, 'Night Owls');
  assert.deepEqual(put.body.items[0].members, ['alice', 'carol']);
  assert.deepEqual(put.body.items[1], { type: 'character', id: 'bob' });
  assert.equal(politeStatus(view).textContent, 'Created group "Night Owls"');
});

test('single-pointer user adds a top-level character to an existing group via row menu', async () => {
  const user = userEvent.setup({ document });
  const { view, calls } = renderList(travelers());
  await view.findByText('Travelers');

  await user.click(view.getByRole('button', { name: 'Actions for Bob' }));
  const menu = view.getByRole('menu');
  assert.ok(within(menu).getByText('Add to group'));
  await user.click(within(menu).getByRole('menuitem', { name: 'Travelers' }));

  await waitFor(() => assert.equal(calls.filter(c => c.url === '/api/characters/reorder').length, 1));
  assert.deepEqual(calls.find(c => c.url === '/api/characters/reorder').body.items, [
    { type: 'character', id: 'alice' },
    { type: 'group', id: 'g1', name: 'Travelers', members: ['xia', 'yun', 'bob'] },
  ]);
  assert.equal(politeStatus(view).textContent, 'Added Bob to "Travelers"');
});

test('group row menu supports moving, editing, and dissolving a group', async () => {
  const user = userEvent.setup({ document });
  const { view, calls } = renderList(travelers());
  await view.findByText('Travelers');

  await user.click(view.getByRole('button', { name: 'Actions for Travelers' }));
  await user.click(within(view.getByRole('menu')).getByRole('menuitem', { name: 'Move up' }));

  await waitFor(() => assert.equal(calls.filter(c => c.url === '/api/characters/reorder').length, 1));
  assert.deepEqual(calls.find(c => c.url === '/api/characters/reorder').body.items, [
    { type: 'group', id: 'g1', name: 'Travelers', members: ['xia', 'yun'] },
    { type: 'character', id: 'alice' },
    { type: 'character', id: 'bob' },
  ]);
  assert.equal(politeStatus(view).textContent, 'Moved Travelers to position 1 of 3');

  // Open Edit group from the group row menu
  await user.click(within(view.getByRole('menu')).getByRole('menuitem', { name: 'Edit group' }));
  const dialog = await view.findByRole('dialog');
  assert.ok(within(dialog).getByRole('heading', { name: 'Edit group' }));
  await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => assert.equal(view.queryByRole('dialog'), null));

  // Dissolve group from the group row menu
  await user.click(view.getByRole('button', { name: 'Actions for Travelers' }));
  await user.click(within(view.getByRole('menu')).getByRole('menuitem', { name: 'Dissolve group' }));

  await waitFor(() => assert.equal(calls.filter(c => c.url === '/api/characters/reorder').length, 2));
  const dissolvePut = calls.filter(c => c.url === '/api/characters/reorder')[1];
  assert.deepEqual(dissolvePut.body.items, ['xia', 'yun', 'alice', 'bob'].map(id => ({ type: 'character', id })));
  assert.equal(politeStatus(view).textContent, 'Dissolved group "Travelers"');
});

test('Escape closes only the row action menu, not an enclosing mobile drawer modal', async () => {
  let drawerClosed = false;
  const drawerEscape = (event) => {
    if (event.key === 'Escape') drawerClosed = true;
  };
  document.addEventListener('keydown', drawerEscape);
  try {
    const user = userEvent.setup({ document });
    const { view } = renderList(travelers());
    await view.findByText('Travelers');

    const trigger = view.getByRole('button', { name: 'Actions for Alice' });
    await user.click(trigger);
    assert.ok(view.getByRole('menu'));

    await user.keyboard('{Escape}');
    assert.equal(view.queryByRole('menu'), null);
    assert.equal(drawerClosed, false);
    assert.equal(document.activeElement, trigger);
  } finally {
    document.removeEventListener('keydown', drawerEscape);
  }
});
