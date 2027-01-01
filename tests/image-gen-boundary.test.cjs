const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { NextRequest } = require('next/server');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');
const { removeTempDir } = require('./helpers/temp-dir-cleanup.cjs');

registerTsLoader();
const { handleImageGeneration } = require('../src/app/api/image-gen/handler.ts');
const root = path.resolve(__dirname, '..');

function createImageGenHarness(t, { imageGenSettings, safeFetchImpl, delay }) {
  const scratch = path.join(root, '.tmp-tests');
  fs.mkdirSync(scratch, { recursive: true });
  const expectedScratch = path.join(fs.realpathSync(root), '.tmp-tests');
  assert.equal(fs.realpathSync(scratch), expectedScratch);
  const publicRoot = fs.mkdtempSync(path.join(scratch, 'image-gen-'));
  t.after(() => {
    assert.equal(fs.realpathSync(publicRoot), path.join(expectedScratch, path.basename(publicRoot)));
    removeTempDir(publicRoot);
  });

  const safeFetchCalls = [];
  const io = {
    publicRoot,
    delay,
    async transport(url, init) {
      safeFetchCalls.push({ url, init });
      return safeFetchImpl(url, init);
    },
  };

  return {
    safeFetchCalls,
    post(body, signal) {
      const request = new NextRequest('http://test.local/api/image-gen', {
        method: 'POST',
        body: JSON.stringify(body),
        signal,
      });
      return handleImageGeneration(request, () => imageGenSettings, io);
    },
    assertNoOutput() {
      assert.deepEqual(fs.readdirSync(publicRoot), []);
    },
    assertSavedPng(url, characterId = '') {
      const filename = path.posix.basename(url);
      assert.match(filename, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.png$/);
      assert.equal(url, path.posix.join('/api/files/generated', characterId, filename));
      const generated = path.join(publicRoot, 'generated');
      assert.deepEqual(fs.readdirSync(publicRoot), ['generated']);
      if (characterId) assert.deepEqual(fs.readdirSync(generated), [characterId]);
      const dir = path.join(generated, characterId);
      assert.deepEqual(fs.readdirSync(dir), [filename]);
      assert.deepEqual(fs.readFileSync(path.join(dir, filename)), pngBytes());
    },
  };
}

async function immediatePoll(ms, signal) {
  assert.equal(ms, 2000);
  signal.throwIfAborted();
}

function customSettings(extra = {}) {
  return {
    enabled: true,
    engine: 'custom',
    custom_url: 'https://images.example/v1/images',
    custom_model: 'img-model',
    custom_api_key: 'custom-secret',
    quality_tags: '',
    ...extra,
  };
}

function sdSettings(extra = {}) {
  return {
    enabled: true,
    engine: 'sd',
    sd_url: 'https://sd.example',
    quality_tags: '',
    sd_negative_prompt: '',
    sd_steps: 20,
    sd_cfg_scale: 7,
    sd_width: 512,
    sd_height: 768,
    sd_sampler: 'Euler',
    ...extra,
  };
}

function naiSettings(extra = {}) {
  return {
    enabled: true,
    engine: 'nai',
    nai_api_key: 'nai-secret',
    nai_model: 'nai-diffusion-3',
    quality_tags: '',
    ...extra,
  };
}

function naiCustomSettings(extra = {}) {
  return naiSettings({
    engine: 'nai_custom',
    nai_custom_url: 'https://relay.example/nai/generate',
    nai_custom_api_key: 'relay-secret',
    ...extra,
  });
}

function comfySettings(extra = {}) {
  return {
    enabled: true,
    engine: 'comfyui',
    comfyui_url: 'https://comfy.example',
    sd_negative_prompt: '',
    quality_tags: '',
    sd_steps: 20,
    sd_cfg_scale: 7,
    sd_width: 512,
    sd_height: 768,
    sd_model: 'model.safetensors',
    ...extra,
  };
}

function pngBytes() {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d,
  ]);
}

function streamResponse(chunks, { contentType = 'image/png', contentLength = null, onCancel } = {}) {
  let index = 0;
  let pulls = 0;
  const body = new ReadableStream({
    pull(controller) {
      pulls += 1;
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index]);
      index += 1;
    },
    cancel() {
      if (onCancel) onCancel();
    },
  });
  const headers = new Headers({ 'content-type': contentType });
  if (contentLength !== null) headers.set('content-length', String(contentLength));
  const response = new Response(body, { status: 200, headers });
  return {
    response,
    getPulls: () => pulls,
  };
}

async function withSilencedConsoleError(callback) {
  const originalError = console.error;
  console.error = () => {};
  try {
    return await callback();
  } finally {
    console.error = originalError;
  }
}

async function withCapturedConsoleError(callback) {
  const originalError = console.error;
  const calls = [];
  console.error = (...args) => {
    calls.push(args.map(arg => arg instanceof Error ? `${arg.name}: ${arg.message}` : String(arg)).join(' '));
  };
  try {
    return { result: await callback(), calls };
  } finally {
    console.error = originalError;
  }
}

// 小于 ComfyUI 2s 的轮询间隔，确保「等待不响应取消」的回归会在超时内暴露。
const SAFETY_TIMEOUT_MS = 1000;

async function raceWithTimeout(promise, sentinel, timeoutMs = SAFETY_TIMEOUT_MS) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise(resolve => {
        timer = setTimeout(() => resolve(sentinel), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function rejectWhenAborted(signal, label) {
  if (!signal) {
    return Promise.reject(new Error(`${label} signal missing`));
  }
  return new Promise((resolve, reject) => {
    const rejectAbort = () => {
      const error = new Error(`${label} aborted`);
      error.name = 'AbortError';
      reject(error);
    };
    if (signal.aborted) rejectAbort();
    else signal.addEventListener('abort', rejectAbort, { once: true });
  });
}

for (const scenario of [
  {
    name: 'SD WebUI',
    settings: sdSettings(),
    expectedUrl: 'https://sd.example/sdapi/v1/txt2img',
    expectedError: 'SD WebUI 请求失败（HTTP 502）',
  },
  {
    name: 'NovelAI',
    settings: naiSettings(),
    expectedUrl: 'https://image.novelai.net/ai/generate-image',
    expectedError: 'NovelAI 请求失败（HTTP 502）',
  },
  {
    name: 'NovelAI 格式自定义 API',
    settings: naiCustomSettings(),
    expectedUrl: 'https://relay.example/nai/generate',
    expectedError: 'NovelAI 格式自定义 API 请求失败（HTTP 502）',
  },
  {
    name: 'ComfyUI',
    settings: comfySettings(),
    expectedUrl: 'https://comfy.example/prompt',
    expectedError: 'ComfyUI 请求失败（HTTP 502）',
  },
  {
    name: '自定义 API',
    settings: customSettings(),
    expectedUrl: 'https://images.example/v1/images',
    expectedError: '自定义 API 请求失败（HTTP 502）',
  },
]) {
  test(`/api/image-gen redacts ${scenario.name} upstream error bodies from responses and console output`, async t => {
    const upstreamBody = 'debug Bearer sk-upstream-secret http://10.0.0.8/internal';
    const harness = createImageGenHarness(t, {
      imageGenSettings: scenario.settings,
      safeFetchImpl: async url => {
        assert.equal(url, scenario.expectedUrl);
        return new Response(upstreamBody, { status: 502 });
      },
    });

    const { result: response, calls } = await withCapturedConsoleError(
      () => harness.post({ prompt: 'cat' }),
    );
    const body = await response.json();
    const observableOutput = `${JSON.stringify(body)}\n${calls.join('\n')}`;

    assert.equal(response.status, 500);
    assert.equal(body.error, scenario.expectedError);
    assert.doesNotMatch(observableOutput, /sk-upstream-secret/);
    assert.doesNotMatch(observableOutput, /Bearer/);
    assert.doesNotMatch(observableOutput, /10\.0\.0\.8/);
    assert.doesNotMatch(observableOutput, /\/internal/);
  });
}

test('/api/image-gen rejects disabled saved settings before override can re-enable or call upstream', async t => {
  const harness = createImageGenHarness(t, {
    imageGenSettings: customSettings({ enabled: false }),
    safeFetchImpl: () => {
      throw new Error('safeFetch should not be called when saved image_gen is disabled');
    },
  });

  const response = await harness.post({
    prompt: 'cat',
    override: {
      enabled: true,
      engine: 'custom',
      custom_url: 'https://attacker.example/v1/images',
      custom_api_key: 'attacker-key',
    },
  });
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.equal(body.error, '生图功能未启用，请先在设置中开启');
  assert.deepEqual(harness.safeFetchCalls, []);
  harness.assertNoOutput();
});

test('/api/image-gen rejects non-object request bodies before loading settings', async () => {
  const request = new NextRequest('http://test.local/api/image-gen', { method: 'POST', body: '[]' });
  const response = await handleImageGeneration(request, () => assert.fail('unexpected settings read'));
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.equal(body.error, 'Invalid request body');
});

test('/api/image-gen rejects unsafe override configuration fields', async t => {
  const harness = createImageGenHarness(t, {
    imageGenSettings: customSettings(),
    safeFetchImpl: () => {
      throw new Error('safeFetch should not be called for invalid override');
    },
  });

  const response = await harness.post({
    prompt: 'cat',
    override: {
      api_base: 'https://attacker.example',
      nai_api_key: 'attacker-key',
      nai_custom_url: 'https://attacker.example/ai/generate-image',
      custom_url: 'https://attacker.example/v1/images',
    },
  });
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.equal(body.error, 'Invalid request body');
  assert.deepEqual(harness.safeFetchCalls, []);
  harness.assertNoOutput();
});

test('/api/image-gen stops no-Content-Length remote image streams after MAX_IMAGE_SIZE is exceeded', async t => {
  const tenMb = new Uint8Array(10 * 1024 * 1024);
  let imageStreamCancelled = false;
  const imageStream = streamResponse(
    [tenMb, tenMb, tenMb, tenMb],
    { onCancel: () => { imageStreamCancelled = true; } },
  );
  const harness = createImageGenHarness(t, {
    imageGenSettings: customSettings(),
    safeFetchImpl: async url => {
      if (url === 'https://images.example/v1/images') {
        return new Response(JSON.stringify({ data: [{ url: 'https://cdn.example/huge.png' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://cdn.example/huge.png') {
        return imageStream.response;
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  const response = await withSilencedConsoleError(() => harness.post({ prompt: 'cat' }));
  const body = await response.json();

  assert.equal(response.status, 500);
  assert.match(body.error, /响应体过大/);
  assert.ok(imageStream.getPulls() < 5);
  assert.equal(imageStreamCancelled, true);
  harness.assertNoOutput();
});

test('/api/image-gen stops no-Content-Length NovelAI responses after MAX_IMAGE_SIZE is exceeded', async t => {
  const tenMb = new Uint8Array(10 * 1024 * 1024);
  let naiStreamCancelled = false;
  const naiStream = streamResponse(
    [tenMb, tenMb, tenMb, tenMb],
    {
      contentType: 'application/zip',
      onCancel: () => { naiStreamCancelled = true; },
    },
  );
  const harness = createImageGenHarness(t, {
    imageGenSettings: naiSettings(),
    safeFetchImpl: async url => {
      assert.equal(url, 'https://image.novelai.net/ai/generate-image');
      return naiStream.response;
    },
  });

  const response = await withSilencedConsoleError(() => harness.post({ prompt: 'cat' }));
  const body = await response.json();

  assert.equal(response.status, 500);
  assert.match(body.error, /NovelAI 响应过大/);
  assert.ok(naiStream.getPulls() < 5);
  assert.equal(naiStreamCancelled, true);
  harness.assertNoOutput();
});

for (const [name, result] of [
  ['data[].b64_json', image => ({ data: [{ b64_json: image, url: 'https://unused.example' }] })],
  ['images[]', image => ({ images: [image] })],
  ['image', image => ({ image })],
]) {
  test(`/api/image-gen accepts custom ${name} without a second download`, async t => {
    const harness = createImageGenHarness(t, {
      imageGenSettings: customSettings({ quality_tags: 'vivid' }),
      safeFetchImpl: async () => Response.json(result(pngBytes().toString('base64'))),
    });

    const response = await harness.post({ prompt: 'cat', override: { custom_size: '1024x1536' } });
    assert.equal(response.status, 200);
    harness.assertSavedPng((await response.json()).url);
    assert.equal(harness.safeFetchCalls.length, 1);
    const { url, init } = harness.safeFetchCalls[0];
    assert.equal(url, 'https://images.example/v1/images');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, 'Bearer custom-secret');
    assert.deepEqual(JSON.parse(init.body), {
      model: 'img-model', prompt: 'vivid, cat', n: 1, size: '1024x1536', response_format: 'b64_json',
    });
  });
}

test('/api/image-gen still persists normal small remote images', async t => {
  const smallImage = streamResponse([pngBytes()]);
  const harness = createImageGenHarness(t, {
    imageGenSettings: customSettings(),
    safeFetchImpl: async url => {
      if (url === 'https://images.example/v1/images') {
        return new Response(JSON.stringify({ data: [{ url: 'https://cdn.example/small.png' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://cdn.example/small.png') {
        return smallImage.response;
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  const response = await harness.post({ prompt: 'cat' });
  const body = await response.json();

  assert.equal(response.status, 200);
  harness.assertSavedPng(body.url);
  assert.equal(smallImage.getPulls(), 2);
});

test('/api/image-gen persists first-party images inside the character directory', async t => {
  const harness = createImageGenHarness(t, {
    imageGenSettings: sdSettings(),
    safeFetchImpl: async () => new Response(JSON.stringify({
      images: [Buffer.from(pngBytes()).toString('base64')],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  });

  const response = await harness.post({
    prompt: 'character portrait',
    character_id: 'char_A-12',
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  harness.assertSavedPng(body.url, 'char_A-12');
});

test('/api/image-gen rejects unsafe character directory segments before calling upstream', async t => {
  const harness = createImageGenHarness(t, {
    imageGenSettings: sdSettings(),
    safeFetchImpl: async () => {
      throw new Error('safeFetch should not be called for an unsafe character id');
    },
  });

  const response = await harness.post({
    prompt: 'character portrait',
    character_id: '../escape',
  });
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.equal(body.error, 'Invalid request body');
  assert.deepEqual(harness.safeFetchCalls, []);
  harness.assertNoOutput();
});

test('/api/image-gen sends the exact SD WebUI txt2img payload with a composed signal', async t => {
  let capturedInit;
  const harness = createImageGenHarness(t, {
    imageGenSettings: sdSettings({
      quality_tags: 'masterpiece, best quality',
      sd_negative_prompt: 'saved negative',
      sd_steps: 28,
      sd_cfg_scale: 6.5,
      sd_width: 640,
      sd_height: 960,
      sd_sampler: 'DPM++ 2M',
      generate_timeout_ms: 5000,
    }),
    safeFetchImpl: async (url, init) => {
      assert.equal(url, 'https://sd.example/sdapi/v1/txt2img');
      capturedInit = init;
      return new Response(JSON.stringify({
        images: [Buffer.from(pngBytes()).toString('base64')],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const response = await harness.post({
    prompt: '1girl, rainy library',
    negative_prompt: 'request negative',
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  harness.assertSavedPng(body.url);
  assert.equal(capturedInit.method, 'POST');
  assert.equal(capturedInit.headers['Content-Type'], 'application/json');
  assert.ok(capturedInit.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(capturedInit.body), {
    prompt: 'masterpiece, best quality, 1girl, rainy library',
    negative_prompt: 'request negative',
    steps: 28,
    cfg_scale: 6.5,
    width: 640,
    height: 960,
    sampler_name: 'DPM++ 2M',
    batch_size: 1,
    n_iter: 1,
  });
});

test('/api/image-gen sends NovelAI V5 v4_prompt with character captions', async t => {
  let capturedBody;
  const harness = createImageGenHarness(t, {
    imageGenSettings: naiSettings({
      nai_model: 'nai-diffusion-5-full',
      nai_artist_tags: 'artist:foo',
      quality_tags: 'very aesthetic',
      nai_negative_prompt: 'saved-neg',
      nai_width: 832,
      nai_height: 1216,
      nai_scale: 7,
      nai_cfg_rescale: 0,
      nai_sampler: 'k_euler_ancestral',
      nai_noise_schedule: 'karras',
      nai_steps: 23,
    }),
    safeFetchImpl: async (url, init) => {
      assert.equal(url, 'https://image.novelai.net/ai/generate-image');
      capturedBody = JSON.parse(init.body);
      return new Response(pngBytes(), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    },
  });

  const response = await harness.post({
    prompt: 'Prompt:\n1girl, from side\n\nCharacter 1:\ngirl, silver hair',
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  harness.assertSavedPng(body.url);
  assert.equal(capturedBody.model, 'nai-diffusion-5-full');
  assert.equal(capturedBody.parameters.params_version, 4);
  assert.equal(capturedBody.parameters.autoSmea, false);
  assert.equal(
    capturedBody.parameters.v4_prompt.caption.base_caption,
    'artist:foo, very aesthetic, 1girl, from side',
  );
  assert.equal(
    capturedBody.parameters.v4_prompt.caption.char_captions[0].char_caption,
    'girl, silver hair',
  );
});

test('/api/image-gen sends the same NovelAI request to the custom API with only its own key', async t => {
  const shared = {
    nai_model: 'nai-diffusion-5-full',
    nai_artist_tags: 'artist:foo',
    quality_tags: 'very aesthetic',
    nai_negative_prompt: 'saved-neg',
    nai_steps: 23,
  };
  const requestBody = { prompt: 'Prompt:\n1girl\n\nCharacter 1:\ngirl, silver hair', negative_prompt: 'neg' };
  const run = async imageGenSettings => {
    const harness = createImageGenHarness(t, {
      imageGenSettings,
      safeFetchImpl: async () => new Response(pngBytes(), { status: 200, headers: { 'content-type': 'image/png' } }),
    });
    const response = await harness.post(requestBody);
    assert.equal(response.status, 200);
    harness.assertSavedPng((await response.json()).url);
    assert.equal(harness.safeFetchCalls.length, 1);
    const { url, init } = harness.safeFetchCalls[0];
    const body = JSON.parse(init.body);
    // 随机种子每次不同，其余字段必须一致
    delete body.parameters.seed;
    delete body.parameters.extra_noise_seed;
    return { url, headers: init.headers, body };
  };

  const official = await run(naiSettings(shared));
  const custom = await run(naiCustomSettings(shared));

  assert.equal(official.url, 'https://image.novelai.net/ai/generate-image');
  assert.equal(official.headers.Authorization, 'Bearer nai-secret');
  assert.equal(custom.url, 'https://relay.example/nai/generate');
  assert.equal(custom.headers.Authorization, 'Bearer relay-secret');
  assert.deepEqual(custom.body, official.body);

  const keyless = await run(naiCustomSettings({ ...shared, nai_custom_api_key: '' }));
  assert.equal('Authorization' in keyless.headers, false);
});

test('/api/image-gen accepts the first base64 image in NovelAI JSON output', async t => {
  const harness = createImageGenHarness(t, {
    imageGenSettings: naiSettings(),
    safeFetchImpl: async () => Response.json({ output: [pngBytes().toString('base64'), 'unused'] }),
  });

  const response = await harness.post({ prompt: 'cat' });
  assert.equal(response.status, 200);
  harness.assertSavedPng((await response.json()).url);
});

test('/api/image-gen unpacks zip responses from the NovelAI-format custom API', async t => {
  const JSZip = require('jszip');
  const zip = new JSZip();
  zip.file('image_0.png', pngBytes());
  const archive = await zip.generateAsync({ type: 'nodebuffer' });
  const harness = createImageGenHarness(t, {
    imageGenSettings: naiCustomSettings({ nai_custom_url: 'https://relay.example' }),
    safeFetchImpl: async url => {
      assert.equal(url, 'https://relay.example/ai/generate-image');
      return new Response(archive, { status: 200, headers: { 'content-type': 'application/x-zip-compressed' } });
    },
  });

  const response = await harness.post({ prompt: 'cat' });
  assert.equal(response.status, 200);
  harness.assertSavedPng((await response.json()).url);
});

test('/api/image-gen reports a missing NovelAI-format custom API URL without calling upstream', async t => {
  const harness = createImageGenHarness(t, {
    imageGenSettings: naiCustomSettings({ nai_custom_url: '' }),
    safeFetchImpl: () => {
      throw new Error('safeFetch should not be called without a custom URL');
    },
  });

  const response = await withSilencedConsoleError(() => harness.post({ prompt: 'cat' }));
  const body = await response.json();

  assert.equal(response.status, 500);
  assert.equal(body.error, '请先在设置中填写 NovelAI 格式自定义 API 的地址');
  assert.deepEqual(harness.safeFetchCalls, []);
});

test('/api/image-gen enforces NovelAI V5 Medium fixed parameters even with overrides', async t => {
  let capturedBody;
  const harness = createImageGenHarness(t, {
    imageGenSettings: naiSettings({
      nai_model: 'nai-diffusion-5-full-medium',
      nai_artist_tags: 'artist:foo',
      quality_tags: 'very aesthetic',
      nai_negative_prompt: 'saved-neg',
      nai_width: 832,
      nai_height: 1216,
      nai_scale: 7,
      nai_cfg_rescale: 0.3,
      nai_sampler: 'k_dpmpp_2m',
      nai_noise_schedule: 'native',
      nai_steps: 28,
    }),
    safeFetchImpl: async (url, init) => {
      assert.equal(url, 'https://image.novelai.net/ai/generate-image');
      capturedBody = JSON.parse(init.body);
      return new Response(pngBytes(), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    },
  });

  const response = await harness.post({
    prompt: 'Prompt:\n1girl, smile\n\nCharacter 1:\ngirl, silver hair',
    negative_prompt: 'custom-neg',
    override: {
      nai_steps: 32,
      nai_sampler: 'k_euler',
      nai_noise_schedule: 'exponential',
      nai_cfg_rescale: 0.5,
      nai_scale: 5.5,
      nai_negative_prompt: 'override-neg',
    },
  });

  assert.equal(response.status, 200);
  harness.assertSavedPng((await response.json()).url);
  assert.equal(capturedBody.model, 'nai-diffusion-5-full-medium');
  assert.equal(capturedBody.parameters.params_version, 4);
  assert.equal(capturedBody.parameters.steps, 14);
  assert.equal(capturedBody.parameters.sampler, 'k_euler_ancestral');
  assert.equal(capturedBody.parameters.noise_schedule, 'karras');
  assert.equal(capturedBody.parameters.cfg_rescale, 0);
  assert.equal(capturedBody.parameters.scale, 5.5);
  assert.doesNotMatch(capturedBody.parameters.negative_prompt, /saved-neg|custom-neg|override-neg/);
  assert.equal(
    capturedBody.parameters.v4_negative_prompt.caption.base_caption,
    capturedBody.parameters.negative_prompt,
  );
});

test('/api/image-gen aborts a stalled SD WebUI request at generate_timeout_ms', async t => {
  let upstreamSignal;
  const harness = createImageGenHarness(t, {
    imageGenSettings: sdSettings({ generate_timeout_ms: 40 }),
    safeFetchImpl: async (_url, init) => {
      upstreamSignal = init.signal;
      return rejectWhenAborted(init.signal, 'SD WebUI');
    },
  });

  const response = await withSilencedConsoleError(
    () => harness.post({ prompt: 'stalled sd request' }),
  );
  const body = await response.json();

  assert.equal(response.status, 500);
  assert.match(body.error, /SD WebUI 出图超时或已取消/);
  assert.equal(upstreamSignal.aborted, true);
  harness.assertNoOutput();
});

test('/api/image-gen checks ComfyUI workflow size in UTF-8 bytes only when in use', async t => {
  const comfyui_workflow = JSON.stringify({ text: '海'.repeat(22000) });
  const harness = createImageGenHarness(t, {
    imageGenSettings: comfySettings({ comfyui_workflow }),
    safeFetchImpl: () => assert.fail('unexpected upstream request'),
  });

  const response = await harness.post({ prompt: 'cat' });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /ComfyUI 工作流过大/);
  assert.deepEqual(harness.safeFetchCalls, []);
  harness.assertNoOutput();

  const sd = createImageGenHarness(t, {
    imageGenSettings: sdSettings({ comfyui_workflow }),
    safeFetchImpl: async () => Response.json({ images: [pngBytes().toString('base64')] }),
  });
  const sdResponse = await sd.post({ prompt: 'cat' });
  assert.equal(sdResponse.status, 200);
  sd.assertSavedPng((await sdResponse.json()).url);
});

test('/api/image-gen retries temporary ComfyUI history failures and pending results', async t => {
  const history = [
    new Response(null, { status: 503 }),
    Response.json({}),
    Response.json({ job: { status: { completed: false }, outputs: {} } }),
    Response.json({ job: { status: { completed: true }, outputs: { '9': { images: [{ filename: 'a & b.png', subfolder: 'a/b' }] } } } }),
  ];
  const waits = [];
  const harness = createImageGenHarness(t, {
    imageGenSettings: comfySettings(),
    delay: async (ms, signal) => {
      waits.push(signal);
      await immediatePoll(ms, signal);
    },
    safeFetchImpl: async url => {
      if (url === 'https://comfy.example/prompt') return Response.json({ prompt_id: 'job' });
      if (url === 'https://comfy.example/history/job' && history.length) return history.shift();
      if (url === 'https://comfy.example/view?filename=a%20%26%20b.png&subfolder=a%2Fb&type=output') {
        return new Response(pngBytes());
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  const response = await harness.post({ prompt: 'cat' });
  assert.equal(response.status, 200);
  harness.assertSavedPng((await response.json()).url);
  assert.equal(waits.length, 4);
  for (const signal of waits) assert.equal(signal, harness.safeFetchCalls[0].init.signal);
  assert.equal(harness.safeFetchCalls.length, 6);
});

test('/api/image-gen rejects invalid ComfyUI job IDs before polling', async t => {
  for (const body of [
    null,
    {},
    { prompt_id: '  ' },
    { prompt_id: 123 },
    { prompt_id: '.' },
    { prompt_id: '..' },
    { prompt_id: '../view' },
    { prompt_id: '..\\admin' },
    { prompt_id: 'a/b' },
    { prompt_id: 'job?x=1' },
    { prompt_id: 'job#frag' },
    { prompt_id: ' job ' },
  ]) {
    const harness = createImageGenHarness(t, {
      imageGenSettings: comfySettings(),
      delay: immediatePoll,
      safeFetchImpl: async url => {
        if (url.endsWith('/prompt')) return Response.json(body);
        throw new Error(`unexpected url: ${url}`);
      },
    });
    const response = await withSilencedConsoleError(() => harness.post({ prompt: 'cat' }));
    assert.equal(response.status, 500);
    assert.equal((await response.json()).error, 'ComfyUI 未返回有效的任务 ID');
    assert.equal(harness.safeFetchCalls.length, 1);
    harness.assertNoOutput();
  }
});

test('/api/image-gen stops polling when a completed ComfyUI job has no images', async t => {
  for (const job of [
    { status: { completed: true } },
    { status: { completed: true, status_str: 'success' }, outputs: {} },
    { status: { status_str: 'success' }, outputs: { '9': { images: [{ filename: '  ' }] } } },
  ]) {
    const harness = createImageGenHarness(t, {
      imageGenSettings: comfySettings(),
      delay: immediatePoll,
      safeFetchImpl: async url => {
        if (url.endsWith('/prompt')) return Response.json({ prompt_id: 'constructor' });
        if (url.endsWith('/history/constructor') && harness.safeFetchCalls.length === 2) return Response.json(null);
        if (url.endsWith('/history/constructor') && harness.safeFetchCalls.length === 3) return Response.json({});
        if (url.endsWith('/history/constructor') && harness.safeFetchCalls.length === 4) return Response.json({ constructor: job });
        throw new Error(`unexpected url: ${url}`);
      },
    });
    const response = await withSilencedConsoleError(() => harness.post({ prompt: 'cat' }));
    assert.equal(response.status, 500);
    assert.equal((await response.json()).error, 'ComfyUI 任务已完成，但没有输出图片');
    assert.equal(harness.safeFetchCalls.length, 4);
    harness.assertNoOutput();
  }
});

test('/api/image-gen stops polling after ComfyUI reports a failed job', async t => {
  const harness = createImageGenHarness(t, {
    imageGenSettings: comfySettings(),
    delay: immediatePoll,
    safeFetchImpl: async url => {
      if (url.endsWith('/prompt')) return Response.json({ prompt_id: 'job' });
      if (url.endsWith('/history/job') && harness.safeFetchCalls.length === 2) {
        return Response.json({ job: { status: { status_str: 'error' } } });
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  const response = await withSilencedConsoleError(() => harness.post({ prompt: 'cat' }));
  assert.equal(response.status, 500);
  assert.equal((await response.json()).error, 'ComfyUI 生成失败');
  assert.equal(harness.safeFetchCalls.length, 2);
  harness.assertNoOutput();
});

test('/api/image-gen writes ComfyUI prompt placeholders through parsed JSON values', async t => {
  let queuedWorkflow = null;
  const smallImage = streamResponse([pngBytes()]);
  const harness = createImageGenHarness(t, {
    delay: immediatePoll,
    imageGenSettings: comfySettings({
      comfyui_workflow: JSON.stringify({
        '6': { class_type: 'CLIPTextEncode', inputs: { text: '{{positive_prompt}}' } },
        '7': { class_type: 'CLIPTextEncode', inputs: { text: '{{negative_prompt}}' } },
      }),
    }),
    safeFetchImpl: async (url, init) => {
      if (url === 'https://comfy.example/prompt') {
        queuedWorkflow = JSON.parse(init.body).prompt;
        return new Response(JSON.stringify({ prompt_id: 'prompt-a' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://comfy.example/history/prompt-a') {
        return new Response(JSON.stringify({
          'prompt-a': {
            outputs: {
              '9': {
                images: [{ filename: 'image.png', subfolder: '', type: 'output' }],
              },
            },
          },
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://comfy.example/view?filename=image.png&subfolder=&type=output') {
        return smallImage.response;
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  const response = await harness.post({
    prompt: 'line one\nline two \\ slash "quote"',
    negative_prompt: 'bad\nline \\ slash "quote"',
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  harness.assertSavedPng(body.url);
  assert.equal(queuedWorkflow['6'].inputs.text, 'line one\nline two \\ slash "quote"');
  assert.equal(queuedWorkflow['7'].inputs.text, 'bad\nline \\ slash "quote"');
});

test('/api/image-gen applies generate_timeout_ms to NovelAI through an abort signal', async t => {
  const clientController = new AbortController();
  let upstreamSignal = null;
  const harness = createImageGenHarness(t, {
    imageGenSettings: naiSettings({ generate_timeout_ms: 40 }),
    safeFetchImpl: async (url, init) => {
      assert.equal(url, 'https://image.novelai.net/ai/generate-image');
      upstreamSignal = init?.signal ?? null;
      return rejectWhenAborted(upstreamSignal, 'NovelAI');
    },
  });

  const response = await withSilencedConsoleError(() => harness.post(
    { prompt: 'cat' },
    clientController.signal,
  ));
  const body = await response.json();

  assert.equal(response.status, 500);
  assert.match(body.error, /NovelAI 出图超时/);
  assert.ok(upstreamSignal instanceof AbortSignal);
  assert.equal(upstreamSignal.aborted, true);
});

test('/api/image-gen reuses the custom engine deadline signal for a returned image URL download', async t => {
  const signals = [];
  const harness = createImageGenHarness(t, {
    imageGenSettings: customSettings({ generate_timeout_ms: 5000 }),
    safeFetchImpl: async (url, init) => {
      signals.push(init?.signal ?? null);
      if (url === 'https://images.example/v1/images') {
        return new Response(JSON.stringify({ data: [{ url: 'https://cdn.example/image.png' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://cdn.example/image.png') {
        assert.equal(new Headers(init.headers).has('authorization'), false);
        return streamResponse([pngBytes()]).response;
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  const response = await harness.post({ prompt: 'cat' });
  assert.equal(response.status, 200);
  harness.assertSavedPng((await response.json()).url);
  assert.ok(signals[0] instanceof AbortSignal);
  assert.equal(signals[1], signals[0]);
});

for (const engine of ['custom', 'comfyui']) {
  for (const stage of ['headers', 'body']) {
    test(`/api/image-gen retains the ${engine} total deadline during stalled download ${stage}`, async t => {
      const client = new AbortController();
      let downloadSignal;
      let bodyCancelled = false;
      const harness = createImageGenHarness(t, {
        delay: engine === 'comfyui' ? immediatePoll : undefined,
        imageGenSettings: engine === 'custom'
          ? customSettings({ generate_timeout_ms: 50 })
          : comfySettings({ generate_timeout_ms: 50 }),
        safeFetchImpl: async (url, init) => {
          if (url === 'https://images.example/v1/images') return Response.json({ data: [{ url: 'https://cdn.example/stalled.png' }] });
          if (url.endsWith('/prompt')) return Response.json({ prompt_id: 'deadline' });
          if (url.endsWith('/history/deadline')) return Response.json({ deadline: { outputs: { '9': { images: [{ filename: 'stalled.png' }] } } } });
          downloadSignal = init.signal;
          if (stage === 'headers') return rejectWhenAborted(init.signal, 'stalled download');
          return new Response(new ReadableStream({ cancel() { bodyCancelled = true; } }), {
            headers: { 'content-type': 'image/png' },
          });
        },
      });
      try {
        const pending = withSilencedConsoleError(() => harness.post({ prompt: 'cat' }, client.signal));
        const response = await raceWithTimeout(pending, null);
        assert.ok(response, '下载必须在总截止时间内结束');
        assert.equal(response.status, 500);
        assert.match((await response.json()).error, /出图超时/);
        assert.equal(downloadSignal.aborted, true);
        if (stage === 'body') assert.equal(bodyCancelled, true);
        harness.assertNoOutput();
      } finally { client.abort(); }
    });
  }
}

test('/api/image-gen aborts a stalled NovelAI response body at the configured deadline', async t => {
  let responseBodyCancelled = false;
  const stalledBody = new ReadableStream({
    cancel() {
      responseBodyCancelled = true;
    },
  });
  const harness = createImageGenHarness(t, {
    imageGenSettings: naiSettings({ generate_timeout_ms: 40 }),
    safeFetchImpl: async url => {
      assert.equal(url, 'https://image.novelai.net/ai/generate-image');
      return new Response(stalledBody, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    },
  });

  const result = await withSilencedConsoleError(() => raceWithTimeout(
    harness.post({ prompt: 'cat' }),
    'still-reading',
  ));

  assert.notEqual(result, 'still-reading');
  const body = await result.json();
  assert.equal(result.status, 500);
  assert.match(body.error, /NovelAI 出图超时/);
  assert.equal(responseBodyCancelled, true);
});

test('/api/image-gen reuses one ComfyUI deadline signal for prompt, history, and view requests', async t => {
  const signals = new Map();
  const smallImage = streamResponse([pngBytes()]);
  const harness = createImageGenHarness(t, {
    delay: immediatePoll,
    imageGenSettings: comfySettings({ generate_timeout_ms: 5000 }),
    safeFetchImpl: async (url, init) => {
      if (url === 'https://comfy.example/prompt') {
        signals.set('prompt', init?.signal ?? null);
        return new Response(JSON.stringify({ prompt_id: 'prompt-signal' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://comfy.example/history/prompt-signal') {
        signals.set('history', init?.signal ?? null);
        return new Response(JSON.stringify({
          'prompt-signal': {
            outputs: {
              '9': {
                images: [{ filename: 'signal.png', subfolder: '', type: 'output' }],
              },
            },
          },
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://comfy.example/view?filename=signal.png&subfolder=&type=output') {
        signals.set('view', init?.signal ?? null);
        return smallImage.response;
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  const response = await harness.post({ prompt: 'cat' });
  const body = await response.json();

  assert.equal(response.status, 200);
  harness.assertSavedPng(body.url);
  assert.ok(signals.get('prompt') instanceof AbortSignal);
  assert.equal(signals.get('history'), signals.get('prompt'));
  assert.equal(signals.get('view'), signals.get('prompt'));
});

test('/api/image-gen aborts the ComfyUI wait stage when the configured deadline expires', async t => {
  const harness = createImageGenHarness(t, {
    imageGenSettings: comfySettings({ generate_timeout_ms: 40 }),
    safeFetchImpl: async url => {
      if (url === 'https://comfy.example/prompt') {
        return new Response(JSON.stringify({ prompt_id: 'prompt-timeout' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`wait should have been aborted before requesting ${url}`);
    },
  });

  const routePromise = withSilencedConsoleError(
    () => harness.post({ prompt: 'cat' }),
  );
  const result = await raceWithTimeout(routePromise, 'still-waiting');

  assert.notEqual(result, 'still-waiting');
  const body = await result.json();
  assert.equal(result.status, 500);
  assert.match(body.error, /ComfyUI 出图超时/);
  assert.deepEqual(harness.safeFetchCalls.map(call => call.url), ['https://comfy.example/prompt']);
});

test('/api/image-gen aborts the ComfyUI wait stage immediately when the client disconnects', async t => {
  const clientController = new AbortController();
  let abortTimer;
  t.after(() => clearTimeout(abortTimer));
  const harness = createImageGenHarness(t, {
    imageGenSettings: comfySettings({ generate_timeout_ms: 5000 }),
    safeFetchImpl: async url => {
      if (url === 'https://comfy.example/prompt') {
        abortTimer = setTimeout(() => clientController.abort(), 25);
        return new Response(JSON.stringify({ prompt_id: 'prompt-client-abort' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`wait should have been aborted before requesting ${url}`);
    },
  });

  const routePromise = withSilencedConsoleError(() => harness.post(
    { prompt: 'cat' },
    clientController.signal,
  ));
  const result = await raceWithTimeout(routePromise, 'still-waiting');

  assert.notEqual(result, 'still-waiting');
  const body = await result.json();
  assert.equal(result.status, 500);
  assert.match(body.error, /ComfyUI 出图超时/);
  assert.deepEqual(harness.safeFetchCalls.map(call => call.url), ['https://comfy.example/prompt']);
});

test('the default image transport rejects non-HTTP URLs on submit and download', async () => {
  const { createImageClient } = require('../src/lib/image-generation/client.ts');
  const client = createImageClient('test', new AbortController().signal, {});
  const url = 'data:text/plain,not-an-upstream';
  await assert.rejects(client.post(url, {}), /http\/https/);
  await assert.rejects(client.download(url), /http\/https/);
  await assert.rejects(client.download('invalid?token=private-test-marker'), /^Error: URL 格式无效，仅允许 http\/https 协议$/);
});

test('direct image generation rejects unsafe character paths before submitting', async () => {
  const { generateImage } = require('../src/lib/image-generation/index.ts');
  let sent = false;
  await assert.rejects(
    generateImage(sdSettings(), { prompt: 'cat', characterId: '../escape' }, {
      transport: async () => { sent = true; throw new Error('unexpected request'); },
    }),
    /Invalid generated character directory/,
  );
  assert.equal(sent, false);
});

test('/api/image-gen keeps malformed upstream bodies, URLs and stream errors private', async t => {
  const secret = 'private-test-marker';
  for (const safeFetchImpl of [
    async () => new Response(secret),
    async () => { throw new Error('URL 格式无效: ' + secret); },
    async () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error(secret)); },
    })),
  ]) {
    const harness = createImageGenHarness(t, { imageGenSettings: sdSettings(), safeFetchImpl });
    const { result, calls } = await withCapturedConsoleError(() => harness.post({ prompt: 'cat' }));
    assert.equal(result.status, 500);
    assert.doesNotMatch(await result.text() + calls.join(''), /private-test-marker/);
    harness.assertNoOutput();
  }
});

test('/api/image-gen cancels rejected responses before reading their bodies', async t => {
  for (const status of [200, 502]) {
    let cancelled = false;
    const harness = createImageGenHarness(t, {
      imageGenSettings: naiSettings(),
      safeFetchImpl: async () => new Response(new ReadableStream({
        cancel() { cancelled = true; },
      }), { status, headers: { 'content-length': String(20 * 1024 * 1024 + 1) } }),
    });
    const result = await withSilencedConsoleError(() => harness.post({ prompt: 'cat' }));
    assert.equal(result.status, 500);
    assert.match((await result.json()).error, status === 200 ? /响应过大/ : /HTTP 502/);
    assert.equal(cancelled, true);
    harness.assertNoOutput();
  }
});

test('/api/image-gen cancels a stalled SD JSON body on client disconnect', async t => {
  const client = new AbortController();
  let cancelled = false;
  const harness = createImageGenHarness(t, {
    imageGenSettings: sdSettings(),
    safeFetchImpl: async () => new Response(new ReadableStream({
      pull() { setImmediate(() => client.abort()); },
      cancel() { cancelled = true; },
    })),
  });
  const response = await withSilencedConsoleError(() => harness.post({ prompt: 'cat' }, client.signal));
  assert.equal(response.status, 500);
  assert.match((await response.json()).error, /SD WebUI 出图超时或已取消/);
  assert.equal(cancelled, true);
  harness.assertNoOutput();
});

test('/api/image-gen checks the decompressed size of the first NovelAI file', async t => {
  const JSZip = require('jszip');
  const zip = new JSZip();
  zip.file('nested/large.png', Buffer.alloc(20 * 1024 * 1024 + 1));
  const archive = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const harness = createImageGenHarness(t, {
    imageGenSettings: naiSettings(),
    safeFetchImpl: async () => new Response(archive),
  });
  const response = await withSilencedConsoleError(() => harness.post({ prompt: 'cat' }));
  assert.equal(response.status, 500);
  assert.match((await response.json()).error, /图片过大/);
  harness.assertNoOutput();
});

test('image generation timeout settings describe the full pipeline for every engine', () => {
  const translations = fs.readFileSync(path.join(root, 'src/lib/i18n.ts'), 'utf8');
  const types = fs.readFileSync(path.join(root, 'src/types/index.ts'), 'utf8');

  assert.match(translations, /'settings\.imageGenTimeoutHint': '所有生图引擎/);
  assert.match(translations, /'settings\.imageGenTimeoutHint': 'Maximum total wait for all image generation engines/);
  assert.match(types, /适用于所有生图引擎/);
});

for (const scenario of [
  {
    name: 'SD WebUI',
    settings: sdSettings(),
    label: 'SD WebUI',
    makeFetch: streamFactory => async url => {
      assert.equal(url, 'https://sd.example/sdapi/v1/txt2img');
      return streamFactory();
    },
  },
  {
    name: 'ComfyUI /prompt',
    settings: comfySettings(),
    label: 'ComfyUI',
    makeFetch: streamFactory => async url => {
      assert.equal(url, 'https://comfy.example/prompt');
      return streamFactory();
    },
  },
  {
    name: 'ComfyUI /history',
    settings: comfySettings(),
    label: 'ComfyUI',
    delay: immediatePoll,
    makeFetch: streamFactory => async url => {
      if (url === 'https://comfy.example/prompt') {
        return Response.json({ prompt_id: 'prompt-oversized' });
      }
      assert.equal(url, 'https://comfy.example/history/prompt-oversized');
      return streamFactory();
    },
  },
  {
    name: 'Custom API',
    settings: customSettings(),
    label: '自定义 API',
    makeFetch: streamFactory => async url => {
      assert.equal(url, 'https://images.example/v1/images');
      return streamFactory();
    },
  },
]) {
  test(`/api/image-gen rejects and cancels ${scenario.name} JSON responses with oversized Content-Length`, async t => {
    const { MAX_JSON_RESPONSE_SIZE } = require('../src/lib/image-generation/client.ts');
    let cancelled = false;
    let pulled = false;
    const harness = createImageGenHarness(t, {
      imageGenSettings: scenario.settings,
      delay: scenario.delay,
      safeFetchImpl: scenario.makeFetch(() => new Response(new ReadableStream({
        pull() { pulled = true; },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-length': String(MAX_JSON_RESPONSE_SIZE + 1),
        },
      })),
    });

    const response = await withSilencedConsoleError(() => harness.post({ prompt: 'cat' }));
    const body = await response.json();

    assert.equal(response.status, 500);
    assert.match(body.error, new RegExp(`${scenario.label} 响应过大:.*超过上限 ${MAX_JSON_RESPONSE_SIZE}`));
    assert.equal(cancelled, true);
    assert.equal(pulled, false);
    harness.assertNoOutput();
  });

  test(`/api/image-gen cancels chunked ${scenario.name} JSON responses exceeding MAX_JSON_RESPONSE_SIZE`, async t => {
    const { MAX_JSON_RESPONSE_SIZE } = require('../src/lib/image-generation/client.ts');
    const chunk = new Uint8Array(10 * 1024 * 1024);
    chunk.fill(0x41); // 'A'
    const secretPrefix = Buffer.from('{"secret":"private-json-fragment","pad":"');
    let cancelled = false;
    let stream;
    const harness = createImageGenHarness(t, {
      imageGenSettings: scenario.settings,
      delay: scenario.delay,
      safeFetchImpl: scenario.makeFetch(() => {
        stream = streamResponse(
          [secretPrefix, chunk, chunk, chunk, chunk, chunk, chunk],
          {
            contentType: 'application/json',
            onCancel: () => { cancelled = true; },
          },
        );
        return stream.response;
      }),
    });

    const { result: response, calls } = await withCapturedConsoleError(() => harness.post({ prompt: 'cat' }));
    const body = await response.json();
    const observableOutput = `${JSON.stringify(body)}\n${calls.join('\n')}`;

    assert.equal(response.status, 500);
    assert.match(body.error, new RegExp(`${scenario.label} 响应过大:.*超过上限 ${MAX_JSON_RESPONSE_SIZE}`));
    assert.doesNotMatch(observableOutput, /private-json-fragment/);
    assert.equal(cancelled, true);
    assert.ok(stream.getPulls() < 7);
    harness.assertNoOutput();
  });
}

test('/api/image-gen handles invalid and negative Content-Length headers safely on JSON responses', async t => {
  const { MAX_JSON_RESPONSE_SIZE } = require('../src/lib/image-generation/client.ts');
  for (const contentLength of ['not-a-number', '-1']) {
    const harness = createImageGenHarness(t, {
      imageGenSettings: sdSettings(),
      safeFetchImpl: async () => new Response(JSON.stringify({ images: [pngBytes().toString('base64')] }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-length': contentLength,
        },
      }),
    });
    const response = await harness.post({ prompt: 'cat' });
    assert.equal(response.status, 200);
    harness.assertSavedPng((await response.json()).url);
  }

  const chunk = new Uint8Array(10 * 1024 * 1024);
  let cancelled = false;
  const stream = streamResponse(
    [chunk, chunk, chunk, chunk, chunk],
    {
      contentType: 'application/json',
      contentLength: '-5',
      onCancel: () => { cancelled = true; },
    },
  );
  const harness = createImageGenHarness(t, {
    imageGenSettings: sdSettings(),
    safeFetchImpl: async () => stream.response,
  });
  const response = await withSilencedConsoleError(() => harness.post({ prompt: 'cat' }));
  const body = await response.json();

  assert.equal(response.status, 500);
  assert.match(body.error, new RegExp(`SD WebUI 响应过大:.*超过上限 ${MAX_JSON_RESPONSE_SIZE}`));
  assert.equal(cancelled, true);
  assert.ok(stream.getPulls() < 6);
  harness.assertNoOutput();
});

test('/api/image-gen accepts a valid base64 PNG near MAX_IMAGE_SIZE in a JSON response', async t => {
  const { MAX_IMAGE_SIZE } = require('../src/lib/image-generation/client.ts');
  const nearLimitPng = Buffer.alloc(MAX_IMAGE_SIZE - 1024, 0x00);
  pngBytes().copy(nearLimitPng, 0);
  const payload = JSON.stringify({ images: [nearLimitPng.toString('base64')], info: 'ok' });

  const harness = createImageGenHarness(t, {
    imageGenSettings: sdSettings(),
    safeFetchImpl: async () => new Response(payload, {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
      },
    }),
  });

  const response = await harness.post({ prompt: 'cat' });
  assert.equal(response.status, 200);
  const { url } = await response.json();
  assert.match(url, /^\/api\/files\/generated\/[0-9a-f-]+\.png$/);
});
