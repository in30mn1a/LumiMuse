/**
 * 统一宏管线单元测试：
 * 覆盖用户显示名回退、单次非递归注入安全、时区格式化、确定性 {{pick::...}}、
 * {{random::...}} / {{charInstruction}}、标准提示词、预设标记与 RONG 历史、
 * SPreset ChatSquash 前后缀以及预设导入无误报。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const dbMod = require('@/lib/db');
const { DEFAULT_SETTINGS } = require('@/types');
const {
  createStMacroState,
  findUnsupportedStMacros,
  renderCharacterGreeting,
  renderStMacros,
  resolveUserName,
} = require('@/lib/st-macros');
const { assembleChatPrompt, assemblePrompt } = require('@/lib/chat-prompt');
const presetLib = require('@/lib/prompt-presets');
const { importSillyTavernPreset } = require('@/lib/prompt-preset-import');
const { assemblePresetPrompt } = require('@/lib/prompt-preset-assembler');
const { applyChatSquash } = require('@/lib/spreset/request');
const { createPresetRuntime } = require('@/lib/spreset/runtime');
const { initializeSandbox } = require('@/lib/spreset/sandbox');

function makeCharacter(overrides = {}) {
  return {
    id: 'char-macro',
    name: '露米',
    avatar_url: null,
    basic_info: '{{char}} 是 {{user}} 的向导。',
    personality: '对 {{user}} 很温柔。',
    scenario: '{{weekday}} 的图书馆，{{user}} 刚推门进来。',
    greeting: '早安 {{user}}，我是 {{char}}（{{time}}）。',
    example_dialogue: '{{user}}: 你好\n{{char}}: 欢迎回来，{{user}}。',
    system_prompt: '你是 {{char}}，始终陪伴 {{user}}。',
    other_info: '注意称呼 {{user}}，今日日期 {{date}}。',
    image_tags: '',
    user_image_tags: '',
    active_preset_id: null,
    created_at: '2026-07-01T00:00:00.000Z',
    updated_at: '2026-07-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeMessage(seq, role, content, conversationId = 'conv-1') {
  return {
    id: `msg-${seq}`,
    conversation_id: conversationId,
    role,
    content,
    token_count: 1,
    created_at: `2026-07-01T00:00:${String(seq).padStart(2, '0')}Z`,
    metadata: {},
    seq,
  };
}

test('resolveUserName 在空白或未配置时回退为「用户」', () => {
  assert.equal(resolveUserName(undefined), '用户');
  assert.equal(resolveUserName(null), '用户');
  assert.equal(resolveUserName(''), '用户');
  assert.equal(resolveUserName('   \t\n '), '用户');
  assert.equal(resolveUserName('  阿明  '), '阿明');
});

test('renderStMacros 支持 time/date/weekday（按 client_timezone 与本地回退）', () => {
  const fixedNow = '2026-07-15T16:30:00.000Z'; // UTC 16:30 (Wed) -> Tokyo 2026-07-16 01:30 (Thursday), NY 2026-07-15 12:30 (Wednesday)
  const tokyo = renderStMacros('{{date}} {{time}} {{weekday}}', createStMacroState(), {
    now: fixedNow,
    timeZone: 'Asia/Tokyo',
  });
  assert.equal(tokyo.content, '2026-07-16 01:30 Thursday');

  const ny = renderStMacros('{{DATE}} {{TIME}} {{WEEKDAY}}', createStMacroState(), {
    now: fixedNow,
    timeZone: 'America/New_York',
  });
  assert.equal(ny.content, '2026-07-15 12:30 Wednesday');

  // 非法或空时区安全回退，不抛错且产出合法格式
  const fallback = renderStMacros('{{date}} {{time}} {{weekday}}', createStMacroState(), {
    now: fixedNow,
    timeZone: 'Invalid/Zone',
  });
  assert.match(fallback.content, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} (Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)$/);
});

test('renderStMacros 支持 random、确定性 pick 和 charInstruction，findUnsupportedStMacros 不再误报', () => {
  const r0 = renderStMacros('{{random::苹果::香蕉::樱桃}}', createStMacroState(), { random: () => 0.0 });
  const r2 = renderStMacros('{{random::苹果::香蕉::樱桃}}', createStMacroState(), { random: () => 0.99 });
  assert.equal(r0.content, '苹果');
  assert.equal(r2.content, '樱桃');

  // 嵌套宏在选中分支内正常求值
  const nested = renderStMacros('{{pick::你好 {{user}}::再见 {{char}}}}', createStMacroState(), {
    user: '星野',
    char: '露米',
    pickSeed: 'conv-1:slot-a',
  });
  assert.ok(nested.content === '你好 星野' || nested.content === '再见 露米');

  // 同一会话 + 同一槽位下多次求值必须完全一致，避免前缀缓存抖动
  const tpl = '{{pick::A::B::C::D::E::F::G::H}} / {{pick::1::2::3::4::5::6::7::8}}';
  const first = renderStMacros(tpl, createStMacroState(), { pickSeed: 'conv-stable:entry-1' }).content;
  const second = renderStMacros(tpl, createStMacroState(), { pickSeed: 'conv-stable:entry-1' }).content;
  assert.equal(first, second);

  // 不同会话种子可产生独立结果（遍历多组种子确认存在差异）
  const outputs = new Set();
  for (let i = 0; i < 20; i += 1) {
    outputs.add(renderStMacros(tpl, createStMacroState(), { pickSeed: `conv-${i}:entry-1` }).content);
  }
  assert.ok(outputs.size > 1, '不同会话的 pick 应独立分布');

  // charInstruction
  const inst = renderStMacros('指令：{{charInstruction}}', createStMacroState(), {
    charInstruction: '保持第一人称叙述。',
  });
  assert.equal(inst.content, '指令：保持第一人称叙述。');

  // findUnsupportedStMacros 识别全部新增宏，但仍拦截缺少参数的写法
  assert.deepEqual(
    findUnsupportedStMacros('{{time}}{{date}}{{weekday}}{{random::a::b}}{{pick::a::b}}{{charInstruction}}'),
    [],
  );
  assert.deepEqual(findUnsupportedStMacros('{{random}}{{pick}}'), ['random', 'pick']);
});

test('单次非递归注入安全：用户名或角色文本中的宏不会被二次解析', () => {
  const maliciousUser = '{{char}}{{setvar::pwn::1}}{{time}}';
  const greeting = renderCharacterGreeting('欢迎 {{user}}，我是 {{char}}。', makeCharacter(), {
    userName: maliciousUser,
    timeZone: 'Asia/Tokyo',
    now: '2026-07-15T16:30:00.000Z',
  });
  assert.equal(greeting, `欢迎 ${maliciousUser}，我是 露米。`);
});

test('标准模式 assemblePrompt 展开全部角色字段与示例对话，并尊重 user_name 与空白回退', async () => {
  const settings = {
    ...DEFAULT_SETTINGS,
    show_timestamps: false,
    example_dialogue: true,
    user_name: '星野',
    client_timezone: 'Asia/Tokyo',
  };
  const timeContext = { clientNowIso: '2026-07-15T16:30:00.000Z', timeZone: 'Asia/Tokyo' };
  const prompt = await assemblePrompt(
    makeCharacter(),
    [makeMessage(1, 'user', '你好 {{char}}')],
    settings,
    '',
    timeContext,
  );
  const system = prompt[0].content;
  assert.match(system, /你是 露米，始终陪伴 星野。/);
  assert.match(system, /露米 是 星野 的向导。/);
  assert.match(system, /对 星野 很温柔。/);
  assert.match(system, /Thursday 的图书馆，星野 刚推门进来。/);
  assert.match(system, /注意称呼 星野，今日日期 2026-07-16。/);
  assert.match(system, /星野: 你好\n露米: 欢迎回来，星野。/);
  assert.doesNotMatch(system, /\{\{(user|char|date|weekday)\}\}/i);
  // 历史消息正文中的字面 {{char}} 不得被改写
  assert.ok(String(prompt[1].content).endsWith('你好 {{char}}'));

  // user_name 为空白时回退为「用户」
  const fallbackPrompt = await assemblePrompt(
    makeCharacter(),
    [makeMessage(1, 'user', 'hi')],
    { ...settings, user_name: '   ' },
    '',
    timeContext,
  );
  assert.match(fallbackPrompt[0].content, /露米 是 用户 的向导。/);
});

test('预设组装展开角色 marker、RONG 历史说话人名（不展开历史正文），并保留 SPreset 控制标签', async () => {
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  dbMod.__migrateForTests(db);
  dbMod.__setDbForTests(db);
  try {
    const preset = presetLib.createPreset({ name: 'unified-macros-preset' });
    presetLib.upsertEntry({ preset_id: preset.id, name: 'Desc', role: 'system', is_marker: true, marker_key: 'charDescription', sort_order: 10 });
    presetLib.upsertEntry({ preset_id: preset.id, name: 'Pers', role: 'system', is_marker: true, marker_key: 'charPersonality', sort_order: 20 });
    presetLib.upsertEntry({ preset_id: preset.id, name: 'Scen', role: 'system', is_marker: true, marker_key: 'scenario', sort_order: 30 });
    presetLib.upsertEntry({ preset_id: preset.id, name: 'Ex', role: 'system', is_marker: true, marker_key: 'dialogueExamples', sort_order: 40 });
    presetLib.upsertEntry({ preset_id: preset.id, name: 'Open', role: 'user', content: '<story_history>', sort_order: 50 });
    presetLib.upsertEntry({ preset_id: preset.id, name: 'Hist', role: 'system', is_marker: true, marker_key: 'chatHistory', sort_order: 60 });
    presetLib.upsertEntry({ preset_id: preset.id, name: 'Close', role: 'user', content: '</story_history>', sort_order: 70 });
    presetLib.upsertEntry({ preset_id: preset.id, name: 'Current', role: 'user', content: '<now>{{lastUserMessage}}</now>\n{{charInstruction}}', sort_order: 80 });

    const historyLiteral = '我在聊 {{user}} 和 {{char}} 与 {{time}}';
    const result = await assemblePresetPrompt(
      makeCharacter(),
      [
        makeMessage(1, 'user', historyLiteral),
        makeMessage(2, 'assistant', '收到 {{user}}'),
        makeMessage(3, 'user', '当前输入'),
      ],
      { ...DEFAULT_SETTINGS, show_timestamps: false, user_name: '星野', client_timezone: 'Asia/Tokyo' },
      '',
      { clientNowIso: '2026-07-15T16:30:00.000Z', timeZone: 'Asia/Tokyo' },
      preset,
      presetLib.loadEnabledEntries(preset.id),
    );
    const allText = result.map(m => m.content).join('\n');
    assert.match(allText, /露米 是 星野 的向导。/);
    assert.match(allText, /## 角色性格\n对 星野 很温柔。/);
    assert.match(allText, /## 场景设定\nThursday 的图书馆，星野 刚推门进来。/);
    assert.match(allText, /星野: 你好\n露米: 欢迎回来，星野。/);
    assert.match(allText, /你是 露米，始终陪伴 星野。/);

    const historyBlock = result.find(m => typeof m.content === 'string' && m.content.includes('<story_history>'));
    assert.ok(historyBlock);
    assert.equal(
      historyBlock.content,
      `<story_history>\n星野: ${historyLiteral}\n露米: 收到 {{user}}\n</story_history>`,
      'RONG 历史应解析说话人前缀，但保持历史消息正文中的字面 {{...}} 原样不变',
    );

    // 启用 FinalRequestProcessing 时保留 <<<|catgodml|...>>> 控制标签
    const spPreset = presetLib.createPreset({ name: 'spreset-control-preserve' });
    db.prepare('UPDATE prompt_presets SET extensions = ? WHERE id = ?').run(
      JSON.stringify({ SPreset: { FinalRequestProcessing: { enabled: true, script: '({ request }) => request' } } }),
      spPreset.id,
    );
    const loadedSpPreset = presetLib.getPreset(spPreset.id);
    presetLib.upsertEntry({
      preset_id: spPreset.id,
      name: 'Control',
      role: 'system',
      content: '<<<|catgodml|registerPart:intro|>>>你好 {{user}}',
      sort_order: 10,
    });
    const spAssembled = await assemblePresetPrompt(
      makeCharacter(),
      [makeMessage(1, 'user', 'hi')],
      { ...DEFAULT_SETTINGS, show_timestamps: false, user_name: '星野' },
      '',
      undefined,
      loadedSpPreset,
      presetLib.loadEnabledEntries(spPreset.id),
    );
    assert.ok(spAssembled.some(m => String(m.content).includes('<<<|catgodml|registerPart:intro|>>>你好 星野')));

    // 行为药丸也使用配置的 user_name
    const stdAssembled = await assembleChatPrompt({
      character: makeCharacter(),
      messages: [makeMessage(1, 'user', 'hi')],
      settings: { ...DEFAULT_SETTINGS, show_timestamps: false, user_name: '星野' },
      memories: '',
      memoryIsStable: true,
      worksCatalogText: '',
      behaviorPill: '多关心 {{user}}，保持 {{char}} 的口吻',
      generationType: 'normal',
    });
    assert.ok(stdAssembled.messages.some(m => String(m.content).includes('多关心 星野，保持 露米 的口吻')));
  } finally {
    dbMod.__resetDbForTests();
    db.close();
  }
});

test('SPreset applyChatSquash 展开全部四个前后缀中的 {{user}} 与 {{char}}，且不改写历史消息正文', async () => {
  await initializeSandbox();
  const squash = {
    enabled: true,
    conditionalEnabled: false,
    conditionalTag: '',
    role: 'user',
    userPrefix: '[{{user}} -> {{char}}]: ',
    userSuffix: ' </{{user}}>',
    charPrefix: '[{{char}} -> {{user}}]: ',
    charSuffix: ' </{{char}}>',
    prefixSystem: '',
    suffixSystem: '',
    enableSeparator: true,
    separator: '\n',
    postScriptEnabled: false,
    postScript: '',
  };
  const messages = [
    { role: 'user', content: '原文里的 {{user}} 与 {{char}}' },
    { role: 'assistant', content: '回复里的 {{char}} 与 {{user}}' },
  ];
  const squashed = applyChatSquash(messages, squash, '星野', { charName: '露米' });
  assert.equal(squashed.length, 1);
  assert.equal(
    squashed[0].content,
    '[星野 -> 露米]: 原文里的 {{user}} 与 {{char}} </星野>\n[露米 -> 星野]: 回复里的 {{char}} 与 {{user}} </露米>',
  );

  // 通过 createPresetRuntime 端到端验证
  const runtime = createPresetRuntime(
    {
      extensions: {
        SPreset: {
          ChatSquash: {
            enabled: true,
            user_prefix: '{{user}}:',
            user_suffix: '',
            char_prefix: '{{char}}:',
            char_suffix: '',
            squashed_separator_string: '\n',
          },
          FinalRequestProcessing: { enabled: true, script: '({ request }) => request' },
        },
      },
    },
    [],
    { userName: '星野', charName: '露米' },
  );
  assert.ok(runtime);
  try {
    const built = runtime.buildRequest(messages, DEFAULT_SETTINGS);
    assert.equal(built.error, undefined);
    assert.equal(
      built.request.messages[0].content,
      '星野:原文里的 {{user}} 与 {{char}}\n露米:回复里的 {{char}} 与 {{user}}',
    );
  } finally {
    runtime.dispose();
  }
});

test('预设导入识别新增 SillyTavern 宏且不产生 unsupported_macro 警告', () => {
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  dbMod.__migrateForTests(db);
  dbMod.__setDbForTests(db);
  try {
    const raw = {
      prompts: [
        {
          identifier: 'dynamic_entry',
          name: '动态宏条目',
          role: 'system',
          content: '时间 {{time}} 日期 {{date}} 星期 {{weekday}} {{random::甲::乙}} {{pick::一::二}} {{charInstruction}}',
          marker: false,
        },
      ],
      prompt_order: [
        {
          character_id: 100001,
          order: [{ identifier: 'dynamic_entry', enabled: true }],
        },
      ],
    };
    const report = importSillyTavernPreset(JSON.stringify(raw), 'dynamic-macros');
    const unsupportedWarnings = report.warnings.filter(
      w => typeof w === 'object' && w.code === 'unsupported_macro',
    );
    assert.deepEqual(unsupportedWarnings, []);
  } finally {
    dbMod.__resetDbForTests();
    db.close();
  }
});
