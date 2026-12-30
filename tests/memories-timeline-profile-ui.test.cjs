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
const { cleanup, fireEvent, render, waitFor } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;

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

function loadComponent(relativePath, extraMocks = {}) {
  const translate = key => key;
  const showToast = () => {};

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
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(extraMocks, request)) {
      return extraMocks[request];
    }
    if (request === 'next/link') {
      return {
        __esModule: true,
        default: ({ children, href, ...props }) => React.createElement('a', { href, ...props }, children),
      };
    }
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: translate }) };
    }
    if (request === '@/components/ui/Toast') {
      return { useToast: () => ({ showToast }) };
    }
    if (request === '@/components/ui/icons') {
      return new Proxy({}, {
        get: () => ({ className }) => React.createElement('span', { className, 'aria-hidden': 'true' }),
      });
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const absolutePath = path.join(root, relativePath);
    delete require.cache[require.resolve(absolutePath)];
    return require(absolutePath).default;
  } finally {
    Module._resolveFilename = originalResolveFilename;
    Module._load = originalLoad;
    delete require.extensions['.ts'];
    delete require.extensions['.tsx'];
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test.afterEach(() => {
  cleanup();
  delete global.fetch;
  window.history.replaceState(null, '', '/memories');
});

test.after(async () => {
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('/memories respects ?view=timeline and ?view=profile on load and updates URL on switch', async () => {
  window.history.replaceState(null, '', '/memories?view=timeline');
  global.fetch = async url => {
    if (String(url).startsWith('/api/characters')) {
      return jsonResponse([{ id: 'char-1', name: 'Luna' }]);
    }
    return jsonResponse({});
  };

  const MemoriesPage = loadComponent('src/app/memories/page.tsx', {
    '@/components/memories/MemoryList': { __esModule: true, default: () => React.createElement('div', { 'data-testid': 'view-memories' }) },
    '@/components/memories/WorksCatalogPanel': { __esModule: true, default: () => React.createElement('div', { 'data-testid': 'view-works' }) },
    '@/components/memories/RelationshipTimelineView': { __esModule: true, default: () => React.createElement('div', { 'data-testid': 'view-timeline' }) },
    '@/components/memories/RelationshipProfileView': { __esModule: true, default: () => React.createElement('div', { 'data-testid': 'view-profile' }) },
  });

  const view = render(React.createElement(MemoriesPage));
  await view.findByTestId('view-timeline');
  assert.equal(new URLSearchParams(window.location.search).get('view'), 'timeline');

  fireEvent.click(view.getByRole('button', { name: 'works.viewProfile' }));
  await view.findByTestId('view-profile');
  assert.equal(new URLSearchParams(window.location.search).get('view'), 'profile');

  fireEvent.click(view.getByRole('button', { name: 'works.viewMemories' }));
  await view.findByTestId('view-memories');
  assert.equal(new URLSearchParams(window.location.search).get('view'), null);
});

test('MemoryCard renders memory_kind and emotional_weight badges in read mode', () => {
  const MemoryCard = loadComponent('src/components/memories/MemoryCard.tsx');
  const view = render(React.createElement(MemoryCard, {
    memory: {
      id: 'm-1',
      character_id: 'char-1',
      category: '情感与关系',
      content: '一起在海边看日落',
      confidence: 0.9,
      tags: ['海边'],
      source_msg_ids: ['msg-1'],
      memory_kind: 'relationship_event',
      importance: 0.8,
      emotional_weight: 0.85,
      status: 'active',
      pinned: false,
      last_used_at: null,
      usage_count: 1,
      metadata: {},
      created_at: '2026-06-10T10:00:00.000Z',
      updated_at: '2026-06-10T10:00:00.000Z',
    },
    onUpdate: async () => {},
    onDelete: async () => {},
  }));

  const kindBadge = view.container.querySelector('[data-memory-kind="relationship_event"]');
  const weightBadge = view.container.querySelector('[data-emotional-weight="0.85"]');
  assert.ok(kindBadge, 'memory_kind badge should render in read mode');
  assert.ok(weightBadge, 'emotional_weight badge should render in read mode');
});

test('RelationshipTimelineView displays grouped entries, promise tracker, resolve action, and lazy source drawer', async () => {
  const fetchCalls = [];
  let promiseResolved = false;

  global.fetch = async (url, init) => {
    const urlStr = String(url);
    fetchCalls.push({ url: urlStr, method: init?.method ?? 'GET' });

    if (urlStr.startsWith('/api/memories/mem-promise') && init?.method === 'PUT') {
      promiseResolved = true;
      return jsonResponse({ id: 'mem-promise', status: 'archived' });
    }
    if (urlStr.startsWith('/api/memories/mem-promise?character_id=char-1&include_sources=1')) {
      return jsonResponse({
        id: 'mem-promise',
        character_id: 'char-1',
        sources: {
          messages: [
            {
              id: 'msg-10',
              conversation_id: 'conv-1',
              role: 'assistant',
              excerpt: '我答应你下周带手作饼干过来。',
              created_at: '2026-06-10T12:00:00.000Z',
            },
          ],
        },
      });
    }
    if (urlStr.includes('memory_kind=character_promise%2Copen_thread')) {
      return jsonResponse({
        memories: promiseResolved ? [] : [
          {
            id: 'mem-promise',
            character_id: 'char-1',
            category: '情感与关系',
            content: '答应下周带手作饼干',
            confidence: 0.9,
            tags: [],
            source_msg_ids: ['msg-10'],
            memory_kind: 'character_promise',
            importance: 0.8,
            emotional_weight: 0.75,
            status: 'active',
            pinned: false,
            last_used_at: null,
            usage_count: 0,
            metadata: {},
            created_at: '2026-06-10T12:00:00.000Z',
            updated_at: '2026-06-10T12:00:00.000Z',
          },
        ],
        total: promiseResolved ? 0 : 1,
        hasMore: false,
      });
    }
    if (urlStr.startsWith('/api/memory-profile?')) {
      return jsonResponse({
        profile: {
          character_id: 'char-1',
          profile_name: 'Default',
          relationship_state: 'Close',
          recent_story_state: 'Baking cookies',
          emotional_baseline: 'Warm',
          open_threads: ['去海边看星星'],
          user_profile_summary: '',
          pinned_summary: '',
          updated_at: '2026-06-10T12:00:00.000Z',
        },
        versions: [],
        tasks: [],
      });
    }
    return jsonResponse({
      memories: [
        {
          id: 'mem-promise',
          character_id: 'char-1',
          category: '情感与关系',
          content: '答应下周带手作饼干',
          confidence: 0.9,
          tags: ['约定'],
          source_msg_ids: ['msg-10'],
          memory_kind: 'character_promise',
          importance: 0.8,
          emotional_weight: 0.75,
          status: 'active',
          pinned: false,
          last_used_at: null,
          usage_count: 0,
          metadata: {},
          created_at: '2026-06-10T12:00:00.000Z',
          updated_at: '2026-06-10T12:00:00.000Z',
        },
      ],
      total: 1,
      hasMore: false,
    });
  };

  const RelationshipTimelineView = loadComponent('src/components/memories/RelationshipTimelineView.tsx');
  const view = render(React.createElement(RelationshipTimelineView, { characterId: 'char-1' }));

  await view.findByText('去海边看星星');
  assert.ok(view.getAllByText('答应下周带手作饼干').length >= 1);
  // Source excerpt endpoint must not be fetched until user clicks the citation trigger
  assert.equal(fetchCalls.some(c => c.url.includes('include_sources=1')), false);

  const sourceButtons = view.getAllByRole('button', { name: /timeline\.viewSources/ });
  fireEvent.click(sourceButtons[0]);

  await view.findByText('我答应你下周带手作饼干过来。');
  assert.equal(fetchCalls.some(c => c.url.includes('include_sources=1')), true);

  fireEvent.click(view.getByRole('button', { name: 'timeline.closeDrawer' }));
  fireEvent.click(view.getByRole('button', { name: 'timeline.markArchived' }));

  await waitFor(() => {
    assert.equal(promiseResolved, true);
  });
});

test('RelationshipProfileView renders snapshots, side-by-side field diffs, and refreshes on rollback', async () => {
  let rolledBack = false;

  global.fetch = async (url, init) => {
    const urlStr = String(url);
    if (urlStr === '/api/memory-profile' && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      if (body.action === 'rollback') rolledBack = true;
      return jsonResponse({ ok: true });
    }
    if (urlStr.startsWith('/api/memory-profile?character_id=char-1')) {
      return jsonResponse({
        profile: {
          character_id: 'char-1',
          profile_name: rolledBack ? 'V1' : 'Current',
          relationship_state: rolledBack ? '初识朋友' : '亲密伴侣',
          recent_story_state: '一起看电影',
          emotional_baseline: '温柔依恋',
          open_threads: ['周末去野餐'],
          user_profile_summary: '喜欢咖啡',
          pinned_summary: '纪念日 6/10',
          updated_at: '2026-06-10T12:00:00.000Z',
        },
        versions: [
          {
            id: 101,
            version_number: 1,
            reason: 'auto_update',
            created_at: '2026-06-01T10:00:00.000Z',
            snapshot: {
              character_id: 'char-1',
              profile_name: 'V1',
              relationship_state: '初识朋友',
              recent_story_state: '一起看电影',
              emotional_baseline: '礼貌好奇',
              open_threads: ['借书'],
              user_profile_summary: '喜欢咖啡',
              pinned_summary: '',
              updated_at: '2026-06-01T10:00:00.000Z',
            },
          },
        ],
        tasks: [],
      });
    }
    return jsonResponse({});
  };

  const RelationshipProfileView = loadComponent('src/components/memories/RelationshipProfileView.tsx');
  const view = render(React.createElement(RelationshipProfileView, { characterId: 'char-1' }));

  await view.findByText('profileView.compareTitle');
  const relDiff = view.container.querySelector('[data-diff-field="relationship_state"]');
  assert.ok(relDiff);
  assert.equal(relDiff.getAttribute('data-diff-status'), 'changed');

  const pinnedDiff = view.container.querySelector('[data-diff-field="pinned_summary"]');
  assert.ok(pinnedDiff);
  assert.equal(pinnedDiff.getAttribute('data-diff-status'), 'added');

  fireEvent.click(view.getByRole('button', { name: 'profileView.rollbackToSelected' }));
  await waitFor(() => {
    assert.equal(rolledBack, true);
  });
});
