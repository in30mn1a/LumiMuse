const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const { listMatchingTests, main } = require('../scripts/run-tests.js');
const { resolveBrowserProfile } = require('./helpers/browser-profile.cjs');

function makeScratchDir(prefix) {
  const scratch = path.join(root, '.tmp-tests');
  fs.mkdirSync(scratch, { recursive: true });
  return fs.mkdtempSync(path.join(scratch, prefix));
}

test('listMatchingTests separates unit tests from e2e and smoke tests', t => {
  const dir = makeScratchDir('run-tests-list-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const name of ['b.test.cjs', 'a.e2e.cjs', 'c-smoke.cjs', 'notes.md', 'd.test.cjs']) {
    fs.writeFileSync(path.join(dir, name), '');
  }

  const { unitFiles, heavyFiles } = listMatchingTests(dir);
  assert.deepEqual(unitFiles, [path.join('tests', 'b.test.cjs'), path.join('tests', 'd.test.cjs')]);
  assert.deepEqual(heavyFiles, [path.join('tests', 'a.e2e.cjs'), path.join('tests', 'c-smoke.cjs')]);
});

test('main runs heavy phase after unit failure and returns non-zero', () => {
  const calls = [];
  const status = main({
    listTests: () => ({ unitFiles: ['tests/fake.test.cjs'], heavyFiles: ['tests/fake-smoke.cjs'] }),
    runPhase: (files, options) => {
      calls.push({ files, concurrency: options.concurrency ?? null });
      return files[0].includes('fake.test.cjs') ? 1 : 0;
    },
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { files: ['tests/fake.test.cjs'], concurrency: null });
  assert.deepEqual(calls[1], { files: ['tests/fake-smoke.cjs'], concurrency: 1 });
  assert.notEqual(status, 0);
});

test('main returns non-zero when heavy phase fails and 0 when both pass', () => {
  const heavyFail = main({
    listTests: () => ({ unitFiles: ['u'], heavyFiles: ['h'] }),
    runPhase: files => (files[0] === 'u' ? 0 : 3),
  });
  assert.notEqual(heavyFail, 0);

  const bothPass = main({
    listTests: () => ({ unitFiles: ['u'], heavyFiles: ['h'] }),
    runPhase: () => 0,
  });
  assert.equal(bothPass, 0);

  const empty = main({
    listTests: () => ({ unitFiles: [], heavyFiles: [] }),
    runPhase: () => {
      throw new Error('should not run');
    },
  });
  assert.notEqual(empty, 0);
});

test('subprocess runner executes real fake files in later phase after unit failure', t => {
  const dir = makeScratchDir('run-tests-spawn-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const failUnit = path.join(dir, 'fake-fail.test.cjs');
  const heavy = path.join(dir, 'fake-heavy-smoke.cjs');
  const marker = path.join(dir, 'heavy-ran.txt');
  fs.writeFileSync(failUnit, "require('node:test').test('always fails', () => { throw new Error('unit boom'); });\n");
  fs.writeFileSync(heavy, `const fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);

  const runnerPath = path.join(root, 'scripts', 'run-tests.js');
  const script = [
    `const { main } = require(${JSON.stringify(runnerPath)});`,
    `process.exit(main({ listTests: () => ({ unitFiles: [${JSON.stringify(failUnit)}], heavyFiles: [${JSON.stringify(heavy)}] }) }));`,
  ].join('\n');
  const env = { ...process.env };
  // 避免继承 node:test 的递归标记，确保子进程真正执行假测试文件。
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: root,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });

  assert.ok(!result.error, result.error ? result.error.message : 'spawn failed');
  assert.notEqual(result.status, 0, `expected non-zero exit; stdout=${result.stdout}\nstderr=${result.stderr}`);
  assert.equal(fs.existsSync(marker), true, 'heavy phase must run even when unit phase fails');
});

test('browser profile keeps E:\\AI-Browser\\Shared on local Windows and ignores overrides', () => {
  const localWin = resolveBrowserProfile('e:\\tmp\\fake-root', { LUMIMUSE_TEST_BROWSER_PROFILE: 'e:\\tmp\\other' }, 'win32');
  assert.deepEqual(localWin, { shared: true, profile: 'E:\\AI-Browser\\Shared' });

  const ciWin = resolveBrowserProfile('D:\\a\\repo\\repo\\.tmp-tests\\x', { GITHUB_ACTIONS: 'true' }, 'win32');
  assert.equal(ciWin.shared, false);
  assert.equal(ciWin.profile, path.join('D:\\a\\repo\\repo\\.tmp-tests\\x', '.next', 'test-chromium'));

  const linux = resolveBrowserProfile('/tmp/x', {}, 'linux');
  assert.equal(linux.shared, false);
  assert.equal(linux.profile, path.join('/tmp/x', '.next', 'test-chromium'));
});

test('browser profile keeps redirect and occupancy checks; e2e keeps 5s viewport timeout', () => {
  const profileSource = fs.readFileSync(path.join(root, 'tests', 'helpers', 'browser-profile.cjs'), 'utf8');
  assert.match(profileSource, /isSymbolicLink\(\)/);
  assert.match(profileSource, /realpathSync\.native/);
  assert.match(profileSource, /The shared Chromium profile is in use/);

  const e2eSource = fs.readFileSync(path.join(root, 'tests', 'browser-chat.e2e.cjs'), 'utf8');
  assert.match(e2eSource, /'继续说说 2'\)\)\.toBeInViewport\(\{ timeout: 5000 \}\)/);
});
