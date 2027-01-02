const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const nextCli = path.join(repoRoot, 'node_modules', 'next', 'dist', 'bin', 'next');
const SERVER_TIMEOUT_MS = Number(process.env.SMOKE_SERVER_TIMEOUT_MS || 120_000);
const MAX_STARTUP_ATTEMPTS = 3;
// 远大于单个测试的超时上限：更新的同名目录可能属于另一个正在运行的测试进程。
const STALE_TEMP_DIR_MS = 60 * 60 * 1000;
const activeChildren = new Set();
let exitCleanupRegistered = false;

function shouldKeepTmp(env = process.env) {
  return env.SMOKE_KEEP_TMP === '1';
}

function assertInsideWorkspace(targetPath) {
  const resolved = path.resolve(targetPath);
  const allowedRoot = path.join(repoRoot, '.tmp-tests');
  const relative = path.relative(allowedRoot, resolved);
  assert.ok(
    relative && !relative.startsWith('..') && !path.isAbsolute(relative),
    `Refusing to operate outside .tmp-tests: ${resolved}`,
  );
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function removeDirIfExists(targetPath, {
  maxAttempts = 8,
  retryDelayMs = 150,
  platform = process.platform,
  rmSync = fs.rmSync,
  sleep = sleepSync,
  warn = console.warn,
} = {}) {
  assertInsideWorkspace(targetPath);
  // Windows: better-sqlite3 / Next 进程退出后，.db-shm/.db-wal 可能仍短暂占锁。
  // Linux: Next 退出后仍可能有文件短暂写入，删除时会报 ENOTEMPTY。
  // 清理失败不应把已成功的 smoke 断言变成整文件失败；重试后再尽力删除。
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      rmSync(targetPath, { recursive: true, force: true });
      return true;
    } catch (error) {
      lastError = error;
      const code = error && error.code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY') {
        throw error;
      }
      if (attempt < maxAttempts) {
        sleep(retryDelayMs * attempt);
      }
    }
  }
  if (platform === 'win32' && lastError) {
    warn(`[isolated-next] cleanup skipped after lock: ${lastError.message}`);
    return false;
  }
  throw lastError;
}

function pruneStaleTempDirs(scratch, prefix, {
  keepTmp = shouldKeepTmp(),
  excludePaths = [],
  staleAfterMs = STALE_TEMP_DIR_MS,
  removeDir = removeDirIfExists,
  readdirSync = fs.readdirSync,
  existsSync = fs.existsSync,
  warn = console.warn,
} = {}) {
  if (keepTmp || !prefix || !existsSync(scratch)) return [];
  const excluded = new Set(excludePaths.map(item => path.resolve(item)));
  const removed = [];
  for (const entry of readdirSync(scratch, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (!entry.name.startsWith(prefix)) continue;
    const fullPath = path.join(scratch, entry.name);
    if (excluded.has(path.resolve(fullPath))) continue;
    assertInsideWorkspace(fullPath);
    try {
      if (Date.now() - fs.statSync(fullPath).mtimeMs < staleAfterMs) continue;
      const didRemove = removeDir(fullPath, { maxAttempts: 2, retryDelayMs: 50, warn });
      if (didRemove !== false) {
        removed.push(fullPath);
      }
    } catch (error) {
      warn(`[isolated-next] stale cleanup skipped for ${entry.name}: ${error?.message || error}`);
    }
  }
  return removed;
}

function copyFile(tmpRoot, name) {
  fs.copyFileSync(path.join(repoRoot, name), path.join(tmpRoot, name));
}

function writeNextEnvFile(tmpRoot) {
  fs.writeFileSync(
    path.join(tmpRoot, 'next-env.d.ts'),
    [
      '/// <reference types="next" />',
      '/// <reference types="next/image-types/global" />',
      '',
    ].join('\n'),
  );
}

function copyDir(tmpRoot, name) {
  const root = path.join(repoRoot, name);
  assert.ok(fs.lstatSync(root).isDirectory(), 'Expected a project directory: ' + root);
  fs.cpSync(root, path.join(tmpRoot, name), {
    recursive: true,
    filter(source) {
      // 在目录入口就跳过用户媒体，避免把指向真实文件的目录联接复制进测试项目。
      return name !== 'public' || !/^(generated|avatars|attachments)$/i.test(path.relative(root, source));
    },
  });
}

function linkNodeModules(tmpRoot) {
  fs.symlinkSync(
    path.join(repoRoot, 'node_modules'),
    path.join(tmpRoot, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
}

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

function requestJson(baseUrl, route, options = {}) {
  const url = new URL(route, baseUrl);
  const body = options.body === undefined ? null : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: options.method || 'GET',
        signal: AbortSignal.timeout(options.timeout ?? SERVER_TIMEOUT_MS),
        headers: {
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
          ...(options.headers || {}),
        },
      },
      (res) => {
        let raw = '';
        res.on('error', reject);
        res.setEncoding('utf8');
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => {
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch (error) {
            reject(new Error(`Invalid JSON from ${route}: ${error.message}\n${raw.slice(0, 500)}`));
            return;
          }
          resolve({ status: res.statusCode, json, raw });
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function waitForServer(baseUrl, child, buildId) {
  const startedAt = Date.now();
  let lastError = null;

  while (Date.now() - startedAt < SERVER_TIMEOUT_MS) {
    if (child.exitCode !== null) {
      throw new Error(`Next dev server exited early with code ${child.exitCode}`);
    }

    let response;
    try {
      response = await requestJson(baseUrl, '/api/health', {
        timeout: Math.max(1, SERVER_TIMEOUT_MS - (Date.now() - startedAt)),
      });
    } catch (error) {
      lastError = error;
    }
    if (response?.status === 200) {
      // 端口可能被另一个实例占用，确认是本次启动的服务后才能写入测试数据。
      if (response.json?.build !== buildId) {
        const mismatch = new Error(`Unexpected server on ${baseUrl}: expected build ${buildId}, got ${response.json?.build}`);
        mismatch.code = 'BUILD_ID_MISMATCH';
        throw mismatch;
      }
      return;
    }
    if (response) lastError = new Error(`Unexpected /api/health status ${response.status}`);

    await new Promise(resolve => setTimeout(resolve, 1_000));
  }

  throw new Error(`Timed out waiting for Next dev server: ${lastError?.message || 'no response'}`);
}

function cleanupActiveChildren() {
  for (const child of Array.from(activeChildren)) {
    activeChildren.delete(child);
    try {
      terminateProcessTree(child, 'SIGKILL');
    } catch {
      // Best-effort cleanup during parent process exit.
    }
  }
}

function createSignalHandler(signal) {
  const handler = () => {
    cleanupActiveChildren();
    if (process.listenerCount(signal) === 1) {
      process.off(signal, handler);
      if (process.platform === 'win32') {
        process.exit(signal === 'SIGINT' ? 130 : 143);
      } else {
        process.kill(process.pid, signal);
      }
    }
  };
  return handler;
}

function ensureExitCleanupRegistered() {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.on('exit', cleanupActiveChildren);
  process.on('SIGINT', createSignalHandler('SIGINT'));
  process.on('SIGTERM', createSignalHandler('SIGTERM'));
}

function registerActiveChild(child) {
  if (!child || !child.pid) return;
  ensureExitCleanupRegistered();
  activeChildren.add(child);
}

function isProcessGroupAlive(pid) {
  if (!pid || process.platform === 'win32') return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === 'ESRCH') return false;
    if (error && error.code === 'EPERM') return true;
    throw error;
  }
}

async function waitForProcessGroupExit(pid, timeoutMs, pollIntervalMs = 50) {
  if (!pid || process.platform === 'win32') return { timedOut: false };
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (isProcessGroupAlive(pid)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { timedOut: true };
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(pollIntervalMs, remaining)));
  }
  return { timedOut: false };
}

function spawnCommand(command, args, options = {}) {
  const detached = process.platform !== 'win32' && (options.detached ?? true);
  const child = spawn(command, args, {
    cwd: options.cwd || repoRoot,
    env: options.env || process.env,
    shell: options.shell || false,
    stdio: options.stdio || ['ignore', 'pipe', 'pipe'],
    detached,
  });

  if (options.trackForExitCleanup !== false) {
    registerActiveChild(child);
  }

  let stdout = '';
  let stderr = '';
  if (child.stdout) child.stdout.on('data', chunk => { stdout += chunk.toString(); });
  if (child.stderr) child.stderr.on('data', chunk => { stderr += chunk.toString(); });

  const done = new Promise((resolve) => {
    child.on('error', error => {
      activeChildren.delete(child);
      resolve({ code: -1, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on('close', code => {
      if (!isProcessGroupAlive(child.pid)) {
        activeChildren.delete(child);
      }
      resolve({ code, stdout, stderr });
    });
  });

  return { child, done, detached, getOutput: () => ({ stdout, stderr }) };
}

function isPortConflictOutput(output) {
  const combined = `${output?.stdout || ''}\n${output?.stderr || ''}`;
  return /\bEADDRINUSE\b|address already in use|port\s+\d+\s+is\s+(?:already\s+)?in\s+use/i.test(combined);
}

function isRetryableStartupError(error, output) {
  if (error?.code === 'BUILD_ID_MISMATCH' || error?.code === 'EADDRINUSE') return true;
  return isPortConflictOutput(output);
}

function terminateProcessTree(child, signal = 'SIGTERM') {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    if (child.exitCode !== null) return;
    spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-child.pid, signal);
    return;
  } catch (error) {
    if (!error || error.code !== 'ESRCH') throw error;
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill(signal);
  } catch (error) {
    if (!error || error.code !== 'ESRCH') throw error;
  }
}

async function waitForDoneWithTimeout(done, timeoutMs) {
  let timeout;
  try {
    return await Promise.race([
      done.then(result => ({ ...result, timedOut: false })),
      new Promise(resolve => {
        timeout = setTimeout(() => resolve({
          code: -1,
          stdout: '',
          stderr: `Timed out after ${timeoutMs}ms`,
          timedOut: true,
        }), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function stopServer(server, {
  waitMs = process.platform === 'win32' ? 15_000 : 5_000,
  killWaitMs = 2_000,
} = {}) {
  if (!server) return;
  try {
    const pid = server.child?.pid;
    if (process.platform === 'win32') {
      terminateProcessTree(server.child, 'SIGTERM');
      // 给 Windows 一点时间释放 SQLite WAL/SHM 句柄，再删临时目录。
      await waitForDoneWithTimeout(server.done, waitMs).catch(() => ({ timedOut: true }));
      await new Promise(resolve => setTimeout(resolve, 500));
      return;
    }

    const graceDeadline = Date.now() + waitMs;
    terminateProcessTree(server.child, 'SIGTERM');
    const result = await waitForDoneWithTimeout(server.done, waitMs).catch(() => ({ timedOut: true }));
    if (!result?.timedOut && pid) {
      const remainingGraceMs = Math.max(0, graceDeadline - Date.now());
      await waitForProcessGroupExit(pid, remainingGraceMs);
    }

    const stillAlive = Boolean(
      result?.timedOut
      || server.child?.exitCode === null
      || isProcessGroupAlive(pid),
    );
    if (stillAlive) {
      const killDeadline = Date.now() + killWaitMs;
      terminateProcessTree(server.child, 'SIGKILL');
      await waitForDoneWithTimeout(server.done, killWaitMs).catch(() => {});
      if (pid) {
        const remainingKillMs = Math.max(0, killDeadline - Date.now());
        await waitForProcessGroupExit(pid, remainingKillMs);
      }
    }
  } finally {
    if (server.child) {
      activeChildren.delete(server.child);
    }
  }
}

async function prepareIsolatedProject(tmpRoot) {
  fs.mkdirSync(path.join(tmpRoot, 'data'), { recursive: true });

  for (const file of [
    'package.json',
    'tsconfig.json',
    'next.config.ts',
    'postcss.config.js',
  ]) {
    copyFile(tmpRoot, file);
  }

  writeNextEnvFile(tmpRoot);
  for (const dir of ['src', 'public']) copyDir(tmpRoot, dir);
  linkNodeModules(tmpRoot);
}

async function withIsolatedNext(name, run, { port = 0, env = {} } = {}) {
  const scratch = path.join(repoRoot, '.tmp-tests');
  fs.mkdirSync(scratch, { recursive: true });
  assert.equal(fs.realpathSync(scratch), path.join(fs.realpathSync(repoRoot), '.tmp-tests'));
  pruneStaleTempDirs(scratch, `${name}-`);
  const tmpRoot = fs.mkdtempSync(path.join(scratch, name + '-'));
  await prepareIsolatedProject(tmpRoot);

  const useEphemeralPort = !port;
  const maxAttempts = useEphemeralPort ? MAX_STARTUP_ATTEMPTS : 1;
  let server = null;
  let baseUrl = '';

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const activePort = useEphemeralPort ? await findFreePort() : port;
      baseUrl = `http://127.0.0.1:${activePort}`;
      const buildId = randomBytes(12).toString('hex');
      server = spawnCommand(
        process.execPath,
        [nextCli, 'dev', tmpRoot, '--turbopack', '-p', String(activePort), '-H', '127.0.0.1'],
        {
          cwd: tmpRoot,
          env: {
            ...process.env,
            ...env,
            LUMIMUSE_BUILD_SHA: buildId,
            NODE_ENV: 'development',
            ACCESS_PASSWORD: '',
          },
        },
      );

      try {
        await waitForServer(baseUrl, server.child, buildId);
        break;
      } catch (error) {
        const failedServer = server;
        server = null;
        await stopServer(failedServer);
        const output = failedServer.getOutput();
        if (useEphemeralPort && attempt < maxAttempts && isRetryableStartupError(error, output)) {
          console.warn(`[isolated-next] startup attempt ${attempt}/${maxAttempts} hit port/server conflict on ${baseUrl}; retrying with a new port`);
          continue;
        }
        console.error(output.stdout.slice(-4000));
        console.error(output.stderr.slice(-4000));
        throw error;
      }
    }

    try {
      return await run(baseUrl, tmpRoot);
    } catch (error) {
      const output = server.getOutput();
      console.error(output.stdout.slice(-4000));
      console.error(output.stderr.slice(-4000));
      throw error;
    }
  } finally {
    await stopServer(server);
    if (!shouldKeepTmp()) {
      removeDirIfExists(tmpRoot);
    }
  }
}

module.exports = {
  assertInsideWorkspace,
  isProcessGroupAlive,
  isRetryableStartupError,
  pruneStaleTempDirs,
  removeDirIfExists,
  requestJson,
  spawnCommand,
  stopServer,
  terminateProcessTree,
  waitForServer,
  withIsolatedNext,
};
