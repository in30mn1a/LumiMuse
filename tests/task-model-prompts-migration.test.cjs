const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const { __migrateForTests } = require('../src/lib/db.ts');
const {
  CHARACTER_TASK_PROMPTS_GLOBAL_KEY,
  CHARACTER_TASK_SETTINGS_MIGRATED_KEY,
  migrateCharacterTaskPromptsToGlobal,
} = require('../src/lib/character-task-settings-migration.ts');
const { loadTaskModelPrompts, setTaskModelPrompt } = require('../src/lib/task-model-prompts.ts');
const { MAX_TASK_PROMPT_MODELS } = require('../src/lib/background-system-prompt.ts');

function freshLegacyDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE characters (
      id TEXT PRIMARY KEY,
      updated_at TEXT NOT NULL,
      background_system_prompt_by_model TEXT NOT NULL DEFAULT '{}',
      image_prompt_system_prompt_by_model TEXT NOT NULL DEFAULT '{}'
    );
  `);
  return db;
}

function insertCharacter(db, id, updatedAt, bg, img) {
  db.prepare(
    'INSERT INTO characters (id, updated_at, background_system_prompt_by_model, image_prompt_system_prompt_by_model) VALUES (?, ?, ?, ?)',
  ).run(id, updatedAt, JSON.stringify(bg), JSON.stringify(img));
}

function characterColumns(db) {
  return new Set(db.prepare('PRAGMA table_info(characters)').all().map(col => col.name));
}

test('migrates per-character prompts into global registry (newest non-empty wins) and drops legacy columns', () => {
  const db = freshLegacyDb();
  try {
    insertCharacter(
      db,
      'old',
      '2026-01-01T00:00:00Z',
      { shared: 'old-value', onlyOld: 'keep', keptAgainstBlank: 'do-not-wipe' },
      { draw: 'old-draw' },
    );
    insertCharacter(
      db,
      'new',
      '2026-06-01T00:00:00Z',
      // 历史模型切换逻辑会在角色旧列写 "" 空占位，升级迁移绝不能用它抹掉旧角色的真实提示词
      { shared: 'new-value', keptAgainstBlank: '', whitespaceOnly: '   ' },
      { draw: 'new-draw' },
    );

    migrateCharacterTaskPromptsToGlobal(db);

    const bg = loadTaskModelPrompts(db, 'background');
    const img = loadTaskModelPrompts(db, 'image_prompt');
    assert.equal(bg.shared, 'new-value');
    assert.equal(bg.onlyOld, 'keep');
    assert.equal(bg.keptAgainstBlank, 'do-not-wipe');
    assert.equal(Object.hasOwn(bg, 'whitespaceOnly'), false);
    assert.equal(img.draw, 'new-draw');

    // 两列旧提示词已被彻底 DROP
    const cols = characterColumns(db);
    assert.equal(cols.has('background_system_prompt_by_model'), false);
    assert.equal(cols.has('image_prompt_system_prompt_by_model'), false);

    // 再次运行迁移保持幂等且不报错
    migrateCharacterTaskPromptsToGlobal(db);
    assert.equal(loadTaskModelPrompts(db, 'background').shared, 'new-value');
  } finally {
    db.close();
  }
});

test('compares mixed SQLite datetime and ISO updated_at values by actual timestamp', () => {
  const db = freshLegacyDb();
  try {
    // 同一天内：ISO 格式 01:00 早于 SQLite 格式 23:00，但按字符串直接比较会错误判定 'T' > ' '
    insertCharacter(db, 'iso-earlier', '2026-06-01T01:00:00.000Z', { m: 'earlier-iso' }, {});
    insertCharacter(db, 'sqlite-later', '2026-06-01 23:00:00', { m: 'later-sqlite' }, {});

    migrateCharacterTaskPromptsToGlobal(db);
    assert.equal(loadTaskModelPrompts(db, 'background').m, 'later-sqlite');
  } finally {
    db.close();
  }
});

test('migration preserves the union of legacy prompts beyond the manual entry quota', () => {
  const db = freshLegacyDb();
  try {
    const prompts = Object.fromEntries(Array.from({ length: MAX_TASK_PROMPT_MODELS }, (_, index) => [
      `model-${index}`, `prompt-${index}`,
    ]));
    const extra = { 'current-model': 'current-prompt' };
    insertCharacter(db, 'older', '2026-06-01 00:00:00', prompts, prompts);
    insertCharacter(db, 'newer', '2026-06-02 00:00:00', extra, extra);

    migrateCharacterTaskPromptsToGlobal(db);

    assert.deepEqual(loadTaskModelPrompts(db, 'background'), { ...prompts, ...extra });
    assert.deepEqual(loadTaskModelPrompts(db, 'image_prompt'), { ...prompts, ...extra });
    assert.equal(characterColumns(db).has('background_system_prompt_by_model'), false);
    assert.equal(characterColumns(db).has('image_prompt_system_prompt_by_model'), false);
  } finally {
    db.close();
  }
});

test('drops residual legacy columns even when migration marker already exists without overwriting global prompts', () => {
  const db = freshLegacyDb();
  try {
    // 模拟之前已打过迁移标记但保留旧列的库
    insertCharacter(db, 'c1', '2026-01-01T00:00:00Z', { m: 'stale-legacy' }, {});
    setTaskModelPrompt(db, 'background', 'm', 'user-updated-global');
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
      CHARACTER_TASK_PROMPTS_GLOBAL_KEY,
      JSON.stringify(true),
    );

    migrateCharacterTaskPromptsToGlobal(db);

    assert.equal(loadTaskModelPrompts(db, 'background').m, 'user-updated-global');
    const cols = characterColumns(db);
    assert.equal(cols.has('background_system_prompt_by_model'), false);
    assert.equal(cols.has('image_prompt_system_prompt_by_model'), false);
  } finally {
    db.close();
  }
});

test('__migrateForTests creates clean characters schema without legacy prompt columns and upgrades legacy settings', () => {
  const db = new Database(':memory:');
  try {
    __migrateForTests(db);
    // 全新初始化的库不应包含两列旧提示词
    const freshCols = characterColumns(db);
    assert.equal(freshCols.has('background_system_prompt_by_model'), false);
    assert.equal(freshCols.has('image_prompt_system_prompt_by_model'), false);

    // 模拟从更老全局设置版本升级（无旧列，只有历史全局 settings 键）
    db.prepare('DELETE FROM settings WHERE key IN (?, ?)').run(
      CHARACTER_TASK_SETTINGS_MIGRATED_KEY,
      CHARACTER_TASK_PROMPTS_GLOBAL_KEY,
    );
    db.prepare("DELETE FROM settings WHERE key IN ('task_background_system_prompt_by_model', 'task_image_prompt_system_prompt_by_model')").run();
    const put = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    put.run('memory_background_model', JSON.stringify('legacy-bg'));
    put.run('memory_background_system_prompt', JSON.stringify('from-old-global'));
    db.prepare(`
      INSERT INTO characters (id, name, created_at, updated_at)
      VALUES ('c-legacy', 'Legacy', '2026-01-01 00:00:00', '2026-01-01 00:00:00')
    `).run();

    __migrateForTests(db);

    assert.equal(loadTaskModelPrompts(db, 'background')['legacy-bg'], 'from-old-global');
    const upgradedCols = characterColumns(db);
    assert.equal(upgradedCols.has('background_system_prompt_by_model'), false);
    assert.equal(upgradedCols.has('image_prompt_system_prompt_by_model'), false);
  } finally {
    db.close();
  }
});
