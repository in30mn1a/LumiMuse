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

const { parseStoredAttachments } = require(path.resolve(__dirname, '../src/lib/attachment-payload.ts'));
const { collectMessageLocalAssetUrls } = require('../src/lib/local-asset-store.ts');

// 与 master 的全表扫描口径完全一致的参照实现，用来判定 SQL 预筛是否会漏判引用。
function fullScanUnreferenced(db, candidates) {
  const remaining = new Map();
  for (const url of candidates) {
    const asset = resolveLocalAssetUrl(url);
    const identity = asset && `${asset.dir}/${asset.filename}`;
    if (identity && !remaining.has(identity)) remaining.set(identity, url);
  }
  if (remaining.size === 0) return [];

  const mark = url => {
    const asset = resolveLocalAssetUrl(url);
    if (asset) remaining.delete(`${asset.dir}/${asset.filename}`);
  };
  for (const { avatar_url } of db.prepare('SELECT avatar_url FROM characters').iterate()) {
    if (avatar_url) mark(avatar_url);
  }
  for (const message of db.prepare('SELECT metadata, content FROM messages').iterate()) {
    for (const url of collectMessageLocalAssetUrls(message)) mark(url);
    const raw = typeof message.metadata === 'string' ? message.metadata : JSON.stringify(message.metadata);
    if (raw) {
      for (const url of collectLocalAssetUrlsFromContent(raw)) mark(url);
    }
  }
  for (const row of db.prepare('SELECT attachments_json FROM agent_messages WHERE attachments_json IS NOT NULL').iterate()) {
    for (const attachment of parseStoredAttachments(row.attachments_json)) {
      if (attachment.type === 'image' && attachment.url) mark(attachment.url);
    }
  }
  return [...remaining.values()];
}

function createAssetTables(db) {
  db.exec(`
    CREATE TABLE characters (avatar_url TEXT);
    CREATE TABLE messages (metadata TEXT NOT NULL, content TEXT);
    CREATE TABLE agent_messages (session_id TEXT, attachments_json TEXT);
  `);
}

test('SQL prefilter still protects non-ASCII and quote-containing filenames inside JSON strings', () => {
  const db = new Database(':memory:');
  try {
    createAssetTables(db);
    const unicodeName = '图片-记忆-01.png';
    const unicodeUrl = `/api/files/generated/char-1/${unicodeName}`;
    // 显式转义为非 ASCII 的 \uXXXX 序列，模拟 JSON 文本里中文被转义的历史/外部写入
    const unicodeEscapedJson = JSON.stringify({ generatedImages: [{ url: unicodeUrl }] })
      .replace(/[^\x00-\x7F]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
    assert.ok(unicodeEscapedJson.includes('\\u56fe'), unicodeEscapedJson);

    const quoteName = 'say"hi".png';
    const quoteUrl = `/api/files/attachments/${quoteName}`;
    const quoteEscapedJson = JSON.stringify({ attachments: [{ url: quoteUrl }] });
    assert.ok(quoteEscapedJson.includes('\\"'), quoteEscapedJson);

    db.prepare('INSERT INTO characters VALUES (?)').run(`/api/files/avatars/${quoteName}`);
    db.prepare('INSERT INTO messages VALUES (?, ?)').run(unicodeEscapedJson, '普通对话');
    db.prepare('INSERT INTO messages VALUES (?, ?)').run(quoteEscapedJson, '正文无路径');
    db.prepare('INSERT INTO agent_messages VALUES (?, ?)').run(
      'sess-quote',
      JSON.stringify([{ type: 'image', url: `/api/files/attachments/agent"say.png` }]),
    );

    const candidates = [
      unicodeUrl,
      `/generated/char-1/${unicodeName}`,
      quoteUrl,
      `/api/files/avatars/${quoteName}`,
      '/api/files/attachments/agent"say.png',
      '/api/files/generated/char-1/truly-orphan.png',
      '/api/files/attachments/truly-orphan-图.png',
    ];
    const actual = filterUnreferencedLocalAssetUrls(db, candidates);
    assert.deepEqual(actual, fullScanUnreferenced(db, candidates));
    assert.deepEqual(actual, [
      '/api/files/generated/char-1/truly-orphan.png',
      '/api/files/attachments/truly-orphan-图.png',
    ]);
  } finally {
    db.close();
  }
});

test('SQL prefilter matches full-table scan across 1, 4, 5, 100, and 500 candidates (safe and special filenames)', () => {
  const db = new Database(':memory:');
  try {
    createAssetTables(db);
    const dirs = ['avatars', 'attachments', 'generated'];
    const makePool = () => Array.from({ length: 600 }, (_, i) => {
      const dir = dirs[i % dirs.length];
      const name = i % 7 === 0
        ? `图片${i}"特殊.png`
        : `asset-${i % 50}_${(i * 13) % 17}.png`;
      const sub = dir === 'generated' ? `char-${i % 5}/` : '';
      return `/api/files/${dir}/${sub}${name}`;
    });
    const pool = makePool();

    // 用一部分非候选 URL 填库（含转义与非转义形式、正文 URL、头像与 Agent 附件），制造噪声行
    for (let i = 0; i < 80; i++) {
      const poolUrl = pool[(i * 11 + 3) % pool.length];
      const parsed = resolveLocalAssetUrl(poolUrl);
      const rawUrl = `/${parsed.dir}/${parsed.filename}`;
      const meta = i % 3 === 0
        ? JSON.stringify({ versions: [{ attachments: [{ url: rawUrl }] }] })
        : JSON.stringify({ note: '无关', custom: rawUrl }).replace(/[^\x00-\x7F]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
      const content = i % 4 === 0 ? `看图 ${rawUrl}?v=2` : `第 ${i} 条普通消息`;
      db.prepare('INSERT INTO messages VALUES (?, ?)').run(meta, content);
      if (i % 10 === 0) {
        db.prepare('INSERT INTO characters VALUES (?)').run(rawUrl);
      }
      if (i % 15 === 0) {
        db.prepare('INSERT INTO agent_messages VALUES (?, ?)').run('s1', JSON.stringify([{ type: 'image', url: rawUrl }]));
      }
    }

    for (const n of [1, 4, 5, 100, 500]) {
      const candidates = pool.slice(0, n);
      const expected = fullScanUnreferenced(db, candidates);
      assert.deepEqual(filterUnreferencedLocalAssetUrls(db, candidates), expected, `candidate count ${n}`);

      // 打乱候选顺序并混入重复项、别名路径，仍应与全表扫描一致
      const shuffled = [...candidates].reverse().flatMap(u => [u.replace('/api/files/', '/'), u]);
      assert.deepEqual(filterUnreferencedLocalAssetUrls(db, shuffled), fullScanUnreferenced(db, shuffled), `shuffled ${n}`);
    }
  } finally {
    db.close();
  }
});
