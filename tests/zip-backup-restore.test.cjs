const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const JSZip = require('jszip');
const { NextRequest } = require('next/server');

require('./helpers/register-ts-loader.cjs').registerTsLoader();

const dbModule = require('../src/lib/db.ts');
const { loadSettings, maskSettings } = require('../src/lib/settings.ts');
const { createBackupZip } = require('../src/lib/character-portability/zip-export.ts');
const { unpackAndImportBackupZip } = require('../src/lib/character-portability/zip.ts');
const { resolveLocalAssetUrl } = require('../src/lib/character-file-utils.ts');

const ALL_PARTS = {
  includeCharacter: true,
  includeMemories: true,
  includeConversations: true,
  includeProfiles: true,
  includeEmbeddings: true,
  includeSettings: true,
};

function createDb(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.pragma('foreign_keys = ON');
  dbModule.__migrateForTests(db);
  return db;
}

function createTempPublicDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumimuse-zip-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listAllFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...listAllFilesRecursive(full));
    else results.push(full);
  }
  return results;
}

test('full workspace ZIP backup exports groups, sanitized settings, and local media, then restores cleanly on a fresh instance', async (t) => {
  const sourceDb = createDb(t);
  const sourcePublic = createTempPublicDir(t);

  // Write local media files for avatar, attachment, and generated image
  fs.mkdirSync(path.join(sourcePublic, 'avatars'), { recursive: true });
  fs.mkdirSync(path.join(sourcePublic, 'attachments'), { recursive: true });
  fs.mkdirSync(path.join(sourcePublic, 'generated', 'char-a'), { recursive: true });

  const avatarBytes = Buffer.from('fake-png-avatar-bytes');
  const attachBytes = Buffer.from('fake-jpg-attachment-bytes');
  const genBytes = Buffer.from('fake-webp-generated-bytes');

  fs.writeFileSync(path.join(sourcePublic, 'avatars', 'alice.png'), avatarBytes);
  fs.writeFileSync(path.join(sourcePublic, 'attachments', 'photo.jpg'), attachBytes);
  fs.writeFileSync(path.join(sourcePublic, 'generated', 'char-a', 'scene.webp'), genBytes);

  // Populate source DB with groups, characters, conversation + messages, and secret settings
  sourceDb.exec(`
    INSERT INTO character_groups (id, name, sort_order) VALUES ('grp-1', '挚友组', 0);
    INSERT INTO characters (id, name, avatar_url, group_id, sort_order) VALUES
      ('char-a', '爱丽丝', '/api/files/avatars/alice.png', 'grp-1', 0),
      ('char-b', '鲍勃', NULL, 'grp-1', 1),
      ('char-c', '查理', NULL, NULL, 1);
    INSERT INTO conversations (id, character_id, title) VALUES ('conv-1', 'char-a', '回忆之旅');
    INSERT INTO messages (id, conversation_id, role, content, seq, metadata) VALUES
      ('msg-1', 'conv-1', 'user', '看这张图 ![att](/attachments/photo.jpg)', 1,
        '{"attachments":[{"type":"image","url":"/api/files/attachments/photo.jpg","name":"photo.jpg"}]}'),
      ('msg-2', 'conv-1', 'assistant', '我画了一张 ![gen](/api/files/generated/char-a/scene.webp)', 2,
        '{"generatedImages":[{"id":"g1","url":"/api/files/generated/char-a/scene.webp","prompt":"sunset"}]}');
  `);

  const upsertSetting = sourceDb.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );
  upsertSetting.run('api_key', JSON.stringify('sk-super-secret-main'));
  upsertSetting.run('model', JSON.stringify('gpt-5-custom'));
  upsertSetting.run('temperature', JSON.stringify(0.85));
  upsertSetting.run('auth.min_iat', JSON.stringify(1234567890));
  upsertSetting.run('image_gen', JSON.stringify({
    enabled: true,
    provider: 'novelai',
    nai_api_key: 'nai-secret-key',
    nai_custom_api_key: 'nai-custom-secret',
    custom_api_key: 'img-custom-secret',
  }));
  upsertSetting.run('memory_engine', JSON.stringify({
    enabled: true,
    embedding_api_key: 'emb-secret-key',
    reranker_api_key: 'rerank-secret-key',
    retrieval_top_k: 12,
  }));
  upsertSetting.run('web_search', JSON.stringify({
    enabled: true,
    provider: 'tavily',
    api_keys: { deepseek: 'ds-web-secret', tavily: 'tvly-secret', exa: 'exa-secret' },
  }));

  const archived = await createBackupZip(sourceDb, 'all', ALL_PARTS, {
    includeMedia: true,
    publicRoot: sourcePublic,
  });
  assert.ok(archived);
  assert.equal(archived.warnings.length, 0);

  // Inspect ZIP archive contents directly
  const zip = await JSZip.loadAsync(archived.buffer);
  assert.ok(zip.file('manifest.json'));
  assert.ok(zip.file('avatars/alice.png'));
  assert.ok(zip.file('attachments/photo.jpg'));
  assert.ok(zip.file('generated/char-a/scene.webp'));

  const manifestText = await zip.file('manifest.json').async('string');
  // Zero plaintext secrets in manifest
  for (const secret of [
    'sk-super-secret-main',
    'nai-secret-key',
    'nai-custom-secret',
    'img-custom-secret',
    'emb-secret-key',
    'rerank-secret-key',
    'ds-web-secret',
    'tvly-secret',
    'exa-secret',
  ]) {
    assert.equal(manifestText.includes(secret), false, `manifest must not contain secret: ${secret}`);
  }

  const manifest = JSON.parse(manifestText);
  assert.equal(Object.hasOwn(manifest.settings, 'auth.min_iat'), false);
  // Cross-check against maskSettings: every masked field in exported settings must be empty
  const maskedExported = maskSettings(manifest.settings);
  assert.equal(maskedExported.api_key, '');
  assert.equal(maskedExported.image_gen.nai_api_key, '');
  assert.equal(maskedExported.image_gen.nai_custom_api_key, '');
  assert.equal(maskedExported.image_gen.custom_api_key, '');
  assert.equal(maskedExported.memory_engine.embedding_api_key, '');
  assert.equal(maskedExported.memory_engine.reranker_api_key, '');
  for (const key of Object.values(maskedExported.web_search.api_keys)) {
    assert.equal(key, '');
  }

  // Restore onto a fresh instance with its own existing local API keys
  const targetDb = createDb(t);
  const targetPublic = createTempPublicDir(t);
  const targetUpsert = targetDb.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );
  targetUpsert.run('api_key', JSON.stringify('local-existing-main-key'));
  targetUpsert.run('image_gen', JSON.stringify({
    enabled: false,
    nai_api_key: 'local-existing-nai-key',
    nai_custom_api_key: 'local-existing-nai-custom',
    custom_api_key: 'local-existing-img-custom',
  }));
  targetUpsert.run('memory_engine', JSON.stringify({
    embedding_api_key: 'local-existing-emb-key',
    reranker_api_key: 'local-existing-rerank-key',
  }));
  targetUpsert.run('web_search', JSON.stringify({
    enabled: false,
    provider: 'deepseek',
    api_keys: { deepseek: 'local-ds-key', tavily: 'local-tvly-key', exa: 'local-exa-key' },
  }));

  const restored = await unpackAndImportBackupZip(archived.buffer, () => targetDb, ALL_PARTS, '', {
    publicRoot: targetPublic,
  });
  assert.equal(restored.ok, true);
  assert.equal(restored.imported, 3);
  assert.equal(restored.groupsImported, 1);
  assert.equal(restored.settingsImported, true);
  assert.equal(restored.mediaImported, 3);

  // Verify groups and member ordering
  const groups = targetDb.prepare('SELECT id, name, sort_order FROM character_groups ORDER BY sort_order ASC').all();
  assert.equal(groups.length, 1);
  assert.equal(groups[0].name, '挚友组');
  assert.notEqual(groups[0].id, 'grp-1');
  const groupMembers = targetDb.prepare('SELECT name, avatar_url FROM characters WHERE group_id = ? ORDER BY sort_order ASC')
    .all(groups[0].id);
  assert.deepEqual(groupMembers.map(m => m.name), ['爱丽丝', '鲍勃']);

  // Verify rewritten avatar URL points to a real extracted file with identical bytes
  const aliceAvatarUrl = groupMembers[0].avatar_url;
  assert.match(aliceAvatarUrl, /^\/api\/files\/avatars\/[a-f0-9-]+\.png$/);
  assert.notEqual(aliceAvatarUrl, '/api/files/avatars/alice.png');
  const resolvedAvatar = resolveLocalAssetUrl(aliceAvatarUrl, targetPublic);
  assert.ok(resolvedAvatar);
  assert.deepEqual(fs.readFileSync(resolvedAvatar.filePath), avatarBytes);

  // Verify rewritten attachment & generated image URLs in message content and metadata
  const messages = targetDb.prepare('SELECT role, content, metadata FROM messages ORDER BY seq ASC').all();
  assert.equal(messages.length, 2);
  const meta1 = JSON.parse(messages[0].metadata);
  const attUrl = meta1.attachments[0].url;
  assert.match(attUrl, /^\/api\/files\/attachments\/[a-f0-9-]+\.jpg$/);
  assert.ok(messages[0].content.includes(attUrl));
  assert.deepEqual(fs.readFileSync(resolveLocalAssetUrl(attUrl, targetPublic).filePath), attachBytes);

  const meta2 = JSON.parse(messages[1].metadata);
  const genUrl = meta2.generatedImages[0].url;
  assert.match(genUrl, /^\/api\/files\/generated\/[a-f0-9-]+\.webp$/);
  assert.ok(messages[1].content.includes(genUrl));
  assert.deepEqual(fs.readFileSync(resolveLocalAssetUrl(genUrl, targetPublic).filePath), genBytes);

  // Verify non-secret settings were merged AND existing local API keys were preserved
  const targetSettings = loadSettings(targetDb);
  assert.equal(targetSettings.model, 'gpt-5-custom');
  assert.equal(targetSettings.temperature, 0.85);
  assert.equal(targetSettings.api_key, 'local-existing-main-key');
  assert.equal(targetSettings.image_gen.enabled, true);
  assert.equal(targetSettings.image_gen.nai_api_key, 'local-existing-nai-key');
  assert.equal(targetSettings.image_gen.nai_custom_api_key, 'local-existing-nai-custom');
  assert.equal(targetSettings.image_gen.custom_api_key, 'local-existing-img-custom');
  assert.equal(targetSettings.memory_engine.embedding_api_key, 'local-existing-emb-key');
  assert.equal(targetSettings.memory_engine.reranker_api_key, 'local-existing-rerank-key');
  assert.equal(targetSettings.web_search.provider, 'tavily');
  assert.equal(targetSettings.web_search.api_keys.deepseek, 'local-ds-key');
  assert.equal(targetSettings.web_search.api_keys.tavily, 'local-tvly-key');
  assert.equal(targetSettings.web_search.api_keys.exa, 'local-exa-key');
});

test('export skips missing local media files cleanly and records a warning in manifest.json', async (t) => {
  const db = createDb(t);
  const publicDir = createTempPublicDir(t);
  db.exec(`
    INSERT INTO characters (id, name, avatar_url) VALUES ('c1', '失踪头像', '/api/files/avatars/missing.png');
  `);

  const archived = await createBackupZip(db, { id: 'c1' }, ALL_PARTS, {
    includeMedia: true,
    publicRoot: publicDir,
  });
  assert.ok(archived);
  assert.equal(archived.warnings.length, 1);
  assert.equal(archived.warnings[0].type, 'missing_media');
  assert.equal(archived.warnings[0].path, 'avatars/missing.png');

  const zip = await JSZip.loadAsync(archived.buffer);
  const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
  assert.equal(manifest.export_warnings.length, 1);
  assert.equal(manifest.export_warnings[0].path, 'avatars/missing.png');
});

test('single-character ZIP import works both as new character (sidebar) and merge into target (editor)', async (t) => {
  const sourceDb = createDb(t);
  const sourcePublic = createTempPublicDir(t);
  fs.mkdirSync(path.join(sourcePublic, 'avatars'), { recursive: true });
  fs.writeFileSync(path.join(sourcePublic, 'avatars', 'hero.png'), Buffer.from('hero-avatar'));
  sourceDb.exec(`
    INSERT INTO characters (id, name, avatar_url, personality) VALUES ('c1', '英雄', '/api/files/avatars/hero.png', '勇敢');
    INSERT INTO conversations (id, character_id, title) VALUES ('conv-1', 'c1', '初遇');
    INSERT INTO messages (id, conversation_id, role, content, seq) VALUES ('m1', 'conv-1', 'assistant', '你好', 1);
  `);

  const archived = await createBackupZip(sourceDb, { id: 'c1' }, ALL_PARTS, { publicRoot: sourcePublic });
  assert.ok(archived);

  // 1) Sidebar Import Character (no target_character_id)
  const targetDb = createDb(t);
  const targetPublic = createTempPublicDir(t);
  const newImport = await unpackAndImportBackupZip(archived.buffer, () => targetDb, ALL_PARTS, '', {
    publicRoot: targetPublic,
  });
  assert.equal(newImport.ok, true);
  assert.equal(newImport.imported, 1);
  assert.equal(newImport.conversationsImported, 1);
  assert.equal(newImport.mediaImported, 1);
  const created = targetDb.prepare('SELECT id, name, avatar_url FROM characters').get();
  assert.equal(created.name, '英雄');
  assert.ok(fs.existsSync(resolveLocalAssetUrl(created.avatar_url, targetPublic).filePath));

  // 2) Editor Merge Import (with target_character_id)
  const mergeImport = await unpackAndImportBackupZip(archived.buffer, () => targetDb, ALL_PARTS, created.id, {
    publicRoot: targetPublic,
  });
  assert.equal(mergeImport.ok, true);
  assert.ok(mergeImport.characterDraft);
  assert.notEqual(mergeImport.characterDraft.avatar_url, '/api/files/avatars/hero.png');
  assert.ok(fs.existsSync(resolveLocalAssetUrl(mergeImport.characterDraft.avatar_url, targetPublic).filePath));
});

test('crafted ZIPs with path traversal, symlinks, excessive uncompressed bytes, or excessive entries are rejected with zero files written', async (t) => {
  const validManifest = JSON.stringify({
    version: 4,
    character: { id: 'c1', name: 'Test' },
    conversations: [],
    memories: [],
  });

  // 1) Path traversal (../)
  await t.test('rejects path traversal with 400', async (st) => {
    const db = createDb(st);
    const pub = createTempPublicDir(st);
    const zip = new JSZip();
    zip.file('manifest.json', validManifest);
    zip.file('../escaped.txt', 'pwned');
    const buf = await zip.generateAsync({ type: 'nodebuffer' });

    const res = await unpackAndImportBackupZip(buf, () => db, ALL_PARTS, '', { publicRoot: pub });
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.deepEqual(listAllFilesRecursive(pub), []);
  });

  // 2) Symlink entry
  await t.test('rejects Unix symlink entries with 400', async (st) => {
    const db = createDb(st);
    const pub = createTempPublicDir(st);
    const zip = new JSZip();
    zip.file('manifest.json', validManifest);
    zip.file('avatars/link.png', '/etc/passwd', { unixPermissions: 0o120777 });
    const buf = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });

    const res = await unpackAndImportBackupZip(buf, () => db, ALL_PARTS, '', { publicRoot: pub });
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.deepEqual(listAllFilesRecursive(pub), []);
  });

  // 3) Zip bomb / excessive uncompressed bytes
  await t.test('rejects excessive uncompressed bytes with 413 and rolls back earlier files', async (st) => {
    const db = createDb(st);
    const pub = createTempPublicDir(st);
    const zip = new JSZip();
    zip.file('manifest.json', validManifest);
    zip.file('avatars/small.png', Buffer.alloc(64, 1));
    zip.file('avatars/bomb.png', Buffer.alloc(2048, 0));
    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });

    const res = await unpackAndImportBackupZip(buf, () => db, ALL_PARTS, '', {
      publicRoot: pub,
      maxFileBytes: 1024,
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 413);
    assert.deepEqual(listAllFilesRecursive(pub), []);
  });

  // 4) Excessive entry count
  await t.test('rejects excessive entry count with 413', async (st) => {
    const db = createDb(st);
    const pub = createTempPublicDir(st);
    const zip = new JSZip();
    zip.file('manifest.json', validManifest);
    for (let i = 0; i < 6; i++) zip.file(`avatars/f${i}.png`, 'x');
    const buf = await zip.generateAsync({ type: 'nodebuffer' });

    const res = await unpackAndImportBackupZip(buf, () => db, ALL_PARTS, '', {
      publicRoot: pub,
      maxEntries: 5,
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 413);
    assert.deepEqual(listAllFilesRecursive(pub), []);
  });
});

test('SQLite failure after media extraction cleans up all newly written files atomically', async (t) => {
  const sourceDb = createDb(t);
  const sourcePublic = createTempPublicDir(t);
  fs.mkdirSync(path.join(sourcePublic, 'avatars'), { recursive: true });
  fs.writeFileSync(path.join(sourcePublic, 'avatars', 'rollback.png'), Buffer.from('rollback-me'));
  sourceDb.exec(`
    INSERT INTO characters (id, name, avatar_url) VALUES ('c1', '回滚角色', '/api/files/avatars/rollback.png');
  `);

  const archived = await createBackupZip(sourceDb, { id: 'c1' }, ALL_PARTS, { publicRoot: sourcePublic });
  assert.ok(archived);

  const failingDb = createDb(t);
  const targetPublic = createTempPublicDir(t);
  // Install a SQLite trigger that aborts character insertion to simulate DB failure after media extraction
  failingDb.exec(`
    CREATE TRIGGER abort_character_insert BEFORE INSERT ON characters
    BEGIN
      SELECT RAISE(ABORT, 'simulated sqlite failure');
    END;
  `);

  await assert.rejects(
    () => unpackAndImportBackupZip(archived.buffer, () => failingDb, ALL_PARTS, '', { publicRoot: targetPublic }),
    /simulated sqlite failure/,
  );

  // Zero orphan files should remain on disk
  assert.deepEqual(listAllFilesRecursive(targetPublic), []);
});

test('proxy CSRF allows application/zip on /api/import only and keeps multipart blocked on /api/import', async (t) => {
  const prevPassword = process.env.ACCESS_PASSWORD;
  const prevSecret = process.env.AUTH_SECRET;
  process.env.ACCESS_PASSWORD = 'test-password';
  process.env.AUTH_SECRET = 'test-secret';
  t.after(() => {
    if (prevPassword === undefined) delete process.env.ACCESS_PASSWORD;
    else process.env.ACCESS_PASSWORD = prevPassword;
    if (prevSecret === undefined) delete process.env.AUTH_SECRET;
    else process.env.AUTH_SECRET = prevSecret;
  });

  const { proxy } = require('../src/proxy.ts');

  // application/zip on /api/import passes CSRF (reaches auth -> 401, not 415)
  const zipImportRes = await proxy(new NextRequest('http://localhost/api/import', {
    method: 'POST',
    headers: { 'content-type': 'application/zip' },
  }));
  assert.equal(zipImportRes.status, 401);

  // multipart/form-data on /api/import is still blocked by CSRF -> 415
  const multipartImportRes = await proxy(new NextRequest('http://localhost/api/import', {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=---abc' },
  }));
  assert.equal(multipartImportRes.status, 415);

  // application/zip on other API routes is blocked by CSRF -> 415
  const zipSettingsRes = await proxy(new NextRequest('http://localhost/api/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/zip' },
  }));
  assert.equal(zipSettingsRes.status, 415);

  // Because /api/import is excluded from proxy matcher, verify the route handler itself
  // enforces CSRF (allowing application/zip, blocking multipart), auth (401), and x-request-id.
  const importRoute = require('../src/app/api/import/route.ts');

  const routeZipUnauth = await importRoute.POST(new NextRequest('http://localhost/api/import', {
    method: 'POST',
    headers: {
      'content-type': 'application/zip',
      'x-request-id': 'zip-route-unauth',
    },
  }));
  assert.equal(routeZipUnauth.status, 401);
  assert.equal(routeZipUnauth.headers.get('x-request-id'), 'zip-route-unauth');

  const routeMultipartBlocked = await importRoute.POST(new NextRequest('http://localhost/api/import', {
    method: 'POST',
    headers: {
      'content-type': 'multipart/form-data; boundary=---abc',
      'x-request-id': 'zip-route-415',
    },
  }));
  assert.equal(routeMultipartBlocked.status, 415);
  assert.equal(routeMultipartBlocked.headers.get('x-request-id'), 'zip-route-415');
});
