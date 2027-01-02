import Database from 'better-sqlite3';
import { structuredLog } from '@/lib/structured-log';
import { registerAppEventSink } from '@/lib/app-events';
import path from 'path';
import fs from 'fs';
import { inferMemoryDefaults } from '@/lib/memory-category';
import { migrateMemoryEmbeddingTables } from '@/lib/memory-embedding-schema';
import {
  enableGeneratedImageFolderMigrationTracking,
  installGeneratedImageFolderMigrationTracking,
} from '@/lib/generated-image-folder-migration';
import { migrateCharacterTaskPromptsToGlobal, migrateGlobalBackgroundTaskSettings } from '@/lib/character-task-settings-migration';
import { recoverAndWakeAtLeaseExpiry } from '@/lib/background-task-recovery';
import { normalizeMemoryEngineSettings } from '@/lib/memory-runtime-policy';
import type { MemoryChatInjectionMode } from '@/types';

// 数据目录和数据库文件各自会触发构建追踪，两者都由运行时创建或挂载。
const DB_DIR = path.join(/* turbopackIgnore: true */ process.cwd(), 'data');
const DB_PATH = path.join(/* turbopackIgnore: true */ DB_DIR, 'lumimuse.db');
const GENERATED_IMAGE_FOLDER_MIGRATION_KEY = 'migration_generated_images_by_character_v1';
export const CURRENT_SCHEMA_VERSION = 3;

let _db: Database.Database | null = null;
const ensuredMemoryProfileDbs = new WeakSet<Database.Database>();

function parsePersistedSetting(value: string | undefined): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** 首次加角色字段时，把升级前唯一的全局选择复制到每个已有角色。 */
function legacyGlobalMemoryChatMode(db: Database.Database): MemoryChatInjectionMode {
  try {
    const rows = db.prepare(
      "SELECT key, value FROM settings WHERE key IN ('memory_engine', 'limit_inject')",
    ).all() as Array<{ key: string; value: string }>;
    const values = new Map(rows.map(row => [row.key, parsePersistedSetting(row.value)]));
    const rawLimitInject = values.get('limit_inject');
    const limitInject = rawLimitInject === true || rawLimitInject === 1;
    return normalizeMemoryEngineSettings(values.get('memory_engine'), limitInject).chat_injection_mode;
  } catch {
    return 'full';
  }
}

function backfillMemoryDefaults(
  db: Database.Database,
  needsMemoryKindBackfill: boolean,
  needsImportanceBackfill: boolean,
  needsEmotionalWeightBackfill: boolean,
): void {
  // 始终可重复：NULL/空值必补；列默认值(general/0.5/0.0)在对应开关打开时按 category 重推断。
  // 对已人工改过、且不是列默认值的行不会覆盖。
  const rows = db.prepare(`
    SELECT id, category, memory_kind, importance, emotional_weight
    FROM memories
    WHERE memory_kind IS NULL
       OR memory_kind = ''
       OR importance IS NULL
       OR emotional_weight IS NULL
       OR (? AND memory_kind = 'general')
       OR (? AND importance = 0.5)
       OR (? AND emotional_weight = 0.0)
  `).all(
    needsMemoryKindBackfill ? 1 : 0,
    needsImportanceBackfill ? 1 : 0,
    needsEmotionalWeightBackfill ? 1 : 0,
  ) as Array<{
    id: string;
    category: string;
    memory_kind: string | null;
    importance: number | null;
    emotional_weight: number | null;
  }>;

  const update = db.prepare(`
    UPDATE memories
    SET memory_kind = ?,
        importance = ?,
        emotional_weight = ?
    WHERE id = ?
  `);

  const writeDefaults = db.transaction(() => {
    for (const row of rows) {
      const defaults = inferMemoryDefaults(row.category);
      const nextKind = (!row.memory_kind || row.memory_kind === '' || (needsMemoryKindBackfill && row.memory_kind === 'general'))
        ? defaults.memory_kind
        : row.memory_kind;
      const nextImportance = (row.importance === null || (needsImportanceBackfill && row.importance === 0.5))
        ? defaults.importance
        : row.importance;
      const nextEmotional = (row.emotional_weight === null || (needsEmotionalWeightBackfill && row.emotional_weight === 0.0))
        ? defaults.emotional_weight
        : row.emotional_weight;

      // 跳过无变化的行，避免把已是正确 category 默认值的记忆反复 UPDATE
      if (
        nextKind === row.memory_kind
        && nextImportance === row.importance
        && nextEmotional === row.emotional_weight
      ) {
        continue;
      }

      update.run(nextKind, nextImportance, nextEmotional, row.id);
    }
  });

  writeDefaults();
}

export function __migrateForTests(db: Database.Database): void {
  migrate(db);
}

/** 测试专用：关闭并清空模块级单例，避免用例之间串库。 */
export function __resetDbForTests(): void {
  if (_db) {
    try { _db.close(); } catch { /* ignore close errors in tests */ }
  }
  _db = null;
}

/**
 * 测试专用：直接把模块级单例 _db 指向调用方提供的连接（通常是 :memory:）。
 * 与 __resetDbForTests 配对使用；本函数不关闭旧连接。
 */
export function __setDbForTests(db: Database.Database): void {
  _db = db;
}

export function getDb(): Database.Database {
  if (_db) return _db;

  if (!fs.existsSync(DB_DIR)) {
    fs.mkdirSync(DB_DIR, { recursive: true });
  }

  // 先用局部变量建连并 migrate；全部成功后再赋给 _db。
  // 若 migrate 中途抛错（含 user_version 前向拒绝），不得把半迁移连接留在单例里，
  // 否则后续 getDb() 会直接返回坏连接，fail-fast 只挡第一个请求。
  const db = new Database(DB_PATH);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    // 记忆系统有多处后台并发写（embedding drain、profile 队列、提取队列，甚至跨进程）。
    // 默认 busy_timeout=0 会在撞写锁时立即抛 SQLITE_BUSY；设为 5s 让写入短暂等待重试而非直接失败。
    db.pragma('busy_timeout = 5000');
    migrate(db);
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    throw err;
  }
  _db = db;
  registerAppEventSink(db);
  enableGeneratedImageFolderMigrationTracking(db);

  // 生产环境未设置访问密码时记录明确状态：默认 fail-closed 拦截受保护请求（503），
  // 仅在显式设置 ALLOW_UNAUTHENTICATED_PRODUCTION=1 时才允许无鉴权运行。
  if (process.env.NODE_ENV === 'production' && !process.env.ACCESS_PASSWORD) {
    const allowUnauth = process.env.ALLOW_UNAUTHENTICATED_PRODUCTION?.trim().toLowerCase();
    if (allowUnauth === '1' || allowUnauth === 'true') {
      console.warn(
        '[lumimuse] WARNING: ACCESS_PASSWORD is not set in production mode, ' +
        'and ALLOW_UNAUTHENTICATED_PRODUCTION is enabled. All routes are publicly accessible.'
      );
    } else {
      console.error(
        '[lumimuse] ERROR: ACCESS_PASSWORD is not set in production mode. ' +
        'Protected routes and APIs are blocked (HTTP 503) fail-closed. ' +
        'Set ACCESS_PASSWORD to enable authentication, or set ALLOW_UNAUTHENTICATED_PRODUCTION=1 only in an isolated environment.'
      );
    }
  }

  // 服务启动时把上次崩溃遗留的 processing 任务重置为 pending，并触发 drain。
  // 延迟 import 避免循环依赖（memory-queue → db → memory-queue）。
  // recoverStale* 仅回收已超过租约窗口的 processing（崩溃孤儿）；另一实例 in-flight 任务不会被抢回。
  // 各队列独立 boot：一条失败不得拖垮其余队列。
  setImmediate(() => {
    for (const entry of BACKGROUND_QUEUE_BOOT) {
      void entry.run(entry.onError).catch(entry.onError);
    }
  });

  return _db;
}

/**
 * 后台队列启动注册表：每条独立 import + recover + trigger。
 * 新增队列时在此追加一项即可，不要再往 getDb 里堆 setImmediate 分支。
 * 四个租约队列（提取、画像、片单、向量索引）走 recoverAndWakeAtLeaseExpiry：快速重启留下的未过期租约到期后会自动补跑一次。
 */
const BACKGROUND_QUEUE_BOOT: Array<{
  run: (onError: (err: unknown) => void) => Promise<void>;
  onError: (err: unknown) => void;
}> = [
  {
    run: async (onError) => {
      const { recoverStaleTasks, triggerQueue } = await import('@/lib/memory-queue');
      recoverAndWakeAtLeaseExpiry(getDb(), 'memory_tasks', {
        recover: recoverStaleTasks,
        trigger: triggerQueue,
      }, onError);
    },
    onError: (err) => {
      // 不静默吞错：启动期失败必须可见，否则记忆队列恢复出问题用户根本无从察觉
      structuredLog('error', 'memory.queue.boot_failed', {
        operation: 'recover_and_drain', status: 'failed',
      }, err);
    },
  },
  {
    run: async (onError) => {
      const { recoverStaleMemoryProfileTasks, triggerMemoryProfileQueue } = await import('@/lib/memory-profile');
      recoverAndWakeAtLeaseExpiry(getDb(), 'character_memory_profile_update_tasks', {
        recover: recoverStaleMemoryProfileTasks,
        trigger: triggerMemoryProfileQueue,
      }, onError);
    },
    onError: (err) => {
      structuredLog('error', 'memory.profile.boot_failed', {
        operation: 'recover_and_drain', status: 'failed',
      }, err);
    },
  },
  {
    run: async (onError) => {
      const { recoverStaleWorksCatalogTasks, triggerWorksCatalogQueue } = await import('@/lib/works-catalog-update');
      recoverAndWakeAtLeaseExpiry(getDb(), 'character_works_update_tasks', {
        recover: recoverStaleWorksCatalogTasks,
        trigger: triggerWorksCatalogQueue,
      }, onError);
    },
    onError: (err) => {
      structuredLog('error', 'memory.works_catalog.boot_failed', {
        operation: 'recover_and_drain', status: 'failed',
      }, err);
    },
  },
  {
    // 向量索引：recover 后必须 trigger（仅 recover 时 pending 可能长期闲置）。
    // drain 自带 config 缺失短路与 claim 守卫，启动触发是安全的。
    // trigger 单独 try/catch：recover 成功但 trigger 失败时保留 recovery_failed / boot_trigger_failed 分流。
    run: async (onError) => {
      const { recoverStaleMemoryEmbeddingTasks } = await import('@/lib/memory-embeddings');
      const triggerDrain = async () => {
        try {
          const { triggerMemoryIndexProcessing } = await import('@/lib/memory-index');
          triggerMemoryIndexProcessing();
        } catch (triggerErr) {
          structuredLog('error', 'memory.embedding.boot_trigger_failed', {
            operation: 'trigger_drain', status: 'failed',
          }, triggerErr);
        }
      };
      recoverAndWakeAtLeaseExpiry(getDb(), 'memory_embedding_tasks', {
        recover: recoverStaleMemoryEmbeddingTasks,
        trigger: () => { void triggerDrain(); },
      }, onError);
    },
    onError: (err) => {
      structuredLog('error', 'memory.embedding.recovery_failed', {
        operation: 'recover_stale', status: 'failed',
      }, err);
    },
  },
  {
    run: async () => {
      const { triggerGeneratedImageFolderMigration } = await import('@/lib/generated-image-folder-migration');
      await triggerGeneratedImageFolderMigration({ db: getDb() });
    },
    onError: (err) => {
      structuredLog('error', 'image.folder_migration.boot_failed', {
        operation: 'migrate_legacy_generated_images', status: 'failed',
      }, err);
    },
  },
];

export function ensureMemoryProfileTables(db: Database.Database): void {
  if (ensuredMemoryProfileDbs.has(db)) return;

  db.exec(`
    CREATE TABLE IF NOT EXISTS character_memory_profiles (
      character_id TEXT PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
      profile_name TEXT NOT NULL DEFAULT '',
      relationship_state TEXT NOT NULL DEFAULT '',
      recent_story_state TEXT NOT NULL DEFAULT '',
      emotional_baseline TEXT NOT NULL DEFAULT '',
      open_threads TEXT NOT NULL DEFAULT '[]',
      user_profile_summary TEXT NOT NULL DEFAULT '',
      pinned_summary TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      source_time TEXT,
      source_msg_ids TEXT,
      rollback_revision INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS character_memory_profile_update_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      reason TEXT NOT NULL,
      patch_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      claim_token TEXT,
      lease_expires_at TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      source_time TEXT
    );

    CREATE TABLE IF NOT EXISTS character_memory_profile_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      version_number INTEGER NOT NULL,
      snapshot_json TEXT NOT NULL,
      reason TEXT NOT NULL,
      task_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      source_time TEXT,
      source_msg_ids TEXT,
      superseded INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_memory_profile_update_tasks_character_status
      ON character_memory_profile_update_tasks(character_id, status);
    CREATE INDEX IF NOT EXISTS idx_memory_profile_versions_character
      ON character_memory_profile_versions(character_id, version_number DESC);
  `);

  const profileCols = db.prepare("PRAGMA table_info(character_memory_profiles)").all() as { name: string }[];
  if (profileCols.length > 0 && !profileCols.some(c => c.name === 'profile_name')) {
    db.exec(`ALTER TABLE character_memory_profiles ADD COLUMN profile_name TEXT NOT NULL DEFAULT ''`);
  }
  // source_time：画像内容所含信息的最晚发生时刻（来源消息时间，非写入时间），重新生成历史消息时据此挑选画像版本。
  // 旧行为 NULL，读取时退回 updated_at / created_at（写入时刻只会更晚，偏保守）。
  if (profileCols.length > 0 && !profileCols.some(c => c.name === 'source_time')) {
    db.exec(`ALTER TABLE character_memory_profiles ADD COLUMN source_time TEXT`);
  }
  // 与 source_time 同时刻的全部来源消息；旧画像缺少依据时保留 NULL。
  if (!profileCols.some(c => c.name === 'source_msg_ids')) {
    db.exec(`ALTER TABLE character_memory_profiles ADD COLUMN source_msg_ids TEXT`);
  }
  if (!profileCols.some(c => c.name === 'rollback_revision')) {
    db.exec(`ALTER TABLE character_memory_profiles ADD COLUMN rollback_revision INTEGER NOT NULL DEFAULT 0`);
  }

  const taskCols = db.prepare("PRAGMA table_info(character_memory_profile_update_tasks)").all() as { name: string }[];
  if (taskCols.length > 0 && !taskCols.some(c => c.name === 'claim_token')) {
    db.exec(`ALTER TABLE character_memory_profile_update_tasks ADD COLUMN claim_token TEXT`);
  }
  if (taskCols.length > 0 && !taskCols.some(c => c.name === 'lease_expires_at')) {
    db.exec(`ALTER TABLE character_memory_profile_update_tasks ADD COLUMN lease_expires_at TEXT`);
  }
  if (taskCols.length > 0 && !taskCols.some(c => c.name === 'source_time')) {
    db.exec(`ALTER TABLE character_memory_profile_update_tasks ADD COLUMN source_time TEXT`);
  }

  const versionCols = db.prepare("PRAGMA table_info(character_memory_profile_versions)").all() as { name: string }[];
  if (versionCols.length > 0 && !versionCols.some(c => c.name === 'source_time')) {
    db.exec(`ALTER TABLE character_memory_profile_versions ADD COLUMN source_time TEXT`);
  }
  if (!versionCols.some(c => c.name === 'source_msg_ids')) {
    db.exec(`ALTER TABLE character_memory_profile_versions ADD COLUMN source_msg_ids TEXT`);
  }
  // superseded：回滚到更早版本后，被跳过的那些版本置 1，不再算作当前画像的历史。
  if (versionCols.length > 0 && !versionCols.some(c => c.name === 'superseded')) {
    db.exec(`ALTER TABLE character_memory_profile_versions ADD COLUMN superseded INTEGER NOT NULL DEFAULT 0`);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_memory_profile_update_tasks_claim
      ON character_memory_profile_update_tasks(claim_token)
      WHERE claim_token IS NOT NULL;
  `);
  ensuredMemoryProfileDbs.add(db);
}

/** 创建角色提案不需要已有角色；旧角色关联提案继续沿用级联删除语义。 */
function allowCharacterlessAgentProposals(db: Database.Database): void {
  const columns = db.prepare('PRAGMA table_info(agent_proposals)').all() as { name: string; notnull: number }[];
  if (!columns.some(column => column.name === 'character_id' && column.notnull === 1)) return;
  // SQLite 在事务内忽略 foreign_keys 开关，必须在开始重建前完成切换。
  if (db.inTransaction) throw new Error('Agent 提案迁移必须在外部事务之外执行');
  const foreignKeys = Number(db.pragma('foreign_keys', { simple: true }));
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      const sequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'agent_proposals'")
        .get() as { seq: number } | undefined;
      const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_proposals' AND sql IS NOT NULL")
        .all() as { sql: string }[];
      db.exec(`
        CREATE TABLE __agent_proposals_nullable (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
          character_id TEXT REFERENCES characters(id) ON DELETE CASCADE,
          summary TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('pending', 'decided')),
          created_at TEXT NOT NULL,
          decided_at TEXT
        );
        INSERT INTO __agent_proposals_nullable (id, session_id, character_id, summary, status, created_at, decided_at)
          SELECT id, session_id, character_id, summary, status, created_at, decided_at FROM agent_proposals;
        DROP TABLE agent_proposals;
        ALTER TABLE __agent_proposals_nullable RENAME TO agent_proposals;
      `);
      for (const index of indexes) db.exec(index.sql);
      // 显式 ID 复制只保留现存最大 ID；还须保留曾经分配、后来被删除的 ID 高水位。
      if (sequence) {
        db.prepare("DELETE FROM sqlite_sequence WHERE name = 'agent_proposals'").run();
        db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('agent_proposals', sequence.seq);
      }
      const foreignKeyIssues = db.pragma('foreign_key_check') as unknown[];
      if (foreignKeyIssues.length > 0) throw new Error('Agent 提案迁移外键校验失败');
    })();
  } finally {
    db.pragma(`foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`);
  }
}

function migrate(db: Database.Database): void {
  const schemaVersion = Number(db.pragma('user_version', { simple: true }));
  if (schemaVersion > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `Database schema version ${schemaVersion} is newer than this build supports ${CURRENT_SCHEMA_VERSION}`,
    );
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS characters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      avatar_url TEXT,
      basic_info TEXT NOT NULL DEFAULT '',
      personality TEXT NOT NULL DEFAULT '',
      scenario TEXT NOT NULL DEFAULT '',
      greeting TEXT NOT NULL DEFAULT '',
      example_dialogue TEXT NOT NULL DEFAULT '',
      system_prompt TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      title TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
      content TEXT NOT NULL,
      token_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      metadata TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      category TEXT NOT NULL,
      content TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.8,
      tags TEXT NOT NULL DEFAULT '[]',
      source_msg_ids TEXT NOT NULL DEFAULT '[]',
      memory_kind TEXT NOT NULL DEFAULT 'general',
      importance REAL NOT NULL DEFAULT 0.5,
      emotional_weight REAL NOT NULL DEFAULT 0.0,
      status TEXT NOT NULL DEFAULT 'active',
      pinned INTEGER NOT NULL DEFAULT 0,
      last_used_at TEXT,
      usage_count INTEGER NOT NULL DEFAULT 0,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_memories_character ON memories(character_id);
    CREATE INDEX IF NOT EXISTS idx_conversations_character ON conversations(character_id);
  `);

  // 文件系统迁移不得阻塞同步 schema migration。这里只初始化一次性 marker；
  // getDb() 缓存健康连接后再由 BACKGROUND_QUEUE_BOOT 异步搬迁历史平铺生成图片。
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)')
    .run(GENERATED_IMAGE_FOLDER_MIGRATION_KEY, '0');
  installGeneratedImageFolderMigrationTracking(db);

  ensureMemoryProfileTables(db);

  // 增量迁移：memories 表补记忆系统升级字段，旧库无需重建表。
  // 加列与「回填 pending 标记」同事务提交：若随后回填崩溃，下次启动看到 value='0' 仍会重跑 category 推断，
  // 而不会因「列已存在」永久跳过。legacy 库无标记时不重推默认值，避免覆盖用户有意写的 general/0.5/0.0。
  const MEMORY_DEFAULTS_BACKFILL_KEY = 'migration_memory_defaults_backfill_v1';
  const memoryCols = db.prepare("PRAGMA table_info(memories)").all() as { name: string }[];
  const hasMemoryCol = (name: string) => memoryCols.some(c => c.name === name);
  const needsMemoryKindBackfill = !hasMemoryCol('memory_kind');
  const needsImportanceBackfill = !hasMemoryCol('importance');
  const needsEmotionalWeightBackfill = !hasMemoryCol('emotional_weight');
  const justAddedDefaultColumns =
    needsMemoryKindBackfill || needsImportanceBackfill || needsEmotionalWeightBackfill;

  db.transaction(() => {
    if (needsMemoryKindBackfill) {
      db.exec(`ALTER TABLE memories ADD COLUMN memory_kind TEXT NOT NULL DEFAULT 'general'`);
    }
    if (needsImportanceBackfill) {
      db.exec(`ALTER TABLE memories ADD COLUMN importance REAL NOT NULL DEFAULT 0.5`);
    }
    if (needsEmotionalWeightBackfill) {
      db.exec(`ALTER TABLE memories ADD COLUMN emotional_weight REAL NOT NULL DEFAULT 0.0`);
    }
    if (!hasMemoryCol('status')) {
      db.exec(`ALTER TABLE memories ADD COLUMN status TEXT NOT NULL DEFAULT 'active'`);
    }
    if (!hasMemoryCol('pinned')) {
      db.exec(`ALTER TABLE memories ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`);
    }
    if (!hasMemoryCol('last_used_at')) {
      db.exec(`ALTER TABLE memories ADD COLUMN last_used_at TEXT`);
    }
    if (!hasMemoryCol('usage_count')) {
      db.exec(`ALTER TABLE memories ADD COLUMN usage_count INTEGER NOT NULL DEFAULT 0`);
    }
    if (!hasMemoryCol('metadata')) {
      db.exec(`ALTER TABLE memories ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}'`);
    }
    if (justAddedDefaultColumns) {
      db.prepare(`
        INSERT INTO settings (key, value) VALUES (?, '0')
        ON CONFLICT(key) DO UPDATE SET value = '0'
      `).run(MEMORY_DEFAULTS_BACKFILL_KEY);
    }
  })();

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_memories_character_status_priority
      ON memories(character_id, status, COALESCE(pinned, 0) DESC, COALESCE(importance, 0) DESC, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memories_character_status_created
      ON memories(character_id, status, created_at);
  `);

  const backfillMarker = db.prepare('SELECT value FROM settings WHERE key = ?')
    .get(MEMORY_DEFAULTS_BACKFILL_KEY) as { value: string } | undefined;
  const backfillPending = backfillMarker?.value === '0';
  const shouldInferColumnDefaults = justAddedDefaultColumns || backfillPending;

  // NULL/空值始终可补；列默认值仅在刚加列或 pending 时按 category 推断。
  backfillMemoryDefaults(
    db,
    shouldInferColumnDefaults,
    shouldInferColumnDefaults,
    shouldInferColumnDefaults,
  );

  // 回填成功后标完成；legacy 无标记库也写入 '1'，避免后续误判。
  if (shouldInferColumnDefaults || !backfillMarker) {
    db.prepare(`
      INSERT INTO settings (key, value) VALUES (?, '1')
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(MEMORY_DEFAULTS_BACKFILL_KEY);
  }

  // 旁路表：为后续 embedding、角色级覆盖配置和无效候选隔离提供数据基础
  migrateMemoryEmbeddingTables(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS character_memory_configs (
      character_id TEXT PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
      enabled INTEGER,
      memory_package_token_budget INTEGER,
      profile_token_budget INTEGER,
      pinned_token_budget INTEGER,
      open_threads_token_budget INTEGER,
      retrieval_token_budget INTEGER,
      memory_max_inject_override INTEGER,
      vector_enabled_override INTEGER,
      reranker_enabled_override INTEGER,
      vector_top_k_override INTEGER,
      reranker_top_k_override INTEGER,
      embedding_model_override TEXT,
      reranker_model_override TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memory_extraction_candidates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER,
      character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      conversation_id TEXT,
      raw_candidate_json TEXT,
      raw_response TEXT,
      status TEXT NOT NULL,
      error_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_character_memory_configs_character ON character_memory_configs(character_id);
    CREATE INDEX IF NOT EXISTS idx_memory_extraction_candidates_character_status ON memory_extraction_candidates(character_id, status);
  `);

  // 增量迁移：为 messages 表添加 seq 列，用于同毫秒时的稳定排序
  const migrateMessageSeq = db.transaction(() => {
    const cols = db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    if (!cols.some(c => c.name === 'seq')) {
      db.exec(`ALTER TABLE messages ADD COLUMN seq INTEGER NOT NULL DEFAULT 0`);
    }
    // 用 rowid 回填已有数据，保证历史消息顺序稳定
    db.exec(`UPDATE messages SET seq = rowid WHERE seq = 0`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_seq ON messages(conversation_id, seq)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_conversation_created_seq ON messages(conversation_id, created_at, seq)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at)`);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_generated_images
        ON messages(conversation_id, role, created_at DESC, seq DESC)
        WHERE role = 'assistant' AND metadata LIKE '%"generatedImages"%'
    `);
  });
  migrateMessageSeq();

  // 增量迁移：为 conversations 表添加链式引用列（「仅索引复制」）
  // parent_id + parent_seq_end：子对话继承父对话中 seq <= parent_seq_end 的消息，
  // 不物理复制。读取时用 src/lib/conversation-chain.ts 展开成整条链的范围。
  const migrateConversationChain = db.transaction(() => {
    const cols = db.prepare("PRAGMA table_info(conversations)").all() as { name: string }[];
    if (!cols.some(c => c.name === 'parent_id')) {
      db.exec(`ALTER TABLE conversations ADD COLUMN parent_id TEXT REFERENCES conversations(id)`);
    }
    if (!cols.some(c => c.name === 'parent_seq_end')) {
      db.exec(`ALTER TABLE conversations ADD COLUMN parent_seq_end INTEGER`);
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_conversations_parent
        ON conversations(parent_id)
        WHERE parent_id IS NOT NULL
    `);
  });
  migrateConversationChain();

  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      id UNINDEXED,
      content,
      role UNINDEXED,
      conversation_id UNINDEXED,
      created_at UNINDEXED,
      seq UNINDEXED,
      tokenize = 'unicode61'
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts_trigram USING fts5(
      id UNINDEXED,
      content,
      role UNINDEXED,
      conversation_id UNINDEXED,
      created_at UNINDEXED,
      seq UNINDEXED,
      tokenize = 'trigram'
    );
  `);

  // v2：FTS 的 id 列是 UNINDEXED，按 id 删除会对虚表做全扫描；角色/对话批量删除时，
  // 每条 messages DELETE 都触发两次全扫描，整体退化为 O(n²)。让 FTS rowid 与 messages.rowid
  // 一一对应后，触发器可以走 FTS5 的 rowid 等值路径。旧触发器必须显式重建，
  // CREATE TRIGGER IF NOT EXISTS 不会替换已经存在的 v1 定义。
  if (schemaVersion < 2) {
    db.exec(`
      DROP TRIGGER IF EXISTS messages_fts_ai;
      DROP TRIGGER IF EXISTS messages_fts_ad;
      DROP TRIGGER IF EXISTS messages_fts_au;
      DROP TRIGGER IF EXISTS messages_fts_trigram_ai;
      DROP TRIGGER IF EXISTS messages_fts_trigram_ad;
      DROP TRIGGER IF EXISTS messages_fts_trigram_au;
    `);
  }

  db.exec(`
    CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, id, content, role, conversation_id, created_at, seq)
      VALUES (new.rowid, new.id, new.content, new.role, new.conversation_id, new.created_at, new.seq);
    END;

    CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
      DELETE FROM messages_fts WHERE rowid = old.rowid;
    END;

    CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF content, role, conversation_id, created_at, seq ON messages BEGIN
      DELETE FROM messages_fts WHERE rowid = old.rowid;
      INSERT INTO messages_fts(rowid, id, content, role, conversation_id, created_at, seq)
      VALUES (new.rowid, new.id, new.content, new.role, new.conversation_id, new.created_at, new.seq);
    END;

    CREATE TRIGGER IF NOT EXISTS messages_fts_trigram_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts_trigram(rowid, id, content, role, conversation_id, created_at, seq)
      VALUES (new.rowid, new.id, new.content, new.role, new.conversation_id, new.created_at, new.seq);
    END;

    CREATE TRIGGER IF NOT EXISTS messages_fts_trigram_ad AFTER DELETE ON messages BEGIN
      DELETE FROM messages_fts_trigram WHERE rowid = old.rowid;
    END;

    CREATE TRIGGER IF NOT EXISTS messages_fts_trigram_au AFTER UPDATE OF content, role, conversation_id, created_at, seq ON messages BEGIN
      DELETE FROM messages_fts_trigram WHERE rowid = old.rowid;
      INSERT INTO messages_fts_trigram(rowid, id, content, role, conversation_id, created_at, seq)
      VALUES (new.rowid, new.id, new.content, new.role, new.conversation_id, new.created_at, new.seq);
    END;
  `);

  const ftsCount = (db.prepare('SELECT COUNT(*) as count FROM messages_fts').get() as { count: number }).count;
  const messageCount = (db.prepare('SELECT COUNT(*) as count FROM messages').get() as { count: number }).count;
  const ftsRowidMismatch = ftsCount === messageCount && db.prepare(`
      SELECT 1
      FROM messages_fts fts
      LEFT JOIN messages m ON m.id = fts.id
      WHERE m.id IS NULL OR fts.rowid != m.rowid
      LIMIT 1
    `).get() !== undefined;
  // 行数一致仍可能是「孤儿行补齐缺行」或 v1 自增 rowid 与 messages.rowid 错位。
  // 两种情况都要重建；否则新的 rowid 删除触发器会删错行或留下索引孤儿。
  if (ftsCount !== messageCount || ftsRowidMismatch) {
    // 重建前先清空，避免与残留索引行冲突 / 产生重复
    db.exec(`DELETE FROM messages_fts`);
    db.exec(`
      INSERT INTO messages_fts(rowid, id, content, role, conversation_id, created_at, seq)
      SELECT rowid, id, content, role, conversation_id, created_at, seq
      FROM messages
    `);
  }

  const trigramCount = (db.prepare('SELECT COUNT(*) as count FROM messages_fts_trigram').get() as { count: number }).count;
  const trigramRowidMismatch = trigramCount === messageCount && db.prepare(`
      SELECT 1
      FROM messages_fts_trigram fts
      LEFT JOIN messages m ON m.id = fts.id
      WHERE m.id IS NULL OR fts.rowid != m.rowid
      LIMIT 1
    `).get() !== undefined;
  if (trigramCount !== messageCount || trigramRowidMismatch) {
    db.exec(`DELETE FROM messages_fts_trigram`);
    db.exec(`
      INSERT INTO messages_fts_trigram(rowid, id, content, role, conversation_id, created_at, seq)
      SELECT rowid, id, content, role, conversation_id, created_at, seq
      FROM messages
    `);
  }

  // 增量迁移：记忆提取任务持久化表，服务重启后可恢复未完成任务
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      message_ids TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'processing', 'done', 'failed')),
      merge_count INTEGER NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      claim_token TEXT,
      lease_expires_at TEXT,
      started_at TEXT,
      result_committed INTEGER NOT NULL DEFAULT 0,
      result_insert_count INTEGER NOT NULL DEFAULT 0,
      result_merge_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_memory_tasks_status ON memory_tasks(status);
    CREATE INDEX IF NOT EXISTS idx_memory_tasks_conversation ON memory_tasks(conversation_id);
  `);

  // 增量迁移：memory_tasks 表补 merge_count 列（旧数据库兼容）
  const taskCols = db.prepare("PRAGMA table_info(memory_tasks)").all() as { name: string }[];
  if (taskCols.length > 0 && !taskCols.some(c => c.name === 'merge_count')) {
    db.exec(`ALTER TABLE memory_tasks ADD COLUMN merge_count INTEGER NOT NULL DEFAULT 0`);
  }
  if (taskCols.length > 0 && !taskCols.some(c => c.name === 'retry_count')) {
    db.exec(`ALTER TABLE memory_tasks ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0`);
  }
  if (taskCols.length > 0 && !taskCols.some(c => c.name === 'error_message')) {
    db.exec(`ALTER TABLE memory_tasks ADD COLUMN error_message TEXT`);
  }
  if (taskCols.length > 0 && !taskCols.some(c => c.name === 'result_committed')) {
    db.exec(`ALTER TABLE memory_tasks ADD COLUMN result_committed INTEGER NOT NULL DEFAULT 0`);
  }
  if (taskCols.length > 0 && !taskCols.some(c => c.name === 'result_insert_count')) {
    db.exec(`ALTER TABLE memory_tasks ADD COLUMN result_insert_count INTEGER NOT NULL DEFAULT 0`);
  }
  if (taskCols.length > 0 && !taskCols.some(c => c.name === 'result_merge_count')) {
    db.exec(`ALTER TABLE memory_tasks ADD COLUMN result_merge_count INTEGER NOT NULL DEFAULT 0`);
  }
  if (taskCols.length > 0 && !taskCols.some(c => c.name === 'claim_token')) {
    db.exec(`ALTER TABLE memory_tasks ADD COLUMN claim_token TEXT`);
  }
  if (taskCols.length > 0 && !taskCols.some(c => c.name === 'lease_expires_at')) {
    db.exec(`ALTER TABLE memory_tasks ADD COLUMN lease_expires_at TEXT`);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_memory_tasks_claim
      ON memory_tasks(claim_token)
      WHERE claim_token IS NOT NULL;
  `);
  const migrateMemoryTaskStartedAt = db.transaction(() => {
    const currentTaskCols = db.prepare("PRAGMA table_info(memory_tasks)").all() as { name: string }[];
    if (currentTaskCols.length > 0 && !currentTaskCols.some(c => c.name === 'started_at')) {
      db.exec(`ALTER TABLE memory_tasks ADD COLUMN started_at TEXT`);
    }
    db.exec(`
      UPDATE memory_tasks
      SET started_at = updated_at
      WHERE status = 'processing' AND started_at IS NULL
    `);
  });
  migrateMemoryTaskStartedAt();

  // 增量迁移：轮询 GET /api/memory-tasks 所需的复合索引、活跃任务部分索引与作用域索引表。
  // 仅新增索引/表/触发器，不提升 CURRENT_SCHEMA_VERSION，旧镜像仍可兼容回滚。
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_memory_tasks_conversation_updated
      ON memory_tasks(conversation_id, updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_memory_tasks_conversation_active
      ON memory_tasks(conversation_id, updated_at DESC, id DESC)
      WHERE status IN ('pending', 'processing');
  `);

  const migrateMemoryTaskScopes = db.transaction(() => {
    const scopesExisted = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_task_scopes'"
    ).get() !== undefined;

    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_task_scopes (
        task_id INTEGER NOT NULL,
        conversation_id TEXT NOT NULL,
        min_seq INTEGER NOT NULL,
        is_cross INTEGER NOT NULL DEFAULT 0 CHECK(is_cross IN (0, 1)),
        PRIMARY KEY (conversation_id, min_seq, task_id)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_task_scopes_task
        ON memory_task_scopes(task_id);
      CREATE INDEX IF NOT EXISTS idx_memory_task_scopes_cross
        ON memory_task_scopes(conversation_id, task_id)
        WHERE is_cross = 1;

      CREATE TRIGGER IF NOT EXISTS memory_tasks_scopes_ai
      AFTER INSERT ON memory_tasks
      BEGIN
        INSERT OR REPLACE INTO memory_task_scopes (task_id, conversation_id, min_seq, is_cross)
        SELECT
          NEW.id,
          m.conversation_id,
          MIN(m.seq),
          CASE WHEN m.conversation_id != NEW.conversation_id THEN 1 ELSE 0 END
        FROM json_each(
          CASE WHEN json_valid(NEW.message_ids) THEN NEW.message_ids ELSE '[]' END
        ) AS task_message
        CROSS JOIN messages AS m
        WHERE task_message.type = 'text'
          AND m.id = task_message.value
        GROUP BY m.conversation_id;
      END;

      CREATE TRIGGER IF NOT EXISTS memory_tasks_scopes_au
      AFTER UPDATE OF conversation_id, message_ids ON memory_tasks
      BEGIN
        DELETE FROM memory_task_scopes WHERE task_id = OLD.id;
        INSERT OR REPLACE INTO memory_task_scopes (task_id, conversation_id, min_seq, is_cross)
        SELECT
          NEW.id,
          m.conversation_id,
          MIN(m.seq),
          CASE WHEN m.conversation_id != NEW.conversation_id THEN 1 ELSE 0 END
        FROM json_each(
          CASE WHEN json_valid(NEW.message_ids) THEN NEW.message_ids ELSE '[]' END
        ) AS task_message
        CROSS JOIN messages AS m
        WHERE task_message.type = 'text'
          AND m.id = task_message.value
        GROUP BY m.conversation_id;
      END;

      CREATE TRIGGER IF NOT EXISTS memory_tasks_scopes_ad
      AFTER DELETE ON memory_tasks
      BEGIN
        DELETE FROM memory_task_scopes WHERE task_id = OLD.id;
      END;
    `);

    if (!scopesExisted) {
      db.exec(`
        INSERT OR REPLACE INTO memory_task_scopes (task_id, conversation_id, min_seq, is_cross)
        SELECT
          task.id,
          m.conversation_id,
          MIN(m.seq),
          CASE WHEN m.conversation_id != task.conversation_id THEN 1 ELSE 0 END
        FROM memory_tasks AS task
        JOIN json_each(
          CASE WHEN json_valid(task.message_ids) THEN task.message_ids ELSE '[]' END
        ) AS task_message
        CROSS JOIN messages AS m
        WHERE task_message.type = 'text'
          AND m.id = task_message.value
        GROUP BY task.id, m.conversation_id
      `);
    }
  });
  migrateMemoryTaskScopes();

  // 增量迁移：模型列表缓存表
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_cache (
      api_base TEXT PRIMARY KEY,
      models TEXT NOT NULL DEFAULT '[]',
      cached_at TEXT NOT NULL DEFAULT (datetime('now')),
      key_hash TEXT
    );
  `);
  // 增量迁移：缓存归属到「api_base + 密钥指纹」。旧行 key_hash 为 NULL，永不命中，下次拉取时覆盖。
  const modelCacheCols = db.prepare("PRAGMA table_info(model_cache)").all() as { name: string }[];
  if (!modelCacheCols.some(c => c.name === 'key_hash')) {
    db.exec(`ALTER TABLE model_cache ADD COLUMN key_hash TEXT`);
  }

  // 增量迁移：API 供应商表（支持保存多个 API 配置并切换）
  db.exec(`
    CREATE TABLE IF NOT EXISTS api_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      api_base TEXT NOT NULL DEFAULT '',
      api_key TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      temperature REAL NOT NULL DEFAULT 1,
      max_tokens INTEGER NOT NULL DEFAULT 4096,
      context_window INTEGER NOT NULL DEFAULT 131072,
      json_mode INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // 增量迁移：characters 表补 image_tags 列（角色生图标签）
  const charCols = db.prepare("PRAGMA table_info(characters)").all() as { name: string }[];

  // 增量迁移：characters 表补 basic_info 列（角色基本信息）
  if (!charCols.some(c => c.name === 'basic_info')) {
    db.exec(`ALTER TABLE characters ADD COLUMN basic_info TEXT NOT NULL DEFAULT ''`);
  }

  // 增量迁移：characters 表补 alternate_greetings 列（备用开场白 JSON 数组）
  if (!charCols.some(c => c.name === 'alternate_greetings')) {
    db.exec(`ALTER TABLE characters ADD COLUMN alternate_greetings TEXT NOT NULL DEFAULT '[]'`);
  }

  // 增量迁移：characters 表补 other_info 列（角色其他补充信息）
  if (!charCols.some(c => c.name === 'other_info')) {
    db.exec(`ALTER TABLE characters ADD COLUMN other_info TEXT NOT NULL DEFAULT ''`);
  }
  if (!charCols.some(c => c.name === 'image_tags')) {
    db.exec(`ALTER TABLE characters ADD COLUMN image_tags TEXT NOT NULL DEFAULT ''`);
  }
  if (!charCols.some(c => c.name === 'user_image_tags')) {
    db.exec(`ALTER TABLE characters ADD COLUMN user_image_tags TEXT NOT NULL DEFAULT ''`);
  }
  if (!charCols.some(c => c.name === 'image_prompt_other_requirements')) {
    db.exec(`ALTER TABLE characters ADD COLUMN image_prompt_other_requirements TEXT NOT NULL DEFAULT ''`);
  }
  if (!charCols.some(c => c.name === 'reply_suggestions_enabled')) {
    db.exec(`ALTER TABLE characters ADD COLUMN reply_suggestions_enabled INTEGER NOT NULL DEFAULT 0 CHECK(reply_suggestions_enabled IN (0, 1))`);
  }
  if (!charCols.some(c => c.name === 'background_model')) {
    db.exec(`ALTER TABLE characters ADD COLUMN background_model TEXT NOT NULL DEFAULT ''`);
  }
  if (!charCols.some(c => c.name === 'image_prompt_model')) {
    db.exec(`ALTER TABLE characters ADD COLUMN image_prompt_model TEXT NOT NULL DEFAULT ''`);
  }
  if (!charCols.some(c => c.name === 'background_reasoning_by_model')) {
    db.exec(`ALTER TABLE characters ADD COLUMN background_reasoning_by_model TEXT NOT NULL DEFAULT '{}'`);
  }
  if (!charCols.some(c => c.name === 'image_prompt_reasoning_by_model')) {
    db.exec(`ALTER TABLE characters ADD COLUMN image_prompt_reasoning_by_model TEXT NOT NULL DEFAULT '{}'`);
  }
  if (!charCols.some(c => c.name === 'background_provider_id')) {
    db.exec(`ALTER TABLE characters ADD COLUMN background_provider_id TEXT NOT NULL DEFAULT ''`);
  }
  migrateGlobalBackgroundTaskSettings(db);
  // 任务系统提示词按模型全局共享：旧库先汇总 characters 旧列到全局注册表，再 DROP 两列；新库直接初始化标记。
  migrateCharacterTaskPromptsToGlobal(db);

  // 聊天记忆注入模式从全局设置迁到角色：旧角色只在首次加列时复制一次旧全局有效值；
  // 此后全局字段即使变化也不得再覆盖角色。新建角色由列默认值使用 full。
  const addedCharacterMemoryChatMode = !charCols.some(c => c.name === 'memory_chat_injection_mode');
  if (addedCharacterMemoryChatMode) {
    db.transaction(() => {
      db.exec(`
        ALTER TABLE characters ADD COLUMN memory_chat_injection_mode TEXT NOT NULL DEFAULT 'full'
        CHECK(memory_chat_injection_mode IN ('full', 'local', 'hybrid', 'vector'))
      `);
      db.prepare('UPDATE characters SET memory_chat_injection_mode = ?')
        .run(legacyGlobalMemoryChatMode(db));
    })();
  } else {
    // 兼容早期 partial schema 或人工导入产生的可空/无 CHECK 列。
    db.exec(`
      UPDATE characters
      SET memory_chat_injection_mode = 'full'
      WHERE memory_chat_injection_mode IS NULL
         OR memory_chat_injection_mode NOT IN ('full', 'local', 'hybrid', 'vector')
    `);
  }

  // 增量迁移：characters 表补 sort_order 列（侧边栏拖拽排序，越小越靠前）
  const migrateCharacterSortOrder = db.transaction(() => {
    const currentCharCols = db.prepare("PRAGMA table_info(characters)").all() as { name: string }[];
    const addedSortOrder = !currentCharCols.some(c => c.name === 'sort_order');
    if (addedSortOrder) {
      db.exec(`ALTER TABLE characters ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`);
    }
    const sortOrderCounts = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN sort_order = 0 THEN 1 ELSE 0 END) AS zero_count
      FROM characters
    `).get() as { total: number; zero_count: number | null };
    if (addedSortOrder || (sortOrderCounts.total > 0 && sortOrderCounts.zero_count === sortOrderCounts.total)) {
      // 旧数据按 updated_at DESC 回填，保持当前观感不变；全 0 表示旧迁移只完成了加列。
      db.exec(`
        UPDATE characters
        SET sort_order = (
          SELECT rn FROM (
            SELECT id, ROW_NUMBER() OVER (ORDER BY updated_at DESC) AS rn FROM characters
          ) AS ranked
          WHERE ranked.id = characters.id
        )
      `);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_characters_sort_order ON characters(sort_order)`);
  });
  migrateCharacterSortOrder();

  // 增量迁移：侧边栏角色分组。分组与未分组角色共用顶层 sort_order；
  // 分组内成员的 characters.sort_order 表示组内顺序。只新增表和可空列，不提升
  // CURRENT_SCHEMA_VERSION，旧镜像不读这些字段，仍可回滚启动（分组成员会按组内顺序散回顶层）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS character_groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  const groupCharacterCols = db.prepare("PRAGMA table_info(characters)").all() as { name: string }[];
  if (!groupCharacterCols.some(c => c.name === 'group_id')) {
    db.exec(`ALTER TABLE characters ADD COLUMN group_id TEXT REFERENCES character_groups(id) ON DELETE SET NULL`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_characters_group ON characters(group_id, sort_order)`);

  // 增量迁移：conversations 表补 sort_order 列（对话列表拖拽排序，同角色内越小越靠前）
  const migrateConversationSortOrder = db.transaction(() => {
    const currentConvCols = db.prepare("PRAGMA table_info(conversations)").all() as { name: string }[];
    if (!currentConvCols.some(c => c.name === 'sort_order')) {
      db.exec(`ALTER TABLE conversations ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`);
      // 旧数据按原来的 updated_at DESC 回填，保持当前观感不变
      db.exec(`
        UPDATE conversations
        SET sort_order = (
          SELECT rn FROM (
            SELECT id, ROW_NUMBER() OVER (
              PARTITION BY character_id ORDER BY updated_at DESC, created_at DESC, id DESC
            ) AS rn FROM conversations
          ) AS ranked
          WHERE ranked.id = conversations.id
        )
      `);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_conversations_character_sort ON conversations(character_id, sort_order)`);
  });
  migrateConversationSortOrder();

  // 增量迁移：conversations 表补 ignore_memory 列（忽略记忆提取）
  const convCols = db.prepare("PRAGMA table_info(conversations)").all() as { name: string }[];
  if (!convCols.some(c => c.name === 'ignore_memory')) {
    db.exec(`ALTER TABLE conversations ADD COLUMN ignore_memory INTEGER NOT NULL DEFAULT 0`);
  }

  // 增量迁移：预设提示词（SillyTavern preset prompts 移植）
  // 设计：单层启用（entries.enabled 直接决定启用）+ sort_order 排序
  // 角色绑定 characters.active_preset_id：NULL/'__none__'=不使用预设 / uuid=具体预设
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_presets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      is_built_in INTEGER NOT NULL DEFAULT 0,
      story_plot_strip INTEGER NOT NULL DEFAULT 0,
      strip_tags TEXT NOT NULL DEFAULT '[]',
      import_warnings TEXT NOT NULL DEFAULT '[]',
      extensions TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS prompt_preset_entries (
      id TEXT PRIMARY KEY,
      preset_id TEXT NOT NULL REFERENCES prompt_presets(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('system','user','assistant')),
      content TEXT NOT NULL DEFAULT '',
      is_marker INTEGER NOT NULL DEFAULT 0,
      marker_key TEXT,
      is_system_prompt INTEGER NOT NULL DEFAULT 0,
      injection_position INTEGER NOT NULL DEFAULT 0,
      injection_depth INTEGER NOT NULL DEFAULT 4,
      injection_order INTEGER NOT NULL DEFAULT 100,
      forbid_overrides INTEGER NOT NULL DEFAULT 0,
      injection_trigger TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

  `);

  // 历史遗留：早期本地调试版本可能把 prompt_presets 建成 (id/name/data/source_filename) 这版不相容 schema
  // —— 该 schema 既不属于生产任何发布版，也不属于本仓库任何提交；迁移脚本只增列无法消化多余 NOT NULL 列。
  // 修复：检测 ORPHAN 列；若用户尚未在表中存数据则 DROP 重建（数据零损失），有数据则 fail-fast 让用户介入。
  const presetOrphanCols = db.prepare("PRAGMA table_info(prompt_presets)").all() as { name: string }[];
  const presetColNames = presetOrphanCols.map(c => c.name);
  const hasOrphanDataCol = presetColNames.includes('data');
  const hasOrphanFilenameCol = presetColNames.includes('source_filename');
  if (hasOrphanDataCol || hasOrphanFilenameCol) {
    const rowCount = (db.prepare('SELECT COUNT(*) AS n FROM prompt_presets').get() as { n: number }).n;
    if (rowCount > 0) {
      throw new Error(
        `[db.migrate] prompt_presets 检测到历史 schema 残留 (data/source_filename) 且表中已有 ${rowCount} 行；` +
        `为不破坏数据，请用户手工确认后删除表或迁移数据，再启动应用。`,
      );
    }
    db.exec(`DROP TABLE prompt_presets`);
    db.exec(`DROP TABLE IF EXISTS prompt_preset_entries`);
    db.exec(`
      CREATE TABLE prompt_presets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        is_built_in INTEGER NOT NULL DEFAULT 0,
        story_plot_strip INTEGER NOT NULL DEFAULT 0,
        strip_tags TEXT NOT NULL DEFAULT '[]',
        import_warnings TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS prompt_preset_entries (
        id TEXT PRIMARY KEY,
        preset_id TEXT NOT NULL REFERENCES prompt_presets(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('system','user','assistant')),
        content TEXT NOT NULL DEFAULT '',
        is_marker INTEGER NOT NULL DEFAULT 0,
        marker_key TEXT,
        is_system_prompt INTEGER NOT NULL DEFAULT 0,
        injection_position INTEGER NOT NULL DEFAULT 0,
        injection_depth INTEGER NOT NULL DEFAULT 4,
        injection_order INTEGER NOT NULL DEFAULT 100,
        forbid_overrides INTEGER NOT NULL DEFAULT 0,
        injection_trigger TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_prompt_preset_entries_preset ON prompt_preset_entries(preset_id, sort_order);
    `);
  }

  // prompt_presets / prompt_preset_entries 的列级增量迁移：兼容早期版本只建表但缺字段
  const presetCols = db.prepare("PRAGMA table_info(prompt_presets)").all() as { name: string }[];
  if (presetCols.length > 0 && !presetCols.some(c => c.name === 'description')) {
    db.exec(`ALTER TABLE prompt_presets ADD COLUMN description TEXT NOT NULL DEFAULT ''`);
  }
  if (presetCols.length > 0 && !presetCols.some(c => c.name === 'is_built_in')) {
    db.exec(`ALTER TABLE prompt_presets ADD COLUMN is_built_in INTEGER NOT NULL DEFAULT 0`);
  }
  if (presetCols.length > 0 && !presetCols.some(c => c.name === 'story_plot_strip')) {
    db.exec(`ALTER TABLE prompt_presets ADD COLUMN story_plot_strip INTEGER NOT NULL DEFAULT 0`);
  }
  if (presetCols.length > 0 && !presetCols.some(c => c.name === 'strip_tags')) {
    db.exec(`ALTER TABLE prompt_presets ADD COLUMN strip_tags TEXT NOT NULL DEFAULT '[]'`);
  }
  if (presetCols.length > 0 && !presetCols.some(c => c.name === 'import_warnings')) {
    db.exec(`ALTER TABLE prompt_presets ADD COLUMN import_warnings TEXT NOT NULL DEFAULT '[]'`);
  }
  // 预设插件配置（酒馆 `extensions.*`，SPreset 运行时靠它驱动）。旧库补列时默认空对象。
  if (presetCols.length > 0 && !presetCols.some(c => c.name === 'extensions')) {
    db.exec(`ALTER TABLE prompt_presets ADD COLUMN extensions TEXT NOT NULL DEFAULT '{}'`);
  }
  if (presetCols.length > 0 && !presetCols.some(c => c.name === 'created_at')) {
    db.exec(`ALTER TABLE prompt_presets ADD COLUMN created_at TEXT NOT NULL DEFAULT ''`);
  }
  if (presetCols.length > 0 && !presetCols.some(c => c.name === 'updated_at')) {
    db.exec(`ALTER TABLE prompt_presets ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''`);
  }
  db.exec(`
    UPDATE prompt_presets SET created_at = datetime('now') WHERE created_at IS NULL OR created_at = '';
    UPDATE prompt_presets SET updated_at = datetime('now') WHERE updated_at IS NULL OR updated_at = '';
  `);

  const presetEntryCols = db.prepare("PRAGMA table_info(prompt_preset_entries)").all() as { name: string }[];
  const entryCol = (name: string) => presetEntryCols.some(c => c.name === name);
  if (presetEntryCols.length > 0 && !entryCol('marker_key')) {
    db.exec(`ALTER TABLE prompt_preset_entries ADD COLUMN marker_key TEXT`);
  }
  if (presetEntryCols.length > 0 && !entryCol('is_system_prompt')) {
    db.exec(`ALTER TABLE prompt_preset_entries ADD COLUMN is_system_prompt INTEGER NOT NULL DEFAULT 0`);
  }
  if (presetEntryCols.length > 0 && !entryCol('injection_position')) {
    db.exec(`ALTER TABLE prompt_preset_entries ADD COLUMN injection_position INTEGER NOT NULL DEFAULT 0`);
  }
  if (presetEntryCols.length > 0 && !entryCol('injection_depth')) {
    db.exec(`ALTER TABLE prompt_preset_entries ADD COLUMN injection_depth INTEGER NOT NULL DEFAULT 4`);
  }
  if (presetEntryCols.length > 0 && !entryCol('injection_order')) {
    db.exec(`ALTER TABLE prompt_preset_entries ADD COLUMN injection_order INTEGER NOT NULL DEFAULT 100`);
  }
  if (presetEntryCols.length > 0 && !entryCol('forbid_overrides')) {
    db.exec(`ALTER TABLE prompt_preset_entries ADD COLUMN forbid_overrides INTEGER NOT NULL DEFAULT 0`);
  }
  if (presetEntryCols.length > 0 && !entryCol('injection_trigger')) {
    db.exec(`ALTER TABLE prompt_preset_entries ADD COLUMN injection_trigger TEXT NOT NULL DEFAULT '[]'`);
  }
  if (presetEntryCols.length > 0 && !entryCol('enabled')) {
    db.exec(`ALTER TABLE prompt_preset_entries ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1`);
  }
  if (presetEntryCols.length > 0 && !entryCol('sort_order')) {
    db.exec(`ALTER TABLE prompt_preset_entries ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`);
  }
  if (presetEntryCols.length > 0 && !entryCol('created_at')) {
    db.exec(`ALTER TABLE prompt_preset_entries ADD COLUMN created_at TEXT NOT NULL DEFAULT ''`);
  }
  if (presetEntryCols.length > 0 && !entryCol('updated_at')) {
    db.exec(`ALTER TABLE prompt_preset_entries ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''`);
  }
  db.exec(`
    UPDATE prompt_preset_entries SET created_at = datetime('now') WHERE created_at IS NULL OR created_at = '';
    UPDATE prompt_preset_entries SET updated_at = datetime('now') WHERE updated_at IS NULL OR updated_at = '';
  `);

  // 必须在列级迁移完成后建复合索引；早期 partial schema 可能尚无 sort_order。
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_prompt_preset_entries_preset
    ON prompt_preset_entries(preset_id, sort_order)
  `);

  // characters 表加 active_preset_id 列
  const charPresetCols = db.prepare("PRAGMA table_info(characters)").all() as { name: string }[];
  if (!charPresetCols.some(c => c.name === 'active_preset_id')) {
    db.exec(`ALTER TABLE characters ADD COLUMN active_preset_id TEXT`);
  }

  // 角色级「模型 → 预设」覆盖。preset_id 可为具体预设 uuid 或 '__none__'，因此不能做真 FK。
  db.exec(`
    CREATE TABLE IF NOT EXISTS character_model_preset_bindings (
      character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      model TEXT NOT NULL,
      preset_id TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (character_id, model)
    );
    CREATE INDEX IF NOT EXISTS idx_character_model_preset_bindings_preset
      ON character_model_preset_bindings(preset_id);
    CREATE INDEX IF NOT EXISTS idx_character_model_preset_bindings_character
      ON character_model_preset_bindings(character_id, sort_order);

    CREATE TABLE IF NOT EXISTS app_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      level TEXT NOT NULL,
      event TEXT NOT NULL,
      character_id TEXT,
      conversation_id TEXT,
      message_id TEXT,
      task_id TEXT,
      provider_id TEXT,
      model TEXT,
      http_status INTEGER,
      error_category TEXT,
      error_name TEXT,
      error_message TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_app_events_ts ON app_events(ts);

    -- Agent 的问题忽略状态独立保存，不修改原任务、候选或日志
    CREATE TABLE IF NOT EXISTS agent_status_dismissals (
      kind TEXT NOT NULL,
      source_id INTEGER NOT NULL,
      source_version TEXT NOT NULL,
      dismissed_at TEXT NOT NULL,
      PRIMARY KEY (kind, source_id)
    );

    -- 内置 Agent：只新增表、不提升 CURRENT_SCHEMA_VERSION，旧镜像不读这些表，仍可回滚启动
    CREATE TABLE IF NOT EXISTS agent_sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      character_id TEXT REFERENCES characters(id) ON DELETE SET NULL,
      conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_sessions_updated ON agent_sessions(updated_at);

    CREATE TABLE IF NOT EXISTS agent_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'tool', 'event')),
      content TEXT NOT NULL DEFAULT '',
      tool_calls_json TEXT,
      tool_call_id TEXT,
      tool_name TEXT,
      assistant_fields_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_messages_session ON agent_messages(session_id, id);

    CREATE TABLE IF NOT EXISTS agent_documents (
      key TEXT PRIMARY KEY CHECK(key IN ('agents', 'memory')),
      content TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_document_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL CHECK(key IN ('agents', 'memory')),
      content TEXT NOT NULL,
      source TEXT NOT NULL CHECK(source IN ('user', 'agent')),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_document_versions_key ON agent_document_versions(key, id);

    -- 已关联角色的提案随角色删除；创建角色提案不绑定角色，会话删除后历史仍保留
    CREATE TABLE IF NOT EXISTS agent_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
      character_id TEXT REFERENCES characters(id) ON DELETE CASCADE,
      summary TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending', 'decided')),
      created_at TEXT NOT NULL,
      decided_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agent_proposals_character ON agent_proposals(character_id, id);
    CREATE INDEX IF NOT EXISTS idx_agent_proposals_session ON agent_proposals(session_id);

    CREATE TABLE IF NOT EXISTS agent_proposal_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      proposal_id INTEGER NOT NULL REFERENCES agent_proposals(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      op TEXT NOT NULL CHECK(op IN (
        'create', 'update', 'retire', 'merge', 'archive',
        'repair_candidate', 'discard_candidate', 'report_conflict'
      )),
      reason TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      confidence REAL NOT NULL,
      before_json TEXT NOT NULL,
      after_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN (
        'pending', 'applied', 'rejected', 'stale', 'failed', 'undone', 'reported'
      )),
      reject_reason TEXT,
      result_json TEXT,
      applied_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agent_proposal_items_proposal ON agent_proposal_items(proposal_id, seq);
    -- 每次批准、撤销对每条受影响的记忆各记一条；memory_id 不设外键，记忆删除后历史仍在
    CREATE TABLE IF NOT EXISTS memory_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      memory_id TEXT NOT NULL,
      proposal_item_id INTEGER REFERENCES agent_proposal_items(id) ON DELETE SET NULL,
      op TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('apply', 'undo')),
      reason TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      before_json TEXT,
      after_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_revisions_memory ON memory_revisions(character_id, memory_id, id);
    CREATE INDEX IF NOT EXISTS idx_memory_revisions_item ON memory_revisions(proposal_item_id);

    -- 作品片单：每个角色每部作品一行，由程序按字段维护（见 works-catalog.ts）。
    -- 类型与状态取值在代码里校验；dismissed_at 非空即主人移除（墓碑，自动更新不会加回）。
    -- 只新增表、不提升 CURRENT_SCHEMA_VERSION，旧镜像不读这些表，仍可回滚启动。
    CREATE TABLE IF NOT EXISTS character_works (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      work_type TEXT NOT NULL,
      title TEXT NOT NULL,
      aliases TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL,
      rating TEXT NOT NULL DEFAULT '',
      progress TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      source_memory_ids TEXT NOT NULL DEFAULT '[]',
      source_msg_ids TEXT NOT NULL DEFAULT '[]',
      first_seen_at TEXT NOT NULL,
      first_seen_msg_ids TEXT NOT NULL DEFAULT '[]',
      dismissed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_character_works_character ON character_works(character_id, work_type);

    CREATE TABLE IF NOT EXISTS character_works_update_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      conversation_id TEXT,
      source_text TEXT NOT NULL,
      source_msg_ids TEXT NOT NULL DEFAULT '[]',
      source_time TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      claim_token TEXT,
      lease_expires_at TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_character_works_update_tasks_status ON character_works_update_tasks(status, id);
  `);

  const workCols = db.prepare('PRAGMA table_info(character_works)').all() as { name: string }[];
  if (!workCols.some(col => col.name === 'first_seen_msg_ids')) {
    db.exec("ALTER TABLE character_works ADD COLUMN first_seen_msg_ids TEXT NOT NULL DEFAULT '[]'");
  }

  allowCharacterlessAgentProposals(db);

  // Agent 会话最近一次上游 usage，供占用显示和估算校准；旧镜像按显式列名读取，加列不影响回滚
  const agentSessionCols = db.prepare("PRAGMA table_info(agent_sessions)").all() as { name: string }[];
  if (!agentSessionCols.some(col => col.name === 'last_usage_json')) {
    db.exec('ALTER TABLE agent_sessions ADD COLUMN last_usage_json TEXT');
  }

  // 主人消息的附件。与正文分开存：附件内容不算主人原话，也不放行其中的网址
  const agentMessageCols = db.prepare("PRAGMA table_info(agent_messages)").all() as { name: string }[];
  if (!agentMessageCols.some(col => col.name === 'attachments_json')) {
    db.exec('ALTER TABLE agent_messages ADD COLUMN attachments_json TEXT');
  }

  // settings.prompt_preset 已废弃；每次启动清掉历史行，避免 GET /api/settings 经 loadSettings 再带出该键
  db.prepare("DELETE FROM settings WHERE key = 'prompt_preset'").run();

  db.pragma(`user_version = ${CURRENT_SCHEMA_VERSION}`);
}
