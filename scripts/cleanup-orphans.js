/**
 * 孤儿数据清理脚本
 *
 * 用法：node scripts/cleanup-orphans.js
 * 加 --dry-run 参数只预览不实际删除：node scripts/cleanup-orphans.js --dry-run
 *
 * 清理范围：
 *   1. 孤儿消息（conversation_id 不存在于 conversations 表）
 *   2. 孤儿对话（character_id 不存在于 characters 表）
 *   3. 孤儿记忆（character_id 不存在于 characters 表）
 *   4. 孤儿记忆任务（conversation_id 不存在于 conversations 表）
 *   5. 孤儿 FTS 索引（messages_fts / messages_fts_trigram 中 id 不存在于 messages 表）
 */

const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

function resolveDbPath(cwd = process.cwd()) {
  return path.join(cwd, 'data', 'lumimuse.db');
}

function tableExists(db, tableName) {
  const row = db.prepare(`
    SELECT 1 FROM sqlite_master
    WHERE type = 'table' AND name = ?
  `).get(tableName);
  return row !== undefined;
}

function hasColumn(db, tableName, columnName) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  return cols.some(col => col.name === columnName);
}

function getTableStats(db) {
  return {
    characters: db.prepare('SELECT COUNT(*) as n FROM characters').get().n,
    conversations: db.prepare('SELECT COUNT(*) as n FROM conversations').get().n,
    messages: db.prepare('SELECT COUNT(*) as n FROM messages').get().n,
    memories: db.prepare('SELECT COUNT(*) as n FROM memories').get().n,
    memory_tasks: db.prepare('SELECT COUNT(*) as n FROM memory_tasks').get().n,
  };
}

function countFtsOrphans(db, tableName) {
  if (!tableExists(db, tableName)) return 0;
  try {
    return db.prepare(`
      SELECT COUNT(*) as n FROM ${tableName}
      WHERE id NOT IN (SELECT id FROM messages)
    `).get().n;
  } catch {
    // FTS 表可能不存在或不可读
    return 0;
  }
}

function detectOrphans(db) {
  const messages = db.prepare(`
    SELECT COUNT(*) as n FROM messages
    WHERE conversation_id NOT IN (SELECT id FROM conversations)
  `).get().n;

  const conversations = db.prepare(`
    SELECT COUNT(*) as n FROM conversations
    WHERE character_id NOT IN (SELECT id FROM characters)
  `).get().n;

  const memories = db.prepare(`
    SELECT COUNT(*) as n FROM memories
    WHERE character_id NOT IN (SELECT id FROM characters)
  `).get().n;

  const memoryTasks = db.prepare(`
    SELECT COUNT(*) as n FROM memory_tasks
    WHERE conversation_id NOT IN (SELECT id FROM conversations)
  `).get().n;

  const fts = countFtsOrphans(db, 'messages_fts');
  const ftsTrigram = countFtsOrphans(db, 'messages_fts_trigram');
  const total = messages + conversations + memories + memoryTasks + fts + ftsTrigram;

  return {
    messages,
    conversations,
    memories,
    memoryTasks,
    fts,
    ftsTrigram,
    total,
  };
}

function cleanupOrphans(db, options = {}) {
  const { dryRun = false, logger = console } = options;
  const log = logger && typeof logger.log === 'function' ? (...args) => logger.log(...args) : () => {};

  // ── 统计当前数据量 ──────────────────────────────────────────────
  const stats = getTableStats(db);

  log('📊 当前数据量：');
  log(`   角色：${stats.characters} 条`);
  log(`   对话：${stats.conversations} 条`);
  log(`   消息：${stats.messages} 条`);
  log(`   记忆：${stats.memories} 条`);
  log(`   记忆任务：${stats.memory_tasks} 条\n`);

  // ── 检测孤儿数据 ────────────────────────────────────────────────
  const orphans = detectOrphans(db);

  log('🔎 检测结果：');
  log(`   孤儿消息（对话已删除）：${orphans.messages} 条`);
  log(`   孤儿对话（角色已删除）：${orphans.conversations} 条`);
  log(`   孤儿记忆（角色已删除）：${orphans.memories} 条`);
  log(`   孤儿记忆任务：${orphans.memoryTasks} 条`);
  log(`   孤儿 FTS 索引：${orphans.fts} 条`);
  log(`   孤儿 FTS Trigram 索引：${orphans.ftsTrigram} 条\n`);

  const emptyDeleted = {
    messages: 0,
    conversationMessages: 0,
    conversationMemoryTasks: 0,
    conversations: 0,
    memories: 0,
    memoryTasks: 0,
    fts: 0,
    ftsTrigram: 0,
    total: 0,
  };

  if (orphans.total === 0) {
    log('✅ 数据库干净，没有孤儿数据！');
    return {
      dryRun,
      beforeStats: stats,
      afterStats: stats,
      orphans,
      deleted: emptyDeleted,
    };
  }

  if (dryRun) {
    log(`📋 预览：共发现 ${orphans.total} 条孤儿数据，运行不带 --dry-run 参数可实际清理。`);
    return {
      dryRun,
      beforeStats: stats,
      afterStats: stats,
      orphans,
      deleted: emptyDeleted,
    };
  }

  // ── 实际清理 ────────────────────────────────────────────────────
  log('🧹 开始清理...');

  const hasConversationParentId = hasColumn(db, 'conversations', 'parent_id');
  const hasMessagesFts = tableExists(db, 'messages_fts');
  const hasMessagesFtsTrigram = tableExists(db, 'messages_fts_trigram');

  const cleanup = db.transaction(() => {
    const deleted = { ...emptyDeleted };

    // 1. 孤儿消息
    if (orphans.messages > 0) {
      const r = db.prepare(`
        DELETE FROM messages
        WHERE conversation_id NOT IN (SELECT id FROM conversations)
      `).run();
      log(`   ✓ 删除孤儿消息：${r.changes} 条`);
      deleted.messages = r.changes;
      deleted.total += r.changes;
    }

    // 2. 孤儿对话（先删消息与记忆任务，再删对话，使用子查询避免 IN 参数数量上限）
    if (orphans.conversations > 0) {
      const msgR = db.prepare(`
        DELETE FROM messages
        WHERE conversation_id IN (
          SELECT id FROM conversations
          WHERE character_id NOT IN (SELECT id FROM characters)
        )
      `).run();
      if (msgR.changes > 0) {
        log(`   ✓ 删除孤儿对话下的消息：${msgR.changes} 条`);
        deleted.conversationMessages = msgR.changes;
      }

      const taskR = db.prepare(`
        DELETE FROM memory_tasks
        WHERE conversation_id IN (
          SELECT id FROM conversations
          WHERE character_id NOT IN (SELECT id FROM characters)
        )
      `).run();
      if (taskR.changes > 0) {
        log(`   ✓ 删除孤儿对话的记忆任务：${taskR.changes} 条`);
        deleted.conversationMemoryTasks = taskR.changes;
      }

      if (hasConversationParentId) {
        db.prepare(`
          UPDATE conversations
          SET parent_id = NULL
          WHERE parent_id IN (
            SELECT id FROM conversations
            WHERE character_id NOT IN (SELECT id FROM characters)
          )
        `).run();
      }

      const convR = db.prepare(`
        DELETE FROM conversations
        WHERE character_id NOT IN (SELECT id FROM characters)
      `).run();
      log(`   ✓ 删除孤儿对话：${convR.changes} 条`);
      deleted.conversations = convR.changes;
      deleted.total += convR.changes;
    }

    // 3. 孤儿记忆
    if (orphans.memories > 0) {
      const r = db.prepare(`
        DELETE FROM memories
        WHERE character_id NOT IN (SELECT id FROM characters)
      `).run();
      log(`   ✓ 删除孤儿记忆：${r.changes} 条`);
      deleted.memories = r.changes;
      deleted.total += r.changes;
    }

    // 4. 孤儿记忆任务
    if (orphans.memoryTasks > 0) {
      const r = db.prepare(`
        DELETE FROM memory_tasks
        WHERE conversation_id NOT IN (SELECT id FROM conversations)
      `).run();
      log(`   ✓ 删除孤儿记忆任务：${r.changes} 条`);
      deleted.memoryTasks = r.changes;
      deleted.total += r.changes;
    }

    // 5. 孤儿 FTS 索引（messages_fts）
    if (hasMessagesFts) {
      try {
        const r = db.prepare(`
          DELETE FROM messages_fts
          WHERE id NOT IN (SELECT id FROM messages)
        `).run();
        if (r.changes > 0 || orphans.fts > 0) {
          log(`   ✓ 删除孤儿 FTS 索引：${r.changes} 条`);
        }
        deleted.fts = r.changes;
        deleted.total += r.changes;
      } catch (e) {
        log(`   ⚠️  FTS 清理跳过：${e.message}`);
      }
    }

    // 6. 孤儿 FTS Trigram 索引（messages_fts_trigram）
    if (hasMessagesFtsTrigram) {
      try {
        const r = db.prepare(`
          DELETE FROM messages_fts_trigram
          WHERE id NOT IN (SELECT id FROM messages)
        `).run();
        if (r.changes > 0 || orphans.ftsTrigram > 0) {
          log(`   ✓ 删除孤儿 FTS Trigram 索引：${r.changes} 条`);
        }
        deleted.ftsTrigram = r.changes;
        deleted.total += r.changes;
      } catch (e) {
        log(`   ⚠️  FTS Trigram 清理跳过：${e.message}`);
      }
    }

    return deleted;
  });

  const deleted = cleanup();

  // ── 统计清理后数据量 ────────────────────────────────────────────
  const afterStats = getTableStats(db);

  log(`\n✅ 清理完成，共删除 ${deleted.total} 条孤儿数据`);
  log('\n📊 清理后数据量：');
  log(`   对话：${afterStats.conversations} 条（减少 ${stats.conversations - afterStats.conversations} 条）`);
  log(`   消息：${afterStats.messages} 条（减少 ${stats.messages - afterStats.messages} 条）`);
  log(`   记忆：${afterStats.memories} 条（减少 ${stats.memories - afterStats.memories} 条）`);
  log(`   记忆任务：${afterStats.memory_tasks} 条（减少 ${stats.memory_tasks - afterStats.memory_tasks} 条）`);

  return {
    dryRun,
    beforeStats: stats,
    afterStats,
    orphans,
    deleted,
  };
}

function runCli(argv = process.argv.slice(2), options = {}) {
  const {
    cwd = process.cwd(),
    dbPath = resolveDbPath(cwd),
    logger = console,
  } = options;
  const log = logger && typeof logger.log === 'function' ? (...args) => logger.log(...args) : () => {};
  const error = logger && typeof logger.error === 'function' ? (...args) => logger.error(...args) : () => {};
  const isDryRun = argv.includes('--dry-run');

  log('\n🔍 LumiMuse 孤儿数据清理工具');
  log(`📂 数据库路径：${dbPath}`);
  log(isDryRun ? '🔎 模式：预览（不实际删除）\n' : '⚠️  模式：实际删除\n');

  if (!fs.existsSync(dbPath) || !fs.statSync(dbPath).isFile()) {
    error(`❌ 数据库文件不存在：${dbPath}`);
    return 1;
  }

  const db = new Database(dbPath);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    cleanupOrphans(db, { dryRun: isDryRun, logger });
    return 0;
  } finally {
    db.close();
  }
}

if (require.main === module) {
  process.exit(runCli(process.argv.slice(2)));
}

module.exports = {
  cleanupOrphans,
  detectOrphans,
  getTableStats,
  resolveDbPath,
  runCli,
};
