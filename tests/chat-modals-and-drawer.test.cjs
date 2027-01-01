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

const DEFAULT_TRANSLATIONS = {
  'chat.characterMemoriesTitle': '{name} Memories',
};

function loadModule(modulePath, extraMocks = {}) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(extraMocks, request)) {
      const mock = extraMocks[request];
      return typeof mock === 'function' ? mock(() => originalLoad.call(this, request, parent, isMain)) : mock;
    }
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: key => DEFAULT_TRANSLATIONS[key] ?? key }) };
    }
    if (request === '@/components/ui/icons') {
      return new Proxy({}, { get: () => icon });
    }
    if (request === 'next/dynamic') {
      return () => function DynamicFallback() { return null; };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve(modulePath);
    delete require.cache[resolved];
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

function makeConversation(id, title, updatedAt = '2026-07-10T12:00:00.000Z') {
  return {
    id,
    character_id: 'char-1',
    title,
    created_at: updatedAt,
    updated_at: updatedAt,
  };
}

test.afterEach(() => {
  cleanup();
});

test.after(async () => {
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
  await cleanupReactDomTestEnvironment(restoreDom);
});

// ---------------------------------------------------------------------------
// ConversationDrawer (src/components/chat/ConversationListPanels.tsx)
// ---------------------------------------------------------------------------

test('ConversationDrawer handles Enter selection, Space drag delegation, clicks, and onNewChat closing', async () => {
  const { ConversationDrawer } = loadModule('../src/components/chat/ConversationListPanels.tsx');
  const user = userEvent.setup({ document });
  const conversations = [
    makeConversation('conv-1', 'Morning Chat'),
    makeConversation('conv-2', 'Evening Chat'),
  ];
  const selected = [];
  let newChatCalls = 0;
  let closeCalls = 0;

  render(React.createElement(ConversationDrawer, {
    open: true,
    conversations,
    activeConvId: 'conv-1',
    onSelect: id => selected.push(id),
    onNewChat: () => { newChatCalls += 1; },
    onReorder: () => {},
    onClose: () => { closeCalls += 1; },
  }));

  const dialog = within(document.body).getByRole('dialog', { name: 'chat.quickResume' });
  await waitFor(() => assert.ok(dialog.contains(document.activeElement)));
  const firstCard = within(dialog).getByRole('button', { name: /Morning Chat/ });
  const secondCard = within(dialog).getByRole('button', { name: /Evening Chat/ });

  // Enter selects the conversation and closes the drawer without starting keyboard drag.
  firstCard.focus();
  await user.keyboard('{Enter}');
  assert.deepEqual(selected, ['conv-1']);
  assert.equal(closeCalls, 1);
  assert.notEqual(firstCard.getAttribute('aria-pressed'), 'true');

  // Space starts and ends keyboard drag via dnd-kit without selecting or closing.
  secondCard.focus();
  await user.keyboard(' ');
  await waitFor(() => assert.equal(secondCard.getAttribute('aria-pressed'), 'true'));
  await user.keyboard(' ');
  await waitFor(() => assert.notEqual(secondCard.getAttribute('aria-pressed'), 'true'));
  assert.deepEqual(selected, ['conv-1']);
  assert.equal(closeCalls, 1);

  // Clicking a conversation item selects it and closes the drawer.
  await user.click(secondCard);
  assert.deepEqual(selected, ['conv-1', 'conv-2']);
  assert.equal(closeCalls, 2);

  // Clicking New Chat invokes both onNewChat and onClose.
  const newChatButton = within(dialog).getByRole('button', { name: 'chat.newChat' });
  await user.click(newChatButton);
  assert.equal(newChatCalls, 1);
  assert.equal(closeCalls, 3);

  // Clicking the drawer close button invokes onClose.
  const closeButton = within(dialog).getByRole('button', { name: 'chat.closeDrawer' });
  await user.click(closeButton);
  assert.equal(closeCalls, 4);
});

test('ConversationDrawer renders empty state and omits new chat button when onNewChat is absent', () => {
  const { ConversationDrawer } = loadModule('../src/components/chat/ConversationListPanels.tsx');

  render(React.createElement(ConversationDrawer, {
    open: true,
    conversations: [],
    activeConvId: null,
    onSelect: () => {},
    onClose: () => {},
  }));

  const dialog = within(document.body).getByRole('dialog', { name: 'chat.quickResume' });
  assert.ok(within(dialog).getByText('chat.noConversationBody'));
  assert.ok(within(dialog).queryByRole('button', { name: 'chat.newChat' }) === null);
});

test('ConversationDrawer handleDragEnd reorders with previousIds and enforces reorderPending and no-op guards', async () => {
  let capturedOnDragEnd = null;
  const { ConversationDrawer } = loadModule('../src/components/chat/ConversationListPanels.tsx', {
    '@dnd-kit/core': loadReal => {
      const real = loadReal();
      return {
        ...real,
        DndContext(props) {
          capturedOnDragEnd = props.onDragEnd;
          return React.createElement(real.DndContext, props);
        },
      };
    },
  });

  const user = userEvent.setup({ document });
  const conversations = [
    makeConversation('conv-1', 'First'),
    makeConversation('conv-2', 'Second'),
    makeConversation('conv-3', 'Third'),
  ];
  const reorders = [];

  const view = render(React.createElement(ConversationDrawer, {
    open: true,
    conversations,
    activeConvId: 'conv-1',
    onSelect: () => {},
    onReorder: (orderedIds, previousIds) => reorders.push({ orderedIds, previousIds }),
    reorderPending: false,
    onClose: () => {},
  }));

  assert.equal(typeof capturedOnDragEnd, 'function');

  // Valid drag reorder passes new order and previousIds for rollback.
  act(() => {
    capturedOnDragEnd({ active: { id: 'conv-1' }, over: { id: 'conv-3' } });
  });
  assert.deepEqual(reorders, [
    {
      orderedIds: ['conv-2', 'conv-3', 'conv-1'],
      previousIds: ['conv-1', 'conv-2', 'conv-3'],
    },
  ]);

  // No-op drag events (!over, same id, unknown id) do not call onReorder.
  act(() => {
    capturedOnDragEnd({ active: { id: 'conv-1' }, over: null });
    capturedOnDragEnd({ active: { id: 'conv-2' }, over: { id: 'conv-2' } });
    capturedOnDragEnd({ active: { id: 'missing' }, over: { id: 'conv-2' } });
  });
  assert.equal(reorders.length, 1);

  // When reorderPending is true, handleDragEnd is blocked and Space does not start keyboard drag.
  view.rerender(React.createElement(ConversationDrawer, {
    open: true,
    conversations,
    activeConvId: 'conv-1',
    onSelect: () => {},
    onReorder: (orderedIds, previousIds) => reorders.push({ orderedIds, previousIds }),
    reorderPending: true,
    onClose: () => {},
  }));

  act(() => {
    capturedOnDragEnd({ active: { id: 'conv-1' }, over: { id: 'conv-2' } });
  });
  assert.equal(reorders.length, 1, 'reorderPending should block concurrent handleDragEnd calls');

  const dialog = within(document.body).getByRole('dialog', { name: 'chat.quickResume' });
  const firstCard = within(dialog).getByRole('button', { name: /First/ });
  firstCard.focus();
  await user.keyboard(' ');
  assert.notEqual(firstCard.getAttribute('aria-pressed'), 'true', 'reorderPending should disable sortable drag');
});

test('ConversationDrawer displays totalConversations count and triggers onLoadMore via button click and scroll near bottom', async () => {
  const { ConversationDrawer } = loadModule('../src/components/chat/ConversationListPanels.tsx');
  const user = userEvent.setup({ document });
  const conversations = [
    makeConversation('conv-1', 'First'),
    makeConversation('conv-2', 'Second'),
  ];
  let loadMoreCalls = 0;

  const view = render(React.createElement(ConversationDrawer, {
    open: true,
    conversations,
    totalConversations: 45,
    hasMore: true,
    loadingMore: false,
    onLoadMore: () => { loadMoreCalls += 1; },
    activeConvId: 'conv-1',
    onSelect: () => {},
    onClose: () => {},
  }));

  const dialog = within(document.body).getByRole('dialog', { name: 'chat.quickResume' });
  assert.ok(within(dialog).getByText('(45)'), 'header badge should display true totalConversations count');

  const loadMoreBtn = within(dialog).getByRole('button', { name: 'chat.loadMoreConversations' });
  assert.equal(loadMoreBtn.disabled, false);
  await user.click(loadMoreBtn);
  assert.equal(loadMoreCalls, 1);

  // Scroll near bottom triggers onLoadMore
  const scrollContainer = loadMoreBtn.closest('.overflow-y-auto');
  assert.ok(scrollContainer, 'drawer list container should be scrollable');
  Object.defineProperty(scrollContainer, 'scrollHeight', { value: 1000, configurable: true });
  Object.defineProperty(scrollContainer, 'clientHeight', { value: 400, configurable: true });
  Object.defineProperty(scrollContainer, 'scrollTop', { value: 550, configurable: true });
  fireEvent.scroll(scrollContainer);
  assert.equal(loadMoreCalls, 2);

  // While loadingMore is true, button is disabled and scroll does not double-trigger
  view.rerender(React.createElement(ConversationDrawer, {
    open: true,
    conversations,
    totalConversations: 45,
    hasMore: true,
    loadingMore: true,
    onLoadMore: () => { loadMoreCalls += 1; },
    activeConvId: 'conv-1',
    onSelect: () => {},
    onClose: () => {},
  }));
  const loadingBtn = within(dialog).getByRole('button', { name: 'chat.loadingMoreConversations' });
  assert.equal(loadingBtn.disabled, true);
  fireEvent.scroll(scrollContainer);
  assert.equal(loadMoreCalls, 2);

  // When hasMore is false, Load More button is hidden
  view.rerender(React.createElement(ConversationDrawer, {
    open: true,
    conversations,
    totalConversations: 2,
    hasMore: false,
    loadingMore: false,
    onLoadMore: () => { loadMoreCalls += 1; },
    activeConvId: 'conv-1',
    onSelect: () => {},
    onClose: () => {},
  }));
  assert.equal(within(dialog).queryByRole('button', { name: 'chat.loadMoreConversations' }), null);
});

// ---------------------------------------------------------------------------
// RenameConvModal (src/components/chat/RenameConvModal.tsx)
// ---------------------------------------------------------------------------

test('RenameConvModal returns null when closed, trims confirmed titles, blocks whitespace-only input, and handles cancel', async () => {
  const RenameConvModal = loadModule('../src/components/chat/RenameConvModal.tsx').default;
  const user = userEvent.setup({ document });
  const confirmed = [];
  let closeCalls = 0;

  const view = render(React.createElement(RenameConvModal, {
    open: false,
    initialValue: 'Initial Title',
    onClose: () => { closeCalls += 1; },
    onConfirm: title => confirmed.push(title),
  }));

  assert.ok(within(document.body).queryByRole('dialog') === null);

  view.rerender(React.createElement(RenameConvModal, {
    open: true,
    initialValue: 'Initial Title',
    onClose: () => { closeCalls += 1; },
    onConfirm: title => confirmed.push(title),
  }));

  const dialog = within(document.body).getByRole('dialog');
  const input = within(dialog).getByPlaceholderText('chat.renamePlaceholder');
  assert.equal(input.value, 'Initial Title');

  // Whitespace-only input is blocked.
  fireEvent.change(input, { target: { value: '    ' } });
  await user.click(within(dialog).getByRole('button', { name: 'chat.renameConfirm' }));
  assert.deepEqual(confirmed, []);

  // Leading and trailing whitespace is trimmed on confirm.
  fireEvent.change(input, { target: { value: '  Renamed Chat  ' } });
  await user.click(within(dialog).getByRole('button', { name: 'chat.renameConfirm' }));
  assert.deepEqual(confirmed, ['Renamed Chat']);

  // Backdrop click is ignored (closeOnBackdrop={false}).
  fireEvent.click(dialog.parentElement);
  assert.equal(closeCalls, 0);

  // Cancel button invokes onClose.
  await user.click(within(dialog).getByRole('button', { name: 'chat.cancel' }));
  assert.equal(closeCalls, 1);
});

// ---------------------------------------------------------------------------
// CharacterMemoriesModal (src/components/chat/CharacterMemoriesModal.tsx)
// ---------------------------------------------------------------------------

test('CharacterMemoriesModal formats title, wires onNestedModalChange to Modal suspended, and closes via button', async () => {
  let latestMemoryListProps = null;
  const CharacterMemoriesModal = loadModule('../src/components/chat/CharacterMemoriesModal.tsx', {
    '@/components/memories/MemoryList': {
      __esModule: true,
      default(props) {
        latestMemoryListProps = props;
        return React.createElement(
          'div',
          { 'data-testid': 'memory-list-stub' },
          React.createElement(
            'button',
            { type: 'button', onClick: () => props.onNestedModalChange?.(true) },
            'open-nested',
          ),
          React.createElement(
            'button',
            { type: 'button', onClick: () => props.onNestedModalChange?.(false) },
            'close-nested',
          ),
        );
      },
    },
  }).default;

  const user = userEvent.setup({ document });
  let closeCalls = 0;

  render(React.createElement(CharacterMemoriesModal, {
    characterId: 'char-42',
    characterName: 'Lumi',
    onClose: () => { closeCalls += 1; },
  }));

  const dialog = within(document.body).getByRole('dialog', { name: 'Lumi Memories' });
  assert.ok(within(dialog).getByText('Lumi Memories'));
  assert.equal(latestMemoryListProps.characterId, 'char-42');
  assert.equal(dialog.getAttribute('aria-modal'), 'true');

  // Opening a nested modal suspends the outer Modal so Escape does not close it.
  await user.click(within(dialog).getByRole('button', { name: 'open-nested' }));
  assert.equal(dialog.getAttribute('aria-hidden'), 'true');
  assert.equal(dialog.getAttribute('aria-modal'), null);

  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(closeCalls, 0, 'Escape should not close CharacterMemoriesModal while suspended');

  // Closing the nested modal (which lives in its own portal outside the inert outer dialog) restores active dialog behavior.
  act(() => {
    latestMemoryListProps.onNestedModalChange(false);
  });
  assert.equal(dialog.getAttribute('aria-hidden'), null);
  assert.equal(dialog.getAttribute('aria-modal'), 'true');

  // Close button invokes onClose.
  await user.click(within(dialog).getByRole('button', { name: 'common.close' }));
  assert.equal(closeCalls, 1);

  // Escape works again after unsuspend.
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(closeCalls, 2);
});

// ---------------------------------------------------------------------------
// ChatModals (src/components/chat/ChatModals.tsx)
// ---------------------------------------------------------------------------

test('ChatModals conditionally mounts dialogs based on open flags, forwards props, and renders children', async () => {
  const { ChatModals } = loadModule('../src/components/chat/ChatModals.tsx');
  const user = userEvent.setup({ document });
  const events = [];
  let capturedResetProps = null;

  function CustomResetExtractionModal(props) {
    capturedResetProps = props;
    return React.createElement(
      'div',
      { role: 'dialog', 'aria-label': 'custom-reset-extraction' },
      React.createElement('button', { type: 'button', onClick: props.onClose }, 'close-reset'),
    );
  }

  const activeConversation = makeConversation('conv-9', 'Active Conversation');
  const loadExtractionStatus = async () => ({ messages: [], unextractedCount: 0 });
  const onSubmitResetExtraction = async () => {};
  const onToggleIgnore = async () => {};
  const onManualExtract = async () => {};

  const baseProps = {
    renameOpen: false,
    renameValue: 'Old Title',
    onCloseRename: () => events.push('close-rename'),
    onConfirmRename: title => events.push(['confirm-rename', title]),
    deleteOpen: false,
    onCloseDelete: () => events.push('close-delete'),
    onConfirmDelete: () => events.push('confirm-delete'),
    duplicateOpen: false,
    onCloseDuplicate: () => events.push('close-duplicate'),
    onConfirmDuplicate: mode => events.push(['confirm-duplicate', mode]),
    resetExtractionOpen: false,
    activeConvId: 'conv-9',
    activeConversation,
    serverUnextractedCount: 7,
    memoryExtractStatus: 'idle',
    onCloseResetExtraction: () => events.push('close-reset'),
    onSubmitResetExtraction,
    onToggleIgnore,
    onManualExtract,
    loadExtractionStatus,
    ResetExtractionModalComponent: CustomResetExtractionModal,
  };

  // Closed state: no dialogs mounted, children still rendered.
  const view = render(
    React.createElement(
      ChatModals,
      baseProps,
      React.createElement('div', { 'data-testid': 'chat-modals-child' }, 'Drawer Slot'),
    ),
  );

  assert.ok(within(document.body).queryByRole('dialog') === null);
  assert.ok(view.getByTestId('chat-modals-child'));
  assert.equal(view.getByTestId('chat-modals-child').textContent, 'Drawer Slot');

  // Rename modal mounts when renameOpen is true.
  view.rerender(React.createElement(ChatModals, { ...baseProps, renameOpen: true }));
  const renameDialog = within(document.body).getByRole('dialog');
  assert.ok(within(renameDialog).getByText('chat.renameTitle'));
  await user.click(within(renameDialog).getByRole('button', { name: 'chat.renameConfirm' }));
  assert.deepEqual(events, [['confirm-rename', 'Old Title']]);

  // Delete modal mounts when deleteOpen is true.
  view.rerender(React.createElement(ChatModals, { ...baseProps, deleteOpen: true }));
  const deleteDialog = within(document.body).getByRole('dialog');
  assert.ok(within(deleteDialog).getByText('chat.deleteTitle'));
  await user.click(within(deleteDialog).getByRole('button', { name: 'chat.deleteAction' }));
  assert.deepEqual(events.at(-1), 'confirm-delete');

  // Duplicate modal mounts when duplicateOpen is true.
  view.rerender(React.createElement(ChatModals, { ...baseProps, duplicateOpen: true }));
  const duplicateDialog = within(document.body).getByRole('dialog', { name: 'chat.duplicateModalTitle' });
  await user.click(within(duplicateDialog).getByRole('button', { name: /chat\.duplicateModeFull/ }));
  assert.deepEqual(events.at(-1), ['confirm-duplicate', 'full']);

  // Custom ResetExtractionModalComponent mounts and receives all forwarded props.
  view.rerender(React.createElement(ChatModals, { ...baseProps, resetExtractionOpen: true }));
  const resetDialog = within(document.body).getByRole('dialog', { name: 'custom-reset-extraction' });
  assert.equal(capturedResetProps.open, true);
  assert.equal(capturedResetProps.conversationId, 'conv-9');
  assert.equal(capturedResetProps.conversation, activeConversation);
  assert.equal(capturedResetProps.serverUnextractedCount, 7);
  assert.equal(capturedResetProps.memoryExtractStatus, 'idle');
  assert.equal(capturedResetProps.onSubmit, onSubmitResetExtraction);
  assert.equal(capturedResetProps.onToggleIgnore, onToggleIgnore);
  assert.equal(capturedResetProps.onManualExtract, onManualExtract);
  assert.equal(capturedResetProps.loadExtractionStatus, loadExtractionStatus);

  await user.click(within(resetDialog).getByRole('button', { name: 'close-reset' }));
  assert.equal(events.at(-1), 'close-reset');
});
