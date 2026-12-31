const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const React = require('react');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

const originalResolve = Module._resolveFilename;
const previousTs = require.extensions['.ts'];
const previousTsx = require.extensions['.tsx'];
require('./helpers/register-ts-loader.cjs').registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
const { act, cleanup, fireEvent, render, renderHook } = require('@testing-library/react');

const { useMemoryProfilePanel } = require('../src/hooks/settings/useMemoryProfilePanel.ts');
const { MemoryProfilePanel } = require('../src/components/settings/memory/MemoryProfilePanel.tsx');

const originalFetch = global.fetch;
const originalConfirm = window.confirm;

const TEMPLATE_KEYS = {
  'settings.memoryProfileInitFromMemoriesDone': 'done:{count}',
  'settings.memoryProfileDisplayRelationship': 'rel:{value}',
  'settings.memoryProfileDisplayStory': 'story:{value}',
  'settings.memoryProfileDisplayEmotion': 'emotion:{value}',
  'settings.memoryProfileDisplayThreads': 'threads:{value}',
  'settings.memoryProfileDisplayUser': 'user:{value}',
  'settings.memoryProfileDisplayPinned': 'pinned:{value}',
};

const t = key => TEMPLATE_KEYS[key] ?? key;

function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeProfileResponse(overrides = {}) {
  return {
    profile: {
      character_id: 'char-1',
      profile_name: 'Aria Profile',
      relationship_state: 'Close confidant',
      recent_story_state: 'Visited the observatory',
      emotional_baseline: 'Calm and curious',
      open_threads: ['Find the star chart', 'Plan the autumn trip'],
      user_profile_summary: 'Prefers quiet nights',
      pinned_summary: 'Always remembers birthdays',
      updated_at: '2026-06-07T00:00:00.000Z',
    },
    versions: [
      {
        id: 11,
        version_number: 2,
        snapshot: { profile_name: 'Observatory Snapshot' },
        reason: 'manual_edit',
        created_at: '2026-06-07T00:00:00.000Z',
      },
      {
        id: 10,
        version_number: 1,
        snapshot: {},
        reason: 'init_from_memories',
        created_at: '2026-06-06T00:00:00.000Z',
      },
    ],
    tasks: [],
    ...overrides,
  };
}

test.afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
  window.confirm = originalConfirm;
});

test.after(async () => {
  global.fetch = originalFetch;
  window.confirm = originalConfirm;
  Module._resolveFilename = originalResolve;
  if (previousTs) require.extensions['.ts'] = previousTs;
  else delete require.extensions['.ts'];
  if (previousTsx) require.extensions['.tsx'] = previousTsx;
  else delete require.extensions['.tsx'];
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('useMemoryProfilePanel validates empty characterId and handles init_from_memories no_changes, success, and errors', async () => {
  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    return jsonResponse(makeProfileResponse());
  };

  const toasts = [];
  const characterRef = { current: '' };
  const { result, rerender } = renderHook(
    ({ characterId }) => useMemoryProfilePanel({
      characterId,
      memoryManagementCharacterIdRef: characterRef,
      t,
      showToast: (message, type) => toasts.push({ message, type }),
    }),
    { initialProps: { characterId: '' } },
  );

  await act(async () => {
    await result.current.loadMemoryProfile('   ');
  });
  assert.equal(result.current.memoryProfileError, 'settings.memoryProfileCharacterRequired');
  await act(async () => {
    await result.current.handleMemoryProfileAction('init_from_memories');
    await result.current.handleMemoryProfileRollback(11);
    await result.current.handleMemoryProfileDeleteVersion(11);
  });
  assert.equal(fetchCalls, 0, 'empty characterId must short-circuit without network calls');

  // Switch to valid character and test no_changes, normal success, and error responses
  characterRef.current = 'char-1';
  rerender({ characterId: 'char-1' });

  const postResponses = [
    () => jsonResponse({ ok: true, status: 'no_changes', memory_count: 3 }),
    () => jsonResponse({ ok: true, status: 'updated', memory_count: 5 }),
    () => jsonResponse({ ok: false, error: 'unexpected_failure' }, { status: 200 }),
  ];
  const requests = [];
  global.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, body });
    if (method === 'POST') return postResponses.shift()();
    return jsonResponse(makeProfileResponse());
  };

  await act(async () => {
    await result.current.handleMemoryProfileAction('init_from_memories');
  });
  assert.deepEqual(requests[0], {
    url: '/api/memory-profile',
    method: 'POST',
    body: { action: 'init_from_memories', character_id: 'char-1' },
  });
  assert.deepEqual(toasts, [
    { message: 'settings.memoryProfileInitFromMemoriesStarted', type: 'success' },
    { message: 'settings.memoryProfileInitFromMemoriesNoChanges', type: 'info' },
  ]);

  toasts.length = 0;
  await act(async () => {
    await result.current.handleMemoryProfileAction('init_from_memories');
  });
  assert.deepEqual(toasts, [
    { message: 'settings.memoryProfileInitFromMemoriesStarted', type: 'success' },
    { message: 'done:5', type: 'success' },
  ]);

  toasts.length = 0;
  await act(async () => {
    await result.current.handleMemoryProfileAction('init_from_memories');
  });
  assert.equal(toasts.at(-1).type, 'error');
  assert.match(toasts.at(-1).message, /settings\.memoryProfileActionFailed:/);
  assert.equal(result.current.memoryProfileActionLoading, false);
});

test('useMemoryProfilePanel handles rollback and version deletion with confirm cancellation, confirmation, and errors', async () => {
  const requests = [];
  let failNextPost = false;
  global.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, headers: init.headers, body });
    if (method === 'POST') {
      if (failNextPost) {
        failNextPost = false;
        return jsonResponse({ error: 'rollback denied' }, { status: 500 });
      }
      if (body.action === 'delete_version') {
        return jsonResponse({ ok: true, deleted: true });
      }
      return jsonResponse({ ok: true });
    }
    return jsonResponse(makeProfileResponse());
  };

  const toasts = [];
  const characterRef = { current: 'char-1' };
  const { result } = renderHook(() => useMemoryProfilePanel({
    characterId: 'char-1',
    memoryManagementCharacterIdRef: characterRef,
    t,
    showToast: (message, type) => toasts.push({ message, type }),
  }));

  // Rollback success
  await act(async () => {
    await result.current.handleMemoryProfileRollback(11);
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].headers['Content-Type'], 'application/json');
  assert.deepEqual(requests[0].body, { action: 'rollback', character_id: 'char-1', version_id: 11 });
  assert.equal(requests[1].url, '/api/memory-profile?character_id=char-1');
  assert.equal(result.current.memoryProfileActionLoading, false);

  // Rollback HTTP error
  failNextPost = true;
  toasts.length = 0;
  await act(async () => {
    await result.current.handleMemoryProfileRollback(11);
  });
  assert.deepEqual(toasts, [{ message: 'settings.memoryProfileActionFailed: rollback denied', type: 'error' }]);

  // Delete version cancelled via window.confirm
  requests.length = 0;
  toasts.length = 0;
  const confirmPrompts = [];
  window.confirm = message => {
    confirmPrompts.push(message);
    return false;
  };
  await act(async () => {
    await result.current.handleMemoryProfileDeleteVersion(10);
  });
  assert.deepEqual(confirmPrompts, ['settings.memoryProfileDeleteVersionConfirm']);
  assert.equal(requests.length, 0, 'cancelled confirmation must not issue a delete request');
  assert.equal(toasts.length, 0);

  // Delete version confirmed via window.confirm
  window.confirm = message => {
    confirmPrompts.push(message);
    return true;
  };
  await act(async () => {
    await result.current.handleMemoryProfileDeleteVersion(10);
  });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].body, { action: 'delete_version', character_id: 'char-1', version_id: 10 });
  assert.equal(requests[1].url, '/api/memory-profile?character_id=char-1');
  assert.deepEqual(toasts, [{ message: 'settings.memoryProfileVersionDeleted', type: 'success' }]);

  // Delete version HTTP error
  failNextPost = true;
  toasts.length = 0;
  await act(async () => {
    await result.current.handleMemoryProfileDeleteVersion(10);
  });
  assert.deepEqual(toasts, [{ message: 'settings.memoryProfileActionFailed: rollback denied', type: 'error' }]);
  assert.equal(result.current.memoryProfileActionLoading, false);
});

test('useMemoryProfilePanel tracks dirty draft state, short-circuits unchanged saves, diffs manual edits, and resets state', async () => {
  const requests = [];
  let failSave = false;
  global.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, body });
    if (method === 'POST') {
      if (failSave) {
        failSave = false;
        return jsonResponse({ error: 'save rejected' }, { status: 500 });
      }
      return jsonResponse({ ok: true });
    }
    return jsonResponse(makeProfileResponse());
  };

  const toasts = [];
  const characterRef = { current: 'char-1' };
  const { result } = renderHook(() => useMemoryProfilePanel({
    characterId: 'char-1',
    memoryManagementCharacterIdRef: characterRef,
    t,
    showToast: (message, type) => toasts.push({ message, type }),
  }));

  // startEditingProfile is a no-op before a profile is loaded
  act(() => {
    result.current.startEditingProfile();
  });
  assert.equal(result.current.editingProfile, false);
  assert.equal(result.current.isProfileDraftDirty, false);

  await act(async () => {
    await result.current.loadMemoryProfile('char-1');
  });
  requests.length = 0;

  act(() => {
    result.current.startEditingProfile();
  });
  assert.equal(result.current.editingProfile, true);
  assert.equal(result.current.isProfileDraftDirty, false);
  assert.equal(result.current.editingProfileDraft.open_threads, 'Find the star chart\nPlan the autumn trip');

  // Whitespace-only edits are not considered dirty and short-circuit saveEditingProfile
  act(() => {
    result.current.setEditingProfileDraft(prev => ({
      ...prev,
      relationship_state: '  Close confidant  ',
      open_threads: '  Find the star chart \n\n Plan the autumn trip  ',
    }));
  });
  assert.equal(result.current.isProfileDraftDirty, false);

  await act(async () => {
    await result.current.saveEditingProfile();
  });
  assert.equal(requests.length, 0, 'unchanged draft must not call POST /api/memory-profile');
  assert.deepEqual(toasts, [{ message: 'settings.memoryProfileEditNoChanges', type: 'info' }]);
  assert.equal(result.current.memoryProfileActionLoading, false);

  // Real text and open_threads edits mark draft dirty
  act(() => {
    result.current.setEditingProfileDraft(prev => ({
      ...prev,
      relationship_state: 'Trusted partner',
      open_threads: 'Find the star chart\n  \nVisit the lighthouse',
    }));
  });
  assert.equal(result.current.isProfileDraftDirty, true);

  // Failed save reports error and stays in edit mode
  failSave = true;
  toasts.length = 0;
  await act(async () => {
    await result.current.saveEditingProfile();
  });
  assert.deepEqual(toasts, [{ message: 'settings.memoryProfileActionFailed: save rejected', type: 'error' }]);
  assert.equal(result.current.editingProfile, true);

  // Successful save sends only changed fields with reason: 'manual_edit' and reloads profile
  requests.length = 0;
  toasts.length = 0;
  await act(async () => {
    await result.current.saveEditingProfile();
  });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], {
    url: '/api/memory-profile',
    method: 'POST',
    body: {
      action: 'enqueue',
      character_id: 'char-1',
      patch: {
        relationship_state: 'Trusted partner',
        open_threads: ['Find the star chart', 'Visit the lighthouse'],
      },
      reason: 'manual_edit',
    },
  });
  assert.deepEqual(toasts, [{ message: 'settings.memoryProfileEditSaved', type: 'success' }]);
  assert.equal(result.current.editingProfile, false);
  assert.deepEqual(result.current.editingProfileDraft, {});
  assert.equal(result.current.isProfileDraftDirty, false);

  // Cancel and reset clear editing and profile state
  act(() => {
    result.current.startEditingProfile();
  });
  assert.equal(result.current.editingProfile, true);
  act(() => {
    result.current.cancelEditingProfile();
  });
  assert.equal(result.current.editingProfile, false);
  assert.deepEqual(result.current.editingProfileDraft, {});

  act(() => {
    result.current.resetProfile();
  });
  assert.equal(result.current.memoryProfile, null);
  assert.equal(result.current.memoryProfileError, null);
});

test('MemoryProfilePanel renders character selection, display fields, version controls, and edit form interactions', () => {
  const events = [];
  let draftState = {
    profile_name: 'Aria Profile',
    relationship_state: 'Close confidant',
    recent_story_state: 'Visited the observatory',
    emotional_baseline: 'Calm and curious',
    user_profile_summary: 'Prefers quiet nights',
    pinned_summary: 'Always remembers birthdays',
    open_threads: 'Find the star chart\nPlan the autumn trip',
  };

  const makeProps = (overrides = {}) => ({
    t,
    onCharacterChange: value => events.push(['character', value]),
    management: {
      memoryManagementCharacters: [
        { id: 'char-1', name: 'Aria' },
        { id: 'char-2', name: '' },
      ],
      memoryManagementCharacterId: 'char-1',
      memoryManagementCharacterIdRef: { current: 'char-1' },
      memoryManagementLoading: false,
      memoryManagementError: null,
      loadMemoryManagementCharacters: async () => {},
      handleMemoryManagementCharacterChange: () => {},
      ...overrides.management,
    },
    profile: {
      memoryProfile: makeProfileResponse(),
      memoryProfileLoading: false,
      memoryProfileActionLoading: false,
      memoryProfileError: null,
      editingProfile: false,
      editingProfileDraft: draftState,
      isProfileDraftDirty: false,
      setEditingProfileDraft: updater => {
        draftState = typeof updater === 'function' ? updater(draftState) : updater;
        events.push(['draft', draftState]);
      },
      resetProfile: () => events.push(['reset']),
      loadMemoryProfile: id => events.push(['refresh', id]),
      handleMemoryProfileAction: action => events.push(['action', action]),
      handleMemoryProfileRollback: id => events.push(['rollback', id]),
      handleMemoryProfileDeleteVersion: id => events.push(['delete', id]),
      startEditingProfile: () => events.push(['start_edit']),
      cancelEditingProfile: () => events.push(['cancel_edit']),
      saveEditingProfile: () => events.push(['save_edit']),
      ...overrides.profile,
    },
  });

  const view = render(React.createElement(MemoryProfilePanel, makeProps()));

  // Character selector options & change event
  const select = view.getByRole('combobox');
  assert.equal(select.value, 'char-1');
  assert.ok(view.getByRole('option', { name: 'Aria' }));
  assert.ok(view.getByRole('option', { name: 'char-2' }));
  fireEvent.change(select, { target: { value: 'char-2' } });
  assert.deepEqual(events.at(-1), ['character', 'char-2']);

  // Top action buttons
  fireEvent.click(view.getByRole('button', { name: 'settings.memoryProfileRefresh' }));
  assert.deepEqual(events.at(-1), ['refresh', 'char-1']);
  fireEvent.click(view.getByRole('button', { name: 'settings.memoryProfileInitFromMemories' }));
  assert.deepEqual(events.at(-1), ['action', 'init_from_memories']);

  // Profile display content
  assert.ok(view.getByText('Aria Profile'));
  const summaryText = view.container.querySelector('p.whitespace-pre-wrap').textContent;
  assert.match(summaryText, /rel:Close confidant/);
  assert.match(summaryText, /story:Visited the observatory/);
  assert.match(summaryText, /emotion:Calm and curious/);
  assert.match(summaryText, /threads:Find the star chart；Plan the autumn trip/);
  assert.match(summaryText, /user:Prefers quiet nights/);
  assert.match(summaryText, /pinned:Always remembers birthdays/);

  // Edit button and version rollback / delete buttons
  fireEvent.click(view.getByRole('button', { name: 'common.edit' }));
  assert.deepEqual(events.at(-1), ['start_edit']);

  fireEvent.click(view.getByRole('button', { name: /Observatory Snapshot/ }));
  assert.deepEqual(events.at(-1), ['rollback', 11]);
  fireEvent.click(view.getByRole('button', { name: /v1/ }));
  assert.deepEqual(events.at(-1), ['rollback', 10]);

  const deleteButtons = view.getAllByRole('button', { name: 'settings.memoryProfileDeleteVersion' });
  assert.equal(deleteButtons.length, 2);
  fireEvent.click(deleteButtons[0]);
  assert.deepEqual(events.at(-1), ['delete', 11]);
  fireEvent.click(deleteButtons[1]);
  assert.deepEqual(events.at(-1), ['delete', 10]);

  // Empty profile & error states
  view.rerender(React.createElement(MemoryProfilePanel, makeProps({
    management: {
      memoryManagementCharacterId: '',
      memoryManagementLoading: true,
      memoryManagementError: 'characters unavailable',
    },
    profile: {
      memoryProfile: { profile: null, versions: [], tasks: [] },
      memoryProfileLoading: true,
      memoryProfileError: 'profile load failed',
    },
  })));

  assert.equal(view.getByRole('combobox').disabled, true);
  assert.ok(view.getByText('common.loadFailed: characters unavailable'));
  assert.ok(view.getByText('profile load failed'));
  assert.ok(view.getByText('settings.memoryProfileEmpty'));
  assert.equal(view.getByRole('button', { name: 'common.loading' }).disabled, true);
  assert.ok(view.getByRole('button', { name: 'common.loading' }).querySelector('.spinner-sm'));
  assert.equal(view.getByRole('button', { name: 'settings.memoryProfileInitFromMemories' }).disabled, true);
  assert.equal(view.getByRole('button', { name: 'common.edit' }).disabled, true);

  // Edit mode form inputs, save, and cancel
  view.rerender(React.createElement(MemoryProfilePanel, makeProps({
    profile: { editingProfile: true },
  })));

  const nameInput = view.container.querySelector('input');
  const textareas = view.container.querySelectorAll('textarea');
  assert.ok(nameInput);
  assert.equal(textareas.length, 6);

  fireEvent.change(nameInput, { target: { value: 'Renamed Aria' } });
  assert.equal(draftState.profile_name, 'Renamed Aria');
  fireEvent.change(textareas[0], { target: { value: 'Updated bond' } });
  assert.equal(draftState.relationship_state, 'Updated bond');

  fireEvent.click(view.getByRole('button', { name: 'common.save' }));
  assert.deepEqual(events.at(-1), ['save_edit']);
  fireEvent.click(view.getByRole('button', { name: 'common.cancel' }));
  assert.deepEqual(events.at(-1), ['cancel_edit']);

  // Disabled state during action loading
  view.rerender(React.createElement(MemoryProfilePanel, makeProps({
    profile: { editingProfile: true, memoryProfileActionLoading: true },
  })));
  assert.equal(view.getByRole('button', { name: 'common.save' }).disabled, true);
  assert.equal(view.getByRole('button', { name: 'common.cancel' }).disabled, true);
});

test('MemoryProfilePanel wired to useMemoryProfilePanel completes edit-save, rollback, and delete flows end to end', async () => {
  const requests = [];
  let serverProfile = makeProfileResponse();

  global.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, body });
    if (method === 'POST') {
      if (body.action === 'enqueue') {
        serverProfile = makeProfileResponse({
          profile: {
            ...serverProfile.profile,
            ...body.patch,
          },
        });
        return jsonResponse({ ok: true });
      }
      if (body.action === 'rollback') {
        return jsonResponse({ ok: true });
      }
      if (body.action === 'delete_version') {
        serverProfile = {
          ...serverProfile,
          versions: serverProfile.versions.filter(v => v.id !== body.version_id),
        };
        return jsonResponse({ ok: true, deleted: true });
      }
    }
    return jsonResponse(serverProfile);
  };

  const toasts = [];
  function Harness() {
    const [characterId, setCharacterId] = React.useState('char-1');
    const characterIdRef = React.useRef('char-1');
    const profile = useMemoryProfilePanel({
      characterId,
      memoryManagementCharacterIdRef: characterIdRef,
      t,
      showToast: (message, type) => toasts.push({ message, type }),
    });
    const management = {
      memoryManagementCharacters: [{ id: 'char-1', name: 'Aria' }],
      memoryManagementCharacterId: characterId,
      memoryManagementCharacterIdRef: characterIdRef,
      memoryManagementLoading: false,
      memoryManagementError: null,
      loadMemoryManagementCharacters: async () => {},
      handleMemoryManagementCharacterChange: nextId => {
        characterIdRef.current = nextId;
        setCharacterId(nextId);
      },
    };
    return React.createElement(MemoryProfilePanel, {
      t,
      management,
      profile,
      onCharacterChange: management.handleMemoryManagementCharacterChange,
    });
  }

  const view = render(React.createElement(Harness));

  // Refresh to load profile
  await act(async () => {
    fireEvent.click(view.getByRole('button', { name: 'settings.memoryProfileRefresh' }));
  });
  assert.ok(view.getByText('Aria Profile'));

  // Enter edit mode, modify name, and save
  fireEvent.click(view.getByRole('button', { name: 'common.edit' }));
  fireEvent.change(view.container.querySelector('input'), { target: { value: 'Aria v3' } });
  await act(async () => {
    fireEvent.click(view.getByRole('button', { name: 'common.save' }));
  });

  const enqueueRequest = requests.find(req => req.method === 'POST' && req.body.action === 'enqueue');
  assert.deepEqual(enqueueRequest.body, {
    action: 'enqueue',
    character_id: 'char-1',
    patch: { profile_name: 'Aria v3' },
    reason: 'manual_edit',
  });
  assert.ok(view.getByText('Aria v3'));
  assert.deepEqual(toasts.at(-1), { message: 'settings.memoryProfileEditSaved', type: 'success' });

  // Rollback version 11 via button click
  await act(async () => {
    fireEvent.click(view.getByRole('button', { name: /Observatory Snapshot/ }));
  });
  assert.ok(requests.some(req => req.method === 'POST' && req.body.action === 'rollback' && req.body.version_id === 11));

  // Delete version 10: cancelled first, then confirmed
  window.confirm = () => false;
  await act(async () => {
    fireEvent.click(view.getAllByRole('button', { name: 'settings.memoryProfileDeleteVersion' })[1]);
  });
  assert.equal(requests.some(req => req.method === 'POST' && req.body.action === 'delete_version'), false);

  window.confirm = () => true;
  await act(async () => {
    fireEvent.click(view.getAllByRole('button', { name: 'settings.memoryProfileDeleteVersion' })[1]);
  });
  assert.ok(requests.some(req => req.method === 'POST' && req.body.action === 'delete_version' && req.body.version_id === 10));
  assert.equal(view.getAllByRole('button', { name: 'settings.memoryProfileDeleteVersion' }).length, 1);
  assert.deepEqual(toasts.at(-1), { message: 'settings.memoryProfileVersionDeleted', type: 'success' });
});
