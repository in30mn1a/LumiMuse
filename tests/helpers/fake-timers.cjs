const { mock } = require('node:test');

const DEFAULT_TIMER_APIS = ['setTimeout'];

function isTestContext(value) {
  return Boolean(value && typeof value === 'object' && (typeof value.after === 'function' || value.mock));
}

function getWindowBridgeKeys(apis) {
  const keys = [];
  if (apis.includes('setTimeout')) {
    keys.push('setTimeout', 'clearTimeout');
  }
  if (apis.includes('setInterval')) {
    keys.push('setInterval', 'clearInterval');
  }
  return keys;
}

/**
 * Enables `node:test` fake timers, bridges jsdom `window` timer methods to
 * `globalThis` while active, and automatically restores both on test teardown
 * when a `node:test` context `t` is passed.
 */
function installFakeTimers(testContextOrOptions, maybeOptions) {
  const testContext = isTestContext(testContextOrOptions) ? testContextOrOptions : null;
  const options = testContext ? (maybeOptions || {}) : (testContextOrOptions || {});
  const apis = Array.isArray(options.apis) && options.apis.length > 0
    ? [...options.apis]
    : [...DEFAULT_TIMER_APIS];
  const timers = testContext && testContext.mock && testContext.mock.timers
    ? testContext.mock.timers
    : mock.timers;

  const enableOptions = { apis };
  if (options.now !== undefined) {
    enableOptions.now = options.now;
  }
  timers.enable(enableOptions);

  const targetWindow = options.window !== undefined
    ? options.window
    : (typeof globalThis.window !== 'undefined' ? globalThis.window : null);
  const bridgeKeys = targetWindow ? getWindowBridgeKeys(apis) : [];
  const previousDescriptors = new Map();

  if (targetWindow && bridgeKeys.length > 0) {
    for (const key of bridgeKeys) {
      previousDescriptors.set(key, Object.getOwnPropertyDescriptor(targetWindow, key));
      Object.defineProperty(targetWindow, key, {
        configurable: true,
        writable: true,
        value: (...args) => globalThis[key](...args),
      });
    }
  }

  let restored = false;
  function restore() {
    if (restored) return;
    restored = true;
    if (targetWindow && previousDescriptors.size > 0) {
      for (const [key, descriptor] of previousDescriptors) {
        if (descriptor) {
          Object.defineProperty(targetWindow, key, descriptor);
        } else {
          delete targetWindow[key];
        }
      }
    }
    timers.reset();
  }

  if (testContext && typeof testContext.after === 'function') {
    testContext.after(restore);
  }

  function tick(ms) {
    timers.tick(ms);
  }

  function advanceTimers(ms, actFn = options.act) {
    if (typeof actFn === 'function') {
      return actFn(() => {
        timers.tick(ms);
      });
    }
    timers.tick(ms);
    return undefined;
  }

  function runAll() {
    timers.runAll();
  }

  return {
    tick,
    advanceTimers,
    runAll,
    restore,
    timers,
  };
}

module.exports = { installFakeTimers };
