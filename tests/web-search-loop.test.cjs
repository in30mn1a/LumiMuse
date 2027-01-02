// 联网搜索的后台工具循环：假上游（后台 LLM + DeepSeek 搜索接口），只在出站边界 safeFetch 截获。

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const SSRF_GUARD_PATH = require.resolve('../src/lib/ssrf-guard.ts');
const originalLoad = Module._load;
let handler = () => { throw new Error('no upstream handler installed'); };
const calls = [];
const ssrfGuardMock = {
  ...originalLoad.call(Module, SSRF_GUARD_PATH, module, false),
  async safeFetch(url, init = {}) {
    const call = { url: String(url), headers: init.headers, body: JSON.parse(init.body), signal: init.signal };
    calls.push(call);
    return handler(call);
  },
};
Module._load = function loadWithMock(request, parent, isMain) {
  if (request.includes('ssrf-guard')) {
    try {
      if (Module._resolveFilename(request, parent, isMain) === SSRF_GUARD_PATH) return ssrfGuardMock;
    } catch { /* fall through */ }
  }
  return originalLoad.call(this, request, parent, isMain);
};
test.after(() => { Module._load = originalLoad; });

const { runWebSearchForChat } = require('../src/lib/search/web-search-loop.ts');
const { __migrateForTests, __setDbForTests, __resetDbForTests } = require('../src/lib/db.ts');
const { REASONING_SAFE_MAX_TOKENS } = require('../src/lib/api-client.ts');
const { setTaskModelPrompt } = require('../src/lib/task-model-prompts.ts');
const Database = require('better-sqlite3');
const { DEFAULT_SETTINGS } = require('../src/types/index.ts');

const db = new Database(':memory:');
__migrateForTests(db);
__setDbForTests(db);
test.after(__resetDbForTests);
db.prepare("INSERT INTO characters(id, name, background_model) VALUES ('c', '角色', 'bg-model')").run();

const SEARCH_KEY = 'sk-search-secret';
const LLM = {
  ...DEFAULT_SETTINGS, api_base: 'http://llm.test/v1', api_key: 'llm-key',
  model: 'main-model', reasoning_effort: 'high', max_tokens: 128,
};

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
});
const llmToolCall = (...toolCalls) => json({
  choices: [{
    finish_reason: 'tool_calls',
    message: {
      content: '',
      reasoning_content: 'thinking',
      tool_calls: toolCalls.map(([name, args], index) => ({
        id: `call-${name}-${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })),
    },
  }],
});
const llmText = text => json({ choices: [{ finish_reason: 'stop', message: { content: text } }] });
const searchResults = (...items) => json({
  results: items.map(([title, url, summary]) => ({
    title, url, site_name: 'Site', date: '2026-11-01T00:00:00+00:00', summary, snippet: '', content: '',
  })),
});

/** 按顺序应答后台 LLM；搜索/抓取接口按 URL 分流。 */
function install({ llm, search, fetch }) {
  calls.length = 0;
  let llmIndex = 0;
  handler = call => {
    if (call.url === 'https://api.deepseek.com/v1/tools/search') return search(call);
    if (call.url === 'https://api.deepseek.com/v1/tools/fetch') return fetch(call);
    assert.equal(call.url, 'http://llm.test/v1/chat/completions');
    const next = llm[Math.min(llmIndex, llm.length - 1)];
    llmIndex += 1;
    return typeof next === 'function' ? next(call) : next;
  };
}

const run = ({ maxRounds = 6 } = {}) => runWebSearchForChat({
  settings: {
    ...LLM,
    web_search: { provider: 'deepseek', api_keys: { deepseek: SEARCH_KEY }, summary_target_chars: 1500, max_rounds: maxRounds },
  },
  characterId: 'c',
  characterName: '角色',
  messages: [{ role: 'user', content: '我叫阿遥，那部新电影好看吗？' }],
});

const llmCalls = () => calls.filter(call => call.url.startsWith('http://llm.test'));
const searchApiCalls = () => calls.filter(call => call.url.startsWith('https://api.deepseek.com'));

test('searches, reads a page, and returns the summary with only the cited sources', async () => {
  install({
    llm: [
      llmToolCall(['search_web', { query: '新电影 评价' }]),
      llmToolCall(['fetch_url', { id: 2 }]),
      llmText('这部电影口碑不错。\nSOURCES: 2, 9\n'),
    ],
    search: () => searchResults(
      ['影评 A - 影评 A', 'https://a.example/1', '摘要 A'],
      ['影评 B', 'https://b.example/2', '摘要 B'],
      ['坏链接', 'javascript:alert(1)', '不应出现'],
    ),
    fetch: () => json({ title: '影评 B', content: 'B 的正文' }),
  });

  const data = await run();

  assert.equal(data.summary, '这部电影口碑不错。');
  // 9 不是已有编号，被忽略；没被引用的 1 不进来源
  assert.deepEqual(data.sources, [{ title: '影评 B', url: 'https://b.example/2' }]);
  assert.deepEqual(data.queries, ['新电影 评价']);

  // 发往搜索服务的只有查询词和网址，不带对话原文
  assert.deepEqual(searchApiCalls().map(call => call.body), [
    { query: '新电影 评价', count: 8, need_content: false },
    { url: 'https://b.example/2' },
  ]);
  assert.equal(searchApiCalls()[0].headers.Authorization, `Bearer ${SEARCH_KEY}`);

  // 工具结果回灌：非 http 链接被丢弃，重复标题被整理，上游的思考字段原样带回
  const finalMessages = llmCalls()[2].body.messages;
  const toolMessages = finalMessages.filter(message => message.role === 'tool');
  assert.equal(toolMessages.length, 2);
  assert.match(toolMessages[0].content, /^\[1\] 影评 A \| Site \| 2026-11-01\n摘要 A\n\n\[2\] 影评 B/);
  assert.doesNotMatch(toolMessages[0].content, /坏链接|javascript/);
  assert.equal(toolMessages[1].content, 'B 的正文');
  assert.equal(finalMessages.find(message => message.role === 'assistant').reasoning_content, 'thinking');
});

test('pages through long content with start_index', async () => {
  const body = 'x'.repeat(10_000) + 'TAIL';
  install({
    llm: [
      llmToolCall(['search_web', { query: 'q' }]),
      llmToolCall(['fetch_url', { id: 1 }]),
      llmToolCall(['fetch_url', { id: 1, start_index: 10_000 }]),
      llmText('摘要\nSOURCES: 1'),
    ],
    search: () => searchResults(['T', 'https://t.example/', 's']),
    fetch: () => json({ title: 'T', content: body }),
  });

  await run();

  const toolMessages = llmCalls()[3].body.messages.filter(message => message.role === 'tool');
  assert.ok(toolMessages[1].content.endsWith('[正文未完，next_start_index=10000]'));
  assert.equal(toolMessages[2].content, 'TAIL');
  // 同一页只抓一次
  assert.equal(searchApiCalls().filter(call => call.url.endsWith('/fetch')).length, 1);
});

test('tool rounds and final synthesis share the character model, system prompt and deadline', async t => {
  setTaskModelPrompt(db, 'background', 'bg-model', '检索任务提示词');
  t.after(() => setTaskModelPrompt(db, 'background', 'bg-model', ''));
  install({
    llm: [call => (call.body.tools
      ? llmToolCall(['search_web', { query: `q${call.body.messages.length}` }])
      : llmText('基于已有资料的摘要'))],
    search: () => searchResults(['T', 'https://t.example/', '搜索摘要正文']),
    fetch: () => json({ title: '', content: '' }),
  });

  const data = await run({ maxRounds: 2 });

  assert.equal(llmCalls().length, 3);
  assert.ok(calls[0].signal);
  for (const call of calls) assert.equal(call.signal, calls[0].signal);
  for (const { body } of llmCalls()) {
    assert.equal(body.model, 'bg-model');
    assert.equal(body.max_tokens, REASONING_SAFE_MAX_TOKENS);
    assert.equal(body.reasoning_effort, undefined);
    assert.deepEqual(body.messages.filter(m => m.role === 'system'), [{ role: 'system', content: '检索任务提示词' }]);
  }
  // 收尾请求不带工具、也没有工具历史，查到的内容平铺在一条消息里
  const synthesis = llmCalls()[2].body;
  assert.equal(synthesis.tools, undefined);
  assert.equal(synthesis.tool_choice, undefined);
  assert.deepEqual(synthesis.messages.map(message => message.role), ['system', 'user']);
  assert.match(synthesis.messages[1].content, /<search_results>\n\[1\] T \| Site \| 2026-11-01\n搜索摘要正文/);
  assert.equal(data.summary, '基于已有资料的摘要');
  assert.equal(data.queries.length, 2);
  // 模型没列来源、也没读正文：回退为靠前的搜索结果
  assert.deepEqual(data.sources, [{ title: 'T', url: 'https://t.example/' }]);
});

test('falls back to the pages it read when the model lists no sources', async () => {
  install({
    llm: [
      llmToolCall(['search_web', { query: 'q' }]),
      llmToolCall(['fetch_url', { id: 2 }]),
      llmText('没有来源行的摘要'),
    ],
    search: () => searchResults(['A', 'https://a.example/', 's'], ['B', 'https://b.example/', 's']),
    fetch: () => json({ title: 'B', content: '正文' }),
  });

  const data = await run();

  assert.deepEqual(data.sources, [{ title: 'B', url: 'https://b.example/' }]);
});

// 2026-11-15 实测：deepseek-v4.1-flash 收尾时把工具调用写成 DSML 文本，原样当成了摘要。
test('a tool call leaked into the text is not used as the summary', async () => {
  const leaked = '<｜DSML｜ calls>\n<｜DSML｜ invoke name="search_web">\n<｜DSML｜ parameter name="query" string="true">S16 决赛</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>';
  install({
    llm: [
      llmToolCall(['search_web', { query: 'S16 决赛' }]),
      llmText(leaked),
      llmText('决赛前三局 BLG 2:1 领先，最终结果尚未查到。\nSOURCES: 1'),
    ],
    search: () => searchResults(['战报', 'https://news.example/s16', 'BLG 2:1']),
    fetch: () => json({}),
  });

  const data = await run();

  assert.equal(llmCalls().length, 3);
  assert.equal(llmCalls()[2].body.tools, undefined);
  assert.equal(data.summary, '决赛前三局 BLG 2:1 领先，最终结果尚未查到。');
  assert.deepEqual(data.sources, [{ title: '战报', url: 'https://news.example/s16' }]);
});

test('fails instead of passing leaked tool-call text to the character', async () => {
  const leaked = '<｜DSML｜ calls>\n<｜DSML｜ invoke name="search_web"></｜DSML｜ invoke>';
  install({
    llm: [llmToolCall(['search_web', { query: 'q' }]), () => llmText(leaked)],
    search: () => searchResults(['T', 'https://t.example/', 's']),
    fetch: () => json({}),
  });

  await assert.rejects(run(), /没有返回资料摘要/);
});

test('a failed tool call goes back to the model instead of aborting the search', async () => {
  let searchCount = 0;
  install({
    llm: [
      llmToolCall(['search_web', { query: 'first' }]),
      llmToolCall(['search_web', { query: 'second' }]),
      llmText('摘要\nSOURCES: 1'),
    ],
    search: () => {
      searchCount += 1;
      return searchCount === 1
        ? json({ error: { message: `rate limited for ${SEARCH_KEY}` } }, 429)
        : searchResults(['T', 'https://t.example/', 's']);
    },
    fetch: () => json({}),
  });

  const data = await run();

  const firstToolResult = llmCalls()[1].body.messages.find(message => message.role === 'tool').content;
  assert.match(firstToolResult, /^错误：DeepSeek API error 429/);
  assert.doesNotMatch(firstToolResult, new RegExp(SEARCH_KEY));
  assert.equal(data.summary, '摘要');
});

test('fails when nothing was found, reporting the search error without the key', async () => {
  install({
    llm: [llmToolCall(['search_web', { query: 'q' }]), llmText('凭记忆写的内容')],
    search: () => json({ error: { message: `invalid key ${SEARCH_KEY}` } }, 401),
    fetch: () => json({}),
  });

  await assert.rejects(run(), error => {
    assert.match(error.message, /DeepSeek API error 401/);
    assert.doesNotMatch(error.message, new RegExp(SEARCH_KEY));
    return true;
  });
});

test('fails when the model answers without searching', async () => {
  install({ llm: [llmText('我直接回答')], search: () => searchResults(), fetch: () => json({}) });

  await assert.rejects(run(), /没有执行搜索/);
});

test('runWebSearchLoop overlaps search_web calls under concurrency cap and commits IDs in toolCalls order', async () => {
  const { runWebSearchLoop, MAX_TOOL_CONCURRENCY } = require('../src/lib/search/web-search-loop.ts');
  assert.equal(MAX_TOOL_CONCURRENCY, 4);

  const deferreds = new Map();
  const makeDeferred = key => {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    deferreds.set(key, { promise, resolve });
    return promise;
  };

  let inFlight = 0;
  let peakInFlight = 0;
  const started = [];
  const recordedToolMessages = [];

  const backend = {
    async search(query) {
      started.push(query);
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        return await makeDeferred(query);
      } finally {
        inFlight -= 1;
      }
    },
    async fetchPage() {
      throw new Error('unexpected fetchPage');
    },
  };

  let round = 0;
  const request = async messages => {
    round += 1;
    if (round === 1) {
      return {
        text: '',
        toolCalls: [
          { id: 'c0', name: 'search_web', arguments: JSON.stringify({ query: 'q0' }) },
          { id: 'c1', name: 'search_web', arguments: JSON.stringify({ query: 'q1' }) },
          { id: 'c2', name: 'search_web', arguments: JSON.stringify({ query: 'q2' }) },
          { id: 'c3', name: 'search_web', arguments: JSON.stringify({ query: 'q3' }) },
          { id: 'c4', name: 'search_web', arguments: JSON.stringify({ query: 'q4' }) },
          { id: 'c5', name: 'search_web', arguments: JSON.stringify({ query: 'q5' }) },
        ],
      };
    }
    recordedToolMessages.push(...messages.filter(m => m.role === 'tool'));
    return { text: '并发摘要\nSOURCES: 1, 2, 3, 4, 5, 6', toolCalls: [] };
  };

  const loopPromise = runWebSearchLoop({
    request,
    backend,
    conversationText: '用户: 查六个主题',
    nowText: '2026-11-15 10:00',
    summaryTargetChars: 500,
    maxRounds: 4,
  });

  // 等待首批 4 个并发启动（受默认并发上限 4 限制，q4/q5 尚未启动）
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(peakInFlight, 4);
  assert.deepEqual(started, ['q0', 'q1', 'q2', 'q3']);

  // 故意按逆序完成：q3 -> q2 -> q1 -> q0，释放槽位后再完成 q5 -> q4
  deferreds.get('q3').resolve([{ title: 'R3', url: 'https://r.example/3', site: 'S', date: '', summary: 's3' }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(peakInFlight, 4);
  assert.deepEqual(started, ['q0', 'q1', 'q2', 'q3', 'q4']);

  deferreds.get('q2').resolve([
    { title: 'R2', url: 'https://r.example/2', site: 'S', date: '', summary: 's2' },
    { title: 'Shared', url: 'https://r.example/shared', site: 'S', date: '', summary: 'shared-from-q2' },
  ]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(peakInFlight, 4);
  assert.deepEqual(started, ['q0', 'q1', 'q2', 'q3', 'q4', 'q5']);

  deferreds.get('q5').resolve([{ title: 'R5', url: 'https://r.example/5', site: 'S', date: '', summary: 's5' }]);
  deferreds.get('q4').resolve([{ title: 'R4', url: 'https://r.example/4', site: 'S', date: '', summary: 's4' }]);
  deferreds.get('q1').resolve([
    { title: 'Shared', url: 'https://r.example/shared', site: 'S', date: '', summary: 'shared-from-q1' },
    { title: 'R1', url: 'https://r.example/1', site: 'S', date: '', summary: 's1' },
  ]);
  deferreds.get('q0').resolve([{ title: 'R0', url: 'https://r.example/0', site: 'S', date: '', summary: 's0' }]);

  const data = await loopPromise;

  assert.equal(peakInFlight, 4);
  // queries 与 tool messages 必须严格按原始 toolCalls 顺序提交
  assert.deepEqual(data.queries, ['q0', 'q1', 'q2', 'q3', 'q4', 'q5']);
  assert.deepEqual(recordedToolMessages.map(m => m.tool_call_id), ['c0', 'c1', 'c2', 'c3', 'c4', 'c5']);
  // 结果编号必须按 toolCalls 顺序递增：q0->[1], q1->[2](shared),[3](R1), q2->[4](R2),[2](shared复现), q3->[5], q4->[6], q5->[7]
  assert.match(recordedToolMessages[0].content, /^\[1\] R0/);
  assert.match(recordedToolMessages[1].content, /^\[2\] Shared[\s\S]*\[3\] R1/);
  assert.match(recordedToolMessages[2].content, /^\[4\] R2[\s\S]*\[2\] Shared/);
  assert.match(recordedToolMessages[3].content, /^\[5\] R3/);
  assert.match(recordedToolMessages[4].content, /^\[6\] R4/);
  assert.match(recordedToolMessages[5].content, /^\[7\] R5/);
  assert.deepEqual(data.sources.map(s => s.url), [
    'https://r.example/0',
    'https://r.example/shared',
    'https://r.example/1',
    'https://r.example/2',
    'https://r.example/3',
    'https://r.example/4',
  ]);
});

test('runWebSearchLoop overlaps fetch_url calls, deduplicates identical in-flight fetches, and keeps deterministic order', async () => {
  const { runWebSearchLoop } = require('../src/lib/search/web-search-loop.ts');

  const fetchCalls = [];
  const deferreds = new Map();
  let inFlight = 0;
  let peakInFlight = 0;
  const recordedToolMessages = [];

  const backend = {
    async search() {
      return [
        { title: 'Page 1', url: 'https://p.example/1', site: 'S', date: '', summary: 's1' },
        { title: 'Page 2', url: 'https://p.example/2', site: 'S', date: '', summary: 's2' },
      ];
    },
    async fetchPage(url) {
      fetchCalls.push(url);
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      let resolve;
      const promise = new Promise(r => { resolve = r; });
      deferreds.set(url, { resolve });
      try {
        return await promise;
      } finally {
        inFlight -= 1;
      }
    },
  };

  let round = 0;
  const request = async messages => {
    round += 1;
    if (round === 1) {
      return {
        text: '',
        toolCalls: [{ id: 's0', name: 'search_web', arguments: JSON.stringify({ query: 'pages' }) }],
      };
    }
    if (round === 2) {
      return {
        text: '',
        toolCalls: [
          { id: 'f0', name: 'fetch_url', arguments: JSON.stringify({ id: 1, start_index: 0 }) },
          { id: 'f1', name: 'fetch_url', arguments: JSON.stringify({ id: 2, start_index: 0 }) },
          { id: 'f2', name: 'fetch_url', arguments: JSON.stringify({ id: 1, start_index: 10_000 }) },
        ],
      };
    }
    recordedToolMessages.push(...messages.filter(m => m.role === 'tool'));
    // 故意不列 SOURCES，验证回退 pages.keys() 也按 toolCalls 顺序（1 在 2 之前）
    return { text: '未列来源的摘要', toolCalls: [] };
  };

  const loopPromise = runWebSearchLoop({
    request,
    backend,
    conversationText: '用户: 读两页',
    nowText: '2026-11-15 10:00',
    summaryTargetChars: 500,
    maxRounds: 4,
    maxToolConcurrency: 3,
  });

  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  // 同一轮中 id=1 被请求两次，但底层 fetchPage 只发起一次，且 id=1 与 id=2 重叠执行
  assert.equal(peakInFlight, 2);
  assert.deepEqual(fetchCalls, ['https://p.example/1', 'https://p.example/2']);

  // 先完成 Page 2，再完成 Page 1
  deferreds.get('https://p.example/2').resolve({ title: 'Page 2', content: 'BODY-2' });
  await new Promise(resolve => setImmediate(resolve));
  deferreds.get('https://p.example/1').resolve({ title: 'Page 1', content: 'A'.repeat(10_000) + 'TAIL-1' });

  const data = await loopPromise;
  const fetchMessages = recordedToolMessages.slice(1);
  assert.deepEqual(fetchMessages.map(m => m.tool_call_id), ['f0', 'f1', 'f2']);
  assert.ok(fetchMessages[0].content.endsWith('[正文未完，next_start_index=10000]'));
  assert.equal(fetchMessages[1].content, 'BODY-2');
  assert.equal(fetchMessages[2].content, 'TAIL-1');
  assert.deepEqual(data.sources.map(s => s.url), ['https://p.example/1', 'https://p.example/2']);
});

test('runWebSearchLoop reads a result found by an earlier search in the same round', async () => {
  const { runWebSearchLoop } = require('../src/lib/search/web-search-loop.ts');
  const fetched = [];
  let toolMessages = [];
  let round = 0;
  const data = await runWebSearchLoop({
    request: async messages => {
      round += 1;
      if (round === 1) {
        return {
          text: '',
          toolCalls: [
            { id: 's0', name: 'search_web', arguments: JSON.stringify({ query: 'q' }) },
            { id: 'f0', name: 'fetch_url', arguments: JSON.stringify({ id: 1 }) },
            { id: 'f1', name: 'fetch_url', arguments: JSON.stringify({ id: 9 }) },
          ],
        };
      }
      toolMessages = messages.filter(message => message.role === 'tool');
      return { text: '摘要\nSOURCES: 1', toolCalls: [] };
    },
    backend: {
      search: async () => [{ title: 'P', url: 'https://p.example/1', site: 'S', date: '', summary: 's' }],
      fetchPage: async url => { fetched.push(url); return { title: 'P', content: 'BODY' }; },
    },
    conversationText: '用户: 查',
    nowText: '2026-11-15 10:00',
    summaryTargetChars: 500,
    maxRounds: 2,
  });

  assert.deepEqual(fetched, ['https://p.example/1']);
  assert.equal(toolMessages[1].content, 'BODY');
  assert.match(toolMessages[2].content, /id 不是已有的搜索结果编号/);
  assert.deepEqual(data.sources.map(source => source.url), ['https://p.example/1']);
});

test('runWebSearchLoop aborts in-flight tool calls and skips remaining queued calls when signal aborts', async () => {
  const { runWebSearchLoop } = require('../src/lib/search/web-search-loop.ts');
  const controller = new AbortController();
  const started = [];
  let abortedObserved = 0;

  const backend = {
    async search(query, _count, signal) {
      started.push(query);
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          abortedObserved += 1;
          reject(new Error('aborted'));
        }, { once: true });
      });
    },
    async fetchPage() {
      throw new Error('unexpected fetchPage');
    },
  };

  const loopPromise = runWebSearchLoop({
    request: async () => ({
      text: '',
      toolCalls: [
        { id: 'c0', name: 'search_web', arguments: JSON.stringify({ query: 'q0' }) },
        { id: 'c1', name: 'search_web', arguments: JSON.stringify({ query: 'q1' }) },
        { id: 'c2', name: 'search_web', arguments: JSON.stringify({ query: 'q2' }) },
      ],
    }),
    backend,
    signal: controller.signal,
    conversationText: '用户: 查',
    nowText: '2026-11-15 10:00',
    summaryTargetChars: 500,
    maxRounds: 2,
    maxToolConcurrency: 2,
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['q0', 'q1']);
  controller.abort(new Error('user-cancelled'));

  await assert.rejects(loopPromise, /aborted|user-cancelled/);
  assert.equal(abortedObserved, 2);
  assert.deepEqual(started, ['q0', 'q1']);
});
