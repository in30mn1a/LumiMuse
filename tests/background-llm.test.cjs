const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
require('./helpers/register-ts-loader.cjs').registerTsLoader();

const { __migrateForTests } = require('../src/lib/db.ts');
const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
const { setTaskModelPrompt } = require('../src/lib/task-model-prompts.ts');
const { REASONING_SAFE_MAX_TOKENS } = require('../src/lib/api-client.ts');
const { prepareBackgroundTask, runBackgroundSearch } = require('../src/lib/background-llm.ts');

const chatSampling = {
  temperature: 1.02, top_p: 0.7, top_k: 40, frequency_penalty: 0,
  presence_penalty: -0.3, repetition_penalty: 1.1, seed: 0,
};

function assertNoChatSampling(body) {
  for (const key of Object.keys(chatSampling)) assert.equal(Object.hasOwn(body, key), false, key);
}

function fixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  __migrateForTests(db);
  db.prepare('INSERT INTO api_providers (id, name, api_base, api_key) VALUES (?, ?, ?, ?)')
    .run('p', 'provider', 'https://background.test/v1', 'background-key');
  db.prepare(`INSERT INTO characters (
    id, name, background_provider_id, background_model, image_prompt_model,
    background_reasoning_by_model, image_prompt_reasoning_by_model
  ) VALUES (?, ?, ?, ?, ?, ?, ?)`).run('c', 'Alice', 'p', 'bg', 'draw',
    JSON.stringify({ bg: 'high' }), JSON.stringify({ draw: 'low' }));
  setTaskModelPrompt(db, 'background', 'bg', '  background prompt  ');
  setTaskModelPrompt(db, 'image_prompt', 'draw', 'image prompt');
  const settings = {
    ...DEFAULT_SETTINGS, model: 'main', api_base: 'https://main.test/v1', api_key: 'main-key',
    reasoning_effort: 'max', reasoning_effort_by_model: { main: 'max', bg: 'max' },
    memory_background_timeout_ms: 0, max_tokens: 1024, ...chatSampling,
  };
  return { db, settings, characterId: 'c' };
}

const user = { role: 'user', content: 'question' };

test('background and image prompt requests omit chat sampling even on the main model', async t => {
  const input = fixture(t);
  const upstream = t.mock.method(require('../src/lib/ssrf-guard.ts'), 'safeFetch', async () =>
    Response.json({ choices: [{ message: { content: 'ok' } }] }));
  for (const fallback of [false, true]) {
    if (fallback) input.db.exec("UPDATE characters SET background_provider_id = '', background_model = '', image_prompt_model = ''");
    for (const task of ['extract', 'profile', 'works', 'archive', 'image_prompt', 'reply_suggestions']) {
      await prepareBackgroundTask({ ...input, task }).complete([user]);
      const body = JSON.parse(upstream.mock.calls.at(-1).arguments[1].body);
      assertNoChatSampling(body);
      assert.equal(body.model, fallback ? 'main' : task === 'image_prompt' ? 'draw' : 'bg');
      assert.equal(body.reasoning_effort, fallback ? undefined : task === 'image_prompt' ? 'low' : 'high');
    }
  }
});

test('each ordinary task uses its own output policy and the character provider', async t => {
  const input = fixture(t);
  for (const [task, json, multiplier] of [
    ['extract', false, 1], ['works', true, 1], ['profile', true, 1], ['archive', true, 2], ['image_prompt', false, 1], ['reply_suggestions', false, 1],
  ]) {
    const image = task === 'image_prompt';
    const runner = prepareBackgroundTask({ ...input, task }, {
      async chatCompletion(settings, messages, signal, extra) {
        assert.equal(settings.api_base, 'https://background.test/v1');
        assert.equal(settings.api_key, 'background-key');
        assert.equal(settings.model, image ? 'draw' : 'bg');
        assert.equal(settings.json_mode, json);
        assert.equal(settings.max_tokens, REASONING_SAFE_MAX_TOKENS * multiplier);
        assert.equal(settings.reasoning_effort, 'default');
        assert.deepEqual(extra, { reasoning_effort: image ? 'low' : 'high' });
        assert.deepEqual(messages, [
          { role: 'system', content: image ? 'image prompt' : 'background prompt' }, user,
        ]);
        assert.equal(signal, undefined);
        return task;
      },
    });
    assert.equal(await runner.complete([user]), task);
  }
  assert.equal(input.settings.reasoning_effort, 'max');
  assert.equal(input.settings.model, 'main');
});

test('an inherited image model uses the background prompt and does not mutate the original messages', async t => {
  const { db, settings } = fixture(t);
  const characterRow = {
    background_model: 'bg', image_prompt_model: '  ',
    background_reasoning_by_model: { bg: 'medium' }, image_prompt_reasoning_by_model: { bg: 'max' },
    background_system_prompt_by_model: { bg: 'obsolete' },
  };
  setTaskModelPrompt(db, 'image_prompt', 'bg', 'unrelated');
  const task = prepareBackgroundTask({ db, settings, characterRow, task: 'image_prompt' }, {
    async chatCompletion(config, messages, _, extra) {
      assert.equal(config.model, 'bg');
      assert.deepEqual(extra, { reasoning_effort: 'medium' });
      return messages;
    },
  });
  for (const content of ['style', '   ']) {
    const messages = Object.freeze([Object.freeze({ role: 'system', content }), user]);
    const expected = content.trim() ? 'background prompt\n\nstyle' : 'background prompt';
    assert.deepEqual(await task.complete(messages), [{ role: 'system', content: expected }, user]);
  }
  assert.deepEqual(await task.complete([]), [{ role: 'system', content: 'background prompt' }]);
});

test('deleted provider and blank task models fall back without inheriting chat effort or reducing larger outputs', async t => {
  const input = fixture(t);
  input.db.exec("DELETE FROM api_providers; UPDATE characters SET background_model = '', image_prompt_model = ''");
  input.settings.max_tokens = 50000;
  const messages = [user];
  const transport = {
    async chatCompletion(config, sent, _, extra) {
      assert.equal(config.api_base, input.settings.api_base);
      assert.equal(config.api_key, input.settings.api_key);
      assert.equal(config.model, 'main');
      assert.equal(config.reasoning_effort, 'default');
      assert.equal(extra, undefined);
      assert.strictEqual(sent, messages);
      return config.max_tokens;
    },
  };
  for (const task of ['extract', 'profile', 'archive', 'works', 'reply_suggestions']) {
    assert.equal(await prepareBackgroundTask({ ...input, task }, transport).complete(messages), 50000);
  }
  assert.equal(await prepareBackgroundTask({ ...input, task: 'image_prompt' }, transport).complete(messages), 16384);

  setTaskModelPrompt(input.db, 'background', 'main', 'main task prompt');
  input.db.prepare('UPDATE characters SET background_reasoning_by_model = ?').run(JSON.stringify({ main: 'low' }));
  const inherited = prepareBackgroundTask({ ...input, task: 'image_prompt' }, {
    async chatCompletion(_, sent, signal, extra) {
      assert.deepEqual(extra, { reasoning_effort: 'low' });
      return sent[0].content;
    },
  });
  assert.equal(await inherited.complete(messages), 'main task prompt');
});

test('a whitespace-only provider address must not redirect private content to the main API', async t => {
  const input = fixture(t);
  input.db.prepare("UPDATE api_providers SET api_base = ? WHERE id = 'p'").run('   ');
  for (const task of ['extract', 'profile', 'works', 'archive', 'image_prompt', 'summary', 'reply_suggestions']) {
    assert.equal(prepareBackgroundTask({ ...input, task }), null, task);
  }
  await assert.rejects(runBackgroundSearch(input, assert.fail), /后台模型未配置/);
});

test('pre-cancelled searches never start even when the timeout is disabled', async t => {
  const input = fixture(t);
  const reason = new Error('cancelled');
  let started = false;
  await assert.rejects(runBackgroundSearch({ ...input, signal: AbortSignal.abort(reason) }, async () => {
    started = true;
  }), error => error === reason);
  assert.equal(started, false);
});

test('summary omits chat sampling, preserves large limits and collects all chunks', async t => {
  const input = fixture(t);
  input.settings.max_tokens = 50000;
  const controller = new AbortController();
  const task = prepareBackgroundTask({ ...input, task: 'summary' }, {
    async safeFetch(url, init) {
      assert.equal(url, 'https://background.test/v1/chat/completions');
      assert.equal(init.headers.Authorization, 'Bearer background-key');
      assert.strictEqual(init.signal, controller.signal);
      assert.deepEqual(JSON.parse(init.body), {
        model: 'bg', messages: [{ role: 'system', content: 'background prompt' }, user],
        max_tokens: 50000, stream: true, reasoning_effort: 'high',
      });
      return new Response(['一', '二'].map(content =>
        'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n').join(''));
    },
  });
  assert.equal(await task.complete([user], controller.signal), '一二');
});

test('search retries and synthesis share one deadline without appending system prompts to history', async t => {
  const input = fixture(t);
  input.settings.memory_background_timeout_ms = 10000;
  const history = [user];
  const calls = [];
  await runBackgroundSearch(input, async ({ request, signal }) => {
    assert.ok(signal);
    await request(history, [{ type: 'function' }]);
    history.push({ role: 'tool', content: 'result' });
    await request(history);
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.strictEqual(call.signal, signal);
      assertNoChatSampling(call.body);
      assert.equal(call.body.model, 'bg');
      assert.equal(call.body.reasoning_effort, 'high');
      assert.equal(call.body.max_tokens, REASONING_SAFE_MAX_TOKENS);
      assert.equal(call.body.messages[0].content, 'background prompt');
    }
    assert.equal(calls[0].body.messages.length, 2);
    assert.equal(calls[1].body.messages.length, 3);
    assert.equal(Object.hasOwn(calls[1].body, 'tools'), false);
    assert.deepEqual(history, [user, { role: 'tool', content: 'result' }]);
  }, {
    async completeRequest(config, body, { signal }) {
      assert.equal(config.api_key, 'background-key');
      calls.push({ body, signal });
      return { text: '', toolCalls: [], completed: true };
    },
  });
});

test('runRequestSession adapts raw preset bodies to the background task model without mutating caller messages', async t => {
  const input = fixture(t);
  input.settings.memory_background_timeout_ms = 10000;
  const calls = [];
  const task = prepareBackgroundTask({ ...input, task: 'reply_suggestions' }, {
    async completeRequest(config, body, options) {
      assert.equal(config.api_base, 'https://background.test/v1');
      assert.equal(config.api_key, 'background-key');
      assert.equal(config.model, 'bg');
      calls.push({ body, signal: options?.signal });
      return { text: 'ok', toolCalls: [], completed: true };
    },
  });
  const presetMessages = [user];
  const rawBody = {
    model: 'main',
    messages: presetMessages,
    max_tokens: 1024,
    max_completion_tokens: 8000,
    stream: true,
    stream_options: { include_usage: true },
    reasoning_effort: 'max',
    ...chatSampling,
    tools: [{ type: 'function', function: { name: 'story_reply' } }],
    tool_choice: 'required',
  };
  await task.runRequestSession(async ({ signal, completeRequest }) => {
    assert.ok(signal);
    await completeRequest(rawBody);
    await completeRequest({
      ...rawBody,
      messages: [...presetMessages, { role: 'tool', content: '{"ok":true}' }],
    });
  });

  assert.equal(calls.length, 2);
  assert.strictEqual(calls[0].signal, calls[1].signal);
  for (const call of calls) {
    assertNoChatSampling(call.body);
    assert.equal(call.body.model, 'bg');
    assert.equal(call.body.stream, false);
    assert.equal(Object.hasOwn(call.body, 'stream_options'), false);
    assert.equal(Object.hasOwn(call.body, 'max_completion_tokens'), false);
    assert.equal(call.body.reasoning_effort, 'high');
    assert.equal(call.body.max_tokens, REASONING_SAFE_MAX_TOKENS);
    assert.equal(call.body.tool_choice, 'required');
    assert.equal(call.body.tools.length, 1);
    assert.equal(call.body.messages[0].role, 'system');
    assert.equal(call.body.messages[0].content, 'background prompt');
  }
  assert.equal(calls[0].body.messages.length, 2);
  assert.equal(calls[1].body.messages.length, 3);
  assert.deepEqual(presetMessages, [user]);
});

test('runRequestSession shares one deadline across session.complete retries and exposes resolved task metadata', async t => {
  const input = fixture(t);
  input.settings.memory_background_timeout_ms = 10000;
  const signals = [];
  const task = prepareBackgroundTask({ ...input, task: 'reply_suggestions' }, {
    async chatCompletion(_config, messages, signal, extra, _onUsage, purpose) {
      signals.push(signal);
      assert.deepEqual(extra, { reasoning_effort: 'high' });
      assert.equal(purpose, 'task');
      assert.equal(messages[0].content, 'background prompt');
      return signals.length === 1 ? 'first' : 'second';
    },
  });
  assert.equal(task.model, 'bg');
  assert.equal(task.maxTokens, REASONING_SAFE_MAX_TOKENS);
  assert.equal(task.systemPrompt, 'background prompt');

  const out = await task.runRequestSession(async ({ signal, complete }) => {
    assert.ok(signal);
    const a = await complete([user]);
    const b = await complete([user]);
    return `${a}-${b}`;
  });
  assert.equal(out, 'first-second');
  assert.equal(signals.length, 2);
  assert.strictEqual(signals[0], signals[1]);

  // 小窗口下仅 reply_suggestions 将安全下限约束到窗口一半，其他后台任务维持 16384
  const smallWindowSettings = { ...input.settings, context_window: 16384, max_tokens: 4096 };
  assert.equal(prepareBackgroundTask({ ...input, settings: smallWindowSettings, task: 'reply_suggestions' }).maxTokens, 8192);
  assert.equal(prepareBackgroundTask({ ...input, settings: smallWindowSettings, task: 'extract' }).maxTokens, REASONING_SAFE_MAX_TOKENS);
  // 缺少 context_window 时回退默认下限，不得产生 NaN
  const noWindowSettings = { ...input.settings, context_window: undefined, max_tokens: 4096 };
  assert.equal(prepareBackgroundTask({ ...input, settings: noWindowSettings, task: 'reply_suggestions' }).maxTokens, REASONING_SAFE_MAX_TOKENS);
});
