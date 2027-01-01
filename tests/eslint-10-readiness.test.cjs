const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  ROOT_PACKAGE,
  TRACKED_PLUGINS,
  checkLockfileReadiness,
  checkRegistryReadiness,
  formatHumanReport,
  maxSatisfying,
  parseCliArgs,
  runCli,
  satisfiesRange,
} = require('../scripts/check-eslint-10-readiness.js');

const root = path.resolve(__dirname, '..');

function createBufferStream() {
  let content = '';
  return {
    write(chunk) {
      content += String(chunk);
    },
    toString() {
      return content;
    },
  };
}

function createMockFetch(packuments) {
  return async (url) => {
    const pkgName = decodeURIComponent(url.split('/').pop());
    const data = packuments[pkgName];
    if (!data) {
      return {
        ok: false,
        status: 404,
        async json() {
          return { error: 'Not found' };
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return data;
      },
    };
  };
}

test('satisfiesRange evaluates real-world ESLint peerDependency ranges accurately', () => {
  assert.equal(satisfiesRange('10.0.0', '>=9.0.0'), true);
  assert.equal(satisfiesRange('10.17.0', '^8.57.0 || ^9.0.0 || ^10.0.0'), true);
  assert.equal(satisfiesRange('10.0.0', '^3 || ^4 || ^5 || ^6 || ^7 || ^8 || ^9.7'), false);
  assert.equal(satisfiesRange('10.0.0', '^3 || ^4 || ^5 || ^6 || ^7 || ^8 || ^9'), false);
  assert.equal(satisfiesRange('10.0.0', '^2 || ^3 || ^4 || ^5 || ^6 || ^7.2.0 || ^8 || ^9'), false);
  assert.equal(satisfiesRange('10.0.0', '>=9.0.0 <10.0.0'), false);
  assert.equal(satisfiesRange('10.0.0', '9 - 10'), true);
  assert.equal(satisfiesRange('10.0.0', '8 - 9'), false);
  assert.equal(satisfiesRange('10.0.0', '10.x'), true);
  assert.equal(satisfiesRange('10.0.0', '*'), true);
  assert.equal(satisfiesRange('10.0.0', '~10.0.0'), true);
  assert.equal(satisfiesRange('10.1.0', '~10.0.0'), false);
  assert.equal(satisfiesRange('10.17.0', '^10.2.0'), true);
  assert.equal(satisfiesRange('10.0.0', '^10.2.0'), false);
});

test('maxSatisfying selects highest matching stable release', () => {
  assert.equal(
    maxSatisfying(['7.37.0', '7.37.5', '8.0.0-alpha.1', '8.0.0'], '^7.37.0'),
    '7.37.5',
  );
  assert.equal(
    maxSatisfying(['7.37.5', '8.0.0-alpha.1', '8.0.0', '8.1.2'], '^8.0.0'),
    '8.1.2',
  );
});

test('checkLockfileReadiness reports current lockfile blockers deterministically', () => {
  const report = checkLockfileReadiness({
    lockfilePath: path.join(root, 'package-lock.json'),
  });

  assert.equal(report.source, 'lockfile');
  assert.equal(report.ready, false);
  assert.equal(report.status, 'BLOCKED');
  assert.equal(report.blockingCount, 3);
  assert.deepEqual(
    report.packages.map((p) => p.name),
    [ROOT_PACKAGE, ...TRACKED_PLUGINS],
  );

  const byName = Object.fromEntries(report.packages.map((p) => [p.name, p]));
  assert.equal(byName['eslint-config-next'].status, 'READY');
  assert.equal(byName['eslint-plugin-react'].status, 'BLOCKED');
  assert.equal(byName['eslint-plugin-jsx-a11y'].status, 'BLOCKED');
  assert.equal(byName['eslint-plugin-import'].status, 'BLOCKED');

  const text = formatHumanReport(report);
  assert.match(text, /Overall Status: BLOCKED \(3 blocking packages\)/);
  assert.match(text, /eslint-config-next/);
  assert.match(text, /eslint-plugin-react/);
  assert.match(text, /eslint-plugin-jsx-a11y/);
  assert.match(text, /eslint-plugin-import/);
});

test('checkRegistryReadiness reports READY when all transitive plugins accept ESLint 10', async () => {
  const fetchImpl = createMockFetch({
    eslint: { 'dist-tags': { latest: '10.17.0' }, versions: {} },
    'eslint-config-next': {
      'dist-tags': { latest: '17.0.0' },
      versions: {
        '17.0.0': {
          peerDependencies: { eslint: '>=9.0.0' },
          dependencies: {
            'eslint-plugin-react': '^8.0.0',
            'eslint-plugin-jsx-a11y': '^7.0.0',
            'eslint-plugin-import': '^3.0.0',
          },
        },
      },
    },
    'eslint-plugin-react': {
      'dist-tags': { latest: '8.0.1' },
      versions: {
        '8.0.1': { peerDependencies: { eslint: '^9.0.0 || ^10.0.0' } },
      },
    },
    'eslint-plugin-jsx-a11y': {
      'dist-tags': { latest: '7.0.0' },
      versions: {
        '7.0.0': { peerDependencies: { eslint: '^9 || ^10' } },
      },
    },
    'eslint-plugin-import': {
      'dist-tags': { latest: '3.1.0' },
      versions: {
        '3.1.0': { peerDependencies: { eslint: '>=9.0.0' } },
      },
    },
  });

  const report = await checkRegistryReadiness({ fetchImpl });
  assert.equal(report.source, 'registry');
  assert.equal(report.targetEslintVersion, '10.17.0');
  assert.equal(report.ready, true);
  assert.equal(report.status, 'READY');
  assert.equal(report.blockingCount, 0);
});

test('checkRegistryReadiness detects when eslint-config-next still pins an older v9-only plugin range', async () => {
  const fetchImpl = createMockFetch({
    eslint: { 'dist-tags': { latest: '10.17.0' }, versions: {} },
    'eslint-config-next': {
      'dist-tags': { latest: '16.6.0' },
      versions: {
        '16.6.0': {
          peerDependencies: { eslint: '>=9.0.0' },
          dependencies: {
            'eslint-plugin-react': '^7.37.0',
            'eslint-plugin-jsx-a11y': '^7.0.0',
            // eslint-plugin-import removed in this simulated release
          },
        },
      },
    },
    'eslint-plugin-react': {
      'dist-tags': { latest: '8.0.0' },
      versions: {
        '7.37.5': { peerDependencies: { eslint: '^8 || ^9.7' } },
        '8.0.0': { peerDependencies: { eslint: '^9 || ^10' } },
      },
    },
    'eslint-plugin-jsx-a11y': {
      'dist-tags': { latest: '7.0.0' },
      versions: {
        '7.0.0': { peerDependencies: { eslint: '^9 || ^10' } },
      },
    },
  });

  const report = await checkRegistryReadiness({ fetchImpl });
  assert.equal(report.ready, false);
  assert.equal(report.blockingCount, 1);

  const byName = Object.fromEntries(report.packages.map((p) => [p.name, p]));
  assert.equal(byName['eslint-plugin-react'].version, '7.37.5');
  assert.equal(byName['eslint-plugin-react'].status, 'BLOCKED');
  assert.match(byName['eslint-plugin-react'].note, /accepts ESLint 10, but eslint-config-next@16\.6\.0 pins \^7\.37\.0/);
  assert.equal(byName['eslint-plugin-jsx-a11y'].status, 'READY');
  assert.equal(byName['eslint-plugin-import'].status, 'READY');
  assert.equal(byName['eslint-plugin-import'].version, 'not required');
});

test('runCli exits 0 cleanly on blocked report by default and exits 1 with --fail-on-blocked', async () => {
  const stdoutDefault = createBufferStream();
  const stderrDefault = createBufferStream();
  const defaultCode = await runCli(['--lockfile', '--json'], {
    stdout: stdoutDefault,
    stderr: stderrDefault,
  });

  assert.equal(defaultCode, 0);
  assert.equal(stderrDefault.toString(), '');
  const parsed = JSON.parse(stdoutDefault.toString());
  assert.equal(parsed.status, 'BLOCKED');
  assert.equal(parsed.blockingCount, 3);

  const stdoutStrict = createBufferStream();
  const stderrStrict = createBufferStream();
  const strictCode = await runCli(['--lockfile', '--fail-on-blocked'], {
    stdout: stdoutStrict,
    stderr: stderrStrict,
  });

  assert.equal(strictCode, 1);
  assert.equal(stderrStrict.toString(), '');
  assert.match(stdoutStrict.toString(), /Overall Status: BLOCKED/);
});

test('parseCliArgs rejects unknown flags and invalid target versions', () => {
  assert.throws(() => parseCliArgs(['--unknown-flag']), /Unknown argument/);
  assert.throws(() => parseCliArgs(['--target', 'not-a-semver']), /Invalid --target/);
});

test('repository config preserves ESLint 9 pin, documents rationale, and avoids peer workarounds', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const dependabot = fs.readFileSync(path.join(root, '.github', 'dependabot.yml'), 'utf8');
  const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  const eslintConfig = fs.readFileSync(path.join(root, 'eslint.config.mjs'), 'utf8');

  assert.equal(pkg.scripts['check:eslint10'], 'node scripts/check-eslint-10-readiness.js');
  assert.match(pkg.devDependencies.eslint, /^\^9\./);
  assert.equal(pkg.overrides, undefined);
  assert.doesNotMatch(JSON.stringify(pkg.scripts), /--legacy-peer-deps/);
  assert.doesNotMatch(ci, /--legacy-peer-deps/);
  assert.doesNotMatch(ci, /check:eslint10|check-eslint-10-readiness/);

  assert.match(eslintConfig, /eslint-config-next\/core-web-vitals/);
  assert.match(eslintConfig, /jsx-a11y\/label-has-associated-control/);

  assert.match(dependabot, /eslint-plugin-react/);
  assert.match(dependabot, /eslint-plugin-jsx-a11y/);
  assert.match(dependabot, /eslint-plugin-import/);
  assert.match(dependabot, /check:eslint10/);
});
