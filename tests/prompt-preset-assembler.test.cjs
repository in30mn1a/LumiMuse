/**
 * 组装管线 TASK-ASSEMBLER-CORE / TASK-ASSEMBLER-INCHAT / TASK-ASSEMBLER-BEHAVIOR 单测。
 *
 * 复用 prompt-presets.test.cjs 的 :memory: 隔离方案。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const Database = require('better-sqlite3');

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

require.extensions['.ts'] = function loadTs(module, filename) {
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

const dbMod = require('@/lib/db');
const lib = require('@/lib/prompt-presets');
const assembler = require('@/lib/prompt-preset-assembler');
const { DEFAULT_SETTINGS } = require('@/types');

function makeCharacter(overrides = {}) {
  return {
    id: 'char-1',
    name: '露米',
    avatar_url: null,
    basic_info: '一位年长的吸血鬼',
    personality: '沉稳又话多',
    scenario: '夜晚的书房',
    greeting: '你好。',
    example_dialogue: '',
    system_prompt: '你是露米，一位两百岁的吸血鬼。',
    other_info: '',
    image_tags: '',
    user_image_tags: '',
    active_preset_id: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeMessage(seq, role, content) {
  return {
    id: `msg-${seq}`,
    conversation_id: 'conv-1',
    role,
    content,
    token_count: 0,
    created_at: `2026-01-01T00:00:${String(seq).padStart(2, '0')}Z`,
    metadata: {},
    seq,
  };
}

test.beforeEach(() => {
  // 只隔离每个用例的数据库，避免反复加载模块和初始化同一份分词词表。
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  dbMod.__migrateForTests(db);
  dbMod.__setDbForTests(db);
});

test.afterEach(() => dbMod.__resetDbForTests());

test('预设组装在两种风格和位置传递生图其他要求，空值不改变请求或原始消息', async () => {
  const preset = lib.createPreset({ name: 'image-other-requirements' });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', is_marker: true, marker_key: 'chatHistory', sort_order: 10 });
  const entries = lib.loadEnabledEntries(preset.id);
  const requirements = '  保留窗边的构图。\n使用柔和侧光。  ';
  for (const style of ['danbooru', 'nai-v5']) {
    for (const position of ['last_user', 'system']) {
      const settings = {
        ...DEFAULT_SETTINGS,
        show_timestamps: false,
        image_gen: {
          ...DEFAULT_SETTINGS.image_gen,
          enabled: true,
          inline_prompt: true,
          inline_prompt_position: position,
          ...(style === 'nai-v5' ? { engine: 'nai', nai_model: 'nai-diffusion-5-full' } : { engine: 'sd' }),
        },
      };
      const messages = [makeMessage(1, 'user', '陪我看雨。')];
      const originalMessages = structuredClone(messages);
      const assemble = character => assembler.assemblePresetPrompt(character, messages, settings, '', undefined, preset, entries);
      const original = await assemble(makeCharacter());
      for (const empty of ['', ' \n\t ']) {
        assert.deepEqual(await assemble(makeCharacter({ image_prompt_other_requirements: empty })), original);
      }
      const prompt = await assemble(makeCharacter({ image_prompt_other_requirements: requirements }));
      const target = prompt.find(message => String(message.content).includes(requirements));
      assert.ok(target, `${style}/${position} 未收到完整要求`);
      assert.equal(target.role, position === 'system' ? 'system' : 'user');
      assert.match(target.content, /仅用于 \[IMG\] 内的提示词，不写入角色对话正文/);
      assert.match(target.content, style === 'nai-v5' ? /NovelAI Diffusion V5/ : /英文 danbooru/);
      assert.equal(prompt.filter(message => String(message.content).includes(requirements)).length, 1);
      assert.deepEqual(messages, originalMessages, '临时生成指令不得改写聊天原始消息');
    }
  }
});

test('宏摘走用户正文后，生图指令不新增 user，保留图片时放在图片之前', async () => {
  const preset = lib.createPreset({ name: 'image-only' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Current', role: 'system', content: '{{lastUserMessage}}' });
  const entries = lib.loadEnabledEntries(preset.id);
  const settings = {
    ...DEFAULT_SETTINGS,
    show_timestamps: false,
    image_gen: { ...DEFAULT_SETTINGS.image_gen, enabled: true, inline_prompt: true, inline_prompt_position: 'last_user' },
  };
  const current = makeMessage(1, 'user', 'CURRENT');
  const assemble = () => assembler.assemblePresetPrompt(makeCharacter(), [current], settings, '', undefined, preset, entries);
  const textOnly = await assemble();
  assert.ok(textOnly.some(message => message.role === 'system' && message.content === 'CURRENT'));
  const textOnlyUsers = textOnly.filter(message => message.role === 'user');
  assert.equal(textOnlyUsers.length, 1, '纯文本首轮被搬进 system 后仍应有一条承载本轮指令的 user');
  assert.match(textOnlyUsers[0].content, /\[IMG\]/);

  const data = 'data:image/png;base64,QUJD';
  current.metadata.attachments = [{ type: 'image', name: 'photo.png', data }];
  const user = (await assemble()).find(message => message.role === 'user');
  assert.deepEqual(user.content.map(part => part.type), ['text', 'image_url']);
  assert.match(user.content[0].text, /\[IMG\]/);
  assert.equal(user.content[1].image_url.url, data);
});

test('标准内容宏映射角色字段及最近消息，用户宏样式正文保持原文', async () => {
  const preset = lib.createPreset({ name: 'standard-macros' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Content', role: 'system', content: '{{description}}|{{personality}}|{{scenario}}|{{mesExamples}}|{{mesExamplesRaw}}|{{lastCharMessage}}', sort_order: 10 });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', is_marker: true, marker_key: 'chatHistory', sort_order: 20 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Current', role: 'user', content: '<input>{{LASTUSERMESSAGE}}</input>', sort_order: 30 });
  const input = '原始 {{char}} {{setvar::userOwned::value}} $&';
  const result = await assembler.assemblePresetPrompt(makeCharacter({ example_dialogue: '{{user}}: EXAMPLE\n{{char}}: REPLY' }), [makeMessage(1, 'assistant', 'PREVIOUS_REPLY'), makeMessage(2, 'user', input)], { ...DEFAULT_SETTINGS, show_timestamps: false }, '### 本轮相关回忆\n- MEMORY_UNIQUE', undefined, preset, lib.loadEnabledEntries(preset.id));
  const text = result.map(message => message.content).join('\n');
  assert.match(text, /你是露米，一位两百岁的吸血鬼。\n\n一位年长的吸血鬼\|沉稳又话多\|夜晚的书房/);
  assert.match(text, /用户: EXAMPLE\n露米: REPLY/);
  assert.match(text, /PREVIOUS_REPLY/);
  assert.equal(text.split(input).length - 1, 1);
  assert.ok(text.includes(`<input>${input}</input>`));
  assert.ok(text.includes('MEMORY_UNIQUE'));
});

test('注释或未输出变量内的 lastUserMessage 不会删除当前历史正文', async () => {
  const preset = lib.createPreset({ name: 'hidden-current-macro' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Hidden', role: 'system', content: '{{// {{lastUserMessage}}}}{{setvar::unused::{{lastUserMessage}}}}', sort_order: 10 });
  const result = await assembler.assemblePresetPrompt(makeCharacter(), [makeMessage(1, 'user', 'CURRENT_UNIQUE')], { ...DEFAULT_SETTINGS, show_timestamps: false }, '', undefined, preset, lib.loadEnabledEntries(preset.id));
  assert.equal(result.map(message => message.content).join('\n').split('CURRENT_UNIQUE').length - 1, 1);
});

test('lastUserMessage 经变量输出仍只出现一次，数值变换不能替代原始用户输入', async () => {
  const preset = lib.createPreset({ name: 'variable-current-macro' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Captured', role: 'system', content: '{{setvar::x::{{lastUserMessage}}}}', sort_order: 10 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Consumer', role: 'user', content: '<input>{{getvar::x}}</input>', sort_order: 20 });
  const entries = lib.loadEnabledEntries(preset.id);
  const result = await assembler.assemblePresetPrompt(makeCharacter(), [makeMessage(1, 'user', '001')], { ...DEFAULT_SETTINGS, show_timestamps: false }, '', undefined, preset, entries);
  assert.equal(result.map(message => message.content).join('\n').split('001').length - 1, 1);
  assert.ok(result.some(message => String(message.content).includes('<input>001</input>')));
  const transformed = entries.map(entry => entry.name === 'Consumer' ? { ...entry, content: '{{addvar::x::1}}<input>{{getvar::x}}</input>' } : entry);
  const transformedResult = await assembler.assemblePresetPrompt(makeCharacter(), [makeMessage(1, 'user', '001')], { ...DEFAULT_SETTINGS, show_timestamps: false }, '', undefined, preset, transformed);
  const text = transformedResult.map(message => message.content).join('\n');
  assert.ok(text.includes('<input>2</input>'));
  assert.ok(text.includes('001'));
});

test('变量跨条目保持顺序，in-chat 能读取 relative 状态', async () => {
  const preset = lib.createPreset({ name: 'sequential-vars' });
  lib.upsertEntry({ preset_id: preset.id, name: 'First', role: 'system', content: '{{setvar::x::FIRST}}{{getvar::x}}', sort_order: 10 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Second', role: 'system', content: '{{getvar::x}}{{setvar::x::SECOND}}', sort_order: 20 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Injected', role: 'system', content: '{{getvar::x}}', sort_order: 30, injection_position: 1, injection_depth: 0 });
  const result = await assembler.assemblePresetPrompt(makeCharacter(), [makeMessage(1, 'user', 'CURRENT')], { ...DEFAULT_SETTINGS, show_timestamps: false }, '', undefined, preset, lib.loadEnabledEntries(preset.id));
  assert.equal(result[0].content, 'FIRST');
  assert.equal(result[1].content, 'FIRST');
  assert.ok(result.some(message => String(message.content).includes('SECOND')));
});

test('prompt_order交错的 relative/in-chat 变量只按排序求值一次，布局仍按深度注入', async () => {
  const preset = lib.createPreset({ name: 'interleaved-macro-order' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Initialize', role: 'system', content: '{{setvar::x::FIRST}}{{setvar::count::0}}<first>{{getvar::x}}</first>', sort_order: 10 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Injected', role: 'system', content: '<inchat>{{getvar::x}}</inchat>{{setvar::x::SECOND}}{{addvar::count::1}}', sort_order: 20, injection_position: 1, injection_depth: 1 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Consumer', role: 'system', content: '<late>{{getvar::x}}</late><count>{{getvar::count}}</count>', sort_order: 30 });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', is_marker: true, marker_key: 'chatHistory', sort_order: 40 });
  const result = await assembler.assemblePresetPrompt(makeCharacter(), [makeMessage(1, 'assistant', 'PREVIOUS_REPLY'), makeMessage(2, 'user', 'CURRENT_INPUT')], { ...DEFAULT_SETTINGS, show_timestamps: false }, '### 本轮相关回忆\n- MEMORY_UNIQUE', undefined, preset, lib.loadEnabledEntries(preset.id));
  const text = result.map(message => message.content).join('\n');
  assert.ok(text.includes('<first>FIRST</first>'));
  assert.ok(text.includes('<late>SECOND</late><count>1</count>'));
  assert.ok(text.includes('<inchat>FIRST</inchat>'));
  assert.ok(text.indexOf('PREVIOUS_REPLY') < text.indexOf('<inchat>'));
  assert.ok(text.indexOf('<inchat>') < text.indexOf('CURRENT_INPUT'));
  assert.ok(text.includes('MEMORY_UNIQUE'));
});

for (const generationType of ['normal', 'regenerate']) {
  test(`injection_trigger 在 ${generationType} 过滤 relative/in-chat 且不执行被排除变量`, async () => {
    const preset = lib.createPreset({ name: `triggers-${generationType}` });
    lib.upsertEntry({ preset_id: preset.id, name: 'Normal', role: 'system', content: 'NORMAL_ONLY{{setvar::x::NORMAL_SIDE_EFFECT}}', sort_order: 10 });
    lib.upsertEntry({ preset_id: preset.id, name: 'Regenerate', role: 'system', content: 'REGENERATE_ONLY{{setvar::x::REGENERATE_SIDE_EFFECT}}', sort_order: 20, injection_position: 1, injection_depth: 0 });
    lib.upsertEntry({ preset_id: preset.id, name: 'Default', role: 'system', content: 'ANY_GENERATION', sort_order: 30 });
    lib.upsertEntry({ preset_id: preset.id, name: 'Getter', role: 'system', content: '{{getvar::x}}', sort_order: 40, injection_position: 1, injection_depth: 0 });
    const entries = lib.loadEnabledEntries(preset.id).map(entry => ({ ...entry, injection_trigger: entry.name === 'Normal' ? ['normal'] : entry.name === 'Regenerate' ? ['regenerate'] : [] }));
    const result = await assembler.assemblePresetPrompt(makeCharacter(), [makeMessage(1, 'user', 'CURRENT')], { ...DEFAULT_SETTINGS, show_timestamps: false }, '', undefined, preset, entries, { generationType });
    const text = result.map(message => message.content).join('\n');
    assert.ok(text.includes('ANY_GENERATION'));
    assert.ok(text.includes(generationType === 'normal' ? 'NORMAL_ONLY' : 'REGENERATE_ONLY'));
    assert.ok(!text.includes(generationType === 'normal' ? 'REGENERATE_ONLY' : 'NORMAL_ONLY'));
    assert.ok(!text.includes(generationType === 'normal' ? 'REGENERATE_SIDE_EFFECT' : 'NORMAL_SIDE_EFFECT'));
  });
}

// ============================================================
// TASK-ASSEMBLER-CORE：relative 排序 / marker 渲染
// ============================================================

test('relative 条目按 sort_order 升序；空 content 跳过；marker 渲染', async () => {
  const preset = lib.createPreset({ name: 'P' });
  lib.upsertEntry({ preset_id: preset.id, name: 'A', role: 'system', content: '首条 system', sort_order: 10 });
  lib.upsertEntry({ preset_id: preset.id, name: 'B', role: 'user', content: '第二条 user', sort_order: 20 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Empty', role: 'user', content: '   ', sort_order: 30 });
  lib.upsertEntry({ preset_id: preset.id, name: 'CharDesc', role: 'user', content: '', sort_order: 40, is_marker: true, marker_key: 'charDescription' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Pers', role: 'user', sort_order: 50, is_marker: true, marker_key: 'charPersonality' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Scen', role: 'system', sort_order: 60, is_marker: true, marker_key: 'scenario' });

  const character = makeCharacter();
  const entries = lib.loadEnabledEntries(preset.id);

  const result = await assembler.assemblePresetPrompt(
    character,
    [],                                     // 无历史
    { ...DEFAULT_SETTINGS, show_timestamps: false },
    '',                                     // 无记忆
    undefined,
    preset,
    entries,
  );

  const roles = result.map(m => m.role);
  const contents = result.map(m => m.content);

  // 顺序：A(system)→B(user)→CharDesc(user)→Pers(user)→Scen(system)→隐藏 system
  // 注意：连续 user 会被 merge（ChatDesc + Pers 不会，因为它们之间夹了 Empty（被跳过但内部 merge 仅合并相邻同 role）；
  // 实际：B+CharDesc+Pers 都是 user，连续合并为一条；Scen 单独；最后是隐藏 system。
  assert.equal(roles.length, 4);
  assert.equal(roles[0], 'system');
  assert.equal(contents[0], '首条 system');

  assert.equal(roles[1], 'user');
  assert.match(contents[1], /第二条 user/);
  assert.match(contents[1], /你是露米，一位两百岁的吸血鬼。\n\n一位年长的吸血鬼/, 'CharDesc marker 渲染 system_prompt+basic_info');
  assert.match(contents[1], /## 角色性格\n沉稳又话多/, 'charPersonality marker 渲染并标明性格');

  assert.equal(roles[2], 'system');
  assert.equal(contents[2], '## 场景设定\n夜晚的书房');

  assert.equal(roles[3], 'system');
  assert.match(contents[3], /^## 行为要求\n请始终保持角色扮演/, '末尾隐藏 system 包含行为要求');
});

test('chatHistory marker 占位；未启用时历史兜底追加', async () => {
  const preset = lib.createPreset({ name: 'P2' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Pre', role: 'system', content: '前缀', sort_order: 10 });
  // chatHistory marker 不放 → 历史应该被强制追加到末尾
  const character = makeCharacter();
  const messages = [makeMessage(1, 'user', 'hello'), makeMessage(2, 'assistant', 'hi')];

  const entries = lib.loadEnabledEntries(preset.id);
  const result = await assembler.assemblePresetPrompt(
    character,
    messages,
    { ...DEFAULT_SETTINGS, show_timestamps: false, context_window: 131072, max_tokens: 4096 },
    '',
    undefined,
    preset,
    entries,
  );

  // 应该有：system '前缀' → history(user hello, assistant hi) → 隐藏 system
  const roles = result.map(m => m.role);
  const lastUserIdx = roles.lastIndexOf('user');
  assert.ok(lastUserIdx > 0, '历史消息在 system 之后');
  assert.equal(result[roles.length - 1].role, 'system', '最末是隐藏 system');
});

test('普通 chatHistory marker 保留真实历史与当前 user，而不压成兼容单块', async () => {
  const preset = lib.createPreset({ name: 'P3' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Pre', role: 'system', content: '系统前缀', sort_order: 10 });
  lib.upsertEntry({ preset_id: preset.id, name: '对话历史开始', role: 'user', content: '<story_history>', sort_order: 15 });
  lib.upsertEntry({ preset_id: preset.id, name: 'HIST', role: 'system', sort_order: 20, is_marker: true, marker_key: 'chatHistory' });
  lib.upsertEntry({ preset_id: preset.id, name: '对话历史结束', role: 'user', content: '</story_history>', sort_order: 25 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Post', role: 'system', content: '系统后缀', sort_order: 30 });

  const character = makeCharacter();
  const messages = [
    makeMessage(1, 'user', '历史一'),
    makeMessage(2, 'assistant', '历史二'),
    makeMessage(3, 'user', '当前用户输入'),
  ];
  const entries = lib.loadEnabledEntries(preset.id);

  const result = await assembler.assemblePresetPrompt(
    character,
    messages,
    { ...DEFAULT_SETTINGS, show_timestamps: false, context_window: 131072, max_tokens: 4096 },
    '',
    undefined,
    preset,
    entries,
  );

  const flattened = result.map(message => (
    typeof message.content === 'string'
      ? `${message.role}:${message.content}`
      : `${message.role}:${JSON.stringify(message.content)}`
  )).join('\n');
  assert.match(flattened, /system:系统前缀/);
  assert.match(flattened, /user:<story_history>[\s\S]*历史一/);
  assert.match(flattened, /assistant:历史二/);
  assert.match(flattened, /user:当前用户输入[\s\S]*<\/story_history>/);
  assert.equal((flattened.match(/当前用户输入/g) || []).length, 1, '当前 user 必须且只能出现一次');
  assert.match(flattened, /系统后缀/);
  assert.match(flattened, /## 行为要求/);
});

test('memoryPackage marker：内容渲染 + 空 memoryText 时跳过', async () => {
  const preset = lib.createPreset({ name: 'P4' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Pre', role: 'system', content: 'pre', sort_order: 10 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Mem', role: 'system', sort_order: 20, is_marker: true, marker_key: 'memoryPackage' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Post', role: 'system', content: 'post', sort_order: 30 });

  const character = makeCharacter();
  const entries = lib.loadEnabledEntries(preset.id);

  // 空 memory：Mem 应跳过
  let result = await assembler.assemblePresetPrompt(
    character, [], { ...DEFAULT_SETTINGS, show_timestamps: false }, '', undefined, preset, entries,
  );
  assert.equal(result.length, 3);
  assert.ok(!result.some(m => typeof m.content === 'string' && m.content.includes('## 长期记忆')), '无记忆时无 marker 条目');

  // 有 memory：Mem 应渲染（且经过 normalizeMemoryContextText 处理）
  const memoryText = `### 本轮相关回忆\n- 用户喜欢咖啡`;
  result = await assembler.assemblePresetPrompt(
    character, [], { ...DEFAULT_SETTINGS, show_timestamps: false }, memoryText, undefined, preset, entries,
  );
  const memMsg = result.find(m => typeof m.content === 'string' && m.content.includes('用户喜欢咖啡'));
  assert.ok(memMsg, 'memoryPackage marker 渲染记忆文本');
  assert.equal(memMsg.role, 'system');
});

test('{{user}} 和 {{char}} 宏替换', async () => {
  const preset = lib.createPreset({ name: 'P5' });
  lib.upsertEntry({ preset_id: preset.id, name: 'A', role: 'system', content: '你的目标是陪伴 {{user}}，由 {{char}} 主导。', sort_order: 10 });

  const character = makeCharacter({ name: '露米' });
  const entries = lib.loadEnabledEntries(preset.id);

  const result = await assembler.assemblePresetPrompt(
    character, [], { ...DEFAULT_SETTINGS, show_timestamps: false }, '', undefined, preset, entries,
    { userName: '爱丽丝' },
  );

  const first = result[0];
  assert.match(first.content, /你的目标是陪伴 爱丽丝，由 露米 主导。/);
});

test('{{user}}/{{char}} 替换值中的 $ token 按字面值保留', () => {
  assert.equal(
    assembler.substitutePresetMacros('{{user}} -> {{char}}', {
      userName: '$& $$ $` $\'',
      charName: '$& $$ $` $\'',
    }),
    '$& $$ $` $\' -> $& $$ $` $\'',
  );
});

// ============================================================
// TASK-ASSEMBLER-INCHAT:深度注入
// ============================================================

test('injection_position=1 按 depth+order splice 到真实历史中间', async () => {
  const preset = lib.createPreset({ name: 'P6' });
  // relative 占位
  lib.upsertEntry({ preset_id: preset.id, name: 'Intro', role: 'system', content: '前缀', sort_order: 10 });
  // in-chat：
  //   depth=0 order=100 system "depth0-order100-system"
  //   depth=0 order=200 user   "depth0-order200-user"
  //   depth=2 order=100 user   "depth2-order100-user"
  lib.upsertEntry({
    preset_id: preset.id, name: 'D0S', role: 'system', content: 'depth0-order100-system',
    sort_order: 90, injection_position: 1, injection_depth: 0, injection_order: 100,
  });
  lib.upsertEntry({
    preset_id: preset.id, name: 'D0U', role: 'user', content: 'depth0-order200-user',
    sort_order: 91, injection_position: 1, injection_depth: 0, injection_order: 200,
  });
  lib.upsertEntry({
    preset_id: preset.id, name: 'D2U', role: 'user', content: 'depth2-order100-user',
    sort_order: 92, injection_position: 1, injection_depth: 2, injection_order: 100,
  });

  const character = makeCharacter();
  // 历史 6 条 (user,asst 交替)：u1 a1 u2 a2 u3 a3 (seq 1..6)
  const messages = [
    makeMessage(1, 'user', 'u1'),
    makeMessage(2, 'assistant', 'a1'),
    makeMessage(3, 'user', 'u2'),
    makeMessage(4, 'assistant', 'a2'),
    makeMessage(5, 'user', 'u3'),
    makeMessage(6, 'assistant', 'a3'),
  ];

  const entries = lib.loadEnabledEntries(preset.id);
  const result = await assembler.assemblePresetPrompt(
    character,
    messages,
    { ...DEFAULT_SETTINGS, show_timestamps: false, context_window: 131072, max_tokens: 4096 },
    '',
    undefined,
    preset,
    entries,
  );

  const texts = result.map(m => `${m.role}:${typeof m.content === 'string' ? m.content.slice(0, 30) : ''}`);
  if (process.env.DEBUG_TEST) console.log('RESULT:', JSON.stringify(texts, null, 2));
  // 酒馆 splice 语义（详细推导见 prompt-preset-assembler.ts populateInjectionPrompts 注）：
  // 同 depth 内 roleMessages 在反转数组中按 order 降序收集 → 再 reverse，最终
  // **prompt 中顺序 = order 小值在前（离 latest 更近）、order 大值在后（离 latest 更远）**。
  // 故本例：
  //   Intro(system)
  //   u1 a1 u2 a2       <- 前 4 条历史
  //   depth2-order100-user  <- depth=2 注入
  //   u3 a3                  <- 后 2 条历史
  //   depth0-order100-system <- depth=0 order=100
  //   depth0-order200-user   <- depth=0 order=200（在 depth0 序列里后于 order=100，更靠 chat 末尾离 latest 更远）
  //   隐藏 system
  const introIdx = texts.findIndex(s => s === 'system:前缀');
  const d2Idx = texts.findIndex(s => s.includes('depth2-order100-user'));
  const d0Order200Idx = texts.findIndex(s => s.includes('depth0-order200-user'));
  const d0Order100Idx = texts.findIndex(s => s.includes('depth0-order100-system'));
  const u3Idx = texts.findIndex(s => s === 'user:u3');
  const a3Idx = texts.findIndex(s => s === 'assistant:a3');
  const behaviorIdx = texts.findIndex(s => s.startsWith('system:## 行为要求'));

  assert.ok(introIdx === 0, `Intro 应在首位，实际 ${introIdx}，序列：${JSON.stringify(texts)}`);
  // 关键定位：depth=2 注入应该位于 u2 与 u3 之间（即 a2 之后、u3 之前），但因 u3 和 depth2 都是 user 被 merge 成一条
  // 直接断言文本片段相对位置：
  const mergedText = texts.find(s => s.includes('depth2-order100-user'));
  assert.ok(mergedText, 'depth=2 注入条目存在');
  assert.ok(mergedText.includes('u3'), 'depth=2 与 u3 相邻同 role 被 merge');
  // depth=2 + u3 的整体块应该位于 a2 之后、a3 之前
  const a2Idx = texts.findIndex(s => s === 'assistant:a2');
  const d2CombinedIdx = texts.indexOf(mergedText);
  assert.ok(a2Idx < d2CombinedIdx && d2CombinedIdx < a3Idx, `depth=2 应位于 a2 与 a3 之间（实际 a2=${a2Idx} d2=${d2CombinedIdx} a3=${a3Idx}）`);
  assert.ok(a3Idx < d0Order100Idx, 'a3（latest assistant）应在 depth=0 注入之前');
  assert.ok(a3Idx < d0Order200Idx, 'a3 应在 depth=0 注入之前');
  assert.ok(d0Order100Idx < d0Order200Idx, '同 depth 内 order 小值（100）应在 order 大值（200）之前（离 latest 更近）');
  assert.ok(behaviorIdx === texts.length - 1, '隐藏 system 在最末');
});

test('injection_position=1 同 depth 同 order 不同 role 拼成一条（role 优先级 system>user>assistant）', async () => {
  const preset = lib.createPreset({ name: 'P7' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Intro', role: 'system', content: '前缀', sort_order: 10 });
  lib.upsertEntry({
    preset_id: preset.id, name: 'A', role: 'user', content: '同组 user 内容',
    sort_order: 90, injection_position: 1, injection_depth: 0, injection_order: 100,
  });
  lib.upsertEntry({
    preset_id: preset.id, name: 'B', role: 'system', content: '同组 system 内容',
    sort_order: 91, injection_position: 1, injection_depth: 0, injection_order: 100,
  });
  lib.upsertEntry({
    preset_id: preset.id, name: 'C', role: 'assistant', content: '同组 assistant 内容',
    sort_order: 92, injection_position: 1, injection_depth: 0, injection_order: 100,
  });

  const character = makeCharacter();
  const messages = [makeMessage(1, 'user', 'u1'), makeMessage(2, 'assistant', 'a1')];
  const entries = lib.loadEnabledEntries(preset.id);

  const result = await assembler.assemblePresetPrompt(
    character,
    messages,
    { ...DEFAULT_SETTINGS, show_timestamps: false, context_window: 131072, max_tokens: 4096 },
    '',
    undefined,
    preset,
    entries,
  );

  const texts = result.map(m => `${m.role}:${typeof m.content === 'string' ? m.content.slice(0, 50) : ''}`);
  if (process.env.DEBUG_TEST) console.log('RESULT2:', JSON.stringify(texts, null, 2));
  // 酒馆 splice+reverse 语义（openai.js:801-866）：roleMessages 收集顺序 system→user→assistant，
  // splice 到反向数组 idx=0 后 reverse → 最终 prompt 中顺序反过来：assistant → user → system。
  // 这就是酒馆注释"most important go lower"的字面意思：system 在最终 prompt 中"更靠 chat 底部"（离 latest 更近）。
  // 本测试里：同 depth=0 order=100 的注入在 latest('a1') 之后；assistant 组先 splice 到 idx=0，
  // reverse 后 assistant 出现在队列前部，system 反而离 latest/尾部最近（在 a1 与行为要求之间）。
  // 又因 a1 是 assistant，a1 与同组 assistant 内容相邻被 merge 成一条。
  const sysIdx = texts.findIndex(s => s.includes('同组 system 内容'));
  const userIdx = texts.findIndex(s => s.includes('同组 user 内容'));
  const asstIdx = texts.findIndex(s => s.includes('同组 assistant 内容'));

  assert.ok(sysIdx >= 0 && userIdx >= 0 && asstIdx >= 0, `三条都注入了（实际 ${JSON.stringify(texts)}）`);
  assert.ok(asstIdx < userIdx, `assistant(${asstIdx}) 组应在 user(${userIdx}) 组之前（实际 ${JSON.stringify(texts)}）`);
  assert.ok(userIdx < sysIdx, `user(${userIdx}) 组应在 system(${sysIdx}) 组之前（实际 ${JSON.stringify(texts)}）`);
});

test('injection_position=1 未启用条目不参与组装', async () => {
  const preset = lib.createPreset({ name: 'P8' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Intro', role: 'system', content: '前缀', sort_order: 10 });
  lib.upsertEntry({
    preset_id: preset.id, name: 'Off', role: 'user', content: '应该被禁用',
    sort_order: 90, injection_position: 1, injection_depth: 0, injection_order: 100,
    enabled: false,
  });

  const character = makeCharacter();
  const messages = [makeMessage(1, 'user', 'u1')];
  const entries = lib.loadEnabledEntries(preset.id);

  const result = await assembler.assemblePresetPrompt(
    character, messages, { ...DEFAULT_SETTINGS, show_timestamps: false }, '', undefined, preset, entries,
  );

  assert.ok(!result.some(m => typeof m.content === 'string' && m.content.includes('应该被禁用')), '禁用条目不注入');
});

// ============================================================
// TASK-ASSEMBLER-BEHAVIOR & 尾部兜底
// ============================================================

test('预设组装末尾强制追加 ## 行为要求 隐藏 system；当 timeContext 提供时同时附 Current Time', async () => {
  const preset = lib.createPreset({ name: 'P9' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Intro', role: 'system', content: '前缀', sort_order: 10 });

  const character = makeCharacter();
  const entries = lib.loadEnabledEntries(preset.id);

  // 不含 timeContext
  let result = await assembler.assemblePresetPrompt(
    character, [], { ...DEFAULT_SETTINGS, show_timestamps: false }, '', undefined, preset, entries,
  );
  const last = result[result.length - 1];
  assert.equal(last.role, 'system');
  assert.match(last.content, /^## 行为要求\n请始终保持角色扮演/);
  assert.ok(!last.content.includes('Current Time'), '无 timeContext 时不应含 Current Time');
});

test('预设未启用任何 relative 时兜底追加真实历史（含当前 user）与隐藏 system', async () => {
  const preset = lib.createPreset({ name: 'P10' });
  // 没有任何 relative 条目；只有一条 disabled 的 relative 也不会出现

  const character = makeCharacter();
  const messages = [
    makeMessage(1, 'user', 'u1'),
    makeMessage(2, 'assistant', 'a1'),
    makeMessage(3, 'user', '当前用户输入'),
  ];
  const entries = lib.loadEnabledEntries(preset.id);

  const result = await assembler.assemblePresetPrompt(
    character, messages, { ...DEFAULT_SETTINGS, show_timestamps: false, context_window: 131072, max_tokens: 4096 }, '', undefined, preset, entries,
  );

  assert.equal(result[0].role, 'user');
  assert.equal(result[0].content, 'u1');
  assert.equal(result[1].role, 'assistant');
  assert.equal(result[1].content, 'a1');
  assert.equal(result[2].role, 'user');
  assert.equal(result[2].content, '当前用户输入');
  assert.equal(result.filter(m => typeof m.content === 'string' && m.content.includes('当前用户输入')).length, 1);
  const last = result[result.length - 1];
  assert.equal(last.role, 'system');
  assert.match(last.content, /^## 行为要求/);
});

test('单块兼容仅在 story_history + lastUserMessage 的安全形态启用', async () => {
  const preset = lib.createPreset({ name: 'single-block-compatible' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Open', role: 'user', content: '<story_history>', sort_order: 10 });
  lib.upsertEntry({
    preset_id: preset.id,
    name: 'History',
    role: 'system',
    sort_order: 20,
    is_marker: true,
    marker_key: 'chatHistory',
  });
  lib.upsertEntry({ preset_id: preset.id, name: 'Close', role: 'user', content: '</story_history>', sort_order: 30 });
  lib.upsertEntry({
    preset_id: preset.id,
    name: 'Current',
    role: 'user',
    content: '<last_user>{{lastUserMessage}}</last_user>',
    sort_order: 40,
  });

  const result = await assembler.assemblePresetPrompt(
    makeCharacter(),
    [
      makeMessage(1, 'user', '旧问题'),
      makeMessage(2, 'assistant', '旧回答'),
      makeMessage(3, 'user', '当前问题'),
    ],
    { ...DEFAULT_SETTINGS, show_timestamps: false, context_window: 131072, max_tokens: 4096 },
    '',
    undefined,
    preset,
    lib.loadEnabledEntries(preset.id),
  );

  const flattened = result.map(message => typeof message.content === 'string' ? message.content : '').join('\n');
  assert.match(flattened, /<story_history>/);
  assert.match(flattened, /\{\{user\}\}: 旧问题/);
  assert.match(flattened, /\{\{char\}\}: 旧回答/);
  assert.match(flattened, /<last_user>当前问题<\/last_user>/);
  const historyMessage = result.find(message => (
    message.role === 'system'
    && typeof message.content === 'string'
    && message.content.includes('{{user}}: 旧问题')
  ));
  assert.equal(
    historyMessage?.content,
    '<story_history>\n{{user}}: 旧问题\n{{char}}: 旧回答\n</story_history>',
    'story_history 的开闭标签应由 chatHistory 对应的 system 消息完整承载',
  );
  assert.equal(
    result.some(message => (
      message.role === 'user'
      && typeof message.content === 'string'
      && /<\/?story_history>/.test(message.content)
    )),
    false,
    'story_history 标签不应跨到前后 user 消息',
  );
  assert.equal((flattened.match(/当前问题/g) || []).length, 1, '当前 user 只由 lastUserMessage 宏承载一次');
});

test('单块兼容形态遇到图片附件时回退真实 history，并保留多模态当前 user', async () => {
  const preset = lib.createPreset({ name: 'single-block-with-image' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Open', role: 'user', content: '<story_history>', sort_order: 10 });
  lib.upsertEntry({
    preset_id: preset.id,
    name: 'History',
    role: 'system',
    sort_order: 20,
    is_marker: true,
    marker_key: 'chatHistory',
  });
  lib.upsertEntry({ preset_id: preset.id, name: 'Close', role: 'user', content: '</story_history>', sort_order: 30 });
  lib.upsertEntry({
    preset_id: preset.id,
    name: 'Current',
    role: 'user',
    content: '<last_user>{{lastUserMessage}}</last_user>',
    sort_order: 40,
  });
  const current = makeMessage(1, 'user', '看这张图');
  current.metadata = {
    attachments: [{
      type: 'image',
      name: 'tiny.png',
      data: 'data:image/png;base64,iVBORw0KGgo=',
      mimeType: 'image/png',
    }],
  };

  const result = await assembler.assemblePresetPrompt(
    makeCharacter(),
    [current],
    { ...DEFAULT_SETTINGS, show_timestamps: false, context_window: 131072, max_tokens: 4096 },
    '',
    undefined,
    preset,
    lib.loadEnabledEntries(preset.id),
  );

  const multimodal = result.find(message => (
    message.role === 'user'
    && Array.isArray(message.content)
    && message.content.some(part => part.type === 'image_url')
  ));
  assert.ok(multimodal, '图片附件必须以 image_url part 进入模型上下文');
});

test('没有 memoryPackage/charDescription marker 时仍注入工作记忆', async () => {
  const preset = lib.createPreset({ name: 'memory-fallback' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Only', role: 'user', content: '普通预设内容', sort_order: 10 });

  const result = await assembler.assemblePresetPrompt(
    makeCharacter({ system_prompt: '', basic_info: '' }),
    [makeMessage(1, 'user', '当前问题')],
    { ...DEFAULT_SETTINGS, show_timestamps: false, context_window: 131072, max_tokens: 4096 },
    '### 本轮相关回忆\n- 用户喜欢咖啡',
    undefined,
    preset,
    lib.loadEnabledEntries(preset.id),
  );

  const memory = result.find(message => (
    message.role === 'system'
    && typeof message.content === 'string'
    && message.content.includes('用户喜欢咖啡')
  ));
  assert.ok(memory, '缺少显式 marker 不能导致工作记忆丢失');
});

test('charDescription marker 字段为空时仍承载工作记忆', async () => {
  const preset = lib.createPreset({ name: 'empty-description-memory' });
  lib.upsertEntry({
    preset_id: preset.id,
    name: 'Description',
    role: 'system',
    content: '',
    sort_order: 10,
    is_marker: true,
    marker_key: 'charDescription',
  });
  const result = await assembler.assemblePresetPrompt(
    makeCharacter({ system_prompt: '', basic_info: '' }),
    [makeMessage(1, 'user', '当前问题')],
    { ...DEFAULT_SETTINGS, show_timestamps: false, context_window: 131072, max_tokens: 4096 },
    '### 本轮相关回忆\n- 用户喜欢红茶',
    undefined,
    preset,
    lib.loadEnabledEntries(preset.id),
  );
  assert.ok(result.some(message => (
    message.role === 'system'
    && typeof message.content === 'string'
    && message.content.includes('用户喜欢红茶')
  )));
});

test('in-chat 使用离散超大 depth，不按 0..maxDepth 扫描且不丢内容', async () => {
  const preset = lib.createPreset({ name: 'sparse-depth' });
  lib.upsertEntry({
    preset_id: preset.id,
    name: 'Very deep',
    role: 'system',
    content: '离散深度内容',
    sort_order: 10,
    injection_position: 1,
    injection_depth: 1_000_000_000,
    injection_order: 1,
  });

  const result = await assembler.assemblePresetPrompt(
    makeCharacter(),
    [makeMessage(1, 'user', '当前问题')],
    { ...DEFAULT_SETTINGS, show_timestamps: false, context_window: 131072, max_tokens: 4096 },
    '',
    undefined,
    preset,
    lib.loadEnabledEntries(preset.id),
  );

  assert.ok(result.some(message => (
    typeof message.content === 'string' && message.content.includes('离散深度内容')
  )));
});

// 保持输入远超窗口，用标点分隔短句，避免分词器对数千个连续汉字反复做合并扫描。
test('预设固定上下文计入 context budget，裁剪旧历史但始终保留当前 user', async () => {
  const preset = lib.createPreset({ name: 'budget-aware' });
  lib.upsertEntry({
    preset_id: preset.id,
    name: 'Large system',
    role: 'system',
    content: '固定设定。'.repeat(500),
    sort_order: 10,
  });
  const result = await assembler.assemblePresetPrompt(
    makeCharacter(),
    [
      makeMessage(1, 'user', `旧历史${'很长。'.repeat(500)}`),
      makeMessage(2, 'assistant', `旧回答${'很长。'.repeat(500)}`),
      makeMessage(3, 'user', '当前问题必须保留'),
    ],
    { ...DEFAULT_SETTINGS, show_timestamps: false, context_window: 300, max_tokens: 100 },
    '',
    undefined,
    preset,
    lib.loadEnabledEntries(preset.id),
  );
  const flattened = result.map(message => typeof message.content === 'string' ? message.content : '').join('\n');
  assert.doesNotMatch(flattened, /旧历史|旧回答/);
  assert.match(flattened, /当前问题必须保留/);
});

test('in-chat 与隐藏行为指令也计入 context budget', async () => {
  const preset = lib.createPreset({ name: 'in-chat-budget-aware' });
  lib.upsertEntry({
    preset_id: preset.id,
    name: 'Large injection',
    role: 'system',
    content: '注入设定。'.repeat(500),
    sort_order: 10,
    injection_position: 1,
    injection_depth: 0,
    injection_order: 1,
  });
  const result = await assembler.assemblePresetPrompt(
    makeCharacter(),
    [
      makeMessage(1, 'user', '应被预算裁掉的旧问题'),
      makeMessage(2, 'assistant', '应被预算裁掉的旧回答'),
      makeMessage(3, 'user', '当前问题仍保留'),
    ],
    { ...DEFAULT_SETTINGS, show_timestamps: false, context_window: 300, max_tokens: 100 },
    '',
    undefined,
    preset,
    lib.loadEnabledEntries(preset.id),
  );
  const flattened = result.map(message => typeof message.content === 'string' ? message.content : '').join('\n');
  assert.doesNotMatch(flattened, /应被预算裁掉的旧问题|应被预算裁掉的旧回答/);
  assert.match(flattened, /当前问题仍保留/);
  assert.match(flattened, /注入设定/);
  assert.match(flattened, /## 行为要求/);
});

test('可待形态：记忆是独立 system，示例对话整段一条且不与人设粘连，当前输入只出现一次', async () => {
  const preset = lib.createPreset({ name: 'ketai-like' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Styles', role: 'user', content: '<literary-styles>文风规则</literary-styles>', sort_order: 10 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Desc', role: 'user', sort_order: 20, is_marker: true, marker_key: 'charDescription' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Pers', role: 'user', sort_order: 30, is_marker: true, marker_key: 'charPersonality' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Scen', role: 'user', sort_order: 40, is_marker: true, marker_key: 'scenario' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Examples', role: 'system', sort_order: 50, is_marker: true, marker_key: 'dialogueExamples' });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', sort_order: 60, is_marker: true, marker_key: 'chatHistory' });
  lib.upsertEntry({
    preset_id: preset.id,
    name: 'Current',
    role: 'user',
    content: '<now-player-input>\n{{lastUserMessage}}\n</now-player-input>',
    sort_order: 70,
  });

  const character = makeCharacter({
    example_dialogue: '{{user}}:宝宝，这道题好难，我好像都没学过这个知识点。\n{{char}}:（伸出手，微凉的指尖轻轻揉了揉你的后颈）\n\n“明明是完全没学过的知识点。”',
    scenario: '现实世界。',
  });
  const result = await assembler.assemblePresetPrompt(
    character,
    [
      makeMessage(1, 'user', '旧问题'),
      makeMessage(2, 'assistant', '旧回答'),
      makeMessage(3, 'user', '当前现场提问'),
    ],
    { ...DEFAULT_SETTINGS, show_timestamps: false, context_window: 131072, max_tokens: 4096 },
    '### 本轮相关回忆\n- 用户喜欢咖啡',
    undefined,
    preset,
    lib.loadEnabledEntries(preset.id),
  );

  const userBlobs = result.filter(m => m.role === 'user' && typeof m.content === 'string').map(m => m.content);
  const glued = userBlobs.find(text => text.includes('<literary-styles>'));
  assert.ok(glued, '文风应仍在 user 条目里');
  assert.doesNotMatch(glued, /宝宝，这道题好难/, '示例对话不得粘进文风/人设 user');
  assert.doesNotMatch(glued, /用户喜欢咖啡/, '记忆不得粘进文风/人设 user');
  assert.match(glued, /## 角色性格/);
  assert.match(glued, /## 场景设定\n现实世界。/);

  const example = result.find(m => m.role === 'system' && typeof m.content === 'string' && m.content.includes('## 示例对话'));
  assert.ok(example, '示例对话应是一条独立消息');
  assert.match(example.content, /宝宝，这道题好难/);
  assert.match(example.content, /明明是完全没学过的知识点/, '多行 {{char}} 不得截断');
  assert.equal(result.filter(m => m.role === 'assistant').length, 1, '示例对话不得变成真实 assistant 轮次');
  assert.equal(result.find(m => m.role === 'assistant').content, '旧回答');

  const memory = result.find(m => m.role === 'system' && typeof m.content === 'string' && m.content.includes('用户喜欢咖啡'));
  assert.ok(memory);

  const currentHits = result.filter(m => typeof m.content === 'string' && m.content.includes('当前现场提问'));
  assert.equal(currentHits.length, 1, '当前输入只出现一次');
  assert.match(currentHits[0].content, /<now-player-input>[\s\S]*当前现场提问/);
});

test('RONG 形态：story_setting 开闭标签仍包住人设，场景有标题，示例对话不拆轮次', async () => {
  const preset = lib.createPreset({ name: 'rong-like' });
  lib.upsertEntry({ preset_id: preset.id, name: 'OpenSetting', role: 'user', content: '<story_setting>', sort_order: 10 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Desc', role: 'user', sort_order: 20, is_marker: true, marker_key: 'charDescription' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Scen', role: 'user', sort_order: 30, is_marker: true, marker_key: 'scenario' });
  lib.upsertEntry({ preset_id: preset.id, name: 'CloseSetting', role: 'user', content: '</story_setting>', sort_order: 40 });
  lib.upsertEntry({ preset_id: preset.id, name: 'HistOpen', role: 'user', content: '<story_history>', sort_order: 50 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Examples', role: 'system', sort_order: 60, is_marker: true, marker_key: 'dialogueExamples' });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', sort_order: 70, is_marker: true, marker_key: 'chatHistory' });
  lib.upsertEntry({ preset_id: preset.id, name: 'HistClose', role: 'user', content: '</story_history>', sort_order: 80 });
  lib.upsertEntry({
    preset_id: preset.id,
    name: 'Current',
    role: 'user',
    content: '<user_input>{{lastUserMessage}}</user_input>',
    sort_order: 90,
  });

  const result = await assembler.assemblePresetPrompt(
    makeCharacter({
      scenario: '现实世界。',
      example_dialogue: '{{user}}:宝宝，这道题好难，我好像都没学过这个知识点。\n{{char}}:（伸出手）\n\n“你呀。”',
    }),
    [
      makeMessage(1, 'user', '旧问题'),
      makeMessage(2, 'assistant', '旧回答'),
      makeMessage(3, 'user', '当前现场提问'),
    ],
    { ...DEFAULT_SETTINGS, show_timestamps: false, context_window: 131072, max_tokens: 4096 },
    '',
    undefined,
    preset,
    lib.loadEnabledEntries(preset.id),
  );

  const setting = result.find(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('<story_setting>'));
  assert.ok(setting, '世界设定开始应还在');
  assert.match(setting.content, /<story_setting>[\s\S]*## 场景设定\n现实世界。[\s\S]*<\/story_setting>/);
  assert.doesNotMatch(setting.content, /宝宝，这道题好难/);
  assert.match(setting.content, /你是露米/);

  const example = result.find(m => m.role === 'system' && typeof m.content === 'string' && m.content.includes('## 示例对话'));
  assert.ok(example);
  assert.match(example.content, /宝宝，这道题好难/);
  assert.match(example.content, /你呀。/);
  const historyBlock = result.find(m => m.role === 'system' && typeof m.content === 'string' && m.content.includes('<story_history>'));
  assert.ok(historyBlock);
  assert.match(historyBlock.content, /旧回答/);
  assert.doesNotMatch(historyBlock.content, /当前现场提问/);
  assert.equal(result.filter(m => m.role === 'assistant').length, 0, 'RONG 单块历史不应再拆出真实 assistant 轮次');
});

test('预设 lastUserMessage 形态下，相同记忆的续聊前缀保持稳定', async () => {
  const preset = lib.createPreset({ name: 'preset-prefix' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Desc', role: 'user', sort_order: 10, is_marker: true, marker_key: 'charDescription' });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', sort_order: 20, is_marker: true, marker_key: 'chatHistory' });
  lib.upsertEntry({
    preset_id: preset.id,
    name: 'Current',
    role: 'user',
    content: '<now-player-input>{{lastUserMessage}}</now-player-input>',
    sort_order: 30,
  });
  const character = makeCharacter({ example_dialogue: '' });
  const settings = { ...DEFAULT_SETTINGS, show_timestamps: true, context_window: 131072, max_tokens: 4096 };
  const timeA = { clientNowIso: '2026-08-30T01:57:00.000Z', timeZone: 'Asia/Tokyo' };
  const timeB = { clientNowIso: '2026-08-30T01:58:00.000Z', timeZone: 'Asia/Tokyo' };
  const settled = [
    makeMessage(1, 'user', '第一轮提问'),
    makeMessage(2, 'assistant', '第一轮回答'),
    makeMessage(3, 'user', '第二轮提问'),
  ];
  settled[0].created_at = '2026-08-30T01:40:00.000Z';
  settled[1].created_at = '2026-08-30T01:41:00.000Z';
  settled[2].created_at = '2026-08-30T01:50:00.000Z';

  const turnA = await assembler.assemblePresetPrompt(
    character, settled, settings, '### 本轮相关回忆\n- 用户不爱吃甜的', timeA, preset, lib.loadEnabledEntries(preset.id),
  );
  const turnB = await assembler.assemblePresetPrompt(
    character,
    [
      ...settled,
      { ...makeMessage(4, 'assistant', '第二轮回答'), created_at: '2026-08-30T01:51:00.000Z' },
      { ...makeMessage(5, 'user', '第三轮提问'), created_at: '2026-08-30T01:58:00.000Z' },
    ],
    settings,
    '### 本轮相关回忆\n- 用户不爱吃甜的',
    timeB,
    preset,
    lib.loadEnabledEntries(preset.id),
  );

  const lastUserA = [...turnA].reverse().find(m => m.role === 'user');
  const prefixA = turnA.slice(0, turnA.lastIndexOf(lastUserA));
  assert.ok(turnB.length > prefixA.length);
  for (let i = 0; i < prefixA.length; i += 1) {
    assert.deepEqual(turnA[i], turnB[i], `预设续聊前缀 messages[${i}] 被改写`);
  }
  assert.match(String(lastUserA.content), /第二轮提问/);
  assert.match(String([...turnB].reverse().find(m => m.role === 'user').content), /第三轮提问/);
});


for (const [label, attachments] of [
  ['纯文本', []],
  ['文本附件', [{ type: 'text', name: 'facts.txt', data: 'ATTACHMENT_UNIQUE_FACT' }]],
  ['图片附件', [{ type: 'image', name: 'tiny.png', data: 'data:image/png;base64,iVBORw0KGgo=', mimeType: 'image/png' }]],
  ['混合附件', [{ type: 'text', name: 'facts.txt', data: 'ATTACHMENT_UNIQUE_FACT' }, { type: 'image', name: 'tiny.png', data: 'data:image/png;base64,iVBORw0KGgo=', mimeType: 'image/png' }]],
]) {
  test(`lastUserMessage保留${label}且不误删depth=0 user注入`, async () => {
    const preset = lib.createPreset({ name: `macro-${label}` });
    lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', is_marker: true, marker_key: 'chatHistory', sort_order: 10 });
    lib.upsertEntry({ preset_id: preset.id, name: 'Current', role: 'user', content: '<input>{{lastUserMessage}}</input>', sort_order: 20 });
    lib.upsertEntry({ preset_id: preset.id, name: 'Injected', role: 'user', content: 'INJECTED_USER_UNIQUE', injection_position: 1, injection_depth: 0 });
    const current = makeMessage(1, 'user', 'QUESTION_UNIQUE');
    current.metadata = { attachments };
    const result = await assembler.assemblePresetPrompt(makeCharacter(), [current], { ...DEFAULT_SETTINGS, show_timestamps: false }, '', undefined, preset, lib.loadEnabledEntries(preset.id));
    const texts = result.flatMap(message => typeof message.content === 'string' ? [message.content] : message.content.filter(part => part.type === 'text').map(part => part.text)).join('\n');
    assert.equal((texts.match(/QUESTION_UNIQUE/g) || []).length, 1);
    assert.equal((texts.match(/INJECTED_USER_UNIQUE/g) || []).length, 1);
    if (attachments.some(a => a.type === 'text')) assert.equal((texts.match(/ATTACHMENT_UNIQUE_FACT/g) || []).length, 1);
    const images = result.flatMap(message => Array.isArray(message.content) ? message.content.filter(part => part.type === 'image_url') : []);
    assert.equal(images.length, attachments.filter(a => a.type === 'image').length);
  });
}


test('lastUserMessage仅在in-chat使用也不重复正文与文本附件', async () => {
  const preset = lib.createPreset({ name: 'in-chat-macro' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Current', role: 'user', content: '{{lastUserMessage}}', injection_position: 1, injection_depth: 0 });
  const current = makeMessage(1, 'user', 'QUESTION_ONLY_ONCE');
  current.metadata = { attachments: [{ type: 'text', name: 'facts.txt', data: 'ATTACH_ONLY_ONCE' }] };
  const result = await assembler.assemblePresetPrompt(makeCharacter(), [current], { ...DEFAULT_SETTINGS, show_timestamps: false }, '', undefined, preset, lib.loadEnabledEntries(preset.id));
  const text = result.map(message => message.content).join('\n');
  assert.equal((text.match(/QUESTION_ONLY_ONCE/g) || []).length, 1);
  assert.equal((text.match(/ATTACH_ONLY_ONCE/g) || []).length, 1);
});

test('lastUserMessage保留无法读取图片附件的说明', async () => {
  const preset = lib.createPreset({ name: 'missing-image-macro' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Current', role: 'user', content: '{{lastUserMessage}}', sort_order: 20 });
  const current = makeMessage(1, 'user', 'QUESTION_WITH_MISSING_IMAGE');
  current.metadata = { attachments: [{ type: 'image', name: 'audit-missing.png', url: '/api/files/attachments/audit-missing.png', mimeType: 'image/png' }] };
  const result = await assembler.assemblePresetPrompt(makeCharacter(), [current], { ...DEFAULT_SETTINGS, show_timestamps: false }, '', undefined, preset, lib.loadEnabledEntries(preset.id));
  const text = result.map(message => message.content).join('\n');
  assert.equal((text.match(/QUESTION_WITH_MISSING_IMAGE/g) || []).length, 1);
  assert.match(text, /audit-missing.png/);
});

for (const depth of [1, 2]) {
  for (const [label, attachments] of [
    ['纯文本', []],
    ['文本附件', [{ type: 'text', name: 'facts.txt', data: 'DEPTH_ATTACHMENT_FACT' }]],
    ['混合附件', [{ type: 'text', name: 'facts.txt', data: 'DEPTH_ATTACHMENT_FACT' }, { type: 'image', name: 'tiny.png', data: 'data:image/png;base64,iVBORw0KGgo=', mimeType: 'image/png' }]],
  ]) {
    test(`lastUserMessage的depth=${depth}按完整真实历史定位（${label}）`, async () => {
      const preset = lib.createPreset({ name: `macro-depth-${depth}-${label}` });
      lib.upsertEntry({ preset_id: preset.id, name: 'Current', role: 'user', content: '<current>{{lastUserMessage}}</current>', injection_position: 1, injection_depth: depth });
      lib.upsertEntry({ preset_id: preset.id, name: 'Tail', role: 'user', content: 'TAIL_INJECTION', injection_position: 1, injection_depth: 0 });
      const current = makeMessage(3, 'user', 'CURRENT_QUESTION');
      current.metadata = { attachments };
      const result = await assembler.assemblePresetPrompt(makeCharacter(), [
        makeMessage(1, 'user', 'PREVIOUS_QUESTION'),
        makeMessage(2, 'assistant', 'PREVIOUS_REPLY'),
        current,
      ], { ...DEFAULT_SETTINGS, show_timestamps: false }, '', undefined, preset, lib.loadEnabledEntries(preset.id));
      const text = result.flatMap(message => typeof message.content === 'string'
        ? [message.content]
        : message.content.filter(part => part.type === 'text').map(part => part.text)).join('\n');
      assert.equal((text.match(/CURRENT_QUESTION/g) || []).length, 1);
      assert.equal((text.match(/TAIL_INJECTION/g) || []).length, 1);
      assert.ok(text.indexOf('PREVIOUS_QUESTION') < text.indexOf('CURRENT_QUESTION'));
      if (depth === 1) assert.ok(text.indexOf('PREVIOUS_REPLY') < text.indexOf('CURRENT_QUESTION'), 'depth=1位于上一条assistant之后');
      else assert.ok(text.indexOf('CURRENT_QUESTION') < text.indexOf('PREVIOUS_REPLY'), 'depth=2位于上一条assistant之前');
      assert.ok(text.indexOf('TAIL_INJECTION') > text.indexOf('CURRENT_QUESTION'));
      if (attachments.some(attachment => attachment.type === 'text')) assert.equal((text.match(/DEPTH_ATTACHMENT_FACT/g) || []).length, 1);
      const images = result.flatMap(message => Array.isArray(message.content) ? message.content.filter(part => part.type === 'image_url') : []);
      assert.equal(images.length, attachments.filter(attachment => attachment.type === 'image').length);
    });
  }
}

// ── 作品片单：跟在记忆包后面占同一个位置，计入 baseTokens ──────────────────────
const WORKS_CATALOG = '## 用户的作品清单\n这是用户看过、在看和想看的作品。\n### 电影\n- 看过：《她》｜评分 9';
const CATALOG_MEMORY = '### 本轮相关回忆\n- 用户喜欢咖啡';

function presetSettings(overrides = {}) {
  return { ...DEFAULT_SETTINGS, show_timestamps: false, context_window: 131072, max_tokens: 4096, ...overrides };
}

function catalogMessages(result) {
  return result.filter(message => typeof message.content === 'string' && message.content.includes('用户的作品清单'));
}

test('作品片单在 memoryPackage 标记处紧跟记忆包，合成同一条消息', async () => {
  const { normalizeMemoryContextText } = require(path.join(root, 'src', 'lib', 'prompt-messages.ts'));
  const preset = lib.createPreset({ name: 'catalog-marker' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Pre', role: 'system', content: 'PRE_UNIQUE', sort_order: 10 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Mem', role: 'system', sort_order: 20, is_marker: true, marker_key: 'memoryPackage' });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', sort_order: 30, is_marker: true, marker_key: 'chatHistory' });

  const result = await assembler.assemblePresetPrompt(
    makeCharacter(), [makeMessage(1, 'user', 'CURRENT_INPUT')], presetSettings(), CATALOG_MEMORY, undefined,
    preset, lib.loadEnabledEntries(preset.id), { worksCatalogText: WORKS_CATALOG },
  );

  const slots = catalogMessages(result);
  assert.equal(slots.length, 1, '片单只出现一次');
  assert.equal(slots[0].role, 'system');
  assert.equal(slots[0].content, `${normalizeMemoryContextText(CATALOG_MEMORY)}\n\n${WORKS_CATALOG}`);
  const slotIndex = result.indexOf(slots[0]);
  assert.ok(result.findIndex(m => m.content === 'PRE_UNIQUE') < slotIndex, '片单在标记位置，不提前');
  assert.ok(slotIndex < result.findIndex(m => m.content === 'CURRENT_INPUT'), '片单在历史之前');
});

test('没有 memoryPackage 标记时片单跟记忆包一起作为历史前的 system 消息', async () => {
  const { normalizeMemoryContextText } = require(path.join(root, 'src', 'lib', 'prompt-messages.ts'));
  const preset = lib.createPreset({ name: 'catalog-no-marker' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Only', role: 'user', content: '普通预设内容', sort_order: 10 });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', sort_order: 20, is_marker: true, marker_key: 'chatHistory' });

  const result = await assembler.assemblePresetPrompt(
    makeCharacter(), [makeMessage(1, 'user', 'CURRENT_INPUT')], presetSettings(), CATALOG_MEMORY, undefined,
    preset, lib.loadEnabledEntries(preset.id), { worksCatalogText: WORKS_CATALOG },
  );

  const slots = catalogMessages(result);
  assert.equal(slots.length, 1);
  assert.equal(slots[0].role, 'system');
  assert.equal(slots[0].content, `${normalizeMemoryContextText(CATALOG_MEMORY)}\n\n${WORKS_CATALOG}`);
  assert.ok(result.indexOf(slots[0]) < result.findIndex(m => m.content === 'CURRENT_INPUT'));
});

test('记忆为空时片单单独占记忆位置（有标记和无标记两种）', async () => {
  for (const withMarker of [true, false]) {
    const preset = lib.createPreset({ name: `catalog-empty-memory-${withMarker}` });
    lib.upsertEntry({ preset_id: preset.id, name: 'Pre', role: 'system', content: 'PRE_UNIQUE', sort_order: 10 });
    if (withMarker) {
      lib.upsertEntry({ preset_id: preset.id, name: 'Mem', role: 'user', sort_order: 20, is_marker: true, marker_key: 'memoryPackage' });
    }
    lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', sort_order: 30, is_marker: true, marker_key: 'chatHistory' });

    const result = await assembler.assemblePresetPrompt(
      makeCharacter(), [makeMessage(1, 'assistant', 'PREVIOUS_REPLY'), makeMessage(2, 'user', 'CURRENT_INPUT')],
      presetSettings(), '', undefined, preset, lib.loadEnabledEntries(preset.id), { worksCatalogText: WORKS_CATALOG },
    );

    const slots = catalogMessages(result);
    assert.equal(slots.length, 1, `withMarker=${withMarker}`);
    assert.equal(slots[0].content, WORKS_CATALOG, '没有记忆时不加记忆标题，也不加多余空行');
    assert.equal(slots[0].role, withMarker ? 'user' : 'system', '标记处沿用条目的 role');
    assert.ok(!result.some(m => typeof m.content === 'string' && m.content.includes('## 记忆上下文')));
  }
});

test('片单为空时预设请求逐字节不变', async () => {
  for (const withMarker of [true, false]) {
    const preset = lib.createPreset({ name: `catalog-empty-${withMarker}` });
    lib.upsertEntry({ preset_id: preset.id, name: 'Pre', role: 'system', content: 'PRE_UNIQUE', sort_order: 10 });
    if (withMarker) {
      lib.upsertEntry({ preset_id: preset.id, name: 'Mem', role: 'system', sort_order: 20, is_marker: true, marker_key: 'memoryPackage' });
    }
    lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', sort_order: 30, is_marker: true, marker_key: 'chatHistory' });
    const entries = lib.loadEnabledEntries(preset.id);
    for (const memory of [CATALOG_MEMORY, '']) {
      const messages = [makeMessage(1, 'user', 'CURRENT_INPUT')];
      const without = await assembler.assemblePresetPrompt(makeCharacter(), messages, presetSettings(), memory, undefined, preset, entries);
      const empty = await assembler.assemblePresetPrompt(
        makeCharacter(), messages, presetSettings(), memory, undefined, preset, entries, { worksCatalogText: '' },
      );
      assert.deepEqual(empty, without, `withMarker=${withMarker} memory=${Boolean(memory)}`);
    }
  }
});

test('片单计入预设的 baseTokens：片单很大时裁掉旧历史，但保留当前 user', async () => {
  const bigCatalog = `${WORKS_CATALOG}\n${'- 看过：《很长的片名》｜评分 8\n'.repeat(400)}`;
  for (const withMarker of [true, false]) {
    const preset = lib.createPreset({ name: `catalog-budget-${withMarker}` });
    if (withMarker) {
      lib.upsertEntry({ preset_id: preset.id, name: 'Mem', role: 'system', sort_order: 10, is_marker: true, marker_key: 'memoryPackage' });
    }
    lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', sort_order: 20, is_marker: true, marker_key: 'chatHistory' });
    const entries = lib.loadEnabledEntries(preset.id);
    const messages = [
      makeMessage(1, 'user', `OLD_QUESTION ${'内容 '.repeat(100)}`),
      makeMessage(2, 'assistant', `OLD_REPLY ${'内容 '.repeat(100)}`),
      makeMessage(3, 'user', 'CURRENT_INPUT'),
    ];
    const settings = presetSettings({ context_window: 3000, max_tokens: 100 });
    const flatten = result => result.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n');

    const without = flatten(await assembler.assemblePresetPrompt(makeCharacter(), messages, settings, '', undefined, preset, entries));
    assert.match(without, /OLD_QUESTION/, '样本必须让旧历史在没有片单时放得下，否则测不出来');

    const withCatalog = flatten(await assembler.assemblePresetPrompt(
      makeCharacter(), messages, settings, '', undefined, preset, entries, { worksCatalogText: bigCatalog },
    ));
    assert.doesNotMatch(withCatalog, /OLD_QUESTION|OLD_REPLY/, `withMarker=${withMarker}：片单没计入 baseTokens`);
    assert.match(withCatalog, /CURRENT_INPUT/);
    assert.ok(withCatalog.includes(bigCatalog), '片单本身不被截断');
  }
});

// ── show_timestamps: true 下 {{lastUserMessage}} 结构化元数据摘除 ────────────────────

const TIMESTAMP_ONLY_RE = /^\[\d{4}-\d{2}-\d{2}\s+\w+\s+\d{2}:\d{2}\]$/;
const TOKYO_TIME = { clientNowIso: '2026-08-30T01:58:00.000Z', timeZone: 'Asia/Tokyo' };

function flattenTexts(result) {
  return result.flatMap(message => (typeof message.content === 'string'
    ? [message.content]
    : message.content.filter(part => part.type === 'text').map(part => part.text)));
}

function assertCleanChatMessages(result) {
  for (const message of result) {
    assert.deepEqual(
      Object.keys(message).sort(),
      ['content', 'role'],
      '序列化给上游模型的 ChatMessage 只能包含 role 和 content',
    );
  }
}

test('show_timestamps=true 时 {{lastUserMessage}} 完整摘除原历史轮次且不留孤儿时间戳', async () => {
  const preset = lib.createPreset({ name: 'ts-strip-normal' });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', is_marker: true, marker_key: 'chatHistory', sort_order: 10 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Current', role: 'system', content: '<input>{{lastUserMessage}}</input>', sort_order: 20 });

  const messages = [
    { ...makeMessage(1, 'user', '上一轮提问'), created_at: '2026-08-30T01:40:00.000Z' },
    { ...makeMessage(2, 'assistant', '上一轮回答'), created_at: '2026-08-30T01:41:00.000Z' },
    { ...makeMessage(3, 'user', '本轮正常输入'), created_at: '2026-08-30T01:50:00.000Z' },
  ];

  const result = await assembler.assemblePresetPrompt(
    makeCharacter(),
    messages,
    { ...DEFAULT_SETTINGS, show_timestamps: true },
    '',
    TOKYO_TIME,
    preset,
    lib.loadEnabledEntries(preset.id),
  );

  assertCleanChatMessages(result);
  const texts = flattenTexts(result);
  assert.equal(texts.join('\n').match(/本轮正常输入/g)?.length, 1, '本轮输入只出现在宏条目中一次');
  assert.equal(
    result.filter(m => m.role === 'user' && typeof m.content === 'string' && TIMESTAMP_ONLY_RE.test(m.content.trim())).length,
    0,
    '不应残留仅含时间戳的孤儿 user 轮次',
  );
  assert.equal(
    texts.some(t => t.includes('[2026-08-30 Sun 10:50]')),
    false,
    '被宏摘除的当前轮次不应保留时间戳前缀',
  );
  assert.ok(texts.some(t => t.includes('[2026-08-30 Sun 10:40] 上一轮提问')), '更早的历史仍保留时间戳');
});

for (const shortReply of ['1', '2', '2026', 'Sun']) {
  test(`show_timestamps=true 时短回复 "${shortReply}" 不破坏时间戳也不重复正文`, async () => {
    const preset = lib.createPreset({ name: `ts-strip-short-${shortReply}` });
    lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', is_marker: true, marker_key: 'chatHistory', sort_order: 10 });
    lib.upsertEntry({ preset_id: preset.id, name: 'Current', role: 'system', content: '<input>{{lastUserMessage}}</input>', sort_order: 20 });

    const messages = [
      { ...makeMessage(1, 'user', '更早的问题'), created_at: '2026-08-30T01:40:00.000Z' },
      { ...makeMessage(2, 'assistant', '更早的回答'), created_at: '2026-08-30T01:41:00.000Z' },
      { ...makeMessage(3, 'user', shortReply), created_at: '2026-08-30T01:50:00.000Z' },
    ];

    const result = await assembler.assemblePresetPrompt(
      makeCharacter(),
      messages,
      { ...DEFAULT_SETTINGS, show_timestamps: true },
      '',
      TOKYO_TIME,
      preset,
      lib.loadEnabledEntries(preset.id),
    );

    assertCleanChatMessages(result);
    const userMessages = result.filter(m => m.role === 'user');
    assert.equal(userMessages.length, 1, '被宏消费的短回复轮次应被完整删除，只保留更早的 user 历史');
    assert.equal(userMessages[0].content, '[2026-08-30 Sun 10:40] 更早的问题');
    const macroEntry = result.find(m => m.role === 'system' && typeof m.content === 'string' && m.content.includes('<input>'));
    assert.ok(macroEntry, '应存在承载 {{lastUserMessage}} 的系统条目');
    assert.equal(macroEntry.content, `<input>${shortReply}</input>`);
  });
}

test('show_timestamps=true 时非法 created_at 回退字符串也能干净摘除', async () => {
  const preset = lib.createPreset({ name: 'ts-strip-invalid-date' });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', is_marker: true, marker_key: 'chatHistory', sort_order: 10 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Current', role: 'system', content: '<input>{{lastUserMessage}}</input>', sort_order: 20 });

  const current = { ...makeMessage(1, 'user', 'INVALID_DATE_USER_TEXT'), created_at: 'not-a-valid-date-fallback' };
  const result = await assembler.assemblePresetPrompt(
    makeCharacter(),
    [current],
    { ...DEFAULT_SETTINGS, show_timestamps: true },
    '',
    TOKYO_TIME,
    preset,
    lib.loadEnabledEntries(preset.id),
  );

  assertCleanChatMessages(result);
  assert.equal(
    result.some(m => m.role === 'user' && typeof m.content === 'string' && TIMESTAMP_ONLY_RE.test(m.content.trim())),
    false,
    '非法时间前缀不应残留成 user 轮次',
  );
  const joined = flattenTexts(result).join('\n');
  assert.equal(joined.includes('not-a-valid-date-fallback'), false, '不应残留非法时间戳前缀');
  assert.equal((joined.match(/INVALID_DATE_USER_TEXT/g) || []).length, 1);
});

for (const [label, attachments] of [
  ['文本附件', [{ type: 'text', name: 'facts.txt', data: 'TS_TEXT_ATT_FACT' }]],
  ['图片附件', [{ type: 'image', name: 'tiny.png', data: 'data:image/png;base64,iVBORw0KGgo=', mimeType: 'image/png' }]],
  ['混合附件', [{ type: 'text', name: 'facts.txt', data: 'TS_TEXT_ATT_FACT' }, { type: 'image', name: 'tiny.png', data: 'data:image/png;base64,iVBORw0KGgo=', mimeType: 'image/png' }]],
]) {
  test(`show_timestamps=true 时 {{lastUserMessage}} 正确处理${label}且不残留时间戳`, async () => {
    const preset = lib.createPreset({ name: `ts-strip-${label}` });
    lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', is_marker: true, marker_key: 'chatHistory', sort_order: 10 });
    lib.upsertEntry({ preset_id: preset.id, name: 'Current', role: 'system', content: '<input>{{lastUserMessage}}</input>', sort_order: 20 });

    const current = { ...makeMessage(1, 'user', 'TS_ATT_QUESTION'), created_at: '2026-08-30T01:50:00.000Z' };
    current.metadata = { attachments };
    const result = await assembler.assemblePresetPrompt(
      makeCharacter(),
      [current],
      { ...DEFAULT_SETTINGS, show_timestamps: true },
      '',
      TOKYO_TIME,
      preset,
      lib.loadEnabledEntries(preset.id),
    );

    assertCleanChatMessages(result);
    const joined = flattenTexts(result).join('\n');
    assert.equal(joined.includes('[2026-08-30 Sun 10:50]'), false, '不应残留时间戳前缀');
    assert.equal((joined.match(/TS_ATT_QUESTION/g) || []).length, 1);
    if (attachments.some(a => a.type === 'text')) {
      assert.equal((joined.match(/TS_TEXT_ATT_FACT/g) || []).length, 1);
    }
    const images = result.flatMap(m => Array.isArray(m.content) ? m.content.filter(p => p.type === 'image_url') : []);
    assert.equal(images.length, attachments.filter(a => a.type === 'image').length);
    if (!attachments.some(a => a.type === 'image')) {
      for (const user of result.filter(m => m.role === 'user')) {
        assert.ok(!String(user.content).includes('[2026-08-30 Sun 10:50]') && !String(user.content).includes('TS_ATT_QUESTION'),
          '原轮次正文与时间戳应完整摘除，不残留在任何 user 上');
      }
    } else {
      const imageUser = result.find(m => m.role === 'user' && Array.isArray(m.content));
      assert.ok(imageUser, '含图片时保留多模态 user 轮次');
      assert.equal(
        imageUser.content.filter(p => p.type === 'text').length,
        0,
        '仅剩图片时不应保留空文本或时间戳文本 part',
      );
    }
  });
}

test('show_timestamps=true 时保留不可读图片说明与联网搜索块且丢弃时间戳和已消费正文', async () => {
  const preset = lib.createPreset({ name: 'ts-strip-preserved-blocks' });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', is_marker: true, marker_key: 'chatHistory', sort_order: 10 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Current', role: 'system', content: '<input>{{lastUserMessage}}</input>', sort_order: 20 });

  // 1) 纯文本 + 联网资料 + 不可读图片
  const textAndSearch = {
    ...makeMessage(1, 'user', 'SEARCH_AND_MISSING_IMG_Q'),
    created_at: '2026-08-30T01:50:00.000Z',
    metadata: {
      attachments: [{ type: 'image', name: 'missing-ts.png', url: '/api/files/attachments/missing-ts.png', mimeType: 'image/png' }],
      web_search: { summary: 'WEB_SEARCH_UNIQUE_SUMMARY', sources: [], queries: ['test'], searched_at: '2026-08-30T01:50:00.000Z' },
    },
  };
  const res1 = await assembler.assemblePresetPrompt(
    makeCharacter(),
    [textAndSearch],
    { ...DEFAULT_SETTINGS, show_timestamps: true },
    '',
    TOKYO_TIME,
    preset,
    lib.loadEnabledEntries(preset.id),
  );
  assertCleanChatMessages(res1);
  const user1 = res1.find(m => m.role === 'user');
  assert.ok(user1 && typeof user1.content === 'string', '应保留含联网资料与不可读图片说明的 user 轮次');
  assert.equal(user1.content.includes('[2026-08-30 Sun 10:50]'), false, '不应残留时间戳');
  assert.equal(user1.content.includes('SEARCH_AND_MISSING_IMG_Q'), false, '原轮次不应重复已消费正文');
  assert.match(user1.content, /WEB_SEARCH_UNIQUE_SUMMARY/);
  assert.match(user1.content, /missing-ts\.png/);
  assert.equal((flattenTexts(res1).join('\n').match(/SEARCH_AND_MISSING_IMG_Q/g) || []).length, 1);

  // 2) 可读图片 + 联网资料（多模态保留）
  const imageAndSearch = {
    ...makeMessage(2, 'user', 'IMAGE_AND_SEARCH_Q'),
    created_at: '2026-08-30T01:52:00.000Z',
    metadata: {
      attachments: [{ type: 'image', name: 'ok.png', data: 'data:image/png;base64,iVBORw0KGgo=', mimeType: 'image/png' }],
      web_search: { summary: 'MULTIMODAL_SEARCH_SUMMARY', sources: [], queries: ['test'], searched_at: '2026-08-30T01:52:00.000Z' },
    },
  };
  const res2 = await assembler.assemblePresetPrompt(
    makeCharacter(),
    [imageAndSearch],
    { ...DEFAULT_SETTINGS, show_timestamps: true },
    '',
    TOKYO_TIME,
    preset,
    lib.loadEnabledEntries(preset.id),
  );
  assertCleanChatMessages(res2);
  const user2 = res2.find(m => m.role === 'user');
  assert.ok(user2 && Array.isArray(user2.content), '含可读图片和联网资料时应保留多模态数组');
  const textParts2 = user2.content.filter(p => p.type === 'text');
  const imageParts2 = user2.content.filter(p => p.type === 'image_url');
  assert.equal(textParts2.length, 1);
  assert.equal(imageParts2.length, 1);
  assert.equal(textParts2[0].text.includes('[2026-08-30 Sun 10:52]'), false, '多模态 text part 不应残留时间戳');
  assert.equal(textParts2[0].text.includes('IMAGE_AND_SEARCH_Q'), false, '多模态 text part 不应重复正文');
  assert.match(textParts2[0].text, /MULTIMODAL_SEARCH_SUMMARY/);
  assert.equal((flattenTexts(res2).join('\n').match(/IMAGE_AND_SEARCH_Q/g) || []).length, 1);
});

for (const depth of [0, 1, 2]) {
  test(`show_timestamps=true 时 in-chat depth=${depth} 注入位置保持不变且不留孤儿时间戳`, async () => {
    const preset = lib.createPreset({ name: `ts-depth-${depth}` });
    lib.upsertEntry({ preset_id: preset.id, name: 'Current', role: 'user', content: '<current>{{lastUserMessage}}</current>', injection_position: 1, injection_depth: depth });
    lib.upsertEntry({ preset_id: preset.id, name: 'Tail', role: 'user', content: 'TAIL_MARKER', injection_position: 1, injection_depth: 0, injection_order: 1 });

    const messages = [
      { ...makeMessage(1, 'user', 'PREV_Q'), created_at: '2026-08-30T01:40:00.000Z' },
      { ...makeMessage(2, 'assistant', 'PREV_A'), created_at: '2026-08-30T01:41:00.000Z' },
      { ...makeMessage(3, 'user', '2026'), created_at: '2026-08-30T01:50:00.000Z' },
    ];

    const result = await assembler.assemblePresetPrompt(
      makeCharacter(),
      messages,
      { ...DEFAULT_SETTINGS, show_timestamps: true },
      '',
      TOKYO_TIME,
      preset,
      lib.loadEnabledEntries(preset.id),
    );

    assertCleanChatMessages(result);
    const joined = flattenTexts(result).join('\n');
    assert.equal(joined.includes('[2026-08-30 Sun 10:50]'), false, '当前轮次时间戳应被完整摘除');
    assert.equal((joined.match(/<current>2026<\/current>/g) || []).length, 1);
    assert.equal((joined.match(/TAIL_MARKER/g) || []).length, 1);
    assert.ok(joined.indexOf('PREV_Q') < joined.indexOf('<current>2026</current>'));
    if (depth === 0 || depth === 1) {
      assert.ok(joined.indexOf('PREV_A') < joined.indexOf('<current>2026</current>'), `depth=${depth} 应位于上一条 assistant 之后`);
    } else {
      assert.ok(joined.indexOf('<current>2026</current>') < joined.indexOf('PREV_A'), 'depth=2 应位于上一条 assistant 之前');
    }
  });
}

test('show_timestamps=true 时 {{lastUserMessage}} 移入 system 后 lastUserIsStale 判定正常生效', async () => {
  const preset = lib.createPreset({ name: 'ts-stale-user' });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', is_marker: true, marker_key: 'chatHistory', sort_order: 10 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Current', role: 'system', content: '<current>{{lastUserMessage}}</current>', sort_order: 20 });

  const messages = [
    { ...makeMessage(1, 'user', '旧问题'), created_at: '2026-08-30T01:40:00.000Z' },
    { ...makeMessage(2, 'assistant', '旧回答'), created_at: '2026-08-30T01:41:00.000Z' },
    { ...makeMessage(3, 'user', '新问题'), created_at: '2026-08-30T01:50:00.000Z' },
  ];

  // 有行为药丸时：因最后一条历史 user 已过时，行为药丸应作为独立新 user 追加，而不挂在旧问题或孤儿时间戳上
  const withPill = await assembler.assemblePresetPrompt(
    makeCharacter(),
    messages,
    { ...DEFAULT_SETTINGS, show_timestamps: true },
    '',
    TOKYO_TIME,
    preset,
    lib.loadEnabledEntries(preset.id),
    { behaviorPillText: 'BEHAVIOR_PILL_UNIQUE' },
  );
  assertCleanChatMessages(withPill);
  const oldUser = withPill.find(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('旧问题'));
  assert.ok(oldUser && !oldUser.content.includes('BEHAVIOR_PILL_UNIQUE'), '行为药丸不应挂在旧 user 消息上');
  const pillUser = withPill.at(-1);
  assert.equal(pillUser.role, 'user');
  assert.equal(pillUser.content, 'BEHAVIOR_PILL_UNIQUE');

  // 无行为药丸但开启回复建议时：onStaleUser 应识别旧 user，且回复提醒不挂到旧 user 上
  let reportedStale;
  const withReplyReminder = await assembler.assemblePresetPrompt(
    makeCharacter({ reply_suggestions_enabled: true }),
    messages,
    { ...DEFAULT_SETTINGS, show_timestamps: true },
    '',
    TOKYO_TIME,
    preset,
    lib.loadEnabledEntries(preset.id),
    { onStaleUser: user => { reportedStale = user; } },
  );
  assertCleanChatMessages(withReplyReminder);
  assert.ok(reportedStale, '应通过 onStaleUser 报告旧 user');
  assert.equal(reportedStale.content, '[2026-08-30 Sun 10:40] 旧问题');
  assert.equal(String(reportedStale.content).includes('[REPLIES]'), false, '回复提醒不应挂到旧 user 上');
});

// ── 当前轮 user 被 {{lastUserMessage}} 搬进 system 后的收尾归属 ────────────────────

const INLINE_IMAGE_USER_MARK = '在以上角色对话正文之后';

for (const show_timestamps of [true, false]) {
  for (const withPill of [false, true]) {
    test(`当前轮 user 移入 system 时生图指令不挂到旧 user（show_timestamps=${show_timestamps}, pill=${withPill}）`, async () => {
      const preset = lib.createPreset({ name: `system-last-user-image-${show_timestamps}-${withPill}` });
      lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', is_marker: true, marker_key: 'chatHistory', sort_order: 10 });
      lib.upsertEntry({ preset_id: preset.id, name: 'Current', role: 'system', content: '<input>{{lastUserMessage}}</input>', sort_order: 20 });

      const result = await assembler.assemblePresetPrompt(
        makeCharacter(),
        [
          { ...makeMessage(1, 'user', 'OLD_USER_TURN'), created_at: '2026-08-30T01:40:00.000Z' },
          { ...makeMessage(2, 'assistant', 'OLD_ASSISTANT_TURN'), created_at: '2026-08-30T01:41:00.000Z' },
          { ...makeMessage(3, 'user', 'CURRENT_USER_TURN'), created_at: '2026-08-30T01:50:00.000Z' },
        ],
        {
          ...DEFAULT_SETTINGS,
          show_timestamps,
          image_gen: { ...DEFAULT_SETTINGS.image_gen, enabled: true, inline_prompt: true, inline_prompt_position: 'last_user' },
        },
        '',
        TOKYO_TIME,
        preset,
        lib.loadEnabledEntries(preset.id),
        withPill ? { behaviorPillText: 'CURRENT_TURN_PILL' } : undefined,
      );

      assertCleanChatMessages(result);
      const texts = flattenTexts(result);
      const macroIdx = texts.findIndex(text => text.includes('<input>CURRENT_USER_TURN</input>'));
      assert.ok(macroIdx >= 0, '宏 system 条目应包含本轮原话');
      const oldUser = result.find(m => m.role === 'user' && texts[result.indexOf(m)].includes('OLD_USER_TURN'));
      assert.ok(oldUser, '旧 user 历史应保留');
      const oldText = typeof oldUser.content === 'string' ? oldUser.content : '';
      assert.equal(oldText.includes(INLINE_IMAGE_USER_MARK), false, '生图指令不得挂到更早的旧 user 上');
      assert.equal(oldText.includes('CURRENT_TURN_PILL'), false, '行为药丸不得挂到更早的旧 user 上');

      const imageMessages = result.filter(m => flattenTexts([m]).some(t => t.includes(INLINE_IMAGE_USER_MARK) && m.role === 'user'));
      assert.equal(imageMessages.length, 1, '完整生图指令应恰好挂在一条 user 消息上');
      assert.ok(result.indexOf(imageMessages[0]) > macroIdx, '承载生图指令的 user 应位于本轮宏内容之后（属于当前轮）');
      if (withPill) {
        assert.ok(flattenTexts([imageMessages[0]]).join('\n').includes('CURRENT_TURN_PILL'), '有药丸时药丸与生图指令应同挂本轮新 user');
      }
    });

    test(`当前轮 user 移入 system 的新对话首轮至少有一条 user（show_timestamps=${show_timestamps}, inline=${withPill}）`, async () => {
      const preset = lib.createPreset({ name: `first-turn-no-user-${show_timestamps}-${withPill}` });
      lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', is_marker: true, marker_key: 'chatHistory', sort_order: 10 });
      lib.upsertEntry({ preset_id: preset.id, name: 'Current', role: 'system', content: '<input>{{lastUserMessage}}</input>', sort_order: 20 });

      const result = await assembler.assemblePresetPrompt(
        makeCharacter(),
        [{ ...makeMessage(1, 'user', 'FIRST_TURN_USER_WORDS'), created_at: '2026-08-30T01:50:00.000Z' }],
        {
          ...DEFAULT_SETTINGS,
          show_timestamps,
          image_gen: { ...DEFAULT_SETTINGS.image_gen, enabled: withPill, inline_prompt: withPill, inline_prompt_position: 'last_user' },
        },
        '',
        TOKYO_TIME,
        preset,
        lib.loadEnabledEntries(preset.id),
      );

      assertCleanChatMessages(result);
      const users = result.filter(m => m.role === 'user');
      assert.ok(users.length >= 1, '新对话首轮请求里不能一条 user 都没有');
      for (const user of users) {
        assert.equal(flattenTexts([user]).some(t => TIMESTAMP_ONLY_RE.test(t.trim())), false, '不能只剩孤儿时间戳 user');
      }
      const joined = flattenTexts(result).join('\n');
      assert.ok(joined.includes('FIRST_TURN_USER_WORDS'), '本轮原话仍在请求中');
      if (withPill) {
        const imgUsers = users.filter(u => flattenTexts([u]).some(t => t.includes(INLINE_IMAGE_USER_MARK)));
        assert.equal(imgUsers.length, 1, '首轮开启生图时完整生图指令也不能丢失');
      }
    });
  }
}

test('buildHistoryMessages 元数据只保留收尾需要的字段，不含 timestampPrefix 与 macroBody', async () => {
  const { buildHistoryMessages } = require('@/lib/prompt-messages');
  const current = { ...makeMessage(1, 'user', '正文'), created_at: '2026-08-30T01:50:00.000Z' };
  const { history, metadata } = await buildHistoryMessages(
    [current],
    { ...DEFAULT_SETTINGS, show_timestamps: true },
    TOKYO_TIME,
    0,
  );
  assert.equal(history.length, 1);
  for (const meta of metadata.values()) {
    assert.deepEqual(Object.keys(meta).sort(), ['unreadableImageNotes', 'webSearchBlock']);
  }
});


// ============================================================
// charOtherInfo marker / fallback / token 预算 & dialogueExamples 统一渲染
// ============================================================

test('无 charOtherInfo 标记时：兜底注入到末尾 system 指令块中并替换宏，不单独切分 user 段', async () => {
  const preset = lib.createPreset({ name: 'other-info-fallback-tail-system' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Desc', role: 'user', sort_order: 10, is_marker: true, marker_key: 'charDescription' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Scen', role: 'user', sort_order: 20, is_marker: true, marker_key: 'scenario' });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', sort_order: 30, is_marker: true, marker_key: 'chatHistory' });

  const character = makeCharacter({
    other_info: '【历史后置指令】\n{{char}}绝不能对{{user}}说谎。',
  });
  const result = await assembler.assemblePresetPrompt(
    character,
    [makeMessage(1, 'user', '你好')],
    presetSettings(),
    '',
    undefined,
    preset,
    lib.listEntries(preset.id),
    { userName: '林晚' },
  );

  // 普通路径里 other_info 本来就在 system 块；预设路径兜底放进末尾已有的 system 行为块，
  // 既不单独插入 system 消息切断 user 人设段，也让 ChatSquash 边界与 master 一致。
  assert.equal(
    result.filter(m => m.role === 'system' && m.content !== assembler.PRESET_SEGMENT_SEAM && String(m.content).trim() !== '').length,
    1,
    '非空 system 消息只有末尾指令块一条，不额外新增承载 other_info 的独立 system 消息',
  );
  const last = result.at(-1);
  assert.equal(last.role, 'system');
  assert.ok(last.content.includes('## 其他补充信息\n【历史后置指令】\n露米绝不能对林晚说谎。'));
  assert.ok(last.content.indexOf('## 其他补充信息') < last.content.indexOf('## 行为要求'));
  const descIdx = result.findIndex(m => typeof m.content === 'string' && m.content.includes('一位两百岁的吸血鬼'));
  const scenIdx = result.findIndex(m => typeof m.content === 'string' && m.content.includes('## 场景设定'));
  const userIdx = result.findIndex(m => m.role === 'user' && m.content === '你好');
  assert.ok(descIdx >= 0 && scenIdx >= descIdx, 'charDescription 与 scenario 在同一段 user 中且不被 system 隔断');
  assert.ok(result[descIdx].content.indexOf('一位两百岁的吸血鬼') < result[descIdx].content.indexOf('## 场景设定'));
  assert.ok(result.slice(scenIdx + 1, userIdx).every(m => m.content === assembler.PRESET_SEGMENT_SEAM),
    'scenario 与当前 user 之间至多只有 master 的零宽隔离缝，没有承载 other_info 的 system');
});

test('无 charOtherInfo 且无 charDescription 时：兜底注入在末尾 system 块', async () => {
  const preset = lib.createPreset({ name: 'other-info-fallback-before-history' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Intro', role: 'user', content: '开篇指令', sort_order: 10 });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', sort_order: 20, is_marker: true, marker_key: 'chatHistory' });

  const result = await assembler.assemblePresetPrompt(
    makeCharacter({ other_info: '{{char}}的禁忌：不要提及白天。' }),
    [makeMessage(1, 'user', 'CURRENT_INPUT')],
    presetSettings(),
    '### 本轮相关回忆\n- 记忆片段',
    undefined,
    preset,
    lib.listEntries(preset.id),
  );

  const otherIdx = result.findIndex(m => typeof m.content === 'string' && m.content.includes('## 其他补充信息'));
  const behaviorIdx = result.findIndex(m => typeof m.content === 'string' && m.content.includes('## 行为要求'));
  assert.ok(otherIdx >= 0 && otherIdx === behaviorIdx, 'other_info 与行为要求合并在末尾同一条 system');
  assert.match(result[otherIdx].content, /## 其他补充信息\n露米的禁忌：不要提及白天。/);
});

test('启用 charOtherInfo 标记时：按标记位置和 role 渲染，不额外插入隔离缝，也不重复兜底', async () => {
  const preset = lib.createPreset({ name: 'other-info-marker-enabled' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Desc', role: 'user', sort_order: 10, is_marker: true, marker_key: 'charDescription' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Scen', role: 'user', sort_order: 20, is_marker: true, marker_key: 'scenario' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Other', role: 'user', sort_order: 30, is_marker: true, marker_key: 'charOtherInfo' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Tail', role: 'user', content: '尾部规则', sort_order: 40 });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', sort_order: 50, is_marker: true, marker_key: 'chatHistory' });

  const result = await assembler.assemblePresetPrompt(
    makeCharacter({ other_info: '{{char}}要照顾{{user}}的情绪。' }),
    [makeMessage(1, 'user', 'CURRENT_INPUT')],
    presetSettings(),
    '',
    undefined,
    preset,
    lib.listEntries(preset.id),
    { userName: '小满' },
  );

  const otherHits = result.filter(m => typeof m.content === 'string' && m.content.includes('## 其他补充信息'));
  assert.equal(otherHits.length, 1, '有标记时只注入一次，不触发兜底');
  assert.equal(otherHits[0].role, 'user', '沿用 charOtherInfo 标记条目的 role');
  assert.ok(otherHits[0].content.includes('## 其他补充信息\n露米要照顾小满的情绪。'));

  const scenIdx = result.findIndex(m => typeof m.content === 'string' && m.content.includes('## 场景设定'));
  const otherIdx = result.findIndex(m => typeof m.content === 'string' && m.content.includes('## 其他补充信息'));
  const tailIdx = result.findIndex(m => typeof m.content === 'string' && m.content.includes('尾部规则'));
  assert.ok(scenIdx >= 0 && scenIdx <= otherIdx && otherIdx <= tailIdx, '按 sort_order 放在 scenario 与尾部规则之间');
  assert.ok(result.slice(scenIdx, tailIdx).every(m => m.role === 'user'), 'charOtherInfo 标记段与前后 user 之间没有零宽 system 分隔');
  assert.ok(otherHits[0].content.includes('## 场景设定') && otherHits[0].content.includes('尾部规则'), '相邻 user 条目自然衔接不被切碎');
});

test('显式禁用 charOtherInfo 标记时：省略 other_info 且不触发兜底（含 assembleChatPrompt 端到端）', async () => {
  const { assembleChatPrompt } = require('@/lib/chat-prompt');
  const preset = lib.createPreset({ name: 'other-info-marker-disabled' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Desc', role: 'user', sort_order: 10, is_marker: true, marker_key: 'charDescription' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Other', role: 'system', sort_order: 20, is_marker: true, marker_key: 'charOtherInfo', enabled: false });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', sort_order: 30, is_marker: true, marker_key: 'chatHistory' });

  const character = makeCharacter({
    active_preset_id: preset.id,
    other_info: '不应注入的补充规则',
  });
  const messages = [makeMessage(1, 'user', '你好')];

  const direct = await assembler.assemblePresetPrompt(
    character, messages, presetSettings(), '', undefined, preset, lib.listEntries(preset.id),
  );
  assert.ok(!direct.some(m => typeof m.content === 'string' && m.content.includes('不应注入的补充规则')));

  const e2e = await assembleChatPrompt({
    character,
    messages,
    settings: presetSettings(),
    memories: '',
    memoryIsStable: true,
    worksCatalogText: '',
    generationType: 'normal',
  });
  assert.ok(!e2e.messages.some(m => typeof m.content === 'string' && m.content.includes('不应注入的补充规则')));
});

test('other_info 为空或纯空白时：不产生多余消息，输出逐字节一致', async () => {
  for (const withMarker of [true, false]) {
    const preset = lib.createPreset({ name: `other-info-empty-${withMarker}` });
    lib.upsertEntry({ preset_id: preset.id, name: 'Desc', role: 'user', sort_order: 10, is_marker: true, marker_key: 'charDescription' });
    if (withMarker) {
      lib.upsertEntry({ preset_id: preset.id, name: 'Other', role: 'system', sort_order: 20, is_marker: true, marker_key: 'charOtherInfo' });
    }
    lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', sort_order: 30, is_marker: true, marker_key: 'chatHistory' });
    const entries = lib.listEntries(preset.id);
    const messages = [makeMessage(1, 'user', '你好')];

    const empty = await assembler.assemblePresetPrompt(makeCharacter({ other_info: '' }), messages, presetSettings(), '', undefined, preset, entries);
    const spaces = await assembler.assemblePresetPrompt(makeCharacter({ other_info: '  \n\t  ' }), messages, presetSettings(), '', undefined, preset, entries);
    assert.deepEqual(spaces, empty);
    assert.ok(!empty.some(m => typeof m.content === 'string' && m.content.includes('## 其他补充信息')));
  }
});

test('兜底 other_info 计入 baseTokens：内容很大时裁掉旧历史并保留当前 user', async () => {
  const bigOtherInfo = '【重要约束】保持角色设定。\n'.repeat(400);
  const preset = lib.createPreset({ name: 'other-info-budget' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Desc', role: 'user', sort_order: 10, is_marker: true, marker_key: 'charDescription' });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', sort_order: 20, is_marker: true, marker_key: 'chatHistory' });
  const entries = lib.listEntries(preset.id);
  const messages = [
    makeMessage(1, 'user', `OLD_QUESTION ${'内容 '.repeat(100)}`),
    makeMessage(2, 'assistant', `OLD_REPLY ${'内容 '.repeat(100)}`),
    makeMessage(3, 'user', 'CURRENT_INPUT'),
  ];
  const settings = presetSettings({ context_window: 3000, max_tokens: 100 });
  const flatten = result => result.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n');

  const without = flatten(await assembler.assemblePresetPrompt(makeCharacter({ other_info: '' }), messages, settings, '', undefined, preset, entries));
  assert.match(without, /OLD_QUESTION/, '无 other_info 时旧历史应放得下');

  const withOther = flatten(await assembler.assemblePresetPrompt(makeCharacter({ other_info: bigOtherInfo }), messages, settings, '', undefined, preset, entries));
  assert.doesNotMatch(withOther, /OLD_QUESTION|OLD_REPLY/, '兜底 other_info 未计入 baseTokens');
  assert.match(withOther, /CURRENT_INPUT/);
  assert.ok(withOther.includes('## 其他补充信息'));
});

test('{{mesExamples}} 宏保持 master 纯示例不带包装，新包装只用于 dialogueExamples marker', async () => {
  const preset = lib.createPreset({ name: 'dialogue-examples-unified' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Examples', role: 'user', sort_order: 10, is_marker: true, marker_key: 'dialogueExamples' });
  lib.upsertEntry({ preset_id: preset.id, name: 'MacroFormatted', role: 'system', content: 'FORMATTED={{mesExamples}}', sort_order: 20 });
  lib.upsertEntry({ preset_id: preset.id, name: 'MacroRaw', role: 'system', content: 'RAW={{mesExamplesRaw}}', sort_order: 30 });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', sort_order: 40, is_marker: true, marker_key: 'chatHistory' });

  const rawExamples = '<START>\n{{user}}: 今晚喝什么？\n{{char}}: 红茶。\n<START>\n{{user}}: 晚安。\n{{char}}: 好梦，{{user}}。';
  const result = await assembler.assemblePresetPrompt(
    makeCharacter({ example_dialogue: rawExamples }),
    [makeMessage(1, 'user', '你好')],
    presetSettings(),
    '',
    undefined,
    preset,
    lib.listEntries(preset.id),
    { userName: '小满' },
  );

  const exampleMsg = result.find(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('## 示例对话'));
  assert.ok(exampleMsg, 'dialogueExamples 应以标记 role 渲染');
  assert.doesNotMatch(exampleMsg.content, /<START>/i, 'marker 包装应剥离 <START> 分隔行');
  assert.match(exampleMsg.content, /不是本次对话中已经发生的内容/, 'marker 包装应包含防泄露提示');
  assert.match(
    exampleMsg.content,
    /<example_dialogue>\n小满: 今晚喝什么？\n露米: 红茶。\n\n小满: 晚安。\n露米: 好梦，小满。\n<\/example_dialogue>$/,
  );

  const systemText = result.filter(m => m.role === 'system').map(m => m.content).join('\n');
  assert.ok(systemText.includes('FORMATTED=<START>\n小满: 今晚喝什么？\n露米: 红茶。\n<START>\n小满: 晚安。\n露米: 好梦，小满。'),
    '{{mesExamples}} 应保持 master 的纯示例正文（含 <START> 与 speaker 替换），不带标题/防泄漏说明/标签');
  assert.doesNotMatch(systemText, /FORMATTED=[^\n]*## 示例对话/, '{{mesExamples}} 不带标题');
  assert.ok(systemText.includes('RAW=<START>\n小满: 今晚喝什么？\n露米: 红茶。\n<START>'), '{{mesExamplesRaw}} 保持原文宏替换');
});

test('SPreset 协议下 dialogueExamples 与 charOtherInfo 剥离控制指令', async () => {
  const preset = lib.createPreset({ name: 'spreset-char-sections' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Control', role: 'system', content: '<<<|catgodml|deepthink>>>\n系统规则', sort_order: 10 });
  lib.upsertEntry({ preset_id: preset.id, name: 'Other', role: 'system', sort_order: 20, is_marker: true, marker_key: 'charOtherInfo' });
  lib.upsertEntry({ preset_id: preset.id, name: 'Examples', role: 'system', sort_order: 30, is_marker: true, marker_key: 'dialogueExamples' });
  lib.upsertEntry({ preset_id: preset.id, name: 'History', role: 'system', sort_order: 40, is_marker: true, marker_key: 'chatHistory' });

  const result = await assembler.assemblePresetPrompt(
    makeCharacter({
      other_info: '<<<|catgodml|setLastMessage:{{lastUserMessage}}>>>\n真正的禁忌<|sep|>',
      example_dialogue: '<START>\n{{user}}: 嗨<|merge|>\n{{char}}: <<<|catgodml|foo>>>你好',
    }),
    [makeMessage(1, 'user', '当前输入')],
    presetSettings(),
    '',
    undefined,
    preset,
    lib.listEntries(preset.id),
  );

  const combined = result.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n');
  assert.doesNotMatch(combined, /<<<\|catgodml\||<\|sep\|>|<\|merge\|>/, '控制指令应被剥离');
  assert.match(combined, /## 其他补充信息\n真正的禁忌/);
  assert.match(combined, /<example_dialogue>\n用户: 嗨\n露米: 你好\n<\/example_dialogue>/);
  assert.ok(result.some(m => m.role === 'user' && m.content === '当前输入'), '当前 user 消息不应被误摘');
});

// ── ChatSquash 分块边界对比（最小自造 SPreset 预设） ─────────────────────────────

test('示例包装与 other_info 注入不让 ChatSquash 分块比 master 更碎', async () => {
  const { applyChatSquash } = require('@/lib/spreset/request');
  const { parseSpresetConfig } = require('@/lib/spreset/config');
  const squash = parseSpresetConfig({
    SPreset: {
      ChatSquash: {
        enabled: true,
        role: 'user',
        user_prefix: '|U|',
        char_prefix: '|C|',
        enable_separator: true,
        squashed_separator_string: '<|sep|>',
      },
    },
  }).chatSquash;

  // 基准值由 master（5e72744）实测得出；示例块正文允许换成带防泄漏包装的版本，
  // 但分块数量、每块 role 以及非示例块的边界必须与 master 完全一致。
  const cases = [
    {
      label: 'A: desc(u) scen(u) examples(u) tail(u) hist(sys)',
      spec: [
        { marker_key: 'charDescription', role: 'user' },
        { marker_key: 'scenario', role: 'user' },
        { marker_key: 'dialogueExamples', role: 'user' },
        { role: 'user', content: '尾部规则' },
        { marker_key: 'chatHistory', role: 'system' },
      ],
      masterRoles: ['user', 'system', 'user', 'system', 'user', 'system'],
      checkBoundaries(messages) {
        assert.ok(messages[0].content.includes('你是露米') && messages[0].content.includes('## 场景设定'));
        assert.ok(!messages[0].content.includes('## 其他补充信息'), 'other_info 兜底不能把 user 人设段劈开');
        assert.equal(messages[1].content, assembler.PRESET_SEGMENT_SEAM);
        assert.ok(messages[2].content.includes('<example_dialogue>') && messages[2].content.endsWith('尾部规则'),
          '示例对话和后面的 user 规则应仍在同一个 user 块中（中间不多插零宽 system）');
        assert.equal(messages[3].content, assembler.PRESET_SEGMENT_SEAM);
        assert.ok(messages[4].content.includes('旧问题') && messages[4].content.includes('当前问题'));
        assert.ok(messages[5].content.includes('## 其他补充信息') && messages[5].content.includes('## 行为要求'));
      },
    },
    {
      label: 'B: desc(sys) scen(u) examples(sys) tail(u) hist(sys)',
      spec: [
        { marker_key: 'charDescription', role: 'system' },
        { marker_key: 'scenario', role: 'user' },
        { marker_key: 'dialogueExamples', role: 'system' },
        { role: 'user', content: '尾部规则' },
        { marker_key: 'chatHistory', role: 'system' },
      ],
      masterRoles: ['system', 'user', 'system', 'user', 'system', 'user', 'system'],
      checkBoundaries(messages) {
        assert.equal(messages[0].content, '你是露米\n\n一位年长的吸血鬼', 'desc 块不被 other_info 撑开');
        assert.ok(messages[1].content.includes('## 场景设定'));
        assert.ok(messages[2].content.includes('<example_dialogue>'));
        assert.equal(messages[3].content, '|U|尾部规则');
        assert.equal(messages[4].content, assembler.PRESET_SEGMENT_SEAM);
        assert.ok(messages[5].content.includes('旧问题') && messages[5].content.includes('当前问题'));
        assert.ok(messages[6].content.includes('## 其他补充信息'));
      },
    },
    {
      label: 'C: sys头 + desc(sys) scen(user) examples(user) hist(user)',
      spec: [
        { role: 'system', content: '系统头' },
        { marker_key: 'charDescription', role: 'system' },
        { marker_key: 'scenario', role: 'user' },
        { marker_key: 'dialogueExamples', role: 'user' },
        { marker_key: 'chatHistory', role: 'user' },
      ],
      masterRoles: ['system', 'system', 'user', 'system', 'user', 'system', 'user', 'system'],
      checkBoundaries(messages) {
        assert.equal(messages[0].content, '系统头');
        assert.equal(messages[1].content, '你是露米\n\n一位年长的吸血鬼');
        assert.ok(messages[2].content.includes('## 场景设定'));
        assert.equal(messages[3].content, assembler.PRESET_SEGMENT_SEAM);
        assert.ok(messages[4].content.includes('<example_dialogue>'));
        assert.equal(messages[5].content, assembler.PRESET_SEGMENT_SEAM);
        assert.ok(messages[6].content.includes('旧问题') && messages[6].content.includes('当前问题'));
        assert.ok(messages[7].content.includes('## 其他补充信息'));
      },
    },
  ];

  for (const [index, item] of cases.entries()) {
    const preset = lib.createPreset({ name: `squash-boundary-${index}` });
    item.spec.forEach((s, i) => lib.upsertEntry({
      preset_id: preset.id,
      name: `entry-${i}`,
      sort_order: (i + 1) * 10,
      content: '',
      is_marker: Boolean(s.marker_key),
      ...s,
    }));
    const entries = lib.listEntries(preset.id);
    const messages = [
      { ...makeMessage(1, 'user', '旧问题'), created_at: '2026-01-01T00:00:00.000Z' },
      { ...makeMessage(2, 'assistant', '旧回答'), created_at: '2026-01-01T00:01:00.000Z' },
      { ...makeMessage(3, 'user', '当前问题'), created_at: '2026-01-01T00:02:00.000Z' },
    ];
    const character = makeCharacter({
      system_prompt: '你是露米',
      example_dialogue: '<START>\n{{user}}: 嗨\n{{char}}: 你好',
      other_info: '【历史后置指令】不许说谎',
    });
    const assembled = await assembler.assemblePresetPrompt(
      character, messages, presetSettings({ show_timestamps: false }), '', undefined, preset, entries,
    );
    const squashed = applyChatSquash(assembled, squash, '用户');
    assert.deepEqual(squashed.map(m => m.role), item.masterRoles, `${item.label}：squash 后 role 序列必须与 master 一致`);
    item.checkBoundaries(squashed);
  }
});
