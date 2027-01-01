const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const originalLoad = Module._load;

function requireFreshWithMocks(modulePath, mocks = {}) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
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

function createMigratedMemoryDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  const { __migrateForTests } = require(path.resolve(__dirname, '../src/lib/db.ts'));
  __migrateForTests(db);
  return db;
}

function loadImagesRoute(db, { onDeleteAssets } = {}) {
  return requireFreshWithMocks(path.resolve(__dirname, '../src/app/api/characters/[id]/images/route.ts'), {
    'next/server': {
      NextResponse: {
        json(body, init = {}) {
          return { status: init.status ?? 200, json: async () => body };
        },
      },
    },
    '@/lib/db': { getDb: () => db },
    '@/lib/local-asset-store': {
      async deleteUnreferencedLocalAssets(receivedDb, urls) {
        assert.equal(receivedDb, db);
        const list = [...urls];
        if (onDeleteAssets) return onDeleteAssets(list);
        return list;
      },
    },
  });
}

const {
  collectUniqueGeneratedImageItems,
  sanitizeGeneratedImages,
  removeGeneratedImageReferences,
} = require(path.resolve(__dirname, '../src/lib/generated-image-assets.ts'));

test('collectUniqueGeneratedImageItems groups copied conversation images by URL', () => {
  const images = collectUniqueGeneratedImageItems([
    {
      messageId: 'msg-original',
      conversationId: 'conv-original',
      conversationTitle: 'Original',
      createdAt: '2026-05-31T10:00:00.000Z',
      metadata: JSON.stringify({
        generatedImages: [
          {
            id: 'img-old',
            url: '/api/files/generated/shared.png',
            prompt: 'shared prompt',
          },
        ],
      }),
    },
    {
      messageId: 'msg-copy',
      conversationId: 'conv-copy',
      conversationTitle: 'Copy',
      createdAt: '2026-05-31T11:00:00.000Z',
      metadata: JSON.stringify({
        generatedImages: [
          {
            id: 'img-old',
            url: '/api/files/generated/shared.png',
            prompt: 'shared prompt',
          },
          {
            id: 'img-new',
            url: '/api/files/generated/copy-only.png',
            prompt: 'copy only prompt',
          },
        ],
      }),
    },
  ]);

  assert.equal(images.length, 2);

  const shared = images.find(image => image.url === '/api/files/generated/shared.png');
  assert.ok(shared);
  assert.equal(shared.referenceCount, 2);
  assert.deepEqual(
    shared.references.map(reference => reference.messageId).sort(),
    ['msg-copy', 'msg-original'],
  );

  const copyOnly = images.find(image => image.url === '/api/files/generated/copy-only.png');
  assert.ok(copyOnly);
  assert.equal(copyOnly.referenceCount, 1);
  assert.equal(copyOnly.references[0].conversationId, 'conv-copy');
});

test('removeGeneratedImageReferences removes all selected URL references from one message', () => {
  const result = removeGeneratedImageReferences(
    {
      generatedImages: [
        {
          id: 'img-shared',
          url: '/api/files/generated/shared.png',
          prompt: 'shared prompt',
          versions: [
            {
              id: 'v-shared',
              url: '/api/files/generated/shared.png',
              prompt: 'shared prompt',
            },
            {
              id: 'v-copy-only',
              url: '/api/files/generated/copy-only.png',
              prompt: 'copy only prompt',
            },
          ],
          activeVersion: 0,
        },
      ],
    },
    { urls: new Set(['/api/files/generated/shared.png']) },
  );

  assert.equal(result.changed, true);
  assert.deepEqual(result.removedUrls, ['/api/files/generated/shared.png']);
  assert.deepEqual(result.metadata.generatedImages, [
    {
      id: 'img-shared',
      url: '/api/files/generated/copy-only.png',
      prompt: 'copy only prompt',
      versions: [
        {
          id: 'v-copy-only',
          url: '/api/files/generated/copy-only.png',
          prompt: 'copy only prompt',
        },
      ],
      activeVersion: 0,
    },
  ]);
});

test('sanitizeGeneratedImages ignores non-array values and malformed entries', () => {
  assert.deepEqual(sanitizeGeneratedImages({}), []);
  assert.deepEqual(sanitizeGeneratedImages('bad'), []);
  assert.deepEqual(sanitizeGeneratedImages([
    null,
    'bad',
    { id: 123, prompt: 'bad id', url: '/api/files/generated/bad-id.png' },
    { id: 'bad-prompt', prompt: 123, url: '/api/files/generated/bad-prompt.png' },
    {
      id: 'ready',
      prompt: 'ready prompt',
      url: '/api/files/generated/ready.png',
      status: 'ready',
      error: 123,
      versions: [
        { id: 'v-ready', url: '/api/files/generated/ready.png', prompt: 'ready prompt' },
        { id: 'v-bad', url: 123, prompt: 'bad version' },
      ],
      activeVersion: 0,
    },
    {
      id: 'pending',
      prompt: 'pending prompt',
      status: 'pending_image',
    },
    {
      id: 'failed',
      prompt: 'failed prompt',
      status: 'failed',
      error: 'boom',
      activeVersion: 'bad',
    },
  ]), [
    {
      id: 'ready',
      prompt: 'ready prompt',
      url: '/api/files/generated/ready.png',
      status: 'ready',
      versions: [
        { id: 'v-ready', url: '/api/files/generated/ready.png', prompt: 'ready prompt' },
      ],
      activeVersion: 0,
    },
    {
      id: 'pending',
      prompt: 'pending prompt',
      status: 'pending_image',
    },
    {
      id: 'failed',
      prompt: 'failed prompt',
      status: 'failed',
      error: 'boom',
    },
  ]);
});

test('collectUniqueGeneratedImageItems skips malformed generatedImages metadata', () => {
  const images = collectUniqueGeneratedImageItems([
    {
      messageId: 'msg-object',
      conversationId: 'conv',
      conversationTitle: 'Bad object',
      createdAt: '2026-06-07T10:00:00.000Z',
      metadata: { generatedImages: {} },
    },
    {
      messageId: 'msg-string',
      conversationId: 'conv',
      conversationTitle: 'Bad string',
      createdAt: '2026-06-07T10:01:00.000Z',
      metadata: { generatedImages: 'bad' },
    },
    {
      messageId: 'msg-mixed',
      conversationId: 'conv',
      conversationTitle: 'Mixed',
      createdAt: '2026-06-07T10:02:00.000Z',
      metadata: {
        generatedImages: [
          null,
          { id: 'bad', prompt: 123, url: '/api/files/generated/bad.png' },
          { id: 'ok', prompt: 'ok prompt', url: '/api/files/generated/ok.png' },
        ],
      },
    },
  ]);

  assert.deepEqual(images.map(image => image.url), ['/api/files/generated/ok.png']);
  assert.equal(images[0].prompt, 'ok prompt');
});

test('removeGeneratedImageReferences skips malformed generatedImages metadata', () => {
  assert.deepEqual(
    removeGeneratedImageReferences(
      { generatedImages: {} },
      { urls: new Set(['/api/files/generated/ok.png']) },
    ),
    {
      metadata: { generatedImages: {} },
      removedUrls: [],
      changed: false,
    },
  );

  const result = removeGeneratedImageReferences(
    {
      generatedImages: [
        'bad',
        { id: 'bad-version', prompt: 'bad version', versions: [{ id: 'v-bad', url: 123, prompt: 'bad' }] },
        { id: 'ok', prompt: 'ok prompt', url: '/api/files/generated/ok.png' },
      ],
    },
    { urls: new Set(['/api/files/generated/ok.png']) },
  );

  assert.equal(result.changed, true);
  assert.deepEqual(result.removedUrls, ['/api/files/generated/ok.png']);
  assert.deepEqual(result.metadata, {});
});

test('removeGeneratedImageReferences clears inlineImagePrompt when last image is removed', () => {
  const result = removeGeneratedImageReferences(
    {
      inlineImagePrompt: '1girl, blue eyes, leftover prompt',
      generatedImages: [
        {
          id: 'img-only',
          url: '/api/files/generated/only.png',
          prompt: 'only prompt',
        },
      ],
    },
    { urls: new Set(['/api/files/generated/only.png']) },
  );

  assert.equal(result.changed, true);
  assert.deepEqual(result.removedUrls, ['/api/files/generated/only.png']);
  assert.equal(result.metadata.generatedImages, undefined);
  assert.equal(result.metadata.inlineImagePrompt, undefined);
});

test('collectUniqueGeneratedImageItems skips JSON.parse when string metadata lacks "generatedImages"', () => {
  const originalJsonParse = JSON.parse;
  let parseCount = 0;
  JSON.parse = function countedParse(...args) {
    parseCount += 1;
    return originalJsonParse.apply(this, args);
  };

  try {
    const images = collectUniqueGeneratedImageItems([
      {
        messageId: 'msg-plain-1',
        conversationId: 'conv-1',
        conversationTitle: 'Plain',
        createdAt: '2026-06-08T10:00:00.000Z',
        metadata: JSON.stringify({ model: 'gpt-4', usage: { tokens: 1234 }, note: 'x'.repeat(4096) }),
      },
      {
        messageId: 'msg-malformed-no-key',
        conversationId: 'conv-1',
        conversationTitle: 'Malformed without key',
        createdAt: '2026-06-08T10:01:00.000Z',
        metadata: '{not valid json',
      },
      {
        messageId: 'msg-empty-array',
        conversationId: 'conv-1',
        conversationTitle: 'Empty array',
        createdAt: '2026-06-08T10:02:00.000Z',
        metadata: JSON.stringify({ generatedImages: [] }),
      },
      {
        messageId: 'msg-false-positive',
        conversationId: 'conv-1',
        conversationTitle: 'False positive nested key',
        createdAt: '2026-06-08T10:03:00.000Z',
        metadata: JSON.stringify({ nested: { generatedImages: 'not-an-array' } }),
      },
      {
        messageId: 'msg-malformed-with-key',
        conversationId: 'conv-1',
        conversationTitle: 'Malformed with key',
        createdAt: '2026-06-08T10:04:00.000Z',
        metadata: '{"generatedImages": [broken',
      },
      {
        messageId: 'msg-valid',
        conversationId: 'conv-1',
        conversationTitle: 'Valid',
        createdAt: '2026-06-08T10:05:00.000Z',
        metadata: JSON.stringify({
          generatedImages: [
            { id: 'img-1', url: '/api/files/generated/valid.png', prompt: 'valid prompt' },
          ],
        }),
      },
    ]);

    assert.equal(parseCount, 4);
    assert.deepEqual(images.map(image => image.url), ['/api/files/generated/valid.png']);
  } finally {
    JSON.parse = originalJsonParse;
  }
});

test('SQLite EXPLAIN QUERY PLAN uses idx_messages_generated_images for GET and DELETE image queries', () => {
  const db = createMigratedMemoryDb();
  try {
    const indexes = db.prepare('PRAGMA index_list(messages)').all();
    assert.ok(
      indexes.some(index => index.name === 'idx_messages_generated_images'),
      'expected idx_messages_generated_images partial index to exist on messages',
    );

    const getPlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT
        messages.id AS messageId,
        messages.created_at AS createdAt,
        messages.metadata AS metadata,
        conversations.id AS conversationId,
        conversations.title AS conversationTitle
      FROM messages
      INNER JOIN conversations ON conversations.id = messages.conversation_id
      WHERE conversations.character_id = ?
        AND messages.role = 'assistant'
        AND messages.metadata LIKE '%"generatedImages"%'
      ORDER BY messages.created_at DESC, messages.seq DESC
    `).all('char-plan');

    assert.ok(
      getPlan.some(row => String(row.detail).includes('idx_messages_generated_images')),
      `expected GET query plan to use idx_messages_generated_images, got: ${JSON.stringify(getPlan)}`,
    );

    const deletePlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT messages.id, messages.metadata
      FROM messages
      INNER JOIN conversations ON conversations.id = messages.conversation_id
      WHERE conversations.character_id = ?
        AND messages.role = 'assistant'
        AND messages.metadata LIKE '%"generatedImages"%'
    `).all('char-plan');

    assert.ok(
      deletePlan.some(row => String(row.detail).includes('idx_messages_generated_images')),
      `expected DELETE query plan to use idx_messages_generated_images, got: ${JSON.stringify(deletePlan)}`,
    );
  } finally {
    db.close();
  }
});

test('GET and DELETE /api/characters/[id]/images preserve results with large non-image metadata and malformed JSON', async () => {
  const db = createMigratedMemoryDb();
  try {
    const now = '2026-06-10T10:00:00.000Z';
    db.prepare(`
      INSERT INTO characters (id, name, created_at, updated_at)
      VALUES (?, ?, ?, ?)
    `).run('char-1', 'Alice', now, now);
    db.prepare(`
      INSERT INTO conversations (id, character_id, title, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)
    `).run(
      'conv-1', 'char-1', 'First Chat', now, now,
      'conv-2', 'char-1', 'Second Chat', now, now,
    );

    const insertMessage = db.prepare(`
      INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const largeMetadata = JSON.stringify({ model: 'gpt-4', payload: 'x'.repeat(8192) });
    insertMessage.run('msg-large', 'conv-1', 'assistant', 'hello', 10, '2026-06-10T10:00:01.000Z', 1, largeMetadata);
    insertMessage.run('msg-bad-json-1', 'conv-1', 'assistant', 'bad 1', 10, '2026-06-10T10:00:02.000Z', 2, '{broken json');
    insertMessage.run('msg-bad-json-2', 'conv-1', 'assistant', 'bad 2', 10, '2026-06-10T10:00:03.000Z', 3, '{"generatedImages": [broken');
    insertMessage.run('msg-empty-imgs', 'conv-1', 'assistant', 'empty', 10, '2026-06-10T10:00:04.000Z', 4, JSON.stringify({ generatedImages: [] }));
    insertMessage.run('msg-false-pos', 'conv-1', 'assistant', 'fp', 10, '2026-06-10T10:00:05.000Z', 5, JSON.stringify({ note: 'saw "generatedImages" here' }));
    insertMessage.run('msg-user-img', 'conv-1', 'user', 'user', 10, '2026-06-10T10:00:06.000Z', 6, JSON.stringify({
      generatedImages: [{ id: 'img-user', url: '/api/files/generated/user.png', prompt: 'user prompt' }],
    }));

    // Same timestamp, different seq to verify created_at DESC, seq DESC ordering
    insertMessage.run('msg-img-a', 'conv-1', 'assistant', 'img a', 10, '2026-06-10T10:01:00.000Z', 10, JSON.stringify({
      generatedImages: [
        { id: 'img-shared', url: '/api/files/generated/shared.png', prompt: 'shared prompt' },
        { id: 'img-a', url: '/api/files/generated/a.png', prompt: 'prompt a' },
      ],
    }));
    insertMessage.run('msg-img-b', 'conv-2', 'assistant', 'img b', 10, '2026-06-10T10:01:00.000Z', 20, JSON.stringify({
      generatedImages: [
        { id: 'img-b', url: '/api/files/generated/b.png', prompt: 'prompt b' },
        { id: 'img-shared-2', url: '/api/files/generated/shared.png', prompt: 'shared prompt' },
      ],
    }));

    const deletedAssetCalls = [];
    const route = loadImagesRoute(db, {
      onDeleteAssets: (urls) => {
        deletedAssetCalls.push(urls);
        return urls;
      },
    });

    const getRes = await route.GET({}, { params: Promise.resolve({ id: 'char-1' }) });
    assert.equal(getRes.status, 200);
    const { items } = await getRes.json();
    assert.deepEqual(items.map(item => item.url), [
      '/api/files/generated/b.png',
      '/api/files/generated/shared.png',
      '/api/files/generated/a.png',
    ]);
    assert.equal(items[1].referenceCount, 2);

    const deleteReq = new Request('http://localhost/api/characters/char-1/images', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ url: '/api/files/generated/shared.png' }] }),
    });
    const deleteRes = await route.DELETE(deleteReq, { params: Promise.resolve({ id: 'char-1' }) });
    assert.equal(deleteRes.status, 200);
    assert.deepEqual(await deleteRes.json(), {
      ok: true,
      deletedCount: 2,
      deletedUrls: ['/api/files/generated/shared.png'],
    });
    assert.deepEqual(deletedAssetCalls, [['/api/files/generated/shared.png']]);

    const afterGetRes = await route.GET({}, { params: Promise.resolve({ id: 'char-1' }) });
    const { items: afterItems } = await afterGetRes.json();
    assert.deepEqual(afterItems.map(item => item.url), [
      '/api/files/generated/b.png',
      '/api/files/generated/a.png',
    ]);

    // Malformed JSON and non-image rows remain untouched
    const badRow = db.prepare('SELECT metadata FROM messages WHERE id = ?').get('msg-bad-json-2');
    assert.equal(badRow.metadata, '{"generatedImages": [broken');
  } finally {
    db.close();
  }
});

test('GET /api/characters/[id]/images scales with image count across 2,000 assistant messages', async () => {
  const db = createMigratedMemoryDb();
  try {
    const now = '2026-06-11T00:00:00.000Z';
    db.prepare(`
      INSERT INTO characters (id, name, created_at, updated_at)
      VALUES (?, ?, ?, ?)
    `).run('char-bench', 'Bench', now, now);
    db.prepare(`
      INSERT INTO conversations (id, character_id, title, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run('conv-bench', 'char-bench', 'Long Chat', now, now);

    const insertMessage = db.prepare(`
      INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
      VALUES (?, ?, 'assistant', ?, 100, ?, ?, ?)
    `);

    const nonImageMeta = JSON.stringify({
      model: 'claude-3-7-sonnet',
      usage: { promptTokens: 2048, completionTokens: 512 },
      reasoning: 'r'.repeat(4096),
    });

    const seed = db.transaction(() => {
      for (let i = 1; i <= 2000; i += 1) {
        const createdAt = new Date(Date.UTC(2026, 5, 11, 0, 0, i)).toISOString();
        const hasImage = i % 200 === 0; // 10 images across 2,000 messages
        const metadata = hasImage
          ? JSON.stringify({
              generatedImages: [
                {
                  id: `img-${i}`,
                  url: `/api/files/generated/bench-${i}.png`,
                  prompt: `prompt ${i}`,
                },
              ],
            })
          : nonImageMeta;
        insertMessage.run(`msg-${i}`, 'conv-bench', `message ${i}`, createdAt, i, metadata);
      }
    });
    seed();

    const route = loadImagesRoute(db);

    // Warm up
    const warmRes = await route.GET({}, { params: Promise.resolve({ id: 'char-bench' }) });
    const { items: warmItems } = await warmRes.json();
    assert.equal(warmItems.length, 10);
    assert.equal(warmItems[0].url, '/api/files/generated/bench-2000.png');
    assert.equal(warmItems[9].url, '/api/files/generated/bench-200.png');

    const samples = [];
    for (let i = 0; i < 15; i += 1) {
      const start = performance.now();
      const res = await route.GET({}, { params: Promise.resolve({ id: 'char-bench' }) });
      const { items } = await res.json();
      samples.push(performance.now() - start);
      assert.equal(items.length, 10);
    }

    samples.sort((a, b) => a - b);
    const medianMs = samples[Math.floor(samples.length / 2)];
    assert.ok(
      medianMs < 5,
      `expected median GET latency on 2,000 messages / 10 images to be well below 21.52ms baseline (< 5ms), got ${medianMs.toFixed(2)}ms`,
    );
  } finally {
    db.close();
  }
});
