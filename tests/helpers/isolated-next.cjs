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
const KEEP_TMP = process.env.SMOKE_KEEP_TMP === '1';
const MAX_STARTUP_ATTEMPTS = 3;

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

function removeDirIfExists(targetPath) {
  assertInsideWorkspace(targetPath);
  // Windows: better-sqlite3 / Next 进程退出后，.db-shm/.db-wal 可能仍短暂占锁。
  // Linux: Next 退出后仍可能有文件短暂写入，删除时会报 ENOTEMPTY。
  // 清理失败不应把已成功的 smoke 断言变成整文件失败；重试后再尽力删除。
  const maxAttempts = 8;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.rmSync(targetPath, { recursive: true, force: true });
      return;
    } catch (error) {
      lastError = error;
      const code = error && error.code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY') {
        throw error;
      }
      if (attempt < maxAttempts) {
        sleepSync(150 * attempt);
      }
    }
  }
  if (process.platform === 'win32' && lastError) {
    console.warn(`[isolated-next] cleanup skipped after lock: ${lastError.message}`);
    return;
  }
  throw lastError;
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

function spawnCommand(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd || repoRoot,
    env: options.env || process.env,
    shell: options.shell || false,
    stdio: options.stdio || ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  if (child.stdout) child.stdout.on('data', chunk => { stdout += chunk.toString(); });
  if (child.stderr) child.stderr.on('data', chunk => { stderr += chunk.toString(); });

  const done = new Promise((resolve) => {
    child.on('error', error => resolve({ code: -1, stdout, stderr: `${stderr}${error.message}` }));
    child.on('close', code => resolve({ code, stdout, stderr }));
  });

  return { child, done, getOutput: () => ({ stdout, stderr }) };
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
  if (!child || !child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return;
  }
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
  terminateProcessTree(server.child, 'SIGTERM');
  // 给 Windows 一点时间释放 SQLite WAL/SHM 句柄，再删临时目录。
  const result = await waitForDoneWithTimeout(server.done, waitMs).catch(() => ({ timedOut: true }));
  if (process.platform !== 'win32' && result?.timedOut && server.child.exitCode === null) {
    terminateProcessTree(server.child, 'SIGKILL');
    await waitForDoneWithTimeout(server.done, killWaitMs).catch(() => {});
  }
  if (process.platform === 'win32') {
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

async function prepareIsolatedProject(tmpRoot) {
  fs.mkdirSync(path.join(tmpRoot, 'data'), { recursive: true });

  for (const file of [
    'package.json',
    'tsconfig.json',
    'next.config.ts',
    'postcss.config.js',
    'tailwind.config.ts',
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
            ...(process.env.DATA_ENCRYPTION_KEY || process.env.AUTH_SECRET
              ? {}
              : { DATA_ENCRYPTION_KEY: 'isolated-next-test-encryption-key' }),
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
    if (!KEEP_TMP) {
      removeDirIfExists(tmpRoot);
    }
  }
}

module.exports = {
  isRetryableStartupError,
  requestJson,
  stopServer,
  terminateProcessTree,
  waitForServer,
  withIsolatedNext,
};
