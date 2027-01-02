const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

require('./helpers/register-ts-loader.cjs').registerTsLoader();

const SECRET = 'auth-token-test-secret-0123456789abcdef';
const originalEnv = { AUTH_SECRET: process.env.AUTH_SECRET, ACCESS_PASSWORD: process.env.ACCESS_PASSWORD };
process.env.AUTH_SECRET = SECRET;
process.env.ACCESS_PASSWORD = 'auth-token-test-password';

const {
  assertAuthSigningSecret,
  issueAuthToken,
  verifyAuthToken,
  TOKEN_TTL_MS,
  __resetAuthSecretCacheForTests,
} = require('../src/lib/auth-token.ts');

test.after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const base64Url = bytes => Buffer.from(bytes).toString('base64url');

/** 按 auth-token.ts 的格式自签任意 payload，用来覆盖签名正确但内容不合法的分支。 */
async function signPayload(payload, secret = SECRET) {
  const payloadB64 = base64Url(new TextEncoder().encode(typeof payload === 'string' ? payload : JSON.stringify(payload)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  const key = await crypto.subtle.importKey('raw', digest, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  return `${payloadB64}.${base64Url(new Uint8Array(sig))}`;
}

function withNow(t, now) {
  const realNow = Date.now;
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
}

test('a freshly issued token verifies, and so does one signed by the test helper', async () => {
  assert.equal(await verifyAuthToken(await issueAuthToken()), true);
  assert.equal(await verifyAuthToken(await signPayload({ v: 1, iat: Date.now(), nonce: 'n' })), true);
});

test('a token whose payload was edited after signing is rejected', async () => {
  const [, sig] = (await issueAuthToken()).split('.');
  const forgedPayload = base64Url(new TextEncoder().encode(JSON.stringify({ v: 1, iat: Date.now() + 60_000, nonce: 'x' })));
  assert.equal(await verifyAuthToken(`${forgedPayload}.${sig}`), false);
});

test('a token with an altered signature is rejected', async () => {
  const [payload, sig] = (await issueAuthToken()).split('.');
  const flipped = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
  assert.equal(await verifyAuthToken(`${payload}.${flipped}`), false);
});

test('a token signed with another secret is rejected', async () => {
  const token = await signPayload({ v: 1, iat: Date.now(), nonce: 'n' }, 'some-other-secret');
  assert.equal(await verifyAuthToken(token), false);
});

test('a token is accepted up to its TTL and rejected one millisecond after', async t => {
  const issuedAt = 1_800_000_000_000;
  const token = await signPayload({ v: 1, iat: issuedAt, nonce: 'n' });
  withNow(t, issuedAt + TOKEN_TTL_MS);
  assert.equal(await verifyAuthToken(token), true);
  Date.now = () => issuedAt + TOKEN_TTL_MS + 1;
  assert.equal(await verifyAuthToken(token), false);
});

test('a token issued in the future is rejected', async () => {
  const token = await signPayload({ v: 1, iat: Date.now() + 60_000, nonce: 'n' });
  assert.equal(await verifyAuthToken(token), false);
});

test('correctly signed payloads with the wrong version, a non-numeric iat or invalid JSON are rejected', async () => {
  const now = Date.now();
  assert.equal(await verifyAuthToken(await signPayload({ v: 2, iat: now, nonce: 'n' })), false);
  assert.equal(await verifyAuthToken(await signPayload({ v: 1, iat: String(now), nonce: 'n' })), false);
  assert.equal(await verifyAuthToken(await signPayload('not json')), false);
});

test('missing or malformed tokens are rejected without throwing', async () => {
  const valid = await issueAuthToken();
  for (const token of [undefined, null, '', 'no-dot', 'a.b.c', `${valid}.extra`, '%%%.%%%', '.']) {
    assert.equal(await verifyAuthToken(token), false, `token ${JSON.stringify(token)} must be rejected`);
  }
});

function withTempCwd(t) {
  const prevCwd = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumimuse-auth-secret-'));
  process.chdir(tmpDir);
  t.after(() => {
    process.chdir(prevCwd);
    __resetAuthSecretCacheForTests();
    process.env.AUTH_SECRET = SECRET;
    process.env.ACCESS_PASSWORD = 'auth-token-test-password';
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return tmpDir;
}

test('when AUTH_SECRET is unset, persists a random 32-byte 0600 secret and still revokes sessions on password change', async t => {
  const tmpDir = withTempCwd(t);
  delete process.env.AUTH_SECRET;
  process.env.ACCESS_PASSWORD = 'guessable-password-123';
  __resetAuthSecretCacheForTests();

  const token = await issueAuthToken();
  assert.equal(await verifyAuthToken(token), true);

  const secretPath = path.join(tmpDir, 'data', '.auth-secret');
  assert.equal(fs.existsSync(secretPath), true, 'persisted secret file must be created in data/.auth-secret');

  const persistedHex = fs.readFileSync(secretPath, 'utf8').trim();
  assert.match(persistedHex, /^[0-9a-f]{64}$/, 'persisted secret must be 32 random bytes encoded as 64 hex chars');
  assert.notEqual(persistedHex, process.env.ACCESS_PASSWORD);

  if (process.platform !== 'win32') {
    const mode = fs.statSync(secretPath).mode & 0o777;
    assert.equal(mode, 0o600, 'persisted secret file must have 0600 permissions');
  }

  // Captured cookie cannot verify offline guesses of ACCESS_PASSWORD:
  const [payloadB64, capturedSig] = token.split('.');
  const passwordDigest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(process.env.ACCESS_PASSWORD));
  const passwordKey = await crypto.subtle.importKey('raw', passwordDigest, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const passwordSig = base64Url(new Uint8Array(await crypto.subtle.sign('HMAC', passwordKey, new TextEncoder().encode(payloadB64))));
  assert.notEqual(capturedSig, passwordSig, 'signature must not match SHA-256(ACCESS_PASSWORD)');

  // Restarting (clearing in-memory caches) preserves valid sessions using the persisted secret:
  __resetAuthSecretCacheForTests();
  assert.equal(await verifyAuthToken(token), true);
  assert.equal(fs.readFileSync(secretPath, 'utf8').trim(), persistedHex);

  // Changing ACCESS_PASSWORD signs out sessions created with the old password without rewriting the file:
  process.env.ACCESS_PASSWORD = 'a-completely-different-password';
  assert.equal(await verifyAuthToken(token), false);
  assert.equal(await verifyAuthToken(await issueAuthToken()), true);
  assert.equal(fs.readFileSync(secretPath, 'utf8').trim(), persistedHex);
});

test('filesystems without hard links publish the secret atomically and never leave an empty file', async t => {
  const tmpDir = withTempCwd(t);
  delete process.env.AUTH_SECRET;
  __resetAuthSecretCacheForTests();
  const secretPath = path.join(tmpDir, 'data', '.auth-secret');
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('unsupported'), { code: 'EPERM' }); });

  const rename = t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('interrupted'), { code: 'EIO' }); });
  await assert.rejects(() => issueAuthToken(), /interrupted/);
  assert.deepEqual(fs.readdirSync(path.join(tmpDir, 'data')), [], 'an interrupted publish must leave nothing behind');

  rename.mock.restore();
  const token = await issueAuthToken();
  assert.match(fs.readFileSync(secretPath, 'utf8').trim(), /^[0-9a-f]{64}$/);
  __resetAuthSecretCacheForTests();
  assert.equal(await verifyAuthToken(token), true);
});

test('an empty persisted secret file fails the signing secret check', t => {
  const tmpDir = withTempCwd(t);
  delete process.env.AUTH_SECRET;
  __resetAuthSecretCacheForTests();
  fs.mkdirSync(path.join(tmpDir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'data', '.auth-secret'), '');
  assert.throws(() => assertAuthSigningSecret(), /empty or invalid/);
});

test('explicit AUTH_SECRET overrides the persisted secret file and allows key rotation without changing ACCESS_PASSWORD', async t => {
  const tmpDir = withTempCwd(t);
  delete process.env.AUTH_SECRET;
  process.env.ACCESS_PASSWORD = 'unchanged-password';
  __resetAuthSecretCacheForTests();

  const tokenFromFile = await issueAuthToken();
  const secretPath = path.join(tmpDir, 'data', '.auth-secret');
  const persistedBefore = fs.readFileSync(secretPath, 'utf8').trim();

  process.env.AUTH_SECRET = 'explicit-override-secret-alpha-0123456789';
  const tokenFromEnvA = await issueAuthToken();
  assert.equal(await verifyAuthToken(tokenFromEnvA), true);
  process.env.ACCESS_PASSWORD = 'changed-password';
  assert.equal(await verifyAuthToken(tokenFromEnvA), true, 'an explicit AUTH_SECRET keeps sessions across password changes');
  process.env.ACCESS_PASSWORD = 'unchanged-password';
  assert.equal(await verifyAuthToken(tokenFromFile), false, 'AUTH_SECRET must override the persisted secret');
  assert.equal(fs.readFileSync(secretPath, 'utf8').trim(), persistedBefore, 'persisted file must remain untouched');

  // Rotating AUTH_SECRET invalidates old tokens without changing ACCESS_PASSWORD
  process.env.AUTH_SECRET = 'explicit-override-secret-beta-9876543210';
  const tokenFromEnvB = await issueAuthToken();
  assert.equal(await verifyAuthToken(tokenFromEnvB), true);
  assert.equal(await verifyAuthToken(tokenFromEnvA), false);
});

test('placeholder AUTH_SECRET values are rejected without leaking raw secret in error messages', async t => {
  withTempCwd(t);
  for (const placeholder of ['your_secret_here', 'changeme', 'CHANGE_ME', 'secret', 'password', '   ']) {
    process.env.AUTH_SECRET = placeholder;
    __resetAuthSecretCacheForTests();
    await assert.rejects(
      () => issueAuthToken(),
      err => {
        assert.match(err.message, /AUTH_SECRET/);
        if (placeholder.trim()) {
          assert.equal(err.message.includes(placeholder), false, 'error must not log raw AUTH_SECRET');
        }
        return true;
      },
      `placeholder ${JSON.stringify(placeholder)} must be rejected`,
    );
    assert.equal(await verifyAuthToken('abc.def'), false);
  }
});

test('concurrent first-boot token issuance shares one persisted secret without corruption', async t => {
  const tmpDir = withTempCwd(t);
  delete process.env.AUTH_SECRET;
  __resetAuthSecretCacheForTests();

  const tokens = await Promise.all(Array.from({ length: 8 }, () => issueAuthToken()));
  const secretPath = path.join(tmpDir, 'data', '.auth-secret');
  const persistedHex = fs.readFileSync(secretPath, 'utf8').trim();
  assert.match(persistedHex, /^[0-9a-f]{64}$/);

  __resetAuthSecretCacheForTests();
  for (const token of tokens) {
    assert.equal(await verifyAuthToken(token), true);
  }
});
