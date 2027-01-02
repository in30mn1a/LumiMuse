const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const USES_DOM_ENV_RE = /\binstallDomTestEnvironment\s*\(/;
const USES_REACT_RE = /@testing-library\/react|require\(\s*['"]react(?:-dom(?:\/client)?)?['"]\s*\)|\bIS_REACT_ACT_ENVIRONMENT\b/;
const USES_REACT_TEARDOWN_RE = /\bcleanupReactDomTestEnvironment\s*\(/;

function isMissingReactDomTeardown(source) {
  return (
    USES_DOM_ENV_RE.test(source) &&
    USES_REACT_RE.test(source) &&
    !USES_REACT_TEARDOWN_RE.test(source)
  );
}

function runFixture(...args) {
  return spawnSync(process.execPath, [path.join(__dirname, 'helpers/react-dom-teardown-fixture.cjs'), ...args], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'test' },
    timeout: 20_000,
    windowsHide: true,
  });
}

test('React DOM teardown drains real scheduled work before removing globals and exits naturally', () => {
  const result = runFixture();
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /REACT_DOM_TEARDOWN_OK/);
  assert.equal(result.stderr, '');
});

test('React DOM teardown does not suppress a genuine asynchronous exception', () => {
  const result = runFixture('--throw-after-cleanup');
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /REACT_DOM_TEARDOWN_OK/);
  assert.match(result.stderr, /REACT_DOM_TEARDOWN_UNHANDLED/);
});

test('static guardrail flags React DOM tests without cleanupReactDomTestEnvironment', () => {
  assert.equal(
    isMissingReactDomTeardown(`
      const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
      const { render } = require('@testing-library/react');
      const restoreDom = installDomTestEnvironment();
      test.after(() => restoreDom());
    `),
    true,
  );
  assert.equal(
    isMissingReactDomTeardown(`
      const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
      const restoreDom = installDomTestEnvironment();
      test.after(() => restoreDom());
    `),
    false,
  );
  assert.equal(
    isMissingReactDomTeardown(`
      const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
      const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
      const { render } = require('@testing-library/react');
      const restoreDom = installDomTestEnvironment();
      test.after(async () => { await cleanupReactDomTestEnvironment(restoreDom); });
    `),
    false,
  );
});

test('every React test using installDomTestEnvironment awaits cleanupReactDomTestEnvironment', () => {
  const selfName = path.basename(__filename);
  const testFiles = fs
    .readdirSync(__dirname)
    .filter(name => name.endsWith('.test.cjs') && name !== selfName)
    .sort();

  let reactDomTestCount = 0;
  const offendingFiles = [];

  for (const file of testFiles) {
    const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
    if (USES_DOM_ENV_RE.test(source) && USES_REACT_RE.test(source)) {
      reactDomTestCount++;
    }
    if (isMissingReactDomTeardown(source)) {
      offendingFiles.push(`tests/${file}`);
    }
  }

  assert.ok(reactDomTestCount > 0, 'expected to scan at least one React DOM test file');
  assert.deepEqual(
    offendingFiles,
    [],
    `React DOM test files must await cleanupReactDomTestEnvironment(restoreDom) in test.after/t.after instead of synchronous restoreDom(): ${offendingFiles.join(', ')}`,
  );
});
