const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
const previousSessionStorage = Object.getOwnPropertyDescriptor(global, 'sessionStorage');
Object.defineProperty(global, 'sessionStorage', {
  configurable: true,
  writable: true,
  value: window.sessionStorage,
});

const { render, cleanup, fireEvent, waitFor, act } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const originalResolve = Module._resolveFilename;
const originalLoad = Module._load;

Module._resolveFilename = function (request, ...args) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const file of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
    }
  }
  return originalResolve.call(this, request, ...args);
};

function loadTs(module, filename) {
  module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText, filename);
}

require.extensions['.ts'] = loadTs;
require.extensions['.tsx'] = loadTs;

function load(file, mocks = {}) {
  Module._load = function (request, ...args) {
    if (Object.hasOwn(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, ...args);
  };
  try {
    delete require.cache[require.resolve(file)];
    return require(file);
  } finally {
    Module._load = originalLoad;
  }
}

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

function makeCharacter(overrides = {}) {
  return {
    id: 'char-1',
    name: 'Luna',
    avatar_url: null,
    basic_info: 'Silver hair, astronomer',
    personality: 'Calm and curious',
    scenario: 'Observatory at midnight',
    greeting: 'Welcome to the observatory!',
    example_dialogue: '<START>\n{{user}}: Hi\n{{char}}: Hello under the stars.',
    system_prompt: 'Stay in character at all times.',
    other_info: 'Loves chamomile tea',
    image_tags: '',
    user_image_tags: '',
    image_prompt_other_requirements: '',
    active_preset_id: null,
    model_preset_bindings: [],
    memory_chat_injection_mode: 'full',
    reply_suggestions_enabled: false,
    background_provider_id: '',
    background_model: '',
    image_prompt_model: '',
    background_reasoning_by_model: {},
    image_prompt_reasoning_by_model: {},
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeParams(id = 'char-1') {
  const promise = Promise.resolve({ id });
  promise.status = 'fulfilled';
  promise.value = { id };
  return promise;
}

test.afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  window.localStorage.clear();
  delete global.fetch;
});

test.after(() => {
  if (previousSessionStorage) {
    Object.defineProperty(global, 'sessionStorage', previousSessionStorage);
  } else {
    delete global.sessionStorage;
  }
  restoreDom();
  Module._resolveFilename = originalResolve;
});

test('estimatePersonaTokens computes per-field counts, recurring total, largest field, and separate greeting', () => {
  const { estimatePersonaTokens } = require('../src/lib/character-prompt-preview.ts');
  const { estimateClientTokens } = require('../src/lib/token-counter-client.ts');

  const char = makeCharacter({
    system_prompt: 'A short prompt',
    basic_info: 'Basic details about the character with many descriptive words here to be largest',
    personality: 'Kind',
    scenario: 'City',
    other_info: '',
    example_dialogue: '{{user}}: hi\n{{char}}: hello',
    greeting: 'First turn greeting message',
  });

  const breakdown = estimatePersonaTokens(char);
  assert.equal(breakdown.systemPrompt, estimateClientTokens(char.system_prompt));
  assert.equal(breakdown.basicInfo, estimateClientTokens(char.basic_info));
  assert.equal(breakdown.personality, estimateClientTokens(char.personality));
  assert.equal(breakdown.scenario, estimateClientTokens(char.scenario));
  assert.equal(breakdown.otherInfo, 0);
  assert.equal(breakdown.exampleDialogue, estimateClientTokens(char.example_dialogue));
  assert.equal(breakdown.greeting, estimateClientTokens(char.greeting));
  assert.equal(
    breakdown.personaTotal,
    breakdown.systemPrompt + breakdown.basicInfo + breakdown.personality + breakdown.scenario + breakdown.otherInfo + breakdown.exampleDialogue,
  );
  assert.equal(breakdown.largestField?.key, 'basic_info');
});

test('resolveEffectivePresetId prefers matching model_preset_bindings over active_preset_id and treats __none__ as standard mode', () => {
  const { resolveEffectivePresetId } = require('../src/lib/character-prompt-preview.ts');

  const char = makeCharacter({
    active_preset_id: 'preset-default',
    model_preset_bindings: [
      { model: 'gpt-4o', preset_id: 'preset-gpt' },
      { model: 'claude-3.7', preset_id: '__none__' },
    ],
  });

  assert.deepEqual(resolveEffectivePresetId(char, 'gpt-4o'), {
    presetId: 'preset-gpt',
    source: 'modelBinding',
    matchedModel: 'gpt-4o',
  });

  assert.deepEqual(resolveEffectivePresetId(char, 'claude-3.7'), {
    presetId: null,
    source: 'modelBinding',
    matchedModel: 'claude-3.7',
  });

  assert.deepEqual(resolveEffectivePresetId(char, 'deepseek-chat'), {
    presetId: 'preset-default',
    source: 'characterDefault',
    matchedModel: null,
  });
});

test('buildStandardPromptPreview matches buildSystemPrompt section order and renderExampleDialogue formatting', () => {
  const { buildStandardPromptPreview } = require('../src/lib/character-prompt-preview.ts');
  const char = makeCharacter();
  const preview = buildStandardPromptPreview(char, { includeExampleDialogue: true });

  assert.equal(preview.mode, 'standard');
  assert.equal(preview.hasSpresetRuntime, false);
  assert.equal(preview.blocks.length, 1);
  const content = preview.blocks[0].content;

  const idxName = content.indexOf('## 角色名称\nLuna');
  const idxSys = content.indexOf('Stay in character at all times.');
  const idxBasic = content.indexOf('## 基本信息\nSilver hair, astronomer');
  const idxPers = content.indexOf('## 角色性格\nCalm and curious');
  const idxScen = content.indexOf('## 场景设定\nObservatory at midnight');
  const idxOther = content.indexOf('## 其他补充信息\nLoves chamomile tea');
  const idxExample = content.indexOf('## 示例对话');

  assert.ok(idxName >= 0 && idxName < idxSys);
  assert.ok(idxSys < idxBasic);
  assert.ok(idxBasic < idxPers);
  assert.ok(idxPers < idxScen);
  assert.ok(idxScen < idxOther);
  assert.ok(idxOther < idxExample);
  assert.match(content, /<example_dialogue>\n用户: Hi\nLuna: Hello under the stars\.\n<\/example_dialogue>/);
});

test('buildPresetPromptPreview renders ordered preset markers, placeholders, and detects SPreset runtime scripts', () => {
  const { buildPresetPromptPreview } = require('../src/lib/character-prompt-preview.ts');
  const char = makeCharacter();
  const preset = {
    extensions: {
      SPreset: {
        FinalRequestProcessing: { enabled: true, script: 'return req;' },
      },
    },
  };
  const entries = [
    { id: 'e1', preset_id: 'p1', name: 'Main', role: 'system', content: 'Hello {{char}} and {{user}}', is_marker: false, marker_key: null, is_system_prompt: true, injection_position: 0, injection_depth: 4, injection_order: 100, forbid_overrides: false, enabled: true, sort_order: 10, created_at: '', updated_at: '' },
    { id: 'e2', preset_id: 'p1', name: 'Description', role: 'system', content: '', is_marker: true, marker_key: 'charDescription', is_system_prompt: false, injection_position: 0, injection_depth: 4, injection_order: 100, forbid_overrides: false, enabled: true, sort_order: 20, created_at: '', updated_at: '' },
    { id: 'e3', preset_id: 'p1', name: 'Disabled', role: 'user', content: 'Should not appear', is_marker: false, marker_key: null, is_system_prompt: false, injection_position: 0, injection_depth: 4, injection_order: 100, forbid_overrides: false, enabled: false, sort_order: 25, created_at: '', updated_at: '' },
    { id: 'e4', preset_id: 'p1', name: 'Memory', role: 'system', content: '', is_marker: true, marker_key: 'memoryPackage', is_system_prompt: false, injection_position: 0, injection_depth: 4, injection_order: 100, forbid_overrides: false, enabled: true, sort_order: 30, created_at: '', updated_at: '' },
    { id: 'e5', preset_id: 'p1', name: 'History', role: 'system', content: '', is_marker: true, marker_key: 'chatHistory', is_system_prompt: false, injection_position: 0, injection_depth: 4, injection_order: 100, forbid_overrides: false, enabled: true, sort_order: 40, created_at: '', updated_at: '' },
  ];

  const preview = buildPresetPromptPreview(char, preset, entries);
  assert.equal(preview.mode, 'preset');
  assert.equal(preview.hasSpresetRuntime, true);
  assert.equal(preview.blocks.length, 4);
  assert.equal(preview.blocks[0].content, 'Hello Luna and 用户');
  assert.equal(preview.blocks[1].content, 'Stay in character at all times.\n\nSilver hair, astronomer');
  assert.equal(preview.blocks[2].isPlaceholder, true);
  assert.equal(preview.blocks[2].markerKey, 'memoryPackage');
  assert.equal(preview.blocks[3].isPlaceholder, true);
  assert.equal(preview.blocks[3].markerKey, 'chatHistory');
});

test('CharacterEditor updates token badges live without network calls, previews presets only when open, and supports Save / Save & Stay / Save & Test in Chat', async () => {
  const initialChar = makeCharacter({ active_preset_id: 'preset-1' });
  const pushes = [];
  const toasts = [];
  const fetchCalls = [];
  let savedRecord = { ...initialChar };

  global.fetch = async (url, init = {}) => {
    fetchCalls.push({ url: String(url), method: init.method || 'GET', signal: init.signal });
    if (url === '/api/settings') {
      return json({ context_window: 10000, model: 'gpt-4o', example_dialogue: true });
    }
    if (url === `/api/characters/${initialChar.id}` && (!init.method || init.method === 'GET')) {
      return json(savedRecord);
    }
    if (url === `/api/characters/${initialChar.id}` && init.method === 'PUT') {
      savedRecord = { ...savedRecord, ...JSON.parse(init.body) };
      return json(savedRecord);
    }
    if (url === '/api/prompt-presets/preset-1') {
      return json({
        id: 'preset-1',
        name: 'Story Preset',
        description: '',
        is_built_in: false,
        story_plot_strip: false,
        strip_tags: [],
        import_warnings: [],
        extensions: { SPreset: { FinalRequestProcessing: { enabled: true, script: 'return req;' } } },
        created_at: '',
        updated_at: '',
      });
    }
    if (url === '/api/prompt-presets/preset-1/entries') {
      return json({
        entries: [
          { id: 'e1', preset_id: 'preset-1', name: 'Intro', role: 'system', content: 'Guide {{char}}', is_marker: false, marker_key: null, is_system_prompt: true, injection_position: 0, injection_depth: 4, injection_order: 100, forbid_overrides: false, enabled: true, sort_order: 10, created_at: '', updated_at: '' },
          { id: 'e2', preset_id: 'preset-1', name: 'CharDesc', role: 'system', content: '', is_marker: true, marker_key: 'charDescription', is_system_prompt: false, injection_position: 0, injection_depth: 4, injection_order: 100, forbid_overrides: false, enabled: true, sort_order: 20, created_at: '', updated_at: '' },
        ],
      });
    }
    return json({ error: 'Not found' }, 404);
  };

  const t = key => key;
  const showToast = (...args) => toasts.push(args);

  const Editor = load('../src/app/characters/[id]/page.tsx', {
    'next/navigation': { useRouter: () => ({ push: value => pushes.push(value) }) },
    '@/lib/i18n-context': { useTranslation: () => ({ t }) },
    '@/components/ui/Toast': { useToast: () => ({ showToast }) },
    '@/lib/virtual-keyboard': { dismissVirtualKeyboard: async () => {} },
    '@/lib/character-list-cache': { getCharacterListCache: () => [], setCharacterListCache: () => {} },
    '@/lib/character-context-cache': { clearCharacterContext: () => {} },
    '@/lib/image-blob-cache': { forgetImageBlobs: async () => {} },
    '@/components/ui/PresetSelectField': { __esModule: true, default: () => null },
    '@/components/ui/ModelPresetBindingsField': { __esModule: true, default: () => null },
    '@/components/ui/CharacterTaskModelsField': { __esModule: true, default: () => null },
    '@/components/characters/CharacterExportDialog': { CharacterExportDialog: () => null },
  }).default;

  const view = render(React.createElement(Editor, { params: makeParams(initialChar.id) }));
  await waitFor(() => assert.ok(view.queryByTestId('character-token-budget-bar')));
  await waitFor(() => assert.ok(view.queryByTestId('token-budget-percent')));

  // Preset entries must NOT be fetched while preview is collapsed
  assert.equal(fetchCalls.filter(c => c.url.includes('/api/prompt-presets/')).length, 0);

  // Typing updates inline badge and budget bar immediately without extra fetch calls
  const countBeforeEdit = fetchCalls.length;
  const basicInfoBefore = view.getByTestId('token-badge-basic_info').textContent;
  const basicTextarea = view.getByLabelText('editor.basicInfo');
  fireEvent.change(basicTextarea, { target: { value: 'Silver hair, astronomer, keeper of the ancient celestial maps and star charts.' } });
  const basicInfoAfter = view.getByTestId('token-badge-basic_info').textContent;
  assert.notEqual(basicInfoAfter, basicInfoBefore);
  assert.equal(fetchCalls.length, countBeforeEdit);

  // Opening preview fetches preset + entries and displays SPreset notice
  fireEvent.click(view.getByText('editor.showPromptPreview'));
  await waitFor(() => assert.ok(view.queryByTestId('spreset-runtime-notice')));
  assert.equal(fetchCalls.filter(c => c.url === '/api/prompt-presets/preset-1').length, 1);
  assert.equal(fetchCalls.filter(c => c.url === '/api/prompt-presets/preset-1/entries').length, 1);
  assert.ok(view.getByTestId('compiled-prompt-preview-panel').textContent.includes('Guide Luna'));

  // Switch to World tab, then click Save and Stay: stays on World tab, clears dirty, updates saved baseline
  fireEvent.click(view.getByText('editor.tabWorld'));
  fireEvent.change(view.getByLabelText('editor.scenario'), { target: { value: 'Updated rooftop observatory' } });
  fireEvent.click(view.getByText('editor.saveAndStay'));
  await waitFor(() => assert.equal(fetchCalls.filter(c => c.method === 'PUT').length, 1));
  assert.equal(pushes.length, 0);
  assert.equal(view.getByRole('tab', { name: 'editor.tabWorld' }).getAttribute('aria-selected'), 'true');
  assert.ok(view.getByText('common.noUnsavedChanges'));

  // Edit again and click Discard Changes -> resets to the latest Save-and-Stay baseline, not the original load
  fireEvent.change(view.getByLabelText('editor.scenario'), { target: { value: 'Temporary unsaved draft' } });
  fireEvent.click(view.getByText('common.discardChanges'));
  fireEvent.click(view.getByText('common.confirm'));
  assert.equal(view.getByLabelText('editor.scenario').value, 'Updated rooftop observatory');

  // Save and Test in Chat persists and stores one-shot handoff in sessionStorage
  fireEvent.change(view.getByLabelText('editor.scenario'), { target: { value: 'Ready for chat test' } });
  fireEvent.click(view.getByText('editor.saveAndTestChat'));
  await waitFor(() => assert.equal(pushes.length, 1));
  assert.equal(pushes[0], '/');
  assert.equal(window.sessionStorage.getItem('lumimuse_open_character_chat'), initialChar.id);
  assert.equal(window.sessionStorage.getItem('lumimuse_open_sidebar'), null);

  // Regular Save still sets lumimuse_open_sidebar and pushes /
  window.sessionStorage.clear();
  fireEvent.click(view.getByText('editor.save'));
  await waitFor(() => assert.equal(pushes.length, 2));
  assert.equal(window.sessionStorage.getItem('lumimuse_open_sidebar'), '1');
});

test('Home consumes lumimuse_open_character_chat on mobile and desktop without opening sidebar drawer', async () => {
  const targetChar = makeCharacter({ id: 'char-test-chat', name: 'Nova' });
  const lastChar = makeCharacter({ id: 'char-old', name: 'Old' });

  // Simulate mobile viewport (matchMedia returns false for desktop query)
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

  window.localStorage.setItem('lumimuse_last_chat', JSON.stringify({ characterId: lastChar.id, conversationId: 'conv-old' }));
  window.sessionStorage.setItem('lumimuse_open_character_chat', targetChar.id);
  window.sessionStorage.setItem('lumimuse_open_sidebar', '1');

  const requestedUrls = [];
  global.fetch = async (url) => {
    requestedUrls.push(String(url));
    if (url === `/api/characters/${targetChar.id}`) return json(targetChar);
    return json(lastChar);
  };

  let modalProps = null;
  let chatViewProps = null;
  const Home = load('../src/app/page.tsx', {
    '@/components/sidebar/Sidebar': {
      __esModule: true,
      default: props => React.createElement('div', { 'data-testid': 'sidebar', 'data-character-id': props.selectedCharacterId ?? '' }),
    },
    '@/components/chat/ChatView': {
      __esModule: true,
      default: props => {
        chatViewProps = props;
        return React.createElement('div', { 'data-testid': 'chat-view', 'data-character-id': props.character?.id ?? '' });
      },
    },
    '@/components/search/GlobalSearch': { __esModule: true, default: () => null },
    '@/components/ui/Modal': {
      __esModule: true,
      default: props => {
        modalProps = props;
        return React.createElement('div', { 'data-testid': 'sidebar-drawer', 'data-open': String(props.open) });
      },
    },
  }).default;

  try {
    const view = render(React.createElement(Home));
    await waitFor(() => assert.equal(view.getByTestId('chat-view').getAttribute('data-character-id'), targetChar.id));
    assert.equal(window.sessionStorage.getItem('lumimuse_open_character_chat'), null);
    assert.equal(modalProps.open, false);
    assert.equal(chatViewProps.character.id, targetChar.id);
    assert.deepEqual(requestedUrls, [`/api/characters/${targetChar.id}`]);
  } finally {
    window.matchMedia = originalMatchMedia;
  }
});
