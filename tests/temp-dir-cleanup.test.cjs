const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { DEFAULT_RM_OPTIONS, removeTempDir } = require('./helpers/temp-dir-cleanup.cjs');

const repoRoot = path.resolve(__dirname, '..');
const testsDir = path.join(repoRoot, 'tests');

const ALLOWED_DIRECT_RMSYNC_FILES = new Set([
  'tests/helpers/temp-dir-cleanup.cjs',
  'tests/helpers/isolated-next.cjs',
]);

function collectTestFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTestFiles(fullPath));
    } else if (/\.(?:cjs|js|mjs|ts)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function extractJobSection(yamlText, jobName) {
  const normalized = yamlText.replace(/\r\n/g, '\n');
  const startPattern = new RegExp(`^  ${jobName}:\\s*$`, 'm');
  const match = startPattern.exec(normalized);
  assert.ok(match, `Expected job "${jobName}" in .github/workflows/ci.yml`);
  const afterStart = normalized.slice(match.index + match[0].length);
  const nextJobMatch = /^  [a-zA-Z0-9_-]+:\s*$/m.exec(afterStart);
  return nextJobMatch ? afterStart.slice(0, nextJobMatch.index) : afterStart;
}

test('removeTempDir delegates to fs.rmSync with retried defaults', t => {
  const rmSyncMock = t.mock.method(fs, 'rmSync', () => {});

  removeTempDir('/tmp/example-dir');

  assert.equal(rmSyncMock.mock.callCount(), 1);
  assert.deepEqual(rmSyncMock.mock.calls[0].arguments, [
    '/tmp/example-dir',
    {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    },
  ]);
  assert.deepEqual(DEFAULT_RM_OPTIONS, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
});

test('removeTempDir merges caller overrides over default retry options', t => {
  const rmSyncMock = t.mock.method(fs, 'rmSync', () => {});

  removeTempDir('/tmp/example-dir', { maxRetries: 8, retryDelay: 50 });

  assert.equal(rmSyncMock.mock.callCount(), 1);
  assert.deepEqual(rmSyncMock.mock.calls[0].arguments, [
    '/tmp/example-dir',
    {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 50,
    },
  ]);
});

test('removeTempDir deletes nested temporary directories and ignores missing paths', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumimuse-temp-cleanup-'));
  const nestedFile = path.join(tempDir, 'nested', 'file.txt');
  fs.mkdirSync(path.dirname(nestedFile), { recursive: true });
  fs.writeFileSync(nestedFile, 'ok');

  removeTempDir(tempDir);
  assert.equal(fs.existsSync(tempDir), false);

  // Calling again on an already-removed path must not throw (force: true).
  assert.doesNotThrow(() => removeTempDir(tempDir));
});

test('CI verify-windows runs npm run regression between npm test and npm run build', () => {
  const ciYaml = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');

  for (const jobName of ['verify', 'verify-windows']) {
    const jobSection = extractJobSection(ciYaml, jobName);
    const testIdx = jobSection.indexOf('run: npm test');
    const regressionIdx = jobSection.indexOf('run: npm run regression');
    const buildIdx = jobSection.indexOf('run: npm run build');

    assert.ok(testIdx !== -1, `${jobName} must run npm test`);
    assert.ok(regressionIdx !== -1, `${jobName} must run npm run regression`);
    assert.ok(buildIdx !== -1, `${jobName} must run npm run build`);
    assert.ok(
      testIdx < regressionIdx && regressionIdx < buildIdx,
      `${jobName} must run npm run regression between npm test and npm run build`,
    );
  }
});

test('test files do not call fs.rmSync directly outside approved cleanup helpers', () => {
  const offenders = [];
  for (const filePath of collectTestFiles(testsDir)) {
    const relPath = path.relative(repoRoot, filePath).split(path.sep).join('/');
    if (ALLOWED_DIRECT_RMSYNC_FILES.has(relPath)) continue;

    const content = fs.readFileSync(filePath, 'utf8');
    if (/\brmSync\s*\(/.test(content)) {
      offenders.push(relPath);
    }
  }

  assert.deepEqual(
    offenders,
    [],
    `Found direct rmSync calls in tests; use tests/helpers/temp-dir-cleanup.cjs instead: ${offenders.join(', ')}`,
  );
});
