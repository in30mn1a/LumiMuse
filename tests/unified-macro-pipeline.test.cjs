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
  const squashed = await applyChatSquash(messages, squash, '星野', { charName: '露米' });
  assert.equal(squashed.length, 1);
  assert.equal(
    squashed[0].content,
    '[星野 -> 露米]: 原文里的 {{user}} 与 {{char}} </星野>\n[露米 -> 星野]: 回复里的 {{char}} 与 {{user}} </露米>',
  );

  // 通过 createPresetRuntime 端到端验证
  const runtime = await createPresetRuntime(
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
    const built = await runtime.buildRequest(messages, DEFAULT_SETTINGS);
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

// ── 审查修复：pick 种子一致、设置未加载完的开场白、用户显示名映射与缓存提示 ──────────

test('同一段人设经 marker 引用和经宏引用时 {{pick}} 选出同一结果', async () => {
  const db = new Database(':memory:');
  dbMod.__migrateForTests(db);
  dbMod.__setDbForTests(db);
  try {
    const character = makeCharacter({
      system_prompt: '你是 {{pick::温柔::冷淡::活泼::沉稳::傲娇}} 的书店店主。',
      basic_info: '住在 {{pick::海边::山里::城里::森林里}}。',
      personality: '性格 {{pick::开朗::内敛::直率::细腻::慢热}}，习惯 {{pick::早起::晚睡::午睡}}。',
      scenario: '此刻 {{pick::下着小雨::飘着雪::阳光很好::起风了}}。',
      example_dialogue: '{{user}}: {{pick::早上好::晚上好::好久不见}}\n{{char}}: {{pick::欢迎::你来啦::快进来}}',
    });
    const settings = { ...DEFAULT_SETTINGS, show_timestamps: false, user_name: '星野', client_timezone: 'Asia/Tokyo' };
    const pairs = [
      ['charDescription', 'description'],
      ['charPersonality', 'personality'],
      ['scenario', 'scenario'],
      ['dialogueExamples', 'mesExamples'],
    ];
    for (const [markerKey, macroName] of pairs) {
      const preset = presetLib.createPreset({ name: `pick-pair-${markerKey}` });
      presetLib.upsertEntry({ preset_id: preset.id, name: 'Marker', role: 'user', is_marker: true, marker_key: markerKey, sort_order: 10 });
      presetLib.upsertEntry({ preset_id: preset.id, name: 'Macro', role: 'system', content: `<<宏>>{{${macroName}}}<<结束>>`, sort_order: 20 });
      const out = await assemblePresetPrompt(
        character, [makeMessage(1, 'user', 'hi')], settings, '', undefined, preset, presetLib.listEntries(preset.id),
      );
      const allText = out.map(x => String(x.content)).join('\n');
      const macroMatch = allText.match(/<<宏>>([\s\S]*?)<<结束>>/);
      assert.ok(macroMatch, `${macroName} 宏输出存在`);
      const macroText = macroMatch[1];
      if (markerKey === 'dialogueExamples') {
        assert.ok(allText.includes('<example_dialogue>\n' + macroText + '\n</example_dialogue>'),
          `dialogueExamples marker（去包装后）应与 {{mesExamples}} 完全一致：\nall=${allText}\nmacro=${macroText}`);
      } else {
        assert.ok(allText.includes(macroText), `marker ${markerKey} 应与宏 {{${macroName}}} 选出同一结果：\nall=${allText}\nmacro=${macroText}`);
      }
    }
  } finally {
    dbMod.__resetDbForTests();
    db.close();
  }
});

test('角色字段含嵌套内容宏引用时，marker 与 {{description}}/{{mesExamples}} 也保持一致', async () => {
  const db = new Database(':memory:');
  dbMod.__migrateForTests(db);
  dbMod.__setDbForTests(db);
  try {
    const character = makeCharacter({
      system_prompt: '你是{{char}}，性格参考：{{personality}}，来自{{pick::北方::南方}}。',
      basic_info: '基本信息 {{pick::甲::乙::丙::丁}}。',
      personality: '{{pick::开朗::安静::沉稳}}，爱喝茶 {{pick::龙井::乌龙}}。',
      example_dialogue: '{{user}}: {{pick::你好::早安::晚安}}\n{{char}}: {{pick::好::嗯::在呢}}',
    });
    const settings = { ...DEFAULT_SETTINGS, show_timestamps: false, user_name: '星野' };
    for (const [markerKey, macroName] of [['charDescription', 'description'], ['dialogueExamples', 'mesExamples']]) {
      const preset = presetLib.createPreset({ name: 'nested-pick-' + markerKey });
      presetLib.upsertEntry({ preset_id: preset.id, name: 'Marker', role: 'user', is_marker: true, marker_key: markerKey, sort_order: 10 });
      presetLib.upsertEntry({ preset_id: preset.id, name: 'Macro', role: 'system', content: '<<宏>>{{' + macroName + '}}<<结束>>', sort_order: 20 });
      const out = await assemblePresetPrompt(
        character, [makeMessage(1, 'user', 'hi')], settings, '', undefined, preset, presetLib.listEntries(preset.id),
      );
      const allText = out.map(x => String(x.content)).join('\n');
      const macroText = allText.match(/<<宏>>([\s\S]*?)<<结束>>/)[1];
      if (markerKey === 'dialogueExamples') {
        assert.ok(allText.includes('<example_dialogue>\n' + macroText + '\n</example_dialogue>'), '\nall=' + allText + '\nmacro=' + macroText);
      } else {
        assert.ok(allText.includes(macroText), '\nall=' + allText + '\nmacro=' + macroText);
      }
    }
  } finally {
    dbMod.__resetDbForTests();
    db.close();
  }
});

test('预设路径与标准路径对 other_info 的宏处理一致', async () => {
  const character = makeCharacter({
    other_info: '【后置】{{char}}不许对{{user}}说谎；当前心情 {{pick::平静::愉快}}。',
  });
  const settings = { ...DEFAULT_SETTINGS, show_timestamps: false, user_name: '林晚' };
  const standard = await assemblePrompt(character, [makeMessage(1, 'user', '你好')], settings, '');
  const stdMatch = String(standard[0].content).match(/## 其他补充信息\n([^\n]+)/);
  assert.ok(stdMatch, '标准路径包含 other_info');
  assert.ok(!stdMatch[1].includes('{{char}}') && !stdMatch[1].includes('{{user}}'), '标准路径 other_info 的 char/user 也应展开');

  const preset = { id: 'p-plain', name: 'plain', extensions: {}, story_plot_strip: false, strip_tags: [], enabled: true };
  const entries = [
    { id: 'h', preset_id: 'p-plain', name: 'H', role: 'system', content: '', is_marker: true, marker_key: 'chatHistory', enabled: true, injection_position: 0, injection_depth: 4, injection_order: 100, sort_order: 10 },
  ];
  const presetOut = await assemblePresetPrompt(character, [makeMessage(1, 'user', '你好')], settings, '', undefined, preset, entries);
  const presetOther = presetOut.map(m => String(m.content)).find(t => t.includes('## 其他补充信息'));
  assert.ok(presetOther);
  const presetMatch = presetOther.match(/## 其他补充信息\n([^\n]+)/);
  assert.ok(presetMatch);
  assert.equal(presetMatch[1], stdMatch[1], '预设与标准路径的 other_info 展开结果逐字节一致');
});

test('user_name 非空时提示模型「用户」即显示名，未设置时请求与现状逐字节一致', async () => {
  const db = new Database(':memory:');
  dbMod.__migrateForTests(db);
  dbMod.__setDbForTests(db);
  try {
    // 使用不含宏的纯文本角色，确保 user_name 是唯一变量
    const plainChar = makeCharacter({
      system_prompt: '你是露米，一位书店店主。',
      basic_info: '温柔细心。',
      personality: '安静。',
      scenario: '雨天的书店。',
      greeting: '欢迎光临。',
      example_dialogue: '',
      other_info: '书店角落有一台老式收音机。',
    });
    const history = [
      { ...makeMessage(1, 'user', '我喜欢喝红茶。'), content: '我喜欢喝红茶。' },
      { ...makeMessage(2, 'assistant', '我记住了。') },
    ];

    for (const presetEnabled of [false, true]) {
      const preset = presetEnabled ? presetLib.createPreset({ name: 'display-name-map-preset' }) : null;
      if (preset) {
        presetLib.upsertEntry({ preset_id: preset.id, name: 'Desc', role: 'system', is_marker: true, marker_key: 'charDescription', sort_order: 10 });
        presetLib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', is_marker: true, marker_key: 'chatHistory', sort_order: 20 });
      }
      const run = async userName => assembleChatPrompt({
        character: { ...plainChar, active_preset_id: preset ? preset.id : null },
        messages: history,
        settings: { ...DEFAULT_SETTINGS, show_timestamps: false, user_name: userName },
        memories: '',
        memoryIsStable: true,
        worksCatalogText: '',
        generationType: 'normal',
      }).then(r => r.messages);

      const blank = await run('');
      const spaces = await run('   ');
      assert.deepEqual(spaces, blank, `${presetEnabled ? '预设' : '普通'}路径：空白显示名与空串逐字节一致`);
      for (const m of blank) {
        assert.ok(!String(m.content).includes('用户称呼'), '未设显示名时不应添加额外称呼映射说明');
      }

      const named = await run('阿星');
      const namedJoined = named.map(m => String(m.content)).join('\n');
      // 说明必须同时点明字面称呼「用户」和具体显示名「阿星」，且说明两者是同一用户
      const hasMapping = named.some(m => {
        const text = String(m.content);
        return text.includes('用户') && text.includes('阿星') && (text.includes('同一') || text.includes('指的是') || text.includes('就是'));
      });
      assert.ok(hasMapping, `${presetEnabled ? '预设' : '普通'}路径：设置了显示名时必须让模型知道「用户」就是「阿星」\n${namedJoined}`);
      assert.ok(namedJoined.includes('用户称呼'), '映射说明有独立清晰的段落');
    }
  } finally {
    dbMod.__resetDbForTests();
    db.close();
  }
});

test('user_name 设置宏说明提示 {{random}} / {{time}} 会影响提示词缓存（中英文）', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const file = path.resolve(__dirname, '../src/lib/i18n.ts');
  const source = fs.readFileSync(file, 'utf8');
  // 提取中英文两段 translations 中对应 key 的字面值
  const zhBlock = source.slice(source.indexOf('zh: {'), source.indexOf('en: {'));
  const enBlock = source.slice(source.indexOf('en: {'));
  for (const key of ['settings.userNameHint']) {
    const zhMatch = zhBlock.match(new RegExp(`'${key.replace('.', '\\.')}':\\s*'([^']*)'`));
    const enMatch = enBlock.match(new RegExp(`'${key.replace('.', '\\.')}':\\s*'([^']*)'`));
    assert.ok(zhMatch && enMatch, `中英文都存在 ${key}`);
    assert.ok(zhMatch[1].includes('random') && zhMatch[1].includes('缓存'), `中文 ${key} 提及 random/缓存：${zhMatch[1]}`);
    assert.ok(enMatch[1].includes('random') && enMatch[1].toLowerCase().includes('cache'), `英文 ${key} 提及 random/cache：${enMatch[1]}`);
  }
});
