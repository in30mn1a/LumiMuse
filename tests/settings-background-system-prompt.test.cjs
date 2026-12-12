const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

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

require.extensions['.ts'] = function loadTs(module, filename) {
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

function requireFreshWithMocks(modulePath, mocks = {}) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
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

test('global settings no longer store or leak background system prompts', () => {
  const { DEFAULT_SETTINGS } = requireFreshWithMocks('../src/types/index.ts');
  assert.equal(Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, 'memory_background_system_prompt'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, 'memory_background_system_prompt_by_model'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, 'memory_background_model'), false);

  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const put = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
    put.run('task_background_system_prompt_by_model', JSON.stringify({ 'model-a': 'secret-bg' }));
    put.run('task_image_prompt_system_prompt_by_model', JSON.stringify({ 'model-a': 'secret-img' }));
    put.run('task_model_prompts_global_v1', JSON.stringify(true));

    const { loadSettings } = requireFreshWithMocks('../src/lib/settings.ts', {
      '@/lib/db': { getDb: () => db },
    });
    const loaded = loadSettings();
    assert.equal(Object.prototype.hasOwnProperty.call(loaded, 'task_background_system_prompt_by_model'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(loaded, 'task_image_prompt_system_prompt_by_model'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(loaded, 'task_model_prompts_global_v1'), false);
  } finally {
    db.close();
  }
});

test('character schema strips retired per-character system prompt maps', () => {
  const { characterCreateSchema } = requireFreshWithMocks('../src/lib/schemas.ts');

  const parsed = characterCreateSchema.safeParse({
    name: 'Alice',
    background_system_prompt_by_model: { 'model-a': 'prompt a' },
    image_prompt_system_prompt_by_model: { 'model-b': 'prompt b' },
  });
  assert.equal(parsed.success, true);
  assert.equal(Object.hasOwn(parsed.data, 'background_system_prompt_by_model'), false);
  assert.equal(Object.hasOwn(parsed.data, 'image_prompt_system_prompt_by_model'), false);
});

test('sanitizeBackgroundSystemPromptByModel drops prototype pollution and oversized entries', () => {
  const { sanitizeBackgroundSystemPromptByModel } = require('../src/lib/background-system-prompt.ts');

  const sanitized = sanitizeBackgroundSystemPromptByModel({
    '__proto__': 'malicious',
    'constructor': 'malicious',
    'valid-model': 'valid prompt',
    123: 'numeric key',
  });

  assert.strictEqual(sanitized['valid-model'], 'valid prompt');
  assert.strictEqual(sanitized['123'], 'numeric key');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(sanitized, '__proto__'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(sanitized, 'constructor'), false);
});

test('character editor edits the global per-model system prompts; settings does not', () => {
  const section = fs.readFileSync(path.join(root, 'src/components/settings/memory/MemoryEngineSection.tsx'), 'utf8');
  const field = fs.readFileSync(path.join(root, 'src/components/ui/CharacterTaskModelsField.tsx'), 'utf8');
  const i18n = fs.readFileSync(path.join(root, 'src/lib/i18n.ts'), 'utf8');

  assert.equal(section.includes('settings-memory-background-system-prompt'), false);
  assert.equal(section.includes('memory_background_model'), false);
  // 编辑器改为读写全局按模型提示词接口，不再走角色字段，且带失焦 flush 与加载保护
  assert.match(field, /\/api\/task-model-prompts/);
  assert.match(field, /promptByModel/);
  assert.match(field, /onBlur=\{onPromptBlur\}/);
  assert.match(field, /promptsStatus !== 'ready'/);
  assert.equal(field.includes('background_system_prompt_by_model'), false);
  assert.equal(field.includes('planBackgroundModelSwitch'), false);
  assert.ok(i18n.includes("'editor.taskModelSystemPrompt': '系统提示词'"));
  assert.ok(i18n.includes("'editor.taskModelSystemPrompt': 'System prompt'"));
  assert.ok(i18n.includes('换成该模型自己的提示词'));
  assert.ok(i18n.includes('全局共享'));
});
