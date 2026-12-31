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

const { detectImageFormat } = require('@/lib/image-format');

function requireFreshWithMocks(modulePath, mocks) {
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

function jsonResponseMock() {
  return {
    NextResponse: {
      json(body, init = {}) {
        return {
          status: init.status ?? 200,
          body,
          async json() {
            return body;
          },
        };
      },
    },
  };
}

function createUploadHarness() {
  const writes = [];
  const mkdirs = [];
  const route = requireFreshWithMocks('../src/app/api/upload/route.ts', {
    'next/server': jsonResponseMock(),
    'fs/promises': {
      async mkdir(dir, options) {
        mkdirs.push({ dir, options });
      },
      async writeFile(filePath, buffer) {
        writes.push({ filePath, size: buffer.byteLength });
      },
    },
    crypto: { randomUUID: () => '11111111-1111-4111-8111-111111111111' },
  });

  return { route, writes, mkdirs };
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;
const MAX_REQUEST_BODY_BYTES = MAX_UPLOAD_BYTES + MULTIPART_OVERHEAD_BYTES;
const PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d,
]);

function buildMultipartBody({ boundary = '----LumiMuseTestBoundary', file, purpose, extraFields = [] }) {
  const parts = [];
  if (purpose != null) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="purpose"\r\n\r\n${purpose}\r\n`,
    ));
  }
  for (const field of extraFields) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${field.name}"\r\n\r\n`,
    ));
    parts.push(Buffer.isBuffer(field.value) ? field.value : Buffer.from(String(field.value)));
    parts.push(Buffer.from('\r\n'));
  }
  if (file) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="avatar"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`,
    ));
    parts.push(file.bytes);
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    boundary,
    contentType: `multipart/form-data; boundary=${boundary}`,
    buffer: Buffer.concat(parts),
  };
}

function streamFromBuffer(buffer, { chunkSize = 64 * 1024, onCancel, onPull } = {}) {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (onPull) onPull(offset);
      if (offset >= buffer.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + chunkSize, buffer.byteLength);
      controller.enqueue(buffer.subarray(offset, end));
      offset = end;
    },
    cancel() {
      if (onCancel) onCancel();
    },
  });
}

function uploadRequest({
  contentLength,
  contentType,
  file,
  purpose,
  extraFields,
  rawBody,
  bodyStream,
  chunkSize,
  onCancel,
  onPull,
} = {}) {
  let resolvedContentType = contentType;
  let resolvedBody = bodyStream;

  if (resolvedBody === undefined) {
    if (rawBody !== undefined) {
      resolvedBody = rawBody === null ? null : streamFromBuffer(Buffer.from(rawBody), { chunkSize, onCancel, onPull });
      if (resolvedContentType === undefined) {
        resolvedContentType = 'multipart/form-data; boundary=----LumiMuseTestBoundary';
      }
    } else {
      const built = buildMultipartBody({ file, purpose, extraFields });
      resolvedBody = streamFromBuffer(built.buffer, { chunkSize, onCancel, onPull });
      if (resolvedContentType === undefined) {
        resolvedContentType = built.contentType;
      }
    }
  }

  return {
    headers: {
      get(name) {
        const lower = name.toLowerCase();
        if (lower === 'content-length') {
          return contentLength == null ? null : String(contentLength);
        }
        if (lower === 'content-type') {
          return resolvedContentType == null ? null : String(resolvedContentType);
        }
        return null;
      },
    },
    body: resolvedBody,
  };
}

function imageFile({ name = 'avatar.png', type = 'image/png', size, bytes } = {}) {
  let data;
  if (bytes) {
    data = Buffer.from(bytes);
  } else if (size != null && size > PNG_HEADER.byteLength) {
    data = Buffer.alloc(size);
    PNG_HEADER.copy(data, 0);
  } else {
    data = Buffer.from(PNG_HEADER);
  }
  return {
    name,
    type,
    size: data.byteLength,
    bytes: data,
  };
}

test('/api/upload rejects oversized Content-Length before body stream is read', async () => {
  const { route, writes } = createUploadHarness();
  let readerAcquired = false;

  const response = await route.POST(uploadRequest({
    contentLength: MAX_REQUEST_BODY_BYTES + 1,
    contentType: 'multipart/form-data; boundary=----LumiMuseTestBoundary',
    bodyStream: {
      getReader() {
        readerAcquired = true;
        throw new Error('body stream should not be read');
      },
    },
  }));
  const body = await response.json();

  assert.equal(response.status, 413);
  assert.equal(body.error, '文件过大（最大 10MB）');
  assert.equal(readerAcquired, false);
  assert.deepEqual(writes, []);
});

test('/api/upload maps malformed multipart parsing failures to 400 JSON without filesystem writes', async () => {
  const { route, writes, mkdirs } = createUploadHarness();

  const response = await route.POST(uploadRequest({
    contentLength: 128,
    rawBody: 'not-a-valid-multipart-payload',
  }));
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.equal(body.error, '无效的 multipart 表单数据');
  assert.deepEqual(mkdirs, []);
  assert.deepEqual(writes, []);
});

test('/api/upload returns 400 when Content-Type is missing or body is null', async () => {
  const { route, writes, mkdirs } = createUploadHarness();

  const missingContentType = await route.POST(uploadRequest({
    contentType: null,
    file: imageFile(),
  }));
  assert.equal(missingContentType.status, 400);
  assert.equal((await missingContentType.json()).error, '无效的 multipart 表单数据');

  const nullBody = await route.POST(uploadRequest({
    rawBody: null,
  }));
  assert.equal(nullBody.status, 400);
  assert.equal((await nullBody.json()).error, '无效的 multipart 表单数据');

  assert.deepEqual(mkdirs, []);
  assert.deepEqual(writes, []);
});

test('/api/upload rejects missing Content-Length when actual file size is just over 10MB before writing', async () => {
  const { route, writes, mkdirs } = createUploadHarness();

  const response = await route.POST(uploadRequest({
    contentLength: null,
    purpose: 'attachment',
    file: imageFile({ size: MAX_UPLOAD_BYTES + 1 }),
  }));
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.equal(body.error, '文件过大（最大 10MB）');
  assert.deepEqual(mkdirs, []);
  assert.deepEqual(writes, []);
});

test('/api/upload rejects understated Content-Length when actual file size is just over 10MB before writing', async () => {
  const { route, writes, mkdirs } = createUploadHarness();

  const response = await route.POST(uploadRequest({
    contentLength: 1024,
    purpose: 'attachment',
    file: imageFile({ size: MAX_UPLOAD_BYTES + 1 }),
  }));
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.equal(body.error, '文件过大（最大 10MB）');
  assert.deepEqual(mkdirs, []);
  assert.deepEqual(writes, []);
});

test('/api/upload rejects chunked upload with oversized avatar file with 413 and cancels stream early', async () => {
  const { route, writes, mkdirs } = createUploadHarness();
  let canceled = false;
  let pulledBytes = 0;
  const oversizedFileSize = 11 * 1024 * 1024;

  const response = await route.POST(uploadRequest({
    contentLength: null,
    purpose: 'attachment',
    file: imageFile({ size: oversizedFileSize }),
    chunkSize: 256 * 1024,
    onPull(offset) {
      pulledBytes = offset;
    },
    onCancel() {
      canceled = true;
    },
  }));
  const body = await response.json();

  assert.equal(response.status, 413);
  assert.equal(body.error, '文件过大（最大 10MB）');
  assert.equal(canceled, true);
  assert.ok(pulledBytes < oversizedFileSize, 'stream should stop reading before the full 11MB body');
  assert.deepEqual(mkdirs, []);
  assert.deepEqual(writes, []);
});

test('/api/upload rejects chunked upload with oversized extra padding field with 413 and cancels stream early', async () => {
  const { route, writes, mkdirs } = createUploadHarness();
  let canceled = false;
  let pulledBytes = 0;
  const paddingSize = 11 * 1024 * 1024;

  const response = await route.POST(uploadRequest({
    contentLength: null,
    purpose: 'avatar',
    file: imageFile({ size: 12 }),
    extraFields: [{ name: 'padding', value: Buffer.alloc(paddingSize, 0x41) }],
    chunkSize: 256 * 1024,
    onPull(offset) {
      pulledBytes = offset;
    },
    onCancel() {
      canceled = true;
    },
  }));
  const body = await response.json();

  assert.equal(response.status, 413);
  assert.equal(body.error, '文件过大（最大 10MB）');
  assert.equal(canceled, true);
  assert.ok(pulledBytes < paddingSize, 'stream should stop reading before the full 11MB padding field');
  assert.deepEqual(mkdirs, []);
  assert.deepEqual(writes, []);
});

test('/api/upload rejects understated Content-Length when streamed body exceeds hard cap with 413', async () => {
  const { route, writes, mkdirs } = createUploadHarness();
  let canceled = false;

  const response = await route.POST(uploadRequest({
    contentLength: 1024,
    purpose: 'avatar',
    file: imageFile({ size: 12 }),
    extraFields: [{ name: 'padding', value: Buffer.alloc(11 * 1024 * 1024, 0x42) }],
    chunkSize: 256 * 1024,
    onCancel() {
      canceled = true;
    },
  }));
  const body = await response.json();

  assert.equal(response.status, 413);
  assert.equal(body.error, '文件过大（最大 10MB）');
  assert.equal(canceled, true);
  assert.deepEqual(mkdirs, []);
  assert.deepEqual(writes, []);
});

test('/api/upload accepts a normal small image upload', async () => {
  const { route, writes, mkdirs } = createUploadHarness();

  const response = await route.POST(uploadRequest({
    contentLength: 1024,
    purpose: 'avatar',
    file: imageFile({ size: 12 }),
  }));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.url, '/api/files/avatars/11111111-1111-4111-8111-111111111111.png');
  assert.equal(mkdirs.length, 1);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].size, 12);
});

test('/api/upload accepts a legitimate 10MB attachment upload with multipart framing overhead', async () => {
  const { route, writes, mkdirs } = createUploadHarness();

  const response = await route.POST(uploadRequest({
    contentLength: null,
    purpose: 'attachment',
    file: imageFile({ name: 'exact-10mb.png', size: MAX_UPLOAD_BYTES }),
  }));
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.url, '/api/files/attachments/11111111-1111-4111-8111-111111111111.png');
  assert.equal(mkdirs.length, 1);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].size, MAX_UPLOAD_BYTES);
});

test('/api/upload requires the full PNG signature while generated images accept the PNG prefix', async () => {
  const { route, writes } = createUploadHarness();
  const bytes = Buffer.alloc(12);
  bytes.set([0x89, 0x50, 0x4e, 0x47]);
  const response = await route.POST(uploadRequest({ file: imageFile({ bytes }) }));

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'Invalid file type');
  assert.deepEqual(writes, []);
  assert.equal(detectImageFormat(bytes, 'generated'), 'png');
});

test('/api/upload accepts GIF files while generated images reject them', async () => {
  const { route, writes } = createUploadHarness();
  const bytes = Buffer.from('GIF89a123456');
  const file = imageFile({ name: 'avatar.gif', type: 'image/gif', bytes });
  const response = await route.POST(uploadRequest({ file }));

  assert.equal(response.status, 200);
  assert.equal(writes.length, 1);
  assert.match(writes[0].filePath, /\.gif$/);
  assert.equal(detectImageFormat(bytes, 'generated'), null);
});

test('uploads and generated images share JPEG, WebP and minimum length checks', () => {
  const jpeg = new Uint8Array(12);
  jpeg.set([0xff, 0xd8, 0xff]);
  for (const purpose of ['upload', 'generated']) {
    assert.equal(detectImageFormat(jpeg, purpose), 'jpeg');
    assert.equal(detectImageFormat(jpeg.subarray(0, 11), purpose), null);
    assert.equal(detectImageFormat(Buffer.from('RIFF1234WEBP'), purpose), 'webp');
    assert.equal(detectImageFormat(Buffer.from('RIFF1234WAVE'), purpose), null);
  }
});
