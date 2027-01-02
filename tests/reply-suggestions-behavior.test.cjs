const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

const restoreDom = installDomTestEnvironment();
registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

const root = path.resolve(__dirname, '..');
const dbModule = require('../src/lib/db.ts');
const {
  refreshConversationReplySuggestions,
  ReplySuggestionRefreshError,
} = require('../src/lib/reply-suggestions-refresh.ts');
const { REASONING_SAFE_MAX_TOKENS } = require('../src/lib/api-client.ts');
const { BackgroundLlmTimeoutError } = require('../src/lib/background-llm-deadline.ts');
const { DEFAULT_MAX_JSON_BYTES } = require('../src/lib/request-json.ts');
const { setStructuredLogSink } = require('../src/lib/structured-log.ts');
const { setTaskModelPrompt } = require('../src/lib/task-model-prompts.ts');
const { estimateTokens } = require('../src/lib/token-counter.ts');
const { UpstreamApiError, withLlmRequestModel } = require('../src/lib/upstream-error.ts');
const { DEFAULT_SETTINGS } = require('../src/types/index.ts');

test.afterEach(() => {
  const { cleanup } = require('@testing-library/react');
  cleanup();
  dbModule.__resetDbForTests();
});

test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
});

function createDb(t) {
  const db = new Database(':memory:');
  dbModule.__migrateForTests(db);
  dbModule.__setDbForTests(db);
  t.after(() => {
    dbModule.__resetDbForTests();
    db.close();
  });
  return db;
}

function makeSettings(overrides = {}) {
  return {
    ...DEFAULT_SETTINGS,
    api_base: 'https://chat.test/v1',
    api_key: 'chat-key',
    model: 'chat-model',
    streaming: false,
    memory_background_timeout_ms: 0,
    memory_inject: true,
    memory_chat_injection_mode: 'full',
    context_window: 200000,
    max_tokens: 4096,
    show_timestamps: false,
    limit_inject: false,
    image_gen: { ...DEFAULT_SETTINGS.image_gen, enabled: false, inline_prompt: false },
    memory_engine: { ...DEFAULT_SETTINGS.memory_engine, chat_injection_mode: 'full' },
    ...overrides,
  };
}

function seedRichConversation(db, { totalTurns = 40, scenario } = {}) {
  const now = '2026-06-06T12:00:00.000Z';
  const longScenario = scenario ?? `【完整场景设定】${'海边的夏夜与旧灯塔'.repeat(120)}`;
  db.prepare(`
    INSERT INTO characters (
      id, name, personality, scenario, system_prompt, basic_info, other_info,
      reply_suggestions_enabled, memory_chat_injection_mode, created_at, updated_at
    ) VALUES ('char-1', '小满', '温柔但嘴硬的性格全文', ?, '角色系统提示全文', '基本信息全文', '其他补充全文', 1, 'full', ?, ?)
  `).run(longScenario, now, now);
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at)
    VALUES ('conv-1', 'char-1', '测试对话', ?, ?)
  `).run(now, now);

  // 早期 10 轮：会被上下文总结覆盖
  const summarizedIds = [];
  for (let i = 1; i <= 10; i += 1) {
    const uId = `u${i}`;
    const aId = `a${i}`;
    summarizedIds.push(uId, aId);
    db.prepare("INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata) VALUES (?, 'conv-1', 'user', ?, 10, ?, ?, '{}')")
      .run(uId, `早期用户发言第${i}轮：用户喜欢去海边散步`, now, i * 2 - 1);
    db.prepare("INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata) VALUES (?, 'conv-1', 'assistant', ?, 10, ?, ?, '{}')")
      .run(aId, `早期角色回复第${i}轮`, now, i * 2);
  }
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES ('summary-1', 'conv-1', 'system', '【上下文总结】用户曾提到喜欢去海边散步，角色答应夏天一起去灯塔看日落。', 50, ?, 20, ?)
  `).run(now, JSON.stringify({ isSummary: true, summaryCoverageVersion: 1, summarizedIds }));

  // 总结之后的 40 轮（80 条消息）：不设人为 24 条上限
  for (let i = 11; i <= 10 + totalTurns; i += 1) {
    const seqU = i * 2 + 1;
    const seqA = i * 2 + 2;
    db.prepare("INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata) VALUES (?, 'conv-1', 'user', ?, 20, ?, ?, '{}')")
      .run(`u${i}`, `第${i}轮用户原话：我想吃草莓刨冰`, now, seqU);
    db.prepare("INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata) VALUES (?, 'conv-1', 'assistant', ?, 20, ?, ?, '{}')")
      .run(`a${i}`, `第${i}轮角色台词：那就去街角那家店吧`, now, seqA);
  }
  // 最新一条 assistant（带 activeVersion=1），末尾跟一条系统备注
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
    VALUES ('latest-a', 'conv-1', 'assistant', '最后一轮角色回复：现在就出发吧。', 20, ?, 500, ?)
  `).run(now, JSON.stringify({ activeVersion: 1 }));
  db.prepare("INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata) VALUES ('sys-tail', 'conv-1', 'system', '后台备注', 5, ?, 501, '{}')")
    .run(now);

  db.prepare(`
    INSERT INTO memories (id, character_id, category, content, status, usage_count, last_used_at, importance, created_at, updated_at)
    VALUES ('mem-1', 'char-1', 'preference', '用户对草莓过敏但嘴馋，不能吃草莓', 'active', 3, '2026-01-01T00:00:00.000Z', 0.9, ?, ?)
  `).run(now, now);
}

function snapshotDbState(db) {
  return {
    messages: db.prepare('SELECT id, role, content, token_count, metadata, seq FROM messages ORDER BY rowid').all(),
    memories: db.prepare('SELECT id, content, usage_count, last_used_at FROM memories ORDER BY id').all(),
    settings: db.prepare('SELECT key, value FROM settings ORDER BY key').all(),
    profiles: db.prepare('SELECT * FROM character_memory_profiles').all(),
  };
}

function estimateMessagesTokens(messages) {
  return messages.reduce((sum, message) => (
    typeof message.content === 'string' ? sum + estimateTokens(message.content) : sum
  ), 0);
}

test('刷新直接拼装完整上下文（人设、完整场景、总结、全部未总结历史、记忆），不走角色扮演指令且完全不写库', async t => {
  const db = createDb(t);
  seedRichConversation(db);
  // 构造一条 token_count 未入库 provenance 的消息：主聊天会修复它，刷新绝不能写库
  db.prepare("UPDATE messages SET token_count = 0 WHERE id = 'u20'").run();

  const before = snapshotDbState(db);
  const settings = makeSettings();
  let capturedMessages = null;
  const result = await refreshConversationReplySuggestions(
    'conv-1',
    settings,
    { messageId: 'latest-a' },
    {
      async chatCompletion(_settings, messages) {
        capturedMessages = messages;
        return '[REPLIES]\n「那我只吃一小口」\n“我们去看看吧”\n（点点头）\n[/REPLIES]';
      },
    },
  );

  assert.ok(capturedMessages, '必须调用模型');
  assert.equal(capturedMessages.length, 2, '直接拼装应只发 [system, user] 两条消息');
  assert.equal(capturedMessages[0].role, 'system');
  assert.equal(capturedMessages[1].role, 'user');
  assert.doesNotMatch(capturedMessages[0].content, /不要跳出角色/, '后台任务提示不应混入防跳戏角色扮演指令');

  const userPayload = capturedMessages[1].content;
  // 1. 角色设定完整进入
  assert.match(userPayload, /温柔但嘴硬的性格全文/);
  assert.match(userPayload, /角色系统提示全文/);
  assert.match(userPayload, /基本信息全文/);
  assert.match(userPayload, /其他补充全文/);
  // 2. 场景全文（远超 600 字）完整进入，不被截断
  assert.ok(userPayload.includes('海边的夏夜与旧灯塔'.repeat(120)), '场景不得被截断到 600 字');
  // 3. 总结进入，且早于总结的被总结覆盖消息不重复出现
  assert.match(userPayload, /【上下文总结】用户曾提到喜欢去海边散步/);
  assert.doesNotMatch(userPayload, /早期用户发言第1轮/);
  // 4. 总结后的 40 轮全部进入，绝不被「最近 24 条」截断
  for (let i = 11; i <= 50; i += 1) {
    assert.ok(userPayload.includes(`第${i}轮用户原话：我想吃草莓刨冰`), `缺少第 ${i} 轮用户发言（被条数截断）`);
    assert.ok(userPayload.includes(`第${i}轮角色台词：那就去街角那家店吧`), `缺少第 ${i} 轮角色发言（被条数截断）`);
  }
  assert.ok(userPayload.includes('最后一轮角色回复：现在就出发吧。'), '目标回复必须在上下文里');
  // 5. 记忆注入进入
  assert.ok(userPayload.includes('用户对草莓过敏但嘴馋，不能吃草莓'), '记忆必须注入刷新上下文');
  // 6. 尾部紧跟刷新指令
  assert.ok(
    userPayload.indexOf('最后一轮角色回复：现在就出发吧。') < userPayload.indexOf('[REPLIES]'),
    '最新角色回复之后应紧跟 [REPLIES] 输出指令',
  );

  // 7. 返回解析结果：保留「」和“”
  assert.deepEqual(result, {
    messageId: 'latest-a',
    version: 1,
    items: ['「那我只吃一小口」', '“我们去看看吧”', '（点点头）'],
  });

  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(snapshotDbState(db), before, '刷新不得写入消息、修复 token_count 或修改记忆 usage_count/last_used_at');
});

test('刷新完全忽略标准预设与 SPreset 运行时：即使角色绑定了强制工具预设，也直接走后台 chatCompletion', async t => {
  const db = createDb(t);
  seedRichConversation(db, { totalTurns: 5, scenario: '简短场景' });

  // 1. 标准预设不应混入刷新请求
  db.prepare("INSERT INTO prompt_presets (id, name) VALUES ('preset-std', '标准预设')").run();
  db.prepare(`
    INSERT INTO prompt_preset_entries (id, preset_id, name, role, content, is_marker, marker_key, sort_order, enabled)
    VALUES ('pe-1', 'preset-std', '预设专属指令', 'system', '预设专属标记：绝不应出现在后台刷新里', 0, NULL, 1, 1)
  `).run();
  db.prepare("UPDATE characters SET active_preset_id = 'preset-std', background_model = 'bg-model' WHERE id = 'char-1'").run();

  let captured = null;
  await refreshConversationReplySuggestions('conv-1', makeSettings(), { messageId: 'latest-a' }, {
    async chatCompletion(callSettings, messages) {
      captured = { callSettings, messages };
      return '[REPLIES]\n好\n走吧\n再看会儿\n[/REPLIES]';
    },
    async completeRequest() {
      throw new Error('刷新不得走 SPreset completeRequest');
    },
  });
  assert.equal(captured.callSettings.model, 'bg-model');
  assert.equal(JSON.stringify(captured.messages).includes('预设专属标记：绝不应出现在后台刷新里'), false);

  // 2. SPreset（含 FinalRequestProcessing 与强制回复工具）同样完全绕过，直接直拼给后台模型
  const extensions = {
    SPreset: {
      FinalRequestProcessing: {
        enabled: true,
        script: '({ request }) => { throw new Error("SPreset 脚本不应被执行"); }',
      },
      OutputPreprocessing: {
        enabled: true,
        consumeToolCalls: true,
        script: '({ buffer }) => ({ output: buffer, hold: "", state: {} })',
        toolCallFormatter: {
          enabled: true,
          script: '() => "NEVER"',
        },
      },
      ToolBindings: {
        'tool-entry': {
          enabled: true,
          valid: true,
          resolvedName: 'soliumbra_reply',
          code: 'return { name: "soliumbra_reply", description: "reply", parameters: { type: "object", properties: {} }, action: async () => "" }',
        },
      },
    },
  };
  db.prepare("INSERT INTO prompt_presets (id, name, story_plot_strip, strip_tags, extensions) VALUES ('preset-sp', 'Meowssiah', 1, ?, ?)")
    .run(JSON.stringify(['game']), JSON.stringify(extensions));
  db.prepare("INSERT INTO prompt_preset_entries (id, preset_id, name, role, content, sort_order, enabled) VALUES ('tool-entry', 'preset-sp', '工具条目', 'system', '猫神预设正文', 1, 1)").run();
  db.prepare("UPDATE characters SET active_preset_id = 'preset-sp' WHERE id = 'char-1'").run();

  captured = null;
  const result = await refreshConversationReplySuggestions('conv-1', makeSettings(), { messageId: 'latest-a' }, {
    async chatCompletion(callSettings, messages) {
      captured = { callSettings, messages };
      return '[REPLIES]\n继续走吧\n我想先喝口水\n[/REPLIES]';
    },
    async completeRequest() {
      throw new Error('SPreset 路径不得再被刷新调用');
    },
  });
  assert.equal(captured.callSettings.model, 'bg-model');
  assert.equal(captured.messages.length, 2);
  assert.equal(JSON.stringify(captured.messages).includes('猫神预设正文'), false);
  assert.deepEqual(result.items, ['继续走吧', '我想先喝口水']);
});

test('extractReplySuggestions 保留整句「」/“”，主聊天 instruction 文本逐字节不变', () => {
  const { extractReplySuggestions: extract } = require('../src/lib/reply-suggestions.ts');
  const currentSource = fs.readFileSync(path.join(root, 'src/lib/reply-suggestions.ts'), 'utf8');
  const instructionSource = currentSource.replace(/\r\n/g, '\n')
    .match(/export function replySuggestionInstruction\(withImage: boolean\): string \{[\s\S]*?\n\}/)[0];
  // 固定指纹而不是读 git 历史：CI 浅克隆里没有旧提交。确实要改指令时，同步更新这里。
  assert.equal(
    require('node:crypto').createHash('sha256').update(instructionSource).digest('hex'),
    '248bb39e6fa5ad787ad7c97963a53428ae959591e244723aa3fd27d9426d6923',
    '主聊天发给上游的建议指令文本不得改变',
  );

  const parsed = extract('正文\n[REPLIES]\n「今晚想和你一起看星星。」\n“我才没有担心你呢。”\n『嗯，听你的』\n[/REPLIES]');
  assert.deepEqual(parsed.items, ['「今晚想和你一起看星星。」', '“我才没有担心你呢。”', '『嗯，听你的』']);
});

test('刷新建议走角色后台任务模型（独立接口/模型/思考强度/全局提示词/无聊天采样），留空回退主模型且不继承聊天思考强度', async t => {
  const db = createDb(t);
  seedRichConversation(db, { totalTurns: 5, scenario: '简短场景' });
  db.prepare('INSERT INTO api_providers (id, name, api_base, api_key) VALUES (?, ?, ?, ?)')
    .run('bg-prov', '后台供应商', 'https://background.test/v1', 'bg-key');
  db.prepare(`
    UPDATE characters
    SET background_provider_id = 'bg-prov',
        background_model = 'bg-model',
        background_reasoning_by_model = ?
    WHERE id = 'char-1'
  `).run(JSON.stringify({ 'bg-model': 'low' }));
  setTaskModelPrompt(db, 'background', 'bg-model', '  全局后台提示词  ');

  const settings = makeSettings({
    reasoning_effort: 'max',
    temperature: 1.1,
    top_p: 0.75,
    top_k: 40,
    frequency_penalty: 0.2,
    presence_penalty: -0.2,
    repetition_penalty: 1.1,
    seed: 7,
  });

  // 1. 显式配置后台接口 + 后台模型
  let capturedCall = null;
  await refreshConversationReplySuggestions('conv-1', settings, { messageId: 'latest-a' }, {
    async chatCompletion(callSettings, messages, _signal, extraBody, _onUsage, purpose) {
      capturedCall = { callSettings, messages, extraBody, purpose };
      return '[REPLIES]\n好呀\n再等等\n[/REPLIES]';
    },
  });

  assert.ok(capturedCall);
  assert.equal(capturedCall.callSettings.api_base, 'https://background.test/v1');
  assert.equal(capturedCall.callSettings.api_key, 'bg-key');
  assert.equal(capturedCall.callSettings.model, 'bg-model');
  assert.equal(capturedCall.callSettings.reasoning_effort, 'default');
  assert.equal(capturedCall.callSettings.json_mode, false);
  assert.equal(capturedCall.callSettings.streaming, false);
  assert.equal(capturedCall.callSettings.max_tokens, REASONING_SAFE_MAX_TOKENS);
  assert.deepEqual(capturedCall.extraBody, { reasoning_effort: 'low' });
  assert.equal(capturedCall.purpose, 'task');
  assert.equal(capturedCall.messages[0].role, 'system');
  assert.ok(capturedCall.messages[0].content.startsWith('全局后台提示词\n\n'));

  // 2. 留空后台接口与后台模型：回退主接口和主聊天模型，但不继承聊天思考强度
  db.prepare(`
    UPDATE characters
    SET background_provider_id = '',
        background_model = '',
        background_reasoning_by_model = '{}'
    WHERE id = 'char-1'
  `).run();
  capturedCall = null;
  await refreshConversationReplySuggestions('conv-1', settings, { messageId: 'latest-a' }, {
    async chatCompletion(callSettings, messages, _signal, extraBody, _onUsage, purpose) {
      capturedCall = { callSettings, messages, extraBody, purpose };
      return '[REPLIES]\n走吧\n[/REPLIES]';
    },
  });

  assert.ok(capturedCall);
  assert.equal(capturedCall.callSettings.api_base, 'https://chat.test/v1');
  assert.equal(capturedCall.callSettings.api_key, 'chat-key');
  assert.equal(capturedCall.callSettings.model, 'chat-model');
  assert.equal(capturedCall.callSettings.reasoning_effort, 'default');
  assert.equal(capturedCall.extraBody, undefined);
  assert.equal(capturedCall.purpose, 'task');

  // 3. 后台供应商地址为空白时直接拒收，绝不静默转发到主聊天接口
  db.prepare("UPDATE api_providers SET api_base = '   ' WHERE id = 'bg-prov'").run();
  db.prepare("UPDATE characters SET background_provider_id = 'bg-prov' WHERE id = 'char-1'").run();
  let called = false;
  await assert.rejects(
    () => refreshConversationReplySuggestions('conv-1', settings, { messageId: 'latest-a' }, {
      async chatCompletion() {
        called = true;
        return '[REPLIES]\n不该调用\n[/REPLIES]';
      },
    }),
    err => err instanceof ReplySuggestionRefreshError && err.status === 400,
  );
  assert.equal(called, false);
});

test('推理模型在 <think>/<thinking> 中提及 [REPLIES] 或含裸 <（如 <3、< 30）时正常剥离并提取建议', async t => {
  const db = createDb(t);
  seedRichConversation(db, { totalTurns: 2, scenario: '简短场景' });

  for (const raw of [
    '<think>用户希望我用 [REPLIES] 块输出三条回复</think>\n[REPLIES]\n好呀，马上来\n等我拿件外套\n[/REPLIES]',
    '<think>用户爱发 <3 表情，且每条 length < 30 chars</think>\n[REPLIES]\n好呀，马上来\n等我拿件外套\n[/REPLIES]',
    '先思考一下 a <- b 的逻辑</think>\n[REPLIES]\n好呀，马上来\n等我拿件外套\n[/REPLIES]',
  ]) {
    const result = await refreshConversationReplySuggestions('conv-1', makeSettings(), { messageId: 'latest-a' }, {
      async chatCompletion() {
        return raw;
      },
    });
    assert.deepEqual(result.items, ['好呀，马上来', '等我拿件外套']);
  }

  // 正文建议里本身提到 <think> 时不被误截断
  const mentionThink = await refreshConversationReplySuggestions('conv-1', makeSettings(), { messageId: 'latest-a' }, {
    async chatCompletion() {
      return '[REPLIES]\n别输出 <think> 标签啦\n我们换个话题吧\n[/REPLIES]';
    },
  });
  assert.deepEqual(mentionThink.items, ['别输出 <think> 标签啦', '我们换个话题吧']);

  // 未闭合思考草稿整段丢弃 -> 422
  await assert.rejects(
    () => refreshConversationReplySuggestions('conv-1', makeSettings(), { messageId: 'latest-a' }, {
      async chatCompletion() {
        return '<thinking>只在思考里提到 [REPLIES]\n还没写完就截断';
      },
    }),
    err => err instanceof ReplySuggestionRefreshError && err.status === 422,
  );
});

test('刚总结完覆盖了最新回复时仍保留末轮用户与目标回复，并附带用户称呼映射、当前时间与说话人前缀剥离', async t => {
  const db = createDb(t);
  const now = '2026-06-06T12:00:00.000Z';
  db.prepare(`
    INSERT INTO characters (id, name, reply_suggestions_enabled, created_at, updated_at)
    VALUES ('char-sum', '小满', 1, ?, ?)
  `).run(now, now);
  db.prepare(`
    INSERT INTO conversations (id, character_id, title, created_at, updated_at)
    VALUES ('conv-sum', 'char-sum', '刚总结完', ?, ?)
  `).run(now, now);
  db.prepare("INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata) VALUES ('su1', 'conv-sum', 'user', '今晚一起看烟花好不好？', 10, ?, 1, '{}')").run(now);
  db.prepare("INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata) VALUES ('sa1', 'conv-sum', 'assistant', '好呀，我在天台等你。', 10, ?, 2, '{}')").run(now);
  db.prepare("INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata) VALUES ('ssum', 'conv-sum', 'system', '总结：两人约好去天台看烟花。', 20, ?, 3, ?)").run(
    now,
    JSON.stringify({ isSummary: true, summaryCoverageVersion: 1, summarizedIds: ['su1', 'sa1'] }),
  );

  let captured = null;
  const result = await refreshConversationReplySuggestions(
    'conv-sum',
    makeSettings({ user_name: '小明', show_timestamps: false }),
    { messageId: 'sa1', timeContext: { clientNowIso: '2026-06-06T12:30:00.000Z', timeZone: 'Asia/Shanghai' } },
    {
      async chatCompletion(_settings, messages) {
        captured = messages;
        return '[REPLIES]\n[2026-06-06 Sat 20:30] 小明：我带两瓶汽水上去\n小明：等我五分钟就到\n[/REPLIES]';
      },
    },
  );

  assert.ok(captured);
  const userPayload = captured[1].content;
  assert.ok(userPayload.includes('总结：两人约好去天台看烟花。'), '应保留总结');
  assert.ok(userPayload.includes('今晚一起看烟花好不好？'), '刚总结完仍应保留末轮用户原话');
  assert.ok(userPayload.includes('好呀，我在天台等你。'), '刚总结完仍应保留目标角色回复');
  assert.ok(userPayload.includes('小明'), '应包含用户称呼映射');
  assert.ok(userPayload.includes('## Current Time'), '关闭消息时间戳时仍应包含当前时间说明');
  assert.deepEqual(result.items, ['我带两瓶汽水上去', '等我五分钟就到']);
});

test('历史含图片附件时以纯文本占位拼装，不向后台模型发送 image_url', async t => {
  const db = createDb(t);
  seedRichConversation(db, { totalTurns: 2, scenario: '简短场景' });
  db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(
    JSON.stringify({
      attachments: [{
        type: 'image',
        name: 'sunset.png',
        mimeType: 'image/png',
        data: 'data:image/png;base64,iVBORw0KGgo=',
      }],
    }),
    'u12',
  );

  let capturedMessages = null;
  const result = await refreshConversationReplySuggestions('conv-1', makeSettings(), { messageId: 'latest-a' }, {
    async chatCompletion(_callSettings, messages) {
      capturedMessages = messages;
      return '[REPLIES]\n真好看\n下次还去\n[/REPLIES]';
    },
  });

  assert.ok(capturedMessages.every(m => typeof m.content === 'string'), '后台直拼请求必须是纯文本');
  assert.ok(capturedMessages[1].content.includes('[图片附件: sunset.png]'));
  assert.equal(capturedMessages[1].content.includes('data:image/png'), false);
  assert.deepEqual(result.items, ['真好看', '下次还去']);
});

test('长对话刷新按后台 max_tokens 与全局后台系统提示词对齐上下文预算，且 16384 小窗口保留多条历史', async t => {
  const db = createDb(t);
  seedRichConversation(db, { totalTurns: 40, scenario: '简短场景' });
  const longLine = '海风吹过灯塔旁的木栈道，远处的渔火一闪一闪地映在水面上。'.repeat(25);
  for (let i = 11; i <= 50; i += 1) {
    db.prepare('UPDATE messages SET content = ?, token_count = 0 WHERE id = ?').run(`第${i}轮：${longLine}`, `u${i}`);
    db.prepare('UPDATE messages SET content = ?, token_count = 0 WHERE id = ?').run(`第${i}轮回复：${longLine}`, `a${i}`);
  }
  db.prepare("UPDATE characters SET background_model = 'bg-model' WHERE id = 'char-1'").run();
  setTaskModelPrompt(db, 'background', 'bg-model', '全局后台系统约束说明。'.repeat(40));

  // 1. 32768 窗口：后台 max_tokens 为 16384，输入 + 输出不超窗
  let captured = null;
  await refreshConversationReplySuggestions(
    'conv-1',
    makeSettings({ context_window: 32768, max_tokens: 4096 }),
    { messageId: 'latest-a' },
    {
      async chatCompletion(callSettings, messages) {
        captured = { callSettings, messages };
        return '[REPLIES]\n走吧\n等一下\n[/REPLIES]';
      },
    },
  );
  assert.ok(captured);
  assert.equal(captured.callSettings.max_tokens, REASONING_SAFE_MAX_TOKENS);
  const promptTokens = estimateMessagesTokens(captured.messages);
  assert.ok(
    promptTokens + captured.callSettings.max_tokens <= 32768,
    `expected prompt(${promptTokens}) + max_tokens(${captured.callSettings.max_tokens}) <= 32768`,
  );
  assert.ok(promptTokens > 8000, `expected long conversation near budget, got ${promptTokens}`);

  // 2. 16384 小窗口：后台下限收缩到 8192，不超窗且仍保留多条历史而非只剩保底 1 条
  captured = null;
  await refreshConversationReplySuggestions(
    'conv-1',
    makeSettings({ context_window: 16384, max_tokens: 4096 }),
    { messageId: 'latest-a' },
    {
      async chatCompletion(callSettings, messages) {
        captured = { callSettings, messages };
        return '[REPLIES]\n走吧\n等一下\n[/REPLIES]';
      },
    },
  );
  assert.ok(captured);
  assert.equal(captured.callSettings.max_tokens, 8192);
  const smallPromptTokens = estimateMessagesTokens(captured.messages);
  assert.ok(
    smallPromptTokens + captured.callSettings.max_tokens <= 16384,
    `expected small-window prompt(${smallPromptTokens}) + max_tokens(${captured.callSettings.max_tokens}) <= 16384`,
  );
  const retainedTurns = (captured.messages[1].content.match(/第\d+轮/g) || []).length;
  assert.ok(retainedTurns > 2, `expected multiple retained history turns in 16384 window, got ${retainedTurns}`);
});

function createReplySuggestionsRouteHarness(t, { settings = makeSettings(), refresh } = {}) {
  const Module = require('node:module');
  const routePath = path.join(root, 'src/app/api/conversations/[id]/reply-suggestions/route.ts');
  const originalLoad = Module._load;
  const logs = [];
  const calls = [];
  let refreshImpl = refresh ?? (async () => ({
    messageId: 'latest-a',
    suggestions: ['先去看看灯塔吧'],
    updatedAt: '2026-06-06T12:00:00.000Z',
  }));

  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[routePath];
    setStructuredLogSink(null);
  });

  setStructuredLogSink(record => logs.push(record));
  delete require.cache[routePath];
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/lib/settings') {
      return { loadSettings: () => settings };
    }
    if (request === '@/lib/reply-suggestions-refresh') {
      return {
        ReplySuggestionRefreshError,
        refreshConversationReplySuggestions: async (id, callSettings, options) => {
          calls.push({ id, settings: callSettings, options });
          return refreshImpl(id, callSettings, options);
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  const { POST } = require(routePath);
  return {
    POST,
    logs,
    calls,
    settings,
    setRefresh(fn) {
      refreshImpl = fn;
    },
    setNextResult(result) {
      refreshImpl = async () => result;
    },
    setNextError(error) {
      refreshImpl = async () => {
        throw error;
      };
    },
  };
}

test('刷新支持真实后台超时、客户端取消及路由 504/502 结构化失败日志', async t => {
  const db = createDb(t);
  seedRichConversation(db, { totalTurns: 2, scenario: '简短场景' });

  // 1. 真实后台超时 -> 抛 BackgroundLlmTimeoutError
  let observedSignal = null;
  await assert.rejects(
    () => refreshConversationReplySuggestions(
      'conv-1',
      makeSettings({ memory_background_timeout_ms: 30 }),
      { messageId: 'latest-a' },
      {
        chatCompletion(_settings, _messages, signal) {
          observedSignal = signal ?? null;
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        },
      },
    ),
    err => err instanceof BackgroundLlmTimeoutError,
  );
  assert.ok(observedSignal?.aborted);

  // 2. 客户端取消（timeout=0）-> 抛 AbortError
  const controller = new AbortController();
  await assert.rejects(
    () => refreshConversationReplySuggestions(
      'conv-1',
      makeSettings({ memory_background_timeout_ms: 0 }),
      { messageId: 'latest-a', signal: controller.signal },
      {
        chatCompletion(_settings, _messages, signal) {
          queueMicrotask(() => controller.abort());
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          });
        },
      },
    ),
    err => err?.name === 'AbortError',
  );

  // 3. 路由记录 504 超时与 502 上游错误结构化日志
  const harness = createReplySuggestionsRouteHarness(t);

  harness.setNextError(new BackgroundLlmTimeoutError(1000));
  const timeoutRes = await harness.POST(
    new Request('http://localhost/api/conversations/conv-1/reply-suggestions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-request-id': 'req-timeout' },
      body: JSON.stringify({ message_id: 'latest-a' }),
    }),
    { params: Promise.resolve({ id: 'conv-1' }) },
  );
  assert.equal(timeoutRes.status, 504);
  assert.equal((await timeoutRes.json()).code, 'UPSTREAM_TIMEOUT');
  const timeoutLog = harness.logs.find(entry => entry.fields.requestId === 'req-timeout');
  assert.equal(timeoutLog?.event, 'chat.reply_suggestions.failed');
  assert.equal(timeoutLog?.fields.status, 'timeout');

  harness.setNextError(withLlmRequestModel(new UpstreamApiError(401, 'API error 401: invalid key'), 'bg-model'));
  const authErrRes = await harness.POST(
    new Request('http://localhost/api/conversations/conv-1/reply-suggestions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-request-id': 'req-auth-502' },
      body: JSON.stringify({ message_id: 'latest-a' }),
    }),
    { params: Promise.resolve({ id: 'conv-1' }) },
  );
  assert.equal(authErrRes.status, 502);
  const authLog = harness.logs.find(entry => entry.fields.requestId === 'req-auth-502');
  assert.equal(authLog?.event, 'chat.reply_suggestions.failed');
  assert.equal(authLog?.fields.model, 'bg-model');
  assert.equal(authLog?.fields.errorCategory, 'auth');
  assert.equal(authLog?.fields.httpStatus, 401);
});

test('reply-suggestions 路由校验请求体大小、JSON 读取解析与字段 schema', async t => {
  const harness = createReplySuggestionsRouteHarness(t);

  // 1. Content-Length 超出 DEFAULT_MAX_JSON_BYTES -> 413
  const tooLargeRes = await harness.POST(
    new Request('http://localhost/api/conversations/conv-1/reply-suggestions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(DEFAULT_MAX_JSON_BYTES + 1),
      },
    }),
    { params: Promise.resolve({ id: 'conv-1' }) },
  );
  assert.equal(tooLargeRes.status, 413);
  assert.deepEqual(await tooLargeRes.json(), { error: 'Request body too large' });

  // 2. 请求体流读取失败 -> 400 Invalid JSON body
  const failingStream = new ReadableStream({
    pull(controller) {
      controller.error(new Error('stream read failed'));
    },
  });
  const readErrorRes = await harness.POST(
    new Request('http://localhost/api/conversations/conv-1/reply-suggestions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: failingStream,
      duplex: 'half',
    }),
    { params: Promise.resolve({ id: 'conv-1' }) },
  );
  assert.equal(readErrorRes.status, 400);
  assert.deepEqual(await readErrorRes.json(), { error: 'Invalid JSON body' });

  // 3. 非法 JSON 文本 -> 400 Invalid JSON body
  const malformedJsonRes = await harness.POST(
    new Request('http://localhost/api/conversations/conv-1/reply-suggestions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    }),
    { params: Promise.resolve({ id: 'conv-1' }) },
  );
  assert.equal(malformedJsonRes.status, 400);
  assert.deepEqual(await malformedJsonRes.json(), { error: 'Invalid JSON body' });

  // 4. Schema 校验失败（空 message_id 与越界 client_utc_offset_minutes）-> 400 + fieldErrors
  const invalidSchemaRes = await harness.POST(
    new Request('http://localhost/api/conversations/conv-1/reply-suggestions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message_id: '',
        client_utc_offset_minutes: 1500,
      }),
    }),
    { params: Promise.resolve({ id: 'conv-1' }) },
  );
  assert.equal(invalidSchemaRes.status, 400);
  const invalidSchemaBody = await invalidSchemaRes.json();
  assert.equal(invalidSchemaBody.error, 'Invalid request body');
  assert.ok(invalidSchemaBody.fieldErrors.message_id);
  assert.ok(invalidSchemaBody.fieldErrors.client_utc_offset_minutes);

  assert.equal(harness.calls.length, 0);
  assert.equal(harness.logs.length, 0);
});

test('reply-suggestions 路由返回 200 并正确透传默认空体与 timeContext/messageId/signal', async t => {
  const expectedResult = {
    messageId: 'latest-a',
    suggestions: ['去灯塔看看日落吧', '先在海边吹会儿风'],
    updatedAt: '2026-06-06T12:00:00.000Z',
  };
  const harness = createReplySuggestionsRouteHarness(t);
  harness.setNextResult(expectedResult);

  // 1. 空请求体默认 {}，timeContext 与 messageId 均为 undefined
  const emptyReq = new Request('http://localhost/api/conversations/conv-empty/reply-suggestions', {
    method: 'POST',
  });
  const emptyRes = await harness.POST(emptyReq, { params: Promise.resolve({ id: 'conv-empty' }) });
  assert.equal(emptyRes.status, 200);
  assert.deepEqual(await emptyRes.json(), expectedResult);
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.calls[0].id, 'conv-empty');
  assert.equal(harness.calls[0].settings, harness.settings);
  assert.equal(harness.calls[0].options.messageId, undefined);
  assert.equal(harness.calls[0].options.timeContext, undefined);
  assert.equal(harness.calls[0].options.signal, emptyReq.signal);

  // 2. 完整参数透传 messageId、timeContext 与 request.signal
  const fullController = new AbortController();
  const fullReq = new Request('http://localhost/api/conversations/conv-full/reply-suggestions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: fullController.signal,
    body: JSON.stringify({
      message_id: 'msg-42',
      client_now_iso: '2026-06-06T20:30:00+08:00',
      client_timezone: 'Asia/Shanghai',
      client_utc_offset_minutes: 480,
    }),
  });
  const fullRes = await harness.POST(fullReq, { params: Promise.resolve({ id: 'conv-full' }) });
  assert.equal(fullRes.status, 200);
  assert.deepEqual(await fullRes.json(), expectedResult);
  assert.equal(harness.calls.length, 2);
  assert.equal(harness.calls[1].id, 'conv-full');
  assert.equal(harness.calls[1].options.messageId, 'msg-42');
  assert.equal(harness.calls[1].options.signal, fullReq.signal);
  assert.deepEqual(harness.calls[1].options.timeContext, {
    clientNowIso: '2026-06-06T20:30:00+08:00',
    timeZone: 'Asia/Shanghai',
    utcOffsetMinutes: 480,
  });

  // 3. 仅传 client_timezone 时同样构造 timeContext
  const tzOnlyReq = new Request('http://localhost/api/conversations/conv-tz/reply-suggestions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_timezone: 'UTC',
    }),
  });
  const tzOnlyRes = await harness.POST(tzOnlyReq, { params: Promise.resolve({ id: 'conv-tz' }) });
  assert.equal(tzOnlyRes.status, 200);
  assert.deepEqual(harness.calls[2].options.timeContext, {
    clientNowIso: undefined,
    timeZone: 'UTC',
    utcOffsetMinutes: undefined,
  });
  assert.equal(harness.logs.length, 0);
});

test('reply-suggestions 路由区分 4xx/5xx RefreshError 日志并正确返回 499 中止状态', async t => {
  const harness = createReplySuggestionsRouteHarness(t);

  // 1. 4xx ReplySuggestionRefreshError -> 透传状态码且不记录 chat.reply_suggestions.failed
  harness.setNextError(new ReplySuggestionRefreshError(404, 'Conversation not found'));
  const notFoundRes = await harness.POST(
    new Request('http://localhost/api/conversations/conv-404/reply-suggestions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-request-id': 'req-404' },
      body: JSON.stringify({ message_id: 'latest-a' }),
    }),
    { params: Promise.resolve({ id: 'conv-404' }) },
  );
  assert.equal(notFoundRes.status, 404);
  assert.deepEqual(await notFoundRes.json(), { error: 'Conversation not found' });
  assert.equal(
    harness.logs.filter(entry => entry.event === 'chat.reply_suggestions.failed').length,
    0,
  );

  // 2. 5xx ReplySuggestionRefreshError（带 cause 模型元数据）-> 透传 5xx 并记录结构化错误日志
  const upstreamCause = withLlmRequestModel(
    new UpstreamApiError(503, 'API error 503: upstream unavailable'),
    'bg-refresh-model',
  );
  harness.setNextError(
    new ReplySuggestionRefreshError(503, 'Refresh service unavailable', { cause: upstreamCause }),
  );
  const serverErrRes = await harness.POST(
    new Request('http://localhost/api/conversations/conv-503/reply-suggestions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-request-id': 'req-503' },
      body: JSON.stringify({ message_id: 'msg-503' }),
    }),
    { params: Promise.resolve({ id: 'conv-503' }) },
  );
  assert.equal(serverErrRes.status, 503);
  assert.deepEqual(await serverErrRes.json(), { error: 'Refresh service unavailable' });
  const serverErrLog = harness.logs.find(entry => entry.fields.requestId === 'req-503');
  assert.equal(serverErrLog?.level, 'error');
  assert.equal(serverErrLog?.event, 'chat.reply_suggestions.failed');
  assert.equal(serverErrLog?.fields.conversationId, 'conv-503');
  assert.equal(serverErrLog?.fields.messageId, 'msg-503');
  assert.equal(serverErrLog?.fields.model, 'bg-refresh-model');
  assert.equal(serverErrLog?.fields.operation, 'refresh');
  assert.equal(serverErrLog?.fields.status, 'failed');
  assert.equal(serverErrLog?.fields.httpStatus, 503);

  // 3. 5xx ReplySuggestionRefreshError（无 cause 且无 x-request-id）-> 回退记录自身错误
  harness.setNextError(new ReplySuggestionRefreshError(500, 'Internal refresh failure'));
  const plain500Res = await harness.POST(
    new Request('http://localhost/api/conversations/conv-500/reply-suggestions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message_id: 'msg-500' }),
    }),
    { params: Promise.resolve({ id: 'conv-500' }) },
  );
  assert.equal(plain500Res.status, 500);
  assert.deepEqual(await plain500Res.json(), { error: 'Internal refresh failure' });
  const plain500Log = harness.logs.find(entry => entry.fields.conversationId === 'conv-500');
  assert.equal(plain500Log?.level, 'error');
  assert.equal(plain500Log?.event, 'chat.reply_suggestions.failed');
  assert.equal(plain500Log?.fields.requestId, undefined);
  assert.equal(plain500Log?.fields.operation, 'refresh');
  assert.equal(plain500Log?.fields.status, 'failed');

  const logCountBeforeAborts = harness.logs.length;

  // 4. AbortController 已中止 -> 499 Request aborted 且不记错误日志
  const abortController = new AbortController();
  harness.setRefresh(async () => {
    abortController.abort();
    throw new Error('client disconnected');
  });
  const signalAbortRes = await harness.POST(
    new Request('http://localhost/api/conversations/conv-abort-signal/reply-suggestions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-request-id': 'req-abort-signal' },
      signal: abortController.signal,
      body: JSON.stringify({ message_id: 'latest-a' }),
    }),
    { params: Promise.resolve({ id: 'conv-abort-signal' }) },
  );
  assert.equal(signalAbortRes.status, 499);
  assert.deepEqual(await signalAbortRes.json(), { error: 'Request aborted' });
  assert.equal(harness.logs.length, logCountBeforeAborts);

  // 5. 未触发 request.signal.aborted 但抛出 AbortError -> 499 Request aborted 且不记错误日志
  const abortError = new Error('Operation aborted');
  abortError.name = 'AbortError';
  harness.setNextError(abortError);
  const errorAbortRes = await harness.POST(
    new Request('http://localhost/api/conversations/conv-abort-err/reply-suggestions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-request-id': 'req-abort-err' },
      body: JSON.stringify({ message_id: 'latest-a' }),
    }),
    { params: Promise.resolve({ id: 'conv-abort-err' }) },
  );
  assert.equal(errorAbortRes.status, 499);
  assert.deepEqual(await errorAbortRes.json(), { error: 'Request aborted' });
  assert.equal(harness.logs.length, logCountBeforeAborts);
});
