const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { installMemoryOnlyTestGuard } = require('./helpers/memory-only-test-guard.cjs');

installMemoryOnlyTestGuard(test);
require('./helpers/register-ts-loader.cjs').registerTsLoader();

const { __migrateForTests, __setDbForTests } = require('../src/lib/db.ts');
const {
  listChatRooms,
  getChatRoomById,
  createChatRoom,
  updateChatRoom,
  addChatRoomMember,
  updateChatRoomMember,
  removeChatRoomMember,
  reorderChatRoomMembers,
  deleteChatRoom,
  extractMentionedCharacterIds,
  selectRoomSpeakers,
  DEFAULT_MAX_AUTO_TURNS,
} = require('../src/lib/chat-rooms.ts');
const { renderRoomPromptSection } = require('../src/lib/chat-prompt.ts');
const { buildHistoryMessages } = require('../src/lib/prompt-messages.ts');
const { runChat } = require('../src/lib/chat-engine.ts');
const { loadPendingMemoryExtractionBatch } = require('../src/lib/memory-extraction-scope.ts');
const { GET: getConversations, POST: postConversation } = require('../src/app/api/conversations/route.ts');

function createMigratedDb(t) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  __migrateForTests(db);
  __setDbForTests(db);
  t.after(() => {
    __setDbForTests(null);
    db.close();
  });
  return db;
}

function seedCharacters(db) {
  const insert = db.prepare(`
    INSERT INTO characters (id, name, avatar_url, personality, scenario, system_prompt, memory_chat_injection_mode)
    VALUES (?, ?, ?, ?, ?, ?, 'full')
  `);
  insert.run('char-alice', 'Alice', '/avatars/alice.png', 'Curious scientist', 'Lab', 'You are Alice.');
  insert.run('char-bob', 'Bob', '/avatars/bob.png', 'Calm philosopher', 'Library', 'You are Bob.');
  insert.run('char-cara', 'Cara', '/avatars/cara.png', 'Witty musician', 'Studio', 'You are Cara.');
}

function baseSettings() {
  return {
    api_url: 'http://127.0.0.1:1/v1',
    api_key: 'test-key',
    model: 'test-model',
    temperature: 0.7,
    max_tokens: 512,
    streaming: false,
    memory_inject: true,
    memory_auto_extract: false,
    memory_interval: 5,
    memory_trigger_interval_enabled: false,
    memory_trigger_keyword_enabled: false,
    memory_trigger_keywords: '',
    memory_trigger_time_enabled: false,
    memory_trigger_time_hours: 24,
    limit_inject: false,
    show_timestamps: false,
    render_markdown: false,
    reasoning_effort: 'default',
    memory_engine: {
      enabled: true,
      chat_injection_mode: 'full',
      memory_package_token_budget: 4000,
      profile_token_budget: 1000,
      pinned_token_budget: 1000,
      open_threads_token_budget: 500,
      retrieval_token_budget: 1500,
    },
  };
}

test('additive migration creates chat_rooms, chat_room_members, room_id, speaker_character_id and preserves character_groups', t => {
  const db = createMigratedDb(t);

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
  assert.ok(tables.includes('chat_rooms'));
  assert.ok(tables.includes('chat_room_members'));
  assert.ok(tables.includes('character_groups'));

  const convCols = db.prepare('PRAGMA table_info(conversations)').all().map(c => c.name);
  assert.ok(convCols.includes('room_id'));

  const msgCols = db.prepare('PRAGMA table_info(messages)').all().map(c => c.name);
  assert.ok(msgCols.includes('speaker_character_id'));

  // Re-running migration is idempotent
  __migrateForTests(db);
});

test('room and member CRUD enforces >= 2 members, supports mute/reorder, and cleans up on delete without deleting characters', t => {
  const db = createMigratedDb(t);
  seedCharacters(db);

  // Rejects < 2 members
  assert.throws(() => createChatRoom(db, {
    name: 'Too Small',
    member_ids: ['char-alice'],
  }));

  const room = createChatRoom(db, {
    name: 'Midnight Salon',
    scenario: 'A cozy tea room overlooking the harbor.',
    turn_mode: 'round_robin',
    max_auto_turns: 3,
    member_ids: ['char-alice', 'char-bob'],
  });
  assert.equal(room.name, 'Midnight Salon');
  assert.equal(room.turn_mode, 'round_robin');
  assert.equal(room.members.length, 2);
  assert.deepEqual(room.members.map(m => m.character_id), ['char-alice', 'char-bob']);

  // Cannot remove when only 2 members exist
  assert.throws(() => removeChatRoomMember(db, room.id, 'char-bob'));

  // Add third member, mute, reorder, then remove anchor member
  const withCara = addChatRoomMember(db, room.id, { character_id: 'char-cara', muted: false });
  assert.equal(withCara.members.length, 3);

  const mutedBob = updateChatRoomMember(db, room.id, 'char-bob', { muted: true });
  assert.equal(mutedBob.members.find(m => m.character_id === 'char-bob').muted, true);

  const reordered = reorderChatRoomMembers(db, room.id, ['char-cara', 'char-alice', 'char-bob']);
  assert.deepEqual(reordered.members.map(m => m.character_id), ['char-cara', 'char-alice', 'char-bob']);

  // Create a conversation anchored to char-alice, then remove char-alice -> anchor rebinds to remaining member
  db.prepare(`
    INSERT INTO conversations (id, character_id, room_id, title)
    VALUES ('conv-room-1', 'char-alice', ?, 'Salon Thread')
  `).run(room.id);

  const afterRemove = removeChatRoomMember(db, room.id, 'char-alice');
  assert.deepEqual(afterRemove.members.map(m => m.character_id), ['char-cara', 'char-bob']);
  const convRow = db.prepare('SELECT character_id FROM conversations WHERE id = ?').get('conv-room-1');
  assert.notEqual(convRow.character_id, 'char-alice');
  assert.ok(['char-cara', 'char-bob'].includes(convRow.character_id));

  // Update room metadata
  const updated = updateChatRoom(db, room.id, { name: 'Harbor Salon', turn_mode: 'auto' });
  assert.equal(updated.name, 'Harbor Salon');
  assert.equal(updated.turn_mode, 'auto');
  assert.equal(listChatRooms(db).length, 1);

  // Delete room: removes room + conversations, keeps characters intact
  const deleted = deleteChatRoom(db, room.id);
  assert.equal(deleted.deleted, true);
  assert.deepEqual(deleted.conversationIds, ['conv-room-1']);
  assert.equal(getChatRoomById(db, room.id), null);
  assert.equal(db.prepare('SELECT COUNT(*) as c FROM conversations WHERE room_id = ?').get(room.id).c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) as c FROM characters').get().c, 3);
});

test('/api/conversations isolates room conversations from single-character queries', async t => {
  const db = createMigratedDb(t);
  seedCharacters(db);

  const room = createChatRoom(db, {
    name: 'Study Group',
    member_ids: ['char-alice', 'char-bob'],
  });

  // Create a single-character conversation for Alice
  const singleRes = await postConversation(new Request('http://localhost/api/conversations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ character_id: 'char-alice', title: 'Solo Alice' }),
  }));
  assert.equal(singleRes.status, 201);
  const singleConv = await singleRes.json();
  assert.equal(singleConv.room_id ?? null, null);

  // Create a room conversation
  const roomRes = await postConversation(new Request('http://localhost/api/conversations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ room_id: room.id, title: 'Group Thread' }),
  }));
  assert.equal(roomRes.status, 201);
  const roomConv = await roomRes.json();
  assert.equal(roomConv.room_id, room.id);

  // Querying by character_id must NOT include the room conversation
  const aliceUrl = new URL('http://localhost/api/conversations?character_id=char-alice');
  const aliceReq = { nextUrl: aliceUrl };
  const aliceList = await (await getConversations(aliceReq)).json();
  assert.deepEqual(aliceList.map(c => c.id), [singleConv.id]);

  // Querying by room_id returns ONLY the room conversation
  const roomUrl = new URL(`http://localhost/api/conversations?room_id=${room.id}`);
  const roomReq = { nextUrl: roomUrl };
  const roomList = await (await getConversations(roomReq)).json();
  assert.deepEqual(roomList.map(c => c.id), [roomConv.id]);
});

test('turn orchestration handles @mention, round_robin, auto, mute skipping, and default reply cap', () => {
  const members = [
    { id: 'char-alice', name: 'Alice', muted: false },
    { id: 'char-bob', name: 'Bob', muted: true },
    { id: 'char-cara', name: 'Cara', muted: false },
  ];

  // @mention skips muted Bob and picks Cara
  assert.deepEqual(extractMentionedCharacterIds('Hey @Bob and @Cara, what do you think?', members), ['char-cara']);

  const mentionPicks = selectRoomSpeakers({
    turnMode: 'mention',
    maxAutoTurns: 3,
    members,
    userContent: 'Hi @Cara',
    messages: [],
  });
  assert.deepEqual(mentionPicks, ['char-cara']);

  // Explicit speaker override wins
  const explicitPicks = selectRoomSpeakers({
    turnMode: 'round_robin',
    maxAutoTurns: 3,
    members,
    userContent: 'Hello everyone',
    explicitSpeakerId: 'char-cara',
    messages: [],
  });
  assert.deepEqual(explicitPicks, ['char-cara']);

  // Round-robin advances past last speaker and skips muted Bob
  const rrPicks = selectRoomSpeakers({
    turnMode: 'round_robin',
    maxAutoTurns: 2,
    members,
    userContent: 'Next!',
    messages: [{ role: 'assistant', content: 'Hi', speaker_character_id: 'char-alice' }],
  });
  assert.deepEqual(rrPicks, ['char-cara', 'char-alice']);

  // Default cap is 3
  assert.equal(DEFAULT_MAX_AUTO_TURNS, 3);
  const manyMembers = [
    { id: 'c1', name: 'One', muted: false },
    { id: 'c2', name: 'Two', muted: false },
    { id: 'c3', name: 'Three', muted: false },
    { id: 'c4', name: 'Four', muted: false },
  ];
  const capped = selectRoomSpeakers({
    turnMode: 'mention',
    maxAutoTurns: 3,
    members: manyMembers,
    userContent: '@One @Two @Three @Four',
    messages: [],
  });
  assert.deepEqual(capped, ['c1', 'c2', 'c3']);
});

test('prompt assembly includes room roster/scenario and buildHistoryMessages prefixes multi-speaker assistant turns', async () => {
  const roomSection = renderRoomPromptSection(
    {
      id: 'char-alice',
      name: 'Alice',
      basic_info: 'Physicist',
      personality: 'Curious',
      scenario: '',
      greeting: '',
      example_dialogue: '',
      system_prompt: 'Stay in character.',
      other_info: '',
    },
    {
      roomName: 'Midnight Salon',
      roomScenario: 'Rain patters on the harbor windows.',
      participants: [
        { id: 'char-alice', name: 'Alice', personality: 'Curious scientist', isActiveSpeaker: true },
        { id: 'char-bob', name: 'Bob', personality: 'Calm philosopher', isActiveSpeaker: false },
      ],
      speakerNamesById: { 'char-alice': 'Alice', 'char-bob': 'Bob' },
    },
  );

  assert.match(roomSection, /Midnight Salon/);
  assert.match(roomSection, /Rain patters on the harbor windows/);
  assert.match(roomSection, /Alice/);
  assert.match(roomSection, /Bob/);

  const rawHistory = [
    { role: 'user', content: 'Hello both!', metadata: {} },
    { role: 'assistant', content: 'Welcome in.', metadata: {}, speaker_character_id: 'char-alice' },
    { role: 'assistant', content: 'Good evening.', metadata: {}, speaker_character_id: 'char-bob' },
  ];

  // Multi-speaker mode prefixes assistant turns
  const { history: groupHistory } = await buildHistoryMessages(
    rawHistory,
    baseSettings(),
    undefined,
    0,
    { 'char-alice': 'Alice', 'char-bob': 'Bob' },
  );
  assert.equal(groupHistory[0].content, 'Hello both!');
  assert.equal(groupHistory[1].content, '[Alice] Welcome in.');
  assert.equal(groupHistory[2].content, '[Bob] Good evening.');

  // Single-character mode (no speakerNamesById) leaves history untouched
  const { history: soloHistory } = await buildHistoryMessages(rawHistory, baseSettings(), undefined, 0);
  assert.equal(soloHistory[1].content, 'Welcome in.');
});

test('runChat orchestrates multi-speaker turns, isolates per-speaker memories/works, supports abort and regenerate', async t => {
  const db = createMigratedDb(t);
  seedCharacters(db);

  // Seed distinct memories & works for Alice vs Bob to verify zero cross-character contamination
  db.prepare(`
    INSERT INTO memories (id, character_id, content, category, status, pinned)
    VALUES
      ('mem-alice', 'char-alice', 'ALICE_SECRET_MEMORY_XYZ', '事实', 'active', 1),
      ('mem-bob', 'char-bob', 'BOB_SECRET_MEMORY_999', '事实', 'active', 1)
  `).run();
  db.prepare(`
    INSERT INTO character_works (id, character_id, work_type, title, status, first_seen_at, created_at, updated_at)
    VALUES
      ('work-alice', 'char-alice', 'book', 'Quantum Alice Book', 'watched', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
      ('work-bob', 'char-bob', 'book', 'Stoic Bob Book', 'watched', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
  `).run();

  const room = createChatRoom(db, {
    name: 'Research Lounge',
    scenario: 'Late night brainstorming.',
    turn_mode: 'mention',
    max_auto_turns: 3,
    member_ids: ['char-alice', 'char-bob', 'char-cara'],
  });
  db.prepare(`
    INSERT INTO conversations (id, character_id, room_id, title)
    VALUES ('conv-group', 'char-alice', ?, 'Brainstorm')
  `).run(room.id);

  const capturedPrompts = [];
  const speakerEvents = [];
  const turnDoneEvents = [];

  const mockLlm = {
    async chatCompletion(_settings, messages) {
      const system = messages[0].content;
      capturedPrompts.push({ system, messages });
      if (system.includes('You are Alice.')) {
        // Intentionally include leading [Alice]: prefix to verify stripping
        return '[Alice]: Hello from Alice!';
      }
      if (system.includes('You are Bob.')) {
        return 'Greetings from Bob!';
      }
      return 'Default reply';
    },
  };

  await runChat(
    'conv-group',
    '@Alice @Bob share your thoughts!',
    baseSettings(),
    {
      onChunk() {},
      onSpeaker(info) { speakerEvents.push(info); },
      onTurnDone(info) { turnDoneEvents.push(info); },
      onDone() {},
      onError(err) { throw err; },
    },
    {},
    mockLlm,
  );

  // Two speakers replied in order: Alice then Bob
  assert.deepEqual(speakerEvents.map(e => e.character_id), ['char-alice', 'char-bob']);
  assert.equal(turnDoneEvents.length, 2);

  // Verify persisted messages and speaker_character_id + stripped prefix
  const msgs = db.prepare('SELECT id, role, content, speaker_character_id, metadata FROM messages WHERE conversation_id = ? ORDER BY seq ASC').all('conv-group');
  assert.equal(msgs.length, 3);
  assert.equal(msgs[0].role, 'user');
  assert.equal(msgs[1].speaker_character_id, 'char-alice');
  assert.equal(msgs[1].content, 'Hello from Alice!');
  assert.equal(msgs[2].speaker_character_id, 'char-bob');
  assert.equal(msgs[2].content, 'Greetings from Bob!');

  // Verify per-speaker memory and works catalog isolation
  const alicePrompt = JSON.stringify(capturedPrompts[0].messages);
  assert.match(alicePrompt, /ALICE_SECRET_MEMORY_XYZ/);
  assert.match(alicePrompt, /Quantum Alice Book/);
  assert.doesNotMatch(alicePrompt, /BOB_SECRET_MEMORY_999/);
  assert.doesNotMatch(alicePrompt, /Stoic Bob Book/);

  const bobPrompt = JSON.stringify(capturedPrompts[1].messages);
  assert.match(bobPrompt, /BOB_SECRET_MEMORY_999/);
  assert.match(bobPrompt, /Stoic Bob Book/);
  assert.doesNotMatch(bobPrompt, /ALICE_SECRET_MEMORY_XYZ/);
  assert.doesNotMatch(bobPrompt, /Quantum Alice Book/);
  // Bob's history sees Alice's reply prefixed with [Alice]
  assert.ok(capturedPrompts[1].messages.some(m => m.role === 'assistant' && m.content === '[Alice] Hello from Alice!'));

  // Verify memory extraction scoping isolates assistant messages per speaker
  const aliceBatch = loadPendingMemoryExtractionBatch(db, 'conv-group', 'char-alice');
  assert.deepEqual(
    aliceBatch.extractionMessages.filter(m => m.role === 'assistant').map(m => m.speaker_character_id),
    ['char-alice'],
  );
  const bobBatch = loadPendingMemoryExtractionBatch(db, 'conv-group', 'char-bob');
  assert.deepEqual(
    bobBatch.extractionMessages.filter(m => m.role === 'assistant').map(m => m.speaker_character_id),
    ['char-bob'],
  );

  // Verify regenerate preserves original speaker_character_id (Bob) and version history
  const bobMsgId = msgs[2].id;
  const regenSpeakers = [];
  await runChat(
    'conv-group',
    '',
    baseSettings(),
    {
      onChunk() {},
      onSpeaker(info) { regenSpeakers.push(info.character_id); },
      onDone() {},
      onError(err) { throw err; },
    },
    { skipUserInsert: true, regenerateAssistantId: bobMsgId },
    {
      async chatCompletion() {
        return 'Bob revised reply!';
      },
    },
  );
  assert.deepEqual(regenSpeakers, ['char-bob']);
  const updatedBob = db.prepare('SELECT content, speaker_character_id, metadata FROM messages WHERE id = ?').get(bobMsgId);
  assert.equal(updatedBob.speaker_character_id, 'char-bob');
  assert.equal(updatedBob.content, 'Bob revised reply!');
  const bobMeta = JSON.parse(updatedBob.metadata);
  assert.equal(bobMeta.versions.length, 2);
  assert.equal(bobMeta.activeVersion, 1);

  // Verify AbortSignal stops multi-turn loop after the first speaker
  const controller = new AbortController();
  const abortedSpeakers = [];
  await runChat(
    'conv-group',
    '@Alice @Bob @Cara respond!',
    baseSettings(),
    {
      onChunk() {},
      onSpeaker(info) { abortedSpeakers.push(info.character_id); },
      onTurnDone() { controller.abort(); },
      onDone() {},
      onError(err) { throw err; },
    },
    { signal: controller.signal },
    {
      async chatCompletion() {
        return 'First speaker only.';
      },
    },
  );
  assert.deepEqual(abortedSpeakers, ['char-alice']);
});
