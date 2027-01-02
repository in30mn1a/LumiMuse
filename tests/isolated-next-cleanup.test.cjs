const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  assertInsideWorkspace,
  isProcessGroupAlive,
  pruneStaleTempDirs,
  removeDirIfExists,
  spawnCommand,
  stopServer,
} = require('./helpers/isolated-next.cjs');

const repoRoot = path.resolve(__dirname, '..');
const scratchRoot = path.join(repoRoot, '.tmp-tests');

function makeScratchDir(prefix) {
  fs.mkdirSync(scratchRoot, { recursive: true });
  return fs.mkdtempSync(path.join(scratchRoot, prefix));
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === 'ESRCH') return false;
    if (error && error.code === 'EPERM') return true;
    throw error;
  }
}

async function waitForPattern(getOutput, pattern, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = getOutput().stdout.match(pattern);
    if (match) return match;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const output = getOutput();
  throw new Error(`Timed out waiting for ${pattern}. stdout=${output.stdout}\nstderr=${output.stderr}`);
}

async function waitUntilDead(checkAlive, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!checkAlive()) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return !checkAlive();
}

test('POSIX stopServer terminates detached process group with active grandchild writer before cleanup', {
  skip: process.platform === 'win32',
}, async (t) => {
  const workDir = makeScratchDir('pgroup-writer-');
  let server = null;
  let grandchildPid = null;

  t.after(async () => {
    if (server) {
      await stopServer(server, { waitMs: 500, killWaitMs: 1_000 }).catch(() => {});
    }
    if (grandchildPid && isPidAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, 'SIGKILL');
      } catch {
        // Ignore if already exited.
      }
    }
    if (fs.existsSync(workDir)) {
      fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  const grandchildScript = `
    const fs = require('node:fs');
    const path = require('node:path');
    const targetDir = process.argv[1];
    let counter = 0;
    const writeChunk = () => {
      try {
        fs.writeFileSync(path.join(targetDir, 'worker-' + (counter % 8) + '.tmp'), String(counter++));
      } catch {}
    };
    writeChunk();
    setInterval(writeChunk, 10);
  `;

  const parentScript = `
    const { spawn } = require('node:child_process');
    const grandchild = spawn(process.execPath, ['-e', process.argv[1], process.argv[2]], {
      stdio: 'ignore',
    });
    console.log('READY:' + grandchild.pid);
    setInterval(() => {}, 1000);
  `;

  server = spawnCommand(process.execPath, ['-e', parentScript, grandchildScript, workDir], {
    cwd: workDir,
  });

  assert.equal(server.detached, true);
  const match = await waitForPattern(server.getOutput, /READY:(\d+)/);
  grandchildPid = Number(match[1]);
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
  assert.equal(isProcessGroupAlive(server.child.pid), true);
  assert.equal(isPidAlive(grandchildPid), true);

  await stopServer(server, { waitMs: 1_500, killWaitMs: 1_500 });

  assert.equal(isProcessGroupAlive(server.child.pid), false, 'process group should be gone after stopServer');
  assert.equal(isPidAlive(grandchildPid), false, 'grandchild writer should be terminated');

  const removed = removeDirIfExists(workDir, { maxAttempts: 1, retryDelayMs: 0 });
  assert.equal(removed, true);
  assert.equal(fs.existsSync(workDir), false);
});

test('POSIX stopServer escalates to SIGKILL when child and grandchild ignore SIGTERM', {
  skip: process.platform === 'win32',
}, async (t) => {
  const workDir = makeScratchDir('pgroup-sigkill-');
  let server = null;
  let grandchildPid = null;

  t.after(async () => {
    if (server) {
      await stopServer(server, { waitMs: 200, killWaitMs: 1_000 }).catch(() => {});
    }
    if (grandchildPid && isPidAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, 'SIGKILL');
      } catch {
        // Ignore if already exited.
      }
    }
    if (fs.existsSync(workDir)) {
      fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  const grandchildScript = `
    const fs = require('node:fs');
    const path = require('node:path');
    process.on('SIGTERM', () => {});
    const targetDir = process.argv[1];
    let counter = 0;
    setInterval(() => {
      try {
        fs.writeFileSync(path.join(targetDir, 'stubborn-' + (counter % 4) + '.tmp'), String(counter++));
      } catch {}
    }, 10);
  `;

  const parentScript = `
    const { spawn } = require('node:child_process');
    process.on('SIGTERM', () => {});
    const grandchild = spawn(process.execPath, ['-e', process.argv[1], process.argv[2]], {
      stdio: 'ignore',
    });
    console.log('READY:' + grandchild.pid);
    setInterval(() => {}, 1000);
  `;

  server = spawnCommand(process.execPath, ['-e', parentScript, grandchildScript, workDir], {
    cwd: workDir,
  });

  const match = await waitForPattern(server.getOutput, /READY:(\d+)/);
  grandchildPid = Number(match[1]);
  assert.equal(isPidAlive(grandchildPid), true);

  const startedAt = Date.now();
  await stopServer(server, { waitMs: 250, killWaitMs: 2_000 });
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs >= 200, `expected grace wait before SIGKILL escalation, got ${elapsedMs}ms`);
  assert.equal(isProcessGroupAlive(server.child.pid), false, 'process group should be killed by SIGKILL');
  assert.equal(isPidAlive(grandchildPid), false, 'stubborn grandchild should be killed by SIGKILL');

  removeDirIfExists(workDir, { maxAttempts: 1, retryDelayMs: 0 });
  assert.equal(fs.existsSync(workDir), false);
});

test('POSIX parent exit hook cleans up detached child process groups if parent exits early', {
  skip: process.platform === 'win32',
}, async (t) => {
  const helperPath = path.join(repoRoot, 'tests', 'helpers', 'isolated-next.cjs');
  const grandchildScript = `setInterval(() => {}, 1000);`;
  const childScript = `
    const { spawn } = require('node:child_process');
    const grandchild = spawn(process.execPath, ['-e', process.argv[1]], { stdio: 'ignore' });
    console.log('GRANDCHILD:' + grandchild.pid);
    setInterval(() => {}, 1000);
  `;
  const runnerScript = `
    const { spawnCommand } = require(${JSON.stringify(helperPath)});
    const server = spawnCommand(process.execPath, ['-e', ${JSON.stringify(childScript)}, ${JSON.stringify(grandchildScript)}]);
    const poll = setInterval(() => {
      const match = server.getOutput().stdout.match(/GRANDCHILD:(\\d+)/);
      if (match) {
        clearInterval(poll);
        console.log('PIDS:' + server.child.pid + ',' + match[1]);
        process.exit(0);
      }
    }, 20);
  `;

  let childPid = null;
  let grandchildPid = null;
  t.after(() => {
    for (const pid of [childPid, grandchildPid]) {
      if (pid && isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Ignore if already exited.
        }
      }
    }
  });

  const result = spawnSync(process.execPath, ['-e', runnerScript], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 10_000,
  });

  assert.equal(result.status, 0, `runner exited with ${result.status}: ${result.stderr}`);
  const match = result.stdout.match(/PIDS:(\d+),(\d+)/);
  assert.ok(match, `expected PIDS output, got stdout=${result.stdout} stderr=${result.stderr}`);
  childPid = Number(match[1]);
  grandchildPid = Number(match[2]);

  const groupDead = await waitUntilDead(() => isProcessGroupAlive(childPid));
  const grandchildDead = await waitUntilDead(() => isPidAlive(grandchildPid));
  assert.equal(groupDead, true, 'detached process group should not survive parent exit');
  assert.equal(grandchildDead, true, 'grandchild should not survive parent exit');
});

test('removeDirIfExists retries transient lock errors and respects platform fallback', () => {
  const target = path.join(scratchRoot, 'remove-retry-mock');

  // Retries ENOTEMPTY/EBUSY/EPERM with linear backoff and succeeds on attempt 4.
  const retrySleeps = [];
  const transientCodes = ['ENOTEMPTY', 'EBUSY', 'EPERM'];
  let calls = 0;
  const succeeded = removeDirIfExists(target, {
    maxAttempts: 5,
    retryDelayMs: 10,
    platform: 'linux',
    rmSync: () => {
      calls += 1;
      if (calls <= transientCodes.length) {
        const err = new Error(`mock ${transientCodes[calls - 1]}`);
        err.code = transientCodes[calls - 1];
        throw err;
      }
    },
    sleep: ms => retrySleeps.push(ms),
    warn: () => {
      throw new Error('warn should not be called on success');
    },
  });
  assert.equal(succeeded, true);
  assert.equal(calls, 4);
  assert.deepEqual(retrySleeps, [10, 20, 30]);

  // Non-retryable errors throw immediately without sleeping.
  let nonRetryCalls = 0;
  assert.throws(
    () => removeDirIfExists(target, {
      maxAttempts: 4,
      retryDelayMs: 10,
      platform: 'win32',
      rmSync: () => {
        nonRetryCalls += 1;
        const err = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      },
      sleep: () => {
        throw new Error('should not sleep on non-retryable error');
      },
    }),
    { code: 'EACCES' },
  );
  assert.equal(nonRetryCalls, 1);

  // Exhausting retries on Linux rethrows the last error.
  const linuxSleeps = [];
  assert.throws(
    () => removeDirIfExists(target, {
      maxAttempts: 3,
      retryDelayMs: 5,
      platform: 'linux',
      rmSync: () => {
        const err = new Error('still not empty');
        err.code = 'ENOTEMPTY';
        throw err;
      },
      sleep: ms => linuxSleeps.push(ms),
    }),
    { code: 'ENOTEMPTY' },
  );
  assert.deepEqual(linuxSleeps, [5, 10]);

  // Exhausting retries on Windows logs a warning and returns false instead of throwing.
  const warnings = [];
  const winSleeps = [];
  const winResult = removeDirIfExists(target, {
    maxAttempts: 3,
    retryDelayMs: 5,
    platform: 'win32',
    rmSync: () => {
      const err = new Error('file locked');
      err.code = 'EBUSY';
      throw err;
    },
    sleep: ms => winSleeps.push(ms),
    warn: msg => warnings.push(msg),
  });
  assert.equal(winResult, false);
  assert.deepEqual(winSleeps, [5, 10]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /cleanup skipped after lock: file locked/);

  // Guard rejects paths outside .tmp-tests.
  assert.throws(
    () => assertInsideWorkspace(path.join(repoRoot, 'tests')),
    /Refusing to operate outside \.tmp-tests/,
  );
  assert.throws(
    () => removeDirIfExists(scratchRoot),
    /Refusing to operate outside \.tmp-tests/,
  );
});

test('pruneStaleTempDirs removes matching stale directories and respects SMOKE_KEEP_TMP', (t) => {
  const prefix = `prune-test-${process.pid}-${Date.now()}-`;
  const staleA = makeScratchDir(prefix);
  const staleB = makeScratchDir(prefix);
  const inUse = makeScratchDir(prefix);
  const unrelated = makeScratchDir(`prune-other-${process.pid}-${Date.now()}-`);
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  for (const dir of [staleA, staleB, unrelated]) fs.utimesSync(dir, twoHoursAgo, twoHoursAgo);

  t.after(() => {
    for (const dir of [staleA, staleB, inUse, unrelated]) {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  });

  // When keepTmp is true (SMOKE_KEEP_TMP=1), nothing is removed.
  const keptResult = pruneStaleTempDirs(scratchRoot, prefix, { keepTmp: true });
  assert.deepEqual(keptResult, []);
  assert.equal(fs.existsSync(staleA), true);
  assert.equal(fs.existsSync(staleB), true);
  assert.equal(fs.existsSync(unrelated), true);

  // When keepTmp is false, matching stale directories are removed except excluded paths.
  const removedFirst = pruneStaleTempDirs(scratchRoot, prefix, {
    keepTmp: false,
    excludePaths: [staleB],
  });
  assert.deepEqual(removedFirst, [staleA]);
  assert.equal(fs.existsSync(staleA), false);
  assert.equal(fs.existsSync(staleB), true);
  assert.equal(fs.existsSync(unrelated), true);

  // Sweeping again without exclude removes the remaining stale directory, leaving unrelated intact.
  const removedSecond = pruneStaleTempDirs(scratchRoot, prefix, { keepTmp: false });
  assert.deepEqual(removedSecond, [staleB]);
  assert.equal(fs.existsSync(staleB), false);
  // A fresh directory with the same prefix may belong to a concurrent run and must survive every sweep.
  assert.equal(fs.existsSync(inUse), true);
  assert.equal(fs.existsSync(unrelated), true);
});
