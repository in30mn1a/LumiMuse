const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { removeTempDir } = require('./temp-dir-cleanup.cjs');

// 路由保持真实的引用扫描和删除流程，只替换媒体根目录。
function createRouteAssets(t, db, filenames) {
  const assets = require('../../src/lib/local-asset-store.ts');
  const scratch = path.resolve(__dirname, '../../.tmp-tests');
  fs.mkdirSync(scratch, { recursive: true });
  const publicRoot = fs.mkdtempSync(path.join(scratch, 'route-assets-'));
  t.after(() => removeTempDir(publicRoot));
  const dir = path.join(publicRoot, 'generated');
  fs.mkdirSync(dir);
  for (const name of filenames) fs.writeFileSync(path.join(dir, name), name);
  return {
    exists: name => fs.existsSync(path.join(dir, name)),
    store: {
      ...assets,
      deleteUnreferencedLocalAssets(actualDb, candidates) {
        assert.equal(actualDb, db);
        assert.equal(db.inTransaction, false);
        return assets.deleteUnreferencedLocalAssets(db, candidates, publicRoot);
      },
    },
  };
}

module.exports = { createRouteAssets };
