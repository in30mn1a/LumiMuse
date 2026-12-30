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
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 100 });
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 100 });

const { cleanup, fireEvent, render, within } = require('@testing-library/react');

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

function loadComponent(relPath, extraMocks = {}) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(extraMocks, request)) {
      return extraMocks[request];
    }
    if (request === 'react-markdown') {
      return {
        __esModule: true,
        default: ({ children }) => React.createElement('div', null, children),
      };
    }
    if (request === 'remark-gfm') {
      return {
        __esModule: true,
        default: () => {},
      };
    }
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: key => key }) };
    }
    if (request === '@/components/ui/icons') {
      return new Proxy({}, { get: () => icon });
    }
    if (request === '@/components/ui/Modal') {
      return {
        __esModule: true,
        default: ({ open, children }) => (open ? React.createElement('div', { role: 'dialog' }, children) : null),
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve(relPath);
    delete require.cache[resolved];
    return require(relPath);
  } finally {
    Module._load = originalLoad;
  }
}

test.afterEach(() => {
  cleanup();
});

test.after(() => {
  restoreDom();
});

test('MessageBubble renders fork button for user and assistant messages and hides it when streaming/loading/selecting', () => {
  const MessageBubble = loadComponent('../src/components/chat/MessageBubble.tsx').default;
  const forkedIds = [];

  const userMsg = {
    id: 'msg-user-1',
    conversation_id: 'conv-1',
    role: 'user',
    content: 'Hello from user',
    token_count: 5,
    created_at: '2026-07-11T00:00:01.000Z',
    seq: 1,
    metadata: {},
  };
  const assistantMsg = {
    id: 'msg-ai-2',
    conversation_id: 'conv-1',
    role: 'assistant',
    content: 'Hello from AI',
    token_count: 5,
    created_at: '2026-07-11T00:00:02.000Z',
    seq: 2,
    metadata: {},
  };

  const { rerender, getByLabelText, queryByLabelText } = render(
    React.createElement(MessageBubble, {
      message: userMsg,
      characterName: 'Lumi',
      avatarUrl: null,
      onFork: id => forkedIds.push(id),
    }),
  );
  fireEvent.click(getByLabelText('message.forkFromHere'));
  assert.deepEqual(forkedIds, ['msg-user-1']);

  rerender(
    React.createElement(MessageBubble, {
      message: assistantMsg,
      characterName: 'Lumi',
      avatarUrl: null,
      onFork: id => forkedIds.push(id),
    }),
  );
  fireEvent.click(getByLabelText('message.forkFromHere'));
  assert.deepEqual(forkedIds, ['msg-user-1', 'msg-ai-2']);

  // Hidden while streaming, loading, or in selection mode
  for (const flags of [{ isStreaming: true }, { isLoading: true }, { selectionMode: true }]) {
    rerender(
      React.createElement(MessageBubble, {
        message: assistantMsg,
        characterName: 'Lumi',
        avatarUrl: null,
        onFork: id => forkedIds.push(id),
        ...flags,
      }),
    );
    assert.equal(queryByLabelText('message.forkFromHere'), null);
  }
});

test('ConversationDrawer renders collapsible branch tree, missing-parent badge, and selects child branches', () => {
  const { ConversationDrawer } = loadComponent('../src/components/chat/ConversationListPanels.tsx');
  const selected = [];
  let closedCount = 0;

  const conversations = [
    { id: 'root-1', character_id: 'c1', title: 'Main Timeline', ignore_memory: 0, parent_id: null, parent_seq_end: null, created_at: '2026-07-11T00:00:00Z', updated_at: '2026-07-11T00:00:00Z' },
    { id: 'child-1', character_id: 'c1', title: 'Ending A', ignore_memory: 0, parent_id: 'root-1', parent_seq_end: 2, created_at: '2026-07-11T00:01:00Z', updated_at: '2026-07-11T00:01:00Z' },
    { id: 'grandchild-1', character_id: 'c1', title: 'Ending A-2', ignore_memory: 0, parent_id: 'child-1', parent_seq_end: 4, created_at: '2026-07-11T00:02:00Z', updated_at: '2026-07-11T00:02:00Z' },
    { id: 'orphan-1', character_id: 'c1', title: 'Detached Branch', ignore_memory: 0, parent_id: 'missing-parent', parent_seq_end: 1, created_at: '2026-07-11T00:03:00Z', updated_at: '2026-07-11T00:03:00Z' },
  ];

  const { getByText, queryByText, getAllByLabelText } = render(
    React.createElement(ConversationDrawer, {
      open: true,
      conversations,
      activeConvId: 'grandchild-1',
      onSelect: id => selected.push(id),
      onClose: () => { closedCount += 1; },
    }),
  );

  // All nodes visible initially
  assert.ok(getByText('Main Timeline'));
  assert.ok(getByText('Ending A'));
  assert.ok(getByText('Ending A-2'));
  assert.ok(getByText('Detached Branch'));
  assert.ok(getByText('chat.missingParentBadge'));

  // Collapse root-1 hides child-1 and grandchild-1
  const collapseButtons = getAllByLabelText('chat.collapseBranches');
  fireEvent.click(collapseButtons[0]);
  assert.equal(queryByText('Ending A'), null);
  assert.equal(queryByText('Ending A-2'), null);

  // Expand root-1 restores child-1 and grandchild-1
  const expandButtons = getAllByLabelText('chat.expandBranches');
  fireEvent.click(expandButtons[0]);
  assert.ok(getByText('Ending A'));
  assert.ok(getByText('Ending A-2'));

  // Clicking a child selects it and closes drawer
  fireEvent.click(getByText('Ending A'));
  assert.deepEqual(selected, ['child-1']);
  assert.equal(closedCount, 1);
});

test('DeleteConvModal surfaces blocking child titles with jump links and cascade/reparent actions', () => {
  const DeleteConvModal = loadComponent('../src/components/chat/DeleteConvModal.tsx').default;
  const confirmed = [];
  const jumped = [];

  const { getByText, getAllByText } = render(
    React.createElement(DeleteConvModal, {
      open: true,
      onClose: () => {},
      onConfirm: strategy => confirmed.push(strategy),
      onJumpToChild: id => jumped.push(id),
      blockedChildren: [
        { id: 'c1', title: 'Alternate Ending 1' },
        { id: 'c2', title: 'Alternate Ending 2' },
      ],
    }),
  );

  assert.ok(getByText('chat.deleteBlockedTitle'));
  assert.ok(getByText('Alternate Ending 1'));
  assert.ok(getByText('Alternate Ending 2'));

  const jumpButtons = getAllByText('chat.deleteJumpToBranch');
  fireEvent.click(jumpButtons[1]);
  assert.deepEqual(jumped, ['c2']);

  fireEvent.click(getByText('chat.deleteReparentAction'));
  fireEvent.click(getByText('chat.deleteCascadeAction'));
  assert.deepEqual(confirmed, ['reparent', 'cascade']);
});

test('ChatMessageList renders inline branch-point marker at top when inherited history is empty and jumps to parent', () => {
  const ChatMessageList = loadComponent('../src/components/chat/ChatMessageList.tsx').default;
  const jumped = [];
  const scrollContainerRef = { current: null };

  const { getByText, container } = render(
    React.createElement(ChatMessageList, {
      visibleMessages: [],
      onQuickReply: () => {},
      hiddenMessageId: null,
      streamingTargetId: null,
      streamingInsertAfterUserId: null,
      highlightedId: null,
      activeScrollTargetId: null,
      searchHighlight: null,
      isStreamingHere: false,
      hasOlderMessages: false,
      loadingOlderMessages: false,
      showTimestamps: true,
      renderMarkdown: false,
      streamingText: '',
      character: { id: 'c1', name: 'Lumi', avatar_url: null },
      streamingBubble: null,
      versionInfoByMessageId: new Map(),
      messagesEndRef: () => {},
      topSentinelRef: () => {},
      scrollContainerRef,
      onLoadOlder: () => {},
      onEdit: () => {},
      onDelete: () => {},
      onRegenerate: () => {},
      onRegenerateFromHere: () => {},
      onSwitchVersion: () => {},
      onGenerateImage: () => {},
      generatingImageMessageIds: new Set(),
      onDeleteImage: () => {},
      onEditImagePrompt: () => {},
      onSetPrimaryImage: () => {},
      onDeleteWebSearch: () => {},
      branchInfo: {
        parentId: 'parent-1',
        parentTitle: 'Original Story',
        parentExists: true,
        parentSeqEnd: 0,
      },
      onJumpToConversation: id => jumped.push(id),
    }),
  );

  const marker = container.querySelector('[data-branch-marker="true"]');
  assert.ok(marker);
  fireEvent.click(within(marker).getByText('chat.jumpToParent'));
  assert.deepEqual(jumped, ['parent-1']);
});
