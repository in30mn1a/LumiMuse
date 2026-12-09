const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
require('./helpers/register-ts-loader.cjs').registerTsLoader();

const { parseNaiSubscription, NAI_OFFICIAL_SUBSCRIPTION_URL } = require('../src/lib/nai-account.ts');
const { API_KEY_MASK } = require('../src/lib/constants.ts');

const originalLoad = Module._load;
const ROUTE_PATH = '../src/app/api/image-gen/nai-account/route.ts';

// 形状照抄 2026-12-02 实测的 /user/subscription 响应，数值为虚构
function paperSubscription() {
  return {
    tier: 0,
    active: false,
    paymentProcessor: 'chargebee',
    expiresAt: 0,
    perks: { maxPriorityActions: 0, startPriority: 0, contextTokens: 0, unlimitedMaxPriority: false, moduleTrainingSteps: 0 },
    paymentProcessorData: null,
    trainingStepsLeft: { fixedTrainingStepsLeft: 0, purchasedTrainingSteps: 3 },
    accountType: 0,
    isGracePeriod: false,
    isPaypal: false,
    usage: { percent: 100, purchasedPercent: 0, isNegative: false, timeUntilNextPercent: 7888 },
    isNewCustomer: false,
  };
}

function opusSubscription(usage) {
  return {
    ...paperSubscription(),
    tier: 3,
    active: true,
    expiresAt: 1798761600, // 2027-01-01T00:00:00Z
    trainingStepsLeft: { fixedTrainingStepsLeft: 10000, purchasedTrainingSteps: 2500 },
    usage,
  };
}

test('parses a Paper account and hides the meaningless usage block', () => {
  assert.deepEqual(parseNaiSubscription(paperSubscription()), {
    tier: 0,
    active: false,
    expires_at: null,
    anlas: { subscription: 0, purchased: 3 },
    // 非 Opus 账户也返回 percent=100，不能显示成「免费额度 100%」
    opus_usage: null,
  });
});

test('parses an active Opus account with its free allowance', () => {
  const account = parseNaiSubscription(opusSubscription({ percent: 87.5, isNegative: false, timeUntilNextPercent: 864 }));
  assert.equal(account.tier, 3);
  assert.equal(account.active, true);
  assert.equal(account.expires_at, '2027-01-01');
  assert.deepEqual(account.anlas, { subscription: 10000, purchased: 2500 });
  assert.deepEqual(account.opus_usage, { remaining_percent: 87.5, is_negative: false, seconds_until_next_percent: 864 });
});

test('an overdrawn Opus allowance reads as 0% remaining', () => {
  const account = parseNaiSubscription(opusSubscription({ percent: 12, isNegative: true, timeUntilNextPercent: 600 }));
  assert.deepEqual(account.opus_usage, { remaining_percent: 0, is_negative: true, seconds_until_next_percent: 600 });
});

test('a lapsed Opus subscription shows no free allowance', () => {
  const account = parseNaiSubscription({ ...opusSubscription({ percent: 50, isNegative: false, timeUntilNextPercent: 600 }), active: false });
  assert.equal(account.opus_usage, null);
});

test('missing Anlas fields are unknown, not zero', () => {
  const { trainingStepsLeft: _omitted, ...withoutSteps } = paperSubscription();
  assert.equal(parseNaiSubscription(withoutSteps).anlas, null);
  assert.equal(parseNaiSubscription({ ...paperSubscription(), trainingStepsLeft: { fixedTrainingStepsLeft: 5 } }).anlas, null);
});

test('rejects payloads without an integer tier', () => {
  for (const value of [null, undefined, 'text', [], {}, { tier: '3' }, { tier: 1.5 }, { tier: -1 }]) {
    assert.equal(parseNaiSubscription(value), null, JSON.stringify(value));
  }
});

test('an out-of-range expiry is dropped instead of throwing', () => {
  assert.equal(parseNaiSubscription({ ...paperSubscription(), expiresAt: 1e20 }).expires_at, null);
});

function loadRoute({ savedKey = '', safeFetch }) {
  const mocks = {
    '@/lib/settings': { loadSettings: () => ({ image_gen: { nai_api_key: savedKey } }) },
    '@/lib/ssrf-guard': { safeFetch },
  };
  Module._load = function loadWithMocks(request, parent, isMain) {
    return Object.hasOwn(mocks, request) ? mocks[request] : originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve(ROUTE_PATH)];
    return require(ROUTE_PATH);
  } finally {
    Module._load = originalLoad;
  }
}

const post = (route, body) => route.POST({
  json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
});

function recordingFetch(reply) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, auth: init.headers.Authorization });
    return reply();
  };
  fn.calls = calls;
  return fn;
}

const okReply = () => ({ ok: true, status: 200, json: async () => paperSubscription() });

test('route uses the saved key when the client sends the mask', async () => {
  const safeFetch = recordingFetch(okReply);
  const route = loadRoute({ savedKey: 'pst-saved', safeFetch });

  const response = await post(route, { api_key: API_KEY_MASK });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).account.anlas, { subscription: 0, purchased: 3 });
  assert.deepEqual(safeFetch.calls, [{ url: NAI_OFFICIAL_SUBSCRIPTION_URL, auth: 'Bearer pst-saved' }]);
});

test('route prefers an unsaved draft key over the saved one', async () => {
  const safeFetch = recordingFetch(okReply);
  const route = loadRoute({ savedKey: 'pst-saved', safeFetch });

  await post(route, { api_key: '  pst-draft  ' });
  assert.deepEqual(safeFetch.calls.map(call => call.auth), ['Bearer pst-draft']);
});

test('route refuses to call NovelAI without any key', async () => {
  const safeFetch = recordingFetch(okReply);
  const route = loadRoute({ savedKey: '', safeFetch });

  const response = await post(route, {});
  assert.equal(response.status, 400);
  assert.equal(safeFetch.calls.length, 0);
});

test('route rejects malformed bodies before touching the network', async () => {
  const safeFetch = recordingFetch(okReply);
  const route = loadRoute({ savedKey: 'pst-saved', safeFetch });

  assert.equal((await post(route, { api_key: 42 })).status, 400);
  assert.equal((await post(route, { api_key: 'k', extra: true })).status, 400);
  assert.equal((await post(route, [])).status, 400);
  assert.equal((await route.POST({ json: async () => { throw new SyntaxError('bad json'); } })).status, 400);
  assert.equal(safeFetch.calls.length, 0);
});

test('route reports a rejected key without echoing it', async () => {
  const route = loadRoute({ savedKey: 'pst-secret-value', safeFetch: async () => ({ ok: false, status: 401 }) });

  const response = await post(route, {});
  assert.equal(response.status, 502);
  const { error } = await response.json();
  assert.match(error, /HTTP 401/);
  assert.doesNotMatch(error, /pst-secret-value/);
});

test('route hides saved keys when creating an authorization header throws', async () => {
  const route = loadRoute({
    savedKey: 'pst-synthetic-test\nsecond-line',
    safeFetch: async (_url, init) => {
      new Headers(init.headers);
      throw new Error('Expected the malformed header to throw');
    },
  });

  const response = await post(route, { api_key: API_KEY_MASK });
  assert.equal(response.status, 502);
  const { error } = await response.json();
  assert.doesNotMatch(error, /pst-synthetic-test|second-line|Bearer/i);
});

test('route distinguishes request and response-body timeouts from malformed replies', async () => {
  const cases = [
    [async () => { throw new DOMException('Request timeout', 'TimeoutError'); }, 'NovelAI 账户查询超时'],
    [async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new DOMException('Body read aborted', 'AbortError'); },
    }), 'NovelAI 账户查询超时'],
    [async () => new Response('invalid JSON'), 'NovelAI 返回的账户信息无法识别'],
  ];

  for (const [safeFetch, error] of cases) {
    const route = loadRoute({ savedKey: 'pst-saved', safeFetch });
    const response = await post(route, {});
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error });
  }
});

test('route maps upstream failures to 502', async () => {
  const cases = [
    async () => ({ ok: false, status: 500 }),
    async () => ({ ok: true, status: 200, json: async () => ({ unexpected: true }) }),
    async () => { throw new Error('connect failed'); },
  ];
  for (const safeFetch of cases) {
    const route = loadRoute({ savedKey: 'pst-saved', safeFetch });
    const response = await post(route, {});
    assert.equal(response.status, 502);
    assert.equal(typeof (await response.json()).error, 'string');
  }
});
