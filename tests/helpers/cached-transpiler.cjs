const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { deserialize, serialize } = require('node:v8');

function hash(data) {
  return createHash('sha256').update(data).digest('hex');
}

// 只复用转译结果。每次 require 仍执行模块，保留测试清空模块、替换依赖的语义。
function cachedTranspiler(ts, dir) {
  return function transpileModule(source, options) {
    if (!options?.fileName || options.transformers || options.reportDiagnostics) {
      return ts.transpileModule(source, options);
    }

    // 每个文件和选项组合只留一份。部分测试在读盘后追加源码，不能依赖文件时间戳。
    let file;
    try {
      file = path.join(dir, hash(serialize([ts.version, options])));
    } catch {
      return ts.transpileModule(source, options);
    }
    const digest = hash(source);
    try {
      const cached = deserialize(fs.readFileSync(file));
      if (cached.digest === digest && typeof cached.result?.outputText === 'string') return cached.result;
    } catch {
      // 首次运行、缓存损坏或不可读时直接重新编译。
    }

    const result = ts.transpileModule(source, options);
    const temp = `${file}.${process.pid}.tmp`;
    try {
      // 并发进程只能读到完整文件。Windows 上目标被占用时仍可使用本次编译结果。
      fs.writeFileSync(temp, serialize({ digest, result }));
      fs.renameSync(temp, file);
    } catch {
      try { fs.unlinkSync(temp); } catch {}
    }
    return result;
  };
}

module.exports = { cachedTranspiler };
