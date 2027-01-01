'use strict';

/**
 * QuickJS 隔离执行 Worker：
 * 在独立 Node.js worker_threads 线程中加载 quickjs-emscripten WASM、
 * 创建 QuickJSRuntime/QuickJSContext、求值预设脚本、推进 Promise 作业并序列化 JSON，
 * 避免任何同步脚本或超时死循环阻塞主线程事件循环。
 */

const { parentPort } = require('node:worker_threads');
const { newQuickJSWASMModule } = require('quickjs-emscripten');

const DEFAULT_TIMEOUT_MS = 2000;
const TIMEOUT_MESSAGE = '预设脚本执行超时';
/**
 * 实测上限：256KB 时解析约 2 万层 JSON 仍会先耗尽 V8 栈，128KB 时干净报错，
 * 且可递归约 700 层、解析 5000 层 JSON。
 */
const MAX_STACK_BYTES = 128 * 1024;
/**
 * WASM 内存上限随输入增长（真实预设处理聊天历史约占 24 字节/字符），
 * 否则固定上限等于给聊天历史长度加了 cap。超限只让脚本失败并走既有回退。
 */
const BASE_MEMORY_CEILING_BYTES = 256 * 1024 * 1024;
const MEMORY_BYTES_PER_INPUT_CHAR = 32;
const MAX_MEMORY_CEILING_BYTES = 2 ** 31 - 1;
/** WASM 线性内存只增不减；高水位超过此值时在空闲期换新模块归还内存。 */
const RECYCLE_WASM_BYTES = 512 * 1024 * 1024;
const WASM_PAGE_BYTES = 65536;

const BRIDGE_SOURCE = `(() => {
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const keys = Object.keys;
  const toString = String;
  globalThis.console = { log() {}, warn() {}, error() {} };
  // SPreset 脚本源自浏览器环境，常直接访问 window / top / parent；
  // 用 getter 返回隔离沙箱自身的 globalThis（无宿主对象），避免直接赋值形成
  // QuickJS 引用计数环而在内存极限触发 WASM GC 故障，同时不削弱隔离。
  const getGlobal = () => globalThis;
  for (const alias of ['window', 'self', 'top', 'parent']) {
    Object.defineProperty(globalThis, alias, {
      get: getGlobal,
      enumerable: true,
      configurable: true,
    });
  }
  return {
    invoke: (fn, json) => fn(json === undefined ? undefined : parse(json)),
    serialize: value => stringify(value),
    functionNames: value => stringify(keys(value).filter(key => typeof value[key] === 'function')),
    property: (value, key) => value[key],
    describe: error => toString(error),
  };
})()`;

let quickJS;
let moduleTainted = false;
let memoryCeiling = BASE_MEMORY_CEILING_BYTES;

/** @type {Map<number, WorkerScope>} */
const scopes = new Map();
let nextEntryId = 1;
let nextFnId = 1;

function scriptErrorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function isHostFault(error) {
  return error instanceof RangeError || error instanceof WebAssembly.RuntimeError;
}

function memoryCeilingFor(inputLength) {
  return Math.min(
    MAX_MEMORY_CEILING_BYTES,
    Math.max(BASE_MEMORY_CEILING_BYTES, inputLength * MEMORY_BYTES_PER_INPUT_CHAR),
  );
}

/**
 * 在增长线性内存的入口限额。runtime.setMemoryLimit 在这个构建里实测无效（设 8MB 仍能分配到 2GB）；
 * 增长被拒后解释器内 malloc 返回空，脚本得到普通的 out of memory 错误。
 */
function guardMemoryGrowth(wasmModule) {
  const memory = wasmModule.getWasmMemory();
  const grow = memory.grow.bind(memory);
  memory.grow = (pages) => {
    if (memory.buffer.byteLength + pages * WASM_PAGE_BYTES > memoryCeiling) {
      throw new RangeError('预设脚本内存超限');
    }
    return grow(pages);
  };
}

async function ensureQuickJS() {
  if (quickJS && !moduleTainted) {
    if (scopes.size > 0 || quickJS.getWasmMemory().buffer.byteLength <= RECYCLE_WASM_BYTES) {
      return quickJS;
    }
  }
  const wasmModule = await newQuickJSWASMModule();
  guardMemoryGrowth(wasmModule);
  quickJS = wasmModule;
  moduleTainted = false;
  return quickJS;
}

function maybeRecycleWasmWhenIdle() {
  if (
    quickJS
    && !moduleTainted
    && scopes.size === 0
    && quickJS.getWasmMemory().buffer.byteLength > RECYCLE_WASM_BYTES
  ) {
    quickJS = undefined;
  }
}

/**
 * 一个回合作用域共享同一个 QuickJSRuntime / QuickJSContext 与 preset-bridge.js 引导，
 * 避免同一回合多次 evaluateFunction / evaluateFactory 重复初始化 WASM 上下文；
 * 每个条目（函数/工厂结果）独立持有自己的句柄、超时、失效与释放状态。
 */
class WorkerScope {
  constructor(scopeId, wasmModule, implicit) {
    this.scopeId = scopeId;
    this.implicit = implicit;
    this.runtime = wasmModule.newRuntime();
    this.runtime.setMaxStackSize(MAX_STACK_BYTES);
    this.context = this.runtime.newContext();
    this.deadline = 0;
    this.disposed = false;
    this.faulted = false;
    this.bridgeHandles = [];
    /** @type {Map<number, { entryId: number, handles: any[], fnIds: number[], timeoutMs: number, disposed: boolean, expired: boolean }>} */
    this.entries = new Map();
    /** @type {Map<number, { entryId: number, handle: any }>} */
    this.functions = new Map();

    this.runtime.setInterruptHandler(() => Date.now() >= this.deadline);

    try {
      this.runRaw(DEFAULT_TIMEOUT_MS, BASE_MEMORY_CEILING_BYTES, () => {
        const helpers = this.keepBridge(this.unwrap(this.context.evalCode(BRIDGE_SOURCE, 'preset-bridge.js')));
        this.invoke = this.keepBridge(this.context.getProp(helpers, 'invoke'));
        this.serialize = this.keepBridge(this.context.getProp(helpers, 'serialize'));
        this.functionNames = this.keepBridge(this.context.getProp(helpers, 'functionNames'));
        this.property = this.keepBridge(this.context.getProp(helpers, 'property'));
        this.describe = this.keepBridge(this.context.getProp(helpers, 'describe'));
      });
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  keepBridge(handle) {
    this.bridgeHandles.push(handle);
    return handle;
  }

  runRaw(timeoutMs, ceilingBytes, operation) {
    if (this.disposed) throw new Error('预设脚本作用域已释放');
    if (this.faulted) throw new Error('预设脚本解释器已故障');
    this.deadline = Date.now() + timeoutMs;
    memoryCeiling = ceilingBytes;
    try {
      return operation();
    } catch (error) {
      if (isHostFault(error)) {
        moduleTainted = true;
        this.faulted = true;
        const wrapped = new Error('预设脚本解释器已故障');
        wrapped.hostFault = true;
        throw wrapped;
      }
      throw error;
    }
  }

  unwrap(result) {
    if (result.error) {
      let message = '预设脚本执行失败';
      try {
        if (Date.now() >= this.deadline) message = TIMEOUT_MESSAGE;
        else if (this.describe) {
          const description = this.context.callFunction(this.describe, this.context.undefined, result.error);
          if (description.error) description.error.dispose();
          else {
            try {
              message = this.context.getString(description.value);
            } finally {
              description.value.dispose();
            }
          }
        }
        if (Date.now() >= this.deadline) message = TIMEOUT_MESSAGE;
      } finally {
        result.error.dispose();
      }
      throw new Error(message);
    }
    if (!result.value) throw new Error('预设脚本没有返回值');
    return result.value;
  }

  readJson(value) {
    const encoded = this.unwrap(this.context.callFunction(this.serialize, this.context.undefined, value));
    try {
      const kind = this.context.typeof(encoded);
      if (kind === 'undefined') return undefined;
      if (kind !== 'string') throw new Error('脚本返回值无法序列化');
      return JSON.parse(this.context.getString(encoded));
    } finally {
      encoded.dispose();
    }
  }

  settle(value) {
    while (true) {
      if (Date.now() >= this.deadline) throw new Error(TIMEOUT_MESSAGE);
      const state = this.context.getPromiseState(value);
      if (state.type === 'fulfilled') return state.notAPromise ? value.dup() : state.value;
      if (state.type === 'rejected') return this.unwrap({ error: state.error });
      if (!this.runtime.hasPendingJob()) {
        throw new Error('预设脚本 Promise 无法完成（没有可执行的异步任务）');
      }
      const jobs = this.runtime.executePendingJobs(1);
      if (jobs.error) this.unwrap({ error: jobs.error });
    }
  }

  evalFunction(source, timeoutMs) {
    const entryId = nextEntryId++;
    const entry = {
      entryId,
      handles: [],
      fnIds: [],
      timeoutMs,
      disposed: false,
      expired: false,
    };
    const ceiling = memoryCeilingFor(source.length);
    try {
      return this.runRaw(timeoutMs, ceiling, () => {
        const value = this.unwrap(this.context.evalCode(`(${source}\n)`, 'preset-expression.js'));
        entry.handles.push(value);
        if (this.context.typeof(value) !== 'function') {
          this.disposeEntryHandles(entry);
          return null;
        }
        const fnId = nextFnId++;
        entry.fnIds.push(fnId);
        this.entries.set(entryId, entry);
        this.functions.set(fnId, { entryId, handle: value });
        return { entryId, fnId };
      });
    } catch (error) {
      this.disposeEntryHandles(entry);
      throw error;
    }
  }

  evalFactory(source, timeoutMs) {
    const entryId = nextEntryId++;
    const entry = {
      entryId,
      handles: [],
      fnIds: [],
      timeoutMs,
      disposed: false,
      expired: false,
    };
    const ceiling = memoryCeilingFor(source.length);
    try {
      return this.runRaw(timeoutMs, ceiling, () => {
        const value = this.unwrap(this.context.evalCode(`(function () {\n${source}\n})()`, 'preset-factory.js'));
        entry.handles.push(value);
        const result = this.readJson(value);
        if (!result || typeof result !== 'object') {
          this.disposeEntryHandles(entry);
          return { entryId: null, value: result ?? null, fnKeys: null };
        }
        const keysValue = this.unwrap(this.context.callFunction(this.functionNames, this.context.undefined, value));
        let keys;
        try {
          keys = JSON.parse(this.context.getString(keysValue));
        } finally {
          keysValue.dispose();
        }
        const fnKeys = {};
        for (const key of keys) {
          const name = this.context.newString(key);
          try {
            const fn = this.unwrap(this.context.callFunction(this.property, this.context.undefined, value, name));
            entry.handles.push(fn);
            const fnId = nextFnId++;
            entry.fnIds.push(fnId);
            this.functions.set(fnId, { entryId, handle: fn });
            fnKeys[key] = fnId;
          } finally {
            name.dispose();
          }
        }
        this.entries.set(entryId, entry);
        return { entryId, value: result, fnKeys };
      });
    } catch (error) {
      this.disposeEntryHandles(entry);
      throw error;
    }
  }

  invokeFunction(fnId, arg) {
    if (this.disposed) throw new Error('预设脚本作用域已释放');
    if (this.faulted) throw new Error('预设脚本解释器已故障');
    const binding = this.functions.get(fnId);
    if (!binding) throw new Error('预设脚本作用域已释放');
    const entry = this.entries.get(binding.entryId);
    if (!entry || entry.disposed) throw new Error('预设脚本作用域已释放');
    if (entry.expired) throw new Error(TIMEOUT_MESSAGE);

    const json = JSON.stringify(arg);
    const ceiling = memoryCeilingFor(json ? json.length : 0);
    try {
      return this.runRaw(entry.timeoutMs, ceiling, () => {
        const input = json === undefined ? this.context.undefined : this.context.newString(json);
        try {
          const pending = this.unwrap(this.context.callFunction(this.invoke, this.context.undefined, binding.handle, input));
          try {
            const settled = this.settle(pending);
            try {
              return this.readJson(settled);
            } finally {
              settled.dispose();
            }
          } finally {
            pending.dispose();
          }
        } finally {
          input.dispose();
        }
      });
    } catch (error) {
      if (error instanceof Error && error.message === TIMEOUT_MESSAGE) {
        entry.expired = true;
      }
      throw error;
    }
  }

  disposeEntryHandles(entry) {
    if (entry.disposed) return;
    entry.disposed = true;
    for (const fnId of entry.fnIds) this.functions.delete(fnId);
    this.entries.delete(entry.entryId);
    if (this.faulted || this.disposed) return;
    try {
      for (let i = entry.handles.length - 1; i >= 0; i -= 1) {
        entry.handles[i].dispose();
      }
      entry.handles.length = 0;
    } catch {
      moduleTainted = true;
      this.faulted = true;
    }
  }

  disposeEntry(entryId) {
    const entry = this.entries.get(entryId);
    if (entry) {
      this.disposeEntryHandles(entry);
    }
    if (this.implicit && this.entries.size === 0) {
      this.dispose();
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    scopes.delete(this.scopeId);
    if (this.faulted) {
      this.entries.clear();
      this.functions.clear();
      this.bridgeHandles.length = 0;
      return;
    }
    try {
      for (const entry of this.entries.values()) {
        if (entry.disposed) continue;
        entry.disposed = true;
        for (let i = entry.handles.length - 1; i >= 0; i -= 1) {
          entry.handles[i].dispose();
        }
        entry.handles.length = 0;
      }
      this.entries.clear();
      this.functions.clear();
      for (let i = this.bridgeHandles.length - 1; i >= 0; i -= 1) {
        this.bridgeHandles[i].dispose();
      }
      this.bridgeHandles.length = 0;
      this.context.dispose();
      this.runtime.dispose();
    } catch (error) {
      moduleTainted = true;
      this.faulted = true;
      console.warn('[spreset] 解释器释放失败，下次初始化时更换模块:', scriptErrorMessage(error));
    } finally {
      maybeRecycleWasmWhenIdle();
    }
  }
}

async function getOrCreateScope(scopeId, implicit) {
  let scope = scopes.get(scopeId);
  if (scope) return scope;
  const wasmModule = await ensureQuickJS();
  scope = new WorkerScope(scopeId, wasmModule, implicit);
  scopes.set(scopeId, scope);
  return scope;
}

async function handleMessage(msg) {
  switch (msg.type) {
    case 'init': {
      await ensureQuickJS();
      return { ok: true };
    }
    case 'evalFunction': {
      const scope = await getOrCreateScope(msg.scopeId, Boolean(msg.implicit));
      const result = scope.evalFunction(msg.source, msg.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      if (!result && msg.implicit) scope.dispose();
      return { ok: true, result };
    }
    case 'evalFactory': {
      const scope = await getOrCreateScope(msg.scopeId, Boolean(msg.implicit));
      const result = scope.evalFactory(msg.source, msg.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      if (result.entryId === null && msg.implicit) scope.dispose();
      return { ok: true, result };
    }
    case 'invoke': {
      const scope = scopes.get(msg.scopeId);
      if (!scope) throw new Error('预设脚本作用域已释放');
      const result = scope.invokeFunction(msg.fnId, msg.arg);
      return { ok: true, result };
    }
    case 'disposeEntry': {
      const scope = scopes.get(msg.scopeId);
      if (scope) scope.disposeEntry(msg.entryId);
      return { ok: true };
    }
    case 'disposeScope': {
      const scope = scopes.get(msg.scopeId);
      if (scope) scope.dispose();
      return { ok: true };
    }
    default:
      throw new Error(`未知的沙箱消息类型: ${String(msg.type)}`);
  }
}

if (parentPort) {
  parentPort.on('message', async (msg) => {
    const id = msg && typeof msg.id === 'number' ? msg.id : null;
    try {
      const response = await handleMessage(msg);
      if (id !== null) {
        parentPort.postMessage({ id, ...response });
      }
    } catch (error) {
      const hostFault = Boolean(error && error.hostFault) || isHostFault(error) || moduleTainted;
      if (id !== null) {
        parentPort.postMessage({
          id,
          ok: false,
          error: scriptErrorMessage(error),
          hostFault,
        });
      }
    }
  });
}
