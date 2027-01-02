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

const zh = require(path.join(root, 'src/lib/i18n.ts')).default.zh;
const translation = { t: key => zh[key] ?? key, setLang: () => {} };

Module._load = function load(request, parent, isMain) {
  if (request === '@/lib/i18n-context') {
    return { useTranslation: () => translation };
  }
  if (request === './MessageBubble') {
    return { __esModule: true, default: () => null };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const ChatInput = require(path.join(root, 'src/components/chat/ChatInput.tsx')).default;
const ChatMessageList = require(path.join(root, 'src/components/chat/ChatMessageList.tsx')).default;

test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
  Module._load = originalLoad;
  Module._resolveFilename = originalResolveFilename;
});

function baseListProps(overrides = {}) {
  return {
    visibleMessages: [],
    quickReplies: undefined,
    quickReplyStatus: 'idle',
    quickReplyFailureReason: null,
    canRefreshQuickReplies: false,
    onRefreshQuickReplies: undefined,
    onInsertQuickReply: undefined,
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
    showTimestamps: false,
    renderMarkdown: false,
    streamingText: '',
    character: { id: 'c1', name: '小光', reply_suggestions_enabled: true },
    streamingBubble: null,
    versionInfoByMessageId: new Map(),
    messagesEndRef: React.createRef(),
    topSentinelRef: React.createRef(),
    scrollContainerRef: React.createRef(),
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
    ...overrides,
  };
}

test('clicking suggestion chip text inserts and focuses ChatInput without sending or clearing armed behavior pills; SendIcon sends immediately', () => {
  const sent = [];
  const quickSent = [];
  let removedPill = false;

  function Harness() {
    const inputRef = React.useRef(null);
    return React.createElement(
      'div',
      null,
      React.createElement(ChatMessageList, baseListProps({
        quickReplies: ['一起去海边吧', '晚点再聊'],
        quickReplyStatus: 'ready',
        canRefreshQuickReplies: true,
        onRefreshQuickReplies: () => {},
        onInsertQuickReply: text => inputRef.current?.insertDraft(text),
        onQuickReply: text => quickSent.push(text),
      })),
      React.createElement(ChatInput, {
        ref: inputRef,
        onSend: text => sent.push(text),
        disabled: false,
        armedPill: { id: 'p1', name: '温柔语气', content: '用温柔的语气回复', sort_order: 0, created_at: '', updated_at: '' },
        onOpenPills: () => {},
        onRemovePill: () => { removedPill = true; },
      }),
    );
  }

  const view = render(React.createElement(Harness));
  const group = view.getByRole('group', { name: zh['chat.quickReplies'] });

  // Separate focusable buttons exist for insert, send, and refresh
  const insertBtn = within(group).getByRole('button', { name: '晚点再聊' });
  const sendBtn = within(group).getByRole('button', { name: '直接发送：晚点再聊' });
  const refreshBtn = view.getByRole('button', { name: zh['chat.refreshSuggestions'] });
  assert.notEqual(insertBtn, sendBtn);
  assert.notEqual(insertBtn, refreshBtn);

  // Clicking chip text populates and focuses textarea without sending or clearing armed pill
  fireEvent.click(insertBtn);
  const textarea = view.container.querySelector('textarea');
  assert.equal(textarea.value, '晚点再聊');
  assert.equal(document.activeElement === textarea, true);
  assert.deepEqual(sent, []);
  assert.deepEqual(quickSent, []);
  assert.equal(removedPill, false);
  assert.ok(view.getByText('温柔语气'));

  // Clicking SendIcon sends immediately via onQuickReply
  fireEvent.click(sendBtn);
  assert.deepEqual(quickSent, ['晚点再聊']);

  cleanup();
});

test('ChatMessageList displays visible parse-failure fallback with working refresh button and loading state', () => {
  let refreshes = 0;
  const view = render(React.createElement(ChatMessageList, baseListProps({
    quickReplies: undefined,
    quickReplyStatus: 'error',
    quickReplyFailureReason: 'missing_marker',
    canRefreshQuickReplies: true,
    onRefreshQuickReplies: () => { refreshes += 1; },
  })));

  assert.ok(view.getByText(zh['chat.suggestionsMissingMarker']));
  const refreshBtn = view.getByRole('button', { name: zh['chat.refreshSuggestions'] });
  fireEvent.click(refreshBtn);
  assert.equal(refreshes, 1);

  view.rerender(React.createElement(ChatMessageList, baseListProps({
    quickReplies: undefined,
    quickReplyStatus: 'loading',
    canRefreshQuickReplies: true,
    onRefreshQuickReplies: () => { refreshes += 1; },
  })));
  assert.ok(view.getByText(zh['chat.refreshingSuggestions']));
  assert.equal(view.queryByRole('button', { name: zh['chat.refreshSuggestions'] }), null);

  cleanup();
});
