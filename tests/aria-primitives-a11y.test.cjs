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
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 1 });
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 1 });

const { cleanup, fireEvent, render, waitFor, within } = require('@testing-library/react');
const userEvent = require('@testing-library/user-event').default;

const root = path.resolve(__dirname, '..');
const originalResolve = Module._resolveFilename;
const originalLoad = Module._load;
const originalFetch = global.fetch;
const t = key => key;

Module._resolveFilename = function resolveFilename(request, parent, ...args) {
  if (request.startsWith('@/')) {
    const base = path.join(root, 'src', request.slice(2));
    for (const file of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
      if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
    }
  }
  return originalResolve.call(this, request, parent, ...args);
};

function loadTs(module, filename) {
  module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText, filename);
}

require.extensions['.ts'] = loadTs;
require.extensions['.tsx'] = loadTs;

function icon() {
  return React.createElement('span', { 'aria-hidden': 'true' });
}

function loadWithMocks(relPath, extraMocks = {}) {
  const mocks = {
    '@/lib/i18n-context': { useTranslation: () => ({ t }) },
    '@/components/ui/icons': new Proxy({}, { get: () => icon }),
    'next/link': {
      __esModule: true,
      default: ({ children, href, ...props }) => React.createElement('a', { href, ...props }, children),
    },
    'next/navigation': { useRouter: () => ({ push() {} }) },
    ...extraMocks,
  };
  Module._load = function load(request, ...args) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, ...args);
  };
  try {
    const resolved = require.resolve(relPath);
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    Module._load = originalLoad;
  }
}

test.afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
});

test.after(async () => {
  await new Promise(resolve => setTimeout(resolve, 75));
  Module._resolveFilename = originalResolve;
  Module._load = originalLoad;
  delete global.IS_REACT_ACT_ENVIRONMENT;
  restoreDom();
});

test('AgentStatusBar loading placeholder exposes role="status" with aria-busy and aria-label', async () => {
  let resolveFetch;
  global.fetch = () => new Promise(resolve => { resolveFetch = resolve; });
  const AgentStatusBar = loadWithMocks('../src/components/agent/AgentStatusBar.tsx').default;
  const view = render(React.createElement(AgentStatusBar, { refreshKey: 0 }));

  const loadingStatus = view.getByRole('status', { name: 'common.loading' });
  assert.equal(loadingStatus.getAttribute('aria-busy'), 'true');
  assert.equal(loadingStatus.getAttribute('aria-label'), 'common.loading');

  resolveFetch(new Response(JSON.stringify({
    failed_tasks: { extraction: 0, profile: 0, embedding: 0 },
    repairable_candidates: 0,
    recent_errors: 0,
    recent_error_window_hours: 24,
    dismissal_snapshot: [],
    agent: { configured: true },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  await view.findByRole('region', { name: 'agent.status.title' });
});

test('ChatHeader DropdownMenu manages ARIA links, roving tabIndex, skips disabled/hidden items, and restores focus', async () => {
  const ChatHeader = loadWithMocks('../src/components/chat/ChatHeader.tsx').default;
  const noop = () => {};
  const user = userEvent.setup({ document });

  const view = render(React.createElement(ChatHeader, {
    character: { id: 'c1', name: 'Alice', avatar_url: null },
    activeConversation: { id: 'conv1', title: 'Hello' },
    memoryCount: 2,
    isStreamingHere: false,
    creating: false,
    summarizing: false,
    duplicating: false,
    canSelectMessages: false, // disables chat.selectMessages
    onOpenConvDrawer: noop,
    onNewChat: noop,
    onRename: noop,
    onSummarize: noop,
    onDuplicate: noop,
    onSelectMessages: noop,
    onOpenImageManager: noop,
    onRequestDelete: noop,
  }));

  const trigger = view.getByRole('button', { name: 'common.more' });
  assert.equal(trigger.getAttribute('aria-haspopup'), 'menu');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(trigger.getAttribute('aria-controls'), null);

  // Open via ArrowDown -> focuses first enabled visible menuitem
  trigger.focus();
  await user.keyboard('{ArrowDown}');

  const menu = view.getByRole('menu');
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(trigger.getAttribute('aria-controls'), menu.id);
  assert.equal(menu.getAttribute('aria-labelledby'), trigger.id);

  // Simulate desktop lg:hidden on chat.summarize
  const summarizeItem = view.getByRole('menuitem', { name: 'chat.summarize' });
  summarizeItem.style.display = 'none';

  const newChatItem = view.getByRole('menuitem', { name: 'chat.newChat' });
  const renameItem = view.getByRole('menuitem', { name: 'chat.renameTitle' });
  const duplicateItem = view.getByRole('menuitem', { name: 'chat.duplicate' });
  const selectItem = view.getByRole('menuitem', { name: 'chat.selectMessages' });
  const openAgentItem = view.getByRole('menuitem', { name: 'chat.openAgent' });
  const deleteItem = view.getByRole('menuitem', { name: 'common.delete' });

  await waitFor(() => assert.equal(document.activeElement, newChatItem));
  assert.equal(newChatItem.tabIndex, 0);
  assert.equal(renameItem.tabIndex, -1);

  // ArrowDown -> rename, then skips hidden summarize -> duplicate, then skips disabled selectMessages -> openAgent
  await user.keyboard('{ArrowDown}');
  assert.equal(document.activeElement, renameItem);
  assert.equal(renameItem.tabIndex, 0);
  assert.equal(newChatItem.tabIndex, -1);

  await user.keyboard('{ArrowDown}');
  assert.equal(document.activeElement, duplicateItem);

  await user.keyboard('{ArrowDown}');
  assert.equal(selectItem.disabled, true);
  assert.equal(document.activeElement, openAgentItem);

  // End -> last enabled item (delete), Home -> first enabled item (newChat)
  await user.keyboard('{End}');
  assert.equal(document.activeElement, deleteItem);
  await user.keyboard('{Home}');
  assert.equal(document.activeElement, newChatItem);

  // Tab closes menu and restores trigger focus
  await user.keyboard('{Tab}');
  assert.equal(view.queryByRole('menu'), null);
  assert.equal(document.activeElement, trigger);

  // ArrowUp on trigger opens menu and focuses last enabled item
  await user.keyboard('{ArrowUp}');
  const deleteItemAgain = view.getByRole('menuitem', { name: 'common.delete' });
  await waitFor(() => assert.equal(document.activeElement, deleteItemAgain));

  // Escape closes menu and restores trigger focus
  await user.keyboard('{Escape}');
  assert.equal(view.queryByRole('menu'), null);
  assert.equal(document.activeElement, trigger);
});

test('CharacterEditor DropdownMenu supports keyboard navigation and restores focus after ConfirmModal closes', async () => {
  const charData = {
    id: 'char-a11y',
    name: 'Luna',
    avatar_url: null,
    basic_info: '',
    personality: '',
    scenario: '',
    greeting: '',
    other_info: '',
    example_dialogue: '',
    image_tags: '',
    user_image_tags: '',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
  global.fetch = async () => new Response(JSON.stringify(charData), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  global.sessionStorage = window.sessionStorage;

  const Editor = loadWithMocks('../src/app/characters/[id]/page.tsx', {
    '@/components/ui/Toast': { useToast: () => ({ showToast() {} }) },
    '@/lib/virtual-keyboard': { dismissVirtualKeyboard: async () => {} },
    '@/lib/character-list-cache': { getCharacterListCache: () => [charData], setCharacterListCache() {} },
    '@/lib/character-context-cache': { clearCharacterContext() {} },
    '@/lib/image-blob-cache': { forgetImageBlobs: async () => {} },
    '@/components/ui/PresetSelectField': { __esModule: true, default: () => null },
    '@/components/ui/ModelPresetBindingsField': { __esModule: true, default: () => null },
    '@/components/ui/CharacterTaskModelsField': { __esModule: true, default: () => null },
    '@/components/characters/CharacterExportDialog': { CharacterExportDialog: () => null },
  }).default;

  const params = Promise.resolve({ id: charData.id });
  params.status = 'fulfilled';
  params.value = { id: charData.id };

  const user = userEvent.setup({ document });
  const view = render(React.createElement(Editor, { params }));
  await view.findByText('editor.title');

  const trigger = view.getByRole('button', { name: 'common.more' });
  trigger.focus();
  await user.keyboard('{ArrowUp}');

  const menu = view.getByRole('menu');
  assert.equal(trigger.getAttribute('aria-controls'), menu.id);
  assert.equal(menu.getAttribute('aria-labelledby'), trigger.id);

  const deleteItem = view.getByRole('menuitem', { name: 'editor.delete' });
  await waitFor(() => assert.equal(document.activeElement, deleteItem));

  // Activate delete -> ConfirmModal opens; pressing Escape closes modal and restores focus to trigger
  await user.keyboard('{Enter}');
  const dialog = view.getByRole('dialog');
  await waitFor(() => assert.equal(dialog.contains(document.activeElement), true));
  await user.keyboard('{Escape}');
  await waitFor(() => assert.equal(view.queryByRole('dialog'), null));
  assert.equal(document.activeElement, trigger);

  delete global.sessionStorage;
});

test('ReasoningEffortPicker separates header from listbox, removes aria-activedescendant, and supports Home/End/Escape', async () => {
  const { ReasoningEffortPicker } = loadWithMocks('../src/components/ui/ComposerModelPickers.tsx');
  const chosen = [];
  const user = userEvent.setup({ document });

  const view = render(React.createElement(ReasoningEffortPicker, {
    reasoningEffort: 'medium',
    onReasoningEffortChange: val => chosen.push(val),
  }));

  const trigger = view.getByRole('button', { name: 'input.reasoningEffort: medium' });
  await user.click(trigger);

  const listbox = view.getByRole('listbox');
  assert.equal(listbox.getAttribute('aria-activedescendant'), null);
  assert.equal(trigger.getAttribute('aria-controls'), listbox.id);
  const labelEl = document.getElementById(listbox.getAttribute('aria-labelledby'));
  assert.ok(labelEl && !listbox.contains(labelEl), 'header must live outside role="listbox"');

  // Every direct child of role="listbox" must be role="option"
  for (const child of Array.from(listbox.children)) {
    assert.equal(child.getAttribute('role'), 'option');
  }

  const options = view.getAllByRole('option');
  await waitFor(() => assert.equal(document.activeElement, options[2])); // medium
  assert.equal(options[2].tabIndex, 0);
  assert.equal(options[0].tabIndex, -1);

  await user.keyboard('{End}');
  assert.equal(document.activeElement, options[options.length - 1]);
  assert.equal(options[options.length - 1].tabIndex, 0);
  assert.equal(options[2].tabIndex, -1);

  await user.keyboard('{Home}');
  assert.equal(document.activeElement, options[0]);
  assert.equal(options[0].tabIndex, 0);

  await user.keyboard('{Escape}');
  assert.equal(view.queryByRole('listbox'), null);
  assert.equal(document.activeElement, trigger);
});

test('ModelPicker renders strict listbox without pin callback, dialog with sibling buttons with pin callback, and Escape works when loading/empty', async () => {
  const { ModelPicker } = loadWithMocks('../src/components/ui/ComposerModelPickers.tsx');
  const user = userEvent.setup({ document });

  // 1. Without onTogglePinnedModel -> strict listbox
  const unpinnedView = render(React.createElement(ModelPicker, {
    currentModel: 'm2',
    modelList: ['m1', 'm2', 'm3'],
    onModelChange() {},
  }));
  const trigger1 = unpinnedView.getByRole('button', { name: 'm2' });
  await user.click(trigger1);

  const listbox = unpinnedView.getByRole('listbox');
  assert.equal(listbox.getAttribute('aria-activedescendant'), null);
  for (const child of Array.from(listbox.children)) {
    assert.equal(child.getAttribute('role'), 'option');
    assert.equal(child.querySelector('button'), null);
  }
  const opts = unpinnedView.getAllByRole('option');
  await waitFor(() => assert.equal(document.activeElement, opts[1]));
  await user.keyboard('{Home}');
  assert.equal(document.activeElement, opts[0]);
  await user.keyboard('{End}');
  assert.equal(document.activeElement, opts[2]);
  await user.keyboard('{Escape}');
  assert.equal(unpinnedView.queryByRole('listbox'), null);
  assert.equal(document.activeElement, trigger1);
  unpinnedView.unmount();

  // 2. With onTogglePinnedModel -> dialog + ul + sibling select & pin buttons (no nested interactive controls)
  const pinnedView = render(React.createElement(ModelPicker, {
    currentModel: 'm1',
    modelList: ['m1', 'm2'],
    pinnedModels: [],
    onModelChange() {},
    onTogglePinnedModel() {},
  }));
  const trigger2 = pinnedView.getByRole('button', { name: 'm1' });
  assert.equal(trigger2.getAttribute('aria-haspopup'), 'dialog');
  await user.click(trigger2);

  const dialog = pinnedView.getByRole('dialog', { name: 'input.modelSelect' });
  assert.equal(pinnedView.queryByRole('listbox'), null);
  const rows = within(dialog).getAllByRole('listitem');
  assert.equal(rows.length, 2);
  for (const row of rows) {
    const buttons = row.querySelectorAll('button');
    assert.equal(buttons.length, 2);
    assert.equal(buttons[0].contains(buttons[1]), false, 'pin button must be a sibling, not nested');
    assert.equal(buttons[1].contains(buttons[0]), false);
    assert.ok(buttons[0].hasAttribute('aria-pressed'));
    assert.ok(buttons[1].hasAttribute('aria-pressed'));
  }

  const firstSelect = rows[0].querySelectorAll('button')[0];
  const firstPin = rows[0].querySelectorAll('button')[1];
  const secondSelect = rows[1].querySelectorAll('button')[0];
  await waitFor(() => assert.equal(document.activeElement, firstSelect));
  await user.keyboard('{ArrowRight}');
  assert.equal(document.activeElement, firstPin);
  await user.keyboard('{ArrowDown}');
  assert.equal(document.activeElement, secondSelect);
  await user.keyboard('{Escape}');
  assert.equal(pinnedView.queryByRole('dialog'), null);
  assert.equal(document.activeElement, trigger2);
  pinnedView.unmount();

  // 3. Loading / empty state -> status outside listbox, Escape closes and restores trigger focus
  let resolveModels;
  const emptyView = render(React.createElement(ModelPicker, {
    currentModel: '',
    modelList: [],
    loadModels: () => new Promise(resolve => { resolveModels = resolve; }),
    onModelChange() {},
  }));
  const trigger3 = emptyView.getByRole('button', { name: 'settings.modelPlaceholder' });
  await user.click(trigger3);
  assert.ok(emptyView.getByRole('status'));
  assert.equal(emptyView.queryByRole('listbox'), null);
  await waitFor(() => assert.notEqual(document.activeElement, trigger3));
  await user.keyboard('{Escape}');
  assert.equal(emptyView.queryByRole('status'), null);
  assert.equal(document.activeElement, trigger3);
  emptyView.unmount();
  resolveModels([]);
});

test('CharacterList SortableCharacterCard renders sibling button and action menu trigger with zero nested interactive controls', async () => {
  const characters = [
    { id: 'alice', name: 'Alice', avatar_url: null },
    { id: 'bob', name: 'Bob', avatar_url: null },
  ];
  global.fetch = async () => new Response(JSON.stringify(characters), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

  // Clear cache module so fetch runs fresh
  delete require.cache[require.resolve('../src/lib/character-list-cache.ts')];
  const CharacterList = loadWithMocks('../src/components/sidebar/CharacterList.tsx').default;
  const selected = [];

  const view = render(React.createElement(CharacterList, {
    selectedId: null,
    onSelect: (id) => selected.push(id),
  }));

  const aliceButton = await view.findByRole('button', { name: /Alice/ });
  assert.equal(aliceButton.tagName, 'BUTTON');
  const outerRow = aliceButton.parentElement;
  assert.equal(outerRow.tagName, 'DIV');
  assert.equal(outerRow.getAttribute('role'), null, 'outer sortable wrapper must not have role="button"');
  assert.equal(outerRow.getAttribute('tabindex'), null, 'outer sortable wrapper must not have tabIndex');

  const actionTrigger = within(outerRow).getByRole('button', { name: 'sidebar.rowActions' });
  assert.equal(actionTrigger.getAttribute('aria-haspopup'), 'menu');
  assert.equal(aliceButton.contains(actionTrigger), false, 'action menu trigger must not be nested inside the card button');
  assert.equal(actionTrigger.contains(aliceButton), false);

  fireEvent.click(actionTrigger);
  const editItem = within(view.getByRole('menu')).getByRole('menuitem', { name: 'char.edit' });
  assert.equal(editItem.getAttribute('href'), '/characters/alice');

  fireEvent.click(aliceButton);
  assert.deepEqual(selected, ['alice']);
});

test('CharacterList SortableCharacterCard keeps master 56px row height matching preview and clickable gap before action menu', async () => {
  const characters = [{ id: 'alice', name: 'Alice', avatar_url: null }];
  global.fetch = async () => new Response(JSON.stringify(characters), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

  delete require.cache[require.resolve('../src/lib/character-list-cache.ts')];
  const CharacterList = loadWithMocks('../src/components/sidebar/CharacterList.tsx').default;
  const selected = [];

  const view = render(React.createElement(CharacterList, {
    selectedId: null,
    onSelect: (id) => selected.push(id),
  }));

  const aliceButton = await view.findByRole('button', { name: /Alice/ });
  const outerRow = aliceButton.parentElement;

  // master 与拖拽预览 CharacterCardPreview 都是 py-1.5(12px) + min-h-11(44px) = 56px 行高（h-14）
  assert.match(outerRow.className, /\bh-14\b/, '外层行高固定为 h-14（56px），与 master 和拖拽预览一致');
  assert.doesNotMatch(outerRow.className, /\bgap-3\b/, '名字与操作菜单按钮之间的间距改由主按钮内边距承担，避免不可点击空隙');

  // 主按钮自身撑满整行高度、左右内边距都在按钮上：点名字到操作按钮之间的空隙也触发选中
  assert.match(aliceButton.className, /\bself-stretch\b/);
  assert.match(aliceButton.className, /\bpl-2\b/);
  assert.match(aliceButton.className, /\bpr-3\b/);

  const actionTrigger = within(outerRow).getByRole('button', { name: 'sidebar.rowActions' });
  assert.ok(aliceButton.nextElementSibling === actionTrigger);

  fireEvent.click(aliceButton);
  assert.deepEqual(selected, ['alice']);
});
