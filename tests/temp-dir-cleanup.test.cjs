const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { DEFAULT_RM_OPTIONS, removeTempDir } = require('./helpers/temp-dir-cleanup.cjs');

const repoRoot = path.resolve(__dirname, '..');
const testsDir = path.join(repoRoot, 'tests');

// isolated-next.cjs 自带重试循环与平台降级，单独豁免。
const OWN_RETRY_FILES = new Set(['tests/helpers/isolated-next.cjs']);

/** 找出没有设置 maxRetries 的递归删除：Windows 上文件句柄释放稍慢就会偶发 EBUSY / EPERM。 */
function findUnretriedRemovals(source) {
  return (source.match(/\brmSync\s*\([^;]*;/g) ?? [])
    .filter(call => /recursive:\s*true/.test(call) && !/maxRetries/.test(call));
}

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

test('recursive removals in tests retry locked files on Windows', () => {
  const call = options => `fs.rmSync(dir, ${options});`;
  assert.equal(findUnretriedRemovals(call('{ recursive: true, force: true }')).length, 1);
  assert.equal(findUnretriedRemovals(call('{ recursive: true, maxRetries: 5 }')).length, 0);
  assert.equal(findUnretriedRemovals('fs.rmSync(file);').length, 0);

  const offenders = collectTestFiles(testsDir)
    .filter(filePath => filePath !== __filename)
    .map(filePath => [path.relative(repoRoot, filePath).split(path.sep).join('/'), filePath])
    .filter(([relPath, filePath]) => (
      !OWN_RETRY_FILES.has(relPath) && findUnretriedRemovals(fs.readFileSync(filePath, 'utf8')).length > 0
    ))
    .map(([relPath]) => relPath);
  assert.deepEqual(
    offenders,
    [],
    `Use removeTempDir from tests/helpers/temp-dir-cleanup.cjs (or pass maxRetries): ${offenders.join(', ')}`,
  );
});
