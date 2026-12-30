const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
require('./helpers/register-ts-loader.cjs').registerTsLoader();

const dbModule = require('../src/lib/db.ts');
const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
const { assemblePrompt } = require('../src/lib/chat-prompt.ts');
const { assemblePresetPrompt } = require('../src/lib/prompt-preset-assembler.ts');
const { extractPinnedSummary, buildHistoryMessages } = require('../src/lib/prompt-messages.ts');
const {
  selectRollingCompactionSplit,
  shouldTriggerAutoCompaction,
  scheduleAutoCompaction,
  getCompactionStatus,
  isCompactionActive,
  beginManualCompaction,
  endManualCompaction,
  waitForCompactionForTests,
  __resetCompactionStateForTests,
} = require('../src/lib/conversation-compaction.ts');
const { handleChatSseEvent } = require('../src/lib/chat-stream-client.ts');
const { settingsUpdateSchema } = require('../src/lib/schemas.ts');
const { loadSettings } = require('../src/lib/settings.ts');
const { runChat } = require('../src/lib/chat-engine.ts');

function createBaseCharacter(overrides = {}) {
  return {
    id: 'char-1',
    name: 'Alice',
    avatar_url: '',
    basic_info: 'A helpful companion.',
    personality: 'Warm and thoughtful.',
    scenario: 'A quiet study room.',
    other_info: '',
    example_dialogue: '',
    system_prompt: 'You are Alice.',
    first_message: '',
    image_tags: '',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function createBaseSettings(overrides = {}) {
  return {
    ...DEFAULT_SETTINGS,
    context_window: 1000,
    max_tokens: 200,
    show_timestamps: false,
    example_dialogue: false,
    memory_inject: false,
    streaming: false,
    ...overrides,
  };
}

function makeMessage(id, role, content, seq, metadata = {}) {
  return {
    id,
    conversation_id: 'conv-1',
    role,
    content,
    token_count: 0,
    created_at: `2026-01-01T00:00:${String(seq).padStart(2, '0')}.000Z`,
    seq,
    metadata,
  };
}

function createTestDb() {
  const db = new Database(':memory:');
  dbModule.__migrateForTests(db);
  db.prepare(`
    INSERT INTO characters (id, name, basic_info, personality, scenario, system_prompt)
    VALUES ('char-1', 'Alice', 'Helpful', 'Warm', 'Study', 'You are Alice.')
  `).run();
  db.prepare(`
    INSERT INTO conversations (id, character_id, title)
    VALUES ('conv-1', 'char-1', 'Test Conv')
  `).run();
  dbModule.__setDbForTests(db);
  return db;
}

function insertMessage(db, { id, role, content, seq, tokenCount = 10, metadata = {} }) {
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, 'conv-1', ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    role,
    content,
    tokenCount,
    `2026-01-01T00:00:${String(seq).padStart(2, '0')}.000Z`,
    seq,
    JSON.stringify(metadata),
  );
}

test.afterEach(() => {
  __resetCompactionStateForTests();
  dbModule.__resetDbForTests();
});

test('standard mode pins latest summary as dedicated system block and survives history overflow', async () => {
  const character = createBaseCharacter();
  const settings = createBaseSettings({ context_window: 500, max_tokens: 150 });
  const summary = makeMessage('sum-1', 'system', 'We promised to meet at the lighthouse at dawn.', 1, {
    isSummary: true,
    summaryCoverageVersion: 1,
    summarizedIds: ['old-u1', 'old-a1'],
  });
  const messages = [
    summary,
    makeMessage('u1', 'user', 'First long turn '.repeat(35), 2),
    makeMessage('a1', 'assistant', 'First long reply '.repeat(35), 3),
    makeMessage('u2', 'user', 'Second long turn '.repeat(35), 4),
    makeMessage('a2', 'assistant', 'Second long reply '.repeat(35), 5),
    makeMessage('u3', 'user', 'Are we still on for dawn?', 6),
  ];

  const prompt = await assemblePrompt(character, messages, settings, []);

  // Prefix system prompt stays at index 0; pinned summary is dedicated system message at index 1.
  assert.equal(prompt[0].role, 'system');
  assert.equal(prompt[1].role, 'system');
  assert.ok(String(prompt[1].content).includes('[对话总结]'));
  assert.ok(String(prompt[1].content).includes('lighthouse at dawn'));

  // Never emitted as assistant and never merged into an assistant message.
  const assistantMessages = prompt.filter(m => m.role === 'assistant');
  for (const m of assistantMessages) {
    assert.ok(!String(m.content).includes('[对话总结]'));
  }

  // Older history was trimmed under tight budget, while latest user message is preserved.
  const allContents = prompt.map(m => String(m.content)).join('\n');
  assert.ok(!allContents.includes('First long turn'), 'oldest turn should be trimmed under overflow');
  assert.equal(prompt[prompt.length - 1].role, 'user');
  assert.equal(prompt[prompt.length - 1].content, 'Are we still on for dawn?');
});

test('standard mode caps oversized pinned summary so it cannot starve the latest user message', async () => {
  const character = createBaseCharacter();
  const settings = createBaseSettings({ context_window: 500, max_tokens: 150 });
  const hugeSummary = makeMessage('sum-huge', 'system', 'Memory detail sentence about the past. '.repeat(200), 1, {
    isSummary: true,
  });
  const latestUser = makeMessage('u-now', 'user', 'Latest important user question right now!', 2);

  const prompt = await assemblePrompt(character, [hugeSummary, latestUser], settings, []);
  const pinned = prompt.find(m => m.role === 'system' && String(m.content).includes('[对话总结]'));
  assert.ok(pinned, 'pinned summary block should still be present');
  assert.ok(String(pinned.content).length < hugeSummary.content.length, 'oversized summary should be truncated');
  assert.equal(prompt[prompt.length - 1].role, 'user');
  assert.equal(prompt[prompt.length - 1].content, 'Latest important user question right now!');
});

test('standard mode keeps system prefix byte-identical at index 0 when pinned summary is present', async () => {
  const character = createBaseCharacter();
  const settings = createBaseSettings({ context_window: 4000, max_tokens: 500 });
  const basePrompt = await assemblePrompt(character, [makeMessage('u1', 'user', 'hello', 1)], settings, 'Stable full memory');
  const withSummaryPrompt = await assemblePrompt(character, [
    makeMessage('sum-1', 'system', 'Summary of earlier turns.', 1, { isSummary: true }),
    makeMessage('u2', 'user', 'hello again', 2),
  ], settings, 'Stable full memory');

  assert.equal(withSummaryPrompt[0].content, basePrompt[0].content);
  assert.equal(withSummaryPrompt[1].role, 'system');
  assert.ok(String(withSummaryPrompt[1].content).includes('Summary of earlier turns.'));
});

test('buildHistoryMessages skips summary rows and never emits them as assistant', async () => {
  const messages = [
    makeMessage('sum-1', 'system', 'Summary body', 1, { isSummary: true }),
    makeMessage('a1', 'assistant', 'Opening line', 2),
    makeMessage('u1', 'user', 'Hi', 3),
  ];
  const { summaryMessage, historyMessages } = extractPinnedSummary(messages);
  assert.equal(summaryMessage?.id, 'sum-1');
  assert.equal(historyMessages.length, 2);

  const { history } = await buildHistoryMessages(messages, createBaseSettings());
  assert.equal(history.length, 2);
  assert.equal(history[0].role, 'assistant');
  assert.equal(history[0].content, 'Opening line');
  assert.equal(history[1].role, 'user');
});

test('preset mode pins summary as dedicated system block and preserves it under overflow', async () => {
  const character = createBaseCharacter();
  const settings = createBaseSettings({ context_window: 520, max_tokens: 150 });
  const preset = {
    id: 'preset-std',
    name: 'Standard Preset',
    merge_consecutive_roles: true,
    history_format: 'messages',
  };
  const entries = [
    { id: 'e1', preset_id: 'preset-std', identifier: 'main', name: 'Main', role: 'system', content: 'Follow persona.', enabled: true, marker: false, marker_key: null, injection_position: 0, injection_depth: 0, sort_order: 1 },
    { id: 'e2', preset_id: 'preset-std', identifier: 'chatHistory', name: 'Chat History', role: 'system', content: '', enabled: true, marker: true, marker_key: 'chatHistory', injection_position: 0, injection_depth: 0, sort_order: 2 },
    { id: 'e3', preset_id: 'preset-std', identifier: 'tail', name: 'Tail', role: 'system', content: 'Last char={{lastCharMessage}}', enabled: true, marker: false, marker_key: null, injection_position: 0, injection_depth: 0, sort_order: 3 },
  ];
  const messages = [
    makeMessage('sum-1', 'system', 'Pinned preset summary about the secret map.', 1, { isSummary: true }),
    makeMessage('u1', 'user', 'Old filler '.repeat(40), 2),
    makeMessage('a1', 'assistant', 'Old assistant reply '.repeat(40), 3),
    makeMessage('u2', 'user', 'Where is the map now?', 4),
  ];

  const assembled = await assemblePresetPrompt(character, messages, settings, '', undefined, preset, entries);

  const pinned = assembled.find(m => m.role === 'system' && String(m.content).includes('secret map'));
  assert.ok(pinned, 'pinned summary should survive overflow in preset mode as system message');
  for (const m of assembled) {
    if (m.role === 'assistant') {
      assert.ok(!String(m.content).includes('secret map'), 'summary must never be merged into assistant role');
    }
  }
  const tailMsg = assembled.find(m => String(m.content).includes('Last char='));
  assert.ok(tailMsg && String(tailMsg.content).includes('Old assistant reply'), 'lastCharMessage should still come from real assistant turn');
  assert.ok(
    assembled.some(m => m.role === 'user' && String(m.content).includes('Where is the map now?')),
    'latest user message must be preserved',
  );
});

test('RONG single-block <story_history> preset injects pinned summary outside <story_history> as system block', async () => {
  const character = createBaseCharacter();
  const settings = createBaseSettings({ context_window: 700, max_tokens: 150 });
  const preset = {
    id: 'preset-rong',
    name: 'RONG Preset',
    merge_consecutive_roles: false,
    history_format: 'single_block',
    history_block_tag: 'story_history',
  };
  const entries = [
    { id: 'e1', preset_id: 'preset-rong', identifier: 'main', name: 'Main', role: 'system', content: 'RONG system rules.', enabled: true, marker: false, marker_key: null, injection_position: 0, injection_depth: 0, sort_order: 1 },
    { id: 'e2', preset_id: 'preset-rong', identifier: 'sh-open', name: 'Story Open', role: 'system', content: '<story_history>', enabled: true, marker: false, marker_key: null, injection_position: 0, injection_depth: 0, sort_order: 2 },
    { id: 'e3', preset_id: 'preset-rong', identifier: 'chatHistory', name: 'Chat History', role: 'system', content: '', enabled: true, marker: true, marker_key: 'chatHistory', injection_position: 0, injection_depth: 0, sort_order: 3 },
    { id: 'e4', preset_id: 'preset-rong', identifier: 'sh-close', name: 'Story Close', role: 'system', content: '</story_history>', enabled: true, marker: false, marker_key: null, injection_position: 0, injection_depth: 0, sort_order: 4 },
    { id: 'e5', preset_id: 'preset-rong', identifier: 'last-user', name: 'Last User', role: 'user', content: '{{lastUserMessage}}', enabled: true, marker: false, marker_key: null, injection_position: 0, injection_depth: 0, sort_order: 5 },
  ];
  const messages = [
    makeMessage('sum-1', 'system', 'We escaped the tower together.', 1, { isSummary: true }),
    makeMessage('u1', 'user', 'Earlier filler '.repeat(45), 2),
    makeMessage('a1', 'assistant', 'Earlier response '.repeat(45), 3),
    makeMessage('u2', 'user', 'Let us rest by the river.', 4),
  ];

  const assembled = await assemblePresetPrompt(character, messages, settings, '', undefined, preset, entries);

  const pinnedIdx = assembled.findIndex(m => m.role === 'system' && String(m.content).includes('escaped the tower'));
  const storyIdx = assembled.findIndex(m => String(m.content).includes('<story_history>'));
  assert.ok(pinnedIdx >= 0, 'pinned summary should be a dedicated system message');
  assert.ok(storyIdx > pinnedIdx, 'pinned summary should appear before <story_history>');
  assert.ok(
    !String(assembled[storyIdx].content).includes('escaped the tower'),
    'summary must NOT be formatted as {{char}} inside <story_history>',
  );
  assert.ok(
    !String(assembled[storyIdx].content).includes('[对话总结]'),
    '<story_history> must not contain summary marker',
  );
  assert.ok(
    assembled.some(m => m.role === 'user' && String(m.content).includes('Let us rest by the river.')),
    'latest user message should be preserved in the assembled RONG prompt',
  );
});

test('selectRollingCompactionSplit summarizes older turns and preserves recent verbatim tail', () => {
  const uncovered = [];
  for (let i = 1; i <= 10; i += 1) {
    uncovered.push(makeMessage(`u${i}`, 'user', `User turn ${i}`, i * 2 - 1));
    uncovered.push(makeMessage(`a${i}`, 'assistant', `Assistant turn ${i}`, i * 2));
  }

  const { olderToCompact, recentTail } = selectRollingCompactionSplit(uncovered, 6);
  assert.equal(olderToCompact.length, 8); // turns 1..4 (8 messages)
  assert.equal(recentTail.length, 12); // turns 5..10 (12 messages)
  assert.equal(olderToCompact[0].id, 'u1');
  assert.equal(olderToCompact[olderToCompact.length - 1].id, 'a4');
  assert.equal(recentTail[0].id, 'u5');
  assert.equal(recentTail[recentTail.length - 1].id, 'a10');
});

test('shouldTriggerAutoCompaction respects enabled flag and configurable threshold percent', () => {
  const settings = createBaseSettings({
    context_window: 1000,
    max_tokens: 200, // availableBudget = 800
    auto_compact_enabled: true,
    auto_compact_threshold_percent: 75,
  });
  // remainingHistoryBudget = 800 - 200 = 600; 75% = 450
  assert.equal(shouldTriggerAutoCompaction({ settings, promptBaseTokens: 200, uncoveredTokens: 449 }), false);
  assert.equal(shouldTriggerAutoCompaction({ settings, promptBaseTokens: 200, uncoveredTokens: 450 }), true);
  assert.equal(
    shouldTriggerAutoCompaction({
      settings: { ...settings, auto_compact_enabled: false },
      promptBaseTokens: 200,
      uncoveredTokens: 600,
    }),
    false,
  );
});

test('scheduleAutoCompaction rolls older turns into pinned summary while keeping recent turns verbatim', async () => {
  const db = createTestDb();
  for (let i = 1; i <= 8; i += 1) {
    insertMessage(db, {
      id: `u${i}`,
      role: 'user',
      content: `Long user message number ${i} `.repeat(15),
      seq: i * 2 - 1,
      tokenCount: 80,
    });
    insertMessage(db, {
      id: `a${i}`,
      role: 'assistant',
      content: `Long assistant reply number ${i} `.repeat(15),
      seq: i * 2,
      tokenCount: 80,
    });
  }

  const settings = createBaseSettings({
    context_window: 1000,
    max_tokens: 200,
    auto_compact_enabled: true,
    auto_compact_threshold_percent: 50,
    auto_compact_keep_recent_turns: 4,
  });

  let compactingNotified = 0;
  let capturedSummaryPrompt = '';
  scheduleAutoCompaction(
    db,
    'conv-1',
    settings,
    100,
    () => { compactingNotified += 1; },
    {
      prepareTask: () => ({
        complete: async (messages) => {
          capturedSummaryPrompt = String(messages[0].content);
          return '## 📖 最近发生的事\n我们讨论了前四轮的计划。';
        },
      }),
    },
  );

  // Non-blocking: not yet persisted synchronously before microtask runs
  assert.equal(compactingNotified, 0);
  await waitForCompactionForTests('conv-1');

  assert.equal(compactingNotified, 1);
  assert.equal(isCompactionActive('conv-1'), false);
  const status = getCompactionStatus('conv-1');
  assert.equal(status.status, 'done');
  assert.equal(status.mode, 'auto');
  assert.equal(status.summarizedCount, 8); // turns 1..4
  assert.ok(status.summaryId);

  // Prompt only summarized turns 1..4, not turns 5..8
  assert.ok(capturedSummaryPrompt.includes('number 1'));
  assert.ok(capturedSummaryPrompt.includes('number 4'));
  assert.ok(!capturedSummaryPrompt.includes('number 5'));

  const summaryRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(status.summaryId);
  assert.ok(summaryRow);
  assert.equal(summaryRow.role, 'system');
  const meta = JSON.parse(summaryRow.metadata);
  assert.equal(meta.isSummary, true);
  assert.equal(meta.summaryCoverageVersion, 1);
  assert.equal(meta.autoCompacted, true);
  assert.deepEqual(meta.summarizedIds, ['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4']);

  // Verify next chat turn sees pinned summary + recent verbatim tail (turns 5..8) and excludes compacted turns 1..4
  let sentToLlm = null;
  await runChat(
    'conv-1',
    'Next turn question',
    { ...settings, auto_compact_enabled: false },
    {
      onChunk: () => {},
      onDone: () => {},
      onError: (err) => { throw err; },
    },
    {},
    {
      chatCompletion: async (_settings, messages) => {
        sentToLlm = messages;
        return 'Got it!';
      },
      chatCompletionStream: async () => { throw new Error('unexpected stream'); },
      completeRequest: async () => 'Got it!',
    },
  );

  assert.ok(sentToLlm);
  assert.equal(sentToLlm[1].role, 'system');
  assert.ok(String(sentToLlm[1].content).includes('前四轮的计划'));
  const combined = sentToLlm.map(m => String(m.content)).join('\n');
  assert.ok(!combined.includes('number 1'), 'compacted old turn should not be sent verbatim');
  assert.ok(combined.includes('number 8'), 'recent verbatim turn should still be sent');
  assert.ok(combined.includes('Next turn question'));
});

test('auto-compaction aborts cleanly on SUMMARY_CONFLICT when an older message is edited mid-flight', async () => {
  const db = createTestDb();
  for (let i = 1; i <= 6; i += 1) {
    insertMessage(db, { id: `u${i}`, role: 'user', content: `Turn ${i} `.repeat(20), seq: i * 2 - 1, tokenCount: 80 });
    insertMessage(db, { id: `a${i}`, role: 'assistant', content: `Reply ${i} `.repeat(20), seq: i * 2, tokenCount: 80 });
  }
  const settings = createBaseSettings({
    context_window: 1000,
    max_tokens: 200,
    auto_compact_threshold_percent: 50,
    auto_compact_keep_recent_turns: 3,
  });

  let resolveLlm;
  const llmPromise = new Promise(resolve => { resolveLlm = resolve; });

  scheduleAutoCompaction(db, 'conv-1', settings, 100, undefined, {
    prepareTask: () => ({
      complete: () => llmPromise,
    }),
  });

  // Let microtask start the in-flight job
  await Promise.resolve();
  assert.equal(isCompactionActive('conv-1'), true);

  // Concurrent user edit of an older message while compaction is in flight
  db.prepare("UPDATE messages SET content = 'Edited while compacting' WHERE id = 'u1'").run();

  resolveLlm('Summary generated from stale snapshot');
  await waitForCompactionForTests('conv-1');

  const summaries = db.prepare("SELECT * FROM messages WHERE json_extract(metadata, '$.isSummary') = 1").all();
  assert.equal(summaries.length, 0, 'conflicting compaction must not persist a summary');
  assert.equal(getCompactionStatus('conv-1').status, 'idle');
});

test('single-job guard prevents duplicate compaction and manual compaction supersedes in-flight auto job', async () => {
  const db = createTestDb();
  for (let i = 1; i <= 6; i += 1) {
    insertMessage(db, { id: `u${i}`, role: 'user', content: `Turn ${i} `.repeat(20), seq: i * 2 - 1, tokenCount: 80 });
    insertMessage(db, { id: `a${i}`, role: 'assistant', content: `Reply ${i} `.repeat(20), seq: i * 2, tokenCount: 80 });
  }
  const settings = createBaseSettings({
    context_window: 1000,
    max_tokens: 200,
    auto_compact_threshold_percent: 50,
    auto_compact_keep_recent_turns: 3,
  });

  let prepareCalls = 0;
  let capturedSignal = null;
  let resolveLlm;
  const llmPromise = new Promise(resolve => { resolveLlm = resolve; });

  scheduleAutoCompaction(db, 'conv-1', settings, 100, undefined, {
    prepareTask: () => {
      prepareCalls += 1;
      return {
        complete: (_msgs, signal) => {
          capturedSignal = signal;
          return llmPromise;
        },
      };
    },
  });

  await Promise.resolve();
  assert.equal(prepareCalls, 1);

  // Second auto-compaction trigger while active is ignored
  scheduleAutoCompaction(db, 'conv-1', settings, 100, undefined, {
    prepareTask: () => {
      prepareCalls += 1;
      return { complete: async () => 'should not run' };
    },
  });
  await Promise.resolve();
  assert.equal(prepareCalls, 1);

  // Manual summarization supersedes the in-flight auto job
  const manualHandle = beginManualCompaction('conv-1');
  assert.equal(capturedSignal.aborted, true, 'in-flight auto job signal should be aborted by manual compaction');

  // Even if the superseded auto LLM promise resolves later, it must NOT write to DB
  resolveLlm('Stale auto summary');
  await waitForCompactionForTests('conv-1');
  const summariesAfterAuto = db.prepare("SELECT * FROM messages WHERE json_extract(metadata, '$.isSummary') = 1").all();
  assert.equal(summariesAfterAuto.length, 0);

  endManualCompaction('conv-1', manualHandle, { status: 'done', summaryId: 'manual-1', summarizedCount: 12 });
  assert.equal(getCompactionStatus('conv-1').mode, 'manual');
  assert.equal(getCompactionStatus('conv-1').summaryId, 'manual-1');
});

test('auto-compaction skips gracefully when disabled, unconfigured, or background LLM fails', async () => {
  const db = createTestDb();
  for (let i = 1; i <= 6; i += 1) {
    insertMessage(db, { id: `u${i}`, role: 'user', content: `Turn ${i} `.repeat(20), seq: i * 2 - 1, tokenCount: 80 });
    insertMessage(db, { id: `a${i}`, role: 'assistant', content: `Reply ${i} `.repeat(20), seq: i * 2, tokenCount: 80 });
  }
  const settings = createBaseSettings({
    context_window: 1000,
    max_tokens: 200,
    auto_compact_threshold_percent: 50,
    auto_compact_keep_recent_turns: 3,
  });

  // 1. Disabled in settings
  let called = false;
  scheduleAutoCompaction(db, 'conv-1', { ...settings, auto_compact_enabled: false }, 100, () => { called = true; }, {
    prepareTask: () => { called = true; return null; },
  });
  await Promise.resolve();
  assert.equal(called, false);

  // 2. No background LLM configured
  scheduleAutoCompaction(db, 'conv-1', settings, 100, () => { called = true; }, {
    prepareTask: () => null,
  });
  await Promise.resolve();
  assert.equal(called, false);
  assert.equal(getCompactionStatus('conv-1').status, 'idle');

  // 3. Background LLM fails
  scheduleAutoCompaction(db, 'conv-1', settings, 100, undefined, {
    prepareTask: () => ({
      complete: async () => { throw new Error('Upstream 503'); },
    }),
  });
  await waitForCompactionForTests('conv-1');
  assert.equal(isCompactionActive('conv-1'), false);
  assert.equal(getCompactionStatus('conv-1').status, 'failed');
});

test('SSE client handles compacting event and settings schema/loader validate auto-compaction fields', () => {
  let compactingFired = 0;
  handleChatSseEvent('compacting', JSON.stringify({ status: 'compacting' }), {
    onChunk: () => {},
    onMemoryExtracting: () => {},
    onCompacting: () => { compactingFired += 1; },
    getErrorMessage: () => 'err',
  });
  assert.equal(compactingFired, 1);

  const valid = settingsUpdateSchema.safeParse({
    auto_compact_enabled: false,
    auto_compact_threshold_percent: 80,
    auto_compact_keep_recent_turns: 8,
  });
  assert.equal(valid.success, true);

  const invalidThreshold = settingsUpdateSchema.safeParse({ auto_compact_threshold_percent: 10 });
  assert.equal(invalidThreshold.success, false);

  const invalidTurns = settingsUpdateSchema.safeParse({ auto_compact_keep_recent_turns: 0 });
  assert.equal(invalidTurns.success, false);

  // loadSettings clamps / falls back on invalid stored values
  const db = createTestDb();
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_compact_enabled', 'false')").run();
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_compact_threshold_percent', '999')").run();
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_compact_keep_recent_turns', '0')").run();
  const loaded = loadSettings();
  assert.equal(loaded.auto_compact_enabled, false);
  assert.equal(loaded.auto_compact_threshold_percent, DEFAULT_SETTINGS.auto_compact_threshold_percent);
  assert.equal(loaded.auto_compact_keep_recent_turns, DEFAULT_SETTINGS.auto_compact_keep_recent_turns);
});
