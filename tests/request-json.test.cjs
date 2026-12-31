const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const { z } = require('zod');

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

function loadRequestJson() {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === 'next/server') {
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
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve('../src/lib/request-json.ts');
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    Module._load = originalLoad;
  }
}

function jsonRequest(body) {
  return {
    async json() {
      if (body instanceof Error) throw body;
      return body;
    },
  };
}

const sampleSchema = z.object({
  title: z.string().trim().min(1),
  count: z.number().int().min(1).default(1),
});

test('parseJsonBody returns 400 Invalid JSON body when request.json() throws', async () => {
  const { parseJsonBody } = loadRequestJson();
  const result = await parseJsonBody(jsonRequest(new SyntaxError('Unexpected token')), sampleSchema);

  assert.equal(result.ok, false);
  assert.equal(result.response.status, 400);
  assert.deepEqual(await result.response.json(), { error: 'Invalid JSON body' });
});

test('parseJsonBody returns 400 Invalid request body with _form fieldErrors for non-object JSON', async () => {
  const { parseJsonBody } = loadRequestJson();
  for (const payload of [[], null, 'hello', 42]) {
    const result = await parseJsonBody(jsonRequest(payload), sampleSchema);
    assert.equal(result.ok, false);
    assert.equal(result.response.status, 400);
    const body = await result.response.json();
    assert.equal(body.error, 'Invalid request body');
    assert.ok(Array.isArray(body.fieldErrors?._form) && body.fieldErrors._form.length > 0);
  }
});

test('parseJsonBody returns 400 Invalid request body with fieldErrors for invalid schema fields', async () => {
  const { parseJsonBody } = loadRequestJson();
  const result = await parseJsonBody(jsonRequest({ title: '   ', count: 0 }), sampleSchema);

  assert.equal(result.ok, false);
  assert.equal(result.response.status, 400);
  const body = await result.response.json();
  assert.equal(body.error, 'Invalid request body');
  assert.ok(Array.isArray(body.fieldErrors?.title) && body.fieldErrors.title.length > 0);
  assert.ok(Array.isArray(body.fieldErrors?.count) && body.fieldErrors.count.length > 0);
});

test('parseJsonBody returns parsed data with schema transforms and defaults for valid payloads', async () => {
  const { parseJsonBody } = loadRequestJson();
  const result = await parseJsonBody(jsonRequest({ title: '  hello  ' }), sampleSchema);

  assert.equal(result.ok, true);
  assert.deepEqual(result.data, { title: 'hello', count: 1 });
});

test('readJsonObject remains exported and rejects invalid JSON and non-object payloads', async () => {
  const { readJsonObject } = loadRequestJson();

  const syntaxErr = await readJsonObject(jsonRequest(new SyntaxError('bad json')));
  assert.equal(syntaxErr.ok, false);
  assert.equal(syntaxErr.response.status, 400);
  assert.deepEqual(await syntaxErr.response.json(), { error: 'Invalid JSON body' });

  const nonObject = await readJsonObject(jsonRequest([]));
  assert.equal(nonObject.ok, false);
  assert.equal(nonObject.response.status, 400);
  assert.deepEqual(await nonObject.response.json(), { error: 'Invalid request body' });

  const ok = await readJsonObject(jsonRequest({ a: 1 }));
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.data, { a: 1 });
});

// ── 与 #122 限量读取整合后的回归测试 ──

const { NextRequest } = require('next/server');

function makeStreamRequest(bodyString, headers = {}) {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(bodyString, 'utf8'));
      controller.close();
    },
  });
  return new NextRequest('http://test.local/api/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
    duplex: 'half',
  });
}

test('parseJsonBody enforces the default 2 MiB limit on streaming bodies with 413', async () => {
  const { parseJsonBody } = loadRequestJson();
  const bigText = 'x'.repeat(2 * 1024 * 1024 + 64);
  const result = await parseJsonBody(
    makeStreamRequest(JSON.stringify({ title: 'ok', pad: bigText })),
    z.object({ title: z.string() }).passthrough(),
  );

  assert.equal(result.ok, false);
  assert.equal(result.response.status, 413);
  const payload = await result.response.json();
  assert.equal(payload.error, 'Request body too large');
});

test('parseJsonBody enforces an explicit maxBytes option for larger routes and accepts bodies within it', async () => {
  const { parseJsonBody } = loadRequestJson();
  const maxBytes = 3 * 1024 * 1024;
  const schema = z.object({ text: z.string() });
  const within = await parseJsonBody(
    makeStreamRequest(JSON.stringify({ text: 'y'.repeat(2.5 * 1024 * 1024) })),
    schema,
    { maxBytes },
  );
  assert.equal(within.ok, true);
  assert.equal(within.data.text.length, Math.floor(2.5 * 1024 * 1024));

  const over = await parseJsonBody(
    makeStreamRequest(JSON.stringify({ text: 'y'.repeat(maxBytes) })),
    schema,
    { maxBytes },
  );
  assert.equal(over.ok, false);
  assert.equal(over.response.status, 413);
});

test('parseJsonBody does not dynamically import schemas', () => {
  const source = fs.readFileSync(path.join(root, 'src/lib/request-json.ts'), 'utf8');
  assert.equal(/\bimport\s*\(/.test(source), false, 'request-json.ts must not contain dynamic import()');
});
