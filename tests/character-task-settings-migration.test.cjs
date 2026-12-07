const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const { __migrateForTests } = require('../src/lib/db.ts');
const {
  CHARACTER_TASK_PROMPTS_GLOBAL_KEY,
  CHARACTER_TASK_SETTINGS_MIGRATED_KEY,
} = require('../src/lib/character-task-settings-migration.ts');
const { loadTaskModelPrompts } = require('../src/lib/task-model-prompts.ts');

function putSetting(db, key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, JSON.stringify(value));
}

function characterColumnNames(db) {
  return new Set(db.prepare('PRAGMA table_info(characters)').all().map(col => col.name));
}

test('global background settings migrate models/reasoning to characters, prompts to global registry, and drop legacy columns', () => {
  const db = new Database(':memory:');
  try {
    __migrateForTests(db);
    // 模拟含旧提示词列的旧版本库，重置两次迁移标记
    db.exec(`ALTER TABLE characters ADD COLUMN background_system_prompt_by_model TEXT NOT NULL DEFAULT '{}'`);
    db.exec(`ALTER TABLE characters ADD COLUMN image_prompt_system_prompt_by_model TEXT NOT NULL DEFAULT '{}'`);
    db.prepare('DELETE FROM settings WHERE key IN (?, ?, ?, ?)').run(
      CHARACTER_TASK_SETTINGS_MIGRATED_KEY,
      CHARACTER_TASK_PROMPTS_GLOBAL_KEY,
      'task_background_system_prompt_by_model',
      'task_image_prompt_system_prompt_by_model',
    );
    db.prepare(`
      INSERT INTO api_providers (id, name, api_base, api_key, model)
      VALUES ('provider-1', 'nag', 'https://bg.example/v1', 'secret', 'provider-default')
    `).run();
    putSetting(db, 'model', 'main-chat');
    putSetting(db, 'memory_background_provider_id', 'provider-1');
    putSetting(db, 'memory_background_model', 'grok-4.6');
    putSetting(db, 'memory_background_reasoning_effort_enabled', true);
    putSetting(db, 'memory_background_reasoning_effort', 'medium');
    putSetting(db, 'memory_background_system_prompt', 'be precise');
    putSetting(db, 'memory_background_system_prompt_by_model', {
      'grok-4.6': 'old prompt',
      'other-model': 'keep me',
    });
    putSetting(db, 'disable_deepseek_thinking_for_background', true);
    putSetting(db, 'memory_background_timeout_ms', 1_800_000);
    db.prepare(`
      INSERT INTO characters (id, name, created_at, updated_at)
      VALUES ('inherit', 'Inherit', datetime('now'), datetime('now'))
    `).run();
    db.prepare(`
      INSERT INTO characters (
        id, name, background_model, image_prompt_model,
        background_system_prompt_by_model, created_at, updated_at
      ) VALUES ('own', 'Own', 'own-model', 'draw-model', ?, datetime('now'), datetime('now'))
    `).run(JSON.stringify({ 'own-model': 'already mine' }));
    db.prepare(`
      INSERT INTO characters (id, name, background_provider_id, created_at, updated_at)
      VALUES ('blank-model', 'Blank', 'provider-1', datetime('now'), datetime('now'))
    `).run();

    __migrateForTests(db);

    const inherit = db.prepare('SELECT * FROM characters WHERE id = ?').get('inherit');
    assert.equal(inherit.background_provider_id, 'provider-1');
    assert.equal(inherit.background_model, 'grok-4.6');
    assert.equal(JSON.parse(inherit.background_reasoning_by_model)['grok-4.6'], 'medium');

    const own = db.prepare('SELECT * FROM characters WHERE id = ?').get('own');
    assert.equal(own.background_model, 'own-model');
    assert.equal(own.background_provider_id, 'provider-1');
    assert.deepEqual(JSON.parse(own.background_reasoning_by_model), {});

    // 提示词已汇总进全局注册表（角色旧列自有条目与旧全局条目均保留），旧列已被彻底 DROP
    const bgPrompts = loadTaskModelPrompts(db, 'background');
    const imgPrompts = loadTaskModelPrompts(db, 'image_prompt');
    assert.equal(bgPrompts['grok-4.6'], 'be precise');
    assert.equal(bgPrompts['other-model'], 'keep me');
    assert.equal(bgPrompts['own-model'], 'already mine');
    assert.equal(imgPrompts['other-model'], 'keep me');
    assert.equal(imgPrompts['draw-model'], 'be precise');

    const cols = characterColumnNames(db);
    assert.equal(cols.has('background_system_prompt_by_model'), false);
    assert.equal(cols.has('image_prompt_system_prompt_by_model'), false);

    assert.equal(db.prepare(`SELECT value FROM settings WHERE key = 'memory_background_model'`).get(), undefined);
    assert.equal(db.prepare(`SELECT value FROM settings WHERE key = 'memory_background_provider_id'`).get(), undefined);
    assert.equal(
      db.prepare(`SELECT value FROM settings WHERE key = 'disable_deepseek_thinking_for_background'`).get(),
      undefined,
    );
    assert.equal(JSON.parse(db.prepare(`SELECT value FROM settings WHERE key = 'memory_background_timeout_ms'`).get().value), 1_800_000);

    db.prepare(`UPDATE characters SET background_model = '' WHERE id = 'blank-model'`).run();
    putSetting(db, 'memory_background_model', 'should-not-return');
    __migrateForTests(db);
    assert.equal(
      db.prepare(`SELECT background_model FROM characters WHERE id = 'blank-model'`).get().background_model,
      '',
    );
  } finally {
    db.close();
  }
});

test('blank global background model inherits the provider model', () => {
  const db = new Database(':memory:');
  try {
    __migrateForTests(db);
    db.prepare('DELETE FROM settings WHERE key = ?').run(CHARACTER_TASK_SETTINGS_MIGRATED_KEY);
    db.prepare(`
      INSERT INTO api_providers (id, name, api_base, api_key, model)
      VALUES ('provider-2', 'other', 'https://other.example/v1', 'secret', 'provider-default')
    `).run();
    putSetting(db, 'memory_background_provider_id', 'provider-2');
    putSetting(db, 'memory_background_model', '   ');
    db.prepare(`
      INSERT INTO characters (id, name, created_at, updated_at)
      VALUES ('c', 'C', datetime('now'), datetime('now'))
    `).run();

    __migrateForTests(db);

    assert.equal(
      db.prepare(`SELECT background_model FROM characters WHERE id = 'c'`).get().background_model,
      'provider-default',
    );
  } finally {
    db.close();
  }
});
