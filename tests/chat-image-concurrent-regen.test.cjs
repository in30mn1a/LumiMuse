const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const React = require('react');
const ts = require('typescript');
const Database = require('better-sqlite3');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 1 });
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 1 });

const { act, cleanup, render, renderHook, waitFor } = require('@testing-library/react');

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

require.extensions['.ts'] = loadTypeScript;
require.extensions['.tsx'] = loadTypeScript;

function loadTypeScript(module, filename) {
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
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function icon() {
  return React.createElement('span', { 'aria-hidden': 'true' });
}

function loadMessageBubble() {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: key => key }) };
    }
    if (request === '@/components/ui/icons') {
      return new Proxy({}, { get: () => icon });
    }
    if (request === '@/components/chat/ReservedChatImage') {
      return {
        __esModule: true,
        default: ({ src, alt = '', className = '' }) => React.createElement('img', {
          src: `blob:${src}`,
          alt,
          className,
        }),
      };
    }
    if (request === 'react-markdown') {
      return { __esModule: true, default: ({ children }) => React.createElement('span', null, children) };
    }
    if (request === 'remark-gfm') {
      return { __esModule: true, default: () => {} };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve('../src/components/chat/MessageBubble.tsx');
    delete require.cache[resolved];
    return require('../src/components/chat/MessageBubble.tsx').default;
  } finally {
    Module._load = originalLoad;
  }
}

function loadMessagePutRoute(db, attemptedDeletes) {
  const realCharFileUtils = require('../src/lib/character-file-utils.ts');
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/lib/db') return { getDb: () => db };
    if (request === '@/lib/character-file-utils') {
      return {
        ...realCharFileUtils,
        deleteLocalAssetUrls: async urls => {
          const list = [...urls];
          attemptedDeletes.push(...list);
          return list;
        },
      };
    }
    if (request === '@/lib/message-token-provenance') return {};
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    for (const modPath of ['../src/lib/local-asset-store.ts', '../src/app/api/messages/[id]/route.ts']) {
      const resolved = require.resolve(modPath);
      delete require.cache[resolved];
    }
    return require('../src/app/api/messages/[id]/route.ts').PUT;
  } finally {
    Module._load = originalLoad;
  }
}

function readyImage(id) {
  return { id, url: `/api/files/generated/${id}.png`, prompt: id, status: 'ready' };
}

function createImagePutFixture(t, generatedImages, metadata = {}) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, role TEXT, content TEXT, metadata TEXT);
    CREATE TABLE characters (id TEXT PRIMARY KEY, avatar_url TEXT);
    CREATE TABLE agent_messages (session_id TEXT, attachments_json TEXT);
  `);
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run(
    'm', 'conv-a', 'assistant', 'reply', JSON.stringify({ ...metadata, generatedImages }),
  );
  const select = db.prepare('SELECT * FROM messages WHERE id = ?');
  const readMessage = () => {
    const row = select.get('m');
    return { ...row, metadata: JSON.parse(row.metadata) };
  };
  const attemptedDeletes = [];
  const PUT = loadMessagePutRoute(db, attemptedDeletes);
  const put = body => PUT(new Request('http://test/api/messages/m', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }), { params: Promise.resolve({ id: 'm' }) });
  return { readMessage, put, attemptedDeletes };
}

test.afterEach(() => cleanup());
test.after(() => {
  delete global.IS_REACT_ACT_ENVIRONMENT;
  restoreDom();
});

test('MessageBubble disables only the regenerating image card while keeping sibling image cards and bubble generation clickable', () => {
  const MessageBubble = loadMessageBubble();
  const calls = [];
  const message = {
    id: 'msg-multi',
    conversation_id: 'conv-a',
    role: 'assistant',
    content: 'two images here',
    token_count: 1,
    created_at: '2026-07-10T00:00:00.000Z',
    seq: 1,
    metadata: {
      generatedImages: [
        { id: 'img-1', url: '/api/files/generated/1.png', prompt: 'first prompt', status: 'ready' },
        { id: 'img-2', url: '/api/files/generated/2.png', prompt: 'second prompt', status: 'ready' },
      ],
    },
  };

  const view = render(React.createElement(MessageBubble, {
    message,
    characterName: 'Alice',
    avatarUrl: null,
    onGenerateImage: (...args) => calls.push(args),
    isGeneratingImage: false,
    generatingImageIds: new Set(['img-1']),
  }));

  const bubbleGenerateBtn = view.getByRole('button', { name: 'imageGen.button' });
  const regenButtons = view.getAllByTitle('message.regenerateTitle');
  assert.equal(regenButtons.length, 2);

  assert.equal(regenButtons[0].disabled, true);
  assert.equal(regenButtons[0].getAttribute('aria-busy'), 'true');
  assert.equal(regenButtons[1].disabled, false);
  assert.equal(regenButtons[1].getAttribute('aria-busy'), 'false');
  assert.equal(bubbleGenerateBtn.disabled, false);

  regenButtons[0].click();
  regenButtons[1].click();
  bubbleGenerateBtn.click();

  assert.deepEqual(calls, [
    ['msg-multi', 'second prompt', 'img-2'],
    ['msg-multi'],
  ]);

  // Adding a brand-new image disables only the bubble button and the new card, not existing cards.
  view.rerender(React.createElement(MessageBubble, {
    message,
    characterName: 'Alice',
    avatarUrl: null,
    onGenerateImage: (...args) => calls.push(args),
    isGeneratingImage: true,
    generatingImageIds: new Set(['img-3']),
  }));

  assert.equal(view.getByRole('button', { name: 'imageGen.button' }).disabled, true);
  const rerenderedRegen = view.getAllByTitle('message.regenerateTitle');
  assert.equal(rerenderedRegen[0].disabled, false);
  assert.equal(rerenderedRegen[1].disabled, false);
});

test('useChatImageGeneration regenerates multiple images on the same message concurrently without overwriting each other', async () => {
  const originalFetch = global.fetch;
  const imgGenDeferreds = new Map();
  const putBodies = [];
  const messagesRef = {
    current: [{
      id: 'msg-a',
      conversation_id: 'conv-a',
      role: 'assistant',
      content: 'reply',
      token_count: 1,
      created_at: '2026-06-07T00:00:00.000Z',
      metadata: {
        generatedImages: [
          { id: 'img-1', url: '/api/files/generated/1a.png', prompt: 'p1 old', status: 'ready' },
          { id: 'img-2', url: '/api/files/generated/2a.png', prompt: 'p2 old', status: 'ready' },
        ],
      },
    }],
  };

  let inFlightPuts = 0;
  let maxConcurrentPuts = 0;

  global.fetch = async (url, init = {}) => {
    const parsedUrl = new URL(String(url), 'http://localhost');
    if (parsedUrl.pathname === '/api/messages/msg-a') {
      inFlightPuts += 1;
      maxConcurrentPuts = Math.max(maxConcurrentPuts, inFlightPuts);
      const body = JSON.parse(String(init.body));
      putBodies.push(body);
      await new Promise(resolve => setImmediate(resolve));
      inFlightPuts -= 1;
      return jsonResponse({ metadata: body.metadata });
    }
    if (parsedUrl.pathname === '/api/image-gen') {
      const body = JSON.parse(String(init.body));
      const d = deferred();
      imgGenDeferreds.set(body.prompt, d);
      return d.promise;
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  try {
    const { useChatImageGeneration } = require('../src/hooks/chat/useChatImageGeneration.ts');
    const { result } = renderHook(() => useChatImageGeneration({
      activeConvId: 'conv-a',
      activeConvIdRef: { current: 'conv-a' },
      characterRef: { current: { id: 'char-a', name: 'Alice' } },
      messagesRef,
      updateMessagesForConversation: (_cid, updater) => {
        messagesRef.current = updater(messagesRef.current);
      },
      markSkipNextScroll: () => {},
      showToast: () => {},
      t: key => key,
    }));

    let gen1;
    let dup1;
    let gen2;
    let genNew;
    act(() => {
      gen1 = result.current.handleGenerateImage('msg-a', 'p1 new', 'img-1');
      dup1 = result.current.handleGenerateImage('msg-a', 'p1 dup', 'img-1');
      gen2 = result.current.handleGenerateImage('msg-a', 'p2 new', 'img-2');
      genNew = result.current.handleGenerateImage('msg-a', 'p3 brand new');
    });

    assert.equal(await dup1, false, 'duplicate regeneration of the same image card must be rejected');

    await waitFor(() => assert.equal(imgGenDeferreds.size, 3));
    assert.equal(maxConcurrentPuts, 1, 'same-message metadata PUTs must be serialized');
    assert.equal(result.current.generatingImageMessageIds.has('msg-a'), true);
    const busyForMsg = result.current.generatingImageIdsByMessage.get('msg-a');
    assert.ok(busyForMsg);
    assert.equal(busyForMsg.has('img-1'), true);
    assert.equal(busyForMsg.has('img-2'), true);
    assert.equal(busyForMsg.size, 3);

    // Finish img-2 first: only img-2 becomes idle; img-1 and the new image remain busy.
    await act(async () => {
      imgGenDeferreds.get('p2 new').resolve(jsonResponse({ url: '/api/files/generated/2b.png' }));
      assert.equal(await gen2, true);
    });

    const busyAfter2 = result.current.generatingImageIdsByMessage.get('msg-a');
    assert.equal(busyAfter2.has('img-2'), false);
    assert.equal(busyAfter2.has('img-1'), true);
    assert.equal(busyAfter2.size, 2);

    // Finish img-1 and the new image concurrently.
    await act(async () => {
      imgGenDeferreds.get('p1 new').resolve(jsonResponse({ url: '/api/files/generated/1b.png' }));
      imgGenDeferreds.get('p3 brand new').resolve(jsonResponse({ url: '/api/files/generated/3a.png' }));
      assert.equal(await gen1, true);
      assert.equal(await genNew, true);
    });

    assert.equal(result.current.generatingImageMessageIds.size, 0);
    assert.equal(result.current.generatingImageIdsByMessage.size, 0);

    const finalImages = messagesRef.current[0].metadata.generatedImages;
    assert.equal(finalImages.length, 3);
    const final1 = finalImages.find(img => img.id === 'img-1');
    const final2 = finalImages.find(img => img.id === 'img-2');
    const final3 = finalImages.find(img => img.id !== 'img-1' && img.id !== 'img-2');
    assert.equal(final1.url, '/api/files/generated/1b.png');
    assert.deepEqual(final1.versions.map(v => v.url), ['/api/files/generated/1a.png', '/api/files/generated/1b.png']);
    assert.equal(final2.url, '/api/files/generated/2b.png');
    assert.deepEqual(final2.versions.map(v => v.url), ['/api/files/generated/2a.png', '/api/files/generated/2b.png']);
    assert.equal(final3.url, '/api/files/generated/3a.png');
    assert.equal(final3.status, 'ready');

    assert.ok(putBodies.every(body => Array.isArray(body.imageUpdateIds) && body.imageUpdateIds.length === 1));
  } finally {
    global.fetch = originalFetch;
  }
});

test('concurrent regenerations on the same message keep independent failure-restore timers and cancellation tokens', async () => {
  const originalFetch = global.fetch;
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const timers = [];
  let nextTimerId = 1;
  global.setTimeout = (cb, ms, ...args) => {
    if (ms === 5000) {
      const entry = { id: nextTimerId++, cb, ms, cleared: false };
      timers.push(entry);
      return entry.id;
    }
    return originalSetTimeout(cb, ms, ...args);
  };
  global.clearTimeout = id => {
    const entry = timers.find(item => item.id === id);
    if (entry) {
      entry.cleared = true;
      return;
    }
    originalClearTimeout(id);
  };

  const imgGenDeferreds = new Map();
  const cancellationBodies = [];
  const messagesRef = {
    current: [{
      id: 'msg-a',
      conversation_id: 'conv-a',
      role: 'assistant',
      content: 'reply',
      token_count: 1,
      created_at: '2026-06-07T00:00:00.000Z',
      metadata: {
        generatedImages: [
          { id: 'img-1', url: '/api/files/generated/1a.png', prompt: 'p1', status: 'ready' },
          { id: 'img-2', url: '/api/files/generated/2a.png', prompt: 'p2', status: 'ready' },
        ],
      },
    }],
  };

  global.fetch = async (url, init = {}) => {
    const parsedUrl = new URL(String(url), 'http://localhost');
    if (parsedUrl.pathname === '/api/messages/msg-a') {
      const body = JSON.parse(String(init.body));
      if (body.imageCancellation) {
        cancellationBodies.push(body.imageCancellation);
        const updatedImages = messagesRef.current[0].metadata.generatedImages.map(image => (
          image.id === body.imageCancellation.imageId && image.requestToken === body.imageCancellation.requestToken
            ? { ...image, status: 'ready', error: undefined }
            : image
        ));
        return jsonResponse({ metadata: { generatedImages: updatedImages } });
      }
      return jsonResponse({ metadata: body.metadata });
    }
    if (parsedUrl.pathname === '/api/image-gen') {
      const body = JSON.parse(String(init.body));
      const d = deferred();
      imgGenDeferreds.set(body.prompt, d);
      return d.promise;
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  try {
    const { useChatImageGeneration } = require('../src/hooks/chat/useChatImageGeneration.ts');
    const activeConvIdRef = { current: 'conv-a' };
    const { result, rerender } = renderHook(({ cid }) => useChatImageGeneration({
      activeConvId: cid,
      activeConvIdRef,
      characterRef: { current: { id: 'char-a', name: 'Alice' } },
      messagesRef,
      updateMessagesForConversation: (_cid, updater) => {
        messagesRef.current = updater(messagesRef.current);
      },
      markSkipNextScroll: () => {},
      showToast: () => {},
      t: key => key,
    }), { initialProps: { cid: 'conv-a' } });

    // Part 1: img-1 fails while img-2 is also regenerating -> img-1's 5s restore timer must still fire.
    let gen1;
    let gen2;
    act(() => {
      gen1 = result.current.handleGenerateImage('msg-a', 'p1-fail', 'img-1');
      gen2 = result.current.handleGenerateImage('msg-a', 'p2-ok', 'img-2');
    });
    await waitFor(() => assert.equal(imgGenDeferreds.size, 2));

    await act(async () => {
      imgGenDeferreds.get('p1-fail').resolve(jsonResponse({ error: 'upstream error' }));
      await gen1;
    });

    const restoreTimer = timers.find(item => item.ms === 5000 && !item.cleared);
    assert.ok(restoreTimer, 'img-1 failure must schedule a 5s restore timer');

    await act(async () => {
      await restoreTimer.cb();
    });
    assert.equal(cancellationBodies.length, 1);
    assert.equal(cancellationBodies[0].imageId, 'img-1');
    assert.equal(cancellationBodies[0].restoreFailed, true);
    assert.equal(
      messagesRef.current[0].metadata.generatedImages.find(img => img.id === 'img-1').status,
      'ready',
    );

    await act(async () => {
      imgGenDeferreds.get('p2-ok').resolve(jsonResponse({ url: '/api/files/generated/2b.png' }));
      await gen2;
    });
    assert.equal(
      messagesRef.current[0].metadata.generatedImages.find(img => img.id === 'img-2').url,
      '/api/files/generated/2b.png',
    );

    // Part 2: switching conversations while both cards regenerate must send cancellation for BOTH cards.
    imgGenDeferreds.clear();
    cancellationBodies.length = 0;
    let cancel1;
    let cancel2;
    act(() => {
      cancel1 = result.current.handleGenerateImage('msg-a', 'p1-cancel', 'img-1');
      cancel2 = result.current.handleGenerateImage('msg-a', 'p2-cancel', 'img-2');
    });
    await waitFor(() => assert.equal(imgGenDeferreds.size, 2));

    activeConvIdRef.current = 'conv-b';
    rerender({ cid: 'conv-b' });

    await act(async () => {
      imgGenDeferreds.get('p1-cancel').reject(new DOMException('Aborted', 'AbortError'));
      imgGenDeferreds.get('p2-cancel').reject(new DOMException('Aborted', 'AbortError'));
      await Promise.all([cancel1, cancel2]);
    });

    assert.deepEqual(
      cancellationBodies.map(body => body.imageId).sort(),
      ['img-1', 'img-2'],
      'both concurrently regenerating cards must cancel cleanly when switching conversations',
    );
    assert.equal(result.current.generatingImageIdsByMessage.size, 0);
  } finally {
    global.fetch = originalFetch;
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  }
});

test('PUT /api/messages/[id] with imageUpdateIds merges only target images against latest SQLite state without deleting sibling assets', async () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE messages (id TEXT PRIMARY KEY, role TEXT, content TEXT, metadata TEXT)');
  db.exec('CREATE TABLE characters (id TEXT PRIMARY KEY, avatar_url TEXT)');
  const initial = {
    marker: 'keep',
    generatedImages: [
      { id: 'img-1', url: '/api/files/generated/1a.png', prompt: 'p1', status: 'ready' },
      { id: 'img-2', url: '/api/files/generated/2a.png', prompt: 'p2', status: 'ready' },
    ],
  };
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?)').run('m', 'assistant', 'hello', JSON.stringify(initial));

  const attemptedDeletes = [];
  const PUT = loadMessagePutRoute(db, attemptedDeletes);
  try {
    // Request A updates img-1 to include a newly generated version 1b.png
    const resA = await PUT(new Request('http://test/api/messages/m', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageUpdateIds: ['img-1'],
        metadata: {
          generatedImages: [
            {
              id: 'img-1',
              url: '/api/files/generated/1b.png',
              prompt: 'p1 updated',
              status: 'ready',
              versions: [
                { id: 'img-1', url: '/api/files/generated/1a.png', prompt: 'p1' },
                { id: 'v2', url: '/api/files/generated/1b.png', prompt: 'p1 updated' },
              ],
              activeVersion: 1,
            },
            initial.generatedImages[1],
          ],
        },
      }),
    }), { params: Promise.resolve({ id: 'm' }) });
    assert.equal(resA.status, 200);

    // Request B carries a STALE snapshot of img-1 (without 1b.png), updating only img-2 via imageUpdateIds
    const resB = await PUT(new Request('http://test/api/messages/m', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageUpdateIds: ['img-2'],
        metadata: {
          generatedImages: [
            initial.generatedImages[0],
            {
              id: 'img-2',
              url: '/api/files/generated/2b.png',
              prompt: 'p2 updated',
              status: 'ready',
              versions: [
                { id: 'img-2', url: '/api/files/generated/2a.png', prompt: 'p2' },
                { id: 'v3', url: '/api/files/generated/2b.png', prompt: 'p2 updated' },
              ],
              activeVersion: 1,
            },
          ],
        },
      }),
    }), { params: Promise.resolve({ id: 'm' }) });
    assert.equal(resB.status, 200);
    const bodyB = await resB.json();

    assert.equal(bodyB.metadata.marker, 'keep');
    assert.deepEqual(bodyB.deletedUrls, [], 'stale sibling snapshot must never cause deletion of newly committed assets');
    assert.deepEqual(attemptedDeletes, [], 'no asset file deletion should be attempted during single-image merge');
    const saved1 = bodyB.metadata.generatedImages.find(img => img.id === 'img-1');
    const saved2 = bodyB.metadata.generatedImages.find(img => img.id === 'img-2');
    assert.equal(saved1.url, '/api/files/generated/1b.png', 'img-1 update from Request A must survive Request B');
    assert.equal(saved2.url, '/api/files/generated/2b.png', 'img-2 update from Request B must be saved');

    // Request C appends a brand-new image via imageUpdateIds without touching img-1 or img-2
    const resC = await PUT(new Request('http://test/api/messages/m', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageUpdateIds: ['img-3'],
        metadata: {
          generatedImages: [
            { id: 'img-3', url: '/api/files/generated/3a.png', prompt: 'p3', status: 'ready' },
          ],
        },
      }),
    }), { params: Promise.resolve({ id: 'm' }) });
    assert.equal(resC.status, 200);
    const bodyC = await resC.json();
    assert.deepEqual(bodyC.metadata.generatedImages.map(img => img.id), ['img-1', 'img-2', 'img-3']);
  } finally {
    db.close();
  }
});

test('a scoped image update preserves original sibling metadata and its local asset references', async t => {
  const target = readyImage('target');
  const legacySibling = { id: 'legacy', url: '/api/files/generated/legacy.png' };
  const extendedSibling = {
    ...readyImage('extended'),
    legacyPreview: { details: [{ url: '/api/files/generated/legacy-preview.png' }] },
  };
  const { readMessage, put, attemptedDeletes } = createImagePutFixture(t, [target, legacySibling, extendedSibling]);

  const updatedTarget = { ...target, prompt: 'updated prompt' };
  const response = await put({
    imageUpdateIds: [target.id],
    metadata: { generatedImages: [updatedTarget] },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual({
    stored: readMessage().metadata.generatedImages,
    returned: body.metadata.generatedImages,
    attemptedDeletes,
  }, {
    stored: [updatedTarget, legacySibling, extendedSibling],
    returned: [updatedTarget, legacySibling, extendedSibling],
    attemptedDeletes: [],
  });
});

test('scoped appends from stale snapshots share the existing image limit and leave existing cards editable', async t => {
  const initial = Array.from({ length: 99 }, (_, index) => readyImage(`image-${index}`));
  const { readMessage, put, attemptedDeletes } = createImagePutFixture(t, initial);
  const first = readyImage('first-append');
  const second = readyImage('second-append');

  const appendFromStaleSnapshot = image => put({
    imageUpdateIds: [image.id],
    metadata: { generatedImages: [...initial, image] },
  });
  assert.equal((await appendFromStaleSnapshot(first)).status, 200);
  const rejected = await appendFromStaleSnapshot(second);
  assert.ok(rejected.status >= 400 && rejected.status < 500, `unexpected status ${rejected.status}`);
  assert.deepEqual(readMessage().metadata.generatedImages, [...initial, first]);

  const updated = { ...initial[0], prompt: 'edited at capacity' };
  assert.equal((await put({
    imageUpdateIds: [updated.id],
    metadata: { generatedImages: [updated] },
  })).status, 200);
  assert.deepEqual(readMessage().metadata.generatedImages, [updated, ...initial.slice(1), first]);
  assert.deepEqual(attemptedDeletes, []);
});

test('scoped image deletion uses the latest versions, removes a placeholder, and clears the last inline prompt', async t => {
  const old = readyImage('old');
  const latest = readyImage('latest');
  const image = {
    ...latest,
    id: 'card',
    versions: [old, latest].map(({ id, url, prompt }) => ({ id, url, prompt })),
    activeVersion: 1,
  };
  const placeholder = { id: 'placeholder', prompt: '', status: 'failed' };
  const { readMessage, put, attemptedDeletes } = createImagePutFixture(
    t, [image, placeholder], { inlineImagePrompt: 'cached prompt' },
  );

  assert.equal((await put({ imageDeletion: { imageId: image.id, versionId: old.id } })).status, 200);
  const [afterVersion, afterPlaceholder] = readMessage().metadata.generatedImages;
  assert.deepEqual(afterVersion, { ...image, versions: [image.versions[1]], activeVersion: 0 });
  assert.deepEqual(afterPlaceholder, placeholder);
  assert.equal(readMessage().metadata.inlineImagePrompt, 'cached prompt');

  assert.equal((await put({ imageDeletion: { imageId: placeholder.id } })).status, 200);
  assert.deepEqual(readMessage().metadata.generatedImages, [afterVersion]);
  assert.equal(readMessage().metadata.inlineImagePrompt, 'cached prompt');

  assert.equal((await put({ imageDeletion: { imageId: image.id } })).status, 200);
  assert.deepEqual(readMessage().metadata.generatedImages ?? [], []);
  assert.equal(readMessage().metadata.inlineImagePrompt, '');
  assert.deepEqual(attemptedDeletes, [old.url, latest.url]);
});

test('deleting a sibling during the five-second failure restore keeps database and rendered state consistent', async t => {
  const first = readyImage('img-1');
  const second = readyImage('img-2');
  const { readMessage, put, attemptedDeletes } = createImagePutFixture(t, [first, second]);
  const messagesRef = { current: [readMessage()] };
  const releaseDelete = deferred();
  let deleteStarted = false;
  let restoreTimer;
  const originalSetTimeout = global.setTimeout;
  t.mock.method(global, 'setTimeout', (callback, ms, ...args) => {
    if (ms === 5000) {
      restoreTimer = () => callback(...args);
      return 0;
    }
    return originalSetTimeout(callback, ms, ...args);
  });
  t.mock.method(global, 'fetch', async (url, init) => {
    const pathname = new URL(String(url), 'http://test').pathname;
    if (pathname === '/api/image-gen') return jsonResponse({ error: 'upstream error' });
    assert.equal(pathname, '/api/messages/m');
    const body = JSON.parse(init.body);
    const images = body.metadata?.generatedImages;
    if (body.imageDeletion?.imageId === second.id
      || (!body.imageUpdateIds && images?.every(image => image.id !== second.id))) {
      deleteStarted = true;
      await releaseDelete.promise;
    }
    return put(body);
  });

  const { useChatImageGeneration } = require('../src/hooks/chat/useChatImageGeneration.ts');
  const { result } = renderHook(() => useChatImageGeneration({
    activeConvId: 'conv-a',
    activeConvIdRef: { current: 'conv-a' },
    characterRef: { current: { id: 'char-a', name: 'Alice' } },
    messagesRef,
    updateMessagesForConversation: (_cid, updater) => {
      messagesRef.current = updater(messagesRef.current);
    },
    markSkipNextScroll: () => {},
    showToast: () => {},
    t: key => key,
  }));
  await act(async () => {
    await result.current.handleGenerateImage('m', first.prompt, first.id);
  });
  assert.equal(readMessage().metadata.generatedImages[0].status, 'failed');
  assert.equal(typeof restoreTimer, 'function');

  let deleteImage;
  act(() => { deleteImage = result.current.handleDeleteImage('m', second.id); });
  try {
    await waitFor(() => assert.ok(deleteStarted));
    await act(async () => {
      const restore = restoreTimer();
      await new Promise(resolve => setImmediate(resolve));
      releaseDelete.resolve();
      await Promise.all([deleteImage, restore]);
    });
  } finally {
    releaseDelete.resolve();
    await deleteImage;
  }

  const imageStates = images => images.map(({ id, url, status }) => ({ id, url, status }));
  const remaining = imageStates([first]);
  assert.deepEqual({
    stored: imageStates(readMessage().metadata.generatedImages),
    rendered: imageStates(messagesRef.current[0].metadata.generatedImages),
    attemptedDeletes,
  }, {
    stored: remaining,
    rendered: remaining,
    attemptedDeletes: [second.url],
  });
});
