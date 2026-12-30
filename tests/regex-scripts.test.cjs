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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumimuse-regex-test-'));
const dbFile = path.join(tmpDir, 'test.db');

const dbModulePath = require.resolve(path.join(root, 'src', 'lib', 'db.ts'));
const regexEngine = require(path.join(root, 'src', 'lib', 'regex-engine.ts'));
const displayBlocks = require(path.join(root, 'src', 'lib', 'display-blocks.ts'));

// Initialize real migrated SQLite DB in a temp directory
const origCwd = process.cwd;
process.cwd = () => tmpDir;
fs.mkdirSync(path.join(tmpDir, 'data'), { recursive: true });
delete require.cache[dbModulePath];
const dbMod = require(dbModulePath);
const db = dbMod.getDb();
process.cwd = origCwd;

const regexStore = require(path.join(root, 'src', 'lib', 'regex-scripts-store.ts'));
const presetImport = require(path.join(root, 'src', 'lib', 'prompt-preset-import.ts'));
const presetExport = require(path.join(root, 'src', 'lib', 'prompt-preset-export.ts'));
const presetStore = require(path.join(root, 'src', 'lib', 'prompt-presets.ts'));
const promptMessages = require(path.join(root, 'src', 'lib', 'prompt-messages.ts'));
const chatEngine = require(path.join(root, 'src', 'lib', 'chat-engine.ts'));

test.after(() => {
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('SQLite migration creates regex_scripts table with expected columns and index', () => {
  const cols = db.prepare('PRAGMA table_info(regex_scripts)').all().map(c => c.name);
  for (const expected of [
    'id', 'scope', 'target_id', 'name', 'find_regex', 'regex_flags',
    'replace_string', 'trim_strings', 'placement', 'enabled', 'sort_order',
    'min_depth', 'max_depth', 'substitute_regex', 'created_at', 'updated_at',
  ]) {
    assert.ok(cols.includes(expected), `missing column ${expected}`);
  }
  const indexes = db.prepare("PRAGMA index_list('regex_scripts')").all().map(i => i.name);
  assert.ok(indexes.includes('idx_regex_scripts_scope_target'));
});

test('validateRegexPattern rejects syntax errors, invalid flags, and ReDoS patterns', () => {
  assert.equal(regexEngine.validateRegexPattern('<think>([\\s\\S]*?)</think>', 'gi').valid, true);
  assert.equal(regexEngine.validateRegexPattern('', 'g').code, 'empty_pattern');
  assert.equal(regexEngine.validateRegexPattern('(unclosed', 'g').code, 'syntax_error');
  assert.equal(regexEngine.validateRegexPattern('foo', 'gz').code, 'invalid_flags');
  assert.equal(regexEngine.validateRegexPattern('(a+)+$', 'g').code, 'redos_risk');
  assert.equal(regexEngine.validateRegexPattern('(a*)*$', 'g').code, 'redos_risk');
  assert.equal(regexEngine.validateRegexPattern('(a|aa)+$', 'g').code, 'redos_risk');
  assert.equal(regexEngine.validateRegexPattern('([a-z]+){2,}', 'g').code, 'redos_risk');
  assert.equal(regexEngine.validateRegexPattern('.*.*.*foo', 'g').code, 'redos_risk');
});

test('applyRegexScripts falls back safely with warning on runtime guard failure', () => {
  const badScript = {
    id: 'bad-1',
    scope: 'global',
    target_id: null,
    name: 'Unsafe script',
    find_regex: '(a+)+$',
    regex_flags: 'g',
    replace_string: 'X',
    trim_strings: [],
    placement: ['display_only'],
    enabled: true,
    sort_order: 0,
    min_depth: null,
    max_depth: null,
    substitute_regex: 0,
    created_at: '',
    updated_at: '',
  };
  const res = regexEngine.applyRegexScripts('hello world', [badScript], { placement: 'display_only' });
  assert.equal(res.text, 'hello world');
  assert.equal(res.changed, false);
  assert.equal(res.warnings.length, 1);
  assert.equal(res.warnings[0].reason, 'redos_risk');

  // Also test iteration cap fallback
  const iterScript = {
    ...badScript,
    id: 'iter-1',
    name: 'High iteration',
    find_regex: 'a',
    replace_string: 'b',
  };
  const iterRes = regexEngine.applyRegexScripts('aaaaaaaaaa', [iterScript], {
    placement: 'display_only',
    maxIterations: 3,
  });
  assert.equal(iterRes.text, 'aaaaaaaaaa');
  assert.equal(iterRes.warnings.length, 1);
  assert.equal(iterRes.warnings[0].reason, 'timeout');
});

test('scoped CRUD, ordering (global -> preset -> character), and reordering', () => {
  const g1 = regexStore.createRegexScript({
    scope: 'global',
    name: 'Global 1',
    find_regex: 'foo',
    regex_flags: 'g',
    replace_string: 'bar',
    placement: ['display_only'],
  });
  const g2 = regexStore.createRegexScript({
    scope: 'global',
    name: 'Global 2',
    find_regex: 'bar',
    regex_flags: 'g',
    replace_string: 'baz',
    placement: ['display_only'],
  });
  const p1 = regexStore.createRegexScript({
    scope: 'preset',
    target_id: 'preset-a',
    name: 'Preset 1',
    find_regex: 'baz',
    regex_flags: 'g',
    replace_string: 'qux',
    placement: ['display_only'],
  });
  const c1 = regexStore.createRegexScript({
    scope: 'character',
    target_id: 'char-a',
    name: 'Char 1',
    find_regex: 'qux',
    regex_flags: 'g',
    replace_string: 'done',
    placement: ['display_only'],
  });

  const active = regexStore.loadActiveRegexScripts({
    characterId: 'char-a',
    presetId: 'preset-a',
    placement: 'display_only',
  });
  assert.deepEqual(active.map(s => s.id), [g1.id, g2.id, p1.id, c1.id]);

  const applied = regexEngine.applyRegexScripts('foo', active, { placement: 'display_only' });
  assert.equal(applied.text, 'done');

  // Reorder globals
  const reordered = regexStore.reorderRegexScripts('global', null, [g2.id, g1.id]);
  assert.deepEqual(reordered.map(s => s.id), [g2.id, g1.id]);

  // Cleanup
  for (const id of [g1.id, g2.id, p1.id, c1.id]) {
    regexStore.deleteRegexScript(id);
  }
});

test('SillyTavern preset import registers extensions.regex_scripts and clears extensions_ignored when only regex_scripts exist', () => {
  const stPreset = {
    name: 'ST Regex Preset',
    prompts: [
      { identifier: 'main', name: 'Main', role: 'system', content: 'You are helpful.', enabled: true },
    ],
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
    extensions: {
      regex_scripts: [
        {
          scriptName: 'Collapse Think',
          findRegex: '/<think>([\\s\\S]*?)<\\/think>/gi',
          replaceString: '<details><summary>Thinking</summary>\n$1\n</details>',
          trimStrings: [],
          placement: [2],
          disabled: false,
          markdownOnly: true,
          promptOnly: false,
          minDepth: null,
          maxDepth: null,
        },
        {
          scriptName: 'Scrub Old Think',
          findRegex: '/<think>[\\s\\S]*?<\\/think>/gi',
          replaceString: '',
          placement: [2],
          disabled: false,
          markdownOnly: false,
          promptOnly: true,
          minDepth: 1,
          maxDepth: null,
        },
        {
          scriptName: 'Unsafe ReDoS',
          findRegex: '/(a+)+$/g',
          replaceString: 'bad',
          placement: [2],
          disabled: false,
          markdownOnly: true,
        },
      ],
    },
  };

  const report = presetImport.importSillyTavernPreset(JSON.stringify(stPreset));
  assert.equal(report.regex_scripts_imported, 2);
  assert.equal(report.regex_scripts_skipped, 1);
  // No unsupported extensions remain -> extensions_ignored MUST NOT be emitted
  assert.equal(report.warnings.some(w => w.code === 'extensions_ignored'), false);
  assert.equal(report.warnings.some(w => w.code === 'regex_scripts_imported'), true);
  assert.equal(report.warnings.some(w => w.code === 'regex_script_skipped'), true);

  const importedScripts = regexStore.listRegexScripts({ scope: 'preset', targetId: report.preset_id });
  assert.equal(importedScripts.length, 2);
  assert.equal(importedScripts[0].name, 'Collapse Think');
  assert.deepEqual(importedScripts[0].placement, ['display_only']);
  assert.equal(importedScripts[1].name, 'Scrub Old Think');
  assert.deepEqual(importedScripts[1].placement, ['prompt_only']);
  assert.equal(importedScripts[1].min_depth, 1);

  // Preset export round-trip includes regex_scripts
  const stExported = presetExport.buildSillyTavernPresetExport(report.preset_id);
  assert.ok(Array.isArray(stExported.extensions.regex_scripts));
  assert.equal(stExported.extensions.regex_scripts.length, 2);

  // Deleting preset cleans up linked preset regex_scripts
  presetStore.deletePreset(report.preset_id);
  assert.equal(regexStore.listRegexScripts({ scope: 'preset', targetId: report.preset_id }).length, 0);

  // When an unknown extension ALSO exists, extensions_ignored IS still emitted
  const withUnknownExt = {
    ...stPreset,
    extensions: {
      ...stPreset.extensions,
      unknown_third_party: { active: true },
    },
  };
  const report2 = presetImport.importSillyTavernPreset(JSON.stringify(withUnknownExt));
  assert.equal(report2.warnings.some(w => w.code === 'extensions_ignored'), true);
  presetStore.deletePreset(report2.preset_id);
});

test('standalone SillyTavern regex JSON import/export round-trip', () => {
  const payload = [
    {
      scriptName: 'Dialogue Bold',
      findRegex: '/"([^"]+)"/g',
      replaceString: '**"$1"**',
      placement: [2],
      disabled: false,
      markdownOnly: true,
      promptOnly: false,
    },
  ];
  const summary = regexStore.importSillyTavernRegexScripts({
    data: payload,
    scope: 'character',
    targetId: 'char-export-test',
  });
  assert.equal(summary.imported.length, 1);
  assert.equal(summary.skipped.length, 0);

  const exported = regexStore.exportSillyTavernRegexScripts({
    scope: 'character',
    targetId: 'char-export-test',
  });
  assert.equal(exported.length, 1);
  assert.equal(exported[0].scriptName, 'Dialogue Bold');
  assert.equal(exported[0].findRegex, '/"([^"]+)"/g');
  assert.equal(exported[0].markdownOnly, true);
  assert.equal(exported[0].promptOnly, false);

  regexStore.deleteRegexScriptsByTarget('character', 'char-export-test');
});

test('prompt_only rules with min_depth/max_depth scrub older turns non-destructively', () => {
  const scrubThink = {
    id: 'prompt-scrub',
    scope: 'global',
    target_id: null,
    name: 'Scrub old think',
    find_regex: '<think>[\\s\\S]*?<\\/think>\\s*',
    regex_flags: 'gi',
    replace_string: '',
    trim_strings: [],
    placement: ['prompt_only'],
    enabled: true,
    sort_order: 0,
    min_depth: 1,
    max_depth: 2,
    substitute_regex: 0,
    created_at: '',
    updated_at: '',
  };

  const messages = [
    { id: 'm0', conversation_id: 'c1', role: 'assistant', content: '<think>oldest</think>Turn 0', token_count: 10, created_at: '', metadata: {} }, // depth 3 -> outside max_depth 2
    { id: 'm1', conversation_id: 'c1', role: 'assistant', content: '<think>old</think>Turn 1', token_count: 10, created_at: '', metadata: {} },    // depth 2 -> scrubbed
    { id: 'm2', conversation_id: 'c1', role: 'assistant', content: '<think>mid</think>Turn 2', token_count: 10, created_at: '', metadata: {} },    // depth 1 -> scrubbed
    { id: 'm3', conversation_id: 'c1', role: 'assistant', content: '<think>latest</think>Turn 3', token_count: 10, created_at: '', metadata: {} }, // depth 0 -> outside min_depth 1
  ];

  const transformed = promptMessages.applyPromptOnlyRegexScripts(messages, [scrubThink]);
  assert.equal(transformed[0].content, '<think>oldest</think>Turn 0');
  assert.equal(transformed[1].content, 'Turn 1');
  assert.equal(transformed[2].content, 'Turn 2');
  assert.equal(transformed[3].content, '<think>latest</think>Turn 3');

  // Original messages array untouched (non-destructive)
  assert.equal(messages[1].content, '<think>old</think>Turn 1');
  assert.equal(messages[2].content, '<think>mid</think>Turn 2');
});

test('finalizeAssistantResponse runs ai_output regex after strip_tags and preserves backward compatibility', () => {
  const aiScript = {
    id: 'ai-1',
    scope: 'global',
    target_id: null,
    name: 'Replace tag',
    find_regex: 'world',
    regex_flags: 'gi',
    replace_string: 'LumiMuse',
    trim_strings: [],
    placement: ['ai_output'],
    enabled: true,
    sort_order: 0,
    min_depth: null,
    max_depth: null,
    substitute_regex: 0,
    created_at: '',
    updated_at: '',
  };

  const res = chatEngine.finalizeAssistantResponse(
    '<thinking>draft</thinking><content>Hello world!</content>',
    {
      storyPlotStrip: true,
      stripTags: ['content', '#thinking'],
      characterImageTags: '',
      aiOutputRegexScripts: [aiScript],
    },
  );
  assert.equal(res.fullText, 'Hello LumiMuse!');

  // Disabled script does not alter text
  const resDisabled = chatEngine.finalizeAssistantResponse(
    '<content>Hello world!</content>',
    {
      storyPlotStrip: true,
      stripTags: ['content'],
      characterImageTags: '',
      aiOutputRegexScripts: [{ ...aiScript, enabled: false }],
    },
  );
  assert.equal(resDisabled.fullText, 'Hello world!');
});

test('parseDisplayBlocks safely parses collapsible panels without enabling raw HTML', () => {
  const raw = '<details><summary><b>Reasoning</b></summary>\nStep 1\n<script>alert(1)</script>\n</details>\nFinal answer.';
  const segments = displayBlocks.parseDisplayBlocks(raw);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].type, 'collapsible');
  // HTML tags stripped from summary
  assert.equal(segments[0].summary, 'Reasoning');
  assert.equal(segments[0].defaultOpen, false);
  assert.ok(segments[0].content.includes('Step 1'));
  assert.equal(segments[1].type, 'markdown');
  assert.equal(segments[1].content.trim(), 'Final answer.');

  // Verify htmlFlow and htmlText remain disabled in message-markdown.ts
  const mdSource = fs.readFileSync(path.join(root, 'src', 'lib', 'message-markdown.ts'), 'utf8');
  assert.match(mdSource, /'htmlFlow'/);
  assert.match(mdSource, /'htmlText'/);
});

test('testRegexScript live tester returns matches, capture groups, and transformed output', () => {
  const res = regexEngine.testRegexScript(
    {
      name: 'Think to details',
      find_regex: '<think>([\\s\\S]*?)<\\/think>',
      regex_flags: 'gi',
      replace_string: '<details><summary>Thoughts</summary>\n$1\n</details>',
    },
    '<think>Plan A</think>\nHi there!',
  );
  assert.equal(res.valid, true);
  assert.equal(res.changed, true);
  assert.equal(res.matches.length, 1);
  assert.deepEqual(res.matches[0].groups, ['Plan A']);
  assert.equal(res.output, '<details><summary>Thoughts</summary>\nPlan A\n</details>\nHi there!');
});
