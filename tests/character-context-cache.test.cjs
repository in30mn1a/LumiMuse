const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

require.extensions['.ts'] = function loadTs(module, filename) {
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

const {
  MAX_CACHED_CHARACTER_CONTEXTS,
  __getCharacterContextCacheSizeForTests,
  __setCharacterContextPersistenceForTests,
  clearCharacterContext,
  hasCharacterContext,
  isValidCharacterContextSnapshot,
  patchCharacterConversation,
  prependCharacterConversation,
  readCharacterContext,
  readCharacterContextAsync,
  removeCharacterConversation,
  touchCharacterConversation,
  reorderCharacterConversations,
  updateCharacterMemorySummary,
  writeCharacterContext,
} = require(path.resolve(__dirname, '../src/lib/character-context-cache.ts'));
const { createChatCachePersistence } = require(path.resolve(__dirname, '../src/lib/chat-cache-store.ts'));

function createRecordingPersistence() {
  const calls = { schedulePut: [], remove: [], removeAll: 0 };
  let hydrateResult = [];
  return {
    calls,
    setHydrateResult(entries) { hydrateResult = entries; },
    async hydrate() { return hydrateResult; },
    schedulePut(id, getSnapshot) { calls.schedulePut.push({ id, snapshot: getSnapshot() }); },
    remove(id) { calls.remove.push(id); },
    removeAll() { calls.removeAll += 1; },
  };
}

function resetPersistenceToNoop() {
  __setCharacterContextPersistenceForTests(createChatCachePersistence(null));
}

function conv(id, characterId = 'char-a') {
  return {
    id,
    character_id: characterId,
    title: id,
    ignore_memory: 0,
    created_at: '2026-07-01T00:00:00.000Z',
    updated_at: '2026-07-01T00:00:00.000Z',
  };
}

function summary(count) {
  return { count, tokenEstimate: count * 10 };
}

test('character context returns null before write', () => {
  clearCharacterContext();
  assert.equal(readCharacterContext('char-a'), null);
});

test('character context stores independent snapshots per character', () => {
  clearCharacterContext();
  writeCharacterContext('char-a', {
    conversations: [conv('c1')],
    memorySummary: summary(1),
  });
  writeCharacterContext('char-b', {
    conversations: [conv('c2', 'char-b')],
    memorySummary: summary(2),
  });

  const a = readCharacterContext('char-a');
  const b = readCharacterContext('char-b');
  assert.equal(a.conversations[0].id, 'c1');
  assert.deepEqual(a.memorySummary, summary(1));
  assert.equal(b.conversations[0].id, 'c2');
  assert.deepEqual(b.memorySummary, summary(2));
});

test('character context snapshots are defensive copies', () => {
  clearCharacterContext();
  const conversations = [conv('c1')];
  const memorySummary = summary(1);
  writeCharacterContext('char-a', { conversations, memorySummary });

  conversations[0].title = 'mutated';
  memorySummary.count = 99;

  const cached = readCharacterContext('char-a');
  assert.equal(cached.conversations[0].title, 'c1');
  assert.deepEqual(cached.memorySummary, summary(1));

  cached.conversations[0].title = 'caller-mut';
  assert.equal(readCharacterContext('char-a').conversations[0].title, 'c1');
});

test('update helpers patch one side without wiping the other', () => {
  clearCharacterContext();
  writeCharacterContext('char-a', {
    conversations: [conv('c1')],
    memorySummary: summary(1),
  });
  prependCharacterConversation('char-a', conv('c2'));
  assert.deepEqual(readCharacterContext('char-a').conversations.map(c => c.id), ['c2', 'c1']);
  assert.deepEqual(readCharacterContext('char-a').memorySummary, summary(1));

  updateCharacterMemorySummary('char-a', summary(9));
  assert.deepEqual(readCharacterContext('char-a').memorySummary, summary(9));
  assert.deepEqual(readCharacterContext('char-a').conversations.map(c => c.id), ['c2', 'c1']);
});

test('targeted conversation helpers mutate only matching entries', () => {
  clearCharacterContext();
  writeCharacterContext('char-a', {
    conversations: [conv('c1'), conv('c2'), conv('c3')],
    memorySummary: summary(1),
  });

  patchCharacterConversation('char-a', 'c2', { title: 'renamed', ignore_memory: 1 });
  let snapshot = readCharacterContext('char-a');
  assert.deepEqual(snapshot.conversations.map(c => c.id), ['c1', 'c2', 'c3'], 'patch must not reorder');
  assert.equal(snapshot.conversations[1].title, 'renamed');
  assert.equal(snapshot.conversations[1].ignore_memory, 1);

  touchCharacterConversation('char-a', 'c3', '2026-07-19T12:00:00.000Z');
  snapshot = readCharacterContext('char-a');
  assert.deepEqual(snapshot.conversations.map(c => c.id), ['c1', 'c2', 'c3'], 'touch keeps the drag order');
  assert.equal(snapshot.conversations[2].updated_at, '2026-07-19T12:00:00.000Z');

  reorderCharacterConversations('char-a', ['c3', 'c1']);
  snapshot = readCharacterContext('char-a');
  assert.deepEqual(snapshot.conversations.map(c => c.id), ['c3', 'c1', 'c2'], 'unlisted conversations keep relative order at the end');

  removeCharacterConversation('char-a', 'c1');
  snapshot = readCharacterContext('char-a');
  assert.deepEqual(snapshot.conversations.map(c => c.id), ['c3', 'c2']);
  assert.deepEqual(snapshot.memorySummary, summary(1), 'memory summary untouched by conversation helpers');
});

test('targeted helpers are no-ops for missing entries, missing conversations, or cross-character data', () => {
  clearCharacterContext();

  // 条目不存在（未加载过 / 已被 LRU 淘汰）时全部 no-op，不得凭空创建半空快照
  prependCharacterConversation('char-none', conv('c1', 'char-none'));
  patchCharacterConversation('char-none', 'c1', { title: 'x' });
  removeCharacterConversation('char-none', 'c1');
  touchCharacterConversation('char-none', 'c1', '2026-07-19T12:00:00.000Z');
  updateCharacterMemorySummary('char-none', summary(1));
  assert.equal(hasCharacterContext('char-none'), false);
  assert.equal(__getCharacterContextCacheSizeForTests(), 0);

  writeCharacterContext('char-a', { conversations: [conv('c1')], memorySummary: summary(1) });

  // 跨角色数据拒绝写入（防止「切走后迟到的响应」把 B 的数据写进 A 的缓存）
  prependCharacterConversation('char-a', conv('cb', 'char-b'));
  const snapshot = readCharacterContext('char-a');
  assert.deepEqual(snapshot.conversations.map(c => c.id), ['c1']);
  assert.deepEqual(snapshot.memorySummary, summary(1));

  // 目标会话不在缓存列表中时 no-op
  patchCharacterConversation('char-a', 'c-missing', { title: 'x' });
  removeCharacterConversation('char-a', 'c-missing');
  touchCharacterConversation('char-a', 'c-missing', '2026-07-19T12:00:00.000Z');
  assert.deepEqual(readCharacterContext('char-a').conversations.map(c => c.id), ['c1']);
});

test('character context enforces LRU max size', () => {
  clearCharacterContext();
  for (let i = 0; i < MAX_CACHED_CHARACTER_CONTEXTS + 3; i += 1) {
    writeCharacterContext(`char-${i}`, {
      conversations: [conv(`c-${i}`, `char-${i}`)],
      memorySummary: summary(0),
    });
  }
  assert.equal(__getCharacterContextCacheSizeForTests(), MAX_CACHED_CHARACTER_CONTEXTS);
  assert.equal(readCharacterContext('char-0'), null);
  assert.ok(readCharacterContext(`char-${MAX_CACHED_CHARACTER_CONTEXTS + 2}`));
});

test('clearCharacterContext removes one or all', () => {
  clearCharacterContext();
  writeCharacterContext('char-a', { conversations: [conv('c1')], memorySummary: summary(0) });
  writeCharacterContext('char-b', { conversations: [conv('c2', 'char-b')], memorySummary: summary(0) });
  clearCharacterContext('char-a');
  assert.equal(readCharacterContext('char-a'), null);
  assert.ok(readCharacterContext('char-b'));
  clearCharacterContext();
  assert.equal(readCharacterContext('char-b'), null);
});

test('hasCharacterContext reports presence without copying', () => {
  clearCharacterContext();
  assert.equal(hasCharacterContext('char-a'), false);
  writeCharacterContext('char-a', { conversations: [conv('c1')], memorySummary: summary(0) });
  assert.equal(hasCharacterContext('char-a'), true);
});

test('isValidCharacterContextSnapshot requires conversations and a valid memory summary', () => {
  // 旧版快照带的是 memories 数组，应跳过并由网络刷新
  assert.equal(isValidCharacterContextSnapshot({ conversations: [], memories: [] }), false);
  assert.equal(isValidCharacterContextSnapshot({ conversations: [], memorySummary: { count: Number.NaN, tokenEstimate: 0 } }), false);
  assert.equal(isValidCharacterContextSnapshot({ conversations: [], memorySummary: summary(0) }), true);
  assert.equal(isValidCharacterContextSnapshot({ conversations: [] }), false);
  assert.equal(isValidCharacterContextSnapshot({ memorySummary: summary(0) }), false);
  assert.equal(isValidCharacterContextSnapshot({ conversations: 'x', memorySummary: summary(0) }), false);
});

test('write paths schedule write-through persistence', () => {
  clearCharacterContext();
  const fake = createRecordingPersistence();
  __setCharacterContextPersistenceForTests(fake);
  try {
    writeCharacterContext('char-a', { conversations: [conv('c1')], memorySummary: summary(1) });
    prependCharacterConversation('char-a', conv('c2'));
    updateCharacterMemorySummary('char-a', summary(2));

    assert.equal(fake.calls.schedulePut.length, 3);
    assert.ok(fake.calls.schedulePut.every(call => call.id === 'char-a'));
    assert.deepEqual(fake.calls.schedulePut[2].snapshot.memorySummary, summary(2));
    assert.deepEqual(fake.calls.schedulePut[2].snapshot.conversations.map(c => c.id), ['c2', 'c1']);
  } finally {
    resetPersistenceToNoop();
    clearCharacterContext();
  }
});

test('clear and LRU eviction propagate to persistence', () => {
  clearCharacterContext();
  const fake = createRecordingPersistence();
  __setCharacterContextPersistenceForTests(fake);
  try {
    for (let i = 0; i <= MAX_CACHED_CHARACTER_CONTEXTS; i += 1) {
      writeCharacterContext(`char-${i}`, { conversations: [], memorySummary: summary(0) });
    }
    assert.deepEqual(fake.calls.remove, ['char-0']);

    clearCharacterContext('char-1');
    assert.deepEqual(fake.calls.remove, ['char-0', 'char-1']);

    clearCharacterContext();
    assert.equal(fake.calls.removeAll, 1);
  } finally {
    resetPersistenceToNoop();
    clearCharacterContext();
  }
});

test('readCharacterContextAsync hydrates missing keys without overriding memory entries', async () => {
  clearCharacterContext();
  const fake = createRecordingPersistence();
  __setCharacterContextPersistenceForTests(fake);
  try {
    fake.setHydrateResult([
      {
        id: 'char-persisted',
        snapshot: {
          conversations: [conv('c-persisted', 'char-persisted')],
          memorySummary: summary(1),
          savedAt: 100,
        },
      },
      {
        id: 'char-live',
        snapshot: {
          conversations: [conv('c-stale', 'char-live')],
          memorySummary: summary(0),
          savedAt: 100,
        },
      },
    ]);
    writeCharacterContext('char-live', {
      conversations: [conv('c-fresh', 'char-live')],
      memorySummary: summary(0),
    });

    const persisted = await readCharacterContextAsync('char-persisted');
    assert.equal(persisted.conversations[0].id, 'c-persisted');
    assert.deepEqual(persisted.memorySummary, { count: 1, tokenEstimate: 10 });

    const live = await readCharacterContextAsync('char-live');
    assert.equal(live.conversations[0].id, 'c-fresh');

    assert.equal(await readCharacterContextAsync('char-missing'), null);
  } finally {
    resetPersistenceToNoop();
    clearCharacterContext();
  }
});
