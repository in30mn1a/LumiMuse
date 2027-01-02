const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const Database = require('better-sqlite3');
const { installFakeTimers } = require('./helpers/fake-timers.cjs');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

require.extensions['.ts'] = function loadTs(module, filename) {
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

function requireFreshWithMocks(modulePath, mocks) {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const resolved = require.resolve(modulePath);
    delete require.cache[resolved];
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

function memoryTasksDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE memory_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      message_ids TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      merge_count INTEGER NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      claim_token TEXT,
      lease_expires_at TEXT,
      started_at TEXT,
      result_committed INTEGER NOT NULL DEFAULT 0,
      result_insert_count INTEGER NOT NULL DEFAULT 0,
      result_merge_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  return db;
}

const noopMemoryEngine = {
  extractMemories: async () => ({ mergeCount: 0, insertCount: 0 }),
  getCommittedExtractionResult: () => null,
};
const noopSettings = { loadSettings: () => ({}) };
const noopProfile = {
  enqueueMemoryProfilePatchExtraction: () => {},
  triggerMemoryProfileQueue: () => {},
};

test('recoverStaleTasks leaves processing task with future lease', () => {
  const db = memoryTasksDb();
  const now = new Date().toISOString();
  // SQLite datetime('+5 minutes') 相对 'now'；ISO 写入后比较用 lease 语义
  db.prepare(`
    INSERT INTO memory_tasks (
      character_id, conversation_id, message_ids, status, claim_token, lease_expires_at,
      started_at, created_at, updated_at
    )
    VALUES ('c1', 'conv1', '[]', 'processing', 'live-token', datetime('now', '+5 minutes'), ?, ?, ?)
  `).run(now, now, now);

  const { recoverStaleTasks } = requireFreshWithMocks('../src/lib/memory-queue.ts', {
    '@/lib/db': { getDb: () => db },
    '@/lib/memory-engine': noopMemoryEngine,
    '@/lib/settings': noopSettings,
    '@/lib/memory-profile': noopProfile,
  });
  recoverStaleTasks();

  const row = db.prepare('SELECT status, claim_token, started_at FROM memory_tasks WHERE id = 1').get();
  assert.equal(row.status, 'processing');
  assert.equal(row.claim_token, 'live-token');
  assert.ok(row.started_at);
});

test('recoverStaleTasks resets processing task with expired lease', () => {
  const db = memoryTasksDb();
  const stale = new Date(Date.now() - 400_000).toISOString();
  db.prepare(`
    INSERT INTO memory_tasks (
      character_id, conversation_id, message_ids, status, claim_token, lease_expires_at,
      started_at, created_at, updated_at
    )
    VALUES ('c1', 'conv1', '[]', 'processing', 'stale-token', datetime('now', '-1 minute'), ?, ?, ?)
  `).run(stale, stale, stale);

  const { recoverStaleTasks } = requireFreshWithMocks('../src/lib/memory-queue.ts', {
    '@/lib/db': { getDb: () => db },
    '@/lib/memory-engine': noopMemoryEngine,
    '@/lib/settings': noopSettings,
    '@/lib/memory-profile': noopProfile,
  });
  recoverStaleTasks();

  const row = db.prepare('SELECT status, claim_token, lease_expires_at, started_at FROM memory_tasks WHERE id = 1').get();
  assert.equal(row.status, 'pending');
  assert.equal(row.claim_token, null);
  assert.equal(row.lease_expires_at, null);
  assert.equal(row.started_at, null);
});

test('boot recovery wakes again once an unexpired orphan lease expires', async t => {
  const fakeTimers = installFakeTimers(t);
  const db = memoryTasksDb();
  const { recoverStaleTasks } = requireFreshWithMocks('../src/lib/memory-queue.ts', {
    '@/lib/db': { getDb: () => db },
    '@/lib/memory-engine': noopMemoryEngine,
    '@/lib/settings': noopSettings,
    '@/lib/memory-profile': noopProfile,
  });
  const { recoverAndWakeAtLeaseExpiry } = require('../src/lib/background-task-recovery.ts');
  const now = new Date().toISOString();
  // 快速重启：上个进程留下的 processing 任务，租约还没过期。
  // datetime 只精确到秒，+1 秒的租约一跨整秒就已到期；+2 秒保证写入后至少还有 1 秒。
  // 模块加载放在写入之前，加载耗时不占用这段余量。
  db.prepare(`
    INSERT INTO memory_tasks (
      character_id, conversation_id, message_ids, status, claim_token, lease_expires_at,
      started_at, created_at, updated_at
    )
    VALUES ('c1', 'conv1', '[]', 'processing', 'orphan-token', datetime('now', '+2 seconds'), ?, ?, ?)
  `).run(now, now, now);

  let triggers = 0;
  recoverAndWakeAtLeaseExpiry(db, 'memory_tasks', {
    recover: recoverStaleTasks,
    trigger: () => { triggers += 1; },
  }, error => { throw error; });

  // 启动这一次：未过期租约不抢，trigger 只跑一次
  assert.equal(db.prepare('SELECT status FROM memory_tasks WHERE id = 1').get().status, 'processing');
  assert.equal(triggers, 1);

  // SQLite datetime('now') 读取系统时钟，先将测试夹具租约推进为已过期，再触发虚拟定时器
  db.prepare(`UPDATE memory_tasks SET lease_expires_at = datetime('now', '-1 second') WHERE id = 1`).run();
  // 定时器最晚在 2 秒租约 + 1 秒宽限后触发
  fakeTimers.tick(3600);

  // 租约到期后必须自动补跑 recover + trigger，而不是闲置到下一次业务触发
  const row = db.prepare('SELECT status, claim_token FROM memory_tasks WHERE id = 1').get();
  assert.equal(row.status, 'pending');
  assert.equal(row.claim_token, null);
  assert.equal(triggers, 2);
});

test('boot recovery arms no wake timer when no unexpired lease is left', async t => {
  const fakeTimers = installFakeTimers(t);
  const db = memoryTasksDb();
  const stale = new Date(Date.now() - 400_000).toISOString();
  db.prepare(`
    INSERT INTO memory_tasks (
      character_id, conversation_id, message_ids, status, claim_token, lease_expires_at,
      started_at, created_at, updated_at
    )
    VALUES ('c1', 'conv1', '[]', 'processing', 'stale-token', datetime('now', '-1 minute'), ?, ?, ?)
  `).run(stale, stale, stale);

  const { recoverStaleTasks } = requireFreshWithMocks('../src/lib/memory-queue.ts', {
    '@/lib/db': { getDb: () => db },
    '@/lib/memory-engine': noopMemoryEngine,
    '@/lib/settings': noopSettings,
    '@/lib/memory-profile': noopProfile,
  });
  const { recoverAndWakeAtLeaseExpiry } = require('../src/lib/background-task-recovery.ts');
  let triggers = 0;
  recoverAndWakeAtLeaseExpiry(db, 'memory_tasks', {
    recover: recoverStaleTasks,
    trigger: () => { triggers += 1; },
  }, error => { throw error; });

  assert.equal(db.prepare('SELECT status FROM memory_tasks WHERE id = 1').get().status, 'pending');
  fakeTimers.tick(1300);
  assert.equal(triggers, 1);
});

test('processQueue resumes committed task without re-calling extractMemories', async () => {
  const db = memoryTasksDb();
  db.exec(`
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      token_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      metadata TEXT NOT NULL DEFAULT '{}',
      seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE characters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
  `);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO characters (id, name) VALUES ('c1', '角色A')`).run();
  db.prepare(`
    INSERT INTO messages (id, conversation_id, role, content, created_at, metadata, seq)
    VALUES ('m1', 'conv1', 'user', '用户消息足够长以便通过提取门槛检查', ?, '{}', 1)
  `).run(now);
  db.prepare(`
    INSERT INTO memory_tasks (
      character_id, conversation_id, message_ids, status, started_at,
      result_committed, result_insert_count, result_merge_count, created_at, updated_at
    ) VALUES ('c1', 'conv1', ?, 'pending', NULL, 1, 2, 1, ?, ?)
  `).run(JSON.stringify(['m1']), now, now);

  let extractCalls = 0;
  const { __processQueueForTest } = requireFreshWithMocks('../src/lib/memory-queue.ts', {
    '@/lib/db': { getDb: () => db },
    '@/lib/memory-engine': {
      extractMemories: async () => {
        extractCalls += 1;
        return { mergeCount: 0, insertCount: 0 };
      },
      getCommittedExtractionResult: (taskId) => {
        const row = db.prepare(
          'SELECT result_committed, result_insert_count, result_merge_count FROM memory_tasks WHERE id = ?',
        ).get(taskId);
        if (!row || !row.result_committed) return null;
        return { insertCount: row.result_insert_count, mergeCount: row.result_merge_count };
      },
    },
    '@/lib/settings': noopSettings,
    '@/lib/memory-profile': noopProfile,
  });

  await __processQueueForTest();

  assert.equal(extractCalls, 0);
  const task = db.prepare('SELECT status, merge_count FROM memory_tasks WHERE id = 1').get();
  assert.equal(task.status, 'done');
  assert.equal(task.merge_count, 1);
  const msg = db.prepare('SELECT metadata FROM messages WHERE id = ?').get('m1');
  assert.equal(JSON.parse(msg.metadata).memory_extracted, true);
});