const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const { NextRequest } = require('next/server');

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
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

const { stripMarkdownForSpeech } = require(path.join(root, 'src/lib/voice-text.ts'));
const { VoiceAudioCache, fetchOrCacheTtsBlob } = require(path.join(root, 'src/lib/voice-player.ts'));
const { API_KEY_MASK } = require(path.join(root, 'src/lib/constants.ts'));
const { DEFAULT_VOICE_SETTINGS } = require(path.join(root, 'src/types/index.ts'));

function createTempDbEnv() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumimuse-voice-test-'));
  const prevCwd = process.cwd();
  process.chdir(tempDir);

  // Reset db singleton so getDb() opens the temp SQLite database
  for (const rel of [
    'src/lib/db.ts',
    'src/lib/settings.ts',
    'src/lib/ssrf-guard.ts',
    'src/lib/route-auth.ts',
    'src/app/api/settings/route.ts',
    'src/app/api/characters/route.ts',
    'src/app/api/characters/[id]/route.ts',
    'src/app/api/voice/tts/route.ts',
    'src/app/api/voice/stt/route.ts',
  ]) {
    try {
      delete require.cache[require.resolve(path.join(root, rel))];
    } catch {
      // not cached
    }
  }
  const dbMod = require(path.join(root, 'src/lib/db.ts'));
  const db = dbMod.getDb();

  return {
    tempDir,
    db,
    cleanup() {
      try { db.close(); } catch { /* ignore */ }
      process.chdir(prevCwd);
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

function startMockVoiceServer() {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const bodyBuffer = Buffer.concat(chunks);
      calls.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: bodyBuffer.toString('utf8'),
      });
      if (req.url === '/v1/audio/speech') {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        res.end(Buffer.from('ID3MOCKAUDIO'));
        return;
      }
      if (req.url === '/v1/audio/transcriptions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: 'Hello from mock whisper' }));
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        calls,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

test('stripMarkdownForSpeech removes code blocks, images, links, and formatting', () => {
  const input = [
    '# Greeting',
    'Hello **world** and *friends*! Check [LumiMuse](https://example.com) and `inline_code`.',
    '![alt text](https://example.com/pic.png)',
    '```js',
    'console.log("hidden code");',
    '```',
    '> Quoted line',
  ].join('\n');

  const result = stripMarkdownForSpeech(input);
  assert.ok(result.includes('Greeting'));
  assert.ok(result.includes('Hello world and friends!'));
  assert.ok(result.includes('LumiMuse'));
  assert.ok(result.includes('inline_code'));
  assert.ok(result.includes('Quoted line'));
  assert.ok(!result.includes('```'));
  assert.ok(!result.includes('console.log'));
  assert.ok(!result.includes('https://example.com'));
  assert.ok(!result.includes('**'));
  assert.ok(!result.includes('alt text'));
});

test('VoiceAudioCache caches synthesized blobs and avoids duplicate fetches', async () => {
  const cache = new VoiceAudioCache(10);
  let fetchCount = 0;
  const fakeFetch = async () => {
    fetchCount += 1;
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { 'Content-Type': 'audio/mpeg' },
    });
  };

  const voiceSettings = {
    ...DEFAULT_VOICE_SETTINGS,
    tts_mode: 'openai',
    tts_api_base: 'https://api.openai.com/v1',
    tts_model: 'tts-1',
    tts_voice: 'nova',
    tts_speed: 1.1,
  };

  const blob1 = await fetchOrCacheTtsBlob(cache, {
    text: 'Hello there',
    voiceSettings,
    fetchImpl: fakeFetch,
  });
  const blob2 = await fetchOrCacheTtsBlob(cache, {
    text: 'Hello there',
    voiceSettings,
    fetchImpl: fakeFetch,
  });

  assert.equal(fetchCount, 1);
  assert.equal(blob1, blob2);
  assert.equal(cache.size, 1);
});

test('settings API masks voice keys and clears them on base URL change', async () => {
  const env = createTempDbEnv();
  const prevPass = process.env.ACCESS_PASSWORD;
  delete process.env.ACCESS_PASSWORD;

  try {
    const settingsRoute = require(path.join(root, 'src/app/api/settings/route.ts'));
    const { loadSettings } = require(path.join(root, 'src/lib/settings.ts'));

    // Save initial TTS & STT endpoints with secret keys
    const put1 = await settingsRoute.PUT(new NextRequest('http://localhost/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        voice: {
          tts_mode: 'openai',
          tts_api_base: 'https://tts-a.example.com/v1',
          tts_api_key: 'sk-tts-secret-1',
          tts_model: 'tts-1-hd',
          tts_voice: 'nova',
          tts_speed: 1.25,
          stt_mode: 'custom',
          stt_api_base: 'https://stt-a.example.com/v1',
          stt_api_key: 'sk-stt-secret-1',
          stt_model: 'whisper-large',
          stt_language: 'en',
        },
      }),
    }));
    assert.equal(put1.status, 200);
    const put1Body = await put1.json();
    assert.equal(put1Body.voice.tts_api_key, API_KEY_MASK);
    assert.equal(put1Body.voice.stt_api_key, API_KEY_MASK);

    // Verify GET also masks keys while DB holds plaintext
    const get1 = await settingsRoute.GET(new NextRequest('http://localhost/api/settings'));
    const get1Body = await get1.json();
    assert.equal(get1Body.voice.tts_api_key, API_KEY_MASK);
    assert.equal(get1Body.voice.stt_api_key, API_KEY_MASK);
    assert.equal(loadSettings().voice.tts_api_key, 'sk-tts-secret-1');
    assert.equal(loadSettings().voice.stt_api_key, 'sk-stt-secret-1');

    // Changing tts_api_base without entering a new key clears tts_api_key, while stt_api_key stays preserved
    const put2 = await settingsRoute.PUT(new NextRequest('http://localhost/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        voice: {
          tts_api_base: 'https://tts-b.example.com/v1',
          tts_api_key: API_KEY_MASK,
          stt_api_key: API_KEY_MASK,
        },
      }),
    }));
    assert.equal(put2.status, 200);
    const put2Body = await put2.json();
    assert.equal(put2Body.voice.tts_api_key, '');
    assert.equal(put2Body.voice.stt_api_key, API_KEY_MASK);
    assert.equal(loadSettings().voice.tts_api_key, '');
    assert.equal(loadSettings().voice.stt_api_key, 'sk-stt-secret-1');
  } finally {
    if (prevPass !== undefined) process.env.ACCESS_PASSWORD = prevPass;
    env.cleanup();
  }
});

test('characters API persists per-character voice_id, voice_speed, and voice_auto_play', async () => {
  const env = createTempDbEnv();
  try {
    const charactersRoute = require(path.join(root, 'src/app/api/characters/route.ts'));
    const characterByIdRoute = require(path.join(root, 'src/app/api/characters/[id]/route.ts'));

    const createRes = await charactersRoute.POST(new NextRequest('http://localhost/api/characters', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Aria',
        voice_id: 'shimmer',
        voice_speed: 1.15,
        voice_auto_play: true,
      }),
    }));
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.voice_id, 'shimmer');
    assert.equal(created.voice_speed, 1.15);
    assert.equal(created.voice_auto_play, true);

    const updateRes = await characterByIdRoute.PUT(
      new NextRequest(`http://localhost/api/characters/${created.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          voice_id: 'echo',
          voice_speed: 0.9,
          voice_auto_play: false,
        }),
      }),
      { params: Promise.resolve({ id: created.id }) },
    );
    assert.equal(updateRes.status, 200);
    const updated = await updateRes.json();
    assert.equal(updated.voice_id, 'echo');
    assert.equal(updated.voice_speed, 0.9);
    assert.equal(updated.voice_auto_play, false);
  } finally {
    env.cleanup();
  }
});

test('voice proxy routes enforce requireAuth (401), SSRF protection, STT limits, and proxy audio', async () => {
  const env = createTempDbEnv();
  const mockServer = await startMockVoiceServer();
  const prevPass = process.env.ACCESS_PASSWORD;
  const prevAllowLocal = process.env.ALLOW_LOCAL_NETWORK;

  try {
    const settingsRoute = require(path.join(root, 'src/app/api/settings/route.ts'));
    const charactersRoute = require(path.join(root, 'src/app/api/characters/route.ts'));
    const ttsRoute = require(path.join(root, 'src/app/api/voice/tts/route.ts'));
    const sttRoute = require(path.join(root, 'src/app/api/voice/stt/route.ts'));

    // 1. Auth enforcement when ACCESS_PASSWORD is set
    process.env.ACCESS_PASSWORD = 'secret-voice-password';
    const ttsUnauth = await ttsRoute.POST(new NextRequest('http://localhost/api/voice/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    }));
    assert.equal(ttsUnauth.status, 401);

    const sttUnauthForm = new FormData();
    sttUnauthForm.append('file', new File([Buffer.from('fake')], 'a.webm', { type: 'audio/webm' }));
    const sttUnauth = await sttRoute.POST(new NextRequest('http://localhost/api/voice/stt', {
      method: 'POST',
      body: sttUnauthForm,
    }));
    assert.equal(sttUnauth.status, 401);

    // Disable password for functional tests
    delete process.env.ACCESS_PASSWORD;

    // Configure local mock endpoints
    await settingsRoute.PUT(new NextRequest('http://localhost/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        voice: {
          tts_mode: 'custom',
          tts_api_base: mockServer.baseUrl,
          tts_api_key: 'sk-local-tts',
          tts_model: 'kokoro-v1',
          tts_voice: 'alloy',
          tts_speed: 1.0,
          stt_mode: 'custom',
          stt_api_base: mockServer.baseUrl,
          stt_api_key: 'sk-local-stt',
          stt_model: 'whisper-1',
          stt_language: 'en',
        },
      }),
    }));

    // Create character with custom voice
    const charRes = await charactersRoute.POST(new NextRequest('http://localhost/api/characters', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Mina', voice_id: 'nova', voice_speed: 1.2 }),
    }));
    const character = await charRes.json();

    // 2. SSRF protection blocks 127.0.0.1 when ALLOW_LOCAL_NETWORK is unset
    delete process.env.ALLOW_LOCAL_NETWORK;
    const ssrfTtsRes = await ttsRoute.POST(new NextRequest('http://localhost/api/voice/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Blocked local request' }),
    }));
    assert.equal(ssrfTtsRes.status, 403);

    const ssrfSttForm = new FormData();
    ssrfSttForm.append('file', new File([Buffer.from('audio-bytes')], 'clip.webm', { type: 'audio/webm' }));
    const ssrfSttRes = await sttRoute.POST(new NextRequest('http://localhost/api/voice/stt', {
      method: 'POST',
      body: ssrfSttForm,
    }));
    assert.equal(ssrfSttRes.status, 403);

    // 3. STT content-type and size validation
    const badMimeForm = new FormData();
    badMimeForm.append('file', new File([Buffer.from('<html></html>')], 'bad.html', { type: 'text/html' }));
    const badMimeRes = await sttRoute.POST(new NextRequest('http://localhost/api/voice/stt', {
      method: 'POST',
      body: badMimeForm,
    }));
    assert.equal(badMimeRes.status, 400);

    const oversizeRes = await sttRoute.POST(new NextRequest('http://localhost/api/voice/stt', {
      method: 'POST',
      headers: {
        'Content-Type': 'multipart/form-data; boundary=---test',
        'Content-Length': String(20 * 1024 * 1024),
      },
      body: 'ignored',
    }));
    assert.equal(oversizeRes.status, 413);

    // 4. With ALLOW_LOCAL_NETWORK=1, TTS and STT proxy cleanly to mock server
    process.env.ALLOW_LOCAL_NETWORK = '1';
    const okTtsRes = await ttsRoute.POST(new NextRequest('http://localhost/api/voice/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello Mina', character_id: character.id }),
    }));
    assert.equal(okTtsRes.status, 200);
    assert.equal(okTtsRes.headers.get('content-type'), 'audio/mpeg');
    const audioBuf = Buffer.from(await okTtsRes.arrayBuffer());
    assert.equal(audioBuf.toString('utf8'), 'ID3MOCKAUDIO');
    const lastTtsCall = mockServer.calls.find(c => c.url === '/v1/audio/speech');
    assert.ok(lastTtsCall);
    assert.equal(lastTtsCall.headers.authorization, 'Bearer sk-local-tts');
    const ttsPayload = JSON.parse(lastTtsCall.body);
    assert.equal(ttsPayload.voice, 'nova');
    assert.equal(ttsPayload.speed, 1.2);
    assert.equal(ttsPayload.model, 'kokoro-v1');

    const okSttForm = new FormData();
    okSttForm.append('file', new File([Buffer.from('webm-audio-data')], 'clip.webm', { type: 'audio/webm;codecs=opus' }));
    const okSttRes = await sttRoute.POST(new NextRequest('http://localhost/api/voice/stt', {
      method: 'POST',
      body: okSttForm,
    }));
    assert.equal(okSttRes.status, 200);
    const sttJson = await okSttRes.json();
    assert.equal(sttJson.text, 'Hello from mock whisper');
    const lastSttCall = mockServer.calls.find(c => c.url === '/v1/audio/transcriptions');
    assert.ok(lastSttCall);
    assert.equal(lastSttCall.headers.authorization, 'Bearer sk-local-stt');
  } finally {
    if (prevPass !== undefined) process.env.ACCESS_PASSWORD = prevPass;
    else delete process.env.ACCESS_PASSWORD;
    if (prevAllowLocal !== undefined) process.env.ALLOW_LOCAL_NETWORK = prevAllowLocal;
    else delete process.env.ALLOW_LOCAL_NETWORK;
    await mockServer.close();
    env.cleanup();
  }
});
