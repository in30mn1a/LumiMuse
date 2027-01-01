const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const ts = require('typescript');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function resolve(request, parent, ...rest) {
  if (request.startsWith('@/')) request = path.join(root, 'src', request.slice(2));
  return resolveFilename.call(this, request, parent, ...rest);
};
require.extensions['.ts'] = (module, filename) => {
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

const sandbox = require('../src/lib/spreset/sandbox.ts');

test.before(async () => {
  await sandbox.initializeSandbox?.();
});

function release(value) {
  sandbox.disposeSandboxValue?.(value);
}

test('console constructor cannot reach host process', async () => {
  const fn = await sandbox.evaluateFunction(`() => console.log.constructor('return typeof process')()`);
  try {
    assert.equal(await fn({}), 'undefined');
  } finally {
    release(fn);
  }
});

test('argument constructor stays in the isolated interpreter', async () => {
  const fn = await sandbox.evaluateFunction(`arg => {
    arg.messages.length = 0;
    return arg.constructor.constructor('return typeof process')();
  }`);
  const input = { messages: [{ role: 'user', content: 'preserve' }] };
  try {
    assert.equal(await fn(input), 'undefined');
    assert.equal(input.messages.length, 1);
  } finally {
    release(fn);
  }
});

test('factory evaluation cannot escape through console methods', async () => {
  const value = await sandbox.evaluateFactory(`return {
    name: console.warn.constructor('return [typeof process, typeof require, typeof fetch].join(",")')(),
  };`);
  try {
    assert.equal(value.name, 'undefined,undefined,undefined');
  } finally {
    release(value);
  }
});

test('actual synchronous function execution observes its timeout', async () => {
  const fn = await sandbox.evaluateFunction(`() => {
    const start = Date.now();
    while (Date.now() - start < 400) {}
    return 'late';
  }`, { timeoutMs: 100 });
  try {
    await assert.rejects(() => fn({}), /超时|interrupt/i);
  } finally {
    release(fn);
  }
});

test('result serialization is executed within the same timeout', async () => {
  const fn = await sandbox.evaluateFunction(`() => ({
    toJSON() {
      const start = Date.now();
      while (Date.now() - start < 400) {}
      return { ok: true };
    },
  })`, { timeoutMs: 100 });
  try {
    await assert.rejects(() => fn({}), /超时|interrupt/i);
  } finally {
    release(fn);
  }
});

test('async factory action jobs observe their timeout', async () => {
  const value = await sandbox.evaluateFactory(`return {
    action: async () => {
      await Promise.resolve();
      const start = Date.now();
      while (Date.now() - start < 400) {}
      return 'late';
    },
  };`, { timeoutMs: 100 });
  try {
    await assert.rejects(async () => value.action({}), /超时|interrupt/i);
  } finally {
    release(value);
  }
});

test('factory action preserves its closure and modern JavaScript methods', async () => {
  const value = await sandbox.evaluateFactory(`
    let count = 0;
    return {
      name: 'closure',
      action: async (arg) => {
        await Promise.resolve();
        count += 1;
        return { count, text: [...new Set(arg.values)].at(-1).replaceAll('x', 'y') };
      },
    };
  `);
  try {
    assert.deepEqual(await value.action({ values: ['x', 'x'] }), { count: 1, text: 'y' });
    assert.deepEqual(await value.action({ values: ['x'] }), { count: 2, text: 'y' });
  } finally {
    release(value);
  }
});

test('result getters and error coercion are also interruptible', async () => {
  const scripts = [
    `() => ({ get data() { const t = Date.now(); while (Date.now() - t < 400) {} return 'late'; } })`,
    `() => { throw { toString() { const t = Date.now(); while (Date.now() - t < 400) {} return 'late'; } }; }`,
  ];
  for (const source of scripts) {
    const fn = await sandbox.evaluateFunction(source, { timeoutMs: 100 });
    try {
      await assert.rejects(() => fn({}), /超时|interrupt/i);
    } finally {
      release(fn);
    }
  }
});

test('factory evaluation itself is interruptible', async () => {
  const value = await sandbox.evaluateFactory(`
    const t = Date.now();
    while (Date.now() - t < 400) {}
    return { name: 'late' };
  `, { timeoutMs: 100 });
  assert.equal(value, null);
});

test('self-replenishing async jobs cannot evade the action deadline', async () => {
  const value = await sandbox.evaluateFactory(`return {
    action: async () => {
      const t = Date.now();
      while (Date.now() - t < 400) await Promise.resolve();
      return 'late';
    },
  };`, { timeoutMs: 100 });
  try {
    await assert.rejects(async () => value.action({}), /超时|interrupt/i);
  } finally {
    release(value);
  }
});

test('scope and value disposal are idempotent and release persistent closures', async () => {
  const scope = sandbox.createSandboxScope();
  const first = await sandbox.evaluateFunction('arg => arg', { scope });
  const second = await sandbox.evaluateFactory('return { action: arg => arg };', { scope });
  first.dispose();
  first.dispose();
  assert.deepEqual(await second.action({ ok: true }), { ok: true });
  scope.dispose();
  scope.dispose();
  release(second);
  await assert.rejects(() => first({}), /已释放/);
  await assert.rejects(() => second.action({}), /已释放/);
  assert.equal(await sandbox.evaluateFunction('arg => arg', { scope }), null);
});

const RECURSE = '() => { const f = () => f() + 1; return f(); }';

async function assertHealthy() {
  const healthy = await sandbox.evaluateFunction('({ value }) => value + 1');
  assert.ok(healthy, '健康脚本应能求值');
  try {
    assert.equal(await healthy({ value: 41 }), 42);
  } finally {
    release(healthy);
  }
}

test('runaway recursion is an ordinary script error and never poisons the interpreter', async () => {
  for (let round = 0; round < 30; round += 1) {
    const fn = await sandbox.evaluateFunction(RECURSE);
    assert.ok(fn);
    await assert.rejects(() => fn({}), error => !/Aborted|Assertion/.test(error.message));
    release(fn);
  }
  await assertHealthy();
});

test('deeply nested JSON cannot overflow the host stack', async () => {
  for (const depth of [5000, 20000, 200000]) {
    const fn = await sandbox.evaluateFunction(`() => {
      const text = '['.repeat(${depth}) + ']'.repeat(${depth});
      try { JSON.parse(text); return 'parsed'; } catch (error) { return 'rejected'; }
    }`);
    assert.ok(fn);
    assert.ok(['parsed', 'rejected'].includes(await fn({})));
    release(fn);
  }
  await assertHealthy();
});

test('a call made near host stack exhaustion stays contained and the next init recovers', async () => {
  let limit = 0;
  const measure = () => { limit += 1; measure(); };
  try { measure(); } catch { /* 量出当前可用的宿主栈深度 */ }
  const descend = (remaining, action) => (remaining <= 0 ? action() : descend(remaining - 1, action));
  for (const ratio of [0.99, 0.97, 0.93, 0.85, 0.7, 0.5]) {
    const fn = await sandbox.evaluateFunction(RECURSE);
    assert.ok(fn);
    try {
      await descend(Math.floor(limit * ratio), () => fn({}));
    } catch (error) {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /Aborted|Assertion/);
    }
    release(fn);
    await sandbox.initializeSandbox();
    await assertHealthy();
  }
});

test('a fault in one context leaves its scope disposable', async () => {
  const scope = sandbox.createSandboxScope();
  const first = await sandbox.evaluateFunction(RECURSE, { scope });
  const second = await sandbox.evaluateFunction('arg => arg', { scope });
  await assert.rejects(() => first({}));
  scope.dispose();
  await assert.rejects(() => second({}), /已释放/);
});

test('runaway allocation fails as a script error instead of exhausting the process', async () => {
  for (const source of [
    '() => { const all = []; while (true) all.push(new Array(1000000).fill(0)); }',
    '() => { let text = "x".repeat(1048576); const all = []; while (true) { text += "y"; all.push(text); } }',
  ]) {
    const fn = await sandbox.evaluateFunction(source, { timeoutMs: 60000 });
    assert.ok(fn);
    const before = process.memoryUsage().rss;
    await assert.rejects(() => fn({}), error => !/超时|Aborted|Assertion|故障/.test(error.message));
    assert.ok(process.memoryUsage().rss - before < 1024 * 1024 * 1024, '内存不应涨到解释器的 2GB 极限');
    release(fn);
  }
  await assertHealthy();
});

test('the memory limit grows with the input so long histories are never rejected', async () => {
  const fn = await sandbox.evaluateFunction(`({ text }) => {
    const copies = [];
    for (let i = 0; i < 20; i += 1) copies.push(text + i);
    return copies.length;
  }`, { timeoutMs: 60000 });
  assert.ok(fn);
  try {
    assert.equal(await fn({ text: 'x'.repeat(16 * 1024 * 1024) }), 20);
  } finally {
    release(fn);
  }
});

test('a timed-out script is not executed again', async () => {
  const spin = `const t = Date.now(); while (Date.now() - t < 400) {}`;
  const fn = await sandbox.evaluateFunction(`() => { ${spin} return 'late'; }`, { timeoutMs: 100 });
  const value = await sandbox.evaluateFactory(`return { action: () => { ${spin} return 'late'; } };`, { timeoutMs: 100 });
  try {
    await assert.rejects(() => fn({}), /超时/);
    let start = Date.now();
    await assert.rejects(() => fn({}), /超时/);
    assert.ok(Date.now() - start < 50, '超时后的调用应立即失败');
    await assert.rejects(async () => value.action({}), /超时/);
    start = Date.now();
    await assert.rejects(async () => value.action({}), /超时/);
    assert.ok(Date.now() - start < 50, '工具动作同样不重复执行');
  } finally {
    release(fn);
    release(value);
  }
  await assertHealthy();
});

test('one timed-out script does not prevent a separate request from executing', async () => {
  const broken = await sandbox.evaluateFunction(`() => {
    const t = Date.now();
    while (Date.now() - t < 400) {}
    return 'late';
  }`, { timeoutMs: 100 });
  try {
    await assert.rejects(() => broken({}), /超时|interrupt/i);
  } finally {
    release(broken);
  }
  const healthy = await sandbox.evaluateFunction('({ value }) => value + 1');
  try {
    assert.equal(await healthy({ value: 41 }), 42);
  } finally {
    release(healthy);
  }
});

test('browser window globals alias isolated globalThis without leaking host APIs', async () => {
  const fn = await sandbox.evaluateFunction(`() => {
    let cur = window;
    let steps = 0;
    for (let i = 0; i < 8; i += 1) {
      steps += 1;
      if (cur?.SillyTavern) return { found: true, steps };
      if (!cur.parent || cur === cur.parent) break;
      cur = cur.parent;
    }
    const host = window.top || window;
    host.__probe = 'ok';
    return {
      sameGlobal: window === globalThis && self === globalThis && top === globalThis && parent === globalThis,
      steps,
      probe: window.__probe,
      hostLeak: [typeof window.process, typeof window.require, typeof window.fetch].join(','),
    };
  }`);
  assert.ok(fn);
  try {
    assert.deepEqual(await fn({}), {
      sameGlobal: true,
      steps: 1,
      probe: 'ok',
      hostLeak: 'undefined,undefined,undefined',
    });
  } finally {
    release(fn);
  }
});

test('runaway script runs off the main thread without stalling the event loop or concurrent requests', async () => {
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  histogram.enable();
  let ticks = 0;
  const interval = setInterval(() => { ticks += 1; }, 10);

  const runaway = await sandbox.evaluateFunction('() => { while (true) {} }', { timeoutMs: 400 });
  const fast = await sandbox.evaluateFunction('({ n }) => n * 2');
  assert.ok(runaway);
  assert.ok(fast);

  try {
    const runawayPromise = assert.rejects(() => runaway({}), /超时/);
    // 在 runaway 占用一个工作线程的同时，另一个健康脚本应立即在其它工作线程完成
    const fastStart = Date.now();
    const fastResult = await fast({ n: 21 });
    assert.equal(fastResult, 42);
    assert.ok(Date.now() - fastStart < 300, '并发请求不应被失控脚本阻塞');
    await runawayPromise;
  } finally {
    clearInterval(interval);
    histogram.disable();
    release(runaway);
    release(fast);
  }

  const p99Ms = histogram.percentile(99) / 1e6;
  assert.ok(ticks >= 10, `主线程定时器应持续推进，实际仅触发 ${ticks} 次`);
  assert.ok(p99Ms < 20, `主线程事件循环延迟过高: p99=${p99Ms.toFixed(2)}ms`);
});

test('unexpected worker termination recovers cleanly and does not poison subsequent turns', async () => {
  const pool = globalThis[Symbol.for('lumimuse.spreset.sandboxPool')];
  assert.ok(pool, '应存在已初始化的工作线程池');
  const scope = sandbox.createSandboxScope();
  const fn = await sandbox.evaluateFunction('() => { while (true) {} }', { scope, timeoutMs: 5000 });
  assert.ok(fn);

  const pending = fn({});
  // 等待消息发出后主动终止对应工作线程，模拟宿主机超时宽限期终止或 WASM 崩溃
  await new Promise(resolve => setTimeout(resolve, 30));
  const activeSlot = pool.slots.find(slot => slot.inFlight !== null);
  assert.ok(activeSlot && activeSlot.worker, '应有一个正在执行的工作线程');
  await activeSlot.worker.terminate();

  await assert.rejects(() => pending, /退出|故障|超时/);
  scope.dispose();

  // 后续请求应在新替换的工作线程上正常执行
  await assertHealthy();
});
