/**
 * Cross-platform test entry: expand test globs ourselves so Windows CI
 * does not pass a literal `tests/*.test.cjs` path to `node --test`.
 *
 * PowerShell / cmd do not expand globs the way bash does; without this
 * helper, `npm test` fails on GitHub Actions windows-2022 with:
 *   Could not find '...\\tests\\*.test.cjs'
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const testsDir = path.join(root, 'tests');

const DEFAULT_TEST_TIMEOUT_MS = 180_000;

function resolveTestTimeoutMs(env = process.env) {
  const raw = env.LUMIMUSE_TEST_TIMEOUT_MS ?? env.TEST_TIMEOUT_MS;
  if (raw === undefined || raw === '') return DEFAULT_TEST_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid test timeout value: ${raw}`);
  }
  return Math.floor(parsed);
}

function listMatchingTests(dir = testsDir) {
  const entries = fs.readdirSync(dir).sort();
  const unitFiles = [];
  const heavyFiles = [];
  for (const name of entries) {
    if (name.endsWith('.test.cjs')) {
      unitFiles.push(path.join('tests', name));
    } else if (name.endsWith('-smoke.cjs') || name.endsWith('.e2e.cjs')) {
      heavyFiles.push(path.join('tests', name));
    }
  }
  return { unitFiles, heavyFiles };
}

function runTestPhase(files, { concurrency = null, timeoutMs = resolveTestTimeoutMs() } = {}) {
  if (files.length === 0) return 0;

  const extraArgs = [`--test-timeout=${timeoutMs}`];
  if (concurrency !== null) {
    extraArgs.push(`--test-concurrency=${concurrency}`);
  }

  const result = spawnSync(
    process.execPath,
    [...extraArgs, '--require', './tests/helpers/preload-ts-cache.cjs', '--test', ...files],
    {
      cwd: root,
      stdio: 'inherit',
      env: process.env,
      // Windows needs shell:false with absolute node + relative file args.
      shell: false,
    },
  );

  if (result.error) {
    console.error(result.error);
    return 1;
  }

  if (result.signal) {
    console.error(`Test phase terminated by signal ${result.signal}`);
    return 1;
  }

  return result.status ?? 1;
}

function main({
  listTests = listMatchingTests,
  runPhase = runTestPhase,
} = {}) {
  const { unitFiles, heavyFiles } = listTests();
  if (unitFiles.length === 0 && heavyFiles.length === 0) {
    console.error('No test files matched tests/*.test.cjs, tests/*-smoke.cjs or tests/*.e2e.cjs');
    return 1;
  }

  const timeoutMs = resolveTestTimeoutMs();
  // 单元阶段失败后仍运行后续 e2e/smoke，最后汇总非 0 退出码。
  const unitStatus = runPhase(unitFiles, { timeoutMs });
  const heavyStatus = runPhase(heavyFiles, { concurrency: 1, timeoutMs });
  return unitStatus !== 0 ? unitStatus : heavyStatus;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  DEFAULT_TEST_TIMEOUT_MS,
  listMatchingTests,
  main,
  resolveTestTimeoutMs,
  runTestPhase,
};
