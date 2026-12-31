const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

const {
  extractReplySuggestions,
  parseReplySuggestionLines,
} = require(path.resolve(__dirname, '../src/lib/reply-suggestions.ts'));
const {
  __migrateForTests,
  __resetDbForTests,
  __setDbForTests,
} = require(path.resolve(__dirname, '../src/lib/db.ts'));
const {
  refreshConversationReplySuggestions,
  ReplySuggestionRefreshError,
} = require(path.resolve(__dirname, '../src/lib/reply-suggestions-refresh.ts'));

test('extractReplySuggestions parses 1-item, 2-item, 4-item, and duplicate-line blocks', () => {
  const one = extractReplySuggestions('晚安。\n[REPLIES]\n好梦\n[/REPLIES]');
  assert.equal(one.body, '晚安。');
  assert.deepEqual(one.items, ['好梦']);

  const two = extractReplySuggestions('晚安。\n[REPLIES]\n好梦\n明天见\n[/REPLIES]');
  assert.equal(two.body, '晚安。');
  assert.deepEqual(two.items, ['好梦', '明天见']);

  const four = extractReplySuggestions('晚安。\n[REPLIES]\n第一条\n第二条\n第三条\n第四条\n[/REPLIES]');
  assert.equal(four.body, '晚安。');
  assert.deepEqual(four.items, ['第一条', '第二条', '第三条']);

  const dupes = extractReplySuggestions('晚安。\n[REPLIES]\n好梦\n明天见\n好梦\n再聊会儿\n[/REPLIES]');
  assert.equal(dupes.body, '晚安。');
  assert.deepEqual(dupes.items, ['好梦', '明天见', '再聊会儿']);

  const onlyDupes = extractReplySuggestions('晚安。\n[REPLIES]\n好梦\n好梦\n[/REPLIES]');
  assert.equal(onlyDupes.body, '晚安。');
  assert.deepEqual(onlyDupes.items, ['好梦']);
});

test('extractReplySuggestions parses unclosed [REPLIES] blocks up to EOF or [IMG] while keeping [IMG] intact', () => {
  const toEof = extractReplySuggestions('去喝咖啡吗？\n[REPLIES]\n1. 好呀\n2. 换一家吧');
  assert.equal(toEof.body, '去喝咖啡吗？');
  assert.deepEqual(toEof.items, ['好呀', '换一家吧']);

  const beforeImg = extractReplySuggestions(
    '去看海吧。\n[REPLIES]\n我带相机。\n一起等日出？\n[IMG]ocean, sunset[/IMG]',
  );
  assert.equal(beforeImg.body, '去看海吧。\n[IMG]ocean, sunset[/IMG]');
  assert.deepEqual(beforeImg.items, ['我带相机。', '一起等日出？']);
});

test('extractReplySuggestions strips bullets and numbering but keeps Chinese corner/curly quotes intact', () => {
  const varied = extractReplySuggestions([
    '正文',
    '[REPLIES]',
    '- "好呀"',
    '1、‘明天见’',
    '（2） 「一起去散步」',
    '[/REPLIES]',
  ].join('\n'));
  assert.equal(varied.body, '正文');
  assert.deepEqual(varied.items, ['好呀', '‘明天见’', '「一起去散步」']);

  const morePrefixes = parseReplySuggestionLines([
    '1: “没问题”',
    '2：『走吧』',
    '(3) 3.5 公里有点远',
    '4) 第四条会被截断',
  ].join('\n'));
  assert.deepEqual(morePrefixes, ['“没问题”', '『走吧』', '3.5 公里有点远']);

  const preserveTimeAndInternalQuotes = parseReplySuggestionLines([
    '12:30 见吧',
    '"A" 和 "B" 我都要',
    '• 好的',
  ].join('\n'));
  assert.deepEqual(preserveTimeAndInternalQuotes, ['12:30 见吧', '"A" 和 "B" 我都要', '好的']);
});

test('parseReplySuggestionLines preserves whole-line Chinese quotes and skips model preamble lines', () => {
  assert.deepEqual(parseReplySuggestionLines([
    '「今晚月色真好。」',
    '“那我们出去走走？”',
    '『好呀』',
  ].join('\n')), ['「今晚月色真好。」', '“那我们出去走走？”', '『好呀』']);

  // 模型多写的开场白不能占掉第一条
  assert.deepEqual(parseReplySuggestionLines([
    '好的，以下是三条回复建议：',
    '第一条真正的建议',
    '第二条真正的建议',
    '第三条真正的建议',
  ].join('\n')), ['第一条真正的建议', '第二条真正的建议', '第三条真正的建议']);

  assert.deepEqual(parseReplySuggestionLines([
    '以下是 3 条回复建议：',
    '1. 「我不去」',
    '2. （摇了摇头）',
    '3. 明天再说',
  ].join('\n')), ['「我不去」', '（摇了摇头）', '明天再说']);

  assert.deepEqual(parseReplySuggestionLines([
    'Here are 3 suggestions:',
    '1. Stay here',
    '2. Go home',
    '3. Sleep early',
  ].join('\n')), ['Stay here', 'Go home', 'Sleep early']);

  assert.deepEqual(parseReplySuggestionLines([
    '用户回复建议：',
    '「那就一起去吧。」',
    '（轻轻点头）',
    '明天再说',
  ].join('\n')), ['「那就一起去吧。」', '（轻轻点头）', '明天再说']);
});

test('extractReplySuggestions never leaks [REPLIES], [/REPLIES], or partial [REPL markers', () => {
  assert.deepEqual(extractReplySuggestions('正文\n[REPLI'), { body: '正文', items: undefined });
  assert.deepEqual(extractReplySuggestions('正文\n[/REPLIES]'), { body: '正文', items: undefined });
  assert.deepEqual(extractReplySuggestions('正文\n[REPLIES]\n   \n[/REPLIES]'), { body: '正文', items: undefined });
  assert.equal(
    extractReplySuggestions('我会写 [REPLIES] 这种标记来区分。\n之后这是正文。').body,
    '我会写 [REPLIES] 这种标记来区分。\n之后这是正文。',
  );
});

function withTempDb(t) {
  const db = new Database(':memory:');
  __migrateForTests(db);
  __setDbForTests(db);
  t.after(() => {
    __resetDbForTests();
  });
  return db;
}

function seedConversation(db, { replySuggestionsEnabled = 1 } = {}) {
  const now = '2026-06-06T12:00:00.000Z';
  db.prepare(`
    INSERT INTO characters (id, name, reply_suggestions_enabled, created_at, updated_at)
    VALUES ('char-1', '测试角色', ?, ?, ?)
  `).run(replySuggestionsEnabled, now, now);
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at)
    VALUES ('conv-1', 'char-1', '测试对话', ?, ?)
  `).run(now, now);
}

function insertMsg(db, { id, role, content, seq, metadata = {} }) {
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES (?, 'conv-1', ?, ?, 5, '2026-06-06T12:00:00.000Z', ?, ?)
  `).run(id, role, content, seq, JSON.stringify(metadata));
}

const dummySettings = {
  api_base: 'http://localhost:1234',
  api_key: 'test',
  model: 'test-model',
};

test('refreshConversationReplySuggestions succeeds for latest assistant message (even with trailing system note)', async t => {
  const db = withTempDb(t);
  seedConversation(db, { replySuggestionsEnabled: 1 });
  insertMsg(db, { id: 'u1', role: 'user', content: '今晚去哪？', seq: 1 });
  insertMsg(db, { id: 'a1', role: 'assistant', content: '去海边吹风吧。', seq: 2, metadata: { activeVersion: 2 } });
  insertMsg(db, { id: 's1', role: 'system', content: '系统备注', seq: 3 });

  let capturedMessages;
  const result = await refreshConversationReplySuggestions(
    'conv-1',
    dummySettings,
    { messageId: 'a1' },
    {
      async chatCompletion(_settings, messages) {
        capturedMessages = messages;
        return '[REPLIES]\n1. 好呀，我带件外套\n2. 换个暖和的地方吧\n[/REPLIES]';
      },
    },
  );

  assert.deepEqual(result, {
    messageId: 'a1',
    version: 2,
    items: ['好呀，我带件外套', '换个暖和的地方吧'],
  });
  assert.match(capturedMessages.at(-1).content, /\[REPLIES\]/);
});

test('refreshConversationReplySuggestions rejects deleted conversations, disabled characters, historical messages, and user-tail messages', async t => {
  const db = withTempDb(t);

  await assert.rejects(
    () => refreshConversationReplySuggestions('missing-conv', dummySettings, {}, { async chatCompletion() { return ''; } }),
    err => err instanceof ReplySuggestionRefreshError && err.status === 404,
  );

  seedConversation(db, { replySuggestionsEnabled: 0 });
  insertMsg(db, { id: 'u1', role: 'user', content: '嗨', seq: 1 });
  insertMsg(db, { id: 'a1', role: 'assistant', content: '你好', seq: 2 });

  await assert.rejects(
    () => refreshConversationReplySuggestions('conv-1', dummySettings, { messageId: 'a1' }, { async chatCompletion() { return ''; } }),
    err => err instanceof ReplySuggestionRefreshError && err.status === 400,
  );

  db.prepare('UPDATE characters SET reply_suggestions_enabled = 1 WHERE id = ?').run('char-1');
  insertMsg(db, { id: 'u2', role: 'user', content: '继续', seq: 3 });
  insertMsg(db, { id: 'a2', role: 'assistant', content: '好的', seq: 4 });

  // Historical assistant message rejected
  await assert.rejects(
    () => refreshConversationReplySuggestions('conv-1', dummySettings, { messageId: 'a1' }, { async chatCompletion() { return ''; } }),
    err => err instanceof ReplySuggestionRefreshError && err.status === 409,
  );

  // Tail is user message -> rejected
  insertMsg(db, { id: 'u3', role: 'user', content: '还在吗', seq: 5 });
  await assert.rejects(
    () => refreshConversationReplySuggestions('conv-1', dummySettings, { messageId: 'a2' }, { async chatCompletion() { return ''; } }),
    err => err instanceof ReplySuggestionRefreshError && err.status === 409,
  );
});

test('refreshConversationReplySuggestions returns 422 when model returns unparseable suggestions', async t => {
  const db = withTempDb(t);
  seedConversation(db, { replySuggestionsEnabled: 1 });
  insertMsg(db, { id: 'u1', role: 'user', content: '嗨', seq: 1 });
  insertMsg(db, { id: 'a1', role: 'assistant', content: '你好', seq: 2 });

  await assert.rejects(
    () => refreshConversationReplySuggestions('conv-1', dummySettings, { messageId: 'a1' }, {
      async chatCompletion() { return '[REPLIES]\n   \n[/REPLIES]'; },
    }),
    err => err instanceof ReplySuggestionRefreshError && err.status === 422,
  );
});

test('refreshConversationReplySuggestions rejects prose without a [REPLIES] marker instead of offering it as suggestions', async t => {
  const db = withTempDb(t);
  seedConversation(db, { replySuggestionsEnabled: 1 });
  insertMsg(db, { id: 'u1', role: 'user', content: '今晚去哪？', seq: 1 });
  insertMsg(db, { id: 'a1', role: 'assistant', content: '去海边吹风吧。', seq: 2 });

  for (const prose of ['她把外套披在你肩上，轻声说：“走吧。”', '海风很凉。\n她牵起你的手。\n“别走散了。”']) {
    await assert.rejects(
      () => refreshConversationReplySuggestions('conv-1', dummySettings, { messageId: 'a1' }, {
        async chatCompletion() { return prose; },
      }),
      err => err instanceof ReplySuggestionRefreshError && err.status === 422,
    );
  }
});
