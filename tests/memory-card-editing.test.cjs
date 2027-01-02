const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const React = require('react');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

const originalResolve = Module._resolveFilename;
const originalLoad = Module._load;
const previousTs = require.extensions['.ts'];
const previousTsx = require.extensions['.tsx'];
require('./helpers/register-ts-loader.cjs').registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
const { act, cleanup, fireEvent, render } = require('@testing-library/react');
const t = key => key;

let MemoryCard;
Module._load = function(request, ...args) {
  if (request === '@/lib/i18n-context') return { useTranslation: () => ({ t }) };
  return originalLoad.call(this, request, ...args);
};
try {
  MemoryCard = require('../src/components/memories/MemoryCard.tsx').default;
} finally {
  Module._load = originalLoad;
}

const memory = {
  id: 'memory-a', character_id: 'character-a', content: 'Original memory', tags: [],
  category: '重要事件', memory_kind: 'fact', status: 'active', pinned: false,
  importance: 0.5, emotional_weight: 0.2, confidence: 1,
  created_at: '2026-10-12T00:00:00.000Z', updated_at: '2026-10-12T00:00:00.000Z',
};
const baseProps = { memory, onUpdate: async () => {}, onDelete: async () => {} };

test.afterEach(() => cleanup());
test.after(async () => {
  Module._resolveFilename = originalResolve;
  if (previousTs) require.extensions['.ts'] = previousTs; else delete require.extensions['.ts'];
  if (previousTsx) require.extensions['.tsx'] = previousTsx; else delete require.extensions['.tsx'];
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('an edit click at the first DOM commit survives passive mount effects', () => {
  let clicked = false;
  function ClickAtCommit() {
    const host = React.useRef(null);
    React.useLayoutEffect(() => {
      // 父级 layout effect 能观察到子节点，但其首次 passive effect 尚未执行。
      host.current.querySelector('[aria-label="memory.edit"]').click();
      clicked = true;
    }, []);
    return React.createElement('div', { ref: host }, React.createElement(MemoryCard, baseProps));
  }

  const view = render(React.createElement(ClickAtCommit));
  assert.ok(clicked, 'the edit action runs at the first DOM commit');
  const editor = view.container.querySelector('textarea');
  assert.ok(editor, 'mount effects must not undo the edit action');
  fireEvent.change(editor, { target: { value: 'Unsaved user draft' } });
  assert.equal(editor.value, 'Unsaved user draft');
});

test('later initialEditing changes still close and reopen the editor', () => {
  const view = render(React.createElement(MemoryCard, { ...baseProps, initialEditing: true }));
  fireEvent.change(view.container.querySelector('textarea'), { target: { value: 'Unsaved user draft' } });

  view.rerender(React.createElement(MemoryCard, { ...baseProps, initialEditing: false }));
  assert.equal(view.container.querySelector('textarea'), null);
  view.rerender(React.createElement(MemoryCard, { ...baseProps, initialEditing: true }));
  assert.equal(view.container.querySelector('textarea').value, 'Unsaved user draft');
});

test('a memory refresh preserves the same editor and its unsaved draft', () => {
  const view = render(React.createElement(MemoryCard, baseProps));
  fireEvent.click(view.getAllByRole('button', { name: 'memory.edit' })[0]);
  const editor = view.container.querySelector('textarea');
  fireEvent.change(editor, { target: { value: 'Unsaved user draft' } });

  view.rerender(React.createElement(MemoryCard, {
    ...baseProps, memory: { ...memory, content: 'Server revision' },
  }));
  assert.ok(view.container.querySelector('textarea') === editor, 'refresh preserves editor identity');
  assert.equal(editor.value, 'Unsaved user draft');
});

test('selection mode resets the draft from a memory refreshed in the same render', () => {
  const view = render(React.createElement(MemoryCard, { ...baseProps, initialEditing: true }));
  fireEvent.change(view.container.querySelector('textarea'), { target: { value: 'Unsaved user draft' } });
  const revised = {
    ...baseProps, initialEditing: true, memory: { ...memory, content: 'Server revision' },
  };

  view.rerender(React.createElement(MemoryCard, { ...revised, selectMode: true }));
  assert.equal(view.container.querySelector('textarea'), null);
  assert.ok(view.getByRole('checkbox', { name: 'Server revision' }));
  view.rerender(React.createElement(MemoryCard, { ...revised, selectMode: false }));
  assert.equal(view.container.querySelector('textarea').value, 'Server revision');
});

test('handleSave clamps numeric fields, falls back on non-finite values, splits tags on all delimiters, and exits edit mode', async () => {
  const calls = [];
  const view = render(React.createElement(MemoryCard, {
    ...baseProps,
    initialEditing: true,
    onUpdate: async (id, updates) => {
      calls.push({ id, updates });
    },
  }));

  fireEvent.change(view.getByLabelText('memory.category'), { target: { value: '关系动态' } });
  fireEvent.change(view.getByLabelText('memory.kind'), { target: { value: 'relationship_event' } });
  fireEvent.change(view.getByLabelText('memory.status'), { target: { value: 'archived' } });
  fireEvent.change(view.getByLabelText('memory.contentLabel'), { target: { value: 'Updated memory body' } });
  fireEvent.change(view.getByLabelText('memory.tagsLabel'), {
    target: { value: '  #alpha, beta，gamma   #delta,,  ' },
  });
  fireEvent.change(view.getByLabelText('memory.importance'), { target: { value: '-0.25' } });
  fireEvent.change(view.getByLabelText('memory.emotionalWeight'), { target: { value: '1.8' } });
  fireEvent.change(view.getByLabelText('memory.confidence'), { target: { value: '0.65' } });

  await act(async () => {
    fireEvent.click(view.getAllByRole('button', { name: 'memory.save' })[0]);
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    id: 'memory-a',
    updates: {
      content: 'Updated memory body',
      category: '关系动态',
      tags: ['alpha', 'beta', 'gamma', 'delta'],
      memory_kind: 'relationship_event',
      importance: 0,
      emotional_weight: 1,
      confidence: 0.65,
      status: 'archived',
    },
  });
  assert.equal(view.container.querySelector('textarea'), null, 'successful save exits edit mode');

  // Non-finite numeric inputs fall back to original memory values
  // jsdom sanitizes non-finite values on <input type="number"> to "", so switch the
  // DOM input type in the test to feed non-finite strings into React state and parseBoundedNumber.
  fireEvent.click(view.getAllByRole('button', { name: 'memory.edit' })[0]);
  const importanceInput = view.getByLabelText('memory.importance');
  const emotionalWeightInput = view.getByLabelText('memory.emotionalWeight');
  const confidenceInput = view.getByLabelText('memory.confidence');
  importanceInput.type = 'text';
  fireEvent.change(importanceInput, { target: { value: 'NaN' } });
  emotionalWeightInput.type = 'text';
  fireEvent.change(emotionalWeightInput, { target: { value: 'Infinity' } });
  confidenceInput.type = 'text';
  fireEvent.change(confidenceInput, { target: { value: 'not-a-number' } });

  await act(async () => {
    fireEvent.click(view.getAllByRole('button', { name: 'memory.save' })[0]);
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[1].updates.importance, memory.importance);
  assert.equal(calls[1].updates.emotional_weight, memory.emotional_weight);
  assert.equal(calls[1].updates.confidence, memory.confidence);
});

test('handleSave locks buttons while pending and keeps edit mode open on rejection', async () => {
  let rejectSave;
  let saveCalls = 0;
  const view = render(React.createElement(MemoryCard, {
    ...baseProps,
    initialEditing: true,
    onUpdate: () => {
      saveCalls += 1;
      return new Promise((_, reject) => { rejectSave = reject; });
    },
  }));

  fireEvent.change(view.getByLabelText('memory.contentLabel'), { target: { value: 'Draft preserved on error' } });

  const saveButtons = view.getAllByRole('button', { name: 'memory.save' });
  fireEvent.click(saveButtons[0]);

  assert.equal(saveCalls, 1);
  const savingButtons = view.getAllByRole('button', { name: 'memory.saving' });
  assert.equal(savingButtons.length, 2);
  for (const btn of savingButtons) {
    assert.equal(btn.disabled, true);
    assert.equal(btn.getAttribute('aria-busy'), 'true');
  }
  for (const cancelBtn of view.getAllByRole('button', { name: 'memory.cancel' })) {
    assert.equal(cancelBtn.disabled, true);
  }

  // Clicking save while pending is ignored
  fireEvent.click(savingButtons[0]);
  assert.equal(saveCalls, 1);

  await act(async () => {
    rejectSave(new Error('save failed'));
  });

  const editor = view.getByLabelText('memory.contentLabel');
  assert.equal(editor.value, 'Draft preserved on error', 'failed save keeps edit mode and draft');
  for (const btn of view.getAllByRole('button', { name: 'memory.save' })) {
    assert.equal(btn.disabled, false);
    assert.equal(btn.getAttribute('aria-busy'), 'false');
  }
});

test('handleCancel restores the draft from memory and exits edit mode', () => {
  const view = render(React.createElement(MemoryCard, { ...baseProps, initialEditing: true }));

  fireEvent.change(view.getByLabelText('memory.contentLabel'), { target: { value: 'Discarded draft' } });
  fireEvent.change(view.getByLabelText('memory.tagsLabel'), { target: { value: 'temp-tag' } });
  fireEvent.change(view.getByLabelText('memory.importance'), { target: { value: '0.99' } });

  fireEvent.click(view.getAllByRole('button', { name: 'memory.cancel' })[0]);
  assert.equal(view.container.querySelector('textarea'), null, 'cancel exits edit mode');

  fireEvent.click(view.getAllByRole('button', { name: 'memory.edit' })[0]);
  assert.equal(view.getByLabelText('memory.contentLabel').value, memory.content);
  assert.equal(view.getByLabelText('memory.tagsLabel').value, '');
  assert.equal(view.getByLabelText('memory.importance').value, String(memory.importance));
});

test('handlePinToggle toggles pin state, locks buttons while pending, and recovers from errors', async () => {
  const calls = [];
  let settlePin;
  const onUpdate = (id, updates) => {
    calls.push({ id, updates });
    return new Promise((resolve, reject) => { settlePin = { resolve, reject }; });
  };

  const view = render(React.createElement(MemoryCard, { ...baseProps, onUpdate }));

  fireEvent.click(view.getAllByRole('button', { name: 'memory.pin' })[0]);
  assert.deepEqual(calls, [{ id: 'memory-a', updates: { pinned: true } }]);

  const updatingButtons = view.getAllByRole('button', { name: 'memory.updating' });
  assert.equal(updatingButtons.length, 2);
  for (const btn of updatingButtons) {
    assert.equal(btn.disabled, true);
    assert.equal(btn.getAttribute('aria-busy'), 'true');
  }
  for (const btn of view.getAllByRole('button', { name: 'memory.delete' })) {
    assert.equal(btn.disabled, true);
  }
  fireEvent.click(updatingButtons[0]);
  assert.equal(calls.length, 1, 'duplicate pin click while pending is ignored');

  await act(async () => {
    settlePin.reject(new Error('pin failed'));
  });
  for (const btn of view.getAllByRole('button', { name: 'memory.pin' })) {
    assert.equal(btn.disabled, false);
  }

  // Unpin when memory.pinned is already true
  view.rerender(React.createElement(MemoryCard, {
    ...baseProps,
    memory: { ...memory, pinned: true },
    onUpdate,
  }));
  fireEvent.click(view.getAllByRole('button', { name: 'memory.unpin' })[0]);
  assert.deepEqual(calls.at(-1), { id: 'memory-a', updates: { pinned: false } });
  await act(async () => {
    settlePin.resolve();
  });
  for (const btn of view.getAllByRole('button', { name: 'memory.unpin' })) {
    assert.equal(btn.disabled, false);
  }
});

test('handleDelete calls onDelete, locks buttons while pending, and recovers from errors', async () => {
  const deletedIds = [];
  let settleDelete;
  const onDelete = id => {
    deletedIds.push(id);
    return new Promise((resolve, reject) => { settleDelete = { resolve, reject }; });
  };

  const view = render(React.createElement(MemoryCard, { ...baseProps, onDelete }));

  fireEvent.click(view.getAllByRole('button', { name: 'memory.delete' })[0]);
  assert.deepEqual(deletedIds, ['memory-a']);

  const deletingButtons = view.getAllByRole('button', { name: 'memory.deleting' });
  assert.equal(deletingButtons.length, 2);
  for (const btn of deletingButtons) {
    assert.equal(btn.disabled, true);
    assert.equal(btn.getAttribute('aria-busy'), 'true');
  }
  for (const btn of view.getAllByRole('button', { name: 'memory.edit' })) {
    assert.equal(btn.disabled, true);
  }
  fireEvent.click(deletingButtons[0]);
  assert.equal(deletedIds.length, 1, 'duplicate delete click while pending is ignored');

  await act(async () => {
    settleDelete.reject(new Error('delete failed'));
  });
  for (const btn of view.getAllByRole('button', { name: 'memory.delete' })) {
    assert.equal(btn.disabled, false);
    assert.equal(btn.getAttribute('aria-busy'), 'false');
  }

  // Successful delete resolves cleanly
  fireEvent.click(view.getAllByRole('button', { name: 'memory.delete' })[0]);
  assert.deepEqual(deletedIds, ['memory-a', 'memory-a']);
  await act(async () => {
    settleDelete.resolve();
  });
});

