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

// 2027-01-01 线上异常：后台模型照搬角色正文「动作、空行、带引号对白」的排版，旧解析按行切条再取前三行，
// 第一条被拆成两条，第二条只剩动作，第三条丢失。样本只保留结构，文字为虚构。
const SPLIT_LAYOUT_ITEMS = [
  '（我把伞往你那边偏了偏，顺手接过你的书包。）“走吧，再晚面馆要关门了。”',
  '（我蹲下来帮你系好松开的鞋带。）“这样就不会绊倒了，下次记得打两个结。”',
  '（我指了指路口亮着灯的小店。）“要不先进去躲一会儿雨？”',
];
const splitItem = item => item.replace('）“', '）\n“');

test('parseReplySuggestionLines joins action and dialogue lines that belong to one suggestion', () => {
  const split = SPLIT_LAYOUT_ITEMS.map(splitItem);
  for (const [label, raw] of [
    ['every line separated by a blank line', split.join('\n').replaceAll('\n', '\n\n')],
    ['no blank lines at all', split.join('\n')],
    ['blank lines only between suggestions', split.join('\n\n')],
    ['numbered', split.map((item, i) => `${i + 1}. ${item}`).join('\n')],
    ['numbered with blank lines', split.map((item, i) => `${i + 1}. ${item}`).join('\n').replaceAll('\n', '\n\n')],
    ['numbered with a closing remark', `${split.map((item, i) => `${i + 1}. ${item}`).join('\n')}\n\n希望能帮到你`],
    ['numbered, only the last one is split', [SPLIT_LAYOUT_ITEMS[0], SPLIT_LAYOUT_ITEMS[1], split[2]].map((item, i) => `${i + 1}. ${item}`).join('\n')],
    ['bullets', split.map(item => `- ${item}`).join('\n')],
    ['preamble', `以下是三条回复建议：\n\n${split.join('\n\n')}`],
    ['CRLF', split.join('\n').replaceAll('\n', '\r\n\r\n')],
    ['JSON array', JSON.stringify(split, null, 2)],
    ['fenced JSON object', `\`\`\`json\n${JSON.stringify({ replies: split })}\n\`\`\``],
    ['already on one line', SPLIT_LAYOUT_ITEMS.join('\n')],
  ]) {
    assert.deepEqual(parseReplySuggestionLines(raw), SPLIT_LAYOUT_ITEMS, label);
  }
});

test('parseReplySuggestionLines handles fewer suggestions, unquoted dialogue, and dialogue-first layouts', () => {
  assert.deepEqual(parseReplySuggestionLines('（点点头）\n\n好，听你的'), ['（点点头）好，听你的']);
  assert.deepEqual(
    parseReplySuggestionLines('（点点头）\n好，听你的\n（笑着（小声）说）\n那走吧'),
    ['（点点头）好，听你的', '（笑着（小声）说）那走吧'],
  );
  assert.deepEqual(
    parseReplySuggestionLines('“好。”\n（点头）\n“走吧。”\n（起身）\n“等等。”\n（回头）'),
    ['“好。”（点头）', '“走吧。”（起身）', '“等等。”（回头）'],
  );
  // 混有整条只写动作的建议：连续的动作各自成条
  assert.deepEqual(
    parseReplySuggestionLines('（靠在你肩上）\n（点头）\n“好。”\n（起身）\n“走吧。”'),
    ['（靠在你肩上）', '（点头）“好。”', '（起身）“走吧。”'],
  );
  assert.deepEqual(parseReplySuggestionLines('(nods)\nSure\n(smiles)\nLet us go'), ['(nods) Sure', '(smiles) Let us go']);
});

test('parseReplySuggestionLines keeps one-per-line output, lone actions, and closing remarks untouched', () => {
  // 恰好三行：遵守了「每条一行」，纯动作也是合法建议
  assert.deepEqual(parseReplySuggestionLines('（点点头）\n“好呀。”\n（抱住你）'), ['（点点头）', '“好呀。”', '（抱住你）']);
  assert.deepEqual(
    parseReplySuggestionLines('（点头）好\n（摇头）不要\n（想了想）再说\n（起身）走吧'),
    ['（点头）好', '（摇头）不要', '（想了想）再说'],
  );
  assert.deepEqual(parseReplySuggestionLines('1. 好呀\n2. 走吧\n3. （点头）\n\n希望你喜欢这些'), ['好呀', '走吧', '（点头）']);
  assert.deepEqual(parseReplySuggestionLines('1. 好呀\n希望你喜欢这些'), ['好呀']);
  // 最后一条的续行是动作或带引号的对白时不是结束语
  assert.deepEqual(parseReplySuggestionLines('1. 好呀\n2. “走吧。”\n（牵起你的手）\n\n希望你喜欢这些'), ['好呀', '“走吧。”（牵起你的手）']);
  assert.deepEqual(parseReplySuggestionLines('- 好呀\n- 走吧\n再等等'), ['好呀', '走吧', '再等等']);
  assert.deepEqual(parseReplySuggestionLines('[今晚] 见\n好'), ['[今晚] 见', '好']);
});

test('parseReplySuggestionLines keeps an unquoted dialogue after a blank line in the last numbered suggestion', () => {
  assert.deepEqual(
    parseReplySuggestionLines('1. （点头）好呀\n2. （摇头）不要\n3. （想了想）\n\n那就再等等'),
    ['（点头）好呀', '（摇头）不要', '（想了想）那就再等等'],
  );
});

test('parseReplySuggestionLines drops closing remarks without gluing them to the last suggestion', () => {
  for (const remark of ['希望你喜欢这些', '希望这些建议对你有帮助。', '以上三条回复供你选择', 'Hope these help!']) {
    assert.deepEqual(parseReplySuggestionLines(`1. 好呀\n2. 走吧\n3. （点头）\n\n${remark}`), ['好呀', '走吧', '（点头）'], remark);
    assert.deepEqual(parseReplySuggestionLines(`- 好呀\n- 走吧\n\n${remark}`), ['好呀', '走吧'], remark);
  }
  // 前面各条是两行、最后一条是一行时，空行后的说明不算它的续行
  assert.deepEqual(
    parseReplySuggestionLines('1. （点头）\n“好呀”\n2. （起身）\n“走吧”\n3. （摇头）“不要”\n\n这几条都能直接发'),
    ['（点头）“好呀”', '（起身）“走吧”', '（摇头）“不要”'],
  );
  // 自带编号的行是建议本身，即使措辞像客套话
  assert.deepEqual(
    parseReplySuggestionLines('1. 好的，听你的建议\n2. 走吧\n3. 希望你喜欢这些'),
    ['好的，听你的建议', '走吧', '希望你喜欢这些'],
  );
});

test('parseReplySuggestionLines keeps the boundary of markers that stand on their own line', () => {
  assert.deepEqual(
    parseReplySuggestionLines('1.\n（点头）\n2.\n好呀\n3.\n（起身）\n走吧'),
    ['（点头）', '好呀', '（起身）走吧'],
  );
  assert.deepEqual(parseReplySuggestionLines('1.\n\n（点头）\n\n“好呀”\n\n2.\n\n“走吧”'), ['（点头）“好呀”', '“走吧”']);
  assert.deepEqual(parseReplySuggestionLines('-\n（点头）\n“好呀”\n-\n“走吧”'), ['（点头）“好呀”', '“走吧”']);
});

test('parseReplySuggestionLines treats several parenthesised actions on one line as one action', () => {
  assert.deepEqual(
    parseReplySuggestionLines('（点头）（小声）\n“好呀”\n（起身） （挥手）\n“走吧”\n（摇头）（叹气）\n“不要”'),
    ['（点头）（小声）“好呀”', '（起身） （挥手）“走吧”', '（摇头）（叹气）“不要”'],
  );
});

test('parseReplySuggestionLines reads a JSON array surrounded by short remarks but leaves inline brackets alone', () => {
  for (const raw of [
    '以下是三条建议：\n["好呀","走吧","不要"]',
    '三条建议：["好呀","走吧","不要"]',
    '["好呀","走吧","不要"]\n希望有帮助',
  ]) assert.deepEqual(parseReplySuggestionLines(raw), ['好呀', '走吧', '不要'], raw);
  assert.deepEqual(parseReplySuggestionLines('我选 ["红色"]\n好'), ['我选 ["红色"]', '好']);
});

test('parseReplySuggestionLines uses paragraphs to pair dialogue-first suggestions and otherwise assumes action first', () => {
  assert.deepEqual(
    parseReplySuggestionLines('“好。”\n（点头）\n\n“走吧。”\n（起身）\n\n“等等。”'),
    ['“好。”（点头）', '“走吧。”（起身）', '“等等。”'],
  );
  // 没有段落线索时，「末条缺动作的对白在前」与「首条只有对白的动作在前」逐行同形，按常见的动作在前处理，内容不丢
  assert.deepEqual(
    parseReplySuggestionLines('“好。”\n（点头）\n“走吧。”\n（起身）\n“等等。”'),
    ['“好。”', '（点头）“走吧。”', '（起身）“等等。”'],
  );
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

test('refreshConversationReplySuggestions returns whole suggestions when the model copies the character layout', async t => {
  const db = withTempDb(t);
  seedConversation(db, { replySuggestionsEnabled: 1 });
  insertMsg(db, { id: 'u1', role: 'user', content: '（撑开伞）下雨了，走吧', seq: 1 });
  insertMsg(db, { id: 'a1', role: 'assistant', content: '（躲进伞下。）\n\n“好呀。”', seq: 2 });

  let prompt;
  const refresh = raw => refreshConversationReplySuggestions('conv-1', dummySettings, { messageId: 'a1' }, {
    async chatCompletion(_settings, messages) {
      prompt = messages.at(-1).content;
      return raw;
    },
  });
  const split = SPLIT_LAYOUT_ITEMS.map(splitItem).join('\n').replaceAll('\n', '\n\n');
  assert.deepEqual((await refresh(`[REPLIES]\n${split}\n[/REPLIES]`)).items, SPLIT_LAYOUT_ITEMS);
  // 漏写闭合标记时同样完整
  assert.deepEqual((await refresh(`[REPLIES]\n${split}`)).items, SPLIT_LAYOUT_ITEMS);

  // 刷新指令用编号标出每条的边界，并要求动作和对白写在同一行
  assert.match(prompt, /\[REPLIES\]\n1\. 第一条\n2\. 第二条\n3\. 第三条\n\[\/REPLIES\]$/);
  assert.match(prompt, /写在同一行/);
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
