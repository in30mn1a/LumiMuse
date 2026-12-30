const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const Database = require('better-sqlite3');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

require.extensions['.ts'] = function loadTs(module, filename) {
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
};

const dbModulePath = require.resolve(path.join(root, 'src', 'lib', 'db.ts'));
const lorebooksPath = require.resolve(path.join(root, 'src', 'lib', 'lorebooks.ts'));
const enginePath = require.resolve(path.join(root, 'src', 'lib', 'lorebooks-engine.ts'));
const portabilityPath = require.resolve(path.join(root, 'src', 'lib', 'lorebook-portability.ts'));
const schemasPath = require.resolve(path.join(root, 'src', 'lib', 'schemas.ts'));
const presetImportPath = require.resolve(path.join(root, 'src', 'lib', 'prompt-preset-import.ts'));
const presetAssemblerPath = require.resolve(path.join(root, 'src', 'lib', 'prompt-preset-assembler.ts'));
const presetLibPath = require.resolve(path.join(root, 'src', 'lib', 'prompt-presets.ts'));
const chatPromptPath = require.resolve(path.join(root, 'src', 'lib', 'chat-prompt.ts'));
const backupImportPath = require.resolve(path.join(root, 'src', 'lib', 'character-portability', 'import.ts'));
const backupExportPath = require.resolve(path.join(root, 'src', 'lib', 'character-portability', 'export.ts'));
const duplicatePath = require.resolve(path.join(root, 'src', 'lib', 'character-portability', 'duplicate.ts'));

let db;
let dbMod;
let lorebooksLib;
let engineLib;
let portabilityLib;
let schemasLib;
let presetImportLib;
let presetAssemblerLib;
let presetLib;
let chatPromptLib;
let backupImportLib;
let backupExportLib;
let duplicateLib;

function seedCharacter(id = 'char-1', overrides = {}) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO characters (
      id, name, avatar_url, basic_info, personality, scenario,
      greeting, example_dialogue, system_prompt,
      active_preset_id, created_at, updated_at
    ) VALUES (?, ?, '', ?, ?, ?, '', '', ?, ?, ?, ?)
  `).run(
    id,
    overrides.name || 'Alice',
    overrides.basic_info || 'A curious scholar.',
    overrides.personality || 'Kind and analytical.',
    overrides.scenario || 'In the grand library.',
    overrides.system_prompt || 'Stay in character.',
    overrides.active_preset_id ?? null,
    now,
    now,
  );
  return db.prepare('SELECT * FROM characters WHERE id = ?').get(id);
}

test.beforeEach(() => {
  for (const k of Object.keys(require.cache)) {
    if (k.startsWith(root + path.sep + 'src' + path.sep + 'lib')) {
      delete require.cache[k];
    }
  }
  dbMod = require(dbModulePath);
  dbMod.__resetDbForTests();

  db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  dbMod.__migrateForTests(db);
  dbMod.__setDbForTests(db);

  lorebooksLib = require(lorebooksPath);
  engineLib = require(enginePath);
  portabilityLib = require(portabilityPath);
  schemasLib = require(schemasPath);
  presetImportLib = require(presetImportPath);
  presetAssemblerLib = require(presetAssemblerPath);
  presetLib = require(presetLibPath);
  chatPromptLib = require(chatPromptPath);
  backupImportLib = require(backupImportPath);
  backupExportLib = require(backupExportPath);
  duplicateLib = require(duplicatePath);
});

test.afterEach(() => {
  try { db && db.close(); } catch {}
});

test('SQLite CRUD and persistence across reopen', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumimuse-lorebook-'));
  const dbFile = path.join(tmpDir, 'test.db');
  try {
    const fileDb1 = new Database(dbFile);
    fileDb1.pragma('foreign_keys = ON');
    dbMod.__migrateForTests(fileDb1);
    dbMod.__setDbForTests(fileDb1);

    const now = new Date().toISOString();
    fileDb1.prepare(`
      INSERT INTO characters (id, name, created_at, updated_at) VALUES ('c-persist', 'Iris', ?, ?)
    `).run(now, now);

    const book = lorebooksLib.createLorebook({
      name: 'Eldoria',
      description: 'World of Eldoria',
      scan_depth: 6,
      token_budget: 1500,
      recursive_scanning: true,
      max_recursion_depth: 3,
    });
    const entry = lorebooksLib.createLorebookEntry(book.id, {
      name: 'Sunspire',
      keys: ['Sunspire', 'spire'],
      secondary_keys: ['tower'],
      selective: true,
      selective_logic: 'and_any',
      content: 'Sunspire is the tallest crystal tower in Eldoria.',
      position: 'after_char',
      priority: 200,
    });
    lorebooksLib.replaceCharacterLorebookBindings('c-persist', [book.id]);
    fileDb1.close();

    // Reopen database from disk
    const fileDb2 = new Database(dbFile);
    fileDb2.pragma('foreign_keys = ON');
    dbMod.__setDbForTests(fileDb2);

    const loaded = lorebooksLib.getLorebook(book.id);
    assert.ok(loaded);
    assert.equal(loaded.name, 'Eldoria');
    assert.equal(loaded.scan_depth, 6);
    assert.equal(loaded.token_budget, 1500);
    assert.equal(loaded.recursive_scanning, true);
    assert.equal(loaded.max_recursion_depth, 3);

    const entries = lorebooksLib.listLorebookEntries(book.id);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id, entry.id);
    assert.deepEqual(entries[0].keys, ['Sunspire', 'spire']);
    assert.deepEqual(entries[0].secondary_keys, ['tower']);
    assert.equal(entries[0].selective_logic, 'and_any');
    assert.equal(entries[0].position, 'after_char');

    assert.deepEqual(lorebooksLib.getCharacterLorebookIds('c-persist'), [book.id]);
    fileDb2.close();
  } finally {
    dbMod.__setDbForTests(db);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Keyword matching: primary OR, secondary logic (and_any/and_all/not_any/not_all), case, whole-word, constant', () => {
  const book = lorebooksLib.createLorebook({ name: 'Rules', scan_depth: 4, token_budget: 2000 });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'Always On',
    keys: [],
    constant: true,
    content: 'Constant lore.',
    priority: 100,
  });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'Whole Word Cat',
    keys: ['cat'],
    match_whole_words: true,
    content: 'Feline lore.',
    priority: 90,
  });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'Case Sensitive',
    keys: ['ORDER'],
    case_sensitive: true,
    content: 'Secret Order lore.',
    priority: 80,
  });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'And All',
    keys: ['sword'],
    secondary_keys: ['fire', 'rune'],
    selective: true,
    selective_logic: 'and_all',
    content: 'Flame Rune Sword.',
    priority: 70,
  });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'Not Any',
    keys: ['tavern'],
    secondary_keys: ['closed', 'burned'],
    selective: true,
    selective_logic: 'not_any',
    content: 'Open tavern lore.',
    priority: 60,
  });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'Not All',
    keys: ['vault'],
    secondary_keys: ['key1', 'key2'],
    selective: true,
    selective_logic: 'not_all',
    content: 'Locked vault lore.',
    priority: 50,
  });

  const active = [{ book, entries: lorebooksLib.listLorebookEntries(book.id), sortOrder: 0 }];

  // "catch" should NOT match whole-word "cat"; lowercase "order" should NOT match "ORDER"
  const res1 = engineLib.evaluateLorebooks(active, [
    { role: 'user', content: 'Let us catch the order at the burned tavern near the vault with key1 and key2.' },
  ]);
  assert.deepEqual(res1.triggered.map(t => t.name), ['Always On']);

  // Now satisfy whole-word cat, uppercase ORDER, sword+fire+rune, open tavern, vault with only key1
  const res2 = engineLib.evaluateLorebooks(active, [
    { role: 'user', content: 'A cat joined the ORDER with a fire rune sword at the tavern near the vault with key1.' },
  ]);
  const names2 = res2.triggered.map(t => t.name);
  assert.deepEqual(names2, ['Always On', 'Whole Word Cat', 'Case Sensitive', 'And All', 'Not Any', 'Not All']);
});

test('Regex matching and ReDoS validation on save & scan', () => {
  // Invalid regex rejected by schema
  const badSyntax = schemasLib.lorebookEntryCreateSchema.safeParse({
    name: 'Broken',
    keys: ['[unclosed'],
    content: 'x',
    use_regex: true,
  });
  assert.equal(badSyntax.success, false);

  // Catastrophic backtracking (ReDoS) regex rejected by schema
  const redos = schemasLib.lorebookEntryCreateSchema.safeParse({
    name: 'Evil',
    keys: ['(a+)+$'],
    content: 'x',
    use_regex: true,
  });
  assert.equal(redos.success, false);
  assert.match(redos.error.issues[0].message, /backtracking|unsafe|nested/i);

  // Safe regex accepted and matches properly
  const good = schemasLib.lorebookEntryCreateSchema.safeParse({
    name: 'DragonRegex',
    keys: ['/dragon\\s+#\\d+/i'],
    content: 'Numbered dragon lore.',
    use_regex: true,
  });
  assert.equal(good.success, true);

  const book = lorebooksLib.createLorebook({ name: 'RegexBook' });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'DragonRegex',
    keys: ['/dragon\\s+#\\d+/i'],
    content: 'Numbered dragon lore.',
    use_regex: true,
  });
  // Even if a malicious regex somehow bypassed save, createLorebookEntry also rejects it
  assert.throws(() => {
    lorebooksLib.createLorebookEntry(book.id, {
      name: 'BypassedReDoS',
      keys: ['(a+)+$'],
      content: 'Should never trigger.',
      use_regex: true,
    });
  }, /backtracking|unsafe|nested/i);

  // And if an unsafe regex were injected directly into the entry array, engine skips it safely
  const active = [{
    book,
    entries: [
      ...lorebooksLib.listLorebookEntries(book.id),
      {
        id: 'bypassed-redos',
        lorebook_id: book.id,
        name: 'BypassedReDoS',
        keys: ['(a+)+$'],
        secondary_keys: [],
        content: 'Should never trigger.',
        enabled: true,
        constant: false,
        selective: false,
        selective_logic: 'and_any',
        use_regex: true,
        case_sensitive: false,
        match_whole_words: false,
        position: 'before_char',
        depth: 4,
        role: 'system',
        priority: 10,
        sort_order: 1,
        exclude_recursion: false,
        prevent_recursion: false,
        created_at: '',
        updated_at: '',
      },
    ],
    sortOrder: 0,
  }];
  // Warmup tokenizer before timing
  engineLib.evaluateLorebooks(active, [{ role: 'user', content: 'DRAGON #1' }]);
  const start = performance.now();
  const res = engineLib.evaluateLorebooks(active, [
    { role: 'user', content: 'We saw DRAGON #42 flying over ' + 'a'.repeat(50) + '!' },
  ]);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 50, `Regex evaluation took too long: ${elapsed}ms`);
  assert.deepEqual(res.triggered.map(t => t.name), ['DragonRegex']);
  assert.equal(res.triggered[0].matched_by, 'keyword');
});

test('Scan depth, priority ordering, per-book token budget, and remaining context cap', () => {
  const book = lorebooksLib.createLorebook({
    name: 'BudgetBook',
    scan_depth: 2,
    token_budget: 25,
  });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'OldMessageKey',
    keys: ['ancient'],
    content: 'Ancient lore.',
    priority: 300,
  });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'HighPriority',
    keys: ['castle'],
    content: 'High priority castle description text here.',
    priority: 200,
  });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'LowPriority',
    keys: ['castle'],
    content: 'Low priority castle text that exceeds the tight twenty-five token budget when combined with high priority content and more words.',
    priority: 50,
  });

  const active = [{ book, entries: lorebooksLib.listLorebookEntries(book.id), sortOrder: 0 }];
  const messages = [
    { role: 'user', content: 'ancient ruins' }, // outside scan_depth=2
    { role: 'assistant', content: 'Tell me more.' },
    { role: 'user', content: 'Look at the castle.' },
  ];

  const res = engineLib.evaluateLorebooks(active, messages);
  assert.deepEqual(res.triggered.map(t => t.name), ['HighPriority']);

  // Remaining context window cap of 1 token drops everything
  const capped = engineLib.evaluateLorebooks(active, messages, { remainingContextTokens: 1 });
  assert.equal(capped.triggered.length, 0);
});

test('Recursive scanning with depth cap, exclude_recursion, prevent_recursion, and cycle termination', () => {
  const book = lorebooksLib.createLorebook({
    name: 'RecursiveBook',
    recursive_scanning: true,
    max_recursion_depth: 10, // should be clamped to HARD_MAX_RECURSION_DEPTH (5)
    token_budget: 5000,
  });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'A',
    keys: ['alpha'],
    content: 'Alpha links to beta and gamma.',
    priority: 100,
  });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'B',
    keys: ['beta'],
    content: 'Beta links back to alpha and delta.',
    priority: 90,
  });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'GammaExcluded',
    keys: ['gamma'],
    content: 'Should not trigger recursively.',
    exclude_recursion: true,
    priority: 80,
  });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'DeltaPrevent',
    keys: ['delta'],
    content: 'Delta mentions epsilon but prevents recursion.',
    prevent_recursion: true,
    priority: 70,
  });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'Epsilon',
    keys: ['epsilon'],
    content: 'Should not trigger because Delta has prevent_recursion.',
    priority: 60,
  });

  const active = [{ book, entries: lorebooksLib.listLorebookEntries(book.id), sortOrder: 0 }];
  const res = engineLib.evaluateLorebooks(active, [{ role: 'user', content: 'Tell me about alpha.' }]);
  const names = res.triggered.map(t => t.name);
  assert.deepEqual(names, ['A', 'B', 'DeltaPrevent']);
  assert.equal(res.triggered[0].matched_by, 'keyword');
  assert.equal(res.triggered[1].matched_by, 'recursion');
  assert.equal(res.triggered[2].matched_by, 'recursion');
});

test('Performance: evaluating 500 entries completes in < 20ms', () => {
  const book = lorebooksLib.createLorebook({ name: 'PerfBook', scan_depth: 4, token_budget: 4000 });
  const entries = [];
  for (let i = 0; i < 500; i += 1) {
    const padded = String(i).padStart(4, '0');
    entries.push({
      id: `e-${i}`,
      lorebook_id: book.id,
      name: `Entry ${i}`,
      keys: [`keyword_${padded}`, `alias_${padded}`],
      secondary_keys: [],
      content: `Lore content for entry ${i}.`,
      enabled: true,
      constant: i === 0,
      selective: false,
      selective_logic: 'and_any',
      use_regex: false,
      case_sensitive: false,
      match_whole_words: false,
      position: 'before_char',
      depth: 4,
      role: 'system',
      priority: 500 - i,
      sort_order: i,
      exclude_recursion: false,
      prevent_recursion: false,
      created_at: '',
      updated_at: '',
    });
  }
  const active = [{ book, entries, sortOrder: 0 }];
  const messages = [
    { role: 'user', content: 'We discussed keyword_0042 and alias_0399 in the city.' },
    { role: 'assistant', content: 'Indeed, keyword_0123 is also relevant.' },
  ];

  // Warmup once
  engineLib.evaluateLorebooks(active, messages);

  const start = performance.now();
  const res = engineLib.evaluateLorebooks(active, messages);
  const elapsed = performance.now() - start;

  assert.equal(res.triggered.length, 4); // constant #0 + 42 + 123 + 399
  assert.ok(elapsed < 20, `Expected < 20ms for 500 entries, got ${elapsed.toFixed(2)}ms`);
});

test('SillyTavern V2/V3 card import creates and binds embedded character_book', () => {
  const v2Card = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: 'Lyra',
      description: 'Star mage.',
      personality: 'Calm',
      scenario: 'Observatory',
      first_mes: 'Welcome.',
      mes_example: '',
      system_prompt: '',
      tags: ['mage'],
      character_book: {
        name: 'Astral Codex',
        description: 'Star magic lore',
        scan_depth: 5,
        token_budget: 1200,
        recursive_scanning: true,
        entries: [
          {
            comment: 'Astral Gate',
            keys: ['astral gate', 'portal'],
            secondary_keys: ['midnight'],
            selective: true,
            content: 'The Astral Gate opens only at midnight.',
            enabled: true,
            constant: false,
            insertion_order: 150,
            position: 'after_char',
            extensions: {
              position: 4,
              depth: 2,
              role: 0,
              selectiveLogic: 0,
            },
          },
          {
            comment: 'Starlight',
            keys: ['star'],
            content: 'Starlight fuels all spells.',
            enabled: true,
            constant: true,
            insertion_order: 200,
            position: 'before_char',
          },
        ],
      },
    },
  };

  const result = backupImportLib.importBackup(() => db, v2Card, {
    includeCharacter: true,
    includeMemories: false,
    includeConversations: false,
    includeProfiles: false,
  });

  assert.equal(result.ok, true);
  assert.equal(result.lorebooksImported, 1);
  assert.equal(result.lorebookEntriesImported, 2);

  const chars = db.prepare('SELECT * FROM characters').all();
  assert.equal(chars.length, 1);
  const boundIds = lorebooksLib.getCharacterLorebookIds(chars[0].id);
  assert.equal(boundIds.length, 1);

  const book = lorebooksLib.getLorebook(boundIds[0]);
  assert.equal(book.name, 'Astral Codex');
  assert.equal(book.scan_depth, 5);
  assert.equal(book.token_budget, 1200);
  assert.equal(book.recursive_scanning, true);

  const entries = lorebooksLib.listLorebookEntries(book.id);
  assert.equal(entries.length, 2);
  const gate = entries.find(e => e.name === 'Astral Gate');
  assert.ok(gate);
  assert.equal(gate.position, 'in_chat');
  assert.equal(gate.depth, 2);
  assert.equal(gate.role, 'system');
  assert.deepEqual(gate.keys, ['astral gate', 'portal']);
  assert.deepEqual(gate.secondary_keys, ['midnight']);
});

test('Standalone SillyTavern World Info JSON import & export roundtrip', () => {
  const stWorldInfo = {
    name: 'Standalone World',
    description: 'Exported from SillyTavern',
    scan_depth: 6,
    token_budget: 2400,
    recursive_scanning: true,
    entries: {
      '0': {
        uid: 0,
        key: ['citadel'],
        keysecondary: ['guard'],
        comment: 'Citadel Lore',
        content: 'The Citadel stands on the northern cliff.',
        constant: false,
        selective: true,
        selectiveLogic: 3, // and_all
        order: 120,
        position: 1, // after_char
        disable: false,
        useRegex: false,
      },
      '1': {
        uid: 1,
        key: ['whisper'],
        comment: 'In-chat Whisper',
        content: 'A cold whisper echoes.',
        position: 4, // in_chat
        depth: 1,
        role: 2, // assistant
        order: 80,
        disable: false,
      },
    },
  };

  const imported = portabilityLib.importSillyTavernWorldInfo(JSON.stringify(stWorldInfo));
  assert.equal(imported.entryCount, 2);
  assert.equal(imported.lorebook.name, 'Standalone World');
  const importedEntries = lorebooksLib.listLorebookEntries(imported.lorebook.id);
  assert.equal(importedEntries[0].selective_logic, 'and_all');
  assert.equal(importedEntries[0].position, 'after_char');
  assert.equal(importedEntries[1].position, 'in_chat');
  assert.equal(importedEntries[1].depth, 1);
  assert.equal(importedEntries[1].role, 'assistant');

  const exported = portabilityLib.exportSillyTavernWorldInfo(imported.lorebook.id);
  assert.ok(exported);
  assert.equal(exported.name, 'Standalone World');
  assert.equal(Object.keys(exported.entries).length, 2);
  assert.deepEqual(exported.entries['0'].key, ['citadel']);
  assert.equal(exported.entries['0'].selectiveLogic, 3);
  assert.equal(exported.entries['1'].position, 4);
  assert.equal(exported.entries['1'].depth, 1);
  assert.equal(exported.entries['1'].role, 2);
});

test('LumiMuse backup export/import roundtrip and character duplication preserve lorebook bindings', async () => {
  const char = seedCharacter('char-export', { name: 'Vera' });
  const book = lorebooksLib.createLorebook({ name: 'Vera World', scan_depth: 5 });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'Guild',
    keys: ['guild'],
    content: 'The Explorers Guild.',
  });
  lorebooksLib.replaceCharacterLorebookBindings(char.id, [book.id]);

  // Duplicate character copies bindings
  const dup = await duplicateLib.duplicateCharacter(db, char.id);
  assert.ok(dup);
  assert.deepEqual(lorebooksLib.getCharacterLorebookIds(dup.id), [book.id]);

  // Export single character package includes bound lorebook
  const exported = backupExportLib.exportBackup(db, { id: char.id }, {
    includeCharacter: true,
    includeMemories: false,
    includeConversations: false,
    includeProfiles: false,
  });
  assert.equal(exported.lorebooks.length, 1);
  assert.equal(exported.lorebook_entries.length, 1);
  assert.equal(exported.character_lorebook_bindings.length, 1);

  // Import into a fresh DB restores character + lorebook + entries + binding
  const freshDb = new Database(':memory:');
  freshDb.pragma('foreign_keys = ON');
  dbMod.__migrateForTests(freshDb);
  dbMod.__setDbForTests(freshDb);
  try {
    const res = backupImportLib.importBackup(() => freshDb, exported, {
      includeCharacter: true,
      includeMemories: false,
      includeConversations: false,
      includeProfiles: false,
    });
    assert.equal(res.ok, true);
    assert.equal(res.lorebooksImported, 1);
    assert.equal(res.lorebookEntriesImported, 1);
    const importedChars = freshDb.prepare('SELECT id FROM characters').all();
    assert.equal(importedChars.length, 1);
    const restoredBound = lorebooksLib.getCharacterLorebookIds(importedChars[0].id);
    assert.equal(restoredBound.length, 1);
    const restoredEntries = lorebooksLib.listLorebookEntries(restoredBound[0]);
    assert.equal(restoredEntries.length, 1);
    assert.equal(restoredEntries[0].content, 'The Explorers Guild.');
  } finally {
    freshDb.close();
    dbMod.__setDbForTests(db);
  }
});

test('Prompt assembly: preset mode (worldInfoBefore/After/in_chat), standard mode, and byte-identical without lorebooks', async () => {
  const charRow = seedCharacter('char-prompt');
  const character = {
    ...charRow,
    tags: [],
    image_tags: [],
    user_image_tags: [],
    model_preset_bindings: [],
  };
  const settings = {
    model: 'gpt-4o-mini',
    context_window: 8000,
    max_tokens: 1000,
    user_name: 'Traveler',
  };
  const history = [
    {
      id: 'msg-1',
      conversation_id: 'conv-1',
      role: 'user',
      content: 'Hello! Tell me about the crimson moon.',
      token_count: 10,
      created_at: new Date().toISOString(),
      metadata: {},
    },
  ];

  // 1) Baseline standard mode without lorebooks
  const baselineStandard = await chatPromptLib.assembleChatPrompt({
    character,
    settings,
    messages: history,
    memories: [],
    memoryIsStable: true,
    worksCatalogText: '',
    generationType: 'normal',
  });
  const repeatStandard = await chatPromptLib.assembleChatPrompt({
    character,
    settings,
    messages: history,
    memories: [],
    memoryIsStable: true,
    worksCatalogText: '',
    generationType: 'normal',
  });
  assert.deepEqual(repeatStandard.messages, baselineStandard.messages);
  assert.equal(baselineStandard.lorebookInjection, undefined);

  // 2) Preset mode baseline without lorebooks
  const presetReport = presetImportLib.importSillyTavernPreset(JSON.stringify({
    name: 'WI Preset',
    prompts: [
      { identifier: 'worldInfoBefore', name: 'WI Before', role: 'system', enabled: true, marker: true },
      { identifier: 'charDescription', name: 'Char Desc', role: 'system', enabled: true, marker: true },
      { identifier: 'worldInfoAfter', name: 'WI After', role: 'system', enabled: true, marker: true },
      { identifier: 'chatHistory', name: 'Chat', role: 'system', enabled: true, marker: true },
    ],
    prompt_order: [{
      character_id: 100001,
      order: [
        { identifier: 'worldInfoBefore', enabled: true },
        { identifier: 'charDescription', enabled: true },
        { identifier: 'worldInfoAfter', enabled: true },
        { identifier: 'chatHistory', enabled: true },
      ],
    }],
  }));
  const presetChar = { ...character, active_preset_id: presetReport.preset_id };
  const baselinePreset = await chatPromptLib.assembleChatPrompt({
    character: presetChar,
    settings,
    messages: history,
    memories: [],
    memoryIsStable: true,
    worksCatalogText: '',
    generationType: 'normal',
  });
  const directPreset = await presetAssemblerLib.assemblePresetPrompt(
    presetChar,
    history,
    settings,
    '',
    undefined,
    presetLib.getPreset(presetReport.preset_id),
    presetLib.listEntries(presetReport.preset_id),
    {
      generationType: 'normal',
      worksCatalogText: '',
    },
  );
  // Byte-identical when no lorebook is bound
  assert.deepEqual(baselinePreset.messages, directPreset);

  // 3) Bind a lorebook with before_char, after_char, and in_chat entries
  const book = lorebooksLib.createLorebook({ name: 'MoonLore', scan_depth: 4, token_budget: 2000 });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'BeforeEntry',
    keys: ['crimson moon'],
    content: '[BEFORE_LORE]',
    position: 'before_char',
    priority: 100,
  });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'AfterEntry',
    keys: ['crimson moon'],
    content: '[AFTER_LORE]',
    position: 'after_char',
    priority: 90,
  });
  lorebooksLib.createLorebookEntry(book.id, {
    name: 'InChatEntry',
    keys: ['crimson moon'],
    content: '[IN_CHAT_LORE]',
    position: 'in_chat',
    depth: 0,
    role: 'system',
    priority: 80,
  });
  lorebooksLib.replaceCharacterLorebookBindings(character.id, [book.id]);

  // Verify preset mode placement: BEFORE < charDescription < AFTER, and IN_CHAT at depth 0
  const withPreset = await chatPromptLib.assembleChatPrompt({
    character: presetChar,
    settings,
    messages: history,
    memories: [],
    memoryIsStable: true,
    worksCatalogText: '',
    generationType: 'normal',
  });
  assert.ok(withPreset.lorebookInjection);
  assert.equal(withPreset.lorebookInjection.entries.length, 3);
  const presetTexts = withPreset.messages.map(m => `${m.role}:${m.content}`);
  const idxBefore = presetTexts.findIndex(t => t.includes('[BEFORE_LORE]'));
  const idxChar = presetTexts.findIndex(t => t.includes('A curious scholar.'));
  const idxAfter = presetTexts.findIndex(t => t.includes('[AFTER_LORE]'));
  const idxInChat = presetTexts.findIndex(t => t.includes('[IN_CHAT_LORE]'));
  const idxUser = presetTexts.findIndex(t => t.includes('crimson moon'));
  assert.ok(idxBefore !== -1 && idxChar !== -1 && idxAfter !== -1 && idxInChat !== -1 && idxUser !== -1);
  assert.ok(idxBefore < idxChar, 'worldInfoBefore must precede charDescription');
  assert.ok(idxChar < idxAfter, 'worldInfoAfter must follow charDescription');
  assert.equal(idxInChat, idxUser + 1, 'in_chat depth 0 must be injected right after the latest user message');

  // Verify standard mode placement (no preset)
  const withStandard = await chatPromptLib.assembleChatPrompt({
    character,
    settings,
    messages: history,
    memories: [],
    memoryIsStable: true,
    worksCatalogText: '',
    generationType: 'normal',
  });
  assert.ok(withStandard.lorebookInjection);
  assert.equal(withStandard.lorebookInjection.entries.length, 3);
  const stdSys = withStandard.messages[0].content;
  assert.ok(stdSys.includes('[BEFORE_LORE]'));
  assert.ok(stdSys.includes('[AFTER_LORE]'));
  assert.ok(stdSys.indexOf('[BEFORE_LORE]') < stdSys.indexOf('A curious scholar.'));
  assert.ok(stdSys.indexOf('A curious scholar.') < stdSys.indexOf('[AFTER_LORE]'));
  assert.equal(withStandard.messages[withStandard.messages.length - 1].content, '[IN_CHAT_LORE]');
});
