/**
 * TASK-IMPORT-CORE 单元测试：合成 JSON 校验各映射规则。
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

const dbModulePath = require.resolve(path.join(root, 'src', 'lib', 'db.ts'));
const importModulePath = require.resolve(path.join(root, 'src', 'lib', 'prompt-preset-import.ts'));
const exportModulePath = require.resolve(path.join(root, 'src', 'lib', 'prompt-preset-export.ts'));
const presetModulePath = require.resolve(path.join(root, 'src', 'lib', 'prompt-presets.ts'));

let db, importLib, exportLib, presetLib;

test.beforeEach(() => {
  const keysBefore = Object.keys(require.cache).filter(k => k.startsWith(root + path.sep + 'src' + path.sep + 'lib'));
  for (const k of keysBefore) delete require.cache[k];
  const dbMod = require(dbModulePath);
  dbMod.__resetDbForTests();
  db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  dbMod.__migrateForTests(db);
  dbMod.__setDbForTests(db);
  importLib = require(importModulePath);
  exportLib = require(exportModulePath);
  presetLib = require(presetModulePath);
});

test.afterEach(() => { try { db && db.close(); } catch {} });

const warningsWith = (report, code) => report.warnings.filter(warning => typeof warning === 'object' && warning.code === code);

test('非法 JSON 抛出友好错误', () => {
  assert.throws(() => importLib.importSillyTavernPreset('not json'), /JSON 解析失败/);
});

test('预设参数有意忽略，损坏采样值不阻止提示词导入或出现在导出', () => {
  const report = importLib.importSillyTavernPreset(JSON.stringify({
    temperature: 'invalid', top_p: { invalid: true }, top_k: -99, seed: 'invalid',
    frequency_penalty: [], presence_penalty: null, repetition_penalty: false,
    reasoning_effort: 123, openai_max_tokens: null, stream_openai: 'invalid',
    max_tokens: -1, streaming: 'invalid', sampling_params: '{broken',
    prompts: [{ identifier: 'prompt-only', content: '完整正文', role: 'system' }],
  }));
  assert.equal(report.enabled, 1);
  assert.equal(Object.hasOwn(report, 'sampling_params'), false);
  assert.equal(Object.hasOwn(presetLib.getPreset(report.preset_id), 'sampling_params'), false);
  assert.equal(warningsWith(report, 'params_ignored').length, 1);
  assert.deepEqual(warningsWith(report, 'unsupported_fields'), []);
  const native = exportLib.buildLumiMusePresetExport(report.preset_id);
  const st = exportLib.buildSillyTavernPresetExport(report.preset_id);
  assert.equal(Object.hasOwn(native.preset, 'sampling_params'), false);
  for (const key of ['temperature', 'top_p', 'top_k', 'frequency_penalty', 'presence_penalty',
    'repetition_penalty', 'seed', 'reasoning_effort', 'openai_max_tokens', 'stream_openai',
    'sampling_params', 'max_tokens', 'streaming']) {
    assert.equal(Object.hasOwn(st, key), false);
  }
});

test('旧原生采样字段忽略而不校验，warnings 与 trigger 仍严格保真', () => {
  const source = presetLib.createPreset({ name: '提示词原生往返', import_warnings: ['保留兼容说明'] });
  presetLib.upsertEntry({ preset_id: source.id, name: '正文', role: 'user', content: '正文', injection_trigger: ['normal'] });
  const exported = exportLib.buildLumiMusePresetExport(source.id);
  exported.preset.sampling_params = '{broken';
  const report = importLib.importSillyTavernPreset(JSON.stringify(exported));
  assert.equal(Object.hasOwn(report, 'sampling_params'), false);
  assert.deepEqual(report.warnings, ['保留兼容说明']);
  assert.deepEqual(presetLib.listEntries(report.preset_id)[0].injection_trigger, ['normal']);
  assert.equal(Object.hasOwn(exportLib.buildLumiMusePresetExport(report.preset_id).preset, 'sampling_params'), false);
});

test('标准排序优先选 100001，忽略第一组空排序与参数并保留 trigger', () => {
  const report = importLib.importSillyTavernPreset(JSON.stringify({
    temperature: 1.08, top_p: 0.98, top_k: 0, seed: -1,
    openai_max_tokens: 65535, stream_openai: false,
    prompts: [{ identifier: 'standard', content: '完整正文', role: 'system', injection_trigger: ['normal'] }],
    prompt_order: [
      { character_id: 100000, order: [] },
      { character_id: 100001, order: [{ identifier: 'standard', enabled: true }] },
    ],
  }));
  assert.equal(report.enabled, 1);
  assert.deepEqual(presetLib.listEntries(report.preset_id)[0].injection_trigger, ['normal']);
  assert.equal(Object.hasOwn(report, 'sampling_params'), false);
  assert.equal(Object.hasOwn(presetLib.getPreset(report.preset_id), 'sampling_params'), false);
});

test('缺少排序按 prompts.enabled，显式空排序保持全部禁用', () => {
  const prompts = [
    { identifier: 'enabled', content: '正文', enabled: true },
    { identifier: 'disabled', content: '正文', enabled: false },
  ];
  const missing = importLib.importSillyTavernPreset(JSON.stringify({ prompts }));
  const empty = importLib.importSillyTavernPreset(JSON.stringify({
    prompts, prompt_order: [{ character_id: 100001, order: [] }],
  }));
  assert.equal(missing.enabled, 1);
  assert.equal(empty.enabled, 0);
  // 0 启用由界面按实时条目状态提示，不写进导入快照，避免用户启用条目后仍显示过期警告。
  assert.deepEqual(empty.warnings, []);
});

test('官方 Prompt Manager 包裹与直接 order 数组补回省略的核心 marker', () => {
  const report = importLib.importSillyTavernPreset('\ufeff' + JSON.stringify({
    version: 1, type: 'character', data: {
      prompts: [{ identifier: 'custom', content: '正文', role: 'user' }],
      prompt_order: [
        { identifier: 'charDescription', enabled: true },
        { identifier: 'custom', enabled: true },
        { identifier: 'unknown', enabled: true },
      ],
    },
  }));
  assert.equal(report.enabled, 2);
  const entries = presetLib.listEntries(report.preset_id);
  assert.equal(entries[0].marker_key, 'charDescription');
  assert.equal(entries[1].content, '正文');
  assert.deepEqual(warningsWith(report, 'dangling_order'), [{ code: 'dangling_order', params: { identifier: 'unknown' } }]);
});

test('非法 SillyTavern 结构、重复标识符和字段类型在写库前拒绝', () => {
  const valid = { prompts: [{ identifier: 'x', content: '正文' }] };
  const invalid = [
    {}, { prompts: {} }, { prompts: [null] },
    { prompts: [{ identifier: '' }] },
    { prompts: [{ identifier: 'x' }, { identifier: 'x' }] },
    { ...valid, prompt_order: [{ character_id: 100001, order: [{ identifier: 'x' }, { identifier: 'x' }] }] },
    { prompts: [{ identifier: 'x', enabled: 'true' }] },
    { prompts: [{ identifier: 'x', role: 'tool' }] },
    { prompts: [{ identifier: 'x', injection_depth: -1 }] },
    { prompts: [{ identifier: 'x', injection_trigger: [false] }] },
  ];
  for (const data of invalid) {
    assert.throws(() => importLib.importSillyTavernPreset(JSON.stringify(data)), /导入失败/);
  }
  assert.equal(presetLib.listPresets().length, 0);
});

test('兼容说明持久化，插件工具依赖不修改启用正文', () => {
  const content = '所有回复调用 story_content，{{unknownmacro}}';
  const report = importLib.importSillyTavernPreset(JSON.stringify({
    top_a: 0.5,
    extensions: { SPreset: { ToolBindings: [{ name: 'story_content', enabled: true }] } },
    prompts: [{ identifier: 'tool-dependent', name: '工具要求', content }],
  }));
  const entry = presetLib.listEntries(report.preset_id)[0];
  assert.equal(entry.content, content);
  assert.equal(entry.enabled, true);
  assert.deepEqual(warningsWith(report, 'tool_binding'), [{ code: 'tool_binding', params: { tool: 'story_content' } }]);
  assert.equal(warningsWith(report, 'params_ignored').length, 1);
  assert.deepEqual(warningsWith(report, 'unsupported_fields'), []);
  assert.deepEqual(warningsWith(report, 'unsupported_macro'), [
    { code: 'unsupported_macro', params: { entry: '工具要求', macro: 'unknownmacro' } },
  ]);
  assert.deepEqual(presetLib.getPreset(report.preset_id).import_warnings, report.warnings);
});

test('旧数据库采样列与数据保留，但读取与独立预设导出不暴露采样覆盖', () => {
  db.exec("ALTER TABLE prompt_presets ADD COLUMN sampling_params TEXT NOT NULL DEFAULT '{}'");
  const source = presetLib.createPreset({ name: '旧数据库预设', import_warnings: ['兼容说明'] });
  const legacySampling = '{broken-sampling';
  db.prepare('UPDATE prompt_presets SET sampling_params = ? WHERE id = ?').run(legacySampling, source.id);
  assert.equal(Object.hasOwn(presetLib.getPreset(source.id), 'sampling_params'), false);
  assert.equal(Object.hasOwn(presetLib.listPresets()[0], 'sampling_params'), false);
  assert.equal(Object.hasOwn(exportLib.buildLumiMusePresetExport(source.id).preset, 'sampling_params'), false);
  assert.equal(Object.hasOwn(exportLib.buildSillyTavernPresetExport(source.id), 'sampling_params'), false);
  presetLib.updatePreset(source.id, { description: '只改描述' });
  assert.equal(db.prepare('SELECT sampling_params FROM prompt_presets WHERE id = ?').get(source.id).sampling_params, legacySampling);
  assert.deepEqual(presetLib.getPreset(source.id).import_warnings, ['兼容说明']);
});

test('导入警告与 trigger 在原生/酒馆导出中往返，参数不导出', () => {
  const first = importLib.importSillyTavernPreset(JSON.stringify({
    temperature: 1.2, seed: -1,
    prompts: [{ identifier: 'x', content: '正文', injection_trigger: ['normal', 'future-trigger'] }],
  }));
  const native = exportLib.buildLumiMusePresetExport(first.preset_id);
  const nativeReport = importLib.importSillyTavernPreset(JSON.stringify(native));
  assert.equal(Object.hasOwn(native.preset, 'sampling_params'), false);
  assert.equal(Object.hasOwn(presetLib.getPreset(nativeReport.preset_id), 'sampling_params'), false);
  assert.deepEqual(nativeReport.warnings, first.warnings);
  assert.deepEqual(presetLib.listEntries(nativeReport.preset_id)[0].injection_trigger, ['normal', 'future-trigger']);
  const st = exportLib.buildSillyTavernPresetExport(first.preset_id);
  assert.equal(Object.hasOwn(st, 'temperature'), false);
  assert.equal(Object.hasOwn(st, 'seed'), false);
  const stReport = importLib.importSillyTavernPreset(JSON.stringify(st));
  assert.equal(Object.hasOwn(stReport, 'sampling_params'), false);
  assert.deepEqual(stReport.warnings, first.warnings);
  assert.deepEqual(presetLib.listEntries(stReport.preset_id)[0].injection_trigger, ['normal', 'future-trigger']);
});

test('排序回退、直接 order、未启用正文宏与忽略的思考参数', () => {
  const data = {
    reasoning_effort: 'none',
    prompts: [
      { identifier: 'active', content: '正文' },
      { identifier: 'off', content: '{{unsupported-disabled}}', enabled: false },
    ],
    prompt_order: [{ character_id: 7, order: [{ identifier: 'active', enabled: true }] }],
  };
  const fallback = importLib.importSillyTavernPreset(JSON.stringify(data));
  assert.equal(fallback.enabled, 1);
  assert.deepEqual(warningsWith(fallback, 'order_fallback'), [{ code: 'order_fallback', params: { characterId: '7' } }]);
  assert.equal(warningsWith(fallback, 'params_ignored').length, 1);
  assert.deepEqual(warningsWith(fallback, 'unsupported_fields'), []);
  assert.deepEqual(warningsWith(fallback, 'unsupported_macro'), []);
  assert.equal(Object.hasOwn(fallback, 'sampling_params'), false);
  const direct = importLib.importSillyTavernPreset(JSON.stringify({
    ...data, reasoning_effort: 'auto', prompt_order: [{ identifier: 'active', enabled: true }],
  }));
  assert.equal(direct.enabled, 1);
  assert.equal(Object.hasOwn(direct, 'sampling_params'), false);
});

test('原生新字段严格校验，旧原生预设缺字段仍无覆盖和触发限制', () => {
  const source = presetLib.createPreset({ name: '原生校验' });
  presetLib.upsertEntry({ preset_id: source.id, name: '正文', role: 'user', content: '正文' });
  const exported = exportLib.buildLumiMusePresetExport(source.id);
  for (const [field, value] of [
    ['import_warnings', [false]],
  ]) {
    const invalid = structuredClone(exported);
    invalid.preset[field] = value;
    assert.throws(() => importLib.importSillyTavernPreset(JSON.stringify(invalid)), /导入失败/);
  }
  const invalidTrigger = structuredClone(exported);
  invalidTrigger.entries[0].injection_trigger = null;
  assert.throws(() => importLib.importSillyTavernPreset(JSON.stringify(invalidTrigger)), /导入失败/);
  assert.equal(presetLib.listPresets().length, 1, '非法字段不得创建半成品预设');
  delete exported.preset.import_warnings;
  delete exported.entries[0].injection_trigger;
  const legacy = importLib.importSillyTavernPreset(JSON.stringify(exported));
  assert.equal(Object.hasOwn(legacy, 'sampling_params'), false);
  assert.deepEqual(legacy.warnings, []);
  assert.deepEqual(presetLib.listEntries(legacy.preset_id)[0].injection_trigger, []);
});

test('空 prompts + 空 order：创建空预设但不报 marker', () => {
  const report = importLib.importSillyTavernPreset(JSON.stringify({ prompts: [], prompt_order: [{ character_id: 100001, order: [] }] }));
  assert.equal(report.total, 0);
  assert.equal(report.enabled, 0);
  assert.equal(report.markers_recognized, 0);
  assert.equal(report.markers_disabled, 0);
});

test('采样忽略，extensions 只报告且不写全局设置', () => {
  const settingsBefore = db.prepare('SELECT * FROM settings ORDER BY key').all();
  const report = importLib.importSillyTavernPreset(JSON.stringify({
    temperature: 0.7,
    top_p: 1,
    wi_format: '{0}',
    impersonation_prompt: 'ignored',
    extensions: { some: 'thing' },
    prompts: [{ identifier: 'aaaaaaaa-1111-4111-a111-111111111111', name: 'x', role: 'user', content: 'hello', enabled: true }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'aaaaaaaa-1111-4111-a111-111111111111', enabled: true }] }],
  }));
  assert.equal(report.total, 1);
  const e = presetLib.listEntries(report.preset_id)[0];
  assert.equal(e.content, 'hello');
  assert.equal(Object.hasOwn(report, 'sampling_params'), false);
  assert.deepEqual(db.prepare('SELECT * FROM settings ORDER BY key').all(), settingsBefore);
  assert.equal(warningsWith(report, 'extensions_ignored').length, 1);
  // 多个未支持字段合并成一条说明，不再逐字段刷屏。
  assert.deepEqual(warningsWith(report, 'unsupported_fields'), [
    { code: 'unsupported_fields', params: { fields: 'wi_format, impersonation_prompt' } },
  ]);
});

test('order.entry.enabled 优先于 prompt.enabled', () => {
  const id = 'aaaaaaaa-1111-4111-a111-111111111112';
  const report = importLib.importSillyTavernPreset(JSON.stringify({
    prompts: [{ identifier: id, name: 'x', role: 'user', content: 'y', enabled: true }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: id, enabled: false }] }],
  }));
  const e = presetLib.listEntries(report.preset_id)[0];
  assert.equal(e.enabled, false, 'order.enabled=false 应胜出');
});

test('order 缺失 prompt：追加到末尾并强制 disabled（酒馆不渲染未列入 order 的条目）', () => {
  const id1 = 'aaaaaaaa-1111-4111-a111-111111111113';
  const id2 = 'aaaaaaaa-1111-4111-a111-111111111114';
  const id3 = 'aaaaaaaa-1111-4111-a111-111111111115';
  const report = importLib.importSillyTavernPreset(JSON.stringify({
    prompts: [
      { identifier: id1, name: 'in-order', role: 'user', enabled: true },
      { identifier: id2, name: 'not-in-order-false', role: 'user', enabled: false },
      { identifier: id3, name: 'not-in-order-true', role: 'user', enabled: true },
    ],
    prompt_order: [{ character_id: 100001, order: [{ identifier: id1, enabled: true }] }],
  }));
  assert.equal(report.total, 3);
  const entries = presetLib.listEntries(report.preset_id);
  const e1 = entries.find(e => e.name === 'in-order');
  const e2 = entries.find(e => e.name === 'not-in-order-false');
  const e3 = entries.find(e => e.name === 'not-in-order-true');
  assert.ok(e1 && e2 && e3);
  assert.ok(e1.sort_order < e2.sort_order, '未在 order 中的应排到后面');
  assert.ok(e2.sort_order < e3.sort_order, '未在 order 中的相对顺序保持');
  assert.equal(e1.enabled, true, 'order.enabled=true 应生效');
  assert.equal(e2.enabled, false, '未在 order 中的强制 disabled（不受 prompt.enabled=false 影响）');
  assert.equal(e3.enabled, false, '未在 order 中的即使 prompt.enabled=true 也应强制 disabled');
});

test('order 引用不存在的 prompt：剔除', () => {
  const report = importLib.importSillyTavernPreset(JSON.stringify({
    prompts: [],
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'ghost-id-1', enabled: true }] }],
  }));
  assert.equal(report.total, 0);
});

test('核心 6 marker 全部识别', () => {
  const mkPrompt = (id, name) => ({ identifier: id, name, role: 'system', content: '' });
  const mkOrder = (id) => ({ identifier: id, enabled: true });
  const six = ['charDescription', 'charPersonality', 'scenario', 'dialogueExamples', 'chatHistory', 'memoryPackage'];
  const report = importLib.importSillyTavernPreset(JSON.stringify({
    prompts: six.map(id => mkPrompt(id, id)),
    prompt_order: [{ character_id: 100001, order: six.map(id => mkOrder(id)) }],
  }));
  assert.equal(report.markers_recognized, 6);
  const entries = presetLib.listEntries(report.preset_id);
  const charDesc = entries.find(e => e.marker_key === 'charDescription');
  assert.ok(charDesc);
  assert.equal(charDesc.is_marker, true);
  assert.equal(charDesc.content, '');
});

test('墓碑 marker：marker=true 的内建占位条目自动 disabled + content 为空', () => {
  const report = importLib.importSillyTavernPreset(JSON.stringify({
    prompts: [
      { identifier: 'agentSystemPrompt', name: 'Agent System Prompt', role: 'user', enabled: true, marker: true },
      { identifier: 'personaDescription', name: 'Persona Description', role: 'user', enabled: true, marker: true },
      { identifier: 'agentTask', name: 'Agent Task', role: 'user', enabled: true, marker: true },
    ],
    prompt_order: [{ character_id: 100001, order: [
      { identifier: 'agentSystemPrompt', enabled: true },
      { identifier: 'personaDescription', enabled: true },
      { identifier: 'agentTask', enabled: true },
    ]}],
  }));
  assert.equal(report.markers_disabled, 3, 'marker=true 且非核心映射的条目都应转墓碑');
  const entries = presetLib.listEntries(report.preset_id);
  for (const e of entries) {
    assert.equal(e.enabled, false, `${e.name} 应自动 disabled`);
    assert.equal(e.content, '', `${e.name} 应 content 为空`);
    assert.equal(e.is_marker, false);
    assert.equal(e.marker_key, null);
  }
});

test('核心 marker 识别：worldInfoBefore / worldInfoAfter 保持启用且无 missing_data_marker 告警', () => {
  const report = importLib.importSillyTavernPreset(JSON.stringify({
    prompts: [
      { identifier: 'worldInfoBefore', name: 'World Info (before)', role: 'system', enabled: true, marker: true },
      { identifier: 'worldInfoAfter', name: 'World Info (after)', role: 'system', enabled: true, marker: true },
    ],
    prompt_order: [{ character_id: 100001, order: [
      { identifier: 'worldInfoBefore', enabled: true },
      { identifier: 'worldInfoAfter', enabled: true },
    ]}],
  }));
  assert.equal(report.markers_recognized, 2);
  assert.equal(report.markers_disabled, 0);
  const missingWarnings = (report.warnings || []).filter(w => w.code === 'missing_data_marker');
  assert.equal(missingWarnings.length, 0);
  const entries = presetLib.listEntries(report.preset_id);
  const wiBefore = entries.find(e => e.marker_key === 'worldInfoBefore');
  const wiAfter = entries.find(e => e.marker_key === 'worldInfoAfter');
  assert.ok(wiBefore && wiBefore.is_marker && wiBefore.enabled);
  assert.ok(wiAfter && wiAfter.is_marker && wiAfter.enabled);
});

test('marker=false 的内建 regular 条目（main/jailbreak 等）保留内容并按 order.enabled 启用', () => {
  const report = importLib.importSillyTavernPreset(JSON.stringify({
    prompts: [
      { identifier: 'main', name: 'Main Prompt', role: 'system', enabled: true, marker: false, content: '这是主提示正文' },
      { identifier: 'jailbreak', name: 'Post-History', role: 'system', enabled: false, marker: false, content: '越狱正文' },
    ],
    prompt_order: [{ character_id: 100001, order: [
      { identifier: 'main', enabled: true },
      { identifier: 'jailbreak', enabled: false },
    ]}],
  }));
  assert.equal(report.markers_disabled, 0, 'marker=false 的内建条目不应转墓碑');
  const entries = presetLib.listEntries(report.preset_id);
  const main = entries.find(e => e.name === 'Main Prompt');
  const jailbreak = entries.find(e => e.name === 'Post-History');
  assert.ok(main && jailbreak);
  assert.equal(main.content, '这是主提示正文', 'marker=false 的 main 应保留正文');
  assert.equal(main.enabled, true, 'order.enabled=true 应生效');
  assert.equal(jailbreak.content, '越狱正文', 'marker=false 的 jailbreak 应保留正文');
  assert.equal(jailbreak.enabled, false, 'order.enabled=false 应生效');
});

test('injection_trigger 保留，未支持生成场景明确报告', () => {
  const id = 'aaaaaaaa-1111-4111-a111-111111111115';
  const report = importLib.importSillyTavernPreset(JSON.stringify({
    prompts: [{
      identifier: id, name: 'has-triggers', role: 'user', content: 'x', enabled: true,
      injection_trigger: ['normal', 'quiet'],
    }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: id, enabled: true }] }],
  }));
  const e = presetLib.listEntries(report.preset_id)[0];
  assert.equal(e.name, 'has-triggers');
  assert.equal(e.content, 'x');
  assert.deepEqual(e.injection_trigger, ['normal', 'quiet']);
  assert.deepEqual(warningsWith(report, 'unsupported_trigger'), [
    { code: 'unsupported_trigger', params: { entry: 'has-triggers', trigger: 'quiet' } },
  ]);
});

test('显式传入 presetName 覆盖导入名', () => {
  const report = importLib.importSillyTavernPreset(JSON.stringify({ prompts: [] }), { presetName: '我的预设' });
  assert.equal(report.preset_name, '我的预设');
  const p = presetLib.getPreset(report.preset_id);
  assert.equal(p.name, '我的预设');
});

test('重复导入同一酒馆预设会生成独立内部 entry id', () => {
  const identifier = 'aaaaaaaa-1111-4111-a111-111111111116';
  const json = JSON.stringify({
    prompts: [{
      identifier,
      name: 'shared',
      role: 'user',
      content: 'hello',
      enabled: true,
    }],
    prompt_order: [{
      character_id: 100001,
      order: [{ identifier, enabled: true }],
    }],
  });

  const first = importLib.importSillyTavernPreset(json);
  const second = importLib.importSillyTavernPreset(json);
  const firstEntry = presetLib.listEntries(first.preset_id)[0];
  const secondEntry = presetLib.listEntries(second.preset_id)[0];

  assert.notEqual(firstEntry.id, identifier);
  assert.notEqual(secondEntry.id, identifier);
  assert.notEqual(firstEntry.id, secondEntry.id);
  assert.equal(firstEntry.content, secondEntry.content);
});

test('LumiMuse native export can be imported with all preset and entry fields preserved', () => {
  const source = presetLib.createPreset({
    name: '原生往返',
    description: '完整描述',
    story_plot_strip: true,
    strip_tags: ['content', 'scene', '#think', '#draft_notes~'],
  });
  presetLib.upsertEntry({
    preset_id: source.id,
    name: 'unbounded depth',
    role: 'assistant',
    content: 'payload',
    is_system_prompt: true,
    injection_position: 1,
    injection_depth: 1_000_000_000,
    injection_order: -50,
    forbid_overrides: true,
    enabled: false,
    sort_order: 30,
  });
  presetLib.upsertEntry({
    preset_id: source.id,
    name: 'memory marker',
    role: 'system',
    content: '',
    is_marker: true,
    marker_key: 'memoryPackage',
    enabled: true,
    sort_order: 10,
  });

  const exported = exportLib.buildLumiMusePresetExport(source.id);
  const report = importLib.importSillyTavernPreset(
    JSON.stringify(exported),
    { presetName: 'lumimuse-preset-原生往返' },
  );
  const importedPreset = presetLib.getPreset(report.preset_id);
  const importedEntries = presetLib.listEntries(report.preset_id);
  const originalEntries = presetLib.listEntries(source.id);

  assert.equal(importedPreset.name, source.name);
  assert.equal(importedPreset.description, source.description);
  assert.equal(importedPreset.story_plot_strip, true);
  assert.deepEqual(importedPreset.strip_tags, source.strip_tags, 'strip_tags 应完整往返');
  assert.equal(report.total, originalEntries.length);
  assert.deepEqual(
    importedEntries.map(({ id, preset_id, created_at, updated_at, ...entry }) => entry),
    originalEntries.map(({ id, preset_id, created_at, updated_at, ...entry }) => entry),
  );
  assert.ok(importedEntries.every((entry, index) => entry.id !== originalEntries[index].id));
});

test('legacy LumiMuse v1 without strip_tags imports with empty rules for re-import', () => {
  const source = presetLib.createPreset({
    name: 'legacy native',
    story_plot_strip: true,
  });
  const exported = exportLib.buildLumiMusePresetExport(source.id);
  delete exported.preset.strip_tags;

  const report = importLib.importSillyTavernPreset(JSON.stringify(exported));
  const importedPreset = presetLib.getPreset(report.preset_id);

  assert.deepEqual(importedPreset.strip_tags, []);
});

test('LumiMuse native explicit empty strip_tags is preserved', () => {
  const source = presetLib.createPreset({
    name: 'explicitly empty native',
    story_plot_strip: true,
    strip_tags: [],
  });
  const exported = exportLib.buildLumiMusePresetExport(source.id);

  const report = importLib.importSillyTavernPreset(JSON.stringify(exported));
  assert.deepEqual(presetLib.getPreset(report.preset_id).strip_tags, []);
});

test('LumiMuse native import rejects malformed metadata or entries without partial writes', () => {
  const source = presetLib.createPreset({ name: 'strict native' });
  presetLib.upsertEntry({
    preset_id: source.id,
    name: 'valid',
    role: 'user',
    content: 'hello',
    is_marker: false,
    marker_key: null,
  });
  const exported = exportLib.buildLumiMusePresetExport(source.id);
  const presetCountBefore = presetLib.listPresets().length;

  const invalidPayloads = [
    { ...exported, version: 2 },
    { ...exported, preset: { name: 'missing fields' } },
    { ...exported, entries: [null] },
    { ...exported, entries: [{ ...exported.entries[0], role: 'tool' }] },
    { ...exported, entries: [{ ...exported.entries[0], injection_position: 2 }] },
    { ...exported, entries: [{ ...exported.entries[0], injection_depth: -1 }] },
    {
      ...exported,
      entries: [{
        ...exported.entries[0],
        is_marker: true,
        marker_key: null,
      }],
    },
  ];

  for (const payload of invalidPayloads) {
    assert.throws(
      () => importLib.importSillyTavernPreset(JSON.stringify(payload)),
      /LumiMuse/,
    );
  }
  assert.equal(presetLib.listPresets().length, presetCountBefore);
});

test('LumiMuse native import rejects invalid, duplicate, or conflicting strip_tags without writes', () => {
  const source = presetLib.createPreset({ name: 'strict strip tags' });
  const exported = exportLib.buildLumiMusePresetExport(source.id);
  const presetCountBefore = presetLib.listPresets().length;
  const invalidRules = [
    ['#'],
    [''],
    ['not a tag'],
    ['content', 'CONTENT'],
    ['think', '#Think'],
  ];

  for (const strip_tags of invalidRules) {
    assert.throws(
      () => importLib.importSillyTavernPreset(JSON.stringify({
        ...exported,
        preset: { ...exported.preset, strip_tags },
      })),
      /strip_tags/,
    );
  }
  assert.equal(presetLib.listPresets().length, presetCountBefore);
});

test('auto-detect 可待协议：content+thinking 同时出现 → 默认 strip_tags 含 scene/content/#think/#thinking/#output-template', () => {
  const id = 'aaaaaaaa-1111-4111-a111-111111111120';
  const report = importLib.importSillyTavernPreset(JSON.stringify({
    prompts: [{
      identifier: id,
      name: 'kedai-formatter',
      role: 'user',
      enabled: true,
      // 内含 content+scene+thinking+output-template 指导
      content: '请在 <scene>…地点…</scene> 后用 <content>…正文…</content> 回应，思考放 <thinking>…</thinking> 或 <think>…</think>，输出遵循 <output-template>',
    }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: id, enabled: true }] }],
  }));
  const preset = presetLib.getPreset(report.preset_id);
  assert.equal(preset.story_plot_strip, true, '可待协议应开启剥离');
  assert.deepEqual(
    preset.strip_tags,
    ['content', 'scene', '#think', '#thinking', '#output-template'],
    'strip_tags 应包含 block 容器 + drop 草稿/模板',
  );
});

test('auto-detect RONG 协议不与可待混淆：story_plot 单独出现 → 默认 strip_tags 是 RONG 列表', () => {
  const id = 'aaaaaaaa-1111-4111-a111-111111111121';
  const report = importLib.importSillyTavernPreset(JSON.stringify({
    prompts: [{
      identifier: id, name: 'rong-protocol', role: 'user', enabled: true,
      content: '{{setvar::rong_story_protocol::STORY_PLOT_OUTPUT}}<story_plot><story_body>…</story_body></story_plot>',
    }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: id, enabled: true }] }],
  }));
  const preset = presetLib.getPreset(report.preset_id);
  assert.equal(preset.story_plot_strip, true);
  assert.deepEqual(
    preset.strip_tags,
    ['story_plot', 'story_scene', 'story_body', 'story_after_format', 'story_done'],
    'RONG 应启用旧剥离路径专用 tag 列表',
  );
});

test('auto-detect 可待协议不被同前缀 tag 误命中：<content_policy>+<thinking_style> → 不启用剥离', () => {
  const id = 'aaaaaaaa-1111-4111-a111-111111111123';
  const report = importLib.importSillyTavernPreset(JSON.stringify({
    prompts: [{
      identifier: id, name: 'policy-preset', role: 'user', enabled: true,
      // 只是碰巧含同前缀 tag：误判会把 #think/#thinking 当 drop 规则，连正文一起丢
      content: '遵守 <content_policy>安全条款</content_policy> 并参考 <thinking_style>冷静</thinking_style>',
    }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: id, enabled: true }] }],
  }));
  const preset = presetLib.getPreset(report.preset_id);
  assert.equal(preset.story_plot_strip, false, '同前缀 tag 不应被认作可待协议');
  assert.deepEqual(preset.strip_tags, []);
});

test('auto-detect 可待协议：自闭合与带属性写法仍能命中', () => {
  const id = 'aaaaaaaa-1111-4111-a111-111111111124';
  const report = importLib.importSillyTavernPreset(JSON.stringify({
    prompts: [{
      identifier: id, name: 'kedai-variant', role: 'user', enabled: true,
      content: '正文写进 <content lang="zh">…</content>，草稿放 <think/>',
    }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: id, enabled: true }] }],
  }));
  const preset = presetLib.getPreset(report.preset_id);
  assert.equal(preset.story_plot_strip, true);
  assert.deepEqual(preset.strip_tags, ['content', 'scene', '#think', '#thinking', '#output-template']);
});

test('两协议都不命中：strip_tags=[] 且 story_plot_strip=false', () => {
  const id = 'aaaaaaaa-1111-4111-a111-111111111122';
  const report = importLib.importSillyTavernPreset(JSON.stringify({
    prompts: [{ identifier: id, name: 'plain', role: 'user', enabled: true, content: '完全没协议的普通提示' }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: id, enabled: true }] }],
  }));
  const preset = presetLib.getPreset(report.preset_id);
  assert.equal(preset.story_plot_strip, false);
  assert.deepEqual(preset.strip_tags, []);
});

test('charOtherInfo marker 在 LumiMuse 原生与 SillyTavern 兼容导出回导中保持 is_marker 与 marker_key', () => {
  const source = presetLib.createPreset({ name: 'char-other-info-roundtrip' });
  presetLib.upsertEntry({
    preset_id: source.id,
    name: 'Character Description',
    role: 'system',
    content: '',
    is_marker: true,
    marker_key: 'charDescription',
    enabled: true,
    sort_order: 10,
  });
  presetLib.upsertEntry({
    preset_id: source.id,
    name: 'Character Other Info',
    role: 'user',
    content: '',
    is_marker: true,
    marker_key: 'charOtherInfo',
    enabled: false,
    sort_order: 20,
  });

  const nativeExport = exportLib.buildLumiMusePresetExport(source.id);
  const nativeReport = importLib.importSillyTavernPreset(JSON.stringify(nativeExport));
  const nativeMarker = presetLib.listEntries(nativeReport.preset_id).find(e => e.marker_key === 'charOtherInfo');
  assert.ok(nativeMarker, '原生往返应保留 charOtherInfo');
  assert.equal(nativeMarker.is_marker, true);
  assert.equal(nativeMarker.marker_key, 'charOtherInfo');
  assert.equal(nativeMarker.role, 'user');
  assert.equal(nativeMarker.enabled, false);

  const stExport = exportLib.buildSillyTavernPresetExport(source.id);
  const stReport = importLib.importSillyTavernPreset(JSON.stringify(stExport));
  const stMarker = presetLib.listEntries(stReport.preset_id).find(e => e.marker_key === 'charOtherInfo');
  assert.ok(stMarker, 'SillyTavern 兼容往返应保留 charOtherInfo');
  assert.equal(stMarker.is_marker, true);
  assert.equal(stMarker.marker_key, 'charOtherInfo');
  assert.equal(stMarker.role, 'user');
  assert.equal(stMarker.enabled, false);
});
