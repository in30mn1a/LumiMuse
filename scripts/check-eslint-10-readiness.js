#!/usr/bin/env node
/**
 * ESLint 10 migration readiness check.
 *
 * Inspects npm registry metadata (default) or package-lock.json (--lockfile)
 * for eslint-config-next and its transitive ESLint plugins to determine
 * whether all peerDependencies.eslint ranges cleanly accept ESLint 10
 * without --legacy-peer-deps or npm overrides.
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT_PACKAGE = 'eslint-config-next';
const TRACKED_PLUGINS = [
  'eslint-plugin-react',
  'eslint-plugin-jsx-a11y',
  'eslint-plugin-import',
];
const DEFAULT_TARGET_ESLINT = '10.0.0';
const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org';
const REQUEST_TIMEOUT_MS = 15_000;

function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^v/i, '').split('+')[0];
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

function compareIdentifiers(a, b) {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) {
    const diff = Number(a) - Number(b);
    return diff === 0 ? 0 : diff > 0 ? 1 : -1;
  }
  if (aNum) return -1;
  if (bNum) return 1;
  return a === b ? 0 : a > b ? 1 : -1;
}

function compareSemver(a, b) {
  const left = typeof a === 'string' ? parseSemver(a) : a;
  const right = typeof b === 'string' ? parseSemver(b) : b;
  if (!left || !right) {
    throw new Error(`Invalid semver comparison: ${String(a)} vs ${String(b)}`);
  }
  if (left.major !== right.major) return left.major > right.major ? 1 : -1;
  if (left.minor !== right.minor) return left.minor > right.minor ? 1 : -1;
  if (left.patch !== right.patch) return left.patch > right.patch ? 1 : -1;

  const leftPre = left.prerelease;
  const rightPre = right.prerelease;
  if (leftPre.length === 0 && rightPre.length === 0) return 0;
  if (leftPre.length === 0) return 1;
  if (rightPre.length === 0) return -1;

  const len = Math.max(leftPre.length, rightPre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= leftPre.length) return -1;
    if (i >= rightPre.length) return 1;
    const diff = compareIdentifiers(leftPre[i], rightPre[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

function isWildcard(part) {
  return part === undefined || part === '' || part === '*' || part === 'x' || part === 'X';
}

function parsePartialVersion(raw) {
  const cleaned = raw.trim().replace(/^v/i, '').split('+')[0];
  const [core, ...preParts] = cleaned.split('-');
  const segments = core.split('.');
  if (segments.length === 0 || segments.length > 3) return null;

  const [rawMajor, rawMinor, rawPatch] = segments;
  const parsePart = (segment) => {
    if (isWildcard(segment)) return null;
    if (!/^\d+$/.test(segment)) return Number.NaN;
    return Number(segment);
  };

  const major = parsePart(rawMajor);
  const minor = parsePart(rawMinor);
  const patch = parsePart(rawPatch);
  if (Number.isNaN(major) || Number.isNaN(minor) || Number.isNaN(patch)) {
    return null;
  }

  return {
    major,
    minor,
    patch,
    prerelease: preParts.length > 0 ? preParts.join('-').split('.') : [],
  };
}

function makeVersion(major, minor, patch, prerelease = []) {
  return { major, minor, patch, prerelease };
}

function expandComparator(token) {
  const trimmed = token.trim();
  if (!trimmed || trimmed === '*' || trimmed === 'x' || trimmed === 'X') {
    return [];
  }

  const opMatch = trimmed.match(/^(>=|<=|>|<|=|\^|~)?(.+)$/);
  if (!opMatch) return null;
  const operator = opMatch[1] || '=';
  const partial = parsePartialVersion(opMatch[2]);
  if (!partial) return null;

  const { major, minor, patch, prerelease } = partial;

  if (major === null) {
    return operator === '>' || operator === '<' ? [{ op: '<', ver: makeVersion(0, 0, 0) }] : [];
  }

  if (operator === '^') {
    const lower = makeVersion(major, minor ?? 0, patch ?? 0, prerelease);
    let upper;
    if (major > 0) {
      upper = makeVersion(major + 1, 0, 0, ['0']);
    } else if (minor !== null && minor > 0) {
      upper = makeVersion(0, minor + 1, 0, ['0']);
    } else if (minor === null) {
      upper = makeVersion(1, 0, 0, ['0']);
    } else if (patch !== null) {
      upper = makeVersion(0, 0, patch + 1, ['0']);
    } else {
      upper = makeVersion(0, 1, 0, ['0']);
    }
    return [
      { op: '>=', ver: lower },
      { op: '<', ver: upper },
    ];
  }

  if (operator === '~') {
    const lower = makeVersion(major, minor ?? 0, patch ?? 0, prerelease);
    const upper = minor === null
      ? makeVersion(major + 1, 0, 0, ['0'])
      : makeVersion(major, minor + 1, 0, ['0']);
    return [
      { op: '>=', ver: lower },
      { op: '<', ver: upper },
    ];
  }

  if (operator === '=') {
    if (minor === null) {
      return [
        { op: '>=', ver: makeVersion(major, 0, 0) },
        { op: '<', ver: makeVersion(major + 1, 0, 0, ['0']) },
      ];
    }
    if (patch === null) {
      return [
        { op: '>=', ver: makeVersion(major, minor, 0) },
        { op: '<', ver: makeVersion(major, minor + 1, 0, ['0']) },
      ];
    }
    return [{ op: '=', ver: makeVersion(major, minor, patch, prerelease) }];
  }

  if (operator === '>=') {
    return [{ op: '>=', ver: makeVersion(major, minor ?? 0, patch ?? 0, prerelease) }];
  }

  if (operator === '<') {
    return [{ op: '<', ver: makeVersion(major, minor ?? 0, patch ?? 0, prerelease) }];
  }

  if (operator === '>') {
    if (minor === null) {
      return [{ op: '>=', ver: makeVersion(major + 1, 0, 0) }];
    }
    if (patch === null) {
      return [{ op: '>=', ver: makeVersion(major, minor + 1, 0) }];
    }
    return [{ op: '>', ver: makeVersion(major, minor, patch, prerelease) }];
  }

  if (operator === '<=') {
    if (minor === null) {
      return [{ op: '<', ver: makeVersion(major + 1, 0, 0, ['0']) }];
    }
    if (patch === null) {
      return [{ op: '<', ver: makeVersion(major, minor + 1, 0, ['0']) }];
    }
    return [{ op: '<=', ver: makeVersion(major, minor, patch, prerelease) }];
  }

  return null;
}

function expandComparatorSet(rawSet) {
  let normalized = rawSet.trim();
  if (!normalized || normalized === '*') return [];

  // Normalize hyphen ranges: "a - b" -> ">=a <=b"
  normalized = normalized.replace(
    /(^|\s)([vV]?\d+(?:\.(?:\d+|x|X|\*)){0,2}(?:-[0-9A-Za-z.-]+)?)\s+-\s+([vV]?\d+(?:\.(?:\d+|x|X|\*)){0,2}(?:-[0-9A-Za-z.-]+)?)(?=\s|$)/g,
    (_, lead, low, high) => `${lead}>=${low} <=${high}`,
  );

  // Normalize whitespace between operator and version token.
  normalized = normalized.replace(/([<>]=?|=|\^|~)\s+/g, '$1');

  const tokens = normalized.split(/\s+/).filter(Boolean);
  const comparators = [];
  for (const token of tokens) {
    const expanded = expandComparator(token);
    if (!expanded) return null;
    comparators.push(...expanded);
  }
  return comparators;
}

function matchesComparator(version, comparator) {
  const cmp = compareSemver(version, comparator.ver);
  switch (comparator.op) {
    case '=':
      return cmp === 0;
    case '>':
      return cmp > 0;
    case '>=':
      return cmp >= 0;
    case '<':
      return cmp < 0;
    case '<=':
      return cmp <= 0;
    default:
      return false;
  }
}

function satisfiesRange(versionInput, rangeInput) {
  const version = typeof versionInput === 'string' ? parseSemver(versionInput) : versionInput;
  if (!version) return false;
  if (rangeInput === undefined || rangeInput === null) return true;
  const trimmedRange = String(rangeInput).trim();
  if (!trimmedRange || trimmedRange === '*') return true;

  const sets = trimmedRange.split(/\s*\|\|\s*/);
  for (const rawSet of sets) {
    const comparators = expandComparatorSet(rawSet);
    if (!comparators) continue;

    // Semver prerelease rule: prerelease versions only satisfy a comparator set
    // if at least one comparator in the set has a prerelease tag on the same tuple.
    if (version.prerelease.length > 0) {
      const hasMatchingPrereleaseTuple = comparators.some(
        (c) =>
          c.ver.prerelease.length > 0 &&
          c.ver.major === version.major &&
          c.ver.minor === version.minor &&
          c.ver.patch === version.patch,
      );
      if (!hasMatchingPrereleaseTuple) continue;
    }

    if (comparators.every((comparator) => matchesComparator(version, comparator))) {
      return true;
    }
  }
  return false;
}

function maxSatisfying(versions, range) {
  const parsed = versions
    .map((raw) => ({ raw, semver: parseSemver(raw) }))
    .filter((entry) => entry.semver !== null && satisfiesRange(entry.semver, range));

  if (parsed.length === 0) return null;
  parsed.sort((a, b) => compareSemver(b.semver, a.semver));
  return parsed[0].raw;
}

function evaluatePackageReadiness({
  name,
  version,
  peerRange,
  targetEslintVersion = DEFAULT_TARGET_ESLINT,
  declaredByParent = null,
  latestVersion = null,
  removedFromParent = false,
  note = null,
}) {
  if (removedFromParent) {
    return {
      name,
      version: 'not required',
      peerRange: '(not a dependency)',
      ready: true,
      status: 'READY',
      declaredByParent,
      latestVersion,
      note: note || `No longer listed in ${ROOT_PACKAGE} dependencies`,
    };
  }

  if (!version) {
    return {
      name,
      version: 'missing',
      peerRange: peerRange || '(unknown)',
      ready: false,
      status: 'BLOCKED',
      declaredByParent,
      latestVersion,
      note: note || 'Package metadata not found',
    };
  }

  const normalizedPeerRange = peerRange && String(peerRange).trim()
    ? String(peerRange).trim()
    : '(none)';
  const ready = peerRange === undefined || peerRange === null || String(peerRange).trim() === ''
    ? true
    : satisfiesRange(targetEslintVersion, normalizedPeerRange);

  return {
    name,
    version,
    peerRange: normalizedPeerRange,
    ready,
    status: ready ? 'READY' : 'BLOCKED',
    declaredByParent,
    latestVersion,
    note,
  };
}

function findLockfileEntry(lockfile, pkgName) {
  const packages = lockfile && typeof lockfile.packages === 'object' ? lockfile.packages : {};
  const directKey = `node_modules/${pkgName}`;
  if (packages[directKey]) {
    return packages[directKey];
  }
  const nestedKey = `node_modules/${ROOT_PACKAGE}/node_modules/${pkgName}`;
  if (packages[nestedKey]) {
    return packages[nestedKey];
  }
  return null;
}

function checkLockfileReadiness({
  lockfilePath = path.resolve(__dirname, '..', 'package-lock.json'),
  targetEslintVersion = DEFAULT_TARGET_ESLINT,
} = {}) {
  const raw = fs.readFileSync(lockfilePath, 'utf8');
  const lockfile = JSON.parse(raw);

  const rootEntry = findLockfileEntry(lockfile, ROOT_PACKAGE);
  const rootDeps = (rootEntry && rootEntry.dependencies) || {};
  const results = [
    evaluatePackageReadiness({
      name: ROOT_PACKAGE,
      version: rootEntry && rootEntry.version,
      peerRange: rootEntry && rootEntry.peerDependencies && rootEntry.peerDependencies.eslint,
      targetEslintVersion,
    }),
  ];

  for (const pluginName of TRACKED_PLUGINS) {
    const declaredRange = rootDeps[pluginName] || null;
    if (rootEntry && !declaredRange) {
      results.push(
        evaluatePackageReadiness({
          name: pluginName,
          removedFromParent: true,
          targetEslintVersion,
        }),
      );
      continue;
    }
    const entry = findLockfileEntry(lockfile, pluginName);
    results.push(
      evaluatePackageReadiness({
        name: pluginName,
        version: entry && entry.version,
        peerRange: entry && entry.peerDependencies && entry.peerDependencies.eslint,
        declaredByParent: declaredRange,
        targetEslintVersion,
      }),
    );
  }

  const blocking = results.filter((item) => !item.ready);
  return {
    source: 'lockfile',
    lockfilePath,
    targetEslintVersion,
    ready: blocking.length === 0,
    status: blocking.length === 0 ? 'READY' : 'BLOCKED',
    blockingCount: blocking.length,
    packages: results,
  };
}

async function fetchPackument(pkgName, { registryUrl = DEFAULT_REGISTRY_URL, fetchImpl = fetch } = {}) {
  const baseUrl = registryUrl.replace(/\/+$/, '');
  const url = `${baseUrl}/${encodeURIComponent(pkgName)}`;
  const response = await fetchImpl(url, {
    headers: {
      Accept: 'application/vnd.npm.install-v1+json',
    },
    signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      : undefined,
  });

  if (!response.ok) {
    throw new Error(`Registry request failed for ${pkgName}: HTTP ${response.status}`);
  }
  return response.json();
}

async function checkRegistryReadiness({
  registryUrl = process.env.NPM_CONFIG_REGISTRY || DEFAULT_REGISTRY_URL,
  targetEslintVersion = null,
  fetchImpl = fetch,
} = {}) {
  const [eslintPackument, rootPackument] = await Promise.all([
    targetEslintVersion
      ? Promise.resolve(null)
      : fetchPackument('eslint', { registryUrl, fetchImpl }).catch(() => null),
    fetchPackument(ROOT_PACKAGE, { registryUrl, fetchImpl }),
  ]);

  let resolvedTarget = targetEslintVersion || DEFAULT_TARGET_ESLINT;
  if (!targetEslintVersion && eslintPackument) {
    const latestEslint = eslintPackument['dist-tags'] && eslintPackument['dist-tags'].latest;
    const parsedLatest = parseSemver(latestEslint);
    if (parsedLatest && parsedLatest.major === 10) {
      resolvedTarget = latestEslint;
    }
  }

  const rootLatestVersion = rootPackument['dist-tags'] && rootPackument['dist-tags'].latest;
  const rootMeta = rootLatestVersion && rootPackument.versions
    ? rootPackument.versions[rootLatestVersion]
    : null;
  const rootDeps = (rootMeta && rootMeta.dependencies) || {};

  const pluginResults = await Promise.all(
    TRACKED_PLUGINS.map(async (pluginName) => {
      const declaredRange = rootDeps[pluginName] || null;
      if (rootMeta && !declaredRange) {
        return evaluatePackageReadiness({
          name: pluginName,
          removedFromParent: true,
          targetEslintVersion: resolvedTarget,
        });
      }

      const packument = await fetchPackument(pluginName, { registryUrl, fetchImpl });
      const versionsMap = packument.versions || {};
      const latestVersion = (packument['dist-tags'] && packument['dist-tags'].latest) || null;
      const resolvedVersion = (declaredRange && maxSatisfying(Object.keys(versionsMap), declaredRange))
        || latestVersion;
      const resolvedMeta = resolvedVersion ? versionsMap[resolvedVersion] : null;
      const peerRange = resolvedMeta && resolvedMeta.peerDependencies
        ? resolvedMeta.peerDependencies.eslint
        : undefined;

      let note = null;
      if (latestVersion && resolvedVersion && latestVersion !== resolvedVersion) {
        const latestMeta = versionsMap[latestVersion];
        const latestPeer = latestMeta && latestMeta.peerDependencies
          ? latestMeta.peerDependencies.eslint
          : undefined;
        const latestAccepts = latestPeer === undefined || satisfiesRange(resolvedTarget, latestPeer);
        note = latestAccepts
          ? `${pluginName}@${latestVersion} accepts ESLint 10, but ${ROOT_PACKAGE}@${rootLatestVersion} pins ${declaredRange}`
          : `${ROOT_PACKAGE}@${rootLatestVersion} pins ${declaredRange} (latest is ${latestVersion})`;
      }

      return evaluatePackageReadiness({
        name: pluginName,
        version: resolvedVersion,
        peerRange,
        targetEslintVersion: resolvedTarget,
        declaredByParent: declaredRange,
        latestVersion,
        note,
      });
    }),
  );

  const results = [
    evaluatePackageReadiness({
      name: ROOT_PACKAGE,
      version: rootLatestVersion,
      peerRange: rootMeta && rootMeta.peerDependencies && rootMeta.peerDependencies.eslint,
      targetEslintVersion: resolvedTarget,
      latestVersion: rootLatestVersion,
    }),
    ...pluginResults,
  ];

  const blocking = results.filter((item) => !item.ready);
  return {
    source: 'registry',
    registryUrl,
    targetEslintVersion: resolvedTarget,
    ready: blocking.length === 0,
    status: blocking.length === 0 ? 'READY' : 'BLOCKED',
    blockingCount: blocking.length,
    packages: results,
  };
}

function padRight(value, width) {
  const str = String(value);
  return str.length >= width ? str : `${str}${' '.repeat(width - str.length)}`;
}

function formatHumanReport(report) {
  const lines = [];
  lines.push(`ESLint 10 Readiness Check (source: ${report.source}, target: eslint@${report.targetEslintVersion})`);
  lines.push(
    report.ready
      ? 'Overall Status: READY (all tracked peer ranges accept ESLint 10)'
      : `Overall Status: BLOCKED (${report.blockingCount} blocking ${report.blockingCount === 1 ? 'package' : 'packages'})`,
  );
  lines.push('');

  const headers = {
    name: 'Package',
    version: 'Version',
    peerRange: 'peerDependencies.eslint',
    status: 'Status',
  };

  const nameWidth = Math.max(headers.name.length, ...report.packages.map((p) => p.name.length));
  const versionWidth = Math.max(headers.version.length, ...report.packages.map((p) => p.version.length));
  const peerWidth = Math.max(headers.peerRange.length, ...report.packages.map((p) => p.peerRange.length));

  lines.push(
    `${padRight(headers.name, nameWidth)}  ${padRight(headers.version, versionWidth)}  ${padRight(headers.peerRange, peerWidth)}  ${headers.status}`,
  );
  lines.push(
    `${'-'.repeat(nameWidth)}  ${'-'.repeat(versionWidth)}  ${'-'.repeat(peerWidth)}  ${'-'.repeat(headers.status.length)}`,
  );

  for (const pkg of report.packages) {
    lines.push(
      `${padRight(pkg.name, nameWidth)}  ${padRight(pkg.version, versionWidth)}  ${padRight(pkg.peerRange, peerWidth)}  ${pkg.status}`,
    );
  }

  const notes = report.packages.filter((p) => p.note);
  if (notes.length > 0) {
    lines.push('');
    lines.push('Notes:');
    for (const pkg of notes) {
      lines.push(`- ${pkg.name}: ${pkg.note}`);
    }
  }

  lines.push('');
  if (report.ready) {
    lines.push('Next steps: All tracked peer ranges accept ESLint 10. Open a dedicated PR to upgrade eslint and eslint-config-next.');
  } else {
    lines.push('Next steps: Keep eslint pinned at v9 until all blocking packages accept ESLint 10 without --legacy-peer-deps or overrides.');
  }

  return lines.join('\n');
}

function parseCliArgs(argv) {
  const options = {
    source: 'registry',
    lockfilePath: path.resolve(__dirname, '..', 'package-lock.json'),
    registryUrl: process.env.NPM_CONFIG_REGISTRY || DEFAULT_REGISTRY_URL,
    targetEslintVersion: null,
    json: false,
    failOnBlocked: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--lockfile') {
      options.source = 'lockfile';
      if (argv[i + 1] && !argv[i + 1].startsWith('-')) {
        options.lockfilePath = path.resolve(argv[i + 1]);
        i += 1;
      }
    } else if (arg === '--registry') {
      options.source = 'registry';
    } else if (arg.startsWith('--source=')) {
      const value = arg.slice('--source='.length);
      if (value !== 'registry' && value !== 'lockfile') {
        throw new Error(`Invalid --source value: ${value} (expected "registry" or "lockfile")`);
      }
      options.source = value;
    } else if (arg === '--registry-url') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) {
        throw new Error('Missing value for --registry-url');
      }
      options.registryUrl = value;
      i += 1;
    } else if (arg === '--target') {
      const value = argv[i + 1];
      if (!value || !parseSemver(value)) {
        throw new Error(`Invalid --target semver version: ${value || '(empty)'}`);
      }
      options.targetEslintVersion = value;
      i += 1;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--fail-on-blocked') {
      options.failOnBlocked = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function getHelpText() {
  return [
    'Usage: node scripts/check-eslint-10-readiness.js [options]',
    '',
    'Checks whether eslint-config-next and its transitive ESLint plugins accept ESLint 10.',
    '',
    'Options:',
    '  --registry            Query the npm registry for latest releases (default)',
    '  --lockfile [path]     Inspect local package-lock.json offline',
    '  --registry-url <url>  Override npm registry base URL',
    '  --target <semver>     Target ESLint 10 version to test against (default: latest 10.x or 10.0.0)',
    '  --json                Output structured JSON report',
    '  --fail-on-blocked     Exit with code 1 when any package still blocks ESLint 10',
    '  -h, --help            Show this help message',
  ].join('\n');
}

async function runCli(argv = process.argv.slice(2), {
  stdout = process.stdout,
  stderr = process.stderr,
  fetchImpl = fetch,
} = {}) {
  let options;
  try {
    options = parseCliArgs(argv);
  } catch (err) {
    stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (options.help) {
    stdout.write(`${getHelpText()}\n`);
    return 0;
  }

  try {
    const report = options.source === 'lockfile'
      ? checkLockfileReadiness({
        lockfilePath: options.lockfilePath,
        targetEslintVersion: options.targetEslintVersion || DEFAULT_TARGET_ESLINT,
      })
      : await checkRegistryReadiness({
        registryUrl: options.registryUrl,
        targetEslintVersion: options.targetEslintVersion,
        fetchImpl,
      });

    if (options.json) {
      stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      stdout.write(`${formatHumanReport(report)}\n`);
    }

    if (options.failOnBlocked && !report.ready) {
      return 1;
    }
    return 0;
  } catch (err) {
    stderr.write(`ESLint 10 readiness check failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

if (require.main === module) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}

module.exports = {
  DEFAULT_REGISTRY_URL,
  DEFAULT_TARGET_ESLINT,
  ROOT_PACKAGE,
  TRACKED_PLUGINS,
  checkLockfileReadiness,
  checkRegistryReadiness,
  compareSemver,
  evaluatePackageReadiness,
  formatHumanReport,
  getHelpText,
  maxSatisfying,
  parseCliArgs,
  parseSemver,
  runCli,
  satisfiesRange,
};
