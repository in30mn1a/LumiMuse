const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');

test('character task model list posts provider_id and settings no longer selects a background provider', () => {
  const settingsPage = fs.readFileSync(path.join(root, 'src/app/settings/page.tsx'), 'utf8');
  const characterField = fs.readFileSync(path.join(root, 'src/components/ui/CharacterTaskModelsField.tsx'), 'utf8');

  assert.equal(settingsPage.includes('memory_background_provider_id'), false);
  assert.ok(characterField.includes('loadModels({ refresh: false, providerId })'));
});

test('memory settings exposes the configurable background timeout with explicit zero semantics', () => {
  const section = fs.readFileSync(path.join(root, 'src/components/settings/memory/MemoryEngineSection.tsx'), 'utf8');
  const translations = fs.readFileSync(path.join(root, 'src/lib/i18n.ts'), 'utf8');

  assert.match(section, /memory_background_timeout_ms/);
  assert.match(section, /settings\.memoryBackgroundTimeout/);
  assert.match(translations, /'settings\.memoryBackgroundTimeout'/);
  assert.match(translations, /30 分钟/);
  assert.match(translations, /0[^\n]+关闭/);
  assert.match(translations, /30 minutes/i);
});
