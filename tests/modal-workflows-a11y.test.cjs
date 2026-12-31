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
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 1 });
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 1 });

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

require.extensions['.ts'] = loadTypeScript;
require.extensions['.tsx'] = loadTypeScript;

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

function icon() {
  return React.createElement('span', { 'aria-hidden': 'true' });
}

function loadComponent(modulePath, extraMocks = {}) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(extraMocks, request)) return extraMocks[request];
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: key => key }) };
    }
    if (request === '@/components/ui/icons') {
      return new Proxy({}, { get: () => icon });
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

function memory() {
  return {
    id: 'memory-1',
    character_id: 'char-a',
    content: 'Alice likes blue scarves',
    category: 'preference',
    tags: ['clothes'],
    memory_kind: 'fact',
    importance: 0.8,
    emotional_weight: 0.4,
    confidence: 0.9,
    status: 'active',
    pinned: false,
    created_at: '2026-07-10T00:00:00.000Z',
    updated_at: '2026-07-10T00:00:00.000Z',
  };
}

const searchResults = [
  {
    messageId: 'message-1',
    snippet: 'first result',
    role: 'user',
    createdAt: '2026-07-10T00:00:00.000Z',
    conversationId: 'conv-a',
    conversationTitle: 'First conversation',
    characterId: 'char-a',
    characterName: 'Alice',
    avatarUrl: null,
  },
  {
    messageId: 'message-2',
    snippet: 'second result',
    role: 'assistant',
    createdAt: '2026-07-10T00:01:00.000Z',
    conversationId: 'conv-b',
    conversationTitle: 'Second conversation',
    characterId: 'char-a',
    characterName: 'Alice',
    avatarUrl: null,
  },
];

const clearSearch = () => {};
const loadMore = () => {};

function loadGlobalSearch() {
  return loadComponent('../src/components/search/GlobalSearch.tsx', {
    '@/hooks/use-message-search': {
      useMessageSearch: () => ({
        results: searchResults,
        loading: false,
        loadingMore: false,
        hasMore: false,
        error: null,
        loadMore,
        clearSearch,
      }),
    },
  });
}

function SearchHarness({ GlobalSearch }) {
  const [open, setOpen] = React.useState(false);
  return React.createElement(React.Fragment, null,
    React.createElement('button', { type: 'button', onClick: () => setOpen(true) }, 'open search'),
    React.createElement(GlobalSearch, { open, onClose: () => setOpen(false) }),
  );
}

test.afterEach(() => cleanup());
test.after(async () => {
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
  delete require.extensions['.ts'];
  delete require.extensions['.tsx'];
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('MemoryCard selection uses a real checkbox and invokes onSelect once per activation', async () => {
  const user = userEvent.setup({ document });
  const MemoryCard = loadComponent('../src/components/memories/MemoryCard.tsx');
  let selectionCalls = 0;

  function Harness() {
    const [selected, setSelected] = React.useState(false);
    return React.createElement(MemoryCard, {
      memory: memory(),
      onUpdate: async () => {},
      onDelete: async () => {},
      selectMode: true,
      selected,
      onSelect: () => {
        selectionCalls += 1;
        setSelected(value => !value);
      },
    });
  }

  const view = render(React.createElement(Harness));
  const checkbox = within(view.container).getByRole('checkbox');
  const rowLabel = checkbox.closest('label');
  assert.ok(rowLabel, 'select mode should wrap the row in a label for full-row activation');

  await user.click(checkbox);
  assert.equal(selectionCalls, 1, 'mouse activation should toggle exactly once');
  assert.equal(checkbox.checked, true);

  checkbox.focus();
  await user.keyboard(' ');
  assert.equal(selectionCalls, 2, 'Space activation should toggle exactly once');
  assert.equal(checkbox.checked, false);

  // Clicking non-interactive content inside the label should also toggle once via native label semantics.
  const content = within(view.container).getByText('Alice likes blue scarves');
  await user.click(content);
  assert.equal(selectionCalls, 3, 'label content click should toggle exactly once');
  assert.equal(checkbox.checked, true);
});

test('GlobalSearch traps Tab focus inside the dialog', async () => {
  const user = userEvent.setup({ document });
  const GlobalSearch = loadGlobalSearch();
  const view = render(React.createElement(SearchHarness, { GlobalSearch }));
  const trigger = within(view.container).getByRole('button', { name: 'open search' });
  trigger.focus();
  await user.click(trigger);

  const dialog = within(document.body).getByRole('dialog');
  const input = within(dialog).getByRole('textbox');
  await waitFor(() => assert.ok(document.activeElement === input, 'the search input should receive focus'));
  const resultButtons = within(dialog).getAllByRole('button');
  resultButtons.at(-1).focus();
  await user.tab();

  assert.ok(document.activeElement === input, 'Tab from the last result should loop to the search input');
});

test('GlobalSearch closes with Escape and restores focus to its trigger', async () => {
  const user = userEvent.setup({ document });
  const GlobalSearch = loadGlobalSearch();
  const view = render(React.createElement(SearchHarness, { GlobalSearch }));
  const trigger = within(view.container).getByRole('button', { name: 'open search' });
  trigger.focus();
  await user.click(trigger);

  const dialog = within(document.body).getByRole('dialog');
  const input = within(dialog).getByRole('textbox');
  await waitFor(() => assert.ok(document.activeElement === input, 'the search input should receive focus'));
  await user.keyboard('{Escape}');

  await waitFor(() => assert.equal(within(document.body).queryByRole('dialog'), null));
  assert.ok(document.activeElement === trigger, 'focus should return to the search trigger');
});

test('GlobalSearch scrolls the keyboard-active result into view', async () => {
  const GlobalSearch = loadGlobalSearch();
  const view = render(React.createElement(SearchHarness, { GlobalSearch }));
  const trigger = within(view.container).getByRole('button', { name: 'open search' });
  const scrollCalls = [];
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = function scrollIntoView(options) {
    scrollCalls.push({ element: this, options });
  };

  try {
    fireEvent.click(trigger);
    const dialog = within(document.body).getByRole('dialog');
    const input = within(dialog).getByRole('textbox');
    fireEvent.keyDown(input, { key: 'ArrowDown' });

    const resultButtons = within(dialog).getAllByRole('button');
    await waitFor(() => {
      assert.equal(scrollCalls.at(-1)?.element, resultButtons[1]);
      assert.deepEqual(scrollCalls.at(-1)?.options, { block: 'nearest' });
    });
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => assert.equal(within(document.body).queryByRole('dialog'), null));
  } finally {
    if (originalScrollIntoView) {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    } else {
      delete HTMLElement.prototype.scrollIntoView;
    }
  }
});

test('DeleteConvModal and RenameConvModal expose accessible names via aria-labelledby', () => {
  const DeleteConvModal = loadComponent('../src/components/chat/DeleteConvModal.tsx');
  const RenameConvModal = loadComponent('../src/components/chat/RenameConvModal.tsx');

  const deleteView = render(React.createElement(DeleteConvModal, {
    open: true,
    onClose: () => {},
    onConfirm: () => {},
  }));
  const deleteDialog = within(document.body).getByRole('dialog', { name: 'chat.deleteTitle' });
  assert.equal(deleteDialog.getAttribute('aria-modal'), 'true');
  const deleteLabelledBy = deleteDialog.getAttribute('aria-labelledby');
  assert.ok(deleteLabelledBy, 'DeleteConvModal should bind aria-labelledby');
  assert.equal(deleteDialog.getAttribute('aria-label'), null);
  assert.equal(document.getElementById(deleteLabelledBy)?.textContent, 'chat.deleteTitle');
  deleteView.unmount();

  const renameView = render(React.createElement(RenameConvModal, {
    open: true,
    initialValue: 'Old Title',
    onClose: () => {},
    onConfirm: () => {},
  }));
  const renameDialog = within(document.body).getByRole('dialog', { name: 'chat.renameTitle' });
  assert.equal(renameDialog.getAttribute('aria-modal'), 'true');
  const renameLabelledBy = renameDialog.getAttribute('aria-labelledby');
  assert.ok(renameLabelledBy, 'RenameConvModal should bind aria-labelledby');
  assert.equal(renameDialog.getAttribute('aria-label'), null);
  assert.equal(document.getElementById(renameLabelledBy)?.textContent, 'chat.renameTitle');
  renameView.unmount();
});

test('Modal TypeScript props reject unnamed calls and accept title, ariaLabel, or ariaLabelledBy', () => {
  const configPath = path.join(root, 'tsconfig.json');
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  assert.equal(configFile.error, undefined);
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, root);

  const virtualFile = path.join(root, 'src', '__modal_props_typecheck__.tsx');
  const virtualSource = `
    import Modal from '@/components/ui/Modal';

    export function ValidCalls() {
      return (
        <>
          <Modal open onClose={() => {}} title="Title"><p>ok</p></Modal>
          <Modal open onClose={() => {}} ariaLabel="Label"><p>ok</p></Modal>
          <Modal open onClose={() => {}} ariaLabelledBy="heading-id"><p>ok</p></Modal>
        </>
      );
    }

    export function InvalidCall() {
      return <Modal open onClose={() => {}}><p>missing name</p></Modal>;
    }
  `;

  const host = ts.createCompilerHost(parsed.options, true);
  const origFileExists = host.fileExists.bind(host);
  const origReadFile = host.readFile.bind(host);
  const origGetSourceFile = host.getSourceFile.bind(host);

  host.fileExists = fileName => path.resolve(fileName) === virtualFile || origFileExists(fileName);
  host.readFile = fileName => (path.resolve(fileName) === virtualFile ? virtualSource : origReadFile(fileName));
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
    if (path.resolve(fileName) === virtualFile) {
      return ts.createSourceFile(fileName, virtualSource, languageVersion);
    }
    return origGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
  };

  const program = ts.createProgram([virtualFile], { ...parsed.options, noEmit: true }, host);
  const diagnostics = program.getSemanticDiagnostics(program.getSourceFile(virtualFile));

  const validDiagnostics = diagnostics.filter(d => {
    const line = d.file.getLineAndCharacterOfPosition(d.start).line + 1;
    return line <= 12;
  });
  assert.equal(validDiagnostics.length, 0, 'Valid Modal calls should compile without errors');

  const invalidDiagnostics = diagnostics.filter(d => {
    const line = d.file.getLineAndCharacterOfPosition(d.start).line + 1;
    return line >= 14;
  });
  assert.ok(invalidDiagnostics.length > 0, 'Unnamed Modal call should fail TypeScript compilation');
});

test('AgentSettingsDrawer wraps Tab from a trailing collapsed details summary back to the first control', async () => {
  const user = userEvent.setup({ document });
  const originalFetch = global.fetch;

  const jsonResponse = (data) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(data),
    json: async () => data,
  });

  global.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/api/agent/documents/agents')) {
      return jsonResponse({
        document: {
          key: 'agents',
          content: 'Agent instructions',
          updated_at: '2026-07-10T00:00:00.000Z',
          updated_by: 'user',
        },
        versions: [
          {
            id: 1,
            doc_key: 'agents',
            content: 'Older version',
            source: 'user',
            created_at: '2026-07-09T00:00:00.000Z',
          },
        ],
        hasMore: false,
      });
    }
    if (href.includes('/api/agent/config')) {
      return jsonResponse({
        follow_main: true,
        provider_id: null,
        model_name: '',
        thinking_level: null,
        providers: [],
      });
    }
    return jsonResponse({});
  };

  try {
    const AgentSettingsDrawer = loadComponent('../src/components/agent/AgentSettingsDrawer.tsx', {
      '@/components/ui/Toast': { useToast: () => ({ showToast: () => {} }) },
    });

    render(React.createElement(AgentSettingsDrawer, {
      open: true,
      onClose: () => {},
      onModelSaved: () => {},
      characterId: null,
    }));

    const dialog = within(document.body).getByRole('dialog', { name: 'agent.settings.title' });
    const agentsTab = within(dialog).getByRole('tab', { name: 'Agents.md' });
    await user.click(agentsTab);

    const summary = await waitFor(() => {
      const el = dialog.querySelector('details > summary');
      assert.ok(el, 'Expected collapsed details > summary inside AgentSettingsDrawer');
      return el;
    });
    const details = summary.closest('details');
    assert.equal(details.hasAttribute('open'), false, 'details should start collapsed');

    const closeButton = within(dialog).getByRole('button', { name: 'common.close' });
    summary.focus();
    assert.ok(document.activeElement === summary, 'summary should receive focus');

    await user.tab();
    assert.ok(
      document.activeElement === closeButton,
      'Tab from trailing collapsed summary should wrap to the first focusable control in the drawer',
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('Modal focus trap includes extended focusables, filters inert/hidden/disabled fieldset/closed details, and reclaims outside focus on Tab', async () => {
  const user = userEvent.setup({ document });
  const Modal = loadComponent('../src/components/ui/Modal.tsx');

  function Harness() {
    return React.createElement(React.Fragment, null,
      React.createElement('button', { type: 'button' }, 'outside trigger'),
      React.createElement(Modal, { open: true, onClose: () => {}, title: 'Trap Test' },
        React.createElement('button', { type: 'button' }, 'first control'),
        React.createElement('details', null,
          React.createElement('summary', null, 'collapsed summary'),
          React.createElement('button', { type: 'button' }, 'hidden inside closed details'),
        ),
        React.createElement('fieldset', { disabled: true },
          React.createElement('button', { type: 'button' }, 'disabled fieldset button'),
        ),
        React.createElement('div', { inert: true },
          React.createElement('button', { type: 'button' }, 'inert child'),
        ),
        React.createElement('div', { hidden: true },
          React.createElement('button', { type: 'button' }, 'hidden child'),
        ),
        React.createElement('div', { contentEditable: true, suppressContentEditableWarning: true }, 'editable end'),
        React.createElement('div', { contentEditable: false }, 'non-editable'),
      ),
    );
  }

  const view = render(React.createElement(Harness));
  const dialog = within(document.body).getByRole('dialog', { name: 'Trap Test' });
  const firstControl = within(dialog).getByRole('button', { name: 'first control' });
  const editableEnd = within(dialog).getByText('editable end');
  const outsideButton = within(view.container).getByRole('button', { name: 'outside trigger', hidden: true });

  await waitFor(() => assert.ok(document.activeElement === firstControl, 'first control should receive initial focus'));

  // Tab from the trailing contenteditable wraps to first control, skipping disabled/inert/hidden/closed-details controls
  editableEnd.focus();
  await user.tab();
  assert.ok(document.activeElement === firstControl, 'Tab from last focusable should wrap to first control');

  // If focus is somehow outside the active dialog, forward Tab reclaims focus into the dialog
  outsideButton.focus();
  assert.ok(document.activeElement === outsideButton, 'outside button should receive focus before Tab');
  await user.tab();
  assert.ok(document.activeElement === firstControl, 'Forward Tab from outside dialog should reclaim focus to first control');
});

test('Modal applies reference-counted inert and aria-hidden to background siblings and preserves nested suspended stacking', async () => {
  const Modal = loadComponent('../src/components/ui/Modal.tsx');

  const preHidden = document.createElement('div');
  preHidden.setAttribute('aria-hidden', 'true');
  document.body.appendChild(preHidden);

  function NestedHarness({ openFirst, openSecond }) {
    return React.createElement(React.Fragment, null,
      React.createElement('main', null, 'background content'),
      React.createElement(Modal, {
        open: openFirst,
        suspended: openSecond,
        onClose: () => {},
        title: 'Parent Modal',
      }, React.createElement('button', { type: 'button' }, 'parent action')),
      React.createElement(Modal, {
        open: openSecond,
        onClose: () => {},
        title: 'Child Modal',
      }, React.createElement('button', { type: 'button' }, 'child action')),
    );
  }

  try {
    const view = render(React.createElement(NestedHarness, { openFirst: false, openSecond: false }));
    const appContainer = view.container;

    assert.equal(appContainer.hasAttribute('inert'), false);
    assert.equal(appContainer.getAttribute('aria-hidden'), null);

    // Open parent modal
    view.rerender(React.createElement(NestedHarness, { openFirst: true, openSecond: false }));
    await waitFor(() => {
      assert.equal(appContainer.hasAttribute('inert'), true);
      assert.equal(appContainer.getAttribute('aria-hidden'), 'true');
    });

    // Open child modal while suspending parent modal
    view.rerender(React.createElement(NestedHarness, { openFirst: true, openSecond: true }));
    await waitFor(() => {
      assert.equal(appContainer.hasAttribute('inert'), true);
      assert.equal(appContainer.getAttribute('aria-hidden'), 'true');
      const childDialog = within(document.body).getByRole('dialog', { name: 'Child Modal' });
      assert.equal(childDialog.getAttribute('aria-modal'), 'true');
      assert.equal(childDialog.hasAttribute('inert'), false);
    });

    // Close child modal; parent becomes active again and background remains locked
    view.rerender(React.createElement(NestedHarness, { openFirst: true, openSecond: false }));
    await waitFor(() => {
      assert.equal(appContainer.hasAttribute('inert'), true);
      assert.equal(appContainer.getAttribute('aria-hidden'), 'true');
      const parentDialog = within(document.body).getByRole('dialog', { name: 'Parent Modal' });
      assert.equal(parentDialog.getAttribute('aria-modal'), 'true');
      assert.equal(parentDialog.hasAttribute('inert'), false);
    });

    // Close last modal; background attributes are restored, preserving pre-existing aria-hidden
    view.rerender(React.createElement(NestedHarness, { openFirst: false, openSecond: false }));
    await waitFor(() => {
      assert.equal(appContainer.hasAttribute('inert'), false);
      assert.equal(appContainer.getAttribute('aria-hidden'), null);
      assert.equal(preHidden.getAttribute('aria-hidden'), 'true');
      assert.equal(preHidden.hasAttribute('inert'), false);
    });
  } finally {
    preHidden.remove();
  }
});

test('Prompt preset entry editor uses Modal with accessible name, Escape focus restoration, and pending-save guard', async () => {
  const user = userEvent.setup({ document });
  const originalFetch = global.fetch;
  const originalScrollTo = window.scrollTo;
  window.scrollTo = () => {};

  let resolvePendingSave = null;
  const presetPayload = {
    id: 'preset-1',
    name: 'Test Preset',
    description: 'Desc',
    story_plot_strip: false,
    strip_tags: [],
    import_warnings: [],
  };
  const entriesPayload = {
    entries: [
      {
        id: 'entry-1',
        preset_id: 'preset-1',
        name: 'System Entry',
        role: 'system',
        content: 'Hello world',
        is_marker: false,
        marker_key: null,
        is_system_prompt: true,
        injection_position: 0,
        injection_depth: 4,
        injection_order: 100,
        forbid_overrides: false,
        enabled: true,
        sort_order: 1,
      },
    ],
  };

  global.fetch = (url, options = {}) => {
    const href = String(url);
    if (options.method === 'PATCH' && href.includes('/entries/entry-1')) {
      return new Promise(resolve => {
        resolvePendingSave = () => resolve({ ok: true, status: 200, json: async () => ({}) });
      });
    }
    if (href.endsWith('/api/prompt-presets/preset-1')) {
      return Promise.resolve({ ok: true, status: 200, json: async () => presetPayload });
    }
    if (href.endsWith('/api/prompt-presets/preset-1/entries')) {
      return Promise.resolve({ ok: true, status: 200, json: async () => entriesPayload });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
  };

  try {
    const PresetDetailPage = loadComponent('../src/app/settings/prompt-presets/[id]/page.tsx', {
      'next/link': ({ href, children, ...props }) => React.createElement('a', { href, ...props }, children),
      '@/components/ui/Toast': { useToast: () => ({ showToast: () => {} }) },
    });

    const paramsPromise = Promise.resolve({ id: 'preset-1' });
    await act(async () => {
      render(React.createElement(
        React.Suspense,
        { fallback: React.createElement('div', null, 'loading') },
        React.createElement(PresetDetailPage, { params: paramsPromise }),
      ));
    });

    const editButton = await waitFor(() =>
      within(document.body).getByRole('button', { name: 'preset.edit: System Entry' }),
    );
    editButton.focus();
    await user.click(editButton);

    const dialog = within(document.body).getByRole('dialog');
    assert.equal(dialog.getAttribute('aria-modal'), 'true');
    const labelledBy = dialog.getAttribute('aria-labelledby');
    assert.ok(labelledBy, 'Entry editor dialog should have aria-labelledby');
    assert.ok(document.getElementById(labelledBy)?.textContent?.trim(), 'Entry editor heading should be non-empty');

    // Escape closes when idle and restores focus to Edit button
    await user.keyboard('{Escape}');
    await waitFor(() => assert.ok(within(document.body).queryByRole('dialog') === null, 'dialog should close on Escape'));
    assert.ok(document.activeElement === editButton, 'Focus should return to the Edit button on Escape');

    // Re-open and start a save; Escape and backdrop click must not dismiss while pendingAction !== null
    await user.click(editButton);
    const activeDialog = within(document.body).getByRole('dialog');
    const saveButton = within(activeDialog).getByRole('button', { name: 'preset.save' });
    await user.click(saveButton);
    await waitFor(() => assert.equal(saveButton.disabled, true));

    await user.keyboard('{Escape}');
    assert.ok(within(document.body).getByRole('dialog'), 'Escape must not close editor while save is pending');

    const portalOverlay = document.querySelector('[data-modal-portal="true"]');
    assert.ok(portalOverlay);
    fireEvent.click(portalOverlay);
    assert.ok(within(document.body).getByRole('dialog'), 'Backdrop click must not close editor while save is pending');

    // Finish pending save
    resolvePendingSave();
    await waitFor(() => assert.ok(within(document.body).queryByRole('dialog') === null, 'dialog should close after save completes'));
  } finally {
    global.fetch = originalFetch;
    window.scrollTo = originalScrollTo;
  }
});

test('Stacked Modals without suspended keep Tab and Escape on the topmost layer only', async () => {
  const user = userEvent.setup({ document });
  const Modal = loadComponent('../src/components/ui/Modal.tsx');
  const closes = [];

  function Harness({ secondOpen }) {
    return React.createElement(React.Fragment, null,
      React.createElement('button', { type: 'button' }, 'background button'),
      React.createElement(Modal, { open: true, onClose: () => closes.push('first'), title: 'Lower Modal' },
        React.createElement('button', { type: 'button' }, 'lower first'),
        React.createElement('button', { type: 'button' }, 'lower second'),
      ),
      secondOpen && React.createElement(Modal, { open: true, onClose: () => closes.push('second'), title: 'Upper Modal' },
        React.createElement('button', { type: 'button' }, 'upper first'),
        React.createElement('button', { type: 'button' }, 'upper second'),
      ),
    );
  }

  const view = render(React.createElement(Harness, { secondOpen: true }));
  const lowerDialog = view.getByRole('dialog', { name: 'Lower Modal', hidden: true });
  const upperDialog = view.getByRole('dialog', { name: 'Upper Modal' });
  const lowerFirst = within(lowerDialog).getByRole('button', { name: 'lower first' });
  const upperFirst = within(upperDialog).getByRole('button', { name: 'upper first' });
  const upperSecond = within(upperDialog).getByRole('button', { name: 'upper second' });

  await waitFor(() => assert.ok(document.activeElement === upperFirst, 'upper first control should be focused initially'));

  await user.tab();
  assert.ok(document.activeElement === upperSecond, 'Tab from upper first should move to upper second, not lower layer');
  await user.tab();
  assert.ok(document.activeElement === upperFirst, 'Tab from upper second should wrap to upper first');
  await user.tab({ shift: true });
  assert.ok(document.activeElement === upperSecond, 'Shift+Tab from upper first should wrap to upper second');

  // Even if focus somehow lands on the lower dialog, Tab belongs to the topmost layer
  lowerFirst.focus();
  await user.tab();
  assert.ok(document.activeElement === upperFirst, 'Tab must reclaim focus into the topmost dialog');

  // Escape only closes the topmost layer once per press
  await user.keyboard('{Escape}');
  assert.deepEqual(closes, ['second'], 'Escape must only trigger the topmost modal onClose');

  view.rerender(React.createElement(Harness, { secondOpen: false }));
  await user.keyboard('{Escape}');
  assert.deepEqual(closes, ['second', 'first'], 'after upper closes, lower becomes active for Escape');
});

test('Modal background inert leaves toast viewport clickable and exposed to assistive technology', () => {
  const Modal = loadComponent('../src/components/ui/Modal.tsx');
  Module._load = function loadToastWithI18n(request, parent, isMain) {
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: key => key }) };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  let toastModule;
  try {
    const toastPath = require.resolve('../src/components/ui/Toast.tsx');
    delete require.cache[toastPath];
    toastModule = require('../src/components/ui/Toast.tsx');
  } finally {
    Module._load = originalLoad;
  }
  const { ToastProvider: RealToastProvider, useToast: RealUseToast } = toastModule;

  function ShowToastButton() {
    const { showToast } = RealUseToast();
    return React.createElement('button', {
      type: 'button',
      onClick: () => showToast('草稿保存失败，请重试', 'error'),
    }, 'trigger toast');
  }

  render(
    React.createElement(RealToastProvider, null,
      React.createElement(ShowToastButton),
      React.createElement(Modal, { open: true, onClose: () => {}, title: 'Blocking Dialog' },
        React.createElement('button', { type: 'button' }, 'inside modal'),
      ),
    ),
  );

  const originalSetTimeout = global.setTimeout;
  global.setTimeout = () => 0;
  try {
    fireEvent.click(within(document.body).getByRole('button', { name: 'trigger toast', hidden: true }));
  } finally {
    global.setTimeout = originalSetTimeout;
  }

  // 弹窗打开期间：Toast 的 alert 角色对读屏可见（未被 aria-hidden 隐藏），关闭按钮未被 inert 且可点击关闭
  const alertNode = within(document.body).getByRole('alert');
  assert.ok(alertNode.textContent.includes('草稿保存失败，请重试'));
  assert.ok(alertNode.closest('[aria-hidden="true"]') === null, 'toast alert must not sit under an aria-hidden ancestor');

  const toastDismiss = within(alertNode).getByRole('button', { name: 'common.close' });
  let node = toastDismiss;
  while (node && node !== document.body) {
    assert.ok(!node.hasAttribute('inert'), 'toast dismiss button must not be inside an inert subtree');
    node = node.parentElement;
  }
  fireEvent.click(toastDismiss);
  const remainingAlert = within(document.body).getByRole('alert');
  assert.equal(remainingAlert.textContent, '', 'toast dismiss button should still work while modal is open');
  assert.ok(within(remainingAlert).queryByRole('button', { name: 'common.close' }) === null, 'dismissed toast close button should be removed');
  assert.match(remainingAlert.className, /\bsr-only\b/, 'empty persistent alert region should remain sr-only');
});

test('Modal skips an already-mounted persistent toast container marked data-modal-exempt', () => {
  // 模拟 #124 常驻 Toast 视口：在弹窗打开之前就已挂在 document.body 下
  const persistentToast = document.createElement('div');
  persistentToast.setAttribute('data-modal-exempt', 'true');
  persistentToast.innerHTML = '<div role="status" aria-live="polite">ready</div>';
  document.body.appendChild(persistentToast);

  try {
    const Modal = loadComponent('../src/components/ui/Modal.tsx');
    const { unmount } = render(React.createElement(Modal, {
      open: true,
      onClose: () => {},
      title: 'Modal over persistent toast',
    }, React.createElement('button', { type: 'button' }, 'ok')));

    assert.ok(!persistentToast.hasAttribute('inert'), 'persistent toast container must not get inert');
    assert.equal(persistentToast.getAttribute('aria-hidden'), null, 'persistent toast container must not get aria-hidden');
    assert.ok(within(document.body).getByRole('status'), 'status live region inside toast container stays visible to role queries');
    unmount();
    assert.ok(!persistentToast.hasAttribute('inert'), 'persistent toast still not inert after modal closes');
  } finally {
    persistentToast.remove();
  }
});

test('Modal ignores Escape during IME composition (isComposing or keyCode 229)', () => {
  const Modal = loadComponent('../src/components/ui/Modal.tsx');
  let closeCount = 0;
  render(React.createElement(Modal, {
    open: true,
    onClose: () => { closeCount += 1; },
    title: 'IME Test',
  }, React.createElement('input', { type: 'text' })));

  const input = within(document.body).getByRole('textbox');
  fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
  assert.equal(closeCount, 0, 'Escape with isComposing=true must not close modal');

  fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
  assert.equal(closeCount, 0, 'Escape with keyCode=229 must not close modal');

  fireEvent.keyDown(input, { key: 'Escape', isComposing: false, keyCode: 27 });
  assert.equal(closeCount, 1, 'normal Escape should still close modal');
});

test('ResetExtractionModal exposes checkbox semantics, aria-checked state, and sr-only extraction status text', async () => {
  const user = userEvent.setup({ document });
  const ResetExtractionModal = loadComponent('../src/components/chat/ResetExtractionModal.tsx');
  const loadExtractionStatus = async () => [
    { id: 'm1', preview: 'First user message', created_at: '2026-07-10T00:00:00.000Z', extracted: false },
    { id: 'm2', preview: 'Second user message', created_at: '2026-07-10T00:01:00.000Z', extracted: true },
  ];

  render(React.createElement(ResetExtractionModal, {
    open: true,
    conversationId: 'conv-a',
    conversation: { id: 'conv-a', title: 'Test', ignore_memory: false },
    serverUnextractedCount: 1,
    memoryExtractStatus: 'idle',
    onClose() {},
    onSubmit: async () => {},
    onToggleIgnore: async () => {},
    onManualExtract: async () => {},
    loadExtractionStatus,
  }));

  const dialog = within(document.body).getByRole('dialog');
  const checkboxes = await waitFor(() => {
    const items = within(dialog).getAllByRole('checkbox');
    assert.equal(items.length, 2);
    return items;
  });

  // Items are reversed so m2 (extracted) is first and m1 (pending) is second.
  const [extractedRow, pendingRow] = checkboxes;
  assert.equal(extractedRow.getAttribute('type'), 'button');
  assert.equal(extractedRow.getAttribute('aria-checked'), 'false');
  assert.equal(pendingRow.getAttribute('aria-checked'), 'false');

  // Visual checkbox box and status glyph are hidden from assistive technology; sr-only status text is present.
  const extractedHiddenSpans = extractedRow.querySelectorAll('span[aria-hidden="true"]');
  assert.ok(extractedHiddenSpans.length >= 2, 'visual checkbox and status glyph must be aria-hidden');
  assert.equal(extractedRow.querySelector('.sr-only')?.textContent, 'chat.resetStatusExtracted');
  assert.equal(pendingRow.querySelector('.sr-only')?.textContent, 'chat.resetStatusPending');

  // Accessible names include the localized extraction status text.
  assert.ok(within(dialog).getByRole('checkbox', { name: /Second user message.*chat\.resetStatusExtracted/ }));
  assert.ok(within(dialog).getByRole('checkbox', { name: /First user message.*chat\.resetStatusPending/ }));

  await user.click(extractedRow);
  assert.equal(extractedRow.getAttribute('aria-checked'), 'true');
  assert.equal(pendingRow.getAttribute('aria-checked'), 'false');

  await user.click(extractedRow);
  assert.equal(extractedRow.getAttribute('aria-checked'), 'false');
});
