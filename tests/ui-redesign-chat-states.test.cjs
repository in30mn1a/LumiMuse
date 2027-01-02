const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const React = require('react');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];
const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
const { cleanup, render } = require('@testing-library/react');
const originalLoad = Module._load;
const t = key => key;

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === '@/lib/i18n-context') return { useTranslation: () => ({ t }) };
  if (request === '@tanstack/react-virtual') return {
    useVirtualizer: () => ({ getVirtualItems: () => [], getTotalSize: () => 0, measureElement() {}, scrollToIndex() {} }),
  };
  if (request === '@/hooks/chat/useChatScrollController') return { usePrependScrollAnchor() {}, useScrollTargetVirtualizer() {} };
  if (request === '@/lib/image-blob-cache') return { warmImageBlobs() {} };
  if (request === './MessageBubble') return { __esModule: true, default: () => null };
  return originalLoad.call(this, request, parent, isMain);
};
let ChatMessageList;
try {
  ChatMessageList = require('../src/components/chat/ChatMessageList.tsx').default;
} finally {
  Module._load = originalLoad;
}

function props({ history, streaming } = {}) {
  return {
    visibleMessages: [],
    showTimestamps: false,
    activeConvId: 'saved-empty-conversation',
    character: { id: 'character', name: 'Example' },
    versionInfoByMessageId: new Map(),
    history: { hasOlderMessages: false, loadingOlderMessages: false, onLoadOlder() {}, ...history },
    streaming: {
      isStreamingHere: false,
      hiddenMessageId: null,
      streamingTargetId: null,
      streamingInsertAfterUserId: null,
      ...streaming,
    },
    scroll: {
      messagesEndRef: { current: null },
      topSentinelRef: { current: null },
      scrollContainerRef: { current: null },
      highlightedId: null,
      activeScrollTargetId: null,
      searchHighlight: null,
    },
    actions: { onEdit() {}, onDelete() {}, onRegenerate() {}, onRegenerateFromHere() {}, onSwitchVersion() {} },
    images: {
      generatingImageMessageIds: new Set(),
      onGenerateImage() {}, onDeleteImage() {}, onEditImagePrompt() {}, onSetPrimaryImage() {},
    },
  };
}

test.afterEach(cleanup);
test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('saved empty conversation transitions from loading to a genuine empty state', () => {
  const view = render(React.createElement(ChatMessageList, props({ history: { loadingThread: true } })));
  assert.ok(view.getByRole('status', { name: 'common.loading' }));
  assert.equal(view.queryByText('chat.emptyConversation'), null);
  view.rerender(React.createElement(ChatMessageList, props({ history: { loadingThread: false } })));
  assert.equal(view.queryByRole('status'), null);
  assert.ok(view.getByText('chat.emptyConversation'));
});

test('failed loading does not masquerade as either loading or an empty conversation', () => {
  const view = render(React.createElement(ChatMessageList, props({ history: { loadingThread: false, loadFailed: true } })));
  assert.equal(view.queryByRole('status'), null);
  assert.equal(view.queryByText('chat.emptyConversation'), null);
});

test('a stream in an empty conversation never displays an empty-state hint', () => {
  const view = render(React.createElement(ChatMessageList, props({ streaming: { isStreamingHere: true } })));
  assert.equal(view.queryByText('chat.emptyConversation'), null);
  assert.equal(view.queryByRole('status'), null);
});
