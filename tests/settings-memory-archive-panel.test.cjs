const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const React = require('react');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

const originalResolve = Module._resolveFilename;
const originalFetch = global.fetch;
const previousTs = require.extensions['.ts'];
const previousTsx = require.extensions['.tsx'];
require('./helpers/register-ts-loader.cjs').registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
const { act, cleanup, fireEvent, render } = require('@testing-library/react');

const { MemoryArchivePanel } = require('../src/components/settings/memory/MemoryArchivePanel.tsx');
const { useMemoryArchivePanel } = require('../src/hooks/settings/useMemoryArchivePanel.ts');

const TEMPLATE_KEYS = {
  'settings.memoryArchiveShownCount': 'shown:{shown}/{total}',
  'settings.memoryArchivePlanResult': 'plan:{count}',
  'settings.memoryArchiveBatchCovered': 'covered:{count}',
};
const t = key => TEMPLATE_KEYS[key] ?? key;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeArchiveMemory(id, category = '重要事件', overrides = {}) {
  return {
    id,
    category,
    content: `Archive memory ${id}`,
    status: 'active',
    pinned: false,
    updated_at: '2026-10-12T00:00:00.000Z',
    ...overrides,
  };
}

function makeArchiveStub(overrides = {}) {
  return {
    memoryArchiveMemories: [],
    selectedMemoryArchiveIds: [],
    memoryArchiveSummary: '',
    memoryArchiveBatches: [],
    selectedMemoryArchiveBatchId: '',
    memoryArchivePlan: null,
    memoryArchiveBatchDetail: null,
    memoryArchiveLoading: false,
    memoryArchiveListLoading: false,
    memoryArchiveHasMore: false,
    memoryArchiveTotal: 0,
    memoryArchiveOffset: 0,
    memoryArchiveError: null,
    setMemoryArchiveSummary: () => {},
    selectMemoryArchiveIds: () => {},
    clearMemoryArchiveSelection: () => {},
    setSelectedMemoryArchiveBatchId: () => {},
    resetArchiveForCharacterChange: () => {},
    loadMemoryArchiveMemories: async () => {},
    loadMemoryArchiveBatches: async () => {},
    toggleMemoryArchiveSelection: () => {},
    handleMemoryArchivePreview: async () => {},
    handleMemoryArchiveExecute: async () => {},
    handleMemoryArchiveUndo: async () => {},
    loadMemoryArchiveBatchDetail: async () => {},
    ...overrides,
  };
}

test.afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
});

test.after(async () => {
  global.fetch = originalFetch;
  Module._resolveFilename = originalResolve;
  if (previousTs) require.extensions['.ts'] = previousTs; else delete require.extensions['.ts'];
  if (previousTsx) require.extensions['.tsx'] = previousTsx; else delete require.extensions['.tsx'];
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('load-more button requests next offset with append enabled, disables while loading, and hides when no more items', () => {
  const loadMoreCalls = [];
  const memories = [
    makeArchiveMemory('m-1', '重要事件', { pinned: true }),
    makeArchiveMemory('m-2', '共同约定'),
  ];

  const baseArchive = makeArchiveStub({
    memoryArchiveMemories: memories,
    memoryArchiveTotal: 5,
    memoryArchiveOffset: 2,
    memoryArchiveHasMore: true,
    memoryArchiveListLoading: false,
    loadMemoryArchiveMemories: (characterId, options) => {
      loadMoreCalls.push({ characterId, options });
    },
  });

  const view = render(React.createElement(MemoryArchivePanel, {
    t,
    archive: baseArchive,
    memoryManagementCharacterId: 'char-1',
  }));

  assert.match(view.container.textContent, /shown:2\/5/);
  assert.match(view.container.textContent, /重要事件 · settings\.memoryArchivePinned/);

  const loadMoreButton = view.getByRole('button', { name: 'settings.memoryArchiveLoadMore' });
  assert.equal(loadMoreButton.disabled, false);
  assert.equal(loadMoreButton.querySelector('.spinner-sm'), null);

  fireEvent.click(loadMoreButton);
  assert.deepEqual(loadMoreCalls, [
    { characterId: 'char-1', options: { append: true, offset: 2 } },
  ]);

  // While loading, button is disabled, renders spinner, and ignores clicks
  view.rerender(React.createElement(MemoryArchivePanel, {
    t,
    archive: { ...baseArchive, memoryArchiveListLoading: true },
    memoryManagementCharacterId: 'char-1',
  }));
  const loadingButton = view.getByRole('button', { name: 'settings.memoryArchiveLoadMore' });
  assert.equal(loadingButton.disabled, true);
  assert.ok(loadingButton.querySelector('.spinner-sm'));
  fireEvent.click(loadingButton);
  assert.equal(loadMoreCalls.length, 1, 'clicking load-more while loading must not issue another request');

  // When memoryArchiveHasMore is false, button is hidden
  view.rerender(React.createElement(MemoryArchivePanel, {
    t,
    archive: { ...baseArchive, memoryArchiveHasMore: false },
    memoryManagementCharacterId: 'char-1',
  }));
  assert.equal(view.queryByRole('button', { name: 'settings.memoryArchiveLoadMore' }), null);

  // When characterId is empty, button is hidden and choose-character message is shown for empty list
  view.rerender(React.createElement(MemoryArchivePanel, {
    t,
    archive: { ...baseArchive, memoryArchiveMemories: [], memoryArchiveHasMore: true },
    memoryManagementCharacterId: '',
  }));
  assert.equal(view.queryByRole('button', { name: 'settings.memoryArchiveLoadMore' }), null);
  assert.ok(view.getByText('settings.memoryManagementChooseCharacter'));
});

test('archive history renders batches, handles selection, detail view, undo controls, and error/plan notices', () => {
  const events = [];
  const longSummary = 'A'.repeat(65);
  const batches = [
    {
      batch_id: 'batch-1',
      summary_memory_id: 'sum-1',
      summary_content: longSummary,
      covered_count: 3,
      updated_at: '2026-10-12T00:00:00.000Z',
    },
    {
      batch_id: 'batch-2',
      summary_memory_id: null,
      summary_content: '',
      covered_count: 1,
      updated_at: '2026-10-12T01:00:00.000Z',
    },
  ];

  // Empty history state
  const emptyView = render(React.createElement(MemoryArchivePanel, {
    t,
    archive: makeArchiveStub({
      memoryArchiveError: 'Archive backend unavailable',
      memoryArchivePlan: {
        summaryMemory: { id: 's-1', content: 'Plan summary' },
        coveredMemoryUpdates: [{ id: 'm-1', status: 'archived' }, { id: 'm-2', status: 'archived' }],
      },
    }),
    memoryManagementCharacterId: 'char-1',
  }));
  assert.equal(emptyView.getByRole('alert').textContent, 'Archive backend unavailable');
  assert.ok(emptyView.getByText('plan:2'));
  assert.ok(emptyView.getByText('settings.memoryArchiveNoBatches'));
  emptyView.unmount();

  const makeProps = (archiveOverrides = {}, characterId = 'char-1') => ({
    t,
    memoryManagementCharacterId: characterId,
    archive: makeArchiveStub({
      memoryArchiveBatches: batches,
      selectedMemoryArchiveBatchId: '',
      setSelectedMemoryArchiveBatchId: id => events.push(['select_batch', id]),
      loadMemoryArchiveBatchDetail: id => events.push(['load_detail', id]),
      handleMemoryArchiveUndo: () => events.push(['undo']),
      ...archiveOverrides,
    }),
  });

  const view = render(React.createElement(MemoryArchivePanel, makeProps()));

  // Option labels truncate >60 char summaries and fall back to batch_id when empty
  const select = view.getByLabelText('settings.memoryArchiveSelectBatch');
  assert.ok(view.getByRole('option', { name: `${'A'.repeat(60)}... (3)` }));
  assert.ok(view.getByRole('option', { name: 'batch-2 (1)' }));

  // View and Undo buttons are disabled when no batch is selected
  assert.equal(view.getByRole('button', { name: 'settings.memoryArchiveViewBatch' }).disabled, true);
  assert.equal(view.getByRole('button', { name: 'settings.memoryArchiveUndo' }).disabled, true);

  // Changing batch selection updates selected batch id and loads detail
  fireEvent.change(select, { target: { value: 'batch-1' } });
  assert.deepEqual(events, [
    ['select_batch', 'batch-1'],
    ['load_detail', 'batch-1'],
  ]);

  // With a selected batch and loaded detail (including summary and covered memories)
  events.length = 0;
  view.rerender(React.createElement(MemoryArchivePanel, makeProps({
    selectedMemoryArchiveBatchId: 'batch-1',
    memoryArchiveBatchDetail: {
      summary: { id: 'sum-1', content: 'Autumn trip archive summary' },
      covered: [
        { id: 'c-1', category: '重要事件', content: 'Visited the observatory', status: 'archived' },
        { id: 'c-2', category: '共同约定', content: 'Planned stargazing night', status: 'archived' },
      ],
    },
  })));

  assert.ok(view.getByText('Autumn trip archive summary'));
  assert.ok(view.getByText('covered:2'));
  assert.ok(view.getByText('[重要事件]'));
  assert.ok(view.getByText('Visited the observatory'));
  assert.ok(view.getByText('[共同约定]'));
  assert.ok(view.getByText('Planned stargazing night'));

  fireEvent.click(view.getByRole('button', { name: 'settings.memoryArchiveViewBatch' }));
  fireEvent.click(view.getByRole('button', { name: 'settings.memoryArchiveUndo' }));
  assert.deepEqual(events, [
    ['load_detail', 'batch-1'],
    ['undo'],
  ]);

  // Detail with null summary still renders covered rows without summary text, and undo disables while loading
  view.rerender(React.createElement(MemoryArchivePanel, makeProps({
    selectedMemoryArchiveBatchId: 'batch-2',
    memoryArchiveLoading: true,
    memoryArchiveBatchDetail: {
      summary: null,
      covered: [
        { id: 'c-3', category: '生活细节', content: 'Prefers herbal tea', status: 'archived' },
      ],
    },
  })));
  assert.equal(view.queryByText('Autumn trip archive summary'), null);
  assert.ok(view.getByText('covered:1'));
  assert.ok(view.getByText('Prefers herbal tea'));
  assert.equal(view.getByRole('button', { name: 'settings.memoryArchiveUndo' }).disabled, true);
});

test('MemoryArchivePanel wired to useMemoryArchivePanel appends memories on load-more, loads batch details, and undoes a batch', async () => {
  const requests = [];
  const toasts = [];
  let batches = [
    {
      batch_id: 'batch-9',
      summary_memory_id: 'sum-9',
      summary_content: 'Spring arc summary',
      covered_count: 1,
      updated_at: '2026-10-12T00:00:00.000Z',
    },
  ];

  global.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ url: String(url), method, headers: init.headers, body });

    if (method === 'GET' && String(url).startsWith('/api/memories?')) {
      const parsed = new URL(String(url), 'http://localhost');
      const offset = Number(parsed.searchParams.get('offset') || '0');
      if (offset === 0) {
        return jsonResponse({
          memories: [makeArchiveMemory('m-1'), makeArchiveMemory('m-2')],
          total: 3,
          hasMore: true,
          offset: 0,
        });
      }
      return jsonResponse({
        memories: [makeArchiveMemory('m-3')],
        total: 3,
        hasMore: false,
        offset: 2,
      });
    }

    if (method === 'GET' && String(url).startsWith('/api/memory-archive?')) {
      return jsonResponse({ batches });
    }

    if (method === 'POST' && url === '/api/memory-archive') {
      if (body.action === 'batch_details') {
        return jsonResponse({
          ok: true,
          summary: { id: 'sum-9', content: 'Spring arc summary' },
          covered: [{ id: 'm-99', category: '重要事件', content: 'First meeting in April', status: 'archived' }],
        });
      }
      if (body.action === 'undo') {
        batches = [];
        return jsonResponse({ ok: true });
      }
    }

    return jsonResponse({ ok: true });
  };

  let hookRef;
  function Harness() {
    const characterIdRef = React.useRef('char-1');
    const archive = useMemoryArchivePanel({
      characterId: 'char-1',
      memoryManagementCharacterIdRef: characterIdRef,
      loadMemoryIndexStatus: async () => {},
      t,
      showToast: (message, type) => toasts.push({ message, type }),
    });
    hookRef = archive;
    return React.createElement(MemoryArchivePanel, {
      t,
      archive,
      memoryManagementCharacterId: 'char-1',
    });
  }

  const view = render(React.createElement(Harness));

  await act(async () => {
    await hookRef.loadMemoryArchiveMemories('char-1');
    await hookRef.loadMemoryArchiveBatches('char-1');
  });

  assert.ok(view.getByText('Archive memory m-1'));
  assert.ok(view.getByText('Archive memory m-2'));
  assert.equal(view.queryByText('Archive memory m-3'), null);

  // Click load-more to append offset=2
  await act(async () => {
    fireEvent.click(view.getByRole('button', { name: 'settings.memoryArchiveLoadMore' }));
  });

  assert.ok(view.getByText('Archive memory m-1'));
  assert.ok(view.getByText('Archive memory m-2'));
  assert.ok(view.getByText('Archive memory m-3'));
  assert.equal(view.queryByRole('button', { name: 'settings.memoryArchiveLoadMore' }), null);
  assert.ok(requests.some(req => req.method === 'GET' && req.url.includes('offset=2')));

  // View batch details
  await act(async () => {
    fireEvent.click(view.getByRole('button', { name: 'settings.memoryArchiveViewBatch' }));
  });
  assert.ok(view.getByText('First meeting in April'));
  assert.ok(view.getByText('covered:1'));

  // Undo batch
  await act(async () => {
    fireEvent.click(view.getByRole('button', { name: 'settings.memoryArchiveUndo' }));
  });
  const undoReq = requests.find(req => req.method === 'POST' && req.body?.action === 'undo');
  assert.ok(undoReq);
  assert.equal(undoReq.headers['Content-Type'], 'application/json');
  assert.deepEqual(undoReq.body, {
    action: 'undo',
    character_id: 'char-1',
    batch_id: 'batch-9',
  });
  assert.ok(view.getByText('settings.memoryArchiveNoBatches'));
  assert.deepEqual(toasts.at(-1), { message: 'settings.memoryArchiveUndoSuccess', type: 'success' });
});
