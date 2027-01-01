const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const React = require('react');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

function loadCharacterTaskModelsField() {
  const originalLoad = Module._load;
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/lib/i18n-context') return { useTranslation: () => ({ t: key => key }) };
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require('../src/components/ui/CharacterTaskModelsField.tsx').default;
  } finally {
    Module._load = originalLoad;
  }
}

test('leaving the editor queues the last prompt after an in-flight save, and reopening waits for both', async t => {
  const restoreDom = installDomTestEnvironment();
  const { act, fireEvent, render, waitFor } = require('@testing-library/react/pure');
  const CharacterTaskModelsField = loadCharacterTaskModelsField();
  t.after(async () => {
    await cleanupReactDomTestEnvironment(restoreDom);
  });

  let stored = 'initial prompt';
  let reads = 0;
  const writes = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    if (url === '/api/settings') return Response.json({ model: 'shared-model' });
    if (url === '/api/providers') return Response.json({ providers: [] });
    if (url === '/api/models') return Response.json({ models: ['shared-model'] });
    assert.equal(url, '/api/task-model-prompts');
    if (init?.method === 'PUT') {
      const { prompt } = JSON.parse(init.body);
      return new Promise(resolve => writes.push({
        prompt,
        keepalive: init.keepalive,
        finish() {
          stored = prompt;
          resolve(Response.json({}));
        },
      }));
    }
    reads++;
    return Response.json({ background: { 'shared-model': stored }, image_prompt: {} });
  });

  const element = React.createElement(CharacterTaskModelsField, {
    value: {
      background_provider_id: '',
      background_model: 'shared-model',
      image_prompt_model: '',
      background_reasoning_by_model: {},
      image_prompt_reasoning_by_model: {},
    },
    onChange() {},
  });
  const firstEditor = render(element);
  const firstPrompt = firstEditor.container.querySelector('#character-background-prompt');
  await waitFor(() => assert.equal(firstPrompt.value, 'initial prompt'));

  fireEvent.change(firstPrompt, { target: { value: 'first edit' } });
  fireEvent.blur(firstPrompt);
  await waitFor(() => assert.equal(writes.length, 1));

  firstPrompt.focus();
  fireEvent.change(firstPrompt, { target: { value: 'last edit' } });
  firstEditor.unmount();
  const secondEditor = render(element);
  const secondPrompt = secondEditor.container.querySelector('#character-background-prompt');
  await act(async () => {});
  assert.deepEqual(writes.map(write => write.prompt), ['first edit']);
  assert.equal(reads, 1);
  assert.equal(secondPrompt.disabled, true);

  await act(async () => writes[0].finish());
  assert.deepEqual(writes.map(write => write.prompt), ['first edit', 'last edit']);
  assert.equal(writes[1].keepalive, true);
  assert.equal(reads, 1);

  await act(async () => writes[1].finish());
  await waitFor(() => assert.equal(secondPrompt.value, 'last edit'));
  assert.equal(stored, 'last edit');
  assert.equal(secondPrompt.disabled, false);
});
