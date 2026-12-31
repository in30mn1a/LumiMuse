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
