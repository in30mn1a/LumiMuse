const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');
const { cachedTranspiler } = require('./helpers/cached-transpiler.cjs');
const { removeTempDir } = require('./helpers/temp-dir-cleanup.cjs');

test('test workers reuse emitted JS only for identical TypeScript inputs', t => {
  const root = path.resolve(__dirname, '../.tmp-tests');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'transpile-'));
  t.after(() => removeTempDir(dir));
  const transpileModule = t.mock.fn(ts.transpileModule);
  const worker = (version = ts.version) => cachedTranspiler({ version, transpileModule }, dir);
  const source = 'export const value: number = 1;';
  const options = { fileName: 'example.ts', compilerOptions: { module: ts.ModuleKind.CommonJS } };
  const first = worker()(source, options);
  assert.deepEqual(worker()(source, options), first);
  assert.equal(transpileModule.mock.callCount(), 1);

  worker()(source, { ...options, fileName: 'another.ts' });
  worker()(source, { ...options, compilerOptions: { module: ts.ModuleKind.ESNext } });
  worker('other-version')(source, options);
  const changed = worker()(source.replace('1', '2'), options);
  assert.match(changed.outputText, /value = 2/);
  assert.equal(transpileModule.mock.callCount(), 5);
});

test('unavailable test cache never hides compiler results or failures', () => {
  const options = { fileName: 'example.ts' };
  const source = 'const value: number = 1;';
  const compile = cachedTranspiler(ts, __filename);
  assert.deepEqual(compile(source, options), ts.transpileModule(source, options));
  const fail = cachedTranspiler({ version: 'test', transpileModule() { throw new Error('compile failed'); } }, __filename);
  assert.throws(() => fail(source, options), /compile failed/);
});
