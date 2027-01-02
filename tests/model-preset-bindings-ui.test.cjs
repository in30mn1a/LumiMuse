const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
const { cleanup, render, fireEvent, waitFor } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const originalResolve = Module._resolveFilename;
const originalLoad = Module._load;
const t = key => key;

const mocks = {
  '@/lib/i18n-context': { useTranslation: () => ({ t }) },
};

Module._resolveFilename = function resolveFilename(request, parent, ...args) {
  if (request.startsWith('@/')) {
    const base = path.join(root, 'src', request.slice(2));
    for (const file of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
      if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
    }
  }
  return originalResolve.call(this, request, parent, ...args);
};

Module._load = function loadWithMocks(request, ...args) {
  if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
  return originalLoad.call(this, request, ...args);
};

function loadTs(module, filename) {
  module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText, filename);
}

require.extensions['.ts'] = loadTs;
require.extensions['.tsx'] = loadTs;

const mod = require('../src/components/ui/ModelPresetBindingsField.tsx');
const ModelPresetBindingsField = mod.default;
const {
  groupModelPresetBindings,
  flattenModelPresetBindingGroups,
  pickNextUnusedPresetId,
  addModelToBindingGroup,
  removeModelFromBindingGroup,
  changeBindingGroupPreset,
} = mod;

test.afterEach(async () => {
  cleanup();
  await new Promise(resolve => setImmediate(resolve));
  delete global.fetch;
});

test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
  Module._resolveFilename = originalResolve;
  Module._load = originalLoad;
});

function renderControlled(initialValue) {
  const history = [];
  function Wrapper() {
    const [bindings, setBindings] = React.useState(initialValue);
    return React.createElement(ModelPresetBindingsField, {
      value: bindings,
      onChange(next) {
        history.push(next);
        setBindings(next);
      },
    });
  }
  return { view: render(React.createElement(Wrapper)), history };
}

test('grouping and flattening helpers preserve preset order, empty groups, and prevent duplicates', () => {
  const grouped = groupModelPresetBindings([
    { model: 'glm-5.3-flash', preset_id: 'p1' },
    { model: 'claude-sonnet-4', preset_id: 'p2' },
    { model: 'glm-5.2', preset_id: 'p1' },
    { model: 'glm-5.3', preset_id: 'p1' },
  ]);
  assert.deepEqual(grouped, [
    { preset_id: 'p1', models: ['glm-5.3-flash', 'glm-5.2', 'glm-5.3'] },
    { preset_id: 'p2', models: ['claude-sonnet-4'] },
  ]);

  assert.deepEqual(flattenModelPresetBindingGroups(grouped), [
    { model: 'glm-5.3-flash', preset_id: 'p1' },
    { model: 'glm-5.2', preset_id: 'p1' },
    { model: 'glm-5.3', preset_id: 'p1' },
    { model: 'claude-sonnet-4', preset_id: 'p2' },
  ]);

  // 空分组往返保留占位行
  const emptyGrouped = groupModelPresetBindings([{ model: '', preset_id: 'p1' }]);
  assert.deepEqual(emptyGrouped, [{ preset_id: 'p1', models: [] }]);
  assert.deepEqual(flattenModelPresetBindingGroups(emptyGrouped), [{ model: '', preset_id: 'p1' }]);

  // 禁止重复添加跨组模型
  const afterDup = addModelToBindingGroup(grouped, 1, 'glm-5.2');
  assert.equal(afterDup, grouped);

  // 移除最后一个模型后保留空分组
  const afterRemoveLast = removeModelFromBindingGroup(grouped, 1, 0);
  assert.deepEqual(afterRemoveLast[1], { preset_id: 'p2', models: [] });

  // 防御性合并到已有预设
  const merged = changeBindingGroupPreset(grouped, 1, 'p1');
  assert.deepEqual(merged, [
    { preset_id: 'p1', models: ['glm-5.3-flash', 'glm-5.2', 'glm-5.3', 'claude-sonnet-4'] },
  ]);

  // 挑下一个未使用的预设
  assert.equal(pickNextUnusedPresetId([{ id: 'p1' }, { id: 'p2' }], new Set(['p1'])), 'p2');
  assert.equal(pickNextUnusedPresetId([{ id: 'p1' }], new Set(['p1'])), '__none__');
  assert.equal(pickNextUnusedPresetId([{ id: 'p1' }], new Set(['p1', '__none__'])), null);
});

test('groups multiple models under one preset card and supports adding/switching/removing models and groups', async () => {
  global.fetch = async url => {
    if (url === '/api/prompt-presets') {
      return Response.json({
        presets: [
          { id: 'preset-a', name: '直出版', entry_count: 157 },
          { id: 'preset-b', name: '思考版', entry_count: 42 },
        ],
      });
    }
    if (url === '/api/models') {
      return Response.json({
        models: ['glm-5.3-flash', 'glm-5.2', 'glm-5.3', 'claude-sonnet-4'],
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const { view, history } = renderControlled([
    { model: 'glm-5.3-flash', preset_id: 'preset-a' },
    { model: 'glm-5.2', preset_id: 'preset-a' },
    { model: 'glm-5.3', preset_id: 'preset-a' },
  ]);

  await waitFor(() => assert.equal(view.getByLabelText('preset.modelBindPreset').disabled, false));

  // 三条同预设绑定合并为一张预设卡片（只有一个预设下拉框）
  assert.equal(view.getAllByLabelText('preset.modelBindPreset').length, 1);
  assert.equal(view.getByLabelText('preset.modelBindPreset').value, 'preset-a');
  assert.ok(view.getByText('glm-5.3-flash'));
  assert.ok(view.getByText('glm-5.2'));
  assert.ok(view.getByText('glm-5.3'));

  // 在同一预设卡片里直接再添加一个模型
  fireEvent.change(view.getByLabelText('preset.modelBindAddModel'), {
    target: { value: 'claude-sonnet-4' },
  });
  assert.deepEqual(history.at(-1), [
    { model: 'glm-5.3-flash', preset_id: 'preset-a' },
    { model: 'glm-5.2', preset_id: 'preset-a' },
    { model: 'glm-5.3', preset_id: 'preset-a' },
    { model: 'claude-sonnet-4', preset_id: 'preset-a' },
  ]);

  // 所有模型都已绑定，该组的添加模型下拉应禁用
  assert.equal(view.getByLabelText('preset.modelBindAddModel').disabled, true);

  // 移除一个模型芯片后，可以添加新预设分组并绑定它
  fireEvent.click(view.getByRole('button', { name: 'preset.modelBindRemoveModel claude-sonnet-4' }));
  assert.deepEqual(history.at(-1), [
    { model: 'glm-5.3-flash', preset_id: 'preset-a' },
    { model: 'glm-5.2', preset_id: 'preset-a' },
    { model: 'glm-5.3', preset_id: 'preset-a' },
  ]);

  // 新增预设分组自动选中未使用的 preset-b
  fireEvent.click(view.getByRole('button', { name: 'preset.modelBindAdd' }));
  const presetSelects = view.getAllByLabelText('preset.modelBindPreset');
  assert.equal(presetSelects.length, 2);
  assert.equal(presetSelects[1].value, 'preset-b');
  assert.equal(
    presetSelects[1].querySelector('option[value="preset-a"]').disabled,
    true,
  );

  // 第二个分组的添加模型下拉里，已在第一组绑定的模型显示为禁用，未绑定的 claude-sonnet-4 可选
  const addModelSelects = view.getAllByLabelText('preset.modelBindAddModel');
  assert.equal(addModelSelects[1].querySelector('option[value="glm-5.2"]').disabled, true);
  assert.equal(addModelSelects[1].querySelector('option[value="claude-sonnet-4"]').disabled, false);

  fireEvent.change(addModelSelects[1], { target: { value: 'claude-sonnet-4' } });
  assert.deepEqual(history.at(-1), [
    { model: 'glm-5.3-flash', preset_id: 'preset-a' },
    { model: 'glm-5.2', preset_id: 'preset-a' },
    { model: 'glm-5.3', preset_id: 'preset-a' },
    { model: 'claude-sonnet-4', preset_id: 'preset-b' },
  ]);

  // 再新增第三个分组选中 __none__ 后，所有可选预设都已建组，新增按钮应禁用
  fireEvent.click(view.getByRole('button', { name: 'preset.modelBindAdd' }));
  assert.equal(view.getAllByLabelText('preset.modelBindPreset').length, 3);
  assert.equal(view.getByRole('button', { name: 'preset.modelBindAdd' }).disabled, true);

  // 删除第三个空分组后，可以把第二个分组整体切换到 __none__
  const removeButtons = view.getAllByRole('button', { name: 'preset.modelBindRemove' });
  fireEvent.click(removeButtons[2]);
  fireEvent.change(view.getAllByLabelText('preset.modelBindPreset')[1], {
    target: { value: '__none__' },
  });
  assert.deepEqual(history.at(-1), [
    { model: 'glm-5.3-flash', preset_id: 'preset-a' },
    { model: 'glm-5.2', preset_id: 'preset-a' },
    { model: 'glm-5.3', preset_id: 'preset-a' },
    { model: 'claude-sonnet-4', preset_id: '__none__' },
  ]);

  // 整组删除第一个分组一次性移除其下全部三个模型
  fireEvent.click(view.getAllByRole('button', { name: 'preset.modelBindRemove' })[0]);
  assert.deepEqual(history.at(-1), [
    { model: 'claude-sonnet-4', preset_id: '__none__' },
  ]);
});

test('keeps saved preset groups distinguishable when the preset list fails to load', async () => {
  global.fetch = async url => {
    if (url === '/api/prompt-presets') return new Response(null, { status: 500 });
    if (url === '/api/models') return Response.json({ models: [] });
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const { view } = renderControlled([
    { model: 'first', preset_id: 'preset-a' },
    { model: 'second', preset_id: 'preset-b' },
  ]);
  await view.findByText(/preset.loadError/);
  const selects = view.getAllByLabelText('preset.modelBindPreset');
  assert.deepEqual(selects.map(select => select.value), ['preset-a', 'preset-b']);
  assert.ok(selects.every(select => select.disabled));
});

test('ignores invalid provider model IDs while keeping valid options and saved bindings', async () => {
  global.fetch = async url => {
    if (url === '/api/prompt-presets') {
      return Response.json({ presets: [{ id: 'preset-a', name: '预设 A' }] });
    }
    if (url === '/api/models') {
      return Response.json({ models: [null, 123, ' ', ' valid ', 'valid'] });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const saved = { model: 'legacy', preset_id: 'preset-a' };
  const { view, history } = renderControlled([saved]);
  const select = view.getByLabelText('preset.modelBindAddModel');
  await waitFor(() => assert.equal(select.disabled, false));
  assert.deepEqual(Array.from(select.options, option => option.value), ['', 'valid']);
  fireEvent.change(select, { target: { value: 'valid' } });
  assert.deepEqual(history.at(-1), [saved, { model: 'valid', preset_id: 'preset-a' }]);
});

test('removing a cross-provider model keeps the empty preset card and lets user re-bind it elsewhere', async () => {
  global.fetch = async url => {
    if (url === '/api/prompt-presets') {
      return Response.json({ presets: [{ id: 'preset-a', name: '预设 A' }] });
    }
    if (url === '/api/models') {
      return Response.json({ models: ['current-provider-model'] });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const { view, history } = renderControlled([
    { model: 'legacy-provider-model', preset_id: 'preset-a' },
  ]);

  await waitFor(() => assert.equal(view.getByLabelText('preset.modelBindPreset').disabled, false));

  // 移除最后一个旧模型：卡片仍保留（产出 model:'' 占位项），且旧模型仍可从下拉重新绑定
  fireEvent.click(view.getByRole('button', { name: 'preset.modelBindRemoveModel legacy-provider-model' }));
  assert.deepEqual(history.at(-1), [{ model: '', preset_id: 'preset-a' }]);
  assert.ok(view.getByText('preset.modelBindGroupEmpty'));

  const addSelect = view.getByLabelText('preset.modelBindAddModel');
  assert.ok(addSelect.querySelector('option[value="legacy-provider-model"]'));

  fireEvent.change(addSelect, { target: { value: 'legacy-provider-model' } });
  assert.deepEqual(history.at(-1), [{ model: 'legacy-provider-model', preset_id: 'preset-a' }]);
});

test('flags duplicate models from legacy or malformed input and clears warning once resolved', async () => {
  global.fetch = async url => {
    if (url === '/api/prompt-presets') {
      return Response.json({
        presets: [
          { id: 'preset-a', name: '预设 A' },
          { id: 'preset-b', name: '预设 B' },
        ],
      });
    }
    if (url === '/api/models') {
      return Response.json({ models: ['dup-model'] });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const { view } = renderControlled([
    { model: 'dup-model', preset_id: 'preset-a' },
    { model: 'dup-model', preset_id: 'preset-b' },
  ]);

  await waitFor(() => assert.equal(view.getAllByLabelText('preset.modelBindPreset')[0].disabled, false));
  assert.ok(view.getByText('preset.modelBindDuplicate'));

  const removeButtons = view.getAllByRole('button', { name: 'preset.modelBindRemoveModel dup-model' });
  assert.equal(removeButtons.length, 2);
  fireEvent.click(removeButtons[1]);

  assert.equal(view.queryByText('preset.modelBindDuplicate'), null);
});
