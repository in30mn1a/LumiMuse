const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];

const dbModule = require('../src/lib/db.ts');
const routeAuth = require('../src/lib/route-auth.ts');
const {
  PNG_SIGNATURE,
  PngCardError,
  createFallbackCardPng,
  embedPngCharacterCard,
  encodePngChunk,
  extractPngCharacterCard,
  isPngBuffer,
  parsePngChunks,
} = require('../src/lib/character-portability/png-card.ts');
const {
  exportBackup,
  exportSillyTavernCardJson,
  exportSillyTavernCardPng,
} = require('../src/lib/character-portability/export.ts');
const { importBackup } = require('../src/lib/character-portability/import.ts');
const { duplicateCharacter } = require('../src/lib/character-portability/duplicate.ts');
const { POST: importPost } = require('../src/app/api/import/route.ts');
const { GET: exportGet } = require('../src/app/api/export/route.ts');
const { POST: charactersPost } = require('../src/app/api/characters/route.ts');
const { GET: characterGet, PUT: characterPut } = require('../src/app/api/characters/[id]/route.ts');

function createDb(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.pragma('foreign_keys = ON');
  dbModule.__migrateForTests(db);
  return db;
}

function makeItxtChunk(keyword, text, compressed = false) {
  const payload = compressed ? zlib.deflateSync(Buffer.from(text, 'utf8')) : Buffer.from(text, 'utf8');
  const data = Buffer.concat([
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0x00, compressed ? 1 : 0, 0x00, 0x00, 0x00]),
    payload,
  ]);
  return encodePngChunk('iTXt', data);
}

function injectChunkBeforeIend(pngBuffer, chunkBuf) {
  const chunks = parsePngChunks(pngBuffer);
  const iendIdx = chunks.findIndex(c => c.type === 'IEND');
  const out = [PNG_SIGNATURE];
  for (let i = 0; i < iendIdx; i++) {
    out.push(encodePngChunk(chunks[i].type, chunks[i].data));
  }
  out.push(chunkBuf);
  for (let i = iendIdx; i < chunks.length; i++) {
    out.push(encodePngChunk(chunks[i].type, chunks[i].data));
  }
  return Buffer.concat(out);
}

function makeMockRequest(url, { method = 'POST', headers = {}, body = Buffer.alloc(0) } = {}) {
  const headerMap = new Headers(headers);
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  return {
    method,
    headers: headerMap,
    nextUrl: new URL(url),
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
    async json() {
      return JSON.parse(buf.toString('utf8'));
    },
  };
}

test('PNG codec reads tEXt and iTXt (uncompressed & zlib-compressed), prefers ccv3 over chara, and strips stale chunks', () => {
  const basePng = createFallbackCardPng();
  assert.equal(isPngBuffer(basePng), true);

  const v2 = { spec: 'chara_card_v2', data: { name: 'V2Name', first_mes: 'Hi V2', alternate_greetings: ['Alt V2'] } };
  const v3 = { spec: 'chara_card_v3', data: { name: 'V3Name', first_mes: 'Hi V3', alternate_greetings: ['Alt V3-1', 'Alt V3-2'] } };

  const embedded = embedPngCharacterCard(basePng, { chara: v2, ccv3: v3 });
  const parsed = extractPngCharacterCard(embedded);
  assert.equal(parsed.spec, 'chara_card_v3');
  assert.equal(parsed.data.name, 'V3Name');
  assert.deepEqual(parsed.data.alternate_greetings, ['Alt V3-1', 'Alt V3-2']);

  // Re-embedding strips stale chunks so only one chara and one ccv3 exist.
  const updatedV3 = { spec: 'chara_card_v3', data: { name: 'Updated', first_mes: 'New' } };
  const reEmbedded = embedPngCharacterCard(embedded, { chara: v2, ccv3: updatedV3 });
  const chunks = parsePngChunks(reEmbedded);
  const textKeywords = chunks
    .filter(c => c.type === 'tEXt' || c.type === 'iTXt')
    .map(c => c.data.subarray(0, c.data.indexOf(0)).toString('latin1'));
  assert.deepEqual(textKeywords.sort(), ['ccv3', 'chara']);
  assert.equal(extractPngCharacterCard(reEmbedded).data.name, 'Updated');

  // Uncompressed iTXt
  const itxtPlain = injectChunkBeforeIend(
    basePng,
    makeItxtChunk('chara', Buffer.from(JSON.stringify(v2), 'utf8').toString('base64'), false),
  );
  assert.equal(extractPngCharacterCard(itxtPlain).data.name, 'V2Name');

  // Compressed iTXt (zlib) with ccv3 overriding chara
  const itxtCompressed = injectChunkBeforeIend(
    itxtPlain,
    makeItxtChunk('ccv3', Buffer.from(JSON.stringify(v3), 'utf8').toString('base64'), true),
  );
  assert.equal(extractPngCharacterCard(itxtCompressed).data.name, 'V3Name');
});

test('PNG codec rejects malformed headers, corrupt chunk lengths, bad CRC-32, missing card chunks, and non-JSON payloads', () => {
  assert.throws(() => parsePngChunks(Buffer.from('not-a-png')), PngCardError);

  const basePng = createFallbackCardPng();
  assert.throws(() => extractPngCharacterCard(basePng), PngCardError);

  // Corrupt chunk length
  const badLen = Buffer.from(basePng);
  badLen.writeUInt32BE(9999999, 8);
  assert.throws(() => parsePngChunks(badLen), PngCardError);

  // Corrupt CRC
  const badCrc = Buffer.from(basePng);
  badCrc[badCrc.length - 1] ^= 0xff;
  assert.throws(() => parsePngChunks(badCrc), PngCardError);

  // Non-JSON payload inside chara chunk
  const badJsonPng = injectChunkBeforeIend(
    basePng,
    encodePngChunk('tEXt', Buffer.concat([
      Buffer.from('chara', 'latin1'),
      Buffer.from([0x00]),
      Buffer.from(Buffer.from('not valid json', 'utf8').toString('base64'), 'latin1'),
    ])),
  );
  assert.throws(() => extractPngCharacterCard(badJsonPng), PngCardError);
});

test('alternate_greetings persists across character CRUD, backup round-trip, and duplication', async t => {
  const db = createDb(t);
  t.mock.method(dbModule, 'getDb', () => db);

  const createRes = await charactersPost(makeMockRequest('http://localhost/api/characters', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Lyra',
      greeting: 'Primary hello',
      alternate_greetings: ['Rainy evening', 'Starlight rooftop'],
    }),
  }));
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.deepEqual(created.alternate_greetings, ['Primary hello' ? 'Rainy evening' : '', 'Starlight rooftop']);

  // Update via PUT
  const putRes = await characterPut(
    makeMockRequest(`http://localhost/api/characters/${created.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        alternate_greetings: ['Starlight rooftop', 'Morning coffee'],
      }),
    }),
    { params: Promise.resolve({ id: created.id }) },
  );
  assert.equal(putRes.status, 200);
  const updated = await putRes.json();
  assert.deepEqual(updated.alternate_greetings, ['Starlight rooftop', 'Morning coffee']);

  // Reload via GET
  const getRes = await characterGet(
    makeMockRequest(`http://localhost/api/characters/${created.id}`, { method: 'GET' }),
    { params: Promise.resolve({ id: created.id }) },
  );
  assert.deepEqual((await getRes.json()).alternate_greetings, ['Starlight rooftop', 'Morning coffee']);

  // Duplicate
  const duplicated = await duplicateCharacter(db, created.id);
  assert.deepEqual(duplicated.alternate_greetings, ['Starlight rooftop', 'Morning coffee']);

  // Backup round-trip
  const parts = {
    includeCharacter: true,
    includeMemories: false,
    includeConversations: false,
    includeProfiles: false,
    includeEmbeddings: false,
  };
  const backup = JSON.parse(JSON.stringify(exportBackup(db, { id: created.id }, parts)));
  const db2 = createDb(t);
  const imported = importBackup(() => db2, backup, parts);
  assert.equal(imported.ok, true);
  const row = db2.prepare('SELECT alternate_greetings FROM characters').get();
  assert.deepEqual(JSON.parse(row.alternate_greetings), ['Starlight rooftop', 'Morning coffee']);
});

test('POST /api/import imports PNG cards, persists avatar, and leaves zero orphans on invalid PNGs', async t => {
  const db = createDb(t);
  db.prepare("INSERT INTO characters (id, name) VALUES ('target', 'Existing')").run();
  t.mock.method(dbModule, 'getDb', () => db);
  t.mock.method(routeAuth, 'requireAuth', async () => null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumimuse-png-import-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  t.mock.method(process, 'cwd', () => tmpDir);

  const avatarsDir = path.join(tmpDir, 'public', 'avatars');
  const card = {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: 'Sera',
      description: 'Clockwork archivist',
      personality: 'Warm and precise',
      scenario: 'Gear tower',
      first_mes: 'Welcome to the clocktower.',
      alternate_greetings: ['Rain taps the stained glass.', 'Midnight chimes echo.'],
      avatar: 'none',
    },
  };
  const pngCard = embedPngCharacterCard(createFallbackCardPng(), { chara: card, ccv3: card });

  // 1. Valid PNG card into draft
  const res = await importPost(makeMockRequest('http://localhost/api/import?target_character_id=target', {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: pngCard,
  }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.characterDraft.name, 'Sera');
  assert.equal(body.characterDraft.greeting, 'Welcome to the clocktower.');
  assert.deepEqual(body.characterDraft.alternate_greetings, ['Rain taps the stained glass.', 'Midnight chimes echo.']);
  assert.match(body.characterDraft.avatar_url, /^\/api\/files\/avatars\/[0-9a-f-]+\.png$/);

  const savedFiles = fs.readdirSync(avatarsDir);
  assert.equal(savedFiles.length, 1);

  // 2. Invalid PNG without chara/ccv3 returns HTTP 400 and leaves NO orphan avatar file
  const badRes = await importPost(makeMockRequest('http://localhost/api/import?target_character_id=target', {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: createFallbackCardPng(),
  }));
  assert.equal(badRes.status, 400);
  assert.equal(fs.readdirSync(avatarsDir).length, 1);

  // 3. Explicit avatar override is preserved without saving another avatar file
  const overrideCard = {
    spec: 'chara_card_v2',
    data: {
      name: 'Override',
      first_mes: 'Hello',
      avatar_url: '/api/files/avatars/custom.png',
    },
  };
  const overridePng = embedPngCharacterCard(createFallbackCardPng(), { chara: overrideCard, ccv3: overrideCard });
  const overrideRes = await importPost(makeMockRequest('http://localhost/api/import?target_character_id=target', {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: overridePng,
  }));
  assert.equal(overrideRes.status, 200);
  assert.equal((await overrideRes.json()).characterDraft.avatar_url, '/api/files/avatars/custom.png');
  assert.equal(fs.readdirSync(avatarsDir).length, 1);
});

test('GET /api/export supports st_json and st_png with lossless round-trip and fallback PNG', async t => {
  const db = createDb(t);
  t.mock.method(dbModule, 'getDb', () => db);
  t.mock.method(routeAuth, 'requireAuth', async () => null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumimuse-png-export-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  t.mock.method(process, 'cwd', () => tmpDir);

  const avatarsDir = path.join(tmpDir, 'public', 'avatars');
  fs.mkdirSync(avatarsDir, { recursive: true });
  fs.writeFileSync(path.join(avatarsDir, 'portrait.png'), createFallbackCardPng());
  fs.writeFileSync(path.join(avatarsDir, 'photo.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]));

  db.prepare(`
    INSERT INTO characters (
      id, name, avatar_url, basic_info, personality, scenario, greeting, alternate_greetings,
      example_dialogue, system_prompt, other_info, image_tags, user_image_tags,
      image_prompt_other_requirements, memory_chat_injection_mode, reply_suggestions_enabled
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'c1', 'Aria', '/api/files/avatars/portrait.png', 'Basic bio', 'Kind', 'Cafe',
    'Hello!', JSON.stringify(['Alt 1', 'Alt 2']), 'Ex', 'Sys', 'Other notes',
    'tag1, tag2', 'user_tag', 'keep warm lighting', 'hybrid', 1,
  );
  db.prepare("INSERT INTO characters (id, name, avatar_url, greeting) VALUES ('c2', 'JpegChar', '/api/files/avatars/photo.jpg', 'Hi')").run();

  // st_json export
  const jsonRes = await exportGet({ nextUrl: new URL('http://localhost/api/export?type=character&id=c1&format=st_json') });
  assert.equal(jsonRes.status, 200);
  const stJson = await jsonRes.json();
  assert.equal(stJson.spec, 'chara_card_v3');
  assert.equal(stJson.data.first_mes, 'Hello!');
  assert.deepEqual(stJson.data.alternate_greetings, ['Alt 1', 'Alt 2']);

  // st_png export with PNG avatar
  const pngRes = await exportGet({ nextUrl: new URL('http://localhost/api/export?type=character&id=c1&format=st_png') });
  assert.equal(pngRes.status, 200);
  assert.equal(pngRes.headers.get('Content-Type'), 'image/png');
  assert.equal(pngRes.headers.get('X-LumiMuse-Avatar-Fallback'), '0');
  const exportedPng = Buffer.from(await pngRes.arrayBuffer());
  const chunks = parsePngChunks(exportedPng);
  const keywords = chunks
    .filter(c => c.type === 'tEXt')
    .map(c => c.data.subarray(0, c.data.indexOf(0)).toString('latin1'))
    .sort();
  assert.deepEqual(keywords, ['ccv3', 'chara']);

  // Round-trip PNG export -> import back into LumiMuse without data loss
  const extracted = extractPngCharacterCard(exportedPng);
  const db2 = createDb(t);
  const reimported = importBackup(() => db2, extracted, {
    includeCharacter: true, includeMemories: false, includeConversations: false,
    includeProfiles: false, includeEmbeddings: false,
  });
  assert.equal(reimported.ok, true);
  const row = db2.prepare('SELECT * FROM characters').get();
  assert.equal(row.name, 'Aria');
  assert.equal(row.basic_info, 'Basic bio');
  assert.equal(row.other_info, 'Other notes');
  assert.equal(row.greeting, 'Hello!');
  assert.deepEqual(JSON.parse(row.alternate_greetings), ['Alt 1', 'Alt 2']);
  assert.equal(row.user_image_tags, 'user_tag');
  assert.equal(row.image_prompt_other_requirements, 'keep warm lighting');
  assert.equal(row.memory_chat_injection_mode, 'hybrid');
  assert.equal(row.reply_suggestions_enabled, 1);

  // st_png export with JPEG avatar falls back to default PNG frame
  const fallbackRes = await exportGet({ nextUrl: new URL('http://localhost/api/export?type=character&id=c2&format=st_png') });
  assert.equal(fallbackRes.status, 200);
  assert.equal(fallbackRes.headers.get('X-LumiMuse-Avatar-Fallback'), '1');
  const fallbackPng = Buffer.from(await fallbackRes.arrayBuffer());
  assert.equal(extractPngCharacterCard(fallbackPng).data.name, 'JpegChar');

  // Invalid format returns 400
  const invalidRes = await exportGet({ nextUrl: new URL('http://localhost/api/export?type=character&id=c1&format=xml') });
  assert.equal(invalidRes.status, 400);

  // Direct helper coverage
  assert.equal(exportSillyTavernCardJson(db, 'missing'), null);
  assert.equal(await exportSillyTavernCardPng(db, 'missing'), null);
});

test('useNewChat seeds metadata.versions and activeVersion when character has alternate_greetings', async t => {
  const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
  const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
  const restore = installDomTestEnvironment();
  global.IS_REACT_ACT_ENVIRONMENT = true;
  t.after(() => cleanupReactDomTestEnvironment(restore));

  const { act, renderHook } = require('@testing-library/react');
  const { useNewChat } = require('../src/hooks/chat/useNewChat.ts');
  const { clearCachedMessages } = require('../src/lib/chat-message-cache.ts');
  const { clearCharacterContext } = require('../src/lib/character-context-cache.ts');
  const { chatRuntimeStore } = require('../src/lib/chat-runtime-store.ts');

  const postedBodies = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    const body = JSON.parse(init.body);
    postedBodies.push({ url, body });
    if (url === '/api/conversations') {
      return Response.json({
        id: 'conv-1',
        character_id: 'char-1',
        title: 'New Chat',
        ignore_memory: 0,
        created_at: '2026-07-11T00:00:00.000Z',
        updated_at: '2026-07-11T00:00:00.000Z',
      }, { status: 201 });
    }
    return Response.json({
      id: 'msg-1',
      conversation_id: 'conv-1',
      role: 'assistant',
      content: body.content,
      token_count: 5,
      created_at: '2026-07-11T00:00:00.000Z',
      metadata: body.metadata || {},
      seq: 1,
    }, { status: 201 });
  });

  const { result } = renderHook(() => useNewChat({
    character: {
      id: 'char-1',
      name: 'Aria',
      avatar_url: null,
      basic_info: '',
      personality: '',
      scenario: '',
      greeting: 'First hello',
      alternate_greetings: ['Second hello', 'Third hello'],
      example_dialogue: '',
      system_prompt: '',
      other_info: '',
      image_tags: '',
      user_image_tags: '',
      active_preset_id: '__none__',
      memory_chat_injection_mode: 'full',
      created_at: '2026-07-11T00:00:00.000Z',
      updated_at: '2026-07-11T00:00:00.000Z',
    },
    selectActiveConvId: () => {},
    refreshConversationState: async () => {},
    showToast: () => {},
    t: k => k,
  }));

  await act(() => result.current.handleNewChat());
  const msgPost = postedBodies.find(item => item.url === '/api/messages');
  assert.ok(msgPost);
  assert.equal(msgPost.body.content, 'First hello');
  assert.deepEqual(msgPost.body.metadata, {
    versions: [
      { content: 'First hello', token_count: 0 },
      { content: 'Second hello', token_count: 0 },
      { content: 'Third hello', token_count: 0 },
    ],
    activeVersion: 0,
  });

  clearCachedMessages();
  clearCharacterContext();
  chatRuntimeStore.reset();
});

test('CharacterExportDialog exposes format selector and shows non-PNG avatar fallback notice', async t => {
  const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
  const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
  const restore = installDomTestEnvironment();
  global.IS_REACT_ACT_ENVIRONMENT = true;
  t.after(() => cleanupReactDomTestEnvironment(restore));

  const React = require('react');
  const { render, fireEvent, within } = require('@testing-library/react');
  const { CharacterExportDialog } = require('../src/components/characters/CharacterExportDialog.tsx');

  const view = render(React.createElement(CharacterExportDialog, {
    characterId: 'char-1',
    avatarUrl: '/api/files/avatars/avatar.jpg',
    onClose() {},
  }));
  const dialog = within(view.getByRole('dialog'));
  const select = dialog.getByLabelText('export.formatLabel');
  assert.equal(select.value, 'backup');

  fireEvent.change(select, { target: { value: 'st_png' } });
  assert.ok(dialog.getByText('export.stPngFallbackNotice'));
  assert.equal(dialog.queryByLabelText('export.includeMemories'), null);

  fireEvent.change(select, { target: { value: 'st_json' } });
  assert.equal(dialog.queryByText('export.stPngFallbackNotice'), null);
});
