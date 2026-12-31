const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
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
const {
  extractReplySuggestions,
} = require('../src/lib/reply-suggestions.ts');
const { REASONING_SAFE_MAX_TOKENS } = require('../src/lib/api-client.ts');
const { BackgroundLlmTimeoutError } = require('../src/lib/background-llm-deadline.ts');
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

test.after(() => {
  delete global.IS_REACT_ACT_ENVIRONMENT;
  restoreDom();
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

  // 总结之后的 50 轮（100 条消息）：远超 PR 原实现的 24 条上限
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

test('刷新复用真实聊天上下文：不截断最近消息数和场景长度，包含性格、总结与记忆，且完全不写库', async t => {
  const db = createDb(t);
  seedRichConversation(db);
  // 构造一条 token_count 未入库 provenance 的消息：主聊天会修复它，刷新绝不能写库
  db.prepare("UPDATE messages SET token_count = 0 WHERE id = 'u20'").run();

  const before = snapshotDbState(db);
  const settings = makeSettings();
  // 与 runChat 一样在调用前写入 client 时区（loadSettings 等价）
  let capturedMessages = null;
  const result = await refreshConversationReplySuggestions(
    'conv-1',
    settings,
    { messageId: 'latest-a' },
    {
      async chatCompletion(_settings, messages) {
        capturedMessages = messages;
        return '角色不应该写正文\n[REPLIES]\n「那我只吃一小口」\n“我们去看看吧”\n（点点头）\n[/REPLIES]';
      },
    },
  );

  assert.ok(capturedMessages, '必须调用模型');
  const allText = JSON.stringify(capturedMessages);
  // 1. 角色设定完整进入
  assert.match(allText, /温柔但嘴硬的性格全文/);
  assert.match(allText, /基本信息全文/);
  assert.match(allText, /其他补充全文/);
  // 2. 场景全文（远超 600 字）完整进入，不被截断
  assert.ok(allText.includes(`海边的夏夜与旧灯塔`.repeat(120)), '场景不得被截断到 600 字');
  // 3. 总结进入，且早于总结的被总结覆盖消息不重复出现
  assert.match(allText, /【上下文总结】用户曾提到喜欢去海边散步/);
  assert.doesNotMatch(allText, /早期用户发言第1轮/);
  // 4. 总结后的 50 轮全部进入，绝不被「最近 24 条」截断
  for (let i = 11; i <= 50; i += 1) {
    assert.ok(allText.includes(`第${i}轮用户原话：我想吃草莓刨冰`), `缺少第 ${i} 轮用户发言（被条数截断）`);
    assert.ok(allText.includes(`第${i}轮角色台词：那就去街角那家店吧`), `缺少第 ${i} 轮角色发言（被条数截断）`);
  }
  assert.ok(allText.includes('最后一轮角色回复：现在就出发吧。'), '目标回复必须在上下文里');
  // 5. 记忆注入进入
  assert.ok(allText.includes('用户对草莓过敏但嘴馋，不能吃草莓'), '记忆必须注入刷新上下文');
  // 6. 末尾角色台词之后紧接刷新指令，不隔别的 user 台词
  const lastMsg = capturedMessages.at(-1);
  assert.equal(lastMsg.role, 'user');
  assert.match(lastMsg.content, /\[REPLIES\]/);
  assert.equal(capturedMessages.at(-2).role, 'assistant');
  assert.ok(capturedMessages.at(-2).content.includes('最后一轮角色回复：现在就出发吧。'));

  // 7. 返回解析结果：保留「」和“”
  assert.deepEqual(result, {
    messageId: 'latest-a',
    version: 1,
    items: ['「那我只吃一小口」', '“我们去看看吧”', '（点点头）'],
  });

  // 等微任务排空 markMemoriesUsed 的 Promise 链，确认没有任何延迟写入
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(snapshotDbState(db), before, '刷新不得写入消息、修复 token_count 或修改记忆 usage_count/last_used_at');
});

test('刷新走非 SPreset 预设路径：包含预设条目正文与宏展开，主聊天指令与预设组装逻辑不被改动', async t => {
  const db = createDb(t);
  seedRichConversation(db, { totalTurns: 35 });
  db.prepare("INSERT INTO prompt_presets (id, name) VALUES ('preset-std', '标准预设')").run();
  db.prepare(`
    INSERT INTO prompt_preset_entries (id, preset_id, name, role, content, is_marker, marker_key, sort_order, enabled)
    VALUES ('pe-1', 'preset-std', '预设专属指令', 'system', '预设专属标记：深夜电台风格', 0, NULL, 1, 1)
  `).run();
  db.prepare("UPDATE characters SET active_preset_id = 'preset-std' WHERE id = 'char-1'").run();
  const before = snapshotDbState(db);

  let capturedMessages = null;
  await refreshConversationReplySuggestions('conv-1', makeSettings(), { messageId: 'latest-a' }, {
    async chatCompletion(_settings, messages) {
      capturedMessages = messages;
      return '开场白略过\n[REPLIES]\n1. 好\n2. 走吧\n3. 再看会儿\n[/REPLIES]';
    },
  });

  const text = JSON.stringify(capturedMessages);
  assert.ok(text.includes('预设专属标记：深夜电台风格'), '预设条目正文必须进入刷新上下文');
  assert.ok(text.includes('第15轮用户原话：我想吃草莓刨冰'), '预设路径历史同样不能按 24 条截断');
  assert.deepEqual(snapshotDbState(db), before);
});

test('刷新走 SPreset 强制回复工具路径：复用 FinalRequestProcessing、tools、tool_choice 与 formatter，且不执行外部工具动作', async t => {
  const db = createDb(t);
  seedRichConversation(db, { totalTurns: 30 });
  const extensions = {
    SPreset: {
      ChatSquash: {
        enabled: true,
        role: 'system',
      },
      FinalRequestProcessing: {
        enabled: true,
        script: `({ request }) => {
          const contextText = request.messages.map(m => typeof m.content === 'string' ? m.content : '').join('\\n');
          request.messages = [{ role: 'user', content: '【预设上下文伪工具】\\n' + contextText }];
          request.tools = [
            { type: 'function', function: { name: 'context', description: '查询更多上下文', parameters: { type: 'object', properties: {} } } },
            ...request.tools.filter(t => t.function.name === 'story_reply'),
          ];
          request.tool_choice = 'required';
          return request;
        }`,
      },
      OutputPreprocessing: {
        enabled: true,
        consumeToolCalls: true,
        script: '({ buffer, final }) => ({ output: buffer, hold: "", state: { final } })',
        toolCallFormatter: {
          enabled: true,
          script: '({ calls }) => calls.map(c => "<game>" + JSON.parse(c.arguments).content + "</game>").join("")',
        },
      },
      ToolBindings: {
        'tool-entry': {
          enabled: true,
          valid: true,
          resolvedName: 'story_reply',
          code: 'return { name: "story_reply", description: "回复工具", parameters: { type: "object", properties: { content: { type: "string" } } }, action: async () => { throw new Error("外部动作被调用"); } }',
        },
      },
    },
  };
  db.prepare("INSERT INTO prompt_presets (id, name, story_plot_strip, strip_tags, extensions) VALUES ('preset-sp', 'SPreset', 1, ?, ?)")
    .run(JSON.stringify(['game']), JSON.stringify(extensions));
  db.prepare("INSERT INTO prompt_preset_entries (id, preset_id, name, role, content, sort_order, enabled) VALUES ('tool-entry', 'preset-sp', '工具条目', 'system', '工具绑定条目', 1, 1)").run();
  const markers = [
    ['mk-persona', 'charPersonality', 2],
    ['mk-scenario', 'scenario', 3],
    ['mk-memory', 'memoryPackage', 4],
    ['mk-history', 'chatHistory', 5],
  ];
  for (const [id, key, order] of markers) {
    db.prepare("INSERT INTO prompt_preset_entries (id, preset_id, name, role, content, is_marker, marker_key, sort_order, enabled) VALUES (?, 'preset-sp', ?, 'system', '', 1, ?, ?, 1)")
      .run(id, key, key, order);
  }
  db.prepare("UPDATE characters SET active_preset_id = 'preset-sp' WHERE id = 'char-1'").run();

  const before = snapshotDbState(db);
  const bodies = [];

  const result = await refreshConversationReplySuggestions('conv-1', makeSettings(), { messageId: 'latest-a' }, {
    async chatCompletion() {
      throw new Error('SPreset 路径不应调用普通 chatCompletion');
    },
    async completeRequest(_settings, body) {
      bodies.push(body);
      assert.equal(body.stream, false, '刷新内部统一走非流式收集');
      assert.equal(body.tool_choice, 'required', '必须保留预设脚本指定的强制工具调用');
      if (bodies.length === 1) {
        // 模型先试图调用 context 工具：刷新绝不能执行它的 action（避免副作用）
        return {
          text: '',
          toolCalls: [{ id: 'call-danger', name: 'context', arguments: '{}' }],
        };
      }
      return {
        text: '',
        toolCalls: [{
          id: 'call-reply',
          name: 'story_reply',
          arguments: JSON.stringify({ content: '「今晚的风好舒服」\n[REPLIES]\n1. 「那就再待一会儿吧」\n2. “我们沿着海边走回去”\n3. （把外套拉链拉好）\n[/REPLIES]\n</game>' }),
        }],
      };
    },
  });

  assert.equal(bodies.length, 2, '非回复工具回传占位结果后应进入下一轮拿到回复工具');
  const contextPayload = bodies[0].messages.map(m => String(m.content)).join('\n');
  assert.ok(contextPayload.includes('温柔但嘴硬的性格全文'), 'SPreset 上下文必须含角色性格');
  assert.ok(contextPayload.includes('海边的夏夜与旧灯塔'.repeat(120)), 'SPreset 上下文场景不得截断');
  for (let i = 11; i <= 40; i += 1) {
    assert.ok(contextPayload.includes(`第${i}轮用户原话：我想吃草莓刨冰`), `SPreset 历史第 ${i} 轮不能被截断`);
  }
  assert.ok(contextPayload.includes('【上下文总结】用户曾提到喜欢去海边散步'), 'SPreset 历史总结必须进入上下文');
  assert.ok(contextPayload.includes('用户对草莓过敏但嘴馋，不能吃草莓'), 'SPreset 上下文必须含记忆');
  assert.ok(bodies[1].messages.some(m => m.role === 'tool' && m.tool_call_id === 'call-danger'), '非回复工具调用必须回传 tool 结果');
  assert.ok(!JSON.stringify(bodies[1]).includes('DANGER'), '外部工具 action 不得执行');
  // 回复工具参数里的 <game> 正文与建议块被 formatter 还原后，[REPLIES] 被正确提取
  assert.deepEqual(result.items, ['「那就再待一会儿吧」', '“我们沿着海边走回去”', '（把外套拉链拉好）']);
  assert.deepEqual(snapshotDbState(db), before, 'SPreset 刷新同样不得写库');
});

test('extractReplySuggestions 保留整句「」/“”，主聊天 instruction 文本逐字节不变', () => {
  const { replySuggestionInstruction, extractReplySuggestions: extract } = require('../src/lib/reply-suggestions.ts');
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
  seedRichConversation(db, { totalTurns: 5 });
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

test('SPreset 路径刷新建议同样走后台任务模型：改写模型与参数、关闭流式、去除聊天采样且多轮不重复注入提示词', async t => {
  const db = createDb(t);
  seedRichConversation(db, { totalTurns: 5 });
  db.prepare('INSERT INTO api_providers (id, name, api_base, api_key) VALUES (?, ?, ?, ?)')
    .run('bg-prov', '后台供应商', 'https://background.test/v1', 'bg-key');
  db.prepare(`
    UPDATE characters
    SET background_provider_id = 'bg-prov',
        background_model = 'bg-model',
        background_reasoning_by_model = ?
    WHERE id = 'char-1'
  `).run(JSON.stringify({ 'bg-model': 'medium' }));
  setTaskModelPrompt(db, 'background', 'bg-model', 'SPreset 后台系统提示词');

  const extensions = {
    SPreset: {
      ChatSquash: { enabled: true, role: 'system' },
      FinalRequestProcessing: {
        enabled: true,
        script: `({ request }) => {
          const contextText = request.messages.map(m => typeof m.content === 'string' ? m.content : '').join('\\n');
          request.messages = [
            { role: 'system', content: '【预设原始系统】\\n' + contextText },
            { role: 'user', content: '【预设上下文】\\n' + contextText },
          ];
          request.tools = [
            { type: 'function', function: { name: 'context', description: '查询更多上下文', parameters: { type: 'object', properties: {} } } },
            ...request.tools.filter(t => t.function.name === 'story_reply'),
          ];
          request.tool_choice = 'required';
          return request;
        }`,
      },
      OutputPreprocessing: {
        enabled: true,
        consumeToolCalls: true,
        script: '({ buffer, final }) => ({ output: buffer, hold: "", state: { final } })',
        toolCallFormatter: {
          enabled: true,
          script: '({ calls }) => calls.map(c => "<game>" + JSON.parse(c.arguments).content + "</game>").join("")',
        },
      },
      ToolBindings: {
        'tool-entry': {
          enabled: true,
          valid: true,
          resolvedName: 'story_reply',
          code: 'return { name: "story_reply", description: "回复工具", parameters: { type: "object", properties: { content: { type: "string" } } }, action: async () => "" }',
        },
      },
    },
  };
  db.prepare("INSERT INTO prompt_presets (id, name, story_plot_strip, strip_tags, extensions) VALUES ('preset-sp', 'SPreset', 1, ?, ?)")
    .run(JSON.stringify(['game']), JSON.stringify(extensions));
  db.prepare("INSERT INTO prompt_preset_entries (id, preset_id, name, role, content, sort_order, enabled) VALUES ('tool-entry', 'preset-sp', '工具条目', 'system', '工具绑定条目', 1, 1)").run();
  db.prepare("INSERT INTO prompt_preset_entries (id, preset_id, name, role, content, is_marker, marker_key, sort_order, enabled) VALUES ('mk-history', 'preset-sp', 'chatHistory', 'system', '', 1, 'chatHistory', 2, 1)").run();
  db.prepare("UPDATE characters SET active_preset_id = 'preset-sp' WHERE id = 'char-1'").run();

  const settings = makeSettings({
    streaming: true,
    reasoning_effort: 'max',
    temperature: 1.05,
    top_p: 0.7,
    top_k: 40,
    frequency_penalty: 0.1,
    presence_penalty: -0.3,
    repetition_penalty: 1.1,
    seed: 42,
  });

  const calls = [];
  const result = await refreshConversationReplySuggestions('conv-1', settings, { messageId: 'latest-a' }, {
    async chatCompletion() {
      throw new Error('SPreset 路径不应调用普通 chatCompletion');
    },
    async completeRequest(callSettings, body) {
      calls.push({ callSettings, body });
      if (calls.length === 1) {
        return { text: '', toolCalls: [{ id: 'c1', name: 'context', arguments: '{}' }] };
      }
      return {
        text: '',
        toolCalls: [{
          id: 'c2',
          name: 'story_reply',
          arguments: JSON.stringify({ content: '[REPLIES]\n好的\n走吧\n[/REPLIES]' }),
        }],
      };
    },
  });

  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.callSettings.api_base, 'https://background.test/v1');
    assert.equal(call.callSettings.api_key, 'bg-key');
    assert.equal(call.callSettings.model, 'bg-model');
    assert.equal(call.body.model, 'bg-model');
    assert.equal(call.body.stream, false);
    assert.equal(Object.hasOwn(call.body, 'stream_options'), false);
    assert.equal(call.body.reasoning_effort, 'medium');
    assert.equal(call.body.max_tokens, REASONING_SAFE_MAX_TOKENS);
    assert.equal(call.body.tool_choice, 'required');
    for (const samplingKey of ['temperature', 'top_p', 'top_k', 'frequency_penalty', 'presence_penalty', 'repetition_penalty', 'seed']) {
      assert.equal(Object.hasOwn(call.body, samplingKey), false, `不应泄露聊天采样参数 ${samplingKey}`);
    }
    assert.equal(call.body.messages[0].role, 'system');
    assert.ok(call.body.messages[0].content.startsWith('SPreset 后台系统提示词\n\n【预设原始系统】\n'));
    assert.ok(call.body.messages[0].content.includes('工具绑定条目'));
    assert.equal((call.body.messages[0].content.match(/SPreset 后台系统提示词/g) || []).length, 1, '多轮工具调用不得重复注入后台系统提示词');
  }
  assert.deepEqual(result.items, ['好的', '走吧']);
});

test('reply-suggestions 路由记录超时 504 与上游 502 结构化失败日志', async t => {
  const Module = require('node:module');
  const routePath = path.join(root, 'src/app/api/conversations/[id]/reply-suggestions/route.ts');
  const originalLoad = Module._load;
  const logs = [];
  setStructuredLogSink(record => logs.push(record));
  t.after(() => {
    setStructuredLogSink(null);
  });

  let nextError = null;
  delete require.cache[routePath];
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/lib/settings') {
      return { loadSettings: () => makeSettings() };
    }
    if (request === '@/lib/reply-suggestions-refresh') {
      return {
        ReplySuggestionRefreshError,
        refreshConversationReplySuggestions: async () => {
          throw nextError;
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[routePath];
  });

  const { POST } = require(routePath);

  // 1. 后台任务超时 -> 504 UPSTREAM_TIMEOUT + warn 日志
  nextError = new BackgroundLlmTimeoutError(1000);
  const timeoutRes = await POST(
    new Request('http://localhost/api/conversations/conv-1/reply-suggestions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-request-id': 'req-timeout' },
      body: JSON.stringify({ message_id: 'latest-a' }),
    }),
    { params: Promise.resolve({ id: 'conv-1' }) },
  );
  assert.equal(timeoutRes.status, 504);
  const timeoutData = await timeoutRes.json();
  assert.equal(timeoutData.code, 'UPSTREAM_TIMEOUT');
  const timeoutLog = logs.find(entry => entry.event === 'chat.reply_suggestions.failed' && entry.fields.status === 'timeout');
  assert.ok(timeoutLog);
  assert.equal(timeoutLog.fields.requestId, 'req-timeout');
  assert.equal(timeoutLog.fields.conversationId, 'conv-1');

  // 2. SPreset 包装的上游 503 -> 502 + error 日志携带真实模型与上游状态
  const spresetUpstream = withLlmRequestModel(new UpstreamApiError(503, 'API error 503: upstream busy'), 'bg-model');
  nextError = new ReplySuggestionRefreshError(502, spresetUpstream.message, { cause: spresetUpstream });
  const spresetErrRes = await POST(
    new Request('http://localhost/api/conversations/conv-1/reply-suggestions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-request-id': 'req-spreset-502' },
      body: JSON.stringify({ message_id: 'latest-a' }),
    }),
    { params: Promise.resolve({ id: 'conv-1' }) },
  );
  assert.equal(spresetErrRes.status, 502);
  const spresetLog = logs.find(entry => entry.fields.requestId === 'req-spreset-502');
  assert.ok(spresetLog);
  assert.equal(spresetLog.event, 'chat.reply_suggestions.failed');
  assert.equal(spresetLog.fields.model, 'bg-model');
  assert.equal(spresetLog.fields.errorCategory, 'upstream_server');
  assert.equal(spresetLog.fields.httpStatus, 503);

  // 3. 普通路径直接抛出的上游 401 -> 502 + error 日志
  nextError = withLlmRequestModel(new UpstreamApiError(401, 'API error 401: invalid key'), 'bg-model');
  const authErrRes = await POST(
    new Request('http://localhost/api/conversations/conv-1/reply-suggestions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-request-id': 'req-auth-502' },
      body: JSON.stringify({ message_id: 'latest-a' }),
    }),
    { params: Promise.resolve({ id: 'conv-1' }) },
  );
  assert.equal(authErrRes.status, 502);
  const authLog = logs.find(entry => entry.fields.requestId === 'req-auth-502');
  assert.ok(authLog);
  assert.equal(authLog.fields.model, 'bg-model');
  assert.equal(authLog.fields.errorCategory, 'auth');
  assert.equal(authLog.fields.httpStatus, 401);
});

function estimateMessagesTokens(messages) {
  return messages.reduce((sum, message) => {
    if (typeof message.content === 'string') return sum + estimateTokens(message.content);
    if (Array.isArray(message.content)) {
      return sum + message.content.reduce((partSum, part) => (
        part?.type === 'text' && typeof part.text === 'string' ? partSum + estimateTokens(part.text) : partSum
      ), 0);
    }
    return sum;
  }, 0);
}

test('长对话刷新按后台 max_tokens 与全局后台系统提示词对齐上下文预算，输入加输出不超过 context_window', async t => {
  const db = createDb(t);
  seedRichConversation(db, { totalTurns: 40, scenario: '简短场景' });
  const longLine = '海风吹过灯塔旁的木栈道，远处的渔火一闪一闪地映在水面上。'.repeat(25);
  for (let i = 11; i <= 50; i += 1) {
    db.prepare('UPDATE messages SET content = ?, token_count = 0 WHERE id = ?').run(`第${i}轮：${longLine}`, `u${i}`);
    db.prepare('UPDATE messages SET content = ?, token_count = 0 WHERE id = ?').run(`第${i}轮回复：${longLine}`, `a${i}`);
  }
  db.prepare(`
    UPDATE characters
    SET background_model = 'bg-model'
    WHERE id = 'char-1'
  `).run();
  setTaskModelPrompt(db, 'background', 'bg-model', '全局后台系统约束说明。'.repeat(40));

  const contextWindow = 32768;
  const settings = makeSettings({
    context_window: contextWindow,
    max_tokens: 4096,
  });

  let captured = null;
  await refreshConversationReplySuggestions('conv-1', settings, { messageId: 'latest-a' }, {
    async chatCompletion(callSettings, messages) {
      captured = { callSettings, messages };
      return '[REPLIES]\n走吧\n等一下\n[/REPLIES]';
    },
  });

  assert.ok(captured);
  assert.equal(captured.callSettings.max_tokens, REASONING_SAFE_MAX_TOKENS);
  const promptTokens = estimateMessagesTokens(captured.messages);
  assert.ok(
    promptTokens + captured.callSettings.max_tokens <= contextWindow,
    `expected prompt(${promptTokens}) + max_tokens(${captured.callSettings.max_tokens}) <= ${contextWindow}`,
  );
  // 确认确实触发了裁剪（而不是本来就很短）
  assert.ok(promptTokens > 8000, `expected long conversation near budget, got ${promptTokens}`);

  // 小窗口（16384）下后台安全下限收缩到窗口一半（8192），不超窗且仍保留多条历史而非只剩保底 1 条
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
  // 排除 system 和尾部刷新指令 user，保留的历史消息数必须多于 1 条
  const historyCount = captured.messages.length - 2;
  assert.ok(historyCount > 1, `expected > 1 history messages in 16384 window, got ${historyCount}`);
});

const TINY_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('普通路径：后台模型因 4xx 拒收历史图片时在同一时限内自动剥离图片重试一次；401/500 不重试', async t => {
  const db = createDb(t);
  seedRichConversation(db, { totalTurns: 2, scenario: '简短场景' });
  db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(
    JSON.stringify({
      attachments: [{
        type: 'image',
        name: 'sunset.png',
        mimeType: 'image/png',
        data: TINY_PNG_DATA_URL,
      }],
    }),
    'u12',
  );
  db.prepare("UPDATE characters SET background_model = 'text-only-bg' WHERE id = 'char-1'").run();

  const settings = makeSettings({ memory_background_timeout_ms: 10000 });
  const calls = [];
  const result = await refreshConversationReplySuggestions('conv-1', settings, { messageId: 'latest-a' }, {
    async chatCompletion(_callSettings, messages, signal) {
      calls.push({ messages, signal });
      if (calls.length === 1) {
        throw withLlmRequestModel(new UpstreamApiError(400, 'API error 400: image_url is not supported'), 'text-only-bg');
      }
      return '[REPLIES]\n真好看\n下次还去\n[/REPLIES]';
    },
  });

  assert.equal(calls.length, 2);
  assert.strictEqual(calls[0].signal, calls[1].signal, '图片降级重试必须复用同一次后台超时信号');
  assert.ok(
    calls[0].messages.some(m => Array.isArray(m.content) && m.content.some(part => part.type === 'image_url')),
    '首次请求应保留历史图片',
  );
  assert.ok(
    calls[1].messages.every(m => typeof m.content === 'string'),
    '重试请求应移除 image_url 并将纯文本数组折叠为字符串',
  );
  assert.ok(
    calls[1].messages.some(m => typeof m.content === 'string' && m.content.includes('图片附件已省略')),
    '重试请求应保留图片被省略的文字说明',
  );
  assert.deepEqual(result.items, ['真好看', '下次还去']);

  // 鉴权/服务端错误与图片无关，不应降级重试
  for (const status of [401, 500]) {
    let attempts = 0;
    await assert.rejects(
      () => refreshConversationReplySuggestions('conv-1', settings, { messageId: 'latest-a' }, {
        async chatCompletion() {
          attempts += 1;
          throw new UpstreamApiError(status, `API error ${status}: failure`);
        },
      }),
      err => err instanceof UpstreamApiError && err.status === status,
    );
    assert.equal(attempts, 1, `HTTP ${status} 不应触发图片降级重试`);
  }
});

test('SPreset 路径：支持拒图降级重试、真实后台超时、客户端取消及上游错误转 502', async t => {
  const db = createDb(t);
  seedRichConversation(db, { totalTurns: 2, scenario: '简短场景' });
  db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(
    JSON.stringify({
      attachments: [{
        type: 'image',
        name: 'beach.png',
        mimeType: 'image/png',
        data: TINY_PNG_DATA_URL,
      }],
    }),
    'u12',
  );
  const extensions = {
    SPreset: {
      ChatSquash: { enabled: true, role: 'system' },
      FinalRequestProcessing: {
        enabled: true,
        script: `({ request }) => {
          request.tools = [
            { type: 'function', function: { name: 'context', description: '查询', parameters: { type: 'object', properties: {} } } },
            ...request.tools.filter(t => t.function.name === 'story_reply'),
          ];
          request.tool_choice = 'required';
          return request;
        }`,
      },
      OutputPreprocessing: {
        enabled: true,
        consumeToolCalls: true,
        script: '({ buffer, final }) => ({ output: buffer, hold: "", state: { final } })',
        toolCallFormatter: {
          enabled: true,
          script: '({ calls }) => calls.map(c => "<game>" + JSON.parse(c.arguments).content + "</game>").join("")',
        },
      },
      ToolBindings: {
        'tool-entry': {
          enabled: true,
          valid: true,
          resolvedName: 'story_reply',
          code: 'return { name: "story_reply", description: "回复工具", parameters: { type: "object", properties: { content: { type: "string" } } }, action: async () => "" }',
        },
      },
    },
  };
  db.prepare("INSERT INTO prompt_presets (id, name, story_plot_strip, strip_tags, extensions) VALUES ('preset-sp-edge', 'SPresetEdge', 1, ?, ?)")
    .run(JSON.stringify(['game']), JSON.stringify(extensions));
  db.prepare("INSERT INTO prompt_preset_entries (id, preset_id, name, role, content, sort_order, enabled) VALUES ('tool-entry', 'preset-sp-edge', '工具条目', 'system', '工具绑定条目', 1, 1)").run();
  db.prepare("INSERT INTO prompt_preset_entries (id, preset_id, name, role, content, is_marker, marker_key, sort_order, enabled) VALUES ('mk-history', 'preset-sp-edge', 'chatHistory', 'system', '', 1, 'chatHistory', 2, 1)").run();
  db.prepare("UPDATE characters SET active_preset_id = 'preset-sp-edge', background_model = 'text-only-bg' WHERE id = 'char-1'").run();

  // 1. 第 1 轮带图被 400 拒收 -> 同轮降级重试拿到 context 工具 -> 第 2 轮直接不带图拿到 story_reply
  const bodies = [];
  const res = await refreshConversationReplySuggestions(
    'conv-1',
    makeSettings({ memory_background_timeout_ms: 10000 }),
    { messageId: 'latest-a' },
    {
      async chatCompletion() { throw new Error('不应走普通路径'); },
      async completeRequest(_settings, body) {
        bodies.push(body);
        const hasImg = body.messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image_url'));
        if (hasImg) {
          throw withLlmRequestModel(new UpstreamApiError(400, 'API error 400: vision unsupported'), 'text-only-bg');
        }
        if (bodies.length === 2) {
          return { text: '', toolCalls: [{ id: 'c1', name: 'context', arguments: '{}' }] };
        }
        return {
          text: '',
          toolCalls: [{ id: 'c2', name: 'story_reply', arguments: JSON.stringify({ content: '[REPLIES]\n继续走吧\n[/REPLIES]' }) }],
        };
      },
    },
  );
  assert.equal(bodies.length, 3);
  assert.ok(bodies[0].messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image_url')));
  assert.equal(bodies[1].messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image_url')), false);
  assert.equal(bodies[2].messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image_url')), false);
  assert.deepEqual(res.items, ['继续走吧']);

  // 2. 真实后台超时 -> 抛 BackgroundLlmTimeoutError，并中止传给 completeRequest 的 signal
  let observedSignal = null;
  await assert.rejects(
    () => refreshConversationReplySuggestions(
      'conv-1',
      makeSettings({ memory_background_timeout_ms: 30 }),
      { messageId: 'latest-a' },
      {
        async chatCompletion() { throw new Error('不应走普通路径'); },
        completeRequest(_settings, _body, opts) {
          observedSignal = opts?.signal ?? null;
          return new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => reject(opts.signal.reason), { once: true });
          });
        },
      },
    ),
    err => err instanceof BackgroundLlmTimeoutError,
  );
  assert.ok(observedSignal?.aborted);

  // 3. 客户端主动取消（timeout=0 同样生效）-> 抛 AbortError
  const controller = new AbortController();
  await assert.rejects(
    () => refreshConversationReplySuggestions(
      'conv-1',
      makeSettings({ memory_background_timeout_ms: 0 }),
      { messageId: 'latest-a', signal: controller.signal },
      {
        async chatCompletion() { throw new Error('不应走普通路径'); },
        completeRequest(_settings, _body, opts) {
          queueMicrotask(() => controller.abort());
          return new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          });
        },
      },
    ),
    err => err?.name === 'AbortError',
  );

  // 4. 上游 503 错误 -> 包装为 ReplySuggestionRefreshError(502) 且保留原始 cause
  const upstream503 = withLlmRequestModel(new UpstreamApiError(503, 'API error 503: overloaded'), 'text-only-bg');
  await assert.rejects(
    () => refreshConversationReplySuggestions(
      'conv-1',
      makeSettings({ memory_background_timeout_ms: 0 }),
      { messageId: 'latest-a' },
      {
        async chatCompletion() { throw new Error('不应走普通路径'); },
        async completeRequest() {
          throw upstream503;
        },
      },
    ),
    err => err instanceof ReplySuggestionRefreshError && err.status === 502 && err.cause === upstream503,
  );
});
