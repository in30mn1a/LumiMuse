const test = require('node:test');
const assert = require('node:assert/strict');
const { installMemoryOnlyTestGuard } = require('./helpers/memory-only-test-guard.cjs');

installMemoryOnlyTestGuard(test);

const Database = require('better-sqlite3');
const { NextRequest } = require('next/server');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const { __migrateForTests, __setDbForTests } = require('../src/lib/db.ts');
const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
const { registerAppEventSink } = require('../src/lib/app-events.ts');
const { setStructuredLogSink } = require('../src/lib/structured-log.ts');
const { UpstreamApiError } = require('../src/lib/upstream-error.ts');
const { appendAgentMessage, createAgentSession, listAgentMessages } = require('../src/lib/agent/store.ts');
const { compactAgentSession } = require('../src/lib/agent/context.ts');
const { EMPTY_REPLY_NOTE, runAgentTurn } = require('../src/lib/agent/loop.ts');
const chatRoute = require('../src/app/api/agent/chat/route.ts');

const PRIVATE_MARKER = 'PRIVATE-MARKER-5d20';
const SETTINGS = {
  ...DEFAULT_SETTINGS,
  api_base: 'http://upstream.test/v1',
  api_key: 'agent-failure-log-key',
  active_provider_id: 'prov-1',
  model: 'agent-log-model',
  streaming: false,
  memory_background_timeout_ms: 0,
};
/** 窗口小，较早的长消息会触发自动压缩 */
const SMALL = { ...SETTINGS, agent_context_window: 20000 };
const now = () => '2026-11-30T11:30:00.000Z';

function setup(t) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  __migrateForTests(db);
  __setDbForTests(db);
  registerAppEventSink(db);
  const lines = [];
  for (const method of ['info', 'warn', 'error']) t.mock.method(console, method, line => { lines.push(String(line)); });
  t.after(() => {
    setStructuredLogSink(null);
    __setDbForTests(null);
    db.close();
  });
  db.prepare("INSERT INTO characters (id, name) VALUES ('char-1', '星野')").run();
  db.prepare("INSERT INTO conversations (id, character_id, title) VALUES ('conv-1', 'char-1', '午后')").run();
  const session = createAgentSession(db, { conversation_id: 'conv-1' }, now());
  const logs = () => lines.map(line => JSON.parse(line)).filter(entry => entry.event.startsWith('agent.'));
  const stored = () => db.prepare("SELECT level, event, error_category FROM app_events WHERE event LIKE 'agent.%' ORDER BY id").all().map(row => ({ ...row }));
  return { db, sessionId: session.id, lines, logs, stored };
}

function turn(ctx, complete, options = {}) {
  return runAgentTurn({
    db: ctx.db, sessionId: ctx.sessionId, userContent: `继续 ${PRIVATE_MARKER}`, tools: [], settings: SETTINGS, now, complete, ...options,
  });
}

const reply = result => async () => ({ text: '', toolCalls: [], completed: true, ...result });
const failWith = error => async () => { throw error; };

/** 日志关联字段固定，且不含对话正文、上游原文或密钥。 */
function assertSafe(ctx) {
  for (const line of ctx.lines) {
    assert.equal(line.includes(PRIVATE_MARKER), false, 'no message text or upstream body');
    assert.equal(line.includes(SETTINGS.api_key), false, 'no credentials');
  }
}

const CORRELATION = {
  sessionId: null, characterId: 'char-1', conversationId: 'conv-1', providerId: 'prov-1', model: 'agent-log-model',
};

function pickCorrelation(entry) {
  return Object.fromEntries(Object.keys(CORRELATION).map(key => [key, entry[key]]));
}

for (const [label, error, category, httpStatus] of [
  ['a streamed refusal', new Error(`API error: claude refusal (reasoning_extraction): blocked ${PRIVATE_MARKER}`), 'refusal', undefined],
  ['a refusal returned as HTTP 400', new UpstreamApiError(400, `API error 400: {"error":{"message":"claude refusal (bio): ${PRIVATE_MARKER}"}}`), 'refusal', 400],
  ['an upstream outage', new UpstreamApiError(503, `API error 503: ${PRIVATE_MARKER}`), 'upstream_server', 503],
]) {
  test(`a turn failed by ${label} is logged with correlation fields and stored for diagnosis`, async t => {
    const ctx = setup(t);
    const result = await turn(ctx, failWith(error));
    assert.equal(result.status, 'error');
    const logs = ctx.logs();
    assert.equal(logs.length, 1);
    assert.equal(logs[0].event, 'agent.turn_failed');
    assert.equal(logs[0].level, 'error');
    assert.deepEqual(pickCorrelation(logs[0]), { ...CORRELATION, sessionId: ctx.sessionId });
    assert.equal(logs[0].errorCategory, category);
    assert.equal(logs[0].httpStatus, httpStatus);
    assert.deepEqual(ctx.stored(), [{ level: 'error', event: 'agent.turn_failed', error_category: category }]);
    assertSafe(ctx);
  });
}

test('an empty reply is logged with its fixed explanation', async t => {
  const ctx = setup(t);
  assert.equal((await turn(ctx, reply({ text: '  ' }))).status, 'error');
  assert.deepEqual(ctx.logs().map(entry => [entry.event, entry.error.message]), [['agent.turn_failed', EMPTY_REPLY_NOTE]]);
});

test('a truncated or unfinished reply is logged as incomplete', async t => {
  for (const [result, status] of [[{ text: '半截', finishReason: 'length', completed: false }, 'length'], [{ text: '半截', completed: false }, 'incomplete']]) {
    await t.test(status, async child => {
      const ctx = setup(child);
      assert.equal((await turn(ctx, reply(result))).status, 'aborted');
      const logs = ctx.logs();
      assert.deepEqual(logs.map(entry => [entry.level, entry.event, entry.status]), [['warn', 'agent.turn_incomplete', status]]);
      assert.deepEqual(pickCorrelation(logs[0]), { ...CORRELATION, sessionId: ctx.sessionId });
    });
  }
});

test('successful turns and turns the user stopped are not logged as failures', async t => {
  const ctx = setup(t);
  assert.equal((await turn(ctx, reply({ text: '好' }))).status, 'done');
  const controller = new AbortController();
  const aborted = await turn(ctx, async () => {
    controller.abort();
    throw new DOMException('aborted', 'AbortError');
  }, { signal: controller.signal });
  assert.equal(aborted.status, 'aborted');
  assert.deepEqual(ctx.logs(), []);
});

test('a failed automatic compaction is logged as a warning while the turn continues', async t => {
  const ctx = setup(t);
  appendAgentMessage(ctx.db, ctx.sessionId, { role: 'user', content: '先看记忆' }, now());
  appendAgentMessage(ctx.db, ctx.sessionId, { role: 'assistant', content: ` A${PRIVATE_MARKER}`.repeat(1200) }, now());
  let requests = 0;
  const result = await turn(ctx, async () => {
    requests += 1;
    return { text: requests === 1 ? '䷀<thinking>' : '好', toolCalls: [], completed: true };
  }, { settings: SMALL });
  assert.equal(result.status, 'done');
  const logs = ctx.logs();
  assert.deepEqual(
    logs.map(entry => [entry.level, entry.event, entry.operation, entry.error.message]),
    [['warn', 'agent.compaction_failed', 'auto', '压缩摘要没有实际内容']],
  );
  assert.deepEqual(pickCorrelation(logs[0]), { ...CORRELATION, sessionId: ctx.sessionId });
  assertSafe(ctx);
});

test('stopping during automatic compaction logs nothing', async t => {
  const ctx = setup(t);
  appendAgentMessage(ctx.db, ctx.sessionId, { role: 'user', content: '先看记忆' }, now());
  appendAgentMessage(ctx.db, ctx.sessionId, { role: 'assistant', content: ' A'.repeat(9000) }, now());
  const controller = new AbortController();
  const result = await turn(ctx, async () => {
    controller.abort();
    throw new DOMException('aborted', 'AbortError');
  }, { settings: SMALL, signal: controller.signal });
  assert.equal(result.status, 'aborted');
  assert.deepEqual(ctx.logs(), []);
});

test('a failed manual compaction is logged as an error, a cancelled one is not', async t => {
  const ctx = setup(t);
  appendAgentMessage(ctx.db, ctx.sessionId, { role: 'user', content: '先看记忆' }, now());
  appendAgentMessage(ctx.db, ctx.sessionId, { role: 'assistant', content: `查完了 ${PRIVATE_MARKER}` }, now());
  const before = listAgentMessages(ctx.db, ctx.sessionId);
  const compact = (complete, signal) => compactAgentSession({
    db: ctx.db, sessionId: ctx.sessionId, tools: [], settings: SETTINGS, now, complete, signal,
  });

  const controller = new AbortController();
  await assert.rejects(compact(async () => {
    controller.abort();
    throw new DOMException('aborted', 'AbortError');
  }, controller.signal));
  assert.deepEqual(ctx.logs(), []);

  await assert.rejects(compact(reply({ text: '半截', finishReason: 'content_filter' })), /被上游拦截/);
  const logs = ctx.logs();
  assert.deepEqual(
    logs.map(entry => [entry.level, entry.event, entry.operation, entry.error.message]),
    [['error', 'agent.compaction_failed', 'manual', '压缩摘要被上游拦截']],
  );
  assert.deepEqual(pickCorrelation(logs[0]), { ...CORRELATION, sessionId: ctx.sessionId });
  assert.deepEqual(listAgentMessages(ctx.db, ctx.sessionId), before);
  assertSafe(ctx);
});

test('a manual compaction commit failure rolls back the summary without reporting a model failure', async t => {
  const ctx = setup(t);
  appendAgentMessage(ctx.db, ctx.sessionId, { role: 'user', content: '先看记忆' }, now());
  const before = listAgentMessages(ctx.db, ctx.sessionId);
  // 摘要事件已经写入，但同一事务里的会话时间更新失败。
  ctx.db.exec(`
    CREATE TRIGGER fail_session_touch BEFORE UPDATE OF updated_at ON agent_sessions
    BEGIN SELECT RAISE(ABORT, 'session update failed'); END;
  `);
  await assert.rejects(compactAgentSession({
    db: ctx.db, sessionId: ctx.sessionId, tools: [], settings: SETTINGS, now,
    complete: reply({ text: '摘要已生成' }),
  }), /session update failed/);
  assert.deepEqual(listAgentMessages(ctx.db, ctx.sessionId), before);
  assert.deepEqual(ctx.logs(), []);
});

test('only fixed explanations pass the log sanitizer', async t => {
  const ctx = setup(t);
  await turn(ctx, failWith(new Error(`压缩摘要没有实际内容 ${PRIVATE_MARKER}`)));
  await turn(ctx, failWith(new Error(`${EMPTY_REPLY_NOTE}${PRIVATE_MARKER}`)));
  assert.deepEqual(ctx.logs().map(entry => entry.error.message), ['Error details redacted', 'Error details redacted']);
  assertSafe(ctx);
});

test('a failure outside the model loop is logged by the chat route with its session', async t => {
  const ctx = setup(t);
  ctx.db.exec('DROP TABLE agent_messages');
  const response = await chatRoute.POST(new NextRequest('http://test.local/api/agent/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: ctx.sessionId, content: PRIVATE_MARKER }),
  }));
  assert.match(await response.text(), /event: error/);
  assert.deepEqual(ctx.logs().map(entry => [entry.level, entry.event, entry.sessionId]), [['error', 'agent.turn_failed', ctx.sessionId]]);
  assertSafe(ctx);
});
