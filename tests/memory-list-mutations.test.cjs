const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const React = require('react');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

const originalResolve = Module._resolveFilename;
const originalLoad = Module._load;
const originalFetch = global.fetch;
const previousTs = require.extensions['.ts'];
const previousTsx = require.extensions['.tsx'];
require('./helpers/register-ts-loader.cjs').registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
const { act, cleanup, fireEvent, render, waitFor } = require('@testing-library/react');

const TEMPLATE_KEYS = {
  'memory.selectedCount': 'selected:{count}',
  'memory.batchDeleteConfirm': 'confirm-delete:{count}',
  'memory.pageStatus': 'page:{page}/{totalPages}:{pageSize}',
};
const t = key => TEMPLATE_KEYS[key] ?? key;

let MemoryList;
Module._load = function(request, ...args) {
  if (request === '@/lib/i18n-context') return { useTranslation: () => ({ t }) };
  return originalLoad.call(this, request, ...args);
};
try {
  MemoryList = require('../src/components/memories/MemoryList.tsx').default;
} finally {
  Module._load = originalLoad;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeMemory(id, overrides = {}) {
  return {
    id,
    character_id: 'char-1',
    content: `Memory content ${id}`,
    tags: ['alpha'],
    category: '重要事件',
    memory_kind: 'fact',
    status: 'active',
    pinned: false,
    importance: 0.5,
    emotional_weight: 0.3,
    confidence: 0.9,
    created_at: '2026-10-12T00:00:00.000Z',
    updated_at: '2026-10-12T00:00:00.000Z',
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
  Module._load = originalLoad;
  if (previousTs) require.extensions['.ts'] = previousTs; else delete require.extensions['.ts'];
  if (previousTsx) require.extensions['.tsx'] = previousTsx; else delete require.extensions['.tsx'];
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('batch delete ConfirmModal cancel closes modal without deleting and confirm sends DELETE /api/memories', async () => {
  const requests = [];
  let serverMemories = [makeMemory('m-1'), makeMemory('m-2'), makeMemory('m-3')];

  global.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ url: String(url), method, headers: init.headers, body });
    if (method === 'DELETE' && url === '/api/memories') {
      const deleted = new Set(body.ids);
      serverMemories = serverMemories.filter(item => !deleted.has(item.id));
      return jsonResponse({ ok: true, deleted: body.ids.length });
    }
    return jsonResponse({
      memories: serverMemories,
      total: serverMemories.length,
      hasMore: false,
    });
  };

  const modalStates = [];
  const view = render(React.createElement(MemoryList, {
    characterId: 'char-1',
    onNestedModalChange: open => modalStates.push(open),
  }));

  await view.findByText('Memory content m-1');
  requests.length = 0;

  // Enter select mode and select two memories
  fireEvent.click(view.getByRole('button', { name: 'memory.select' }));
  fireEvent.click(view.getByRole('checkbox', { name: 'Memory content m-1' }));
  fireEvent.click(view.getByRole('checkbox', { name: 'Memory content m-2' }));
  assert.ok(view.getAllByText('selected:2').length > 0);

  // Open ConfirmModal, then cancel it
  fireEvent.click(view.getByRole('button', { name: 'memory.batchDelete' }));
  assert.ok(view.getByText('confirm-delete:2'));
  assert.equal(modalStates.at(-1), true);

  fireEvent.click(view.getByRole('button', { name: 'common.cancel' }));
  await waitFor(() => {
    assert.equal(view.queryByText('confirm-delete:2'), null);
  });
  assert.equal(modalStates.at(-1), false);
  assert.equal(requests.length, 0, 'canceling ConfirmModal must not send DELETE /api/memories');

  // Re-open ConfirmModal and confirm batch deletion
  fireEvent.click(view.getByRole('button', { name: 'memory.batchDelete' }));
  assert.ok(view.getByText('confirm-delete:2'));

  await act(async () => {
    fireEvent.click(view.getByRole('button', { name: 'common.delete' }));
  });

  await waitFor(() => {
    assert.equal(view.queryByText('Memory content m-1'), null);
    assert.equal(view.queryByText('Memory content m-2'), null);
  });
  assert.ok(view.getByText('Memory content m-3'));

  const deleteRequest = requests.find(req => req.method === 'DELETE' && req.url === '/api/memories');
  assert.ok(deleteRequest, 'confirming modal must call DELETE /api/memories');
  assert.equal(deleteRequest.headers['Content-Type'], 'application/json');
  assert.deepEqual(deleteRequest.body, {
    ids: ['m-1', 'm-2'],
    character_id: 'char-1',
  });

  // Select mode exits after successful batch delete
  assert.ok(view.getByRole('button', { name: 'memory.select' }));
});

test('batch deleting the last items on page 2 clamps pagination back to page 1', async () => {
  const requests = [];
  const page1Memories = Array.from({ length: 20 }, (_, i) => makeMemory(`m-${i + 1}`));
  let page2Memories = [makeMemory('m-21'), makeMemory('m-22')];

  global.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ url: String(url), method, headers: init.headers, body });

    if (method === 'DELETE' && url === '/api/memories') {
      const deleted = new Set(body.ids);
      page2Memories = page2Memories.filter(item => !deleted.has(item.id));
      return jsonResponse({ ok: true, deleted: body.ids.length });
    }

    const parsed = new URL(String(url), 'http://localhost');
    const offset = Number(parsed.searchParams.get('offset') || '0');
    const total = page1Memories.length + page2Memories.length;
    if (offset >= 20) {
      return jsonResponse({ memories: page2Memories, total, hasMore: false });
    }
    return jsonResponse({
      memories: page1Memories,
      total,
      hasMore: page2Memories.length > 0,
    });
  };

  const view = render(React.createElement(MemoryList, { characterId: 'char-1' }));
  await view.findByText('Memory content m-1');
  assert.ok(view.getByText('page:1/2:20'));

  // Navigate to page 2
  fireEvent.click(view.getByRole('button', { name: 'memory.nextPage' }));
  await view.findByText('Memory content m-21');
  assert.ok(view.getByText('page:2/2:20'));
  requests.length = 0;

  // Select all items on page 2 and confirm batch delete
  fireEvent.click(view.getByRole('button', { name: 'memory.select' }));
  fireEvent.click(view.getByRole('button', { name: 'memory.selectAll' }));
  fireEvent.click(view.getByRole('button', { name: 'memory.batchDelete' }));

  await act(async () => {
    fireEvent.click(view.getByRole('button', { name: 'common.delete' }));
  });

  await view.findByText('Memory content m-1');
  assert.ok(view.getByText('page:1/1:20'));

  const deleteRequest = requests.find(req => req.method === 'DELETE');
  assert.ok(deleteRequest);
  assert.equal(deleteRequest.headers['Content-Type'], 'application/json');
  assert.deepEqual(deleteRequest.body, {
    ids: ['m-21', 'm-22'],
    character_id: 'char-1',
  });

  const refetchRequest = requests.find(req => req.method === 'GET');
  assert.ok(refetchRequest, 'clamping back to page 1 must trigger a GET for page 1');
  assert.match(refetchRequest.url, /offset=0\b/);
});

test('batch delete shows inline error notice on non-2xx response and preserves select mode', async () => {
  const serverMemories = [makeMemory('m-1'), makeMemory('m-2')];

  global.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    if (method === 'DELETE' && url === '/api/memories') {
      return jsonResponse({ error: 'batch delete failed' }, 500);
    }
    return jsonResponse({
      memories: serverMemories,
      total: serverMemories.length,
      hasMore: false,
    });
  };

  const view = render(React.createElement(MemoryList, { characterId: 'char-1' }));
  await view.findByText('Memory content m-1');

  fireEvent.click(view.getByRole('button', { name: 'memory.select' }));
  fireEvent.click(view.getByRole('checkbox', { name: 'Memory content m-1' }));
  fireEvent.click(view.getByRole('button', { name: 'memory.batchDelete' }));

  await act(async () => {
    fireEvent.click(view.getByRole('button', { name: 'common.delete' }));
  });

  await waitFor(() => {
    assert.ok(view.getAllByText('memory.batchDeleteFailed').length > 0);
  });
  const batchDeleteButton = view.getByRole('button', { name: 'memory.batchDelete' });
  assert.equal(batchDeleteButton.disabled, false);
  assert.ok(view.getByRole('button', { name: 'memory.exitSelect' }));
});

test('handleUpdate sends PUT /api/memories/:id with JSON header on save and surfaces inline error on non-2xx response', async () => {
  const requests = [];
  let failPut = false;
  let serverMemories = [makeMemory('m-1', { content: 'Initial text', tags: ['old'] })];

  global.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ url: String(url), method, headers: init.headers, body });

    if (method === 'PUT' && url === '/api/memories/m-1') {
      if (failPut) {
        return jsonResponse({ error: 'update rejected' }, 500);
      }
      serverMemories = serverMemories.map(item => (
        item.id === 'm-1' ? { ...item, ...body } : item
      ));
      return jsonResponse(serverMemories[0]);
    }

    return jsonResponse({
      memories: serverMemories,
      total: serverMemories.length,
      hasMore: false,
    });
  };

  const view = render(React.createElement(MemoryList, { characterId: 'char-1' }));
  await view.findByText('Initial text');
  requests.length = 0;

  // Enter edit mode on the card and save a successful update
  fireEvent.click(view.getAllByRole('button', { name: 'memory.edit' })[0]);
  fireEvent.change(view.getByLabelText('memory.contentLabel'), { target: { value: 'Updated text' } });
  fireEvent.change(view.getByLabelText('memory.tagsLabel'), { target: { value: '#tag1, tag2' } });

  await act(async () => {
    fireEvent.click(view.getAllByRole('button', { name: 'memory.save' })[0]);
  });

  await view.findByText('Updated text');
  assert.equal(view.container.querySelector('textarea'), null, 'successful update exits edit mode');

  const putRequest = requests.find(req => req.method === 'PUT' && req.url === '/api/memories/m-1');
  assert.ok(putRequest, 'save must call PUT /api/memories/:id');
  assert.equal(putRequest.headers['Content-Type'], 'application/json');
  assert.equal(putRequest.body.character_id, 'char-1');
  assert.equal(putRequest.body.content, 'Updated text');
  assert.deepEqual(putRequest.body.tags, ['tag1', 'tag2']);

  // Now fail PUT and verify inline alert + edit mode stays open
  failPut = true;
  fireEvent.click(view.getAllByRole('button', { name: 'memory.edit' })[0]);
  fireEvent.change(view.getByLabelText('memory.contentLabel'), { target: { value: 'Failed edit draft' } });

  await act(async () => {
    fireEvent.click(view.getAllByRole('button', { name: 'memory.save' })[0]);
  });

  const alert = await view.findByRole('alert');
  assert.equal(alert.textContent, 'common.operationFailed');
  const editor = view.container.querySelector('textarea');
  assert.ok(editor, 'failed update must keep MemoryCard in edit mode');
  assert.equal(editor.value, 'Failed edit draft');
});
