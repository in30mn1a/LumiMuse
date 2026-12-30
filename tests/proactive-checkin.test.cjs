const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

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

function requireFreshWithMocks(modulePath, mocks) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const resolved = require.resolve(modulePath);
    delete require.cache[resolved];
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

function createTempDbContext() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumimuse-proactive-'));
  const prevCwd = process.cwd();
  process.chdir(dir);

  const dbModPath = require.resolve('../src/lib/db.ts');
  delete require.cache[dbModPath];
  const dbMod = require('../src/lib/db.ts');
  const db = dbMod.getDb();

  return {
    db,
    dir,
    cleanup() {
      try {
        const proactiveModPath = require.resolve('../src/lib/proactive-checkin.ts');
        if (require.cache[proactiveModPath]?.exports?.stopProactiveSchedulerForTests) {
          require.cache[proactiveModPath].exports.stopProactiveSchedulerForTests();
        }
      } catch {
        /* ignore */
      }
      try { db.close(); } catch { /* ignore */ }
      process.chdir(prevCwd);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedCharacterAndConversation(db, opts = {}) {
  const now = opts.now || new Date('2026-12-30T15:00:00.000Z');
  const charId = opts.characterId || 'char-proactive-1';
  const convId = opts.conversationId || 'conv-proactive-1';
  const lastMsgIso = opts.lastMsgIso || new Date(now.getTime() - 5 * 60 * 60 * 1000).toISOString();

  db.prepare(`
    INSERT INTO characters (
      id, name, system_prompt, personality,
      proactive_enabled, proactive_idle_minutes, proactive_quiet_start, proactive_quiet_end,
      proactive_daily_cap, proactive_trigger_idle, proactive_trigger_open_threads,
      background_provider_id, background_model, background_reasoning_by_model,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    charId,
    opts.name || 'Luna',
    'You are Luna, a warm companion.',
    'Warm and attentive',
    opts.proactive_enabled ?? 1,
    opts.proactive_idle_minutes ?? 240,
    opts.proactive_quiet_start ?? '',
    opts.proactive_quiet_end ?? '',
    opts.proactive_daily_cap ?? 2,
    opts.proactive_trigger_idle ?? 1,
    opts.proactive_trigger_open_threads ?? 1,
    opts.background_provider_id ?? 'prov-bg',
    opts.background_model ?? 'bg-fast-model',
    JSON.stringify(opts.background_reasoning_by_model ?? { 'bg-fast-model': 'low' }),
    lastMsgIso,
    lastMsgIso,
  );

  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at, unread_count)
    VALUES (?, ?, ?, ?, ?, 0)
  `).run(convId, charId, opts.title || 'Evening Chat', lastMsgIso, lastMsgIso);

  if (opts.seedMessages !== false) {
    db.prepare(`
      INSERT INTO messages (id, conversation_id, role, content, seq, metadata, created_at)
      VALUES (?, ?, 'user', ?, 1, '{}', ?)
    `).run(`msg-u-${convId}`, convId, 'I have a big presentation tomorrow morning!', lastMsgIso);

    db.prepare(`
      INSERT INTO messages (id, conversation_id, role, content, seq, metadata, created_at)
      VALUES (?, ?, 'assistant', ?, 2, '{}', ?)
    `).run(`msg-a-${convId}`, convId, 'Good luck tomorrow! Tell me how it goes.', lastMsgIso);
  }

  return { charId, convId, now };
}

test('quiet hours helper handles same-day, overnight, and timezone conversion', () => {
  const { isWithinQuietHours, getLocalDayRangeToUtc } = require('../src/lib/chat-time.ts');

  // 2026-12-30T15:30:00Z is 00:30 on Dec 31 in Asia/Tokyo (+9)
  const utcDate = new Date('2026-12-30T15:30:00.000Z');
  assert.equal(isWithinQuietHours(utcDate, '23:00', '08:00', 'Asia/Tokyo'), true);
  // Same instant in America/Los_Angeles (-8) is 07:30 on Dec 30
  assert.equal(isWithinQuietHours(utcDate, '23:00', '08:00', 'America/Los_Angeles'), true);
  assert.equal(isWithinQuietHours(utcDate, '23:00', '07:00', 'America/Los_Angeles'), false);
  // Same-day window 14:00-17:00 in UTC
  assert.equal(isWithinQuietHours(utcDate, '14:00', '17:00', 'UTC'), true);
  assert.equal(isWithinQuietHours(utcDate, '09:00', '12:00', 'UTC'), false);
  // Unconfigured quiet hours => never quiet
  assert.equal(isWithinQuietHours(utcDate, null, null, 'UTC'), false);

  const [startIso, endIso] = getLocalDayRangeToUtc(utcDate, 'UTC');
  assert.equal(startIso, '2026-12-30T00:00:00.000Z');
  assert.equal(endIso, '2026-12-30T23:59:59.999Z');
});

test('eligibility respects opt-in default, idle gap, quiet hours, daily cap, unanswered limit, and triggers', () => {
  const ctx = createTempDbContext();
  try {
    const { db } = ctx;
    const now = new Date('2026-12-30T15:00:00.000Z');

    // Set timezone in settings
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('client_timezone', 'UTC')").run();

    const proactiveMod = requireFreshWithMocks('../src/lib/proactive-checkin.ts', {
      '@/lib/db': { getDb: () => db },
    });

    // 1. Disabled character -> not eligible
    seedCharacterAndConversation(db, { characterId: 'c-disabled', conversationId: 'conv-disabled', proactive_enabled: 0, now });
    const rowDisabled = db.prepare('SELECT * FROM characters WHERE id = ?').get('c-disabled');
    assert.equal(proactiveMod.evaluateCharacterEligibility(db, rowDisabled, { now, timeZone: 'UTC' }).eligible, false);

    // 2. Below idle gap -> not eligible
    seedCharacterAndConversation(db, {
      characterId: 'c-recent',
      conversationId: 'conv-recent',
      proactive_enabled: 1,
      proactive_idle_minutes: 240,
      lastMsgIso: new Date(now.getTime() - 60 * 60 * 1000).toISOString(),
      now,
    });
    const rowRecent = db.prepare('SELECT * FROM characters WHERE id = ?').get('c-recent');
    assert.equal(proactiveMod.evaluateCharacterEligibility(db, rowRecent, { now, timeZone: 'UTC' }).reason, 'idle_threshold_not_met');

    // 3. Inside quiet hours -> not eligible
    seedCharacterAndConversation(db, {
      characterId: 'c-quiet',
      conversationId: 'conv-quiet',
      proactive_enabled: 1,
      proactive_quiet_start: '14:00',
      proactive_quiet_end: '16:00',
      now,
    });
    const rowQuiet = db.prepare('SELECT * FROM characters WHERE id = ?').get('c-quiet');
    assert.equal(proactiveMod.evaluateCharacterEligibility(db, rowQuiet, { now, timeZone: 'UTC' }).reason, 'quiet_hours');

    // 4. Open-threads-only trigger without open threads -> not eligible; with open_thread memory -> eligible
    seedCharacterAndConversation(db, {
      characterId: 'c-threads',
      conversationId: 'conv-threads',
      proactive_enabled: 1,
      proactive_trigger_idle: 0,
      proactive_trigger_open_threads: 1,
      now,
    });
    const rowThreads = db.prepare('SELECT * FROM characters WHERE id = ?').get('c-threads');
    assert.equal(proactiveMod.evaluateCharacterEligibility(db, rowThreads, { now, timeZone: 'UTC' }).reason, 'no_open_threads');

    db.prepare(`
      INSERT INTO memories (id, character_id, content, category, memory_kind, status, importance, created_at, updated_at)
      VALUES ('mem-ot-1', 'c-threads', 'User has a big presentation tomorrow morning', 'event', 'open_thread', 'active', 4, ?, ?)
    `).run(now.toISOString(), now.toISOString());

    const resThreads = proactiveMod.evaluateCharacterEligibility(db, rowThreads, { now, timeZone: 'UTC' });
    assert.equal(resThreads.eligible, true);
    assert.equal(resThreads.triggerReason, 'open_thread');

    // 5. Unanswered proactive message blocks another check-in until user replies
    const prevIso = new Date(now.getTime() - 4.5 * 60 * 60 * 1000).toISOString();
    db.prepare(`
      INSERT INTO messages (id, conversation_id, role, content, seq, metadata, created_at)
      VALUES ('msg-pro-1', 'conv-threads', 'assistant', 'How did the presentation go?', 3, '{"proactive":true}', ?)
    `).run(prevIso);
    assert.equal(proactiveMod.evaluateCharacterEligibility(db, rowThreads, { now, timeZone: 'UTC' }).reason, 'unanswered_proactive_exists');

    // User replies 4.2 hours ago -> unanswered check clears
    const userReplyIso = new Date(now.getTime() - 4.2 * 60 * 60 * 1000).toISOString();
    db.prepare(`
      INSERT INTO messages (id, conversation_id, role, content, seq, metadata, created_at)
      VALUES ('msg-u-reply', 'conv-threads', 'user', 'It went great!', 4, '{}', ?)
    `).run(userReplyIso);
    assert.equal(proactiveMod.evaluateCharacterEligibility(db, rowThreads, { now, timeZone: 'UTC' }).eligible, true);

    // 6. Daily cap blocks once reached (already 1 proactive message sent today, add a second)
    const secondProIso = new Date(now.getTime() - 4.4 * 60 * 60 * 1000).toISOString();
    db.prepare(`
      INSERT INTO messages (id, conversation_id, role, content, seq, metadata, created_at)
      VALUES ('msg-pro-2', 'conv-threads', 'assistant', 'Another check-in earlier today', 3, '{"proactive":true}', ?)
    `).run(secondProIso);
    assert.equal(proactiveMod.evaluateCharacterEligibility(db, rowThreads, { now, timeZone: 'UTC' }).reason, 'daily_cap_reached');
  } finally {
    ctx.cleanup();
  }
});

test('processProactiveCheckinBatch uses background model, persists proactive metadata without synthetic user msg, increments unread, and is idempotent on lease recovery', async () => {
  const ctx = createTempDbContext();
  try {
    const { db } = ctx;
    const { charId, convId, now } = seedCharacterAndConversation(db, {
      now: new Date(),
      proactive_enabled: 1,
      proactive_idle_minutes: 120,
      background_provider_id: 'prov-bg-custom',
      background_model: 'bg-model-x',
    });

    db.prepare(`
      INSERT INTO character_memory_profiles (character_id, open_threads, updated_at)
      VALUES (?, ?, ?)
    `).run(charId, JSON.stringify(['Follow up on the morning presentation']), now.toISOString());

    const prepareCalls = [];
    const llmCalls = [];

    const proactiveMod = requireFreshWithMocks('../src/lib/proactive-checkin.ts', {
      '@/lib/db': { getDb: () => db },
      '@/lib/settings': { loadSettings: () => ({ client_timezone: 'UTC' }) },
    });

    // Enqueue via evaluator
    const evalFirst = proactiveMod.evaluateProactiveCheckins(db, { now });
    assert.equal(evalFirst.enqueued, 1);

    // Running evaluator again while task is pending should not enqueue duplicate
    assert.equal(proactiveMod.evaluateProactiveCheckins(db, { now }).enqueued, 0);

    // Process batch with injected prepareTask & dispatchPush
    const batchResult = await proactiveMod.processProactiveCheckinBatch({
      db,
      now,
      prepareTask: (input) => {
        prepareCalls.push(input);
        return {
          complete: async (messages) => {
            llmCalls.push(messages);
            return 'Hey! How did your presentation go this morning?';
          },
        };
      },
      dispatchPush: async () => ({ sent: 0, removed: 0 }),
    });

    assert.equal(batchResult.sent, 1);
    assert.equal(prepareCalls.length, 1);
    assert.equal(prepareCalls[0].task, 'proactive');
    assert.equal(prepareCalls[0].characterId, charId);

    // Verify prompt includes open thread context
    assert.equal(llmCalls.length, 1);
    assert.match(llmCalls[0][0].content, /Follow up on the morning presentation/);

    // Verify messages table: still 1 user message (no synthetic user message), 2 assistant messages
    const msgs = db.prepare('SELECT role, content, metadata FROM messages WHERE conversation_id = ? ORDER BY seq ASC').all(convId);
    assert.equal(msgs.length, 3);
    assert.equal(msgs.filter(m => m.role === 'user').length, 1);
    const lastMsg = msgs[2];
    assert.equal(lastMsg.role, 'assistant');
    assert.equal(lastMsg.content, 'Hey! How did your presentation go this morning?');
    const meta = JSON.parse(lastMsg.metadata);
    assert.equal(meta.proactive, true);
    assert.equal(meta.proactive_trigger, 'idle_and_open_thread');
    assert.ok(meta.proactive_task_id);

    // Verify unread_count incremented
    const conv = db.prepare('SELECT unread_count, last_read_at FROM conversations WHERE id = ?').get(convId);
    assert.equal(conv.unread_count, 1);

    // Simulate crash/restart lease recovery on an already-committed task: must NOT duplicate message
    const taskRow = db.prepare('SELECT id, result_message_id FROM proactive_checkin_tasks WHERE character_id = ?').get(charId);
    assert.ok(taskRow.result_message_id);
    db.prepare(`
      UPDATE proactive_checkin_tasks
      SET status = 'processing', claim_token = 'stale-token', lease_expires_at = datetime('now', '-10 minutes')
      WHERE id = ?
    `).run(taskRow.id);

    const recovered = proactiveMod.recoverStaleProactiveTasks(db);
    assert.equal(recovered, 1);

    await proactiveMod.processProactiveCheckinBatch({
      db,
      now,
      prepareTask: () => {
        throw new Error('Should not invoke LLM for already-committed task');
      },
      dispatchPush: async () => ({ sent: 0, removed: 0 }),
    });
    const msgsAfterRecovery = db.prepare('SELECT id FROM messages WHERE conversation_id = ?').all(convId);
    assert.equal(msgsAfterRecovery.length, 3, 'lease recovery must not duplicate already-committed proactive message');

    // Mark conversation as read clears unread_count
    const readRes = proactiveMod.markConversationAsRead(db, convId);
    assert.equal(readRes.updated, true);
    const convAfterRead = db.prepare('SELECT unread_count, last_read_at FROM conversations WHERE id = ?').get(convId);
    assert.equal(convAfterRead.unread_count, 0);
    assert.ok(convAfterRead.last_read_at);
  } finally {
    ctx.cleanup();
  }
});

test('character API, proactive updates API, read API, and push subscriptions API roundtrip', async () => {
  const ctx = createTempDbContext();
  try {
    const { db } = ctx;
    const { NextRequest } = require('next/server');

    const charactersRoute = requireFreshWithMocks('../src/app/api/characters/route.ts', {
      '@/lib/db': { getDb: () => db },
    });
    const characterIdRoute = requireFreshWithMocks('../src/app/api/characters/[id]/route.ts', {
      '@/lib/db': { getDb: () => db },
    });
    const readRoute = requireFreshWithMocks('../src/app/api/conversations/[id]/read/route.ts', {
      '@/lib/db': { getDb: () => db },
    });
    const updatesRoute = requireFreshWithMocks('../src/app/api/proactive/updates/route.ts', {
      '@/lib/db': { getDb: () => db },
    });
    const pushRoute = requireFreshWithMocks('../src/app/api/push/subscriptions/route.ts', {
      '@/lib/db': { getDb: () => db },
    });

    // POST /api/characters -> proactive_enabled defaults to false
    const createReq = new NextRequest('http://localhost/api/characters', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Mina' }),
    });
    const createRes = await charactersRoute.POST(createReq);
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.proactive_enabled, false);
    assert.equal(created.proactive_idle_minutes, 240);
    assert.equal(created.proactive_daily_cap, 2);
    assert.equal(created.unread_count, 0);

    // PUT /api/characters/[id] -> persists opt-in proactive settings
    const putReq = new NextRequest(`http://localhost/api/characters/${created.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proactive_enabled: true,
        proactive_idle_minutes: 90,
        proactive_quiet_start: '23:00',
        proactive_quiet_end: '07:30',
        proactive_daily_cap: 3,
        proactive_trigger_idle: true,
        proactive_trigger_open_threads: false,
      }),
    });
    const putRes = await characterIdRoute.PUT(putReq, { params: Promise.resolve({ id: created.id }) });
    assert.equal(putRes.status, 200);
    const updated = await putRes.json();
    assert.equal(updated.proactive_enabled, true);
    assert.equal(updated.proactive_idle_minutes, 90);
    assert.equal(updated.proactive_quiet_start, '23:00');
    assert.equal(updated.proactive_quiet_end, '07:30');
    assert.equal(updated.proactive_daily_cap, 3);
    assert.equal(updated.proactive_trigger_open_threads, false);

    // Seed an unread proactive message in a conversation
    const nowIso = new Date().toISOString();
    const convId = 'conv-api-1';
    db.prepare(`
      INSERT INTO conversations (id, character_id, title, created_at, updated_at, unread_count)
      VALUES (?, ?, 'Chat 1', ?, ?, 2)
    `).run(convId, created.id, nowIso, nowIso);
    db.prepare(`
      INSERT INTO messages (id, conversation_id, role, content, seq, metadata, created_at)
      VALUES ('msg-pro-api', ?, 'assistant', 'Thinking of you!', 1, '{"proactive":true}', ?)
    `).run(convId, nowIso);

    // GET /api/characters aggregates unread_count
    const listRes = await charactersRoute.GET(new NextRequest('http://localhost/api/characters'));
    const listData = await listRes.json();
    const mina = listData.find(c => c.id === created.id);
    assert.equal(mina.unread_count, 2);

    // GET /api/proactive/updates returns unread summary and recent proactive messages
    const since = new Date(Date.now() - 60_000).toISOString();
    const updRes = await updatesRoute.GET(new NextRequest(`http://localhost/api/proactive/updates?since=${encodeURIComponent(since)}`));
    const updData = await updRes.json();
    assert.equal(updData.total_unread, 2);
    assert.equal(updData.unread_by_character[created.id], 2);
    assert.equal(updData.recent_proactive.length, 1);
    assert.equal(updData.recent_proactive[0].messageId, 'msg-pro-api');

    // POST /api/conversations/[id]/read clears unread
    const readRes = await readRoute.POST(
      new NextRequest(`http://localhost/api/conversations/${convId}/read`, { method: 'POST' }),
      { params: Promise.resolve({ id: convId }) },
    );
    assert.equal(readRes.status, 200);
    const readData = await readRes.json();
    assert.equal(readData.unread_count, 0);

    // Push subscription POST & DELETE
    const subReq = new NextRequest('http://localhost/api/push/subscriptions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint: 'https://push.example.com/sub/123',
        keys: { p256dh: 'test-p256dh-key', auth: 'test-auth-secret' },
      }),
    });
    const subRes = await pushRoute.POST(subReq);
    assert.equal(subRes.status, 201);

    const getPushRes = await pushRoute.GET();
    const getPushData = await getPushRes.json();
    assert.equal(getPushData.subscribed_count, 1);

    const delReq = new NextRequest('http://localhost/api/push/subscriptions', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: 'https://push.example.com/sub/123' }),
    });
    const delRes = await pushRoute.DELETE(delReq);
    assert.equal(delRes.status, 200);
    const delData = await delRes.json();
    assert.equal(delData.removed, true);
  } finally {
    ctx.cleanup();
  }
});
