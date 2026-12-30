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

const { cleanup, fireEvent, render, within } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const originalResolve = Module._resolveFilename;
const originalLoad = Module._load;

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolve.call(this, request, parent, isMain, options);
};

function loadTs(module, filename) {
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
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

require.extensions['.ts'] = loadTs;
require.extensions['.tsx'] = loadTs;

const en = require('../src/lib/i18n.ts').default.en;
const t = key => en[key] ?? key;

function icon() {
  return React.createElement('span', { 'aria-hidden': 'true' });
}

function loadComponent(modulePath, extraMocks = {}) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(extraMocks, request)) {
      return extraMocks[request];
    }
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t }) };
    }
    if (request === '@/components/ui/Toast') {
      return { useToast: () => ({ showToast() {} }) };
    }
    if (request === '@/components/ui/icons') {
      return new Proxy({}, { get: () => icon });
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve(modulePath);
    delete require.cache[resolved];
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

test.afterEach(() => cleanup());
test.after(async () => {
  Module._resolveFilename = originalResolve;
  Module._load = originalLoad;
  delete require.extensions['.ts'];
  delete require.extensions['.tsx'];
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('InlineNotice keeps a persistent live region when empty and maps tones to ARIA roles when populated', () => {
  const InlineNotice = loadComponent('../src/components/ui/InlineNotice.tsx').default;

  const view = render(
    React.createElement(InlineNotice, { tone: 'error', id: 'demo-error', className: 'mt-2 text-red-500' }, null),
  );
  const emptyNode = view.container.querySelector('#demo-error');
  assert.ok(emptyNode, 'empty InlineNotice must remain mounted in the DOM');
  assert.equal(emptyNode.tagName, 'P');
  assert.equal(emptyNode.getAttribute('aria-live'), 'assertive');
  assert.equal(emptyNode.getAttribute('aria-atomic'), 'true');
  assert.equal(emptyNode.getAttribute('role'), null);
  assert.equal(emptyNode.className, 'sr-only');
  assert.equal(view.queryByRole('alert'), null);

  view.rerender(
    React.createElement(InlineNotice, { tone: 'error', id: 'demo-error', className: 'mt-2 text-red-500' }, 'Upload failed'),
  );
  const alert = view.getByRole('alert');
  assert.equal(alert.id, 'demo-error');
  assert.equal(alert.getAttribute('aria-live'), 'assertive');
  assert.equal(alert.getAttribute('aria-atomic'), 'true');
  assert.equal(alert.className, 'mt-2 text-red-500');
  assert.equal(alert.textContent, 'Upload failed');

  for (const tone of ['status', 'warning', 'success']) {
    view.rerender(
      React.createElement(InlineNotice, { tone, as: 'span', className: 'text-xs' }, `${tone} message`),
    );
    const status = view.getByRole('status');
    assert.equal(status.tagName, 'SPAN');
    assert.equal(status.getAttribute('aria-live'), 'polite');
    assert.equal(status.getAttribute('aria-atomic'), 'true');
    assert.equal(status.textContent, `${tone} message`);
  }
});

test('AgentModelSettings links #agent-context-window to #agent-context-window-error when invalid', () => {
  const AgentModelSettings = loadComponent('../src/components/agent/AgentModelSettings.tsx').default;
  const originalFetch = global.fetch;
  global.fetch = async url => {
    if (String(url).includes('/api/settings')) {
      return new Response(JSON.stringify({ model: 'gpt-4o', agent_context_window: 272000 }), { status: 200 });
    }
    if (String(url).includes('/api/providers')) {
      return new Response(JSON.stringify({ providers: [] }), { status: 200 });
    }
    if (String(url).includes('/api/models')) {
      return new Response(JSON.stringify({ models: ['gpt-4o'] }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  try {
    function Harness() {
      const [state, setState] = React.useState({
        saved: {
          agent_provider_id: '',
          agent_model: '',
          agent_reasoning_effort: 'default',
          agent_context_window: '272000',
        },
        value: {
          agent_provider_id: '',
          agent_model: '',
          agent_reasoning_effort: 'default',
          agent_context_window: '272000',
        },
      });
      return React.createElement(AgentModelSettings, {
        state,
        onStateChange: setState,
        onSaved() {},
        saving: false,
        onSaveStart: () => true,
        onSaveEnd() {},
      });
    }

    const view = render(React.createElement(Harness));
    const input = view.container.querySelector('#agent-context-window');
    assert.ok(input);
    assert.equal(input.getAttribute('aria-invalid'), 'false');
    assert.equal(input.getAttribute('aria-describedby'), 'agent-context-window-hint');
    assert.equal(view.queryByRole('alert'), null);

    fireEvent.change(input, { target: { value: '0' } });
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    assert.equal(input.getAttribute('aria-describedby'), 'agent-context-window-error agent-context-window-hint');
    const errorEl = view.getByRole('alert');
    assert.equal(errorEl.id, 'agent-context-window-error');
    assert.match(errorEl.textContent, /1/);
    assert.match(errorEl.textContent, /100,000,000/);

    fireEvent.change(input, { target: { value: '128000' } });
    assert.equal(input.getAttribute('aria-invalid'), 'false');
    assert.equal(input.getAttribute('aria-describedby'), 'agent-context-window-hint');
    assert.equal(view.queryByRole('alert'), null);
  } finally {
    global.fetch = originalFetch;
  }
});

test('WorksEntryEditor sets aria-invalid, aria-describedby, and moves focus to invalid title or aliases field', () => {
  const WorksEntryEditor = loadComponent('../src/components/memories/WorksEntryEditor.tsx').default;
  const { WORK_FIELD_LIMITS } = require('../src/lib/works-catalog-text.ts');

  const view = render(React.createElement(WorksEntryEditor, {
    entry: null,
    onClose() {},
    onSave: async () => null,
  }));

  const dialog = within(document.body).getByRole('dialog');
  const titleInput = within(dialog).getByLabelText(t('works.field.title'));
  const aliasesInput = within(dialog).getByLabelText(t('works.field.aliases'));
  const saveButton = within(dialog).getByRole('button', { name: t('common.save') });

  // Submit with empty title: title gets aria-invalid + aria-describedby + focus
  saveButton.focus();
  fireEvent.click(saveButton);
  const titleError = within(dialog).getByRole('alert');
  assert.equal(titleError.id, 'works-entry-error');
  assert.equal(titleInput.getAttribute('aria-invalid'), 'true');
  assert.equal(titleInput.getAttribute('aria-describedby'), 'works-entry-error');
  assert.equal(aliasesInput.getAttribute('aria-invalid'), null);
  assert.ok(document.activeElement === titleInput, 'focus should move to invalid title input');

  // Provide valid title + too many aliases: aliases gets aria-invalid + aria-describedby + focus
  fireEvent.change(titleInput, { target: { value: 'Spirited Away' } });
  const tooManyAliases = Array.from({ length: WORK_FIELD_LIMITS.aliases + 1 }, (_, i) => `Alias ${i + 1}`).join('\n');
  fireEvent.change(aliasesInput, { target: { value: tooManyAliases } });
  saveButton.focus();
  fireEvent.click(saveButton);

  const aliasesError = within(dialog).getByRole('alert');
  assert.equal(aliasesError.id, 'works-entry-error');
  assert.equal(aliasesInput.getAttribute('aria-invalid'), 'true');
  assert.equal(aliasesInput.getAttribute('aria-describedby'), 'works-entry-error');
  assert.equal(titleInput.getAttribute('aria-invalid'), null);
  assert.ok(document.activeElement === aliasesInput, 'focus should move to invalid aliases textarea');
});

test('all 14 inline status and error locations adopt InlineNotice', () => {
  const files = [
    'src/components/chat/ChatInput.tsx',
    'src/components/chat/ImageGenCard.tsx',
    'src/components/agent/AgentComposer.tsx',
    'src/components/agent/AgentModelSettings.tsx',
    'src/components/settings/ApiSettingsSection.tsx',
    'src/components/settings/memory/MemoryEngineSection.tsx',
    'src/components/settings/memory/MemoryIndexPanel.tsx',
    'src/components/settings/memory/MemoryProfilePanel.tsx',
    'src/components/settings/NaiAccountBalance.tsx',
    'src/components/memories/MemoryList.tsx',
    'src/app/characters/[id]/page.tsx',
    'src/app/settings/page.tsx',
    'src/components/sidebar/Sidebar.tsx',
    'src/components/search/GlobalSearch.tsx',
  ];

  for (const rel of files) {
    const source = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.match(source, /import InlineNotice from '@\/components\/ui\/InlineNotice';/, `${rel} should import InlineNotice`);
    assert.match(source, /<InlineNotice\b/, `${rel} should render InlineNotice`);
  }
});
