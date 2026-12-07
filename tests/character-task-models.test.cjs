const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const {
  normalizeCharacterTaskModels,
  presentCharacter,
  serializeReasoningMap,
  loadCharacterTaskModels,
  withGlobalTaskModelPrompts,
  resolveCharacterTaskSystemPrompt,
  loadTaskModelPromptsForCharacter,
} = require(path.resolve(__dirname, '../src/lib/character-task-models.ts'));
const { setTaskModelPrompt } = require(path.resolve(__dirname, '../src/lib/task-model-prompts.ts'));

function createTaskDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE characters (
      id TEXT PRIMARY KEY,
      background_provider_id TEXT NOT NULL DEFAULT '',
      background_model TEXT NOT NULL DEFAULT '',
      image_prompt_model TEXT NOT NULL DEFAULT '',
      background_reasoning_by_model TEXT NOT NULL DEFAULT '{}',
      image_prompt_reasoning_by_model TEXT NOT NULL DEFAULT '{}'
    );
  `);
  return db;
}

test('normalizeCharacterTaskModels accepts stored JSON strings and drops invalid efforts', () => {
  const fields = normalizeCharacterTaskModels({
    background_provider_id: 'provider-1',
    background_model: 'extract-model',
    image_prompt_model: '  ',
    background_reasoning_by_model: JSON.stringify({
      'extract-model': 'high',
      bad: 'nope',
      __proto__: 'max',
    }),
    image_prompt_reasoning_by_model: { 'draw-model': 'low' },
    background_system_prompt_by_model: JSON.stringify({
      'extract-model': 'be precise',
      __proto__: 'nope',
    }),
    image_prompt_system_prompt_by_model: { 'draw-model': 'draw this' },
  });

  assert.equal(fields.background_provider_id, 'provider-1');
  assert.equal(fields.background_model, 'extract-model');
  assert.equal(fields.image_prompt_model, '  ');
  assert.deepEqual(fields.background_reasoning_by_model, { 'extract-model': 'high' });
  assert.deepEqual(fields.image_prompt_reasoning_by_model, { 'draw-model': 'low' });
  assert.deepEqual(fields.background_system_prompt_by_model, { 'extract-model': 'be precise' });
  assert.deepEqual(fields.image_prompt_system_prompt_by_model, { 'draw-model': 'draw this' });
  assert.equal(serializeReasoningMap(fields.background_reasoning_by_model), '{"extract-model":"high"}');

  // presentCharacter 只输出持久化在 characters 表上的 5 个字段，不附带已删除的旧提示词列
  const presented = presentCharacter({
    id: 'c1',
    background_provider_id: 'provider-1',
    background_model: 'extract-model',
    image_prompt_model: '',
    background_reasoning_by_model: JSON.stringify({ 'extract-model': 'high' }),
    image_prompt_reasoning_by_model: '{}',
  });
  assert.equal(Object.hasOwn(presented, 'background_system_prompt_by_model'), false);
  assert.equal(Object.hasOwn(presented, 'image_prompt_system_prompt_by_model'), false);
});

test('loadCharacterTaskModels falls back when the columns are not migrated yet', () => {
  const db = {
    prepare() {
      return {
        get() {
          const error = new Error('no such column: background_model');
          throw error;
        },
      };
    },
  };

  assert.deepEqual(loadCharacterTaskModels(db, 'char-a'), {
    background_provider_id: '',
    background_model: '',
    image_prompt_model: '',
    background_reasoning_by_model: {},
    image_prompt_reasoning_by_model: {},
    background_system_prompt_by_model: {},
    image_prompt_system_prompt_by_model: {},
  });
});

test('loadCharacterTaskModels and withGlobalTaskModelPrompts load per-model system prompts from global registry', () => {
  const db = createTaskDb();
  try {
    db.prepare(`
      INSERT INTO characters (
        id, background_provider_id, background_model, image_prompt_model, background_reasoning_by_model
      ) VALUES (?, ?, ?, ?, ?)
    `).run(
      'char-a',
      'prov-a',
      'shared-bg',
      'shared-img',
      JSON.stringify({ 'shared-bg': 'high' }),
    );
    db.prepare(`
      INSERT INTO characters (id, background_model) VALUES (?, ?)
    `).run('char-b', 'shared-bg');

    setTaskModelPrompt(db, 'background', 'shared-bg', 'global-bg-prompt');
    setTaskModelPrompt(db, 'image_prompt', 'shared-img', 'global-img-prompt');

    const loadedA = loadCharacterTaskModels(db, 'char-a');
    const loadedB = loadCharacterTaskModels(db, 'char-b');

    assert.equal(loadedA.background_provider_id, 'prov-a');
    assert.deepEqual(loadedA.background_reasoning_by_model, { 'shared-bg': 'high' });
    assert.equal(resolveCharacterTaskSystemPrompt({ character: loadedA, kind: 'background' }, 'shared-bg'), 'global-bg-prompt');
    assert.equal(resolveCharacterTaskSystemPrompt({ character: loadedB, kind: 'background' }, 'shared-bg'), 'global-bg-prompt');
    assert.equal(resolveCharacterTaskSystemPrompt({ character: loadedA, kind: 'image_prompt' }, 'shared-img'), 'global-img-prompt');

    const overlaid = withGlobalTaskModelPrompts(db, normalizeCharacterTaskModels({
      background_model: 'shared-bg',
      background_system_prompt_by_model: JSON.stringify({ 'shared-bg': 'old-inline' }),
    }));
    assert.equal(overlaid.background_system_prompt_by_model['shared-bg'], 'global-bg-prompt');
  } finally {
    db.close();
  }
});

test('loadTaskModelPromptsForCharacter exports only prompts for models used by that character', () => {
  const db = createTaskDb();
  try {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('model', JSON.stringify('main-chat-model'));
    setTaskModelPrompt(db, 'background', 'main-chat-model', 'main-bg-prompt');
    setTaskModelPrompt(db, 'background', 'char-bg-model', 'char-bg-prompt');
    setTaskModelPrompt(db, 'background', 'unrelated-bg', 'secret-unrelated-bg');
    setTaskModelPrompt(db, 'image_prompt', 'char-img-model', 'char-img-prompt');
    setTaskModelPrompt(db, 'image_prompt', 'char-bg-model', 'unrelated-img-same-name');
    setTaskModelPrompt(db, 'image_prompt', 'unrelated-img', 'secret-unrelated-img');

    assert.deepEqual(
      loadTaskModelPromptsForCharacter(db, {
        background_model: 'char-bg-model',
        image_prompt_model: 'char-img-model',
      }),
      {
        background: { 'char-bg-model': 'char-bg-prompt' },
        image_prompt: { 'char-img-model': 'char-img-prompt' },
      },
    );

    assert.deepEqual(
      loadTaskModelPromptsForCharacter(db, {
        background_model: 'char-bg-model',
        image_prompt_model: '',
      }),
      {
        background: { 'char-bg-model': 'char-bg-prompt' },
        image_prompt: {},
      },
    );

    assert.deepEqual(
      loadTaskModelPromptsForCharacter(db, {
        background_model: '',
        image_prompt_model: '',
      }),
      {
        background: { 'main-chat-model': 'main-bg-prompt' },
        image_prompt: {},
      },
    );
  } finally {
    db.close();
  }
});
