const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { installMemoryOnlyTestGuard } = require('./helpers/memory-only-test-guard.cjs');

installMemoryOnlyTestGuard(test);
const Database = require('better-sqlite3');
require('./helpers/register-ts-loader.cjs').registerTsLoader();

const { __migrateForTests, __setDbForTests } = require('../src/lib/db.ts');
const { patchMemoryProfile } = require('../src/lib/memory-profile.ts');

const originalLoad = Module._load;

function requireFreshWithMocks(modulePath, mocks) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve(modulePath)];
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

function setup(t) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  __migrateForTests(db);
  __setDbForTests(db);
  t.after(() => {
    __setDbForTests(null);
    db.close();
  });
  db.prepare("INSERT INTO characters (id, name) VALUES ('char-a', '艾莉丝')").run();
  return db;
}

function createConversation(db, { id = 'conv-a', ignoreMemory = 0 } = {}) {
  db.prepare("INSERT INTO conversations (id, character_id, title, ignore_memory) VALUES (?, 'char-a', '', ?)")
    .run(id, ignoreMemory);
}

function insertTurn(db, { conversationId = 'conv-a', turn, userText, assistantText, createdAt }) {
  const userId = `msg-u-${turn}`;
  const assistantId = `msg-a-${turn}`;
  const userSeq = turn * 2 - 1;
  const assistantSeq = turn * 2;
  const insert = db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, created_at, metadata, seq)
    VALUES (?, ?, ?, ?, ?, '{}', ?)
  `);
  insert.run(userId, conversationId, 'user', userText, createdAt, userSeq);
  insert.run(assistantId, conversationId, 'assistant', assistantText, createdAt, assistantSeq);
  return [userId, assistantId];
}

function enqueueRawExtractionTask(db, conversationId, messageIds) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO memory_tasks (character_id, conversation_id, message_ids, created_at, updated_at)
    VALUES ('char-a', ?, ?, ?, ?)
  `).run(conversationId, JSON.stringify(messageIds), now, now);
}

function loadQueueWithRealDb(db, {
  settings = {},
  extractMemories = async () => ({ insertCount: 0, mergeCount: 0 }),
} = {}) {
  const realProfile = require('../src/lib/memory-profile.ts');
  const realWorks = require('../src/lib/works-catalog-update.ts');
  const calls = {
    profileEnqueued: [],
    profileTriggered: 0,
    worksEnqueued: [],
    worksTriggered: 0,
  };

  const queue = requireFreshWithMocks('../src/lib/memory-queue.ts', {
    '@/lib/db': { getDb: () => db },
    '@/lib/settings': { loadSettings: () => settings },
    '@/lib/memory-engine': {
      extractMemories,
      getCommittedExtractionResult: () => null,
      retrieveRelevantMemories: () => [],
    },
    '@/lib/memory-extraction-reference': {
      buildExtractionOverview: () => ({ profileText: '', priorityText: '' }),
      buildLifecycleReference: async () => ({ text: '', memories: [], mode: 'none', diagnostics: {} }),
    },
    '@/lib/memory-profile': {
      enqueueMemoryProfilePatchExtraction: (characterId, sourceText, reason, taskDb, options) => {
        calls.profileEnqueued.push({ characterId, reason, options });
        return realProfile.enqueueMemoryProfilePatchExtraction(characterId, sourceText, reason, taskDb, options);
      },
      triggerMemoryProfileQueue: () => {
        calls.profileTriggered += 1;
      },
    },
    '@/lib/works-catalog-update': {
      enqueueWorksCatalogUpdate: (characterId, input, taskDb) => {
        const id = realWorks.enqueueWorksCatalogUpdate(characterId, input, taskDb);
        calls.worksEnqueued.push({ characterId, id, conversationId: input.conversationId });
        return id;
      },
      triggerWorksCatalogQueue: () => {
        calls.worksTriggered += 1;
      },
    },
  });

  return { queue, calls };
}

test('zero-insert extraction enqueues profile refresh when active open_threads exist and preserves noop metadata', async (t) => {
  const db = setup(t);
  createConversation(db);
  patchMemoryProfile('char-a', { open_threads: ['周五的期末考试'] }, db);

  const msgIds = insertTurn(db, {
    turn: 1,
    userText: '考试刚刚考完啦，终于轻松了。',
    assistantText: '辛苦啦，好好休息一下。',
    createdAt: '2026-06-01T10:00:00.000Z',
  });
  enqueueRawExtractionTask(db, 'conv-a', msgIds);

  const { queue, calls } = loadQueueWithRealDb(db, {
    settings: { profile_refresh_turn_cadence: 6, works_refresh_turn_cadence: 6 },
  });

  await queue.__processQueueForTest();

  assert.equal(calls.profileEnqueued.length, 1);
  assert.equal(calls.profileEnqueued[0].reason, 'open_thread_check');
  assert.equal(calls.profileTriggered, 1);
  assert.equal(calls.worksEnqueued.length, 0, 'works cadence not reached yet');

  const userMeta = JSON.parse(db.prepare("SELECT metadata FROM messages WHERE id = 'msg-u-1'").get().metadata);
  assert.equal(userMeta.memory_extracted, true);
  assert.match(userMeta.memory_noop_extracted_at, /^\d{4}-\d{2}-\d{2}T/);
});

test('zero-insert extraction with empty open_threads triggers profile and works refreshes on cadence and skips intermediate turns', async (t) => {
  const db = setup(t);
  createConversation(db);
  patchMemoryProfile('char-a', { open_threads: [] }, db);

  const { queue, calls } = loadQueueWithRealDb(db, {
    settings: { profile_refresh_turn_cadence: 3, works_refresh_turn_cadence: 3 },
  });

  // Turns 1 & 2: below cadence (3) -> neither profile nor works enqueued
  for (let turn = 1; turn <= 2; turn += 1) {
    const ids = insertTurn(db, {
      turn,
      userText: `第 ${turn} 轮日常闲聊`,
      assistantText: `回复 ${turn}`,
      createdAt: `2026-06-01T10:0${turn}:00.000Z`,
    });
    enqueueRawExtractionTask(db, 'conv-a', ids);
    await queue.__processQueueForTest();
  }
  assert.equal(calls.profileEnqueued.length, 0);
  assert.equal(calls.worksEnqueued.length, 0);

  // Turn 3: reaches cadence -> both profile and works enqueued
  const turn3Ids = insertTurn(db, {
    turn: 3,
    userText: '第 3 轮：昨晚刚把那部剧看完了。',
    assistantText: '结局怎么样？',
    createdAt: '2026-06-01T10:03:00.000Z',
  });
  enqueueRawExtractionTask(db, 'conv-a', turn3Ids);
  await queue.__processQueueForTest();

  assert.equal(calls.profileEnqueued.length, 1);
  assert.equal(calls.profileEnqueued[0].reason, 'turn_cadence');
  assert.equal(calls.profileTriggered, 1);
  assert.equal(calls.worksEnqueued.length, 1);
  assert.equal(calls.worksTriggered, 1);

  // Mark both tasks done so the cadence window resets
  db.prepare("UPDATE character_memory_profile_update_tasks SET status = 'done'").run();
  db.prepare("UPDATE character_works_update_tasks SET status = 'done'").run();

  // Turns 4 & 5: intermediate turns since last refresh -> skipped
  for (let turn = 4; turn <= 5; turn += 1) {
    const ids = insertTurn(db, {
      turn,
      userText: `第 ${turn} 轮闲聊`,
      assistantText: `回复 ${turn}`,
      createdAt: `2026-06-01T10:0${turn}:00.000Z`,
    });
    enqueueRawExtractionTask(db, 'conv-a', ids);
    await queue.__processQueueForTest();
  }
  assert.equal(calls.profileEnqueued.length, 1);
  assert.equal(calls.worksEnqueued.length, 1);

  // Turn 6: 3 turns since last refresh -> enqueued again
  const turn6Ids = insertTurn(db, {
    turn: 6,
    userText: '第 6 轮继续聊天',
    assistantText: '回复 6',
    createdAt: '2026-06-01T10:06:00.000Z',
  });
  enqueueRawExtractionTask(db, 'conv-a', turn6Ids);
  await queue.__processQueueForTest();

  assert.equal(calls.profileEnqueued.length, 2);
  assert.equal(calls.worksEnqueued.length, 2);
});

test('pending or processing profile/works tasks suppress duplicate thread-triggered and cadence-triggered enqueues', async (t) => {
  const db = setup(t);
  createConversation(db);
  patchMemoryProfile('char-a', { open_threads: ['待跟进话题'] }, db);

  const { queue, calls } = loadQueueWithRealDb(db, {
    settings: { profile_refresh_turn_cadence: 1, works_refresh_turn_cadence: 1 },
  });

  // Turn 1 enqueues pending profile + works tasks
  const turn1Ids = insertTurn(db, {
    turn: 1,
    userText: '第一句消息',
    assistantText: '回复一',
    createdAt: '2026-06-01T10:01:00.000Z',
  });
  enqueueRawExtractionTask(db, 'conv-a', turn1Ids);
  await queue.__processQueueForTest();
  assert.equal(calls.profileEnqueued.length, 1);
  assert.equal(calls.worksEnqueued.length, 1);

  // Turn 2 while Turn 1 tasks are still pending -> skipped
  const turn2Ids = insertTurn(db, {
    turn: 2,
    userText: '第二句消息',
    assistantText: '回复二',
    createdAt: '2026-06-01T10:02:00.000Z',
  });
  enqueueRawExtractionTask(db, 'conv-a', turn2Ids);
  await queue.__processQueueForTest();
  assert.equal(calls.profileEnqueued.length, 1);
  assert.equal(calls.worksEnqueued.length, 1);

  // Mark tasks processing -> Turn 3 is still skipped
  db.prepare("UPDATE character_memory_profile_update_tasks SET status = 'processing'").run();
  db.prepare("UPDATE character_works_update_tasks SET status = 'processing'").run();

  const turn3Ids = insertTurn(db, {
    turn: 3,
    userText: '第三句消息',
    assistantText: '回复三',
    createdAt: '2026-06-01T10:03:00.000Z',
  });
  enqueueRawExtractionTask(db, 'conv-a', turn3Ids);
  await queue.__processQueueForTest();
  assert.equal(calls.profileEnqueued.length, 1);
  assert.equal(calls.worksEnqueued.length, 1);
});

test('ignore_memory conversations do not trigger zero-insert profile or works refreshes', async (t) => {
  const db = setup(t);
  createConversation(db, { id: 'conv-ignored', ignoreMemory: 1 });
  patchMemoryProfile('char-a', { open_threads: ['待跟进话题'] }, db);

  const ids = insertTurn(db, {
    conversationId: 'conv-ignored',
    turn: 1,
    userText: '这是一条不提取记忆的对话',
    assistantText: '收到',
    createdAt: '2026-06-01T10:01:00.000Z',
  });
  enqueueRawExtractionTask(db, 'conv-ignored', ids);

  const { queue, calls } = loadQueueWithRealDb(db, {
    settings: { profile_refresh_turn_cadence: 1, works_refresh_turn_cadence: 1 },
  });

  await queue.__processQueueForTest();

  assert.equal(calls.profileEnqueued.length, 0);
  assert.equal(calls.worksEnqueued.length, 0);
});

test('repairable extraction candidates still fail for retry without enqueuing premature profile or works updates', async (t) => {
  const db = setup(t);
  const originalError = console.error;
  console.error = () => {};
  t.after(() => { console.error = originalError; });

  createConversation(db);
  patchMemoryProfile('char-a', { open_threads: ['待跟进话题'] }, db);

  const ids = insertTurn(db, {
    turn: 1,
    userText: '请记住这件事，但解析会失败。',
    assistantText: '好的。',
    createdAt: '2026-06-01T10:01:00.000Z',
  });
  enqueueRawExtractionTask(db, 'conv-a', ids);

  const { queue, calls } = loadQueueWithRealDb(db, {
    settings: { profile_refresh_turn_cadence: 1, works_refresh_turn_cadence: 1 },
    extractMemories: async (characterId, _convText, _settings, options) => {
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO memory_extraction_candidates (
          task_id, character_id, conversation_id, raw_response,
          status, error_reason, created_at, updated_at
        ) VALUES (?, ?, ?, 'broken json', 'repairable', 'parse_failed', ?, ?)
      `).run(options.taskId, characterId, options.conversationId, now, now);
      return { insertCount: 0, mergeCount: 0 };
    },
  });

  await queue.__processQueueForTest();

  const taskRow = db.prepare('SELECT status, error_message FROM memory_tasks WHERE id = 1').get();
  const userMeta = JSON.parse(db.prepare("SELECT metadata FROM messages WHERE id = 'msg-u-1'").get().metadata);

  assert.equal(taskRow.status, 'failed');
  assert.match(taskRow.error_message, /repairable/i);
  assert.deepEqual(userMeta, {});
  assert.equal(calls.profileEnqueued.length, 0);
  assert.equal(calls.worksEnqueued.length, 0);
});
