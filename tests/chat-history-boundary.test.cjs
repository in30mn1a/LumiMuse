const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
require('./helpers/register-ts-loader.cjs').registerTsLoader();
const dbModule = require('../src/lib/db.ts');
const { runChat, finalizeAssistantResponse } = require('../src/lib/chat-engine.ts');

test.afterEach(() => dbModule.__resetDbForTests());

function normalizeSql(sql) {
  return sql.replace(/\s+/g, ' ').trim();
}

function createDbProbe() {
  const database = new Database(':memory:');
  const queries = [];
  let transactionDepth = 0;
  let transactionId = 0;
  let activeTransactionId = null;

  dbModule.__migrateForTests(database);
  database.prepare("INSERT INTO characters (id, name) VALUES ('char-a', 'Alice')").run();
  database.prepare("INSERT INTO conversations (id, character_id) VALUES ('conv-a', 'char-a')").run();

  const db = {
    prepare(sql) {
      const query = { sql: normalizeSql(sql), calls: [], rowCounts: [], inTransaction: [], transactionIds: [] };
      queries.push(query);
      const statement = database.prepare(sql);
      return {
        get(...args) {
          query.calls.push(args);
          return statement.get(...args);
        },
        all(...args) {
          query.calls.push(args);
          const rows = statement.all(...args);
          query.rowCounts.push(rows.length);
          return rows;
        },
        run(...args) {
          query.calls.push(args);
          query.inTransaction.push(database.inTransaction);
          query.transactionIds.push(activeTransactionId);
          return statement.run(...args);
        },
      };
    },
    close: () => database.close(),
    transaction(fn) {
      const wrapped = database.transaction((...args) => {
        const isOuter = transactionDepth === 0;
        if (isOuter) {
          transactionId += 1;
          activeTransactionId = transactionId;
        }
        transactionDepth += 1;
        try {
          return fn(...args);
        } finally {
          transactionDepth -= 1;
          if (isOuter) activeTransactionId = null;
        }
      });
      return wrapped;
    },
  };

  dbModule.__setDbForTests(db);
  return { database, queries };
}

function insertMessage(database, {
  id,
  conversationId = 'conv-a',
  role,
  content,
  seq,
  tokenCount = 1,
  createdAt = `2026-07-10T00:00:${String(seq).padStart(2, '0')}.000Z`,
  metadata = '{}',
}) {
  database.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, conversationId, role, content, tokenCount, createdAt, seq, metadata);
}

function settings() {
  return {
    streaming: false,
    context_window: 100000,
    max_tokens: 100,
    example_dialogue: false,
    memory_inject: false,
    show_timestamps: false,
    image_gen: { enabled: false, inline_prompt: false },
    memory_engine: { memory_package_token_budget: 12000, chat_injection_mode: 'full' },
  };
}

function captureLlm(capture, usage) {
  return {
    async chatCompletion(settings, messages, _signal, _extraBody, onUsage) {
      assert.equal(settings.streaming, false);
      capture.messages = messages;
      if (usage) onUsage?.(usage);
      return 'generated response';
    },
    async chatCompletionStream(settings, messages, callbacks) {
      assert.equal(settings.streaming, true);
      capture.messages = messages;
      callbacks.onUsage?.(usage);
      await callbacks.onDone('generated response');
    },
  };
}

async function runStreamingStripProbe(rawText, chunkSizes, options = {}) {
  const probe = createDbProbe();
  const capture = { emitted: '', doneText: '', errors: [] };
  const abortController = new AbortController();
  probe.database.prepare(`
    INSERT INTO prompt_presets (id, name, story_plot_strip, strip_tags)
    VALUES ('preset-stream-strip', 'stream strip', 1, ?)
  `).run(JSON.stringify(options.stripTags ?? ['content', 'scene', '#think']));
  probe.database.prepare("UPDATE characters SET active_preset_id = 'preset-stream-strip' WHERE id = 'char-a'").run();
  if (options.suggestions) probe.database.prepare('UPDATE characters SET reply_suggestions_enabled = 1').run();

  await runChat('conv-a', '', { ...settings(), streaming: true }, {
    onChunk(text) { capture.emitted += text; },
    onDone(text, _tokens, suggestions) {
      capture.doneText = text;
      if (suggestions) capture.suggestions = suggestions;
    },
    onError(error) { capture.errors.push(error); },
  }, { skipUserInsert: true, signal: abortController.signal }, {
    async chatCompletionStream(_settings, _messages, callbacks) {
      let offset = 0;
      let chunkIndex = 0;
      while (offset < rawText.length) {
        const size = chunkSizes[chunkIndex % chunkSizes.length];
        callbacks.onChunk(rawText.slice(offset, offset + size));
        offset += size;
        chunkIndex += 1;
      }
      if (options.abort) abortController.abort();
      await callbacks.onDone(rawText);
    },
  });

  const stored = readLatestAssistant(probe.database);
  dbModule.__resetDbForTests();
  return {
    ...capture,
    storedText: stored?.content ?? '',
    storedMetadata: stored?.metadata ? JSON.parse(stored.metadata) : {},
  };
}

function readLatestAssistant(database) {
  return database.prepare(
    "SELECT id, content, metadata FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY seq DESC LIMIT 1",
  ).get('conv-a');
}

test('预设流式回复逐字拆分时不泄漏建议，保留生图提示词，停止后不下发建议', async () => {
  const raw = '<think>示例 [REPLIES]</think><content>今晚去[海边]吧。</content>\n'
    + '[REPLIES]\n我带相机。\n一起等日出？\n还是明天吧。\n[/REPLIES]\n[IMG]ocean, moon[/IMG]';
  for (const abort of [false, true]) {
    const result = await runStreamingStripProbe(raw, [1], { suggestions: true, abort });
    assert.equal(result.emitted.trim(), '今晚去[海边]吧。');
    assert.equal(result.storedText, '今晚去[海边]吧。');
    assert.equal(result.storedMetadata.inlineImagePrompt, 'ocean, moon');
    assert.doesNotMatch(JSON.stringify(result.storedMetadata), /REPLIES|相机|日出/);
    assert.deepEqual(result.suggestions?.items, abort ? undefined : ['我带相机。', '一起等日出？', '还是明天吧。']);
  }
});

test('生图标记出现在建议内、重复开头或丢失闭合时，建议都不能写入正文或生图提示词', () => {
  const options = { storyPlotStrip: false, stripTags: [], characterImageTags: '', replySuggestionsEnabled: true };
  for (const block of [
    '[REPLIES]\n这里的 [IMG] 是什么？\n选项二\n选项三\n[/REPLIES]',
    '[REPLIES]\n第一句\n[REPLIES]\n第二句\n第三句\n[/REPLIES]',
    '[REPLIES]\n未完成的建议',
  ]) {
    const result = finalizeAssistantResponse('正文\n' + block + '\n[IMG]sky[/IMG]', options);
    assert.equal(result.fullText, '正文');
    assert.equal(result.inlinePrompt, 'sky');
    if (block.includes('第一句')) assert.equal(result.suggestions, undefined);
  }
  const literal = '我会写 [REPLIES] 这种标记来区分。\n之后这是正文。';
  assert.equal(finalizeAssistantResponse(literal, options).fullText, literal);
  const withBlock = literal + '\n[REPLIES]\n一\n二\n三\n[/REPLIES]';
  assert.equal(finalizeAssistantResponse(withBlock, options).fullText, literal);
});

test('逐字输出带空格的建议标记不会在气泡或数据库中显示', async () => {
  const result = await runStreamingStripProbe('正文\n[REPLIES ]\n一\n二\n三\n[/REPLIES ]', [1], { suggestions: true });
  assert.equal(result.emitted.trim(), '正文');
  assert.equal(result.storedText, '正文');
  assert.deepEqual(result.suggestions.items, ['一', '二', '三']);
});

test('非流式对话与重生成各只调用一次，建议仅随完成事件下发，历史与版本中均无建议', async () => {
  const { database } = createDbProbe();
  database.prepare('UPDATE characters SET reply_suggestions_enabled = 1').run();
  const requests = [];
  const completions = [];
  const callbacks = {
    onChunk() {},
    onDone(_text, _tokens, suggestions) { completions.push(suggestions); },
    onError(error) { throw error; },
  };
  const llm = {
    async chatCompletion(_settings, messages) {
      requests.push(JSON.stringify(messages));
      return '看电影吗？\n[replies]\n1. 看喜剧吧\n2. 有什么推荐\n3. 想散步\n[/replies]';
    },
  };
  await runChat('conv-a', '周末做什么？', settings(), callbacks, {}, llm);
  const id = database.prepare("SELECT id FROM messages WHERE role='assistant'").get().id;
  await runChat('conv-a', '周末做什么？', settings(), callbacks, { regenerateAssistantId: id }, llm);
  await runChat('conv-a', '有新片吗？', settings(), callbacks, {}, llm);
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.match(request, /\[REPLIES\]/);
    assert.match(request, /用户本人最近的发言/);
    assert.match(request, /括号.*旁白/);
    assert.doesNotMatch(request, /自然短句|每行一句/);
    assert.doesNotMatch(request, /看喜剧吧/);
  }
  assert.match(requests[2], /周末做什么？/);
  assert.deepEqual(completions.slice(0, 2), [0, 1].map(version => ({
    messageId: id, version, items: ['看喜剧吧', '有什么推荐', '想散步'],
  })));
  assert.doesNotMatch(JSON.stringify(database.prepare('SELECT * FROM messages').all()), /REPLIES|看喜剧吧/i);
});

test('末条重生成会在本轮用户消息里提醒建议格式，历史重生成和中间插入不请求建议', async () => {
  const { database } = createDbProbe();
  database.prepare('UPDATE characters SET reply_suggestions_enabled = 1').run();
  insertMessage(database, { id: 'u1', role: 'user', content: '原来的问题', seq: 1 });
  insertMessage(database, { id: 'a1', role: 'assistant', content: '过去', seq: 2 });
  insertMessage(database, { id: 'u2', role: 'user', content: '现在的问题', seq: 3 });
  insertMessage(database, { id: 'a2', role: 'assistant', content: '现在', seq: 4 });
  insertMessage(database, { id: 's', role: 'system', content: '后台备注', seq: 5 });
  const config = { ...settings(), streaming: true, image_gen: { enabled: true, inline_prompt: true } };
  const requests = [];
  const completions = [];
  const llm = {
    async chatCompletionStream(_settings, messages, callbacks) {
      requests.push(messages);
      await callbacks.onDone('新回复\n[REPLIES]\n好啊\n去哪里\n晚点吧\n[/REPLIES]\n[IMG]sky[/IMG]');
    },
  };
  for (const target of [{ regenerateAssistantId: 'a2' }, { regenerateAssistantId: 'a1' }, { insertAssistantAfterUserId: 'u1' }]) {
    await runChat('conv-a', '', config, {
      onChunk() {},
      onDone(_text, _tokens, suggestions) { completions.push(suggestions); },
      onError(error) { throw error; },
    }, { ...target, skipUserInsert: true }, llm);
  }
  assert.match(requests[0].findLast(m => m.role === 'user').content, /现在的问题[\s\S]*\[REPLIES\][\s\S]*\[IMG\]/);
  assert.deepEqual(completions[0], { messageId: 'a2', version: 1, items: ['好啊', '去哪里', '晚点吧'] });
  assert.doesNotMatch(JSON.stringify(requests.slice(1)), /REPLIES/);
  assert.deepEqual(completions.slice(1), [undefined, undefined]);
  assert.doesNotMatch(JSON.stringify(database.prepare('SELECT * FROM messages').all()), /REPLIES|晚点吧/);
});

test('回复建议为空或被截断时只保留正文，部分/未闭合/重复行按弹性规则保留，关闭开关则不解释标记', () => {
  const options = { storyPlotStrip: false, stripTags: [], characterImageTags: '', replySuggestionsEnabled: true };
  for (const tail of ['', '\n[REPLI', '\n[REPLIES]\n   \n[/REPLIES]']) {
    assert.deepEqual(finalizeAssistantResponse('正文' + tail, options), { fullText: '正文', inlinePrompt: '' });
  }
  assert.deepEqual(finalizeAssistantResponse('正文\n[REPLIES]一\n二', options), {
    fullText: '正文',
    inlinePrompt: '',
    suggestions: ['一', '二'],
  });
  assert.deepEqual(finalizeAssistantResponse('正文\n[REPLIES]一\n二\n一[/REPLIES]', options), {
    fullText: '正文',
    inlinePrompt: '',
    suggestions: ['一', '二'],
  });
  const literal = '示例 [REPLIES]abc[/REPLIES]';
  assert.equal(finalizeAssistantResponse(literal, { ...options, replySuggestionsEnabled: false }).fullText, literal);
});

test('runChat persists optional usage metadata from the non-streaming path', async () => {
  const probe = createDbProbe();
  const usage = {
    prompt_tokens: 100,
    completion_tokens: 10,
    total_tokens: 110,
    generation_id: 'gen-local-run-chat-non-stream',
    prompt_tokens_details: { cached_tokens: 80 },
  };
  const errors = [];

  await runChat('conv-a', '', settings(), {
    onChunk() {},
    onDone() {},
    onError(error) { errors.push(error); },
  }, { skipUserInsert: true }, captureLlm({}, usage));

  assert.deepEqual(errors, []);
  const stored = readLatestAssistant(probe.database);
  assert.equal(stored.content, 'generated response');
  assert.deepEqual(JSON.parse(stored.metadata).last_usage, usage);
});

test('runChat persists optional usage metadata from the streaming path', async () => {
  const probe = createDbProbe();
  const usage = {
    prompt_tokens: 200,
    completion_tokens: 20,
    total_tokens: 220,
    generation_id: 'gen-local-run-chat-stream',
    prompt_tokens_details: { cached_tokens: 160 },
  };
  const errors = [];

  await runChat('conv-a', '', { ...settings(), streaming: true }, {
    onChunk() {},
    onDone() {},
    onError(error) { errors.push(error); },
  }, { skipUserInsert: true }, captureLlm({}, usage));

  assert.deepEqual(errors, []);
  const stored = readLatestAssistant(probe.database);
  assert.equal(stored.content, 'generated response');
  assert.deepEqual(JSON.parse(stored.metadata).last_usage, usage);
});

test('SPreset 重写请求后，普通发送和末条重生成只在最终 user 内附加一次建议指令，保留工具顺序', async () => {
  const { database } = createDbProbe();
  const extensions = { SPreset: { FinalRequestProcessing: {
    enabled: true,
    script: `({ request }) => {
      const system = request.messages.filter(m => m.role === 'system').map(m => m.content).join(' ');
      const question = system.includes('本轮:当前问题') ? '当前问题' : system.includes('本轮:旧问题') ? '旧问题' : '';
      const early = JSON.stringify(request.messages).includes('[REPLIES]');
      request.messages = [
        { role: 'user', content: early ? '建议指令提前进入脚本' : question },
        { role: 'assistant', content: null, tool_calls: [{ id: 'ctx', type: 'function', function: { name: 'context', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'ctx', content: '预设提供的上下文' },
      ];
      return request;
    }`,
  } } };
  database.prepare("INSERT INTO prompt_presets(id, name, extensions) VALUES('p', 'SPreset', ?)").run(JSON.stringify(extensions));
  database.prepare(`
    INSERT INTO prompt_preset_entries(id, preset_id, name, role, content)
    VALUES('e', 'p', 'instruction', 'system', '本轮:{{lastUserMessage}}')
  `).run();
  database.prepare("UPDATE characters SET active_preset_id = 'p', reply_suggestions_enabled = 1").run();
  insertMessage(database, { id: 'u1', role: 'user', content: '旧问题', seq: 1 });
  insertMessage(database, { id: 'a1', role: 'assistant', content: '旧回复', seq: 2 });
  const config = { ...settings(), image_gen: { enabled: true, inline_prompt: true, inline_prompt_position: 'system' } };
  async function send(regenerateAssistantId, expectSuggestions) {
    const requests = [];
    let items;
    await runChat('conv-a', regenerateAssistantId ? '' : '当前问题', config, {
      onChunk() {}, onDone(_text, _tokens, suggestions) { items = suggestions?.items; }, onError(error) { throw error; },
    }, { regenerateAssistantId, skipUserInsert: Boolean(regenerateAssistantId) }, {
      async completeRequest(_settings, request, { onText }) {
        requests.push(request.messages);
        if (expectSuggestions && requests.length === 1) {
          return { text: '', toolCalls: [{ id: 'next', name: 'context', arguments: '{}' }] };
        }
        const text = request.messages.findLast(m => m.role === 'user').content.includes('[REPLIES]')
          ? '新回复\n[REPLIES]\n好呀\n下次吧\n再想想\n[/REPLIES]\n[IMG]ocean[/IMG]'
          : '新回复';
        onText(text);
        return { text, toolCalls: [] };
      },
    });
    assert.equal(requests.length, expectSuggestions ? 2 : 1);
    assert.deepEqual(items, expectSuggestions ? ['好呀', '下次吧', '再想想'] : undefined);
    const [messages] = requests;
    assert.deepEqual(messages.map(m => m.role), ['user', 'assistant', 'tool']);
    const question = regenerateAssistantId === 'a1' ? '旧问题' : '当前问题';
    assert.equal(messages[0].content.split('\n\n')[0], question);
    assert.deepEqual(messages[2], { role: 'tool', tool_call_id: 'ctx', content: '预设提供的上下文' });
    if (expectSuggestions) {
      assert.match(messages[0].content, /\[IMG\] 块之前/);
      assert.match(messages[0].content, /\[REPLIES\][\s\S]*\[\/REPLIES\]/);
      assert.match(messages[0].content, /用户本人最近的发言/);
      assert.match(messages[0].content, /用户.*知情范围/);
      assert.deepEqual(requests[1].slice(0, -2), messages);
      assert.equal(requests[1].at(-1).tool_call_id, 'next');
      assert.equal(JSON.stringify(requests[1]).match(/\[REPLIES\]/g).length, 1);
    } else {
      assert.equal(messages[0].content, question);
    }
    assert.equal(JSON.stringify(messages).match(/\[REPLIES\]/g)?.length ?? 0, expectSuggestions ? 1 : 0);
  }
  await send(undefined, true);
  const tail = database.prepare("SELECT id FROM messages WHERE role = 'assistant' ORDER BY seq DESC LIMIT 1").get();
  await send(tail.id, true);
  await send('a1', false);
  database.prepare('UPDATE characters SET reply_suggestions_enabled = 0').run();
  await send(undefined, false);
  assert.doesNotMatch(JSON.stringify(database.prepare('SELECT content FROM messages').all()), /REPLIES/);
});

test('SPreset 宏把本轮原话移进 system 时，建议不改写上一轮 user', async () => {
  const { database } = createDbProbe();
  const extensions = { SPreset: { OutputPreprocessing: { enabled: true } } };
  database.prepare("INSERT INTO prompt_presets(id, name, extensions) VALUES('p', 'SPreset', ?)").run(JSON.stringify(extensions));
  database.prepare(`
    INSERT INTO prompt_preset_entries(id, preset_id, name, role, content, marker_key, sort_order)
    VALUES('h', 'p', 'history', 'system', '', 'chatHistory', 1),
          ('e', 'p', 'input', 'system', '本轮:{{lastUserMessage}}', NULL, 2)
  `).run();
  database.prepare("UPDATE characters SET active_preset_id = 'p', reply_suggestions_enabled = 1").run();
  insertMessage(database, { id: 'u1', role: 'user', content: '旧问题', seq: 1 });
  insertMessage(database, { id: 'a1', role: 'assistant', content: '旧回复', seq: 2 });
  let sent;
  await runChat('conv-a', '当前问题', settings(), {
    onChunk() {}, onDone() {}, onError(error) { throw error; },
  }, {}, {
    async completeRequest(_settings, request, { onText }) {
      sent = request.messages;
      onText('正文');
      return { text: '正文', toolCalls: [] };
    },
  });
  assert.deepEqual(sent.map(m => m.role), ['user', 'assistant', 'system', 'system']);
  assert.equal(sent[0].content, '旧问题');
  assert.equal(sent[1].content, '旧回复');
  assert.match(sent[2].content, /本轮:当前问题/);
  assert.match(sent[3].content, /\[REPLIES\]/);
});

test('建议诊断区分漏写、格式错误、预设过滤、解析成功，不记录正文或建议', async t => {
  const { database } = createDbProbe();
  const log = t.mock.method(console, 'info', () => {});
  const extensions = { SPreset: { OutputPreprocessing: {
    enabled: true,
    script: '({ buffer }) => ({ output: buffer.split("[REPLIES]")[0], hold: "", state: {} })',
  } } };
  database.prepare("INSERT INTO prompt_presets(id, name, extensions) VALUES('p', 'SPreset', ?)").run(JSON.stringify(extensions));
  const valid = '[REPLIES]\n私密建议一\n私密建议二\n私密建议三\n[/REPLIES]';
  for (const [status, tail] of [
    ['missing_marker', ''], ['invalid_format', '[REPLIES]\n   \n[/REPLIES]'], ['invalid_format', '[REPLI'],
    ['parsed', valid], ['filtered', valid],
  ]) {
    database.prepare('UPDATE characters SET reply_suggestions_enabled = 1, active_preset_id = ?').run(status === 'filtered' ? 'p' : null);
    const text = '私密正文\n' + tail;
    let emittedStatus;
    await runChat('conv-a', '私密提问', settings(), {
      onChunk() {}, onDone(_text, _tokens, _suggestions, suggestionStatus) { emittedStatus = suggestionStatus; }, onError(error) { throw error; },
    }, {}, {
      async chatCompletion() { return text; },
      async completeRequest(_settings, _request, { onText }) {
        onText(text);
        return { text, toolCalls: [] };
      },
    });
    assert.equal(emittedStatus, status);
    const lines = log.mock.calls.map(call => call.arguments[0]);
    assert.doesNotMatch(JSON.stringify(lines), /私密|REPLIES/);
    const records = lines.map(line => JSON.parse(line)).filter(item => item.event === 'chat.reply_suggestions');
    assert.deepEqual(records.map(item => item.status), status === 'filtered'
      ? ['requested', 'upstream_marker', 'filtered'] : ['requested', status]);
    const record = records.at(-1);
    assert.ok(record, status);
    assert.equal(record.messageId, readLatestAssistant(database).id);
    log.mock.resetCalls();
  }
});

test('模型只返回建议时记录缺少正文，仍拒绝保存和下发', async t => {
  const { database } = createDbProbe();
  database.prepare('UPDATE characters SET reply_suggestions_enabled = 1').run();
  const log = t.mock.method(console, 'info', () => {});
  let failure;
  await runChat('conv-a', '提问', settings(), {
    onChunk() {}, onDone() { assert.fail('空正文不应下发'); }, onError(error) { failure = error; },
  }, {}, {
    async chatCompletion() { return '[REPLIES]\n私密建议一\n私密建议二\n私密建议三\n[/REPLIES]'; },
  });
  assert.match(failure.message, /未返回有效正文/);
  assert.equal(readLatestAssistant(database), undefined);
  const lines = log.mock.calls.map(call => call.arguments[0]);
  assert.doesNotMatch(JSON.stringify(lines), /私密建议/);
  assert.equal(JSON.parse(lines.at(-1)).status, 'suggestions_without_body');
});

test('建议标记仅在预设丢弃的区块中出现时记录为已过滤', async t => {
  const log = t.mock.method(console, 'info', () => {});
  const result = await runStreamingStripProbe('正文\n<think>[REPLIES]\n一\n二\n三\n[/REPLIES]</think>', [7], { suggestions: true });
  assert.equal(result.suggestions, undefined);
  assert.equal(JSON.parse(log.mock.calls.at(-1).arguments[0]).status, 'filtered');
});

test('runChat 在 SPreset 请求脚本失败后重装原始对话，不再压缩或丢失图片', async (t) => {
  const { database } = createDbProbe();
  const extensions = { SPreset: {
    ChatSquash: { enabled: true, char_prefix: 'SQUASHED:' },
    FinalRequestProcessing: {
      enabled: true,
      script: `({ request }) => {
        const raw = JSON.stringify(request.messages);
        if (raw.includes("SQUASHED:") && raw.includes("catgodml")) throw new Error("fixture failure");
        return { ...request, messages: [] };
      }`,
    },
  } };
  database.prepare("INSERT INTO prompt_presets(id, name, extensions) VALUES('p', 'SPreset', ?)").run(JSON.stringify(extensions));
  database.prepare(`
    INSERT INTO prompt_preset_entries(id, preset_id, name, role, content)
    VALUES('e', 'p', 'instruction', 'system', '<<<|catgodml|setLastMessage:{{lastUserMessage}}>>>PRESET_INSTRUCTION')
  `).run();
  database.prepare("UPDATE characters SET active_preset_id = 'p' WHERE id = 'char-a'").run();
  insertMessage(database, { id: 'prev', role: 'assistant', content: 'PREVIOUS', seq: 1, createdAt: '2020-01-01T00:00:00Z' });
  const image = 'data:image/png;base64,QUJD';
  const requests = [];
  t.mock.method(console, 'warn', () => {});
  await runChat('conv-a', 'CURRENT', settings(), {
    onChunk() {}, onDone() {}, onError(error) { throw error; },
  }, { attachments: [{ type: 'image', name: 'shot.png', data: image, mimeType: 'image/png' }] }, {
    async completeRequest(_settings, request, { onText }) {
      requests.push(request);
      onText('REPLY');
      return { text: 'REPLY', toolCalls: [] };
    },
  });

  assert.equal(requests.length, 1);
  const [{ messages, stream }] = requests;
  assert.equal(stream, false);
  assert.match(JSON.stringify(messages), /PRESET_INSTRUCTION/);
  assert.doesNotMatch(JSON.stringify(messages), /catgodml|SQUASHED:/);
  assert.deepEqual(messages.filter(message => message.role !== 'system'), [
    { role: 'assistant', content: 'PREVIOUS' },
    { role: 'user', content: [
      { type: 'text', text: 'CURRENT' },
      { type: 'image_url', image_url: { url: image, detail: 'auto' } },
    ] },
  ]);
  assert.equal(readLatestAssistant(database).content, 'REPLY');
});

test('runChat uses the character memory mode instead of the legacy global mode', async (t) => {
  const retrieval = t.mock.method(require('../src/lib/memory-retrieval.ts'), 'retrieveWorkingMemoryPackage', async ({ settings }) => ({
    text: '', selectedMemories: [], tokenCount: 0, mode: settings.memory_engine.chat_injection_mode,
  }));
  const probe = createDbProbe();
  for (const [characterMode, globalMode] of [['vector', 'full'], ['full', 'vector']]) {
    probe.database.prepare("UPDATE characters SET memory_chat_injection_mode = ? WHERE id = 'char-a'").run(characterMode);
    await runChat('conv-a', '', {
      ...settings(),
      memory_inject: true,
      memory_engine: { ...settings().memory_engine, chat_injection_mode: globalMode },
    }, {
      onChunk() {},
      onDone() {},
      onError(error) { throw error; },
    }, { skipUserInsert: true }, captureLlm({}));
    assert.equal(retrieval.mock.calls.at(-1).arguments[0].settings.memory_engine.chat_injection_mode, characterMode);
  }
  assert.equal(retrieval.mock.callCount(), 2);
});

async function runWithProbe(rows, options, setupDatabase) {
  const probe = createDbProbe();
  setupDatabase?.(probe.database);
  for (const row of rows) insertMessage(probe.database, row);
  const capture = {};
  const errors = [];
  await runChat('conv-a', '', settings(), {
    onChunk() {},
    onDone() {},
    onError(error) { errors.push(error); },
  }, { skipUserInsert: true, ...options }, captureLlm(capture));

  assert.deepEqual(errors, []);
  return { ...probe, capture };
}

function conversationContents(messages) {
  return messages.slice(1).map(message => message.content);
}

/** 尾部块（## Current Time 等）前置在最后一条 user 上，比对对话正文时先剥掉 */
function stripTailBlock(content) {
  return typeof content === 'string'
    ? content.replace(/^## Current Time\n[^\n]*\n\n/u, '')
    : content;
}

test('runChat loads only the last summary and later messages with a seq lower bound', async () => {
  const probe = await runWithProbe([
    { id: 'old-user', role: 'user', content: 'old history', seq: 1 },
    { id: 'old-summary', role: 'system', content: 'old summary', seq: 2, metadata: '{"isSummary":true}' },
    { id: 'between-user', role: 'user', content: 'between summaries', seq: 3 },
    { id: 'last-summary', role: 'system', content: 'latest summary', seq: 4, metadata: '{"isSummary":true}' },
    { id: 'new-user', role: 'user', content: 'new question', seq: 5 },
  ]);

  assert.deepEqual(conversationContents(probe.capture.messages), [
    '[对话总结]\nlatest summary',
    'new question',
  ]);
  const boundedQuery = probe.queries.find(query => /FROM messages WHERE conversation_id = \? AND seq >= \?/.test(query.sql));
  assert.ok(boundedQuery, 'chat history query should include seq >= ? after locating the last summary');
  assert.deepEqual(boundedQuery.calls, [['conv-a', 4]]);
});

test('runChat filters v1 summary covered rows and older summaries in SQL while keeping uncovered rows before and after lastSummary.seq', async () => {
  const probe = await runWithProbe([
    { id: 'covered-u1', role: 'user', content: 'covered question', seq: 1 },
    {
      id: 'older-summary',
      role: 'system',
      content: 'older summary',
      seq: 2,
      metadata: JSON.stringify({ isSummary: true, summaryCoverageVersion: 1, summarizedIds: ['covered-u1'] }),
    },
    { id: 'covered-a1', role: 'assistant', content: 'covered answer', seq: 3 },
    { id: 'uncovered-before', role: 'user', content: 'uncovered before summary', seq: 4 },
    {
      id: 'last-summary',
      role: 'system',
      content: 'latest v1 summary',
      seq: 5,
      metadata: JSON.stringify({
        isSummary: true,
        summaryCoverageVersion: 1,
        summarizedIds: ['covered-u1', 'older-summary', 'covered-a1'],
      }),
    },
    { id: 'uncovered-after', role: 'assistant', content: 'uncovered after summary', seq: 6 },
    { id: 'uncovered-latest', role: 'user', content: 'latest question', seq: 7 },
  ]);

  assert.deepEqual(conversationContents(probe.capture.messages), [
    '[对话总结]\nlatest v1 summary',
    'uncovered before summary',
    'uncovered after summary',
    'latest question',
  ]);
  const historyQuery = probe.queries.find(query => query.sql.startsWith('SELECT * FROM messages WHERE'));
  assert.ok(historyQuery, 'expected chat history query');
  assert.match(historyQuery.sql, /json_each\(\?\)/);
  assert.doesNotMatch(historyQuery.sql, /AND seq >= \?/);
  assert.deepEqual(historyQuery.rowCounts, [4], 'SQLite should return only lastSummary and uncovered rows');
});

test('runChat preserves v1 summary SQL filtering across linked chains and anchor upper bounds', async () => {
  const probe = await runWithProbe([
    { id: 'root-covered', conversationId: 'conv-root', role: 'user', content: 'root covered', seq: 1 },
    { id: 'child-before', role: 'user', content: 'child inserted before summary', seq: 2 },
    {
      id: 'root-summary',
      conversationId: 'conv-root',
      role: 'system',
      content: 'parent v1 summary',
      seq: 3,
      metadata: JSON.stringify({ isSummary: true, summaryCoverageVersion: 1, summarizedIds: ['root-covered'] }),
    },
    { id: 'root-outside', conversationId: 'conv-root', role: 'user', content: 'root outside fork', seq: 5 },
    { id: 'child-after', role: 'assistant', content: 'child after summary', seq: 5 },
    { id: 'child-latest-user', role: 'user', content: 'child latest question', seq: 6 },
    { id: 'child-target', role: 'assistant', content: 'old target reply', seq: 7 },
    { id: 'child-future', role: 'user', content: 'future message after target', seq: 8 },
  ], { regenerateAssistantId: 'child-target' }, database => {
    database.prepare("INSERT INTO conversations (id, character_id) VALUES ('conv-root', 'char-a')").run();
    database.prepare("UPDATE conversations SET parent_id = 'conv-root', parent_seq_end = 4 WHERE id = 'conv-a'").run();
  });

  assert.deepEqual(conversationContents(probe.capture.messages).map(stripTailBlock), [
    '[对话总结]\nparent v1 summary',
    'child inserted before summary',
    'child after summary',
    'child latest question',
  ]);
  const historyQuery = probe.queries.find(query => query.sql.startsWith('SELECT * FROM messages WHERE'));
  assert.ok(historyQuery);
  assert.match(historyQuery.sql, /json_each\(\?\)/);
  assert.match(historyQuery.sql, /AND seq < \?/);
  assert.deepEqual(historyQuery.rowCounts, [4]);
});

test('runChat batches multiple missing token_count repairs inside a single SQLite transaction', async () => {
  const probe = await runWithProbe([
    { id: 'repair-1', role: 'user', content: 'first message needing token repair', seq: 1, tokenCount: 0, metadata: '{}' },
    { id: 'repair-2', role: 'assistant', content: 'second message needing token repair', seq: 2, tokenCount: 0, metadata: '{}' },
    { id: 'repair-3', role: 'user', content: 'third message needing token repair', seq: 3, tokenCount: 0, metadata: '{}' },
  ]);

  const repairQuery = probe.queries.find(
    query => query.sql === 'UPDATE messages SET token_count = ?, metadata = ? WHERE id = ?',
  );
  assert.ok(repairQuery, 'expected token_count repair UPDATE query');
  assert.equal(repairQuery.calls.length, 3);
  assert.deepEqual(repairQuery.inTransaction, [true, true, true], 'all token repairs must execute inside a transaction');
  assert.equal(new Set(repairQuery.transactionIds).size, 1, 'all token repairs must share a single SQLite transaction');
  assert.notEqual(repairQuery.transactionIds[0], null);

  for (const id of ['repair-1', 'repair-2', 'repair-3']) {
    const row = probe.database.prepare('SELECT token_count, metadata FROM messages WHERE id = ?').get(id);
    assert.ok(row.token_count > 0, `expected positive repaired token_count for ${id}`);
    assert.equal(JSON.parse(row.metadata).token_count_provenance.source, 'server');
  }

  // Subsequent runChat on already-repaired messages should not execute any repair UPDATEs.
  const repairCountBefore = probe.queries.filter(
    query => query.sql === 'UPDATE messages SET token_count = ?, metadata = ? WHERE id = ?',
  ).length;
  await runChat('conv-a', '', settings(), {
    onChunk() {},
    onDone() {},
    onError(error) { throw error; },
  }, { skipUserInsert: true }, captureLlm({}));
  const repairCountAfter = probe.queries.filter(
    query => query.sql === 'UPDATE messages SET token_count = ?, metadata = ? WHERE id = ?',
  ).length;
  assert.equal(repairCountAfter, repairCountBefore, 'no repair UPDATE should run when all token counts are already trusted');
});

test('runChat keeps full ordered history when no summary exists', async () => {
  const sharedTimestamp = '2026-07-10T01:00:00.000Z';
  const probe = await runWithProbe([
    { id: 'assistant-2', role: 'assistant', content: 'second by seq', seq: 2, createdAt: sharedTimestamp },
    { id: 'user-1', role: 'user', content: 'first by seq', seq: 1, createdAt: sharedTimestamp },
    { id: 'user-3', role: 'user', content: 'third by seq', seq: 3, createdAt: sharedTimestamp },
  ]);

  assert.deepEqual(conversationContents(probe.capture.messages), [
    'first by seq',
    'second by seq',
    'third by seq',
  ]);
  assert.ok(probe.queries.some(query => query.sql === 'SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, seq ASC'));
});

test('runChat preserves created_at-first ordering when imported seq order differs', async () => {
  const probe = await runWithProbe([
    {
      id: 'later-time-low-seq',
      role: 'assistant',
      content: 'later timestamp despite lower seq',
      seq: 1,
      createdAt: '2026-07-10T02:00:00.000Z',
    },
    {
      id: 'earlier-time-high-seq',
      role: 'user',
      content: 'earlier timestamp despite higher seq',
      seq: 9,
      createdAt: '2026-07-10T01:00:00.000Z',
    },
  ]);

  assert.deepEqual(conversationContents(probe.capture.messages), [
    'earlier timestamp despite higher seq',
    'later timestamp despite lower seq',
  ]);
});

test('runChat uses seq-first ordering for a linked view with a late inserted reply', async () => {
  const probe = await runWithProbe([
    {
      id: 'root-1',
      conversationId: 'conv-root',
      role: 'user',
      content: 'root first',
      seq: 1,
      createdAt: '2026-07-10T01:00:00.000Z',
    },
    {
      id: 'child-inserted',
      role: 'assistant',
      content: 'inserted second by seq',
      seq: 2,
      createdAt: '2026-07-10T03:00:00.000Z',
    },
    {
      id: 'root-3',
      conversationId: 'conv-root',
      role: 'user',
      content: 'root third by seq',
      seq: 3,
      createdAt: '2026-07-10T02:00:00.000Z',
    },
    {
      id: 'child-4',
      role: 'assistant',
      content: 'child fourth',
      seq: 4,
      createdAt: '2026-07-10T04:00:00.000Z',
    },
  ], {}, database => {
    database.prepare(`
      INSERT INTO conversations (id, character_id, updated_at)
      VALUES ('conv-root', 'char-a', '2026-07-10T00:00:00.000Z')
    `).run();
    database.prepare(`
      UPDATE conversations
      SET parent_id = 'conv-root', parent_seq_end = 3
      WHERE id = 'conv-a'
    `).run();
  });

  assert.deepEqual(conversationContents(probe.capture.messages), [
    'root first',
    'inserted second by seq',
    'root third by seq',
    'child fourth',
  ]);
  assert.ok(probe.queries.some(query => (
    query.sql.includes('ORDER BY seq ASC, created_at ASC, id ASC')
  )));
});

test('runChat lazily replaces an untrusted persisted token_count with current server provenance', async () => {
  const { estimateTokens } = require('../src/lib/token-counter.ts');
  const probe = await runWithProbe([
    {
      id: 'legacy-import',
      role: 'user',
      content: 'short imported message',
      tokenCount: 5000,
      seq: 1,
    },
  ]);

  const repaired = probe.database.prepare(
    'SELECT token_count, metadata FROM messages WHERE id = ?',
  ).get('legacy-import');
  const metadata = JSON.parse(repaired.metadata);

  assert.equal(repaired.token_count, estimateTokens('short imported message'));
  assert.equal(metadata.token_count_provenance.source, 'server');
  assert.equal(typeof metadata.token_count_provenance.algorithm, 'string');
  assert.equal(typeof metadata.token_count_provenance.fingerprint, 'string');
  assert.match(probe.capture.messages.map(message => message.content).join('\n'), /short imported message/);
});

test('runChat tolerates malformed legacy metadata while locating a summary', async () => {
  const probe = await runWithProbe([
    { id: 'broken', role: 'user', content: 'legacy message', seq: 1, metadata: '{not-json' },
    { id: 'summary', role: 'system', content: 'safe summary', seq: 2, metadata: '{"isSummary":true}' },
    { id: 'new-user', role: 'user', content: 'after summary', seq: 3 },
  ]);

  assert.deepEqual(conversationContents(probe.capture.messages), [
    '[对话总结]\nsafe summary',
    'after summary',
  ]);
});

test('runChat preserves regenerate target time even when the target is before the last summary', async () => {
  const targetCreatedAt = '2025-12-24T03:04:00.000Z';
  const probe = await runWithProbe([
    { id: 'old-user', role: 'user', content: 'question to regenerate', seq: 1 },
    { id: 'target-assistant', role: 'assistant', content: 'old answer', seq: 2, createdAt: targetCreatedAt },
    { id: 'summary', role: 'system', content: 'later summary', seq: 3, metadata: '{"isSummary":true}' },
    { id: 'new-user', role: 'user', content: 'later question', seq: 4 },
  ], {
    regenerateAssistantId: 'target-assistant',
    timeContext: { timeZone: 'UTC' },
  });

  // ## Current Time 已移出 system（前缀缓存要求 system 逐字节稳定），改为前置到最后一条 user
  assert.doesNotMatch(probe.capture.messages[0].content, /Current Time/);
  assert.match(probe.capture.messages.at(-1).content, /2025-12-24 03:04/);
  assert.deepEqual(conversationContents(probe.capture.messages).map(stripTailBlock), ['question to regenerate']);
  const targetQuery = probe.queries.find(query => query.sql === 'SELECT created_at, seq FROM messages WHERE id = ? AND conversation_id = ? AND role = ?');
  assert.ok(targetQuery, 'regenerate should fetch the target timestamp independently of bounded history');
  assert.deepEqual(targetQuery.calls, [['target-assistant', 'conv-a', 'assistant']]);
  assert.doesNotMatch(JSON.stringify(probe.capture.messages), /later summary|later question|old answer/);
});

const REGENERATE_BASE_ROWS = [
  { id: 'a-user', role: 'user', content: 'question in a', seq: 1 },
  { id: 'a-assistant', role: 'assistant', content: 'answer in a', seq: 2 },
  { id: 'b-user', conversationId: 'conv-b', role: 'user', content: 'question in b', seq: 1 },
  { id: 'b-assistant', conversationId: 'conv-b', role: 'assistant', content: 'answer in b', seq: 2 },
];

async function runRegenerateProbe(targetId, { rows = REGENERATE_BASE_ROWS, setupDatabase, duringGeneration, chatOptions } = {}) {
  const probe = createDbProbe();
  probe.database.prepare(`
    INSERT INTO conversations (id, character_id, updated_at)
    VALUES ('conv-b', 'char-a', '2026-07-10T00:00:00.000Z')
  `).run();
  setupDatabase?.(probe.database);
  for (const row of rows) insertMessage(probe.database, row);
  const result = { llmCalls: 0, done: [], errors: [] };

  const before = snapshotTables(probe.database);
  await runChat('conv-a', '', settings(), {
    onChunk() {},
    onDone(text) { result.done.push(text); },
    onError(error) { result.errors.push(error.message); },
  }, chatOptions ?? { regenerateAssistantId: targetId, skipUserInsert: true }, {
    async chatCompletion() {
      result.llmCalls += 1;
      duringGeneration?.(probe.database);
      return 'regenerated answer';
    },
  });
  return { ...probe, ...result, before };
}

function snapshotTables(database) {
  return {
    messages: database.prepare('SELECT * FROM messages ORDER BY id').all(),
    conversations: database.prepare('SELECT * FROM conversations ORDER BY id').all(),
  };
}

function messageIdentities(snapshot) {
  return snapshot.messages.map(({ id, conversation_id, role, content, seq }) => ({ id, conversation_id, role, content, seq }));
}

for (const [label, targetId] of [
  ['an assistant message of another conversation', 'b-assistant'],
  ['a user message of another conversation', 'b-user'],
  ['a user message of the same conversation', 'a-user'],
  ['a message id that does not exist', 'missing'],
]) {
  test(`runChat rejects regenerating ${label} before calling the LLM`, async () => {
    const probe = await runRegenerateProbe(targetId);

    assert.deepEqual(probe.errors, ['Regenerate target message not found']);
    assert.deepEqual(probe.done, []);
    assert.equal(probe.llmCalls, 0);
    assert.deepEqual(snapshotTables(probe.database), probe.before);
  });
}

for (const [label, anchorId] of [
  ['an assistant message', 'a-assistant'],
  ['a user message of another conversation', 'b-user'],
  ['a message id that does not exist', 'missing'],
]) {
  test(`runChat rejects inserting a reply after ${label} before calling the LLM`, async () => {
    const probe = await runRegenerateProbe(null, {
      chatOptions: { insertAssistantAfterUserId: anchorId, skipUserInsert: true },
    });

    assert.deepEqual(probe.errors, ['Insert anchor user message not found']);
    assert.deepEqual(probe.done, []);
    assert.equal(probe.llmCalls, 0);
    assert.deepEqual(snapshotTables(probe.database), probe.before);
  });
}

test('runChat reports an error instead of done when the regenerate target is deleted mid-generation', async () => {
  const probe = await runRegenerateProbe('a-assistant', {
    duringGeneration: database => database.prepare("DELETE FROM messages WHERE id = 'a-assistant'").run(),
  });

  assert.equal(probe.llmCalls, 1);
  assert.deepEqual(probe.errors, ['Regenerate target message not found']);
  assert.deepEqual(probe.done, []);
  // 生成确实跑了，历史消息的 token_count 懒修复属正常写入；这里只看身份与正文
  assert.deepEqual(
    messageIdentities(snapshotTables(probe.database)),
    messageIdentities(probe.before).filter(row => row.id !== 'a-assistant'),
  );
  assert.deepEqual(snapshotTables(probe.database).conversations, probe.before.conversations);
});

test('runChat regenerate appends a new active version to the in-chain assistant target', async () => {
  const probe = await runRegenerateProbe('a-assistant');

  assert.deepEqual(probe.errors, []);
  assert.deepEqual(probe.done, ['regenerated answer']);
  const target = probe.database.prepare("SELECT content, metadata FROM messages WHERE id = 'a-assistant'").get();
  const metadata = JSON.parse(target.metadata);
  assert.equal(target.content, 'regenerated answer');
  assert.deepEqual(metadata.versions.map(version => version.content), ['answer in a', 'regenerated answer']);
  assert.equal(metadata.activeVersion, 1);
  assert.deepEqual(
    messageIdentities(snapshotTables(probe.database)).filter(row => row.id !== 'a-assistant'),
    messageIdentities(probe.before).filter(row => row.id !== 'a-assistant'),
  );
});

const LINKED_CHAIN_PROBE = {
  rows: [
    { id: 'root-user', conversationId: 'conv-root', role: 'user', content: 'root question', seq: 1 },
    { id: 'root-assistant', conversationId: 'conv-root', role: 'assistant', content: 'root answer', seq: 2 },
    { id: 'root-after-fork', conversationId: 'conv-root', role: 'assistant', content: 'root only', seq: 3 },
    { id: 'child-user', role: 'user', content: 'child question', seq: 4 },
  ],
  setupDatabase: database => {
    database.prepare(`
      INSERT INTO conversations (id, character_id, updated_at)
      VALUES ('conv-root', 'char-a', '2026-07-10T00:00:00.000Z')
    `).run();
    database.prepare("UPDATE conversations SET parent_id = 'conv-root', parent_seq_end = 2 WHERE id = 'conv-a'").run();
  },
};

test('runChat regenerates an assistant message stored in the parent of a linked conversation', async () => {
  const probe = await runRegenerateProbe('root-assistant', LINKED_CHAIN_PROBE);

  assert.deepEqual(probe.errors, []);
  assert.deepEqual(probe.done, ['regenerated answer']);
  const target = probe.database.prepare("SELECT content FROM messages WHERE id = 'root-assistant'").get();
  assert.equal(target.content, 'regenerated answer');
});

test('runChat saves a regenerated inherited target whose seq shifted during generation', async () => {
  const { allocateAssistantInsertAfterUser } = require('../src/lib/message-seq-insert.ts');
  const probe = await runRegenerateProbe('root-assistant', {
    ...LINKED_CHAIN_PROBE,
    // 另一个流在父对话锚点后插入回复：父对话 seq 右移，子对话 parent_seq_end 同步 +1
    duringGeneration: database => database.transaction(() => {
      assert.ok(allocateAssistantInsertAfterUser(database, 'conv-root', 'root-user'));
    })(),
  });

  assert.deepEqual(probe.errors, []);
  assert.deepEqual(probe.done, ['regenerated answer']);
  const target = probe.database.prepare("SELECT content, seq FROM messages WHERE id = 'root-assistant'").get();
  assert.equal(target.content, 'regenerated answer');
  assert.equal(target.seq, 3);
});

test('runChat rejects regenerating a parent message after the fork point of a linked conversation', async () => {
  const probe = await runRegenerateProbe('root-after-fork', LINKED_CHAIN_PROBE);

  assert.deepEqual(probe.errors, ['Regenerate target message not found']);
  assert.equal(probe.llmCalls, 0);
  assert.deepEqual(snapshotTables(probe.database), probe.before);
});

test('finalizeAssistantResponse 清理带星期的残留时间戳前缀（含不带星期的旧格式）', () => {
  const strip = (rawText) => finalizeAssistantResponse(
    rawText,
    { storyPlotStrip: false, stripTags: [], characterImageTags: '' },
  ).fullText;

  // 新格式（带英文星期缩写）——消息时间戳已含星期，模型可能照历史消息的样子误输出
  assert.equal(strip('[2026-08-02 Sun 14:30] 我记住了'), '我记住了');
  assert.equal(strip('[2026/08/02 Sun 14:30] 我记住了'), '我记住了');
  // 旧格式（不带星期）仍应清理
  assert.equal(strip('[2026-05-13 14:30] 我记住了'), '我记住了');
  // 时间戳不在开头、或格式不对（星期超 3 字母）→ 不误伤正文
  assert.equal(strip('前缀 [2026-08-02 Sun 14:30] 我记住了'), '前缀 [2026-08-02 Sun 14:30] 我记住了');
  assert.equal(strip('[2026-08-02 Sunday 14:30] 我记住了'), '[2026-08-02 Sunday 14:30] 我记住了');
});

test('runChat 跨分片清理预设包装内外的时间戳，保留正文里的时间和普通方括号', async () => {
  const stamp = '[2026-12-22 Tue 14:31]';
  const body = '（我翻开日记。）\n[2026-12-22 Tue 14:31] 晴';
  const entry = '[2026-12-21 Mon 11:02] 晴';
  for (const [raw, stripTags, expected] of [
    ['  ' + stamp + '  ' + body, [], body],
    [stamp + ' ' + entry, ['content'], entry],
    [stamp + '<content>' + entry + '</content>', ['content'], entry],
    ['<think>草稿</think><content>\n' + stamp + ' ' + body + '</content>', ['#think', 'content'], body],
    [stamp + '<story_plot><story_body>' + body + '</story_body></story_plot>', ['story_plot'], body],
    ['<story_plot><story_body>' + stamp + ' ' + body + '</story_body></story_plot>', ['story_plot'], body],
    ['  [2026年] 记事', [], '  [2026年] 记事'],
    ['[2026-12', ['content'], '[2026-12'],
  ]) {
    const result = await runStreamingStripProbe(raw, [1], { stripTags });
    assert.deepEqual(result.errors, []);
    assert.equal(result.emitted, expected);
    assert.equal(result.doneText, expected);
    assert.equal(result.storedText, expected);
    assert.equal(result.storedMetadata.versions[0].content, expected);
  }
});

test('finalizeAssistantResponse 先提取 IMG 再剥 story XML，保留正文和生图提示词', () => {
  const result = finalizeAssistantResponse(
    '<story_plot><story_body>干净正文</story_body></story_plot>\n[IMG]1girl, blue eyes[/IMG]',
    { storyPlotStrip: true, stripTags: ['story_plot'], characterImageTags: '' },
  );

  assert.equal(result.fullText, '干净正文');
  assert.equal(result.inlinePrompt, '1girl, blue eyes');
});

test('finalizeAssistantResponse 思考块里提到的 [IMG] 不能把正文吞进生图提示词', () => {
  // 模型在丢弃块里讨论「要在末尾补 [IMG]」，并且把 tag 名本身也写进思考文本。若先按
  // [IMG]…[/IMG] 抓第一个块，第一个 `[IMG]` 会与末尾真正的 `[/IMG]` 配对，整段正文被当成
  // 提示词剥走；剩下的思考块再被整块丢弃 —— 正文归零，整条回复被判为「未返回有效正文」而丢失。
  const result = finalizeAssistantResponse(
    '<draft_notes>\n要在 `<draft_notes>` 里推演，最后补上 [IMG] 提示词。\n</draft_notes>\n'
    + '<story_content>\n早上好。\n</story_content>\n[IMG]1girl, white dress[/IMG]',
    { storyPlotStrip: true, stripTags: ['story_content', '#draft_notes'], characterImageTags: '' },
  );

  assert.equal(result.fullText, '早上好。');
  assert.equal(result.inlinePrompt, '1girl, white dress');
});

test('finalizeAssistantResponse 没进丢弃块的思考照抄 [IMG]...[/IMG] 时，仍取真正的提示词并剥干净', () => {
  // system 提醒里就写着字面量 [IMG]...[/IMG]，模型思考时会照抄。思考没包进 #tag 时它还在文本里：
  // 只认第一个块的话，`...` 成了提示词，真正的块留在正文里显示给用户。
  const raw = '<notes>末尾要输出一次 [IMG]...[/IMG] 生图提示词。</notes>\n'
    + '<story_content>\n早上好。\n[IMG]\nPrompt: 1girl, indoor\nCharacter 1: girl, long hair\n[/IMG]\n</story_content>';
  const result = finalizeAssistantResponse(raw, {
    storyPlotStrip: true,
    stripTags: ['story_content', '#draft_notes'],
    characterImageTags: '',
  });

  assert.equal(result.inlinePrompt, 'Prompt: 1girl, indoor\nCharacter 1: girl, long hair');
  assert.doesNotMatch(result.fullText, /Prompt:|\[\/?IMG\]/);
  assert.match(result.fullText, /早上好。/);
});

test('finalizeAssistantResponse 丢弃块建立的协议状态要带到正文剥离', () => {
  const finalize = (raw) => finalizeAssistantResponse(raw, {
    storyPlotStrip: true,
    stripTags: ['story_content', '#draft_notes'],
    characterImageTags: '',
  });

  // 丢弃块是「这是协议回复」的证据；提前去掉后若不留痕，这些残缺 tag 会被当字面量落库。
  assert.equal(finalize('<draft_notes>想</draft_notes>正文<story_cont').fullText, '正文');
  assert.equal(finalize('<draft_notes>想</draft_notes>前言<story_content>正文').fullText, '前言正文');
  assert.equal(finalize('<draft_notes>想</draft_notes>正文</story_content>\n尾文').fullText, '正文\n尾文');
  assert.equal(finalize('前言<draft_notes>想</draft_notes><story_content>正文').fullText, '前言正文');
});

test('finalizeAssistantResponse 旧协议预设的其余规则不生效', () => {
  const finalize = (raw) => finalizeAssistantResponse(raw, {
    storyPlotStrip: true,
    stripTags: ['story_plot', '#aside'],
    characterImageTags: '',
  });

  assert.equal(
    finalize('<story_plot><story_body>正文<aside>旁白</aside></story_body></story_plot>').fullText,
    '正文<aside>旁白</aside>',
  );
  const notAtHead = '<aside>旁白</aside><story_plot><story_body>正文</story_body></story_plot>';
  assert.equal(finalize(notAtHead).fullText, notAtHead);
});

test('流式：丢弃块之后的残缺 tag，推给前端与落库内容一致', async () => {
  const result = await runStreamingStripProbe(
    '<draft_notes>想</draft_notes>前言<story_content>正文',
    [5],
    { stripTags: ['story_content', '#draft_notes'] },
  );
  assert.equal(result.errors.length, 0);
  assert.equal(result.storedText, '前言正文');
  assert.equal(result.emitted, '前言正文');
});

test('finalizeAssistantResponse 清理截断或空的 IMG 块，同时保留普通正文空白', () => {
  const options = { storyPlotStrip: false, stripTags: [], characterImageTags: '' };

  for (const tail of [
    '[IMG]\nPrompt: 1girl, reading a book\nCharacter 1: girl, blue',
    '[img]1girl, blue hair[/IM',
    '[IMG',
    '[IMG][/IMG]',
    '[IMG]  \n[/IMG]',
  ]) {
    assert.deepEqual(finalizeAssistantResponse(`正文已经完成。\n${tail}`, options), {
      fullText: '正文已经完成。',
      inlinePrompt: '',
    }, tail);
  }
  const ordinary = '  普通正文 [IMG_123] 与 [image]。\n    ';
  assert.equal(finalizeAssistantResponse(ordinary, options).fullText, ordinary);
});

test('runChat 截断 IMG 在流式结束或停止后不会进入正文和版本记录', async () => {
  const raw = '正文已经完成。\n[IMG]\nPrompt: 1girl, reading a book\nCharacter 1: girl, blue';
  for (const abort of [false, true]) {
    const result = await runStreamingStripProbe(raw, [1, 7, 2], { abort, stripTags: [] });
    assert.deepEqual(result.errors, []);
    assert.equal(result.doneText, '正文已经完成。');
    assert.equal(result.storedText, '正文已经完成。');
    assert.equal(result.storedMetadata.versions[0].content, '正文已经完成。');
    assert.equal(result.storedMetadata.inlineImagePrompt, undefined);
  }
});

test('runChat 参数化流式逐字符/任意 chunk 的可见文本与最终落库严格一致', async () => {
  const raw = '<think>草稿</think>\n\n<scene>客厅</scene>\n\n<content>正文</content>';
  for (const chunkSizes of [[1], [2, 7, 1, 9, 3]]) {
    const result = await runStreamingStripProbe(raw, chunkSizes);
    assert.deepEqual(result.errors, []);
    assert.equal(result.emitted, '客厅\n\n正文');
    assert.equal(result.doneText, result.emitted);
    assert.equal(result.storedText, result.emitted);
  }
});

test('runChat 参数化流式在 EOF 补发安全前缀暂存的普通尾部空白', async () => {
  const raw = '  缩进 Markdown\n    ';
  const result = await runStreamingStripProbe(raw, [1]);

  assert.deepEqual(result.errors, []);
  assert.equal(result.doneText, raw);
  assert.equal(result.storedText, raw);
  assert.equal(result.emitted, raw);
});

test('runChat 参数化流式真实 abort 不显示或落库未闭合 drop 与协议碎片', async () => {
  const cases = [
    ['<scene>客厅</scene><think>未完成草稿', '客厅'],
    ['<scene>客厅</scene><content>正文</con', '客厅正文'],
  ];
  for (const [raw, expected] of cases) {
    const result = await runStreamingStripProbe(raw, [1], { abort: true });
    assert.deepEqual(result.errors, []);
    assert.equal(result.emitted, expected);
    assert.equal(result.doneText, expected);
    assert.equal(result.storedText, expected);
    assert.equal(result.storedMetadata.generation_stopped, true);
    assert.equal(result.storedMetadata.generation_stop_reason, 'abort');
  }
});

test('runChat 参数化流式在 EOF 保留正文中的非头部未闭合 block 字面量', async () => {
  const raw = '她说 <content> 是标签符号';
  const result = await runStreamingStripProbe(raw, [1]);

  assert.deepEqual(result.errors, []);
  assert.equal(result.emitted, raw);
  assert.equal(result.doneText, raw);
  assert.equal(result.storedText, raw);
});

test('runChat abort 不补发或落库首个未完成协议前缀', async () => {
  const cases = [
    ['<con', ['content', '#think']],
    ['<think', ['content', '#think']],
    ['<sto', ['story_plot']],
  ];
  for (const [raw, stripTags] of cases) {
    const result = await runStreamingStripProbe(raw, [1], { abort: true, stripTags });
    assert.deepEqual(result.errors, []);
    assert.equal(result.emitted, '');
    assert.equal(result.doneText, '');
    assert.equal(result.storedText, '');
    assert.deepEqual(result.storedMetadata, {}, '没有有效正文的取消不写入空 assistant');
  }
});


for (const [label, frames, partial] of [
  ['error', [{ error: { message: 'API key sk-fixture-secret123 failed' } }], null],
  ['reasoning', [{ choices: [{ delta: { reasoning_content: 'thought' } }] }], null],
  ['partial-error', [{ choices: [{ delta: { content: 'visible partial' } }] }, { error: { message: 'stream failed' } }], 'visible partial'],
]) {
  test(`runChat真实SSE ${label}不成功完成且保留有效部分`, async t => {
    const probe = createDbProbe();
    const payload = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('');
    t.mock.method(require('../src/lib/ssrf-guard.ts'), 'safeFetch', async () => new Response(payload));
    const result = { done: [], errors: [], emitted: '' };
    await runChat('conv-a', '', { ...settings(), streaming: true }, {
      onChunk: text => { result.emitted += text; },
      onDone: text => result.done.push(text),
      onError: error => result.errors.push(error.message),
    }, { skipUserInsert: true });
    assert.deepEqual(result.done, []);
    assert.equal(result.errors.length, 1);
    assert.doesNotMatch(result.errors[0], /sk-fixture-secret123/);
    const saved = readLatestAssistant(probe.database);
    if (partial) {
      assert.equal(saved.content, partial);
      assert.equal(JSON.parse(saved.metadata).generation_stop_reason, 'error');
    } else assert.equal(saved, undefined);
  });
}

test('loadSummaryAwareHistory filters v1 summarizedIds in SQL, tolerates malformed metadata, and orders summary first', () => {
  const { loadSummaryAwareHistory } = require('../src/lib/conversation-history.ts');
  const {
    ascendingMessageOrderSqlForChain,
    buildChainMessageScope,
    resolveConversationChain,
  } = require('../src/lib/conversation-chain.ts');
  const probe = createDbProbe();
  const db = dbModule.getDb();

  insertMessage(probe.database, { id: 'malformed', role: 'user', content: 'malformed meta', seq: 1, metadata: '{broken' });
  insertMessage(probe.database, { id: 'covered-u1', role: 'user', content: 'covered question', seq: 2 });
  insertMessage(probe.database, {
    id: 'older-sum',
    role: 'system',
    content: 'older summary',
    seq: 3,
    metadata: JSON.stringify({ isSummary: true, summaryCoverageVersion: 1, summarizedIds: ['covered-u1'] }),
  });
  insertMessage(probe.database, { id: 'uncovered-before', role: 'user', content: 'uncovered before summary', seq: 4 });
  insertMessage(probe.database, {
    id: 'latest-sum',
    role: 'system',
    content: 'latest summary',
    seq: 5,
    metadata: JSON.stringify({
      isSummary: true,
      summaryCoverageVersion: 1,
      summarizedIds: ['malformed', 'covered-u1', 'older-sum', 42],
    }),
  });
  insertMessage(probe.database, { id: 'uncovered-after', role: 'assistant', content: 'uncovered after summary', seq: 6 });

  const chain = resolveConversationChain(db, 'conv-a');
  const scope = buildChainMessageScope(chain);
  const order = ascendingMessageOrderSqlForChain(chain);
  const result = loadSummaryAwareHistory(db, scope, order);

  assert.deepEqual(
    result.map(message => message.id),
    ['latest-sum', 'uncovered-before', 'uncovered-after'],
  );
  const historyQuery = probe.queries.find(query => query.sql.startsWith('SELECT * FROM messages WHERE'));
  assert.ok(historyQuery);
  assert.match(historyQuery.sql, /json_each\(\?\)/);
  assert.deepEqual(historyQuery.calls, [['conv-a', 'latest-sum', JSON.stringify(['malformed', 'covered-u1', 'older-sum'])]]);
  assert.deepEqual(historyQuery.rowCounts, [3]);
});

test('loadSummaryAwareHistory falls back to seq >= lastSummary.seq for legacy summaries', () => {
  const { loadSummaryAwareHistory } = require('../src/lib/conversation-history.ts');
  const {
    ascendingMessageOrderSqlForChain,
    buildChainMessageScope,
    resolveConversationChain,
  } = require('../src/lib/conversation-chain.ts');
  const probe = createDbProbe();
  const db = dbModule.getDb();

  insertMessage(probe.database, { id: 'old-u1', role: 'user', content: 'before legacy summary', seq: 1 });
  insertMessage(probe.database, {
    id: 'legacy-sum',
    role: 'system',
    content: 'legacy summary',
    seq: 2,
    metadata: JSON.stringify({ isSummary: true, summarizedIds: ['old-u1'] }),
  });
  insertMessage(probe.database, { id: 'after-u2', role: 'user', content: 'after legacy summary', seq: 3 });

  const chain = resolveConversationChain(db, 'conv-a');
  const result = loadSummaryAwareHistory(
    db,
    buildChainMessageScope(chain),
    ascendingMessageOrderSqlForChain(chain),
  );

  assert.deepEqual(result.map(message => message.id), ['legacy-sum', 'after-u2']);
  const historyQuery = probe.queries.find(query => query.sql.startsWith('SELECT * FROM messages WHERE'));
  assert.ok(historyQuery);
  assert.match(historyQuery.sql, /AND seq >= \?/);
  assert.doesNotMatch(historyQuery.sql, /json_each\(\?\)/);
  assert.deepEqual(historyQuery.calls, [['conv-a', 2]]);
});

test('loadSummaryAwareHistory enforces inclusive and exclusive upper bounds across linked chains', () => {
  const { loadSummaryAwareHistory } = require('../src/lib/conversation-history.ts');
  const {
    ascendingMessageOrderSqlForChain,
    buildChainMessageScope,
    resolveConversationChain,
  } = require('../src/lib/conversation-chain.ts');
  const probe = createDbProbe();
  const db = dbModule.getDb();

  probe.database.prepare("INSERT INTO conversations (id, character_id) VALUES ('conv-root', 'char-a')").run();
  probe.database.prepare("UPDATE conversations SET parent_id = 'conv-root', parent_seq_end = 4 WHERE id = 'conv-a'").run();

  insertMessage(probe.database, { id: 'root-covered', conversationId: 'conv-root', role: 'user', content: 'root covered', seq: 1 });
  insertMessage(probe.database, { id: 'child-inserted', role: 'assistant', content: 'child inserted', seq: 2, createdAt: '2026-07-10T05:00:00.000Z' });
  insertMessage(probe.database, {
    id: 'root-sum',
    conversationId: 'conv-root',
    role: 'system',
    content: 'root summary',
    seq: 3,
    createdAt: '2026-07-10T01:00:00.000Z',
    metadata: JSON.stringify({ isSummary: true, summaryCoverageVersion: 1, summarizedIds: ['root-covered'] }),
  });
  insertMessage(probe.database, { id: 'root-after-fork', conversationId: 'conv-root', role: 'user', content: 'outside fork', seq: 5 });
  insertMessage(probe.database, { id: 'child-anchor', role: 'user', content: 'anchor user', seq: 5 });
  insertMessage(probe.database, {
    id: 'child-later-sum',
    role: 'system',
    content: 'later summary',
    seq: 6,
    metadata: JSON.stringify({ isSummary: true, summaryCoverageVersion: 1, summarizedIds: ['root-covered', 'child-inserted', 'child-anchor'] }),
  });

  const chain = resolveConversationChain(db, 'conv-a');
  const scope = buildChainMessageScope(chain);
  const order = ascendingMessageOrderSqlForChain(chain);

  const inclusive = loadSummaryAwareHistory(db, scope, order, { seq: 5, inclusive: true });
  assert.deepEqual(
    inclusive.map(message => message.id),
    ['root-sum', 'child-inserted', 'child-anchor'],
  );

  const exclusive = loadSummaryAwareHistory(db, scope, order, { seq: 5, inclusive: false });
  assert.deepEqual(
    exclusive.map(message => message.id),
    ['root-sum', 'child-inserted'],
  );

  const historyQueries = probe.queries.filter(query => query.sql.startsWith('SELECT * FROM messages WHERE'));
  assert.equal(historyQueries.length, 2);
  assert.match(historyQueries[0].sql, /AND seq <= \?/);
  assert.match(historyQueries[1].sql, /AND seq < \?/);
});

