const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { registerTsLoader } = require('./register-ts-loader.cjs');
const { removeTempDir } = require('./temp-dir-cleanup.cjs');

registerTsLoader();

function maintenanceFixture(t, files) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE characters (id TEXT PRIMARY KEY, avatar_url TEXT);
    CREATE TABLE conversations (id TEXT PRIMARY KEY, character_id TEXT NOT NULL);
    CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, content TEXT, metadata TEXT);
    CREATE TABLE agent_messages (session_id TEXT, attachments_json TEXT);
    CREATE TABLE memories (id TEXT PRIMARY KEY, character_id TEXT NOT NULL);
    CREATE TABLE memory_tasks (id INTEGER PRIMARY KEY, conversation_id TEXT NOT NULL);
  `);

  const tempRoot = path.resolve(__dirname, '../../.tmp-tests');
  fs.mkdirSync(tempRoot, { recursive: true });
  const publicRoot = fs.mkdtempSync(path.join(tempRoot, 'maintenance-'));
  t.after(() => removeTempDir(publicRoot));

  // 让最后写入的文件刚好满 24 小时，避免宽限期掩盖引用漏判。
  let latestMtime = 0;
  for (const [dir, name] of files) {
    const filePath = path.join(publicRoot, dir, name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, name);
    latestMtime = Math.max(latestMtime, fs.statSync(filePath).mtimeMs);
  }
  return {
    db,
    publicRoot,
    nowMs: latestMtime + 24 * 60 * 60 * 1000,
    exists: (dir, name) => fs.existsSync(path.join(publicRoot, dir, name)),
  };
}

module.exports = { maintenanceFixture };
