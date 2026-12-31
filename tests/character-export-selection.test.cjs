const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');
registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];
const dbModule = require('../src/lib/db.ts');
const { exportBackup } = require('../src/lib/character-portability/export.ts');

const parts = {
  includeCharacter: true, includeMemories: true, includeEmbeddings: true,
  includeProfiles: true, includeConversations: true,
};

function createDb(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.pragma('foreign_keys = ON');
  dbModule.__migrateForTests(db);
  return db;
}

test('single-character export excludes the unchecked card and all its dependencies, keeping selected data', async t => {
  const db = createDb(t);
  db.exec(`
    INSERT INTO characters (id, name, background_model) VALUES ('a', 'Private name', 'private-model'), ('b', 'Other', '');
    INSERT INTO character_memory_configs (character_id, enabled, updated_at) VALUES ('a', 1, 'now');
    INSERT INTO prompt_presets (id, name) VALUES ('p', 'Private preset');
    INSERT INTO prompt_preset_entries (id, preset_id, name, role) VALUES ('e', 'p', 'Private entry', 'system');
    INSERT INTO character_model_preset_bindings (character_id, model, preset_id, created_at, updated_at)
      VALUES ('a', 'private-model', 'p', 'now', 'now');
    INSERT INTO memories (id, character_id, content, category) VALUES ('m', 'a', 'Keep', '话题历史'), ('n', 'b', 'Other', '话题历史');
    INSERT INTO memory_embeddings (memory_id, character_id, provider, model, dimension, embedding_blob, embedding_text_hash, created_at, updated_at)
      VALUES ('m', 'a', 'provider', 'index', 1, X'00000000', 'hash', 'now', 'now');
    INSERT INTO conversations (id, character_id) VALUES ('c', 'a');
    INSERT INTO character_memory_profiles (character_id, profile_name) VALUES ('a', 'Keep profile');
  `);
  require('../src/lib/task-model-prompts.ts').setTaskModelPrompt(db, 'background', 'private-model', 'Private prompt');
  const complete = exportBackup(db, { id: 'a' }, parts);
  assert.equal(complete.character.name, 'Private name');
  assert.equal(complete.character_memory_config.enabled, 1);
  assert.equal(complete.model_preset_bindings[0].preset_id, 'p');
  assert.equal(complete.prompt_presets[0].id, 'p');
  assert.equal(complete.prompt_preset_entries[0].id, 'e');
  assert.equal(complete.task_model_prompts.background['private-model'], 'Private prompt');

  const filtered = exportBackup(db, { id: 'a' }, { ...parts, includeCharacter: false });
  assert.equal(Object.hasOwn(filtered, 'character'), false);
  assert.equal(filtered.character_memory_config, null);
  assert.deepEqual(filtered.model_preset_bindings, []);
  assert.deepEqual(filtered.prompt_presets, []);
  assert.deepEqual(filtered.prompt_preset_entries, []);
  assert.deepEqual(filtered.task_model_prompts, { background: {}, image_prompt: {} });
  assert.deepEqual(filtered.memories.map(row => row.id), ['m']);
  assert.deepEqual(filtered.memory_embeddings.map(row => row.memory_id), ['m']);
  assert.equal(filtered.memory_profile.profile_name, 'Keep profile');
  assert.equal(filtered.conversations[0].id, 'c');
  for (const scope of ['all', { id: 'a' }]) {
    const withoutMemories = exportBackup(db, scope, { ...parts, includeMemories: false });
    assert.deepEqual(withoutMemories.memory_embeddings, []);
  }

  t.mock.method(dbModule, 'getDb', () => db);
  t.mock.method(require('../src/lib/route-auth.ts'), 'requireAuth', async () => null);
  const JSZip = require('jszip');
  const { GET } = require('../src/app/api/export/route.ts');
  const get = (id, extra = '') => GET({ nextUrl: new URL(`http://localhost/api/export?type=character&id=${id}&include_characters=0${extra}`) });
  const zipResponse = await get('a');
  assert.equal(zipResponse.status, 200);
  assert.equal(zipResponse.headers.get('Content-Type'), 'application/zip');
  assert.match(zipResponse.headers.get('Content-Disposition'), /lumimuse-character-a\.zip/);
  const archive = await JSZip.loadAsync(Buffer.from(await zipResponse.arrayBuffer()));
  const manifestText = await archive.file('manifest.json').async('string');
  assert.doesNotMatch(manifestText, /private/i);

  const jsonResponse = await get('a', '&format=json');
  assert.equal(jsonResponse.status, 200);
  assert.match(jsonResponse.headers.get('Content-Disposition'), /lumimuse-character-a\.json/);
  assert.doesNotMatch(await jsonResponse.text(), /private/i);
  assert.equal((await get('missing')).status, 404);
});

test('both export scopes reject a conversation linked to another character', t => {
  const db = createDb(t);
  db.exec(`
    INSERT INTO characters (id, name) VALUES ('a', 'A'), ('b', 'B');
    INSERT INTO conversations (id, character_id, parent_id, parent_seq_end)
      VALUES ('parent', 'b', NULL, NULL), ('child', 'a', 'parent', 1);
  `);
  for (const scope of ['all', { id: 'a' }]) {
    assert.throws(() => exportBackup(db, scope, parts), /Invalid conversation chain link/);
  }
});

test('export and import both clear embeddings when memories are unchecked', async t => {
  const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
  const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
  const restore = installDomTestEnvironment();
  global.IS_REACT_ACT_ENVIRONMENT = true;
  t.after(() => cleanupReactDomTestEnvironment(restore));
  const { render, fireEvent, within } = require('@testing-library/react');
  const React = require('react');
  const { CharacterExportDialog } = require('../src/components/characters/CharacterExportDialog.tsx');
  function checkDialog(view, action) {
    const dialog = within(view.getByRole('dialog'));
    const memories = dialog.getByLabelText('export.includeMemories');
    const embeddings = dialog.getByLabelText('export.includeEmbeddings');
    fireEvent.click(embeddings);
    assert.equal(embeddings.checked, true);
    for (const key of ['includeCharacters', 'includeConversations', 'includeProfiles']) {
      fireEvent.click(dialog.getByLabelText(`export.${key}`));
    }
    fireEvent.click(memories);
    assert.equal(embeddings.disabled, true);
    assert.equal(dialog.getByText(action).disabled, true);
    fireEvent.click(memories);
    assert.equal(embeddings.checked, false);
    assert.equal(dialog.getByText(action).disabled, false);
  }
  const download = render(React.createElement(CharacterExportDialog, { characterId: 'a', onClose() {} }));
  checkDialog(download, 'export.download');
  download.unmount();

  const Module = require('node:module');
  const load = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    if (name === 'next/navigation') return { useRouter: () => ({}) };
    return load.call(this, name, ...args);
  });
  const Editor = require('../src/app/characters/[id]/page.tsx').default;
  const { ToastProvider } = require('../src/components/ui/Toast.tsx');
  t.mock.method(global, 'fetch', async () => Response.json({ id: 'a', name: 'Test' }));
  const value = { id: 'a' };
  const params = Object.assign(Promise.resolve(value), { status: 'fulfilled', value });
  const editor = render(React.createElement(ToastProvider, null, React.createElement(Editor, { params })));
  await editor.findByText('editor.title');
  fireEvent.change(editor.container.querySelector('input[accept*="json"]'), {
    target: { files: [new window.File(['{}'], 'backup.json')] },
  });
  checkDialog(editor, 'import.apply');
});

test('CharacterBackupScopeChecklist locks all checkboxes when disabled', async t => {
  const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
  const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
  const restore = installDomTestEnvironment();
  global.IS_REACT_ACT_ENVIRONMENT = true;
  t.after(() => cleanupReactDomTestEnvironment(restore));
  const { render } = require('@testing-library/react');
  const userEvent = require('@testing-library/user-event').default;
  const React = require('react');
  const {
    CharacterBackupScopeChecklist,
    DEFAULT_CHARACTER_BACKUP_PARTS,
  } = require('../src/components/characters/CharacterBackupScopeChecklist.tsx');

  let changes = 0;
  const view = render(
    React.createElement(CharacterBackupScopeChecklist, {
      value: DEFAULT_CHARACTER_BACKUP_PARTS,
      onChange: () => { changes += 1; },
      disabled: true,
    }),
  );

  const fieldset = view.container.querySelector('fieldset');
  assert.ok(fieldset);
  assert.equal(fieldset.disabled, true);

  const checkboxes = view.getAllByRole('checkbox');
  assert.equal(checkboxes.length, 5);
  const user = userEvent.setup({ document: global.document });
  for (const checkbox of checkboxes) {
    assert.equal(checkbox.matches(':disabled'), true);
    await user.click(checkbox);
  }
  assert.equal(changes, 0);
});
