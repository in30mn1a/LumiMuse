const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { cachedTranspiler } = require('./cached-transpiler.cjs');

// 各测试文件自行注册 .ts/.tsx 加载器，在它们引用 TypeScript 前统一接入缓存。
const dir = path.resolve(__dirname, '../../.tmp-tests/ts-cache');
try {
  fs.mkdirSync(dir, { recursive: true });
  require.cache[require.resolve('typescript')].exports = Object.create(ts, {
    transpileModule: { value: cachedTranspiler(ts, dir) },
  });
} catch {
  // 工作区不可写时沿用原始编译器。
}
