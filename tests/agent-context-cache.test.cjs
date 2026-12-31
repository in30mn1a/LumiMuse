const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { NextRequest } = require('next/server');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const { __migrateForTests, __setDbForTests } = require('../src/lib/db.ts');
const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
const tokenCounter = require('../src/lib/token-counter.ts');
const ssrfGuard = require('../src/lib/ssrf-guard.ts');
const store = require('../src/lib/agent/store.ts');
const contextMod = require('../src/lib/agent/context.ts');
const { saveAgentDocument } = require('../src/lib/agent/documents.ts');
const { agentToolsFor } = require('../src/lib/agent/tools/index.ts');
const { AGENT_SKILLS } = require('../src/lib/agent/skills/memory-review.ts');
const { loadSettings } = require('../src/lib/settings.ts');
const chatRoute = require('../src/app/api/agent/chat/route.ts');
const sessionRoute = require('../src/app/api/agent/sessions/[id]/route.ts');

let clock = 0;
const now = () => new Date(Date.UTC(2026, 11, 1, 12, 0, 0) + (clock += 1000)).toISOString();

function setup(t) {
  contextMod.__clearAgentTokenCachesForTests();
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  __migrateForTests(db);
  __setDbForTests(db);
  const insertSetting = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries({
    api_base: 'http://upstream.test/v1',
    api_key: 'agent-cache-test-key',
    model: 'agent-cache-model',
    streaming: false,
  })) {
    insertSetting.run(key, JSON.stringify(value));
  }
  db.prepare(`INSERT INTO characters (id, name) VALUES ('char-1', '星野')`).run();
  db.prepare(`INSERT INTO conversations (id, character_id, title) VALUES ('conv-1', 'char-1', '午后')`).run();

  const upstream = { calls: [], handlers: [] };
  const originalFetch = ssrfGuard.safeFetch;
  ssrfGuard.safeFetch = async (url, init) => {
    upstream.calls.push({ url, body: JSON.parse(init.body) });
    const handler = upstream.handlers.shift();
    if (!handler) throw new Error('unexpected upstream request');
    return handler(init);
  };

  t.after(() => {
    ssrfGuard.safeFetch = originalFetch;
    contextMod.__clearAgentTokenCachesForTests();
    __setDbForTests(null);
    db.close();
  });

  const session = store.createAgentSession(db, { conversation_id: 'conv-1' }, now());
  return { db, session, upstream };
}

function jsonRequest(path, method, body) {
  return new NextRequest(`http://test.local${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function routeContext(params) {
  return { params: Promise.resolve(params) };
}

function uncachedStatus(db, sessionId) {
  contextMod.__clearAgentTokenCachesForTests();
  const settings = loadSettings();
  return contextMod.getAgentContextStatus(db, sessionId, {
    tools: agentToolsFor(settings),
    skills: AGENT_SKILLS,
    settings,
  });
}

test('repeated getAgentContextStatus calls on an unchanged 60-message session do not invoke estimateTokens again', t => {
  const { db, session } = setup(t);
  const bodyText = '这是用于验证缓存命中的测试消息内容。'.repeat(12);
  for (let i = 0; i < 60; i += 1) {
    const role = i % 3 === 0 ? 'user' : i % 3 === 1 ? 'assistant' : 'tool';
    store.appendAgentMessage(db, session.id, {
      role,
      content: `msg-${i}: ${bodyText}`,
      ...(role === 'tool' ? { tool_call_id: `call_${i}`, tool_name: 'search_memories' } : {}),
    }, now());
  }

  const settings = { ...DEFAULT_SETTINGS, model: 'agent-cache-model' };
  const tools = agentToolsFor(settings);

  let estimateCalls = 0;
  const originalEstimateTokens = tokenCounter.estimateTokens;
  tokenCounter.estimateTokens = text => {
    estimateCalls += 1;
    return originalEstimateTokens(text);
  };
  t.after(() => {
    tokenCounter.estimateTokens = originalEstimateTokens;
  });

  const first = contextMod.getAgentContextStatus(db, session.id, { tools, skills: AGENT_SKILLS, settings });
  assert.ok(estimateCalls > 0, 'cold call should invoke estimateTokens');

  estimateCalls = 0;
  const second = contextMod.getAgentContextStatus(db, session.id, { tools, skills: AGENT_SKILLS, settings });
  const third = contextMod.getAgentContextStatus(db, session.id, { tools, skills: AGENT_SKILLS, settings });

  assert.equal(estimateCalls, 0, 'warm calls on unchanged session must not invoke estimateTokens');
  assert.deepEqual(second, first);
  assert.deepEqual(third, first);
});

test('GET /api/agent/sessions/[id] reads listAgentMessages once and matches uncached status across mutations', async t => {
  const { db, session } = setup(t);

  let listCalls = 0;
  const originalList = store.listAgentMessages;
  store.listAgentMessages = (...args) => {
    listCalls += 1;
    return originalList(...args);
  };
  t.after(() => {
    store.listAgentMessages = originalList;
  });

  const fetchAndVerify = async label => {
    listCalls = 0;
    const response = await sessionRoute.GET(
      jsonRequest(`/api/agent/sessions/${session.id}`, 'GET'),
      routeContext({ id: session.id }),
    );
    assert.equal(response.status, 200, label);
    assert.equal(listCalls, 1, `${label}: listAgentMessages should be called once per GET`);
    const payload = await response.json();
    const expected = uncachedStatus(db, session.id);
    assert.deepEqual(payload.context, expected, `${label}: cached context must match uncached calculation`);
    // Re-warm cache with a second GET and verify it still calls listAgentMessages once and matches.
    listCalls = 0;
    const secondResponse = await sessionRoute.GET(
      jsonRequest(`/api/agent/sessions/${session.id}`, 'GET'),
      routeContext({ id: session.id }),
    );
    assert.equal(listCalls, 1, `${label}: second GET should call listAgentMessages once`);
    assert.deepEqual((await secondResponse.json()).context, expected, `${label}: warm GET must match uncached calculation`);
    return payload;
  };

  // 1. Initial empty session
  const initial = await fetchAndVerify('initial');

  // 2. After appending new messages
  const userId = store.appendAgentMessage(db, session.id, { role: 'user', content: '请帮我检查记忆里的时间线。' }, now());
  const assistantId = store.appendAgentMessage(db, session.id, {
    role: 'assistant',
    content: '好的，我先查询一下相关记忆。'.repeat(20),
  }, now());
  const afterMessages = await fetchAndVerify('after new messages');
  assert.ok(afterMessages.context.used > initial.context.used);

  // 3. After compaction event
  const compactionId = store.appendAgentMessage(db, session.id, {
    role: 'event',
    content: JSON.stringify({
      kind: 'compaction',
      through_id: assistantId,
      summary: '简短摘要：已核对时间线。',
      tokens_before: afterMessages.context.used,
    }),
  }, now());
  const afterCompaction = await fetchAndVerify('after compaction');
  assert.ok(afterCompaction.context.used < afterMessages.context.used);
  assert.ok(userId < assistantId);

  // 4. After undoAgentCompaction
  const undone = contextMod.undoAgentCompaction(db, session.id, compactionId, now());
  assert.equal(undone, true);
  const afterUndo = await fetchAndVerify('after undoAgentCompaction');
  assert.equal(afterUndo.context.used, afterMessages.context.used);

  // 5. After editing agent_documents (memory.md and agents.md)
  saveAgentDocument(db, 'memory', '新增一条较长的长期笔记内容用于测试固定提示词缓存失效。'.repeat(15), 'user', now());
  const afterMemoryEdit = await fetchAndVerify('after memory.md edit');
  assert.ok(afterMemoryEdit.context.used > afterUndo.context.used);

  saveAgentDocument(db, 'agents', '自定义系统规则说明。'.repeat(25), 'user', now());
  const afterAgentsEdit = await fetchAndVerify('after agents.md edit');
  assert.notEqual(afterAgentsEdit.context.used, afterMemoryEdit.context.used);

  // 6. After editing settings (context window)
  db.prepare(`
    INSERT INTO settings (key, value) VALUES ('agent_context_window', '64000')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run();
  const afterSettingsEdit = await fetchAndVerify('after settings edit');
  assert.equal(afterSettingsEdit.context.window, 64000);
});

test('active run polling reuses published AgentContextStatus snapshot and recalculates if newer messages appear', async t => {
  const { db, session, upstream } = setup(t);

  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  let release;
  const released = new Promise(resolve => { release = resolve; });

  upstream.handlers.push(async () => {
    markStarted();
    await released;
    return Response.json({ choices: [{ message: { content: '已完成回复' }, finish_reason: 'stop' }] });
  });

  const chatResponse = await chatRoute.POST(
    jsonRequest('/api/agent/chat', 'POST', { session_id: session.id, content: '开始分析' }),
  );
  assert.equal(chatResponse.status, 200);
  const ssePromise = chatResponse.text();
  await started;

  let estimateCalls = 0;
  const originalEstimateTokens = tokenCounter.estimateTokens;
  tokenCounter.estimateTokens = text => {
    estimateCalls += 1;
    return originalEstimateTokens(text);
  };
  let listCalls = 0;
  const originalList = store.listAgentMessages;
  store.listAgentMessages = (...args) => {
    listCalls += 1;
    return originalList(...args);
  };
  t.after(() => {
    tokenCounter.estimateTokens = originalEstimateTokens;
    store.listAgentMessages = originalList;
  });

  // Poll while active run is waiting on upstream: should reuse snapshot with 0 estimateTokens calls and 1 listAgentMessages call.
  const poll1 = await (await sessionRoute.GET(
    jsonRequest(`/api/agent/sessions/${session.id}`, 'GET'),
    routeContext({ id: session.id }),
  )).json();
  assert.equal(poll1.running, true);
  assert.ok(poll1.context && poll1.context.used > 0);
  assert.equal(listCalls, 1);
  assert.equal(estimateCalls, 0);

  // If a newer persisted message appears before the next onContext, GET must recalculate instead of returning stale snapshot.
  store.appendAgentMessage(db, session.id, { role: 'event', content: JSON.stringify({ kind: 'round_limit', rounds: 1 }) }, now());
  listCalls = 0;
  const poll2 = await (await sessionRoute.GET(
    jsonRequest(`/api/agent/sessions/${session.id}`, 'GET'),
    routeContext({ id: session.id }),
  )).json();
  assert.equal(poll2.running, true);
  assert.equal(listCalls, 1);
  assert.ok(poll2.context.used > poll1.context.used, 'should recalculate when newer persisted messages exist');

  release();
  await ssePromise;

  // After run finishes, GET should report running=false and include the final assistant reply.
  listCalls = 0;
  const finished = await (await sessionRoute.GET(
    jsonRequest(`/api/agent/sessions/${session.id}`, 'GET'),
    routeContext({ id: session.id }),
  )).json();
  assert.equal(finished.running, false);
  assert.equal(listCalls, 1);
  assert.ok(finished.context.used > poll2.context.used);
});

test('process-wide token caches remain strictly bounded under LRU eviction', t => {
  const { db, session } = setup(t);
  const { fixedMaxSize } = contextMod.__getAgentTokenCacheStatsForTests();
  const settings = { ...DEFAULT_SETTINGS, model: 'agent-cache-model' };

  // Exceed fixedTokenCache capacity by varying memory.md content.
  for (let i = 0; i < fixedMaxSize + 20; i += 1) {
    saveAgentDocument(db, 'memory', `doc-version-${i}`, 'user', now());
    contextMod.getAgentContextStatus(db, session.id, { tools: [], skills: [], settings });
  }
  const stats = contextMod.__getAgentTokenCacheStatsForTests();
  assert.equal(stats.fixedSize, fixedMaxSize, 'fixedTokenCache must not grow beyond fixedMaxSize');
});
