const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const { BackgroundLlmTimeoutError } = require('../src/lib/background-llm-deadline.ts');
const { prepareBackgroundTask } = require('../src/lib/background-llm.ts');

const originalLoad = Module._load;

function createBaseSettings() {
  return {
    api_base: 'https://llm.example/v1',
    api_key: 'synthetic-test-key',
    model: 'synthetic-model',
    memory_background_timeout_ms: 0,
    image_gen: {
      enabled: true,
      engine: 'sd',
      nai_model: 'nai-diffusion-5-full',
    },
  };
}

function createPromptDb(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE characters (
      id TEXT PRIMARY KEY,
      name TEXT,
      personality TEXT,
      scenario TEXT,
      image_tags TEXT,
      user_image_tags TEXT,
      image_prompt_other_requirements TEXT,
      basic_info TEXT,
      other_info TEXT
    );
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      character_id TEXT,
      parent_id TEXT,
      parent_seq_end INTEGER
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT,
      role TEXT,
      content TEXT,
      seq INTEGER
    );
  `);
  db.prepare('INSERT INTO characters VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'char-1',
    'Mira',
    'calm illustrator',
    'rainy cafe',
    'silver hair, blue eyes',
    '',
    '',
    '',
    '',
  );
  db.prepare('INSERT INTO conversations VALUES (?, ?, NULL, NULL)').run('conv-1', 'char-1');
  return db;
}

function loadPromptRoute({ db, settings = createBaseSettings(), chatCompletion, taskComplete, logCalls = [] }) {
  const routePath = require.resolve('../src/app/api/image-gen/prompt/route.ts');
  const publicErrorPath = require.resolve('../src/lib/public-error.ts');

  const mocks = {
    'next/server': {
      NextResponse: {
        json: (body, init) => Response.json(body, init),
      },
    },
    '@/lib/db': { getDb: () => db },
    '@/lib/settings': { loadSettings: () => settings },
    '@/lib/structured-log': {
      structuredLog(level, event, context, error) {
        logCalls.push({ level, event, context, error });
      },
    },
    '@/lib/background-llm': {
      prepareBackgroundTask(input) {
        if (taskComplete) {
          return { complete: taskComplete };
        }
        return prepareBackgroundTask(input, {
          chatCompletion: chatCompletion || (async () => 'POSITIVE: 1girl, rainy cafe'),
        });
      },
    },
  };

  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.hasOwn(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[publicErrorPath];
    delete require.cache[routePath];
    return require(routePath);
  } finally {
    Module._load = originalLoad;
    delete require.cache[publicErrorPath];
    delete require.cache[routePath];
  }
}

function makeRequest(body, { headers = {}, signal } = {}) {
  return {
    headers: new Headers({ 'content-type': 'application/json', ...headers }),
    signal,
    async json() {
      return body;
    },
  };
}

test('POST /api/image-gen/prompt returns 404 for unknown conversation_id', async t => {
  const db = createPromptDb(t);
  const logCalls = [];
  const route = loadPromptRoute({ db, logCalls });

  const response = await route.POST(makeRequest({ conversation_id: 'conv-missing' }));

  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: '对话不存在' });
  assert.equal(logCalls.length, 0);
});

test('POST /api/image-gen/prompt falls back to empty message context when message_id is not found', async t => {
  const db = createPromptDb(t);
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run(
    'msg-1',
    'conv-1',
    'assistant',
    '这段历史不应出现在未知消息回退上下文中。',
    1,
  );

  let capturedMessages;
  const route = loadPromptRoute({
    db,
    chatCompletion: async (_settings, messages) => {
      capturedMessages = structuredClone(messages);
      return 'POSITIVE: 1girl, silver hair';
    },
  });

  const response = await route.POST(
    makeRequest({ conversation_id: 'conv-1', message_id: 'msg-does-not-exist' }),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { prompt: '1girl, silver hair', negative_prompt: '' });
  const userMessage = capturedMessages.find(msg => msg.role === 'user').content;
  assert.doesNotMatch(userMessage, /这段历史不应出现在未知消息回退上下文中。/);
});

test('POST /api/image-gen/prompt falls back to latest 10 user/assistant messages in order when message_id is omitted', async t => {
  const db = createPromptDb(t);
  const insert = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)');
  for (let seq = 1; seq <= 12; seq += 1) {
    insert.run(
      `msg-${seq}`,
      'conv-1',
      seq % 2 === 1 ? 'user' : 'assistant',
      `line-marker-${seq}`,
      seq,
    );
  }
  // System message should be excluded from the latest 10 user/assistant messages
  insert.run('msg-sys', 'conv-1', 'system', 'system-marker-ignored', 13);

  let capturedMessages;
  const route = loadPromptRoute({
    db,
    chatCompletion: async (_settings, messages) => {
      capturedMessages = structuredClone(messages);
      return 'POSITIVE: 1girl, cafe window';
    },
  });

  const response = await route.POST(makeRequest({ conversation_id: 'conv-1' }));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { prompt: '1girl, cafe window', negative_prompt: '' });

  const userContent = capturedMessages.find(msg => msg.role === 'user').content;
  assert.doesNotMatch(userContent, /line-marker-1\b/);
  assert.doesNotMatch(userContent, /line-marker-2\b/);
  assert.doesNotMatch(userContent, /system-marker-ignored/);

  let prevIndex = -1;
  for (let seq = 3; seq <= 12; seq += 1) {
    const idx = userContent.indexOf(`line-marker-${seq}`);
    assert.ok(idx > prevIndex, `expected line-marker-${seq} in chronological order`);
    prevIndex = idx;
  }
});

test('POST /api/image-gen/prompt returns 504 UPSTREAM_TIMEOUT on BackgroundLlmTimeoutError', async t => {
  const db = createPromptDb(t);
  const logCalls = [];
  const route = loadPromptRoute({
    db,
    logCalls,
    taskComplete: async () => {
      throw new BackgroundLlmTimeoutError(5000);
    },
  });

  const response = await route.POST(makeRequest({ conversation_id: 'conv-1' }));

  assert.equal(response.status, 504);
  assert.deepEqual(await response.json(), {
    error: '生成 prompt 超过服务器处理时限',
    code: 'UPSTREAM_TIMEOUT',
  });
  assert.equal(logCalls.length, 0);
});

test('POST /api/image-gen/prompt returns 499 when request carries a pre-aborted AbortController signal', async t => {
  const db = createPromptDb(t);
  const logCalls = [];
  const controller = new AbortController();
  controller.abort();

  const route = loadPromptRoute({
    db,
    logCalls,
    taskComplete: async (_messages, signal) => {
      assert.equal(signal?.aborted, true);
      throw new DOMException('The operation was aborted', 'AbortError');
    },
  });

  const response = await route.POST(
    makeRequest({ conversation_id: 'conv-1' }, { signal: controller.signal }),
  );

  assert.equal(response.status, 499);
  assert.deepEqual(await response.json(), { error: '请求已取消' });
  assert.equal(logCalls.length, 0);
});

test('POST /api/image-gen/prompt passes through plain upstream Error with 500 and logs via structuredLog', async t => {
  const db = createPromptDb(t);
  const logCalls = [];
  const upstreamErr = new Error('Upstream 401: invalid API key');
  const route = loadPromptRoute({
    db,
    logCalls,
    taskComplete: async () => {
      throw upstreamErr;
    },
  });

  const response = await route.POST(
    makeRequest({ conversation_id: 'conv-1' }, { headers: { 'x-request-id': 'req-plain-500' } }),
  );

  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'Upstream 401: invalid API key' });
  assert.equal(logCalls.length, 1);
  assert.equal(logCalls[0].level, 'error');
  assert.equal(logCalls[0].event, 'image.prompt.failed');
  assert.deepEqual(logCalls[0].context, {
    requestId: 'req-plain-500',
    operation: 'generate_prompt',
    status: 'failed',
  });
  assert.equal(logCalls[0].error, upstreamErr);
});

test('POST /api/image-gen/prompt redacts SqliteError and coded system errors with 500 fallback and invokes structuredLog', async t => {
  // Case 1: Real better-sqlite3 SqliteError (missing conversations table)
  const brokenDb = new Database(':memory:');
  t.after(() => brokenDb.close());
  const sqliteLogCalls = [];
  const sqliteRoute = loadPromptRoute({ db: brokenDb, logCalls: sqliteLogCalls });

  const sqliteResponse = await sqliteRoute.POST(
    makeRequest({ conversation_id: 'conv-1' }, { headers: { 'x-request-id': 'req-sqlite-500' } }),
  );
  const sqlitePayload = await sqliteResponse.json();

  assert.equal(sqliteResponse.status, 500);
  assert.deepEqual(sqlitePayload, { error: '生成 prompt 失败' });
  assert.doesNotMatch(sqlitePayload.error, /no such table|conversations|SQL/i);
  const sqliteRouteLog = sqliteLogCalls.find(call => call.event === 'image.prompt.failed');
  assert.ok(sqliteRouteLog);
  assert.equal(sqliteRouteLog.level, 'error');
  assert.deepEqual(sqliteRouteLog.context, {
    requestId: 'req-sqlite-500',
    operation: 'generate_prompt',
    status: 'failed',
  });
  assert.equal(sqliteRouteLog.error.name, 'SqliteError');

  // Case 2: Node coded system error
  const db = createPromptDb(t);
  const sysLogCalls = [];
  const sysErr = Object.assign(new Error('EACCES: permission denied, open /private/secret.db'), {
    code: 'EACCES',
  });
  const sysRoute = loadPromptRoute({
    db,
    logCalls: sysLogCalls,
    taskComplete: async () => {
      throw sysErr;
    },
  });

  const sysResponse = await sysRoute.POST(
    makeRequest({ conversation_id: 'conv-1' }, { headers: { 'x-request-id': 'req-sys-500' } }),
  );
  const sysPayload = await sysResponse.json();

  assert.equal(sysResponse.status, 500);
  assert.deepEqual(sysPayload, { error: '生成 prompt 失败' });
  assert.doesNotMatch(sysPayload.error, /EACCES|\/private\/secret\.db/);
  const sysRouteLog = sysLogCalls.find(call => call.event === 'image.prompt.failed');
  assert.ok(sysRouteLog);
  assert.equal(sysRouteLog.level, 'error');
  assert.deepEqual(sysRouteLog.context, {
    requestId: 'req-sys-500',
    operation: 'generate_prompt',
    status: 'failed',
  });
  assert.equal(sysRouteLog.error, sysErr);
});
