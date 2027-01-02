const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const React = require('react');
const ts = require('typescript');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
const { cleanup, fireEvent, render } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

function loadTypeScript(module, filename) {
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
}

require.extensions['.ts'] = loadTypeScript;
require.extensions['.tsx'] = loadTypeScript;

function assertNoOrphanLabels(container) {
  const orphaned = [...container.querySelectorAll('label')]
    .filter(label => label.control === null)
    .map(label => label.textContent?.trim() || '<empty>');
  assert.deepEqual(orphaned, []);
}

function loadSettingsComponents() {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/components/ui/icons') {
      return new Proxy({}, { get: () => () => React.createElement('span', { 'aria-hidden': 'true' }) });
    }
    if (request === 'next/link') {
      return {
        __esModule: true,
        default: ({ children, href, ...props }) => React.createElement('a', { href, ...props }, children),
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    for (const modulePath of [
      '../src/components/settings/ImageGenSettingsSection.tsx',
      '../src/components/settings/memory/MemoryEngineSection.tsx',
    ]) {
      delete require.cache[require.resolve(modulePath)];
    }
    return {
      ImageGenSettingsSection: require('../src/components/settings/ImageGenSettingsSection.tsx').ImageGenSettingsSection,
      MemoryEngineSection: require('../src/components/settings/memory/MemoryEngineSection.tsx').MemoryEngineSection,
    };
  } finally {
    Module._load = originalLoad;
  }
}

function loadSettingsPage() {
  const noop = () => {};
  const asyncNoop = async () => {};
  const nullPanel = () => null;
  const memoryIndexPanel = {
    status: null,
    loading: false,
    rebuilding: false,
    retrying: false,
    indexingUnindexed: false,
    clearing: false,
    clearingOther: false,
    stopping: false,
    error: null,
    activeTasks: [],
    blockedReason: null,
    loadMemoryIndexStatus: asyncNoop,
    handleRetryFailedMemoryIndex: noop,
    handleRebuildMemoryIndex: noop,
    handleIndexUnindexedMemoryIndex: noop,
    handleClearMemoryIndex: noop,
    handleClearOtherTargetMemoryIndex: noop,
    handleStopCurrentMemoryTask: noop,
  };
  const memoryManagementPanel = {
    memoryManagementCharacterId: '',
    memoryManagementCharacterIdRef: { current: '' },
    handleMemoryManagementCharacterChange: noop,
    loadMemoryManagementCharacters: asyncNoop,
  };
  const memoryProfilePanel = { resetProfile: noop, loadMemoryProfile: asyncNoop };
  const memoryArchivePanel = {
    resetArchiveForCharacterChange: noop,
    loadMemoryArchiveMemories: asyncNoop,
    loadMemoryArchiveBatches: asyncNoop,
  };

  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === 'next/navigation') return { useRouter: () => ({ push: noop, replace: noop }) };
    if (request === 'next/link') {
      return {
        __esModule: true,
        default: ({ children, href, ...props }) => React.createElement('a', { href, ...props }, children),
      };
    }
    if (request === '@/lib/i18n-context') return { useTranslation: () => ({ t: key => key, setLang: noop }) };
    if (request === '@/components/ui/Toast') return { useToast: () => ({ showToast: noop }) };
    if (request === '@/components/ui/icons') {
      return new Proxy({}, { get: () => () => React.createElement('span', { 'aria-hidden': 'true' }) });
    }
    if (request === '@/lib/font-stacks') return { applyFontStyle: noop, applyFontSize: noop };
    if (request === '@/lib/theme-provider') return { writeThemeStorage: noop };
    if (request === '@/hooks/settings/useSettingsAuth') {
      return { useSettingsAuth: () => ({ authEnabled: false, handleLogout: noop }) };
    }
    if (request === '@/hooks/settings/useSettingsProviders') {
      return {
        useSettingsProviders: () => ({
          providers: [],
          activeProviderId: null,
          editingProvider: {
            id: '',
            name: '',
            api_base: '',
            api_key: '',
            model: '',
            temperature: 1,
            max_tokens: 4096,
            context_window: 131072,
          },
          setEditingProvider: noop,
          handleActivateProvider: noop,
          handleDeleteProvider: noop,
          handleSaveProvider: noop,
          handleSaveCurrentAsProvider: noop,
          handleUpdateCurrentProvider: noop,
          runProviderOperation: operation => operation(),
          isProviderOperationPending: () => false,
        }),
      };
    }
    if (request === '@/hooks/settings/useMemoryIndexPanel') return { useMemoryIndexPanel: () => memoryIndexPanel };
    if (request === '@/hooks/settings/useMemoryManagementCharacters') return { useMemoryManagementCharacters: () => memoryManagementPanel };
    if (request === '@/hooks/settings/useMemoryProfilePanel') return { useMemoryProfilePanel: () => memoryProfilePanel };
    if (request === '@/hooks/settings/useMemoryArchivePanel') return { useMemoryArchivePanel: () => memoryArchivePanel };
    if (/^@\/components\/settings\/memory\/(?!MemoryEngineSection)/.test(request)) {
      const exportName = path.basename(request);
      return { [exportName]: nullPanel };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const resolved = require.resolve('../src/app/settings/page.tsx');
    delete require.cache[resolved];
    return require(resolved).default;
  } finally {
    Module._load = originalLoad;
  }
}

const t = key => key;
const noop = () => {};
const parseNumber = value => Number(value) || 0;

test.afterEach(() => cleanup());
test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
  Module._resolveFilename = originalResolveFilename;
  delete require.extensions['.ts'];
  delete require.extensions['.tsx'];
});

test('settings page visible labels resolve to API and generation controls', () => {
  const previousFetch = global.fetch;
  global.fetch = () => new Promise(() => {});
  try {
    const SettingsPage = loadSettingsPage();
    const view = render(React.createElement(SettingsPage));

    assert.equal(view.getByLabelText('settings.providerName').id, 'settings-provider-name');
    assert.equal(view.getAllByLabelText('settings.apiBase').length, 2);
    assert.equal(view.getAllByLabelText('settings.apiKey').length, 2);
    assert.equal(view.getAllByLabelText('settings.model').length, 2);
    assertNoOrphanLabels(view.container);

    fireEvent.click(view.getByRole('button', { name: 'settings.tabGeneration' }));
    for (const label of [
      'settings.temperature',
      'settings.maxTokens',
      'settings.contextWindow',
      'settings.topP',
      'settings.topK',
      'settings.frequencyPenalty',
      'settings.presencePenalty',
      'settings.repetitionPenalty',
      'settings.seed',
    ]) {
      assert.equal(view.getAllByLabelText(label).filter(element => !element.closest('[hidden]')).length, 1);
    }
    assertNoOrphanLabels(view.container);
  } finally {
    global.fetch = previousFetch;
  }
});

test('image generation labels resolve across every conditional engine', () => {
  const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
  const { ImageGenSettingsSection } = loadSettingsComponents();

  for (const engine of ['sd', 'nai', 'nai_custom', 'comfyui', 'custom']) {
    const settings = {
      ...DEFAULT_SETTINGS,
      image_gen: { ...DEFAULT_SETTINGS.image_gen, enabled: true, engine },
    };
    const view = render(React.createElement(ImageGenSettingsSection, {
      settings,
      update: noop,
      parseNumber,
      t,
    }));

    assert.equal(view.getByLabelText('settings.imageGenEngine').tagName, 'SELECT');
    if (engine === 'sd') assert.equal(view.getByLabelText('settings.imageGenSDUrl').tagName, 'INPUT');
    if (engine === 'nai') assert.equal(view.getByLabelText('settings.imageGenNAIArtist').tagName, 'TEXTAREA');
    if (engine === 'nai') {
      assert.equal(view.getByLabelText('settings.imageGenNAIKey').id, 'settings-image-nai-key');
      assert.equal(view.queryByLabelText('settings.imageGenCustomUrl') === null, true);
    }
    if (engine === 'nai_custom') {
      assert.equal(view.getByLabelText('settings.imageGenCustomUrl').id, 'settings-image-nai-custom-url');
      assert.equal(view.getByLabelText('settings.imageGenCustomKey').id, 'settings-image-nai-custom-key');
      assert.equal(view.queryByLabelText('settings.imageGenNAIKey') === null, true);
      assert.equal(view.getByLabelText('settings.imageGenNAIModel').tagName, 'SELECT');
      assert.equal(view.getByLabelText('settings.imageGenNAIArtist').tagName, 'TEXTAREA');
      assert.equal(view.getByLabelText('settings.imageGenNAINeg').tagName, 'TEXTAREA');
    }
    if (engine === 'comfyui') assert.equal(view.getByLabelText('settings.imageGenComfyWorkflow').tagName, 'TEXTAREA');
    if (engine === 'custom') assert.equal(view.getByLabelText('settings.imageGenCustomUrl').tagName, 'INPUT');
    assertNoOrphanLabels(view.container);
    view.unmount();
  }
});

test('NovelAI V5 Medium locks unsupported settings in the UI while keeping scale and size editable', () => {
  const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
  const { ImageGenSettingsSection } = loadSettingsComponents();

  const settings = {
    ...DEFAULT_SETTINGS,
    image_gen: {
      ...DEFAULT_SETTINGS.image_gen,
      enabled: true,
      engine: 'nai',
      nai_model: 'nai-diffusion-5-full-medium',
      nai_sampler: 'k_dpmpp_2m',
      nai_noise_schedule: 'native',
      nai_steps: 28,
      nai_scale: 6.5,
      nai_cfg_rescale: 0.4,
      nai_negative_prompt: 'saved-neg',
    },
  };
  const view = render(React.createElement(ImageGenSettingsSection, {
    settings,
    update: noop,
    t,
  }));

  const modelSelect = view.getByLabelText('settings.imageGenNAIModel');
  assert.equal(modelSelect.value, 'nai-diffusion-5-full-medium');
  assert.ok(view.getByText('settings.imageGenNAIMediumHint'));

  const samplerSelect = view.getByLabelText('settings.imageGenNAISampler');
  assert.equal(samplerSelect.disabled, true);
  assert.equal(samplerSelect.value, 'k_euler_ancestral');

  const scheduleSelect = view.getByLabelText('settings.imageGenNAINoiseSchedule');
  assert.equal(scheduleSelect.disabled, true);
  assert.equal(scheduleSelect.value, 'karras');

  const stepsInput = view.getByLabelText('settings.imageGenNAISteps');
  assert.equal(stepsInput.disabled, true);
  assert.equal(stepsInput.value, '14');

  const rescaleInput = view.getByLabelText('settings.imageGenNAICfgRescale');
  assert.equal(rescaleInput.disabled, true);
  assert.equal(rescaleInput.value, '0');

  const negInput = view.getByLabelText('settings.imageGenNAINeg');
  assert.equal(negInput.disabled, true);
  assert.equal(negInput.value, 'saved-neg');

  assert.equal(view.getByLabelText('settings.imageGenNAIScale').disabled, false);
  assert.equal(view.getByLabelText('settings.imageGenNAIWidth').disabled, false);
  assert.equal(view.getByLabelText('settings.imageGenNAIHeight').disabled, false);
  assert.equal(view.getByLabelText('settings.imageGenNAIArtist').disabled, false);
  assertNoOrphanLabels(view.container);
  view.unmount();
});

test('NovelAI and NAI-format custom API apply aspect presets and swap dimensions atomically', () => {
  const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
  const { ImageGenSettingsSection } = loadSettingsComponents();

  for (const engine of ['nai', 'nai_custom']) {
    const updates = [];
    const settings = {
      ...DEFAULT_SETTINGS,
      image_gen: {
        ...DEFAULT_SETTINGS.image_gen,
        enabled: true,
        engine,
        nai_width: 832,
        nai_height: 1216,
        nai_steps: 23,
      },
    };
    const props = {
      settings,
      update: (key, value) => updates.push({ key, value }),
      t,
    };
    const view = render(React.createElement(ImageGenSettingsSection, props));

    const presetGroup = view.getByRole('group', { name: 'settings.imageGenNAIAspectPresets' });
    const buttons = presetGroup.querySelectorAll('button');
    assert.equal(buttons.length, 9);

    const portrait23 = view.getByRole('button', { name: /2:3/ });
    const landscape169 = view.getByRole('button', { name: /16:9/ });
    assert.equal(portrait23.getAttribute('aria-pressed'), 'true');
    assert.equal(landscape169.getAttribute('aria-pressed'), 'false');

    fireEvent.click(landscape169);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].key, 'image_gen');
    assert.deepEqual(updates[0].value, { ...settings.image_gen, nai_width: 1344, nai_height: 768 });
    view.rerender(React.createElement(ImageGenSettingsSection, {
      ...props,
      settings: { ...settings, image_gen: updates[0].value },
    }));
    assert.equal(landscape169.getAttribute('aria-pressed'), 'true');

    const swapBtn = view.getByRole('button', { name: 'settings.imageGenNAISwapSize' });
    assert.equal(swapBtn.disabled, false);
    fireEvent.click(swapBtn);
    assert.equal(updates.length, 2);
    assert.equal(updates[1].key, 'image_gen');
    assert.deepEqual(updates[1].value, { ...settings.image_gen, nai_width: 768, nai_height: 1344 });

    assert.ok(view.getByText('settings.imageGenNAISizeStatusWithinLimits'));
    assertNoOrphanLabels(view.container);
    view.unmount();
  }
});

test('NovelAI size status covers invalid dimensions, step limits, and V5 Medium effective steps', () => {
  const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
  const { ImageGenSettingsSection } = loadSettingsComponents();

  const cases = [
    {
      patch: { nai_width: 1024, nai_height: 1024, nai_steps: 28 },
      expectedStatus: 'settings.imageGenNAISizeStatusWithinLimits',
      swapDisabled: true,
    },
    {
      patch: { nai_width: 1024, nai_height: 1536, nai_steps: 23 },
      expectedStatus: 'settings.imageGenNAISizeStatusOverPixels',
      swapDisabled: false,
    },
    {
      patch: { nai_width: 832, nai_height: 1216, nai_steps: 30 },
      expectedStatus: 'settings.imageGenNAISizeStatusOverSteps',
      swapDisabled: false,
    },
    {
      patch: { nai_width: 800, nai_height: 1200, nai_steps: 23 },
      expectedStatus: 'settings.imageGenNAISizeStatusInvalidDimensions',
      swapDisabled: false,
    },
    {
      patch: { nai_width: 832, nai_height: 1216, nai_steps: 0 },
      expectedStatus: 'settings.imageGenNAISizeStatusInvalidSteps',
      swapDisabled: false,
    },
    {
      // V5 Medium 强制 14 步，即使库里留有 nai_steps: 35 也不应误报超 28 步
      patch: { nai_model: 'nai-diffusion-5-full-medium', nai_width: 832, nai_height: 1216, nai_steps: 35 },
      expectedStatus: 'settings.imageGenNAISizeStatusWithinLimits',
      swapDisabled: false,
    },
  ];

  for (const item of cases) {
    const settings = {
      ...DEFAULT_SETTINGS,
      image_gen: { ...DEFAULT_SETTINGS.image_gen, enabled: true, engine: 'nai', ...item.patch },
    };
    const view = render(React.createElement(ImageGenSettingsSection, {
      settings,
      update: noop,
      t,
    }));
    assert.ok(view.getByText(item.expectedStatus));
    assert.equal(view.getByRole('button', { name: 'settings.imageGenNAISwapSize' }).disabled, item.swapDisabled);
    view.unmount();
  }
});

test('NovelAI size status explains billing qualifications in both languages', () => {
  const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
  const { t: translate } = require('../src/lib/i18n.ts');
  const { ImageGenSettingsSection } = loadSettingsComponents();
  const cases = [
    {
      lang: 'zh',
      presetTitle: '画幅比例预设',
      officialNote: /V5.*剩余的 Opus 生图额度/,
      customNote: /自定义接口按服务商规则计费/,
      guaranteedCharge: /将消耗 Anlas/,
    },
    {
      lang: 'en',
      presetTitle: 'Aspect Ratio Presets',
      officialNote: /V5.*remaining Opus image quota/,
      customNote: /custom APIs, billing follows the provider/,
      guaranteedCharge: /will cost Anlas/,
    },
  ];
  for (const { lang, presetTitle, officialNote, customNote, guaranteedCharge } of cases) {
    const imageGen = {
      ...DEFAULT_SETTINGS.image_gen,
      enabled: true,
      engine: 'nai',
      nai_model: 'nai-diffusion-5-full',
    };
    const props = {
      settings: { ...DEFAULT_SETTINGS, image_gen: imageGen },
      update: noop,
      t: key => translate(key, lang),
    };
    const view = render(React.createElement(ImageGenSettingsSection, props));

    assert.ok(view.getByRole('group', { name: presetTitle }));
    assert.match(view.getByRole('status').textContent, officialNote);
    assert.doesNotMatch(view.getByRole('status').textContent, customNote);

    view.rerender(React.createElement(ImageGenSettingsSection, {
      ...props,
      settings: {
        ...DEFAULT_SETTINGS,
        image_gen: { ...imageGen, engine: 'nai_custom', nai_width: 1536 },
      },
    }));
    const customStatus = view.getByRole('status').textContent;
    assert.match(customStatus, /1,048,576/);
    assert.match(customStatus, customNote);
    assert.doesNotMatch(customStatus, officialNote);
    assert.doesNotMatch(customStatus, guaranteedCharge);
    view.unmount();
  }
});

test('memory model labels keep one target id for input and select variants', () => {
  const { DEFAULT_MEMORY_ENGINE_SETTINGS, DEFAULT_SETTINGS } = require('../src/types/index.ts');
  const { MemoryEngineSection } = loadSettingsComponents();

  for (const withModelLists of [false, true]) {
    const settings = {
      ...DEFAULT_SETTINGS,
      memory_engine: {
        ...DEFAULT_MEMORY_ENGINE_SETTINGS,
        enabled: true,
        index_enabled: true,
        chat_injection_mode: 'hybrid',
        reranker_enabled: true,
      },
      memory_trigger_interval_enabled: true,
      memory_trigger_time_enabled: true,
      memory_trigger_keyword_enabled: true,
      limit_inject: true,
    };
    const models = withModelLists ? ['model-a'] : [];
    const view = render(React.createElement(MemoryEngineSection, {
      settings,
      providers: [],
      bgModelList: models,
      bgModelLoading: false,
      bgModelError: null,
      embeddingModelList: models,
      embeddingModelLoading: false,
      embeddingModelError: null,
      rerankerModelList: models,
      rerankerModelLoading: false,
      rerankerModelError: null,
      update: noop,
      updateMemoryEngine: noop,
      onFetchBgModels: noop,
      onFetchEmbeddingModels: noop,
      onFetchRerankerModels: noop,
      onClearBgModelList: noop,
      onClearEmbeddingModelList: noop,
      onClearRerankerModelList: noop,
      parseNumber,
      t,
      children: null,
    }));

    const expectedTag = withModelLists ? 'SELECT' : 'INPUT';
    assert.equal(view.queryByLabelText('settings.memoryBackgroundModel'), null);
    assert.equal(view.getByLabelText('settings.memoryEmbeddingModel').tagName, expectedTag);
    assert.equal(view.getByLabelText('settings.memoryRerankerModel').tagName, expectedTag);
    assertNoOrphanLabels(view.container);
    view.unmount();
  }
});

test('memory package token budget stays blank while editing and resets on blur', () => {
  const { DEFAULT_MEMORY_ENGINE_SETTINGS, DEFAULT_SETTINGS } = require('../src/types/index.ts');
  const { MemoryEngineSection } = loadSettingsComponents();

  function MemoryBudgetHarness() {
    const [memoryEngine, setMemoryEngine] = React.useState({
      ...DEFAULT_MEMORY_ENGINE_SETTINGS,
      enabled: true,
      index_enabled: true,
      chat_injection_mode: 'full',
      memory_package_token_budget: 51200,
    });

    return React.createElement(MemoryEngineSection, {
      settings: {
        ...DEFAULT_SETTINGS,
        memory_engine: memoryEngine,
      },
      providers: [],
      bgModelList: [],
      bgModelLoading: false,
      bgModelError: null,
      embeddingModelList: [],
      embeddingModelLoading: false,
      embeddingModelError: null,
      rerankerModelList: [],
      rerankerModelLoading: false,
      rerankerModelError: null,
      update: noop,
      updateMemoryEngine: (key, value) => {
        setMemoryEngine(previous => ({ ...previous, [key]: value }));
      },
      onFetchBgModels: noop,
      onFetchEmbeddingModels: noop,
      onFetchRerankerModels: noop,
      onClearBgModelList: noop,
      onClearEmbeddingModelList: noop,
      onClearRerankerModelList: noop,
      parseNumber,
      t,
      children: null,
    });
  }

  const view = render(React.createElement(MemoryBudgetHarness));
  const input = view.getByLabelText('settings.memoryPackageTokenBudget');

  assert.equal(input.value, '51200');
  fireEvent.change(input, { target: { value: '' } });
  assert.equal(input.value, '');

  fireEvent.blur(input);
  assert.equal(input.value, '12000');

  fireEvent.change(input, { target: { value: '64000' } });
  assert.equal(input.value, '64000');
  fireEvent.blur(input);
  assert.equal(input.value, '64000');
});

test('memory index and reranker remain independently configurable without a global chat mode selector', () => {
  const { DEFAULT_MEMORY_ENGINE_SETTINGS, DEFAULT_SETTINGS } = require('../src/types/index.ts');
  const { MemoryEngineSection } = loadSettingsComponents();
  const changes = [];
  const memoryEngine = {
    ...DEFAULT_MEMORY_ENGINE_SETTINGS,
    index_enabled: true,
    chat_injection_mode: 'full',
    reranker_enabled: true,
    memory_package_token_budget: 51200,
    vector_top_k: 120,
  };
  const view = render(React.createElement(MemoryEngineSection, {
    settings: { ...DEFAULT_SETTINGS, memory_engine: memoryEngine },
    providers: [],
    bgModelList: [],
    bgModelLoading: false,
    bgModelError: null,
    embeddingModelList: [],
    embeddingModelLoading: false,
    embeddingModelError: null,
    rerankerModelList: [],
    rerankerModelLoading: false,
    rerankerModelError: null,
    update: noop,
    updateMemoryEngine: (key, value) => changes.push([key, value]),
    onFetchBgModels: noop,
    onFetchEmbeddingModels: noop,
    onFetchRerankerModels: noop,
    onClearBgModelList: noop,
    onClearEmbeddingModelList: noop,
    onClearRerankerModelList: noop,
    parseNumber,
    t,
    children: null,
  }));

  const index = view.getByRole('checkbox', { name: /^settings\.memoryIndexEnabled/ });
  assert.equal(index.checked, true);
  const reranker = view.getByLabelText('settings.memoryRerankerEnabled');
  assert.equal(reranker.checked, true);
  assert.equal(view.getByLabelText('settings.memoryPackageTokenBudget').value, '51200');
  assert.equal(view.queryByLabelText('settings.memoryChatInjectionMode'), null);

  fireEvent.click(index);
  fireEvent.click(reranker);
  assert.deepEqual(changes, [
    ['index_enabled', false],
    ['reranker_enabled', false],
  ]);
  assert.equal(view.getByLabelText('settings.memoryPackageTokenBudget').value, '51200');
  view.unmount();
});

test('settings source has no unassociated label elements', () => {
  for (const relativePath of [
    'src/app/settings/page.tsx',
    'src/components/settings/GenerationSettingsSection.tsx',
    'src/components/settings/MaintenanceSection.tsx',
    'src/components/settings/ImageGenSettingsSection.tsx',
    'src/components/settings/memory/MemoryEngineSection.tsx',
  ]) {
    const source = fs.readFileSync(path.join(root, relativePath), 'utf8');
    const sourceFile = ts.createSourceFile(relativePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const orphaned = [];

    function visit(node) {
      if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === 'label') {
        const hasHtmlFor = node.openingElement.attributes.properties.some(
          attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === 'htmlFor',
        );
        let hasWrappedControl = false;
        function findControl(child) {
          if ((ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child))) {
            const opening = ts.isJsxElement(child) ? child.openingElement : child;
            if (['input', 'select', 'textarea'].includes(opening.tagName.getText(sourceFile))) {
              hasWrappedControl = true;
              return;
            }
          }
          ts.forEachChild(child, findControl);
        }
        ts.forEachChild(node, findControl);
        if (!hasHtmlFor && !hasWrappedControl) orphaned.push(sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1);
      }
      ts.forEachChild(node, visit);
    }

    visit(sourceFile);
    assert.deepEqual(orphaned, [], `${relativePath} contains orphan labels on lines ${orphaned.join(', ')}`);
  }
});
