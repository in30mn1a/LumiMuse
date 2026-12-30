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

const { cleanup, fireEvent, render, waitFor } = require('@testing-library/react');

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

const i18n = require('../src/lib/i18n.ts');
const tEn = key => i18n.t(key, 'en');

function withUiMocks(loadFn) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: tEn, locale: 'en' }) };
    }
    if (request === '@/components/ui/icons') {
      return new Proxy({}, { get: () => icon });
    }
    if (request === 'react-markdown') {
      return function MockMarkdown({ children }) {
        return React.createElement('div', null, children);
      };
    }
    if (request === 'remark-gfm') {
      return () => {};
    }
    if (request === '@/components/chat/MessageMarkdown') {
      return function MockMessageMarkdown({ content }) {
        return React.createElement('div', null, content);
      };
    }
    if (request === '@/components/chat/ImageGenCard' || request === '@/components/chat/ReservedChatImage') {
      return () => null;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return loadFn();
  } finally {
    Module._load = originalLoad;
  }
}

function loadFresh(relPath) {
  const resolved = require.resolve(path.join(root, relPath));
  delete require.cache[resolved];
  return withUiMocks(() => require(resolved).default);
}

const MessageBubble = loadFresh('src/components/chat/MessageBubble.tsx');
const TokenBreakdownModal = loadFresh('src/components/chat/TokenBreakdownModal.tsx');
const MemoryList = loadFresh('src/components/memories/MemoryList.tsx');

test.after(() => {
  cleanup();
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
  restoreDom();
});

test.afterEach(() => {
  cleanup();
});

function makeMessage(overrides = {}) {
  return {
    id: 'msg-1',
    conversation_id: 'conv-1',
    role: 'assistant',
    content: 'Of course, I remember you love oolong tea.',
    token_count: 12,
    created_at: '2026-10-01T10:00:00.000Z',
    metadata: {},
    ...overrides,
  };
}

test('RecalledMemoriesDrawer is collapsed by default, expands without network calls, and fires onInspectMemory', () => {
  const fetchCalls = [];
  const origFetch = global.fetch;
  global.fetch = (...args) => {
    fetchCalls.push(args);
    return Promise.reject(new Error('unexpected fetch'));
  };
  try {
    const inspected = [];
    const view = render(React.createElement(MessageBubble, {
      message: makeMessage({
        metadata: {
          last_memory_injection: {
            count: 32,
            tokens: 180,
            mode: 'hybrid',
            used_fallback: true,
            diagnostics: {
              embeddingFailed: '503 unavailable',
              candidateCount: 40,
            },
            items: [
              {
                id: 'mem-oolong',
                snippet: 'User prefers unsweetened osmanthus oolong tea in the evening.',
                category: '偏好习惯',
                layer: 'user_context',
                score: 0.87,
                source: 'local',
                pinned: false,
              },
            ],
          },
        },
      }),
      characterName: 'Mio',
      avatarUrl: null,
      onInspectMemory: id => inspected.push(id),
    }));

    const toggle = view.getByRole('button', { name: /Recalled Memories/i });
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.ok(toggle.textContent.includes('32 recalled'));
    assert.ok(toggle.textContent.includes('Fallback'));
    assert.equal(view.queryByText(/osmanthus oolong/i), null);

    fireEvent.click(toggle);
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.ok(toggle.getAttribute('aria-controls'));
    assert.ok(view.getByText(/Embedding failed: 503 unavailable/i));
    assert.ok(view.getByText(/osmanthus oolong/i));
    assert.ok(view.getByText('User context'));
    assert.ok(view.getByText('Score 0.87'));
    assert.ok(view.getByText('Showing 1 of 32 recalled memories'));
    assert.equal(fetchCalls.length, 0);

    fireEvent.click(view.getByRole('button', { name: /Inspect & edit/i }));
    assert.deepEqual(inspected, ['mem-oolong']);
  } finally {
    global.fetch = origFetch;
  }
});

test('RecalledMemoriesDrawer preserves backward compatibility for historical messages without items and hides on streaming/user/summary', () => {
  // Historical message with only count, tokens, mode
  const historical = render(React.createElement(MessageBubble, {
    message: makeMessage({
      metadata: {
        last_memory_injection: { count: 4, tokens: 120, mode: 'local' },
      },
    }),
    characterName: 'Mio',
    avatarUrl: null,
  }));
  assert.ok(historical.getByText(/Recalled Memories/i));
  assert.ok(historical.getByText(/4 recalled/i));
  assert.equal(historical.queryByRole('button', { name: /Recalled Memories/i }), null);
  cleanup();

  // Streaming assistant bubble hides drawer
  const streaming = render(React.createElement(MessageBubble, {
    message: makeMessage({
      metadata: {
        last_memory_injection: {
          count: 1,
          tokens: 30,
          mode: 'local',
          items: [{ id: 'm1', snippet: 'abc', category: '偏好习惯', layer: 'relevant' }],
        },
      },
    }),
    characterName: 'Mio',
    avatarUrl: null,
    isStreaming: true,
  }));
  assert.equal(streaming.queryByText(/Recalled Memories/i), null);
  cleanup();

  // User message hides drawer
  const userMsg = render(React.createElement(MessageBubble, {
    message: makeMessage({
      role: 'user',
      metadata: {
        last_memory_injection: {
          count: 1,
          tokens: 30,
          mode: 'local',
          items: [{ id: 'm1', snippet: 'abc', category: '偏好习惯', layer: 'relevant' }],
        },
      },
    }),
    characterName: 'Mio',
    avatarUrl: null,
  }));
  assert.equal(userMsg.queryByText(/Recalled Memories/i), null);
});

test('TokenBreakdownModal renders fallback badge and diagnostic hints alongside aggregate summary', () => {
  const view = render(React.createElement(TokenBreakdownModal, {
    open: true,
    onClose: () => {},
    items: [{ labelKey: 'token.memories', tokens: 200, detail: '5 items' }],
    lastMemoryInjection: {
      count: 5,
      tokens: 200,
      mode: 'local',
      used_fallback: true,
      diagnostics: {
        totalRetrievalTimedOut: true,
        embeddingFailed: 'upstream 502',
      },
    },
  }));

  assert.ok(view.getByText(/Last turn: 5 items/i));
  assert.ok(view.getByText('Fallback'));
  assert.ok(view.getByText(/Memory retrieval timed out/i));
  assert.ok(view.getByText(/Embedding failed: upstream 502/i));
});

test('MemoryList focuses target memory for editing when present and shows missing notice when deleted', async () => {
  const origFetch = global.fetch;
  try {
    // Case 1: memory exists
    global.fetch = async (url) => {
      assert.ok(String(url).includes('keyword=mem-live'));
      return new Response(JSON.stringify({
        memories: [{
          id: 'mem-live',
          character_id: 'char-1',
          category: '偏好习惯',
          content: 'Prefers dark roast coffee',
          memory_kind: 'user_preference',
          importance: 0.7,
          emotional_weight: 0.4,
          confidence: 0.9,
          status: 'active',
          pinned: false,
          tags: [],
          usage_count: 1,
          last_used_at: null,
          source_msg_ids: [],
          created_at: '2026-09-01T00:00:00.000Z',
          updated_at: '2026-09-01T00:00:00.000Z',
        }],
        total: 1,
        hasMore: false,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const liveView = render(React.createElement(MemoryList, {
      characterId: 'char-1',
      focusMemoryId: 'mem-live',
    }));

    await waitFor(() => {
      // Editing mode renders the Save button and textarea with the memory content
      assert.ok(liveView.getAllByRole('button', { name: 'Save' }).length > 0);
      assert.ok(liveView.getByDisplayValue('Prefers dark roast coffee'));
    });
    cleanup();

    // Case 2: memory was deleted
    global.fetch = async () => new Response(JSON.stringify({
      memories: [],
      total: 0,
      hasMore: false,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });

    const missingView = render(React.createElement(MemoryList, {
      characterId: 'char-1',
      focusMemoryId: 'mem-deleted',
    }));

    await waitFor(() => {
      assert.ok(missingView.getByText(/This recalled memory no longer exists/i));
      assert.ok(missingView.getByRole('button', { name: /Show all memories/i }));
    });
  } finally {
    global.fetch = origFetch;
  }
});
