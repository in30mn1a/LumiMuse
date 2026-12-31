// 行为药丸：真实 route.ts → chat-engine.ts → 预设组装 / SPreset 运行时，只在出站边界 safeFetch 截获请求体。
// 不挂药丸时请求逐字节不变由 tests/chat-isolation.test.cjs 的快照负责，这里再补「空白药丸 = 不传」。

process.env.TZ = 'UTC';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const SSRF_GUARD_PATH = require.resolve('../src/lib/ssrf-guard.ts');
const MEMORY_QUEUE_PATH = require.resolve('../src/lib/memory-queue.ts');
const MEMORY_RETRIEVAL_PATH = require.resolve('../src/lib/memory-retrieval.ts');
const originalLoad = Module._load;

const PILL = '今晚只听我说，别给建议。';
const NOTE_OPEN = '<next_reply_note>';
const NOTE_CLOSE = '</next_reply_note>';
const WORDS = '今天好累呀。';
const REPLY = '那就靠过来吧。';
const SEARCH_SUMMARY = '《潮汐》上周五上映，首周末票房三亿。';
const PNG = 'data:image/png;base64,iVBORw0KGgo=';

let upstream = [];
let retrievalQueries = [];
let extractionCalls = [];
let chatFailure = null;

function respond(call) {
  if (call.url.startsWith('https://api.deepseek.com/')) {
    return Response.json({ results: [{ title: '潮汐票房报道', url: 'https://news.example/tide', site_name: 'News', date: '', summary: '首周末三亿' }] });
  }
  const body = JSON.parse(call.body);
  if (body.tools) {
    // 联网的后台工具循环：先调用搜索，拿到工具结果后交摘要
    const searched = body.messages.some(message => message.role === 'tool');
    return Response.json({ choices: [{ finish_reason: 'stop', message: searched
      ? { content: `${SEARCH_SUMMARY}\nSOURCES: 1` }
      : { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search_web', arguments: '{"query":"潮汐 票房"}' } }] } }] });
  }
  if (chatFailure) return chatFailure(call);
  return Response.json({
    choices: [{ index: 0, message: { role: 'assistant', content: REPLY }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

const ssrfGuardMock = {
  ...originalLoad.call(Module, SSRF_GUARD_PATH, module, false),
  async safeFetch(url, init = {}) {
    const call = { url: String(url), body: init.body };
    upstream.push(call);
    return respond(call);
  },
};
let memoryRetrievalMock = null;
Module._load = function loadWithMocks(request, parent, isMain) {
  if (request.includes('ssrf-guard') || request.includes('memory-queue') || request.includes('memory-retrieval')) {
    let target = null;
    try { target = Module._resolveFilename(request, parent, isMain); } catch { /* fall through */ }
    if (target === SSRF_GUARD_PATH) return ssrfGuardMock;
    if (target === MEMORY_QUEUE_PATH) return { enqueueExtraction(...args) { extractionCalls.push(JSON.stringify(args)); } };
    if (target === MEMORY_RETRIEVAL_PATH) {
      const actual = originalLoad.call(this, request, parent, isMain);
      memoryRetrievalMock ??= {
        ...actual,
        retrieveWorkingMemoryPackage(options) {
          retrievalQueries.push(options.queryText);
          return actual.retrieveWorkingMemoryPackage(options);
        },
      };
      return memoryRetrievalMock;
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};
test.after(() => { Module._load = originalLoad; });

const { __migrateForTests, __setDbForTests } = require('../src/lib/db.ts');
const { estimateTokens } = require('../src/lib/token-counter.ts');

function setup(t, { settings = {}, name = '澪' } = {}) {
  const db = new Database(':memory:');
  __migrateForTests(db);
  __setDbForTests(db);
  t.after(() => db.close());

  const upsert = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
  // 关掉时间戳：消息落库时间是真实时钟，带进请求体就没法逐字节比较。
  const values = {
    api_base: 'http://upstream.test/v1', api_key: 'k', model: 'm', streaming: false,
    memory_inject: false, show_timestamps: false, ...settings,
  };
  for (const [key, value] of Object.entries(values)) upsert.run(key, JSON.stringify(value));

  db.prepare(`INSERT INTO characters (id, name, system_prompt, active_preset_id, created_at, updated_at)
    VALUES ('char', ?, '你是澪。', '__none__', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`).run(name);
  db.prepare(`INSERT INTO conversations (id, character_id, title, created_at, updated_at)
    VALUES ('conv', 'char', 't', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`).run();

  upstream = [];
  retrievalQueries = [];
  extractionCalls = [];
  chatFailure = null;
  return db;
}

function usePreset(db, entries, extensions) {
  const presets = require('../src/lib/prompt-presets.ts');
  const preset = presets.createPreset({ name: 'fixture', extensions });
  entries.forEach((entry, index) => presets.upsertEntry({
    preset_id: preset.id, name: `entry-${index}`, sort_order: (index + 1) * 10, ...entry,
  }));
  db.prepare("UPDATE characters SET active_preset_id = ? WHERE id = 'char'").run(preset.id);
}

const HISTORY_MARKER = { role: 'system', is_marker: true, marker_key: 'chatHistory' };
const PRESET_HEAD = { role: 'system', content: '预设开头' };

function addMessage(db, seq, role, content) {
  db.prepare(`INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, 'conv', ?, ?, 0, ?, ?, '{}')`)
    .run(`msg-${seq}`, role, content, `2026-11-02T00:00:${String(seq).padStart(2, '0')}.000Z`, seq);
}

async function chat(body) {
  const { POST } = require('../src/app/api/chat/route.ts');
  const response = await POST(new Request('http://localhost/api/chat', {
    method: 'POST',
    body: JSON.stringify({
      conversation_id: 'conv',
      client_now_iso: '2026-11-15T01:00:00.000Z',
      client_timezone: 'Asia/Shanghai',
      ...body,
    }),
  }));
  return { status: response.status, text: await response.text() };
}

/** 发给角色聊天模型的请求体原文（不含联网的后台工具循环和搜索接口）。 */
const chatBodies = () => upstream
  .filter(call => call.url === 'http://upstream.test/v1/chat/completions')
  .map(call => call.body)
  .filter(body => !JSON.parse(body).tools);

const lastMessages = () => JSON.parse(chatBodies().at(-1)).messages;
const textOf = message => (typeof message.content === 'string'
  ? message.content
  : message.content.filter(part => part.type === 'text').map(part => part.text).join('\n'));
const lastUser = messages => messages.findLast(message => message.role === 'user');
const countOf = (text, needle) => text.split(needle).length - 1;

/** 断言这些片段都出现且次序一致。 */
function assertOrder(text, ...needles) {
  let from = 0;
  for (const needle of needles) {
    const index = text.indexOf(needle, from);
    assert.ok(index >= 0, `「${needle}」应出现在它前面的片段之后：\n${text}`);
    from = index + needle.length;
  }
}

/** 全库所有表拼成一段文本，用来确认某段文字没有落到任何地方。 */
function dumpDb(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
    .map(({ name }) => { try { return JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()); } catch { return ''; } })
    .join('\n');
}

const assertNotStored = (db, needle = PILL) => {
  const dump = dumpDb(db);
  assert.ok(dump.includes(REPLY), '对照：dump 确实读到了落库的回复');
  assert.equal(dump.includes(needle), false, '药丸文字不得落库');
  assert.equal(dump.includes('next_reply_note'), false, '药丸的包裹文字不得落库');
};

const INLINE_IMAGE = { image_gen: { enabled: true, inline_prompt: true, inline_prompt_position: 'last_user' } };

// ---------- 普通路径 ----------

test('the pill follows the user words in the last user message, is never stored, and is gone next turn', async t => {
  const db = setup(t);

  await chat({ content: WORDS, behavior_pill: PILL });
  const first = lastMessages();
  assert.equal(first.at(-1).role, 'user');
  // 关掉时间戳后当前时间块前置在这条 user 里，所以只看原话与药丸相邻、药丸收尾
  assert.ok(first.at(-1).content.includes(`${WORDS}\n\n${NOTE_OPEN}\n`));
  assert.ok(first.at(-1).content.endsWith(`\n\n${PILL}\n${NOTE_CLOSE}`));
  assert.equal(countOf(chatBodies()[0], PILL), 1);
  assert.equal(first[0].content.includes(PILL), false);
  assert.equal(db.prepare("SELECT content FROM messages WHERE role = 'user'").get().content, WORDS);
  assertNotStored(db);

  await chat({ content: '晚安。' });
  assert.equal(chatBodies().length, 2);
  assert.equal(chatBodies()[1].includes(PILL), false);
  assert.equal(chatBodies()[1].includes('next_reply_note'), false);
  // 上一轮的原话还在历史里，且恢复成没挂药丸的样子
  assert.equal(lastMessages()[1].content, WORDS);
});

test('regenerating applies the pill to the user message being answered', async t => {
  const db = setup(t);
  addMessage(db, 1, 'user', WORDS);
  addMessage(db, 2, 'assistant', '旧回复');
  addMessage(db, 3, 'user', '后面的话');
  addMessage(db, 4, 'assistant', '后面的回复');

  await chat({ content: '', regenerate_assistant_id: 'msg-2', skip_user_insert: true, behavior_pill: PILL });

  const messages = lastMessages();
  assert.equal(messages.at(-1).role, 'user');
  assertOrder(messages.at(-1).content, WORDS, NOTE_OPEN, PILL);
  assert.equal(chatBodies()[0].includes('后面的话'), false);
  assertNotStored(db);
  const versions = JSON.parse(db.prepare("SELECT metadata FROM messages WHERE id = 'msg-2'").get().metadata).versions;
  assert.deepEqual(versions.map(version => version.content), ['旧回复', REPLY]);
});

test('answering an existing user message applies the pill with and without an insert anchor', async t => {
  const db = setup(t);
  addMessage(db, 1, 'user', '第一句');
  addMessage(db, 2, 'assistant', '第一答');
  addMessage(db, 3, 'user', WORDS);

  await chat({ content: WORDS, skip_user_insert: true, behavior_pill: PILL });
  assertOrder(lastMessages().at(-1).content, WORDS, NOTE_OPEN, PILL);

  await chat({ content: '第一句', skip_user_insert: true, insert_assistant_after_user_id: 'msg-1', behavior_pill: PILL });
  const anchored = lastMessages();
  assert.equal(anchored.at(-1).role, 'user');
  assertOrder(anchored.at(-1).content, '第一句', NOTE_OPEN, PILL);
  assert.equal(chatBodies()[1].includes(WORDS), false);

  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE role = 'user'").get().n, 2);
  assertNotStored(db);
});

test('with the inline image instruction on the last user message the order is words, pill, instruction', async t => {
  const { buildInlinePromptInstruction } = require('../src/lib/inline-image-prompt.ts');
  const instructionHead = buildInlinePromptInstruction('', '', 'danbooru').slice(0, 20);

  for (const preset of [false, true]) {
    const db = setup(t, { settings: INLINE_IMAGE });
    if (preset) usePreset(db, [PRESET_HEAD, HISTORY_MARKER]);
    await chat({ content: WORDS, behavior_pill: PILL });
    const content = lastUser(lastMessages()).content;
    assertOrder(content, WORDS, NOTE_OPEN, PILL, NOTE_CLOSE, instructionHead);
    assert.ok(content.indexOf(instructionHead) > content.indexOf(NOTE_CLOSE), '生图指令只在药丸之后');
  }
});

test('web search results come before the pill and the search never sees it', async t => {
  const saved = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'sk-test';
  t.after(() => {
    if (saved === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = saved;
  });
  const db = setup(t, { settings: { web_search: { enabled: true } } });

  await chat({ content: '《潮汐》好看吗？', web_search: true, behavior_pill: PILL });

  assert.equal(chatBodies().length, 1);
  assertOrder(lastMessages().at(-1).content, '《潮汐》好看吗？', '<web_search_results>', SEARCH_SUMMARY, '</web_search_results>', NOTE_OPEN, PILL);
  const searchCalls = upstream.filter(call => call.body !== chatBodies()[0]);
  assert.ok(searchCalls.length >= 2, '后台工具循环和搜索接口都被调用');
  assert.equal(searchCalls.some(call => String(call.body).includes(PILL)), false);
  assertNotStored(db);
});

test('the pill is attached to a multimodal user message without losing the image', async t => {
  for (const preset of [false, true]) {
    const db = setup(t, { settings: INLINE_IMAGE });
    if (preset) usePreset(db, [PRESET_HEAD, HISTORY_MARKER]);
    await chat({ content: WORDS, behavior_pill: PILL, attachments: [{ type: 'image', name: 'a.png', data: PNG, mimeType: 'image/png' }] });

    const user = lastUser(lastMessages());
    assert.ok(Array.isArray(user.content));
    assert.equal(user.content.filter(part => part.type === 'image_url').length, 1);
    assertOrder(textOf(user), WORDS, NOTE_OPEN, PILL, NOTE_CLOSE, '[IMG]');
    assert.equal(countOf(chatBodies().at(-1), PILL), 1);
    assertNotStored(db);
  }
});

test('a request without any user message still carries the pill as a user message', async t => {
  // 时间戳开启时没有前置的当前时间块，组装结果里一条 user 都没有
  for (const show_timestamps of [true, false]) {
    const db = setup(t, { settings: { show_timestamps } });
    addMessage(db, 1, 'assistant', '开场白');

    await chat({ content: '', regenerate_assistant_id: 'msg-1', skip_user_insert: true, behavior_pill: PILL });

    assert.equal(lastMessages().at(-1).role, 'user');
    assert.ok(lastMessages().at(-1).content.includes(PILL));
  }
});

test('{{char}} and {{user}} are replaced case-insensitively and names are inserted literally', async t => {
  const name = "$&澪$1$'";
  for (const preset of [false, true]) {
    const db = setup(t, { name });
    if (preset) usePreset(db, [PRESET_HEAD, HISTORY_MARKER]);
    await chat({ content: WORDS, behavior_pill: '{{char}}/{{CHAR}} 陪着 {{user}}/{{User}}' });
    assert.ok(lastUser(lastMessages()).content.includes(`\n${name}/${name} 陪着 用户/用户\n`));
  }
});

test('a blank pill leaves the request byte-for-byte identical to one without a pill', async t => {
  for (const preset of [false, true]) {
    const bodies = [];
    for (const extra of [{}, { behavior_pill: '' }, { behavior_pill: ' \n\t　' }, { behavior_pill: PILL }]) {
      const db = setup(t, { settings: INLINE_IMAGE });
      if (preset) usePreset(db, [PRESET_HEAD, HISTORY_MARKER]);
      await chat({ content: WORDS, ...extra });
      bodies.push(chatBodies()[0]);
    }
    assert.ok(bodies[0].includes(WORDS));
    assert.equal(bodies[1] === bodies[0], true, '空串');
    assert.equal(bodies[2] === bodies[0], true, '全空白');
    assert.equal(bodies[3] === bodies[0], false, '对照：真药丸会改变请求');
  }
});

test('the pill counts toward the history budget and is sent whole', async t => {
  const longPill = '只听我说。'.repeat(800);
  const oldMessage = '很久以前的话。'.repeat(60);
  const pillTokens = estimateTokens(longPill);
  const send = async (preset, contextWindow, pill) => {
    const db = setup(t, { settings: { max_tokens: 1, context_window: contextWindow } });
    if (preset) usePreset(db, [PRESET_HEAD, HISTORY_MARKER]);
    addMessage(db, 1, 'user', oldMessage);
    addMessage(db, 2, 'assistant', '旧回答');
    await chat({ content: WORDS, ...(pill ? { behavior_pill: pill } : {}) });
    return chatBodies()[0];
  };

  for (const preset of [false, true]) {
    const roomy = JSON.parse(await send(preset, 1_000_000)).messages;
    const needed = roomy.reduce((sum, message) => sum + estimateTokens(textOf(message)), 0);
    // 余量远小于药丸：只有把药丸计入基数，旧历史才会被裁掉。
    const contextWindow = needed + Math.floor(pillTokens / 2);

    const without = await send(preset, contextWindow);
    assert.ok(without.includes(oldMessage), '不带药丸时旧历史放得下');
    const withPill = await send(preset, contextWindow, longPill);
    assert.equal(withPill.includes(oldMessage), false, '带长药丸时旧历史被裁掉');
    assert.ok(withPill.includes(longPill), '药丸本身不截断');
    assert.ok(withPill.includes(WORDS), '当前消息保留');
  }
});

// ---------- 不留痕 ----------

test('memory retrieval and extraction never see the pill', async t => {
  const db = setup(t, { settings: { memory_inject: true, memory_trigger_interval_enabled: true, memory_interval: 1 } });

  await chat({ content: WORDS, behavior_pill: PILL });
  await chat({ content: '', regenerate_assistant_id: db.prepare("SELECT id FROM messages WHERE role = 'assistant'").get().id, skip_user_insert: true, behavior_pill: PILL });

  assert.ok(chatBodies().every(body => body.includes(PILL)));
  assert.equal(retrievalQueries.length, 2);
  assert.equal(retrievalQueries[0], WORDS);
  assert.equal(retrievalQueries.some(query => query.includes(PILL)), false);
  assert.ok(extractionCalls.length >= 1);
  assert.ok(extractionCalls[0].includes(WORDS));
  assert.equal(extractionCalls.some(call => call.includes(PILL) || call.includes('next_reply_note')), false);
  assertNotStored(db);
});

test('a failed reply leaves no pill text in logs or the database even when the upstream echoes the request', async t => {
  const db = setup(t);
  const { structuredLog, setStructuredLogSink } = require('../src/lib/structured-log.ts');
  assert.equal(typeof structuredLog, 'function');
  const records = [];
  setStructuredLogSink(record => records.push(record));
  t.after(() => setStructuredLogSink(null));
  const output = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
    t.mock.method(console, method, (...args) => output.push(args.map(String).join(' ')));
  }
  chatFailure = call => new Response(JSON.stringify({ error: { message: `bad request: ${call.body}` } }), { status: 400 });

  await chat({ content: WORDS, behavior_pill: PILL });
  t.mock.restoreAll();

  assert.ok(chatBodies()[0].includes(PILL));
  assert.ok(records.some(record => record.event === 'chat.reply_failed'));
  assert.equal(JSON.stringify(records).includes(PILL), false);
  assert.equal(output.join('\n').includes(PILL), false);
  assert.equal(dumpDb(db).includes(PILL), false);
});

test('a non-string or oversized pill is rejected before any upstream call', async t => {
  setup(t);
  const { MAX_MESSAGE_CONTENT } = require('../src/lib/schemas.ts');
  assert.equal((await chat({ content: WORDS, behavior_pill: { content: PILL } })).status, 400);
  assert.equal((await chat({ content: WORDS, behavior_pill: '听我说 '.repeat(MAX_MESSAGE_CONTENT / 4 + 1) })).status, 400);
  assert.equal(upstream.length, 0);
});

// ---------- 预设路径 ----------

test('preset path: the pill goes to the last user message after the words, also when regenerating', async t => {
  const db = setup(t);
  usePreset(db, [PRESET_HEAD, HISTORY_MARKER, { role: 'user', content: '预设收尾（user）' }]);
  addMessage(db, 1, 'user', WORDS);
  addMessage(db, 2, 'assistant', '旧回复');

  await chat({ content: '', regenerate_assistant_id: 'msg-2', skip_user_insert: true, behavior_pill: PILL });

  const messages = lastMessages();
  assertOrder(lastUser(messages).content, WORDS, '预设收尾（user）', NOTE_OPEN, PILL);
  assert.equal(countOf(chatBodies()[0], PILL), 1);
  assertNotStored(db);
});

test('preset path: the pill follows words supplied by {{lastUserMessage}} in a user entry', async t => {
  const db = setup(t);
  usePreset(db, [
    { role: 'user', content: '<story_history>' }, HISTORY_MARKER, { role: 'user', content: '</story_history>' },
    { role: 'user', content: '<input>{{lastUserMessage}}</input>' },
  ]);
  addMessage(db, 1, 'user', '旧问题');
  addMessage(db, 2, 'assistant', '旧回答');

  await chat({ content: WORDS, behavior_pill: PILL });

  const messages = lastMessages();
  assertOrder(lastUser(messages).content, `<input>${WORDS}</input>`, NOTE_OPEN, PILL);
  assert.equal(countOf(chatBodies()[0], WORDS), 1, '对照：原话只由宏承载');
});

test('preset path: short words appearing in trailing system or prefill entries do not detach the pill', async t => {
  const db = setup(t);
  usePreset(db, [
    HISTORY_MARKER,
    { role: 'user', content: '<input>{{lastUserMessage}}</input>' },
    { role: 'system', content: '请继续保持自然文风，不要出戏。' },
    { role: 'assistant', content: '好的，' },
  ]);
  addMessage(db, 1, 'user', '旧问题');
  addMessage(db, 2, 'assistant', '旧回答');

  for (const shortWord of ['继续', '好']) {
    await chat({ content: shortWord, behavior_pill: PILL });
    const messages = lastMessages();
    const userMsg = lastUser(messages);
    assertOrder(userMsg.content, `<input>${shortWord}</input>`, NOTE_OPEN, PILL);
    assert.equal(messages.at(-1).role, 'system');
    assert.ok(messages.some(message => message.role === 'assistant' && message.content === '好的，'));
    assert.equal(
      messages.indexOf(userMsg) < messages.findIndex(message => message.role === 'assistant' && message.content === '好的，'),
      true,
      '药丸挂在原 user 上，不能插到 assistant prefill 后面破坏续写',
    );
  }
});

test('preset path: RONG layout with {{lastUserMessage}} before the history block keeps the pill on that user message', async t => {
  const db = setup(t);
  usePreset(db, [
    { role: 'user', content: '<input>{{lastUserMessage}}</input>' },
    { role: 'system', content: '隔' },
    { role: 'user', content: '<story_history>' },
    HISTORY_MARKER,
    { role: 'user', content: '</story_history>' },
    { role: 'system', content: '收尾' },
  ]);
  addMessage(db, 1, 'user', '旧问题');
  addMessage(db, 2, 'assistant', '旧回答');

  await chat({ content: WORDS, behavior_pill: PILL });

  const messages = lastMessages();
  assertOrder(lastUser(messages).content, `<input>${WORDS}</input>`, NOTE_OPEN, PILL);
  assert.equal(messages.at(-1).role, 'system');
});

test('preset path: in-chat system entry carrying {{lastUserMessage}} with timestamps still places the pill after the words', async t => {
  const db = setup(t, { settings: { show_timestamps: true } });
  usePreset(db, [
    HISTORY_MARKER,
    { role: 'system', content: '<input>{{lastUserMessage}}</input>', injection_position: 1, injection_depth: 0 },
    { role: 'system', content: '收尾' },
  ]);
  addMessage(db, 1, 'user', '旧问题');
  addMessage(db, 2, 'assistant', '旧回答');

  await chat({ content: WORDS, behavior_pill: PILL });

  const messages = lastMessages();
  assertOrder(messages.map(textOf).join('\n'), `<input>${WORDS}</input>`, NOTE_OPEN, PILL);
});

test('preset path: when assembly leaves no real user message the pill becomes the final user message', async t => {
  const db = setup(t, { settings: INLINE_IMAGE });
  usePreset(db, [HISTORY_MARKER, { role: 'system', content: '<input>{{lastUserMessage}}</input>' }]);

  await chat({ content: WORDS });
  // 原话搬进 system 后，历史 user 被完整摘除；本轮生图指令单独挂在新建的 user 上，不混在 system 里。
  const withoutPill = lastMessages();
  const usersWithoutPill = withoutPill.filter(message => message.role === 'user');
  assert.equal(usersWithoutPill.length, 1, '对照：原话由宏承载后，生图指令单独占一条本轮 user');
  assert.ok(!usersWithoutPill[0].content.includes(WORDS));
  assertOrder(withoutPill.map(textOf).join('\n'), `<input>${WORDS}</input>`, usersWithoutPill[0].content);

  db.prepare('DELETE FROM messages').run();
  await chat({ content: WORDS, behavior_pill: PILL });
  const messages = lastMessages();
  assert.equal(messages.at(-1).role, 'user');
  assert.equal(messages.filter(message => message.role === 'user').length, 1);
  assertOrder(messages.at(-1).content, NOTE_OPEN, PILL, NOTE_CLOSE, '[IMG]');
});

test('preset path: the pill is not attached to an older turn when a system entry carries the words', async t => {
  const db = setup(t);
  usePreset(db, [HISTORY_MARKER, { role: 'system', content: '<input>{{lastUserMessage}}</input>' }]);
  addMessage(db, 1, 'user', '旧问题');
  addMessage(db, 2, 'assistant', '旧回答');

  await chat({ content: WORDS, behavior_pill: PILL });

  const messages = lastMessages();
  const flat = messages.map(textOf).join('\n');
  assertOrder(flat, '旧问题', '旧回答', WORDS, NOTE_OPEN, PILL);
  assert.equal(messages.find(message => textOf(message).includes('旧问题')).content, '旧问题');
  assert.ok(lastUser(messages).content.includes(PILL));
});

test('preset path: the pill follows the words in a new turn when the timestamped original user is stripped', async t => {
  const db = setup(t, { settings: { show_timestamps: true } });
  usePreset(db, [HISTORY_MARKER, { role: 'system', content: '<input>{{lastUserMessage}}</input>' }]);

  await chat({ content: WORDS, behavior_pill: PILL });

  const messages = lastMessages();
  assert.equal(messages.some(message => message.role === 'user' && !message.content.includes(PILL)), false, '孤儿时间戳 user 不应残留');
  assertOrder(messages.map(textOf).join('\n'), `<input>${WORDS}</input>`, NOTE_OPEN, PILL);
  assert.ok(lastUser(messages).content.includes(PILL));
});

test('preset path: history keeps the pill in the real user message when macro input comes before history', async t => {
  const db = setup(t, { settings: { show_timestamps: true } });
  usePreset(db, [{ role: 'user', content: '<input>{{lastUserMessage}}</input>' }, PRESET_HEAD, HISTORY_MARKER]);

  await chat({ content: WORDS, behavior_pill: PILL });

  // 宏把原话放在历史之前，历史里只剩时间戳：那条仍是最后一条 user，且在原话之后。
  const messages = lastMessages();
  assertOrder(messages.map(textOf).join('\n'), WORDS, PILL);
  assert.ok(lastUser(messages).content.includes(PILL));
  assert.equal(messages.filter(message => textOf(message).includes(PILL)).length, 1);
});

const spresetExtensions = script => ({ SPreset: { FinalRequestProcessing: { enabled: true, script } } });
const SPRESET_ENTRIES = [
  { role: 'system', content: '<<<|catgodml|setLastMessage:{{lastUserMessage}}>>>预设指令' },
  HISTORY_MARKER,
];

test('SPreset runtime: the request script receives the pill and it reaches the real request', async t => {
  const db = setup(t);
  usePreset(db, SPRESET_ENTRIES, spresetExtensions(`({ request }) => ({
    ...request,
    messages: [{ role: 'user', content: 'REWRITTEN ' + request.messages.map(m => m.content).join('\\n') }],
  })`));
  addMessage(db, 1, 'user', '旧问题');
  addMessage(db, 2, 'assistant', '旧回答');

  await chat({ content: WORDS, behavior_pill: PILL });

  const messages = lastMessages();
  assert.equal(messages.length, 1);
  assert.ok(messages[0].content.startsWith('REWRITTEN '), '对照：请求确实经过脚本改写');
  assertOrder(messages[0].content, '旧问题', '旧回答', NOTE_OPEN, PILL);
  assert.ok(messages[0].content.includes('catgodml'), '对照：这次组装保留了控制指令');
  assertNotStored(db);
});

test('SPreset runtime: ChatSquash keeps the pill', async t => {
  const db = setup(t);
  usePreset(db, [PRESET_HEAD, HISTORY_MARKER], { SPreset: {
    ChatSquash: { enabled: true, role: 'user', user_prefix: 'U:', char_prefix: 'C:' },
    ...spresetExtensions('({ request }) => request').SPreset,
  } });
  addMessage(db, 1, 'user', '旧问题');
  addMessage(db, 2, 'assistant', '旧回答');

  await chat({ content: WORDS, behavior_pill: PILL });

  const squashed = lastUser(lastMessages()).content;
  assertOrder(squashed, 'U:旧问题', 'C:旧回答', `U:${WORDS}`, NOTE_OPEN, PILL);
  assertNotStored(db);
});

test('SPreset runtime: the fallback assembly carries the pill when the request script fails', async t => {
  const db = setup(t);
  usePreset(db, SPRESET_ENTRIES, spresetExtensions('() => { throw new Error("boom"); }'));
  t.mock.method(console, 'warn', () => {});

  await chat({ content: WORDS, behavior_pill: `${PILL}<|sep|>` });

  const messages = lastMessages();
  const flat = JSON.stringify(messages);
  assert.equal(flat.includes('catgodml'), false, '对照：用的是 ignoreRequestProcessor 那次组装');
  assert.ok(flat.includes('预设指令'));
  assertOrder(lastUser(messages).content, WORDS, NOTE_OPEN, `${PILL}\n${NOTE_CLOSE}`);
  assert.equal(flat.includes('<|sep|>'), false, '没有脚本消费的控制标记不能跟着药丸漏给上游');
  assertNotStored(db);
});

test('preset path: control tokens in the pill are only stripped for SPreset presets without a request script', async t => {
  const pill = `${PILL}<<<|catgodml|deepthink>>><|sep|>收尾`;
  const db = setup(t);

  usePreset(db, SPRESET_ENTRIES);
  await chat({ content: WORDS, behavior_pill: pill });
  assert.ok(lastUser(lastMessages()).content.includes(`${PILL}收尾`));

  db.prepare('DELETE FROM messages').run();
  usePreset(db, [PRESET_HEAD, HISTORY_MARKER]);
  await chat({ content: WORDS, behavior_pill: pill });
  assert.ok(lastUser(lastMessages()).content.includes(pill), '普通预设里这些写法可能有别的用途，原样保留');
});

// ---------- 药盒 ----------

test('sanitizeBehaviorPills drops broken items, dedupes by id, and keeps unnamed pills without a cap', () => {
  const { sanitizeBehaviorPills } = require('../src/lib/behavior-pill.ts');

  for (const value of [undefined, null, 'x', 1, {}, { 0: { id: 'a', content: 'b' } }]) {
    assert.deepEqual(sanitizeBehaviorPills(value), []);
  }
  assert.deepEqual(sanitizeBehaviorPills([
    null, 'text', 7, [],
    { name: '没有 id', content: PILL },
    { id: '  ', name: '空 id', content: PILL },
    { id: 1, name: '数字 id', content: PILL },
    { id: 'blank', name: '空白内容', content: ' \n ' },
    { id: 'nocontent', name: '没有内容' },
    { id: 'a', name: '安静', content: PILL, extra: true },
    { id: 'b', name: '', content: ' 留着首尾空格 ' },
    { id: 'a', name: '重复', content: '后来的' },
    { id: 'c', name: 42, content: '名字不是字符串' },
  ]), [
    { id: 'a', name: '安静', content: PILL },
    { id: 'b', name: '', content: ' 留着首尾空格 ' },
    { id: 'c', name: '', content: '名字不是字符串' },
  ]);

  const many = Array.from({ length: 1000 }, (_, i) => ({ id: `p${i}`, name: '', content: `第${i}颗` }));
  assert.equal(sanitizeBehaviorPills(many).length, 1000);
});

test('the pill box round-trips through the settings route', async t => {
  const db = setup(t);
  const { NextRequest } = require('next/server');
  const { GET, PUT } = require('../src/app/api/settings/route.ts');
  const get = async () => (await (await GET(new NextRequest('http://localhost/api/settings'))).json()).behavior_pills;
  const put = async body => PUT(new NextRequest('http://localhost/api/settings', { method: 'PUT', body: JSON.stringify(body) }));
  const { MAX_MESSAGE_CONTENT, MAX_NAME } = require('../src/lib/schemas.ts');

  assert.deepEqual(await get(), []);

  const pills = [
    { id: 'a', name: '安静', content: PILL },
    { id: 'b', name: '', content: '第一行\n第二行 {{char}}' },
  ];
  const saved = await put({ behavior_pills: pills });
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).behavior_pills, pills);
  assert.deepEqual(await get(), pills);

  // 保存别的设置不会动药盒
  await put({ temperature: 0.5 });
  assert.deepEqual(await get(), pills);

  // 不合法的内容整体拒绝，已存的药丸保持原样
  for (const bad of [
    'text', [null], ['x'], [{ id: 'a', name: '' }], [{ id: 1, name: '', content: PILL }], [{ id: 'a', content: PILL }],
    [{ id: 'x'.repeat(65), name: '', content: PILL }],
    [{ id: 'a', name: 'n'.repeat(MAX_NAME + 1), content: PILL }],
    [{ id: 'a', name: '', content: 'c'.repeat(MAX_MESSAGE_CONTENT + 1) }],
  ]) {
    assert.equal((await put({ behavior_pills: bad })).status, 400);
  }
  assert.deepEqual(await get(), pills);

  // 能通过校验但没有意义的条目（重复 id、空白内容）读取时清掉
  await put({ behavior_pills: [...pills, { id: 'a', name: '重复', content: 'x' }, { id: 'c', name: '', content: '  ' }] });
  assert.deepEqual(await get(), pills);

  // 库里的旧数据或坏数据不影响设置加载
  db.prepare("UPDATE settings SET value = ? WHERE key = 'behavior_pills'").run('{"not":"a list"}');
  assert.deepEqual(await get(), []);

  // 条数不设上限；清空也能存住
  const many = Array.from({ length: 1000 }, (_, i) => ({ id: `p${i}`, name: '', content: `第${i}颗` }));
  assert.equal((await put({ behavior_pills: many })).status, 200);
  assert.equal((await get()).length, 1000);
  await put({ behavior_pills: [] });
  assert.deepEqual(await get(), []);
});
