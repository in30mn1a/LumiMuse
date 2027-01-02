const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { spawnSync } = require('node:child_process');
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

const { t: translate, formatTemplate } = require('../src/lib/i18n.ts');
const FormField = require('../src/components/ui/FormField.tsx').default;

function iconStub() {
  return React.createElement('span', { 'aria-hidden': 'true' });
}

function loadWithLang(modulePath, lang, extraMocks = {}) {
  const t = key => translate(key, lang);
  const noop = () => {};
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.hasOwn(extraMocks, request)) return extraMocks[request];
    if (request === '@/lib/i18n-context') return { useTranslation: () => ({ t, lang, setLang: noop }) };
    if (request === '@/components/ui/icons') return new Proxy({}, { get: () => iconStub });
    if (request === '@/components/ui/Toast') return { useToast: () => ({ showToast: noop }) };
    if (request === 'next/link') {
      return {
        __esModule: true,
        default: ({ children, href, ...props }) => React.createElement('a', { href, ...props }, children),
      };
    }
    if (request === 'next/navigation') {
      return { useRouter: () => ({ push: noop, replace: noop }) };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const resolved = require.resolve(modulePath);
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    Module._load = originalLoad;
  }
}

function assertNoOrphanLabels(container) {
  const orphaned = [...container.querySelectorAll('label')]
    .filter(label => label.control === null)
    .map(label => label.textContent?.trim() || '<empty>');
  assert.deepEqual(orphaned, []);
}

test.afterEach(() => cleanup());
test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
  Module._resolveFilename = originalResolveFilename;
  delete require.extensions['.ts'];
  delete require.extensions['.tsx'];
});

test('FormField wires useId(), caller id override, aria-describedby, and render-prop children', () => {
  const view = render(
    React.createElement(
      'div',
      null,
      React.createElement(
        FormField,
        { label: 'Auto Field A', hint: 'Helpful hint A' },
        React.createElement('input', { type: 'text', 'aria-describedby': 'extra-desc' }),
      ),
      React.createElement(
        FormField,
        { label: 'Auto Field B' },
        React.createElement('textarea', null),
      ),
      React.createElement(
        FormField,
        { label: 'Explicit ID Field', id: 'custom-field-id', hint: 'Explicit hint' },
        controlProps => React.createElement('select', controlProps, React.createElement('option', { value: '1' }, 'One')),
      ),
    ),
  );

  const inputA = view.getByLabelText('Auto Field A');
  const textareaB = view.getByLabelText('Auto Field B');
  const selectC = view.getByLabelText('Explicit ID Field');

  assert.ok(inputA.id);
  assert.ok(textareaB.id);
  assert.notEqual(inputA.id, textareaB.id);
  assert.equal(selectC.id, 'custom-field-id');

  const descA = inputA.getAttribute('aria-describedby') || '';
  assert.match(descA, /extra-desc/);
  assert.ok(descA.includes(`${inputA.id}-hint`));
  assert.equal(document.getElementById(`${inputA.id}-hint`)?.textContent, 'Helpful hint A');

  assert.equal(textareaB.getAttribute('aria-describedby'), null);
  assert.equal(selectC.getAttribute('aria-describedby'), 'custom-field-id-hint');
  assertNoOrphanLabels(view.container);
});

test('TagChipInput exposes programmatic names for both chip input and raw textarea in zh and en', () => {
  for (const lang of ['zh', 'en']) {
    const t = key => translate(key, lang);
    const TagChipInput = loadWithLang('../src/components/ui/TagChipInput.tsx', lang).default;
    const rawLabel = formatTemplate(t('editor.rawTagInputFor'), { label: t('editor.imageTags') });

    const view = render(
      React.createElement(
        FormField,
        { label: t('editor.imageTags'), hint: t('editor.imageTagsHint') },
        React.createElement(TagChipInput, {
          rawLabel,
          value: '1girl, smile',
          onChange() {},
        }),
      ),
    );

    const chipInput = view.getByLabelText(t('editor.imageTags'));
    assert.equal(chipInput.tagName, 'INPUT');
    assert.ok(chipInput.getAttribute('aria-describedby'));

    const rawTextarea = view.getByRole('textbox', { name: rawLabel });
    assert.equal(rawTextarea.tagName, 'TEXTAREA');
    assertNoOrphanLabels(view.container);
    view.unmount();

    // Standalone TagChipInput falls back to localized rawTagInputLabel and generates an id.
    const standalone = render(
      React.createElement(TagChipInput, {
        ariaLabel: t('editor.userImageTags'),
        value: '',
        onChange() {},
      }),
    );
    const standaloneInput = standalone.getByRole('textbox', { name: t('editor.userImageTags') });
    assert.ok(standaloneInput.id);
    const standaloneRaw = standalone.getByRole('textbox', { name: t('editor.rawTagInputLabel') });
    assert.equal(standaloneRaw.tagName, 'TEXTAREA');
    standalone.unmount();
  }
});

test('SamplingParamRow exposes distinct localized names for checkboxes and NumberInputs in zh and en', () => {
  const previousFetch = global.fetch;
  global.fetch = () => new Promise(() => {});
  const noop = () => {};
  const asyncNoop = async () => {};
  const nullPanel = () => null;

  try {
    for (const lang of ['zh', 'en']) {
      const t = key => translate(key, lang);
      const SettingsPage = loadWithLang('../src/app/settings/page.tsx', lang, {
        '@/lib/font-stacks': { applyFontStyle: noop, applyFontSize: noop },
        '@/lib/theme-provider': { writeThemeStorage: noop },
        '@/hooks/settings/useSettingsAuth': { useSettingsAuth: () => ({ authEnabled: false, handleLogout: noop }) },
        '@/hooks/settings/useSettingsProviders': {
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
            runProviderOperation: op => op(),
            isProviderOperationPending: () => false,
          }),
        },
        '@/hooks/settings/useMemoryIndexPanel': { useMemoryIndexPanel: () => ({ activeTasks: [], loadMemoryIndexStatus: asyncNoop }) },
        '@/hooks/settings/useMemoryManagementCharacters': {
          useMemoryManagementCharacters: () => ({
            memoryManagementCharacterId: '',
            memoryManagementCharacterIdRef: { current: '' },
            handleMemoryManagementCharacterChange: noop,
            loadMemoryManagementCharacters: asyncNoop,
          }),
        },
        '@/hooks/settings/useMemoryProfilePanel': { useMemoryProfilePanel: () => ({ resetProfile: noop, loadMemoryProfile: asyncNoop }) },
        '@/hooks/settings/useMemoryArchivePanel': {
          useMemoryArchivePanel: () => ({
            resetArchiveForCharacterChange: noop,
            loadMemoryArchiveMemories: asyncNoop,
            loadMemoryArchiveBatches: asyncNoop,
          }),
        },
        '@/components/settings/memory/MemoryIndexPanel': { MemoryIndexPanel: nullPanel },
        '@/components/settings/memory/MemoryProfilePanel': { MemoryProfilePanel: nullPanel },
        '@/components/settings/memory/MemoryArchivePanel': { MemoryArchivePanel: nullPanel },
      }).default;

      const view = render(React.createElement(SettingsPage));
      fireEvent.click(view.getByRole('button', { name: t('settings.tabGeneration') }));

      const paramKeys = [
        'settings.topP',
        'settings.topK',
        'settings.frequencyPenalty',
        'settings.presencePenalty',
        'settings.repetitionPenalty',
        'settings.seed',
      ];
      for (const key of paramKeys) {
        const paramLabel = t(key);
        const checkboxName = formatTemplate(t('settings.enableSamplingParam'), { label: paramLabel });
        const checkbox = view.getByRole('checkbox', { name: checkboxName });
        assert.equal(checkbox.type, 'checkbox');

        const numberInputs = view.getAllByLabelText(paramLabel).filter(el => !el.closest('[hidden]'));
        assert.equal(numberInputs.length, 1);
        assert.equal(numberInputs[0].type, 'number');
      }
      assertNoOrphanLabels(view.container);
      view.unmount();
    }
  } finally {
    global.fetch = previousFetch;
  }
});

test('compact controls and migrated panels expose localized accessible names in zh and en', () => {
  const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
  const noop = () => {};

  for (const lang of ['zh', 'en']) {
    const t = key => translate(key, lang);

    // 1. MemoriesPage character select
    const previousFetch = global.fetch;
    global.fetch = () => new Promise(() => {});
    try {
      const MemoriesPage = loadWithLang('../src/app/memories/page.tsx', lang, {
        '@/components/memories/MemoryList': { __esModule: true, default: () => null },
        '@/components/memories/WorksCatalogPanel': { __esModule: true, default: () => null },
      }).default;
      const view = render(React.createElement(MemoriesPage));
      assert.equal(view.getByRole('combobox', { name: t('memories.selectCharacter') }).tagName, 'SELECT');
      view.unmount();
    } finally {
      global.fetch = previousFetch;
    }

    // 2. ChatInput composer textarea
    {
      const ChatInput = loadWithLang('../src/components/chat/ChatInput.tsx', lang).default;
      const view = render(React.createElement(ChatInput, {
        onSend: noop,
        onStop: noop,
        disabled: false,
        isGenerating: false,
        currentModel: 'model-a',
        onModelChange: noop,
        modelList: ['model-a'],
      }));
      assert.equal(view.getByRole('textbox', { name: t('input.messageLabel') }).tagName, 'TEXTAREA');
      view.unmount();
    }

    // 3. ImageGenSettingsSection artist preset select and preset name input
    {
      const { ImageGenSettingsSection } = loadWithLang('../src/components/settings/ImageGenSettingsSection.tsx', lang);
      const settings = {
        ...DEFAULT_SETTINGS,
        image_gen: { ...DEFAULT_SETTINGS.image_gen, enabled: true, engine: 'nai' },
      };
      const view = render(React.createElement(ImageGenSettingsSection, {
        settings,
        update: noop,
        t,
      }));
      assert.equal(view.getByRole('combobox', { name: t('settings.artistStringsPresetLabel') }).tagName, 'SELECT');
      assert.equal(view.getByRole('textbox', { name: t('settings.artistStringsNamePlaceholder') }).tagName, 'INPUT');
      assertNoOrphanLabels(view.container);
      view.unmount();
    }

    // 4. MemoryCard inline edit textarea and tags input
    {
      const MemoryCard = loadWithLang('../src/components/memories/MemoryCard.tsx', lang).default;
      const view = render(React.createElement(MemoryCard, {
        memory: {
          id: 'mem-1',
          character_id: 'char-1',
          category: 'fact',
          kind: 'fact',
          content: 'Likes tea',
          tags: ['tea'],
          pinned: 0,
          importance: 0.7,
          emotional_weight: 0.3,
          confidence: 0.9,
          status: 'active',
          created_at: '2026-01-01T00:00:00Z',
        },
        onUpdate: async () => true,
        onDelete: noop,
      }));
      fireEvent.click(view.getAllByRole('button', { name: t('memory.edit') })[0]);
      assert.equal(view.getByRole('textbox', { name: t('memory.contentLabel') }).tagName, 'TEXTAREA');
      assert.equal(view.getByRole('textbox', { name: t('memory.tagsLabel') }).tagName, 'INPUT');
      assertNoOrphanLabels(view.container);
      view.unmount();
    }

    // 5. MessageBubble summary editor and inline message editor
    {
      const MessageBubble = loadWithLang('../src/components/chat/MessageBubble.tsx', lang, {
        'react-markdown': { __esModule: true, default: ({ children }) => React.createElement('div', null, children) },
        'remark-gfm': { __esModule: true, default: () => {} },
        '@/components/chat/ImageGenCard': { ImageGenCard: () => null },
        '@/components/chat/ImageLightbox': { __esModule: true, default: () => null },
      }).default;

      const summaryView = render(React.createElement(MessageBubble, {
        message: {
          id: 'msg-sum',
          conversation_id: 'conv-1',
          role: 'assistant',
          content: 'Earlier summary',
          metadata: { isSummary: true },
          created_at: '2026-01-01T00:00:00Z',
        },
        characterName: 'Lumi',
        onEdit: async () => {},
      }));
      fireEvent.click(summaryView.getByTitle(t('memory.edit')));
      assert.equal(summaryView.getByRole('textbox', { name: t('message.editSummaryLabel') }).tagName, 'TEXTAREA');
      summaryView.unmount();

      const normalView = render(React.createElement(MessageBubble, {
        message: {
          id: 'msg-1',
          conversation_id: 'conv-1',
          role: 'user',
          content: 'Hello world',
          created_at: '2026-01-01T00:00:00Z',
        },
        characterName: 'Lumi',
        onEdit: async () => {},
      }));
      fireEvent.click(normalView.getByRole('button', { name: t('message.edit') }));
      assert.equal(normalView.getByRole('textbox', { name: t('message.edit') }).tagName, 'TEXTAREA');
      normalView.unmount();
    }

    // 6. RenameConvModal rename input
    {
      const RenameConvModal = loadWithLang('../src/components/chat/RenameConvModal.tsx', lang).default;
      const view = render(React.createElement(RenameConvModal, {
        open: true,
        initialValue: 'Old Title',
        onClose: noop,
        onConfirm: noop,
      }));
      assert.equal(view.getByRole('textbox', { name: t('chat.renameTitle') }).tagName, 'INPUT');
      view.unmount();
    }

    // 7. ImageGenCard prompt edit textarea
    {
      const { ImageGenCard } = loadWithLang('../src/components/chat/ImageGenCard.tsx', lang, {
        '@/components/chat/ReservedChatImage': { __esModule: true, default: () => null },
        '@/components/chat/ImageLightbox': { __esModule: true, default: () => null },
      });
      const view = render(React.createElement(ImageGenCard, {
        img: { id: 'img-1', prompt: 'sunset sky', status: 'failed', error: 'err' },
        allImages: [],
        initialIndex: 0,
        messageId: 'msg-1',
        onEditPrompt: noop,
      }));
      fireEvent.click(view.getByRole('button', { name: t('message.promptEditTitle') }));
      assert.equal(view.getByLabelText(t('message.promptEditTitle')).tagName, 'TEXTAREA');
      assertNoOrphanLabels(view.container);
      view.unmount();
    }

    // 8. Sidebar search input
    {
      const Sidebar = loadWithLang('../src/components/sidebar/Sidebar.tsx', lang, {
        '@/hooks/useMessageSearch': {
          useMessageSearch: () => ({ results: [], loading: false, error: null, hasMore: false, search: noop, loadMore: noop, clear: noop }),
        },
        '@/components/sidebar/CharacterList': { __esModule: true, default: () => null },
        '@/components/ui/TextHighlight': { __esModule: true, default: ({ text }) => text },
      }).default;
      const view = render(React.createElement(Sidebar, {
        characters: [],
        characterGroups: [],
        layoutRevision: 0,
        selectedCharId: null,
        selectedConvId: null,
        onSelectCharacter: noop,
        onSelectConversation: noop,
        onCreateCharacter: noop,
        onLayoutChange: noop,
        onJumpToMessage: noop,
        onOpenMobileDrawer: noop,
      }));
      assert.equal(view.getByRole('textbox', { name: t('search.inputLabel') }).tagName, 'INPUT');
      view.unmount();
    }

    // 9. GlobalSearch input
    {
      const GlobalSearch = loadWithLang('../src/components/search/GlobalSearch.tsx', lang, {
        '@/hooks/useMessageSearch': {
          useMessageSearch: () => ({ results: [], loading: false, error: null, hasMore: false, search: noop, loadMore: noop, clear: noop }),
        },
        '@/components/search/DateJump': { __esModule: true, default: () => null },
        '@/components/ui/TextHighlight': { __esModule: true, default: ({ text }) => text },
      }).default;
      const view = render(React.createElement(GlobalSearch, {
        open: true,
        onClose: noop,
        onSelectResult: noop,
      }));
      assert.equal(view.getByRole('textbox', { name: t('search.inputLabel') }).tagName, 'INPUT');
      view.unmount();
    }

    // 10. MemoryProfilePanel character select and 7 profile edit fields
    {
      const { MemoryProfilePanel } = loadWithLang('../src/components/settings/memory/MemoryProfilePanel.tsx', lang);
      const view = render(React.createElement(MemoryProfilePanel, {
        t,
        onCharacterChange: noop,
        management: {
          memoryManagementCharacterId: 'char-1',
          memoryManagementCharacters: [{ id: 'char-1', name: 'Lumi' }],
          memoryManagementLoading: false,
          memoryManagementError: null,
        },
        profile: {
          memoryProfile: { profile: { character_id: 'char-1', profile_name: 'Default' }, versions: [] },
          memoryProfileLoading: false,
          memoryProfileActionLoading: false,
          memoryProfileError: null,
          editingProfile: true,
          editingProfileDraft: {
            profile_name: 'Default',
            relationship_state: '',
            recent_story_state: '',
            emotional_baseline: '',
            user_profile_summary: '',
            pinned_summary: '',
            open_threads: '',
          },
          setEditingProfileDraft: noop,
          loadMemoryProfile: async () => {},
          handleMemoryProfileAction: async () => {},
          handleMemoryProfileRollback: async () => {},
          handleMemoryProfileDeleteVersion: async () => {},
          startEditingProfile: noop,
          saveEditingProfile: async () => {},
          cancelEditingProfile: noop,
        },
      }));
      assert.equal(view.getByLabelText(t('settings.memoryManagementCharacter')).tagName, 'SELECT');
      assert.equal(view.getByLabelText(t('settings.memoryProfileFieldName')).tagName, 'INPUT');
      for (const key of [
        'settings.memoryProfileFieldRelationship',
        'settings.memoryProfileFieldStory',
        'settings.memoryProfileFieldEmotion',
        'settings.memoryProfileFieldUser',
        'settings.memoryProfileFieldPinned',
        'settings.memoryProfileFieldThreads',
      ]) {
        assert.equal(view.getByLabelText(t(key)).tagName, 'TEXTAREA');
      }
      assertNoOrphanLabels(view.container);
      view.unmount();
    }
  }
});

test('no TSX source file in src/ contains a disconnected label element', () => {
  function walk(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(fullPath);
      return entry.name.endsWith('.tsx') ? [fullPath] : [];
    });
  }

  const violations = [];
  for (const file of walk(path.join(root, 'src'))) {
    const source = fs.readFileSync(file, 'utf8');
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

    function visit(node) {
      if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sourceFile) === 'label') {
        const hasHtmlFor = node.openingElement.attributes.properties.some(
          attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === 'htmlFor',
        );
        let hasWrappedControl = false;
        function findControl(child) {
          if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child)) {
            const opening = ts.isJsxElement(child) ? child.openingElement : child;
            if (['input', 'select', 'textarea'].includes(opening.tagName.getText(sourceFile))) {
              hasWrappedControl = true;
              return;
            }
          }
          ts.forEachChild(child, findControl);
        }
        ts.forEachChild(node, findControl);
        if (!hasHtmlFor && !hasWrappedControl) {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          violations.push(`${path.relative(root, file)}:${line}`);
        }
      }
      ts.forEachChild(node, visit);
    }

    visit(sourceFile);
  }

  assert.deepEqual(violations, []);
});

test('ESLint jsx-a11y/label-has-associated-control rejects a disconnected label', () => {
  const eslintBin = path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js');
  const result = spawnSync(
    process.execPath,
    [
      eslintBin,
      '--stdin',
      '--stdin-filename',
      path.join(root, 'src/components/ui/__lint-check__.tsx'),
      '--format',
      'json',
    ],
    {
      cwd: root,
      input: 'export function Broken() { return <div><label>Unassociated</label><input /></div>; }\n',
      encoding: 'utf8',
    },
  );
  assert.notEqual(result.status, 0, 'Expected eslint to fail on disconnected label');
  const parsed = JSON.parse(result.stdout);
  const messages = parsed.flatMap(r => r.messages);
  assert.ok(
    messages.some(m => m.ruleId === 'jsx-a11y/label-has-associated-control'),
    `Expected jsx-a11y/label-has-associated-control error, got: ${JSON.stringify(messages)}`,
  );
});
