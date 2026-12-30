const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const {
  deleteUnreferencedLocalAssets,
  filterUnreferencedLocalAssetUrls,
} = require('../src/lib/local-asset-store.ts');

const {
  collectLocalAssetUrlsFromContent,
  copyLocalAssetUrl,
  deleteLocalAssetUrls,
  resolveLocalAssetUrl,
} = require(path.resolve(__dirname, '../src/lib/character-file-utils.ts'));

test('deleting local assets reports both canonical aliases only for files confirmed absent', async () => {
  const tempRoot = path.resolve(__dirname, '../.tmp-tests');
  fs.mkdirSync(tempRoot, { recursive: true });
  const workspace = fs.mkdtempSync(path.join(tempRoot, 'character-delete-files-'));
  const publicRoot = path.join(workspace, 'public');

  try {
    const existingPath = path.join(publicRoot, 'generated', 'char-a', 'existing.png');
    fs.mkdirSync(path.dirname(existingPath), { recursive: true });
    fs.writeFileSync(existingPath, 'image');

    const deletedUrls = await deleteLocalAssetUrls([
      '/api/files/generated/char-a/existing.png?cache=1',
      '/generated/char-a/existing.png#duplicate-alias',
      '/api/files/generated/char-a/missing.png',
      'https://example.com/not-local.png',
    ], publicRoot);

    assert.deepEqual(deletedUrls, [
      '/generated/char-a/existing.png',
      '/api/files/generated/char-a/existing.png',
      '/generated/char-a/missing.png',
      '/api/files/generated/char-a/missing.png',
    ]);
    assert.equal(fs.existsSync(existingPath), false);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('deleting local assets excludes files whose unlink failed', async () => {
  const tempRoot = path.resolve(__dirname, '../.tmp-tests');
  fs.mkdirSync(tempRoot, { recursive: true });
  const workspace = fs.mkdtempSync(path.join(tempRoot, 'character-delete-error-'));
  const publicRoot = path.join(workspace, 'public');
  const originalWarn = console.warn;

  try {
    fs.mkdirSync(path.join(publicRoot, 'generated', 'char-a', 'directory.png'), { recursive: true });
    console.warn = () => {};

    const deletedUrls = await deleteLocalAssetUrls([
      '/api/files/generated/char-a/directory.png',
      '/api/files/generated/char-a/missing.png',
    ], publicRoot);

    assert.deepEqual(deletedUrls, [
      '/generated/char-a/missing.png',
      '/api/files/generated/char-a/missing.png',
    ]);
  } finally {
    console.warn = originalWarn;
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('generated asset URLs accept one safe character directory and preserve the relative path', () => {
  const asset = resolveLocalAssetUrl('/api/files/generated/char_A-12/image-1.png?cache=1');

  assert.ok(asset);
  assert.equal(asset.dir, 'generated');
  assert.equal(asset.filename, 'char_A-12/image-1.png');
  assert.equal(
    asset.filePath,
    path.resolve(process.cwd(), 'public', 'generated', 'char_A-12', 'image-1.png'),
  );
});

test('targeted deletion and duplication never follow linked media directories', async t => {
  const tempRoot = path.resolve(__dirname, '../.tmp-tests');
  fs.mkdirSync(tempRoot, { recursive: true });
  const publicRoot = fs.mkdtempSync(path.join(tempRoot, 'linked-assets-'));
  t.after(() => fs.rmSync(publicRoot, { recursive: true, force: true }));
  const target = path.join(publicRoot, 'unmanaged');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep.png'), 'keep');
  fs.mkdirSync(path.join(publicRoot, 'generated'));
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(target, path.join(publicRoot, 'avatars'), linkType);
  fs.symlinkSync(target, path.join(publicRoot, 'generated', 'linked'), linkType);

  const urls = ['/avatars/keep.png', '/generated/linked/keep.png'];
  assert.deepEqual(await deleteLocalAssetUrls(urls, publicRoot), []);
  for (const url of urls) {
    await assert.rejects(
      copyLocalAssetUrl(url, new Map(), { publicRoot, generatedCharacterId: 'linked' }),
      /linked asset directory/,
    );
  }
  assert.deepEqual(fs.readdirSync(target), ['keep.png']);
});

test('local asset URL parsing rejects traversal, backslashes, and nested non-generated assets', () => {
  for (const url of [
    '/api/files/generated/../secret.png',
    '/api/files/generated/char-a\\secret.png',
    '/api/files/generated/char-a//secret.png',
    '/api/files/generated/char-a%2Fsecret.png',
    '/api/files/generated/char-a%5Csecret.png',
    '/api/files/avatars/char-a/avatar.png',
    '/api/files/attachments/char-a/file.png',
  ]) {
    assert.equal(resolveLocalAssetUrl(url), null, url);
  }
});

test('message content URL collection includes nested generated images and legacy flat assets', () => {
  const urls = collectLocalAssetUrlsFromContent([
    '![new](/api/files/generated/char-a/11111111-1111-4111-8111-111111111111.png)',
    '![old](/api/files/generated/22222222-2222-4222-8222-222222222222.webp)',
  ].join('\n'));

  assert.deepEqual([...urls], [
    '/api/files/generated/char-a/11111111-1111-4111-8111-111111111111.png',
    '/api/files/generated/22222222-2222-4222-8222-222222222222.webp',
  ]);
});

test('message content URL collection ignores local-looking paths inside external URLs', () => {
  const urls = collectLocalAssetUrlsFromContent([
    'https://cdn.example/generated/external-path.png',
    'https://example.test/view?asset=/api/files/generated/char-a/external-query.png',
    'https://example.test/view#/attachments/external-hash.txt',
    '//cdn.example/avatars/external-protocol-relative.png',
    '![nested](/api/files/generated/char-a/local-nested.png)',
    'legacy: /generated/local-flat.webp',
    'attachment: /api/files/attachments/local-file.txt',
  ].join('\n'));

  assert.deepEqual([...urls], [
    '/api/files/generated/char-a/local-nested.png',
    '/generated/local-flat.webp',
    '/api/files/attachments/local-file.txt',
  ]);
});

test('adjacent Markdown images and backtick-delimited assets stay protected after external links', () => {
  const content = [
    '[链接](www.example.org)![](/api/files/avatars/live.png)[链接](www.example.org)[附件](/attachments/file.txt)',
    '[网页](https://example.org/page?img=/generated/remote.png)![图](/generated/real.png)',
    '`www.example.org/avatars/remote.png``/attachments/live.txt`',
    'https://example.org/a(b)/avatars/remote.png`/avatars/code.png`',
  ].join('\n');
  const live = [
    '/api/files/avatars/live.png', '/attachments/file.txt', '/generated/real.png',
    '/attachments/live.txt', '/avatars/code.png',
  ];
  assert.deepEqual([...collectLocalAssetUrlsFromContent(content)], live);

  const db = new Database(':memory:');
  try {
    db.pragma('foreign_keys = ON');
    require('../src/lib/db.ts').__migrateForTests(db);
    db.prepare("INSERT INTO characters (id, name) VALUES ('character', '角色')").run();
    db.prepare("INSERT INTO conversations (id, character_id) VALUES ('conv', 'character')").run();
    db.prepare("INSERT INTO messages (id, conversation_id, role, content, seq) VALUES ('msg', 'conv', 'user', ?, 1)").run(content);
    const externalOnly = ['/avatars/remote.png', '/generated/remote.png'];
    assert.deepEqual(filterUnreferencedLocalAssetUrls(db, [...live, ...externalOnly]), externalOnly);
  } finally {
    db.close();
  }
});

test('unreferenced asset filtering scans each real table at most once for many candidates', () => {
  const executedSql = [];
  const db = new Database(':memory:', {
    verbose(sql) {
      executedSql.push(sql.replace(/\s+/g, ' ').trim());
    },
  });

  try {
    db.exec(`
      CREATE TABLE characters (avatar_url TEXT);
      CREATE TABLE messages (metadata TEXT NOT NULL, content TEXT);
      CREATE TABLE agent_messages (session_id TEXT, attachments_json TEXT);
      INSERT INTO characters VALUES (NULL);
      INSERT INTO messages VALUES ('{}', 'no local assets here');
    `);
    executedSql.length = 0;

    const candidates = Array.from(
      { length: 40 },
      (_, index) => `/api/files/generated/char-a/orphan-${index}.png`,
    );
    const orphans = filterUnreferencedLocalAssetUrls(db, candidates);

    assert.deepEqual(orphans, candidates);
    assert.equal(
      executedSql.filter(sql => /^SELECT .* FROM messages\b/i.test(sql)).length,
      1,
      executedSql.join('\n'),
    );
    assert.equal(
      executedSql.filter(sql => /^SELECT .* FROM characters\b/i.test(sql)).length,
      1,
      executedSql.join('\n'),
    );
    assert.equal(
      executedSql.filter(sql => /^SELECT .* FROM agent_messages\b/i.test(sql)).length,
      1,
      executedSql.join('\n'),
    );
    assert.equal(executedSql.length, 3, executedSql.join('\n'));
  } finally {
    db.close();
  }
});

test('unreferenced asset filtering compares aliases and query variants by asset identity', () => {
  const executedSql = [];
  const db = new Database(':memory:', {
    verbose(sql) {
      executedSql.push(sql.replace(/\s+/g, ' ').trim());
    },
  });

  try {
    db.exec(`
      CREATE TABLE characters (avatar_url TEXT);
      CREATE TABLE messages (metadata TEXT NOT NULL, content TEXT);
      CREATE TABLE agent_messages (session_id TEXT, attachments_json TEXT);
    `);
    db.prepare('INSERT INTO characters VALUES (?)').run('/avatars/shared.png?size=large');
    db.prepare('INSERT INTO messages VALUES (?, ?)').run(
      JSON.stringify({
        generatedImages: [{ url: '/generated/char-a/shared.png?version=2' }],
      }),
      '/api/files/attachments/shared.txt#preview',
    );
    executedSql.length = 0;

    const orphans = filterUnreferencedLocalAssetUrls(db, [
      '/api/files/avatars/shared.png#candidate',
      '/api/files/generated/char-a/shared.png?candidate=1',
      '/attachments/shared.txt?download=1',
      '/generated/char-a/orphan.png?first=1',
      '/api/files/generated/char-a/orphan.png#duplicate-alias',
    ]);

    assert.deepEqual(orphans, ['/generated/char-a/orphan.png?first=1']);
    assert.equal(
      executedSql.filter(sql => /^SELECT .* FROM messages\b/i.test(sql)).length,
      1,
      executedSql.join('\n'),
    );
    assert.equal(
      executedSql.filter(sql => /^SELECT .* FROM characters\b/i.test(sql)).length,
      1,
      executedSql.join('\n'),
    );
  } finally {
    db.close();
  }
});

test('unreferenced asset filtering stops before scanning messages when avatars satisfy all candidates', () => {
  const executedSql = [];
  const db = new Database(':memory:', {
    verbose(sql) {
      executedSql.push(sql.replace(/\s+/g, ' ').trim());
    },
  });

  try {
    db.exec(`
      CREATE TABLE characters (avatar_url TEXT);
      CREATE TABLE messages (metadata TEXT NOT NULL, content TEXT);
      CREATE TABLE agent_messages (session_id TEXT, attachments_json TEXT);
      INSERT INTO characters VALUES ('/avatars/shared.png');
      INSERT INTO messages VALUES ('{}', 'unused');
    `);
    executedSql.length = 0;

    assert.deepEqual(
      filterUnreferencedLocalAssetUrls(db, ['/api/files/avatars/shared.png?cache=1']),
      [],
    );
    assert.equal(
      executedSql.filter(sql => /\bFROM messages\b/i.test(sql)).length,
      0,
      executedSql.join('\n'),
    );
  } finally {
    db.close();
  }
});

test('copying a generated asset can target the duplicated character directory', async () => {
  const tempRoot = path.resolve(__dirname, '../.tmp-tests');
  fs.mkdirSync(tempRoot, { recursive: true });
  const workspace = fs.mkdtempSync(path.join(tempRoot, 'character-files-'));
  const publicRoot = path.join(workspace, 'public');

  try {
    const source = path.join(publicRoot, 'generated', 'source.png');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, 'image');

    const copiedUrl = await copyLocalAssetUrl(
      '/api/files/generated/source.png',
      new Map(),
      { publicRoot, generatedCharacterId: 'char-copy' },
    );

    assert.match(copiedUrl, /^\/api\/files\/generated\/char-copy\/[a-f0-9-]{12}\.png$/);
    const copied = resolveLocalAssetUrl(copiedUrl, publicRoot);
    assert.ok(copied);
    assert.equal(fs.readFileSync(copied.filePath, 'utf8'), 'image');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('unreferenced asset filtering handles escaped JSON slashes, underscores, percent signs, cross-directory names, and external URLs', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE characters (avatar_url TEXT);
      CREATE TABLE messages (metadata TEXT NOT NULL, content TEXT);
      CREATE TABLE agent_messages (session_id TEXT, attachments_json TEXT);
    `);

    // JSON-escaped slashes (\/) inside metadata versions
    db.prepare('INSERT INTO messages VALUES (?, ?)').run(
      JSON.stringify({
        versions: [
          {
            content: 'history /api/files/generated/char-1/escaped-slash.png',
            attachments: [{ url: '/api/files/attachments/percent_100%25_file.png' }],
          },
        ],
      }).replaceAll('/', '\\/'),
      'https://cdn.example/generated/char-1/external-only.png',
    );
    // Literal underscore/percent in agent_messages and non-matching wildcard lookalike
    db.prepare('INSERT INTO agent_messages VALUES (?, ?)').run(
      'sess-1',
      JSON.stringify([{ type: 'image', url: '/api/files/attachments/agent_50%25_keep.png' }]),
    );
    db.prepare('INSERT INTO messages VALUES (?, ?)').run(
      JSON.stringify({ generatedImages: [{ url: '/api/files/generated/char-1/shared-leaf.png' }] }),
      '/api/files/attachments/agentX5025Xkeep.png',
    );

    const orphans = filterUnreferencedLocalAssetUrls(db, [
      '/api/files/generated/char-1/escaped-slash.png',
      '/api/files/attachments/percent_100%25_file.png',
      '/api/files/attachments/agent_50%25_keep.png',
      '/api/files/generated/char-1/shared-leaf.png',
      // Same leaf filename in a different directory must NOT be protected
      '/api/files/avatars/shared-leaf.png',
      // Only referenced inside an external URL must NOT be protected
      '/api/files/generated/char-1/external-only.png',
      // Unreferenced underscore/percent filename must NOT be protected by wildcard-like lookalikes
      '/api/files/attachments/agent_50%_orphan.png',
    ]);

    assert.deepEqual(orphans, [
      '/api/files/avatars/shared-leaf.png',
      '/api/files/generated/char-1/external-only.png',
      '/api/files/attachments/agent_50%_orphan.png',
    ]);
  } finally {
    db.close();
  }
});

test('unreferenced asset filtering executes a filtered WHERE query with instr on messages', () => {
  const executedSql = [];
  const db = new Database(':memory:', {
    verbose(sql) {
      executedSql.push(sql.replace(/\s+/g, ' ').trim());
    },
  });

  try {
    db.exec(`
      CREATE TABLE characters (avatar_url TEXT);
      CREATE TABLE messages (metadata TEXT NOT NULL, content TEXT);
      CREATE TABLE agent_messages (session_id TEXT, attachments_json TEXT);
      INSERT INTO messages VALUES ('{}', 'ordinary text');
    `);
    executedSql.length = 0;

    const orphans = filterUnreferencedLocalAssetUrls(db, ['/api/files/generated/char-1/orphan.png']);
    assert.deepEqual(orphans, ['/api/files/generated/char-1/orphan.png']);

    const messageQueries = executedSql.filter(sql => /^SELECT .* FROM messages\b/i.test(sql));
    assert.equal(messageQueries.length, 1, executedSql.join('\n'));
    assert.match(messageQueries[0], /\bWHERE\b/i, messageQueries[0]);
    assert.match(messageQueries[0], /\binstr\s*\(/i, messageQueries[0]);
  } finally {
    db.close();
  }
});

test('unreferenced asset filtering falls back to a single filtered query per table above SQL bind limits', () => {
  const executedSql = [];
  const db = new Database(':memory:', {
    verbose(sql) {
      executedSql.push(sql.replace(/\s+/g, ' ').trim());
    },
  });

  try {
    db.exec(`
      CREATE TABLE characters (avatar_url TEXT);
      CREATE TABLE messages (metadata TEXT NOT NULL, content TEXT);
      CREATE TABLE agent_messages (session_id TEXT, attachments_json TEXT);
    `);
    db.prepare('INSERT INTO messages VALUES (?, ?)').run(
      JSON.stringify({ generatedImages: [{ url: '/api/files/generated/char-a/item-510.png' }] }),
      'ordinary message',
    );
    executedSql.length = 0;

    const candidates = Array.from(
      { length: 520 },
      (_, index) => `/api/files/generated/char-a/item-${index}.png`,
    );
    const orphans = filterUnreferencedLocalAssetUrls(db, candidates);

    assert.equal(orphans.length, 519);
    assert.equal(orphans.includes('/api/files/generated/char-a/item-510.png'), false);
    const messageQueries = executedSql.filter(sql => /^SELECT .* FROM messages\b/i.test(sql));
    assert.equal(messageQueries.length, 1, executedSql.join('\n'));
    assert.match(messageQueries[0], /\bWHERE\b/i, messageQueries[0]);
    assert.equal(executedSql.length, 3, executedSql.join('\n'));
  } finally {
    db.close();
  }
});

test('deleteUnreferencedLocalAssets re-checks only candidate rows with filtered SQL on concurrent writes', async t => {
  const tempRoot = path.resolve(__dirname, '../.tmp-tests');
  fs.mkdirSync(tempRoot, { recursive: true });
  const workspace = fs.mkdtempSync(path.join(tempRoot, 'watch-new-refs-'));
  const publicRoot = path.join(workspace, 'public');
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));

  const keepPath = path.join(publicRoot, 'generated', 'char-1', 'keep.png');
  const removePath = path.join(publicRoot, 'generated', 'char-1', 'remove.png');
  fs.mkdirSync(path.dirname(keepPath), { recursive: true });
  fs.writeFileSync(keepPath, 'keep');
  fs.writeFileSync(removePath, 'remove');

  const executedSql = [];
  const db = new Database(':memory:', {
    verbose(sql) {
      executedSql.push(sql.replace(/\s+/g, ' ').trim());
    },
  });
  t.after(() => db.close());

  db.exec(`
    CREATE TABLE characters (avatar_url TEXT);
    CREATE TABLE messages (metadata TEXT NOT NULL, content TEXT);
    CREATE TABLE agent_messages (session_id TEXT, attachments_json TEXT);
    INSERT INTO messages VALUES ('{}', 'unrelated message');
  `);
  executedSql.length = 0;

  const pending = deleteUnreferencedLocalAssets(
    db,
    ['/api/files/generated/char-1/keep.png', '/api/files/generated/char-1/remove.png'],
    publicRoot,
  );

  // Concurrent write occurs while async file checks are pending
  db.prepare('INSERT INTO messages VALUES (?, ?)').run(
    JSON.stringify({ generatedImages: [{ url: '/api/files/generated/char-1/keep.png' }] }),
    'newly referenced',
  );

  const deleted = await pending;
  assert.equal(fs.existsSync(keepPath), true);
  assert.equal(fs.existsSync(removePath), false);
  assert.deepEqual(deleted.sort(), [
    '/api/files/generated/char-1/remove.png',
    '/generated/char-1/remove.png',
  ]);

  const messageSelects = executedSql.filter(sql => /^SELECT .* FROM messages\b/i.test(sql));
  // Initial filterUnreferencedLocalAssetUrls + 1 concurrent re-check
  assert.equal(messageSelects.length, 2, executedSql.join('\n'));
  for (const sql of messageSelects) {
    assert.match(sql, /\bWHERE\b/i, sql);
    assert.match(sql, /\binstr\s*\(/i, sql);
  }
});
