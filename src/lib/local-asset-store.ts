import type { Database } from 'better-sqlite3';
import { lstat, readdir } from 'fs/promises';
import path from 'path';
import { parseStoredAttachments } from '@/lib/attachment-payload';
import {
  collectLocalAssetUrlsFromContent,
  collectLocalAssetUrlsFromMetadata,
  deleteLocalAssetUrls,
  getPublicRoot,
  LOCAL_ASSET_DIRS,
  type LocalAssetDir,
  removeLocalAssetFile,
  resolveLocalAssetUrl,
} from '@/lib/character-file-utils';
import { cleanOrphans, countOrphans, countRemainingRecords } from '@/lib/maintenance-records';

type MessageRow = { metadata?: unknown; content?: unknown };

// 只有明确属于消息的资源才是删除候选，未知扩展字段中的 URL 只用来保护存活引用。
export function collectMessageLocalAssetUrls(message: MessageRow): Set<string> {
  const urls = collectLocalAssetUrlsFromMetadata(message.metadata);
  if (typeof message.content === 'string') {
    for (const url of collectLocalAssetUrlsFromContent(message.content)) urls.add(url);
  }
  return urls;
}

function collectStoredMessageAssets(rows: Iterable<MessageRow>, urls = new Set<string>()): Set<string> {
  for (const row of rows) {
    for (const url of collectMessageLocalAssetUrls(row)) urls.add(url);
  }
  return urls;
}

export function collectCharacterLocalAssetUrls(db: Database, characterId: string): Set<string> {
  const urls = new Set<string>();
  const character = db.prepare('SELECT avatar_url FROM characters WHERE id = ?')
    .get(characterId) as { avatar_url: string | null } | undefined;
  if (character?.avatar_url && resolveLocalAssetUrl(character.avatar_url)) urls.add(character.avatar_url);
  const rows = db.prepare(`
    SELECT messages.metadata, messages.content
    FROM messages
    INNER JOIN conversations ON conversations.id = messages.conversation_id
    WHERE conversations.character_id = ?
  `).iterate(characterId) as Iterable<MessageRow>;
  return collectStoredMessageAssets(rows, urls);
}

export function collectConversationLocalAssetUrls(db: Database, conversationId: string): Set<string> {
  const rows = db.prepare('SELECT metadata, content FROM messages WHERE conversation_id = ?')
    .iterate(conversationId) as Iterable<MessageRow>;
  return collectStoredMessageAssets(rows);
}

function* agentAttachmentUrls(db: Database, sessionId?: string) {
  const rows = db.prepare(`
    SELECT attachments_json FROM agent_messages
    WHERE attachments_json IS NOT NULL AND (@sessionId IS NULL OR session_id = @sessionId)
  `).iterate({ sessionId: sessionId ?? null }) as Iterable<{ attachments_json: string }>;
  for (const row of rows) {
    for (const attachment of parseStoredAttachments(row.attachments_json)) {
      if (attachment.type === 'image' && attachment.url && resolveLocalAssetUrl(attachment.url)) yield attachment.url;
    }
  }
}

export function collectAgentAttachmentUrls(db: Database, sessionId?: string): Set<string> {
  return new Set(agentAttachmentUrls(db, sessionId));
}

/** 逐行读取存活引用，候选全部命中时立即释放 SQLite 游标，不在遍历期间等待文件 IO。 */
function* referencedUrls(db: Database) {
  const characters = db.prepare('SELECT avatar_url FROM characters')
    .iterate() as Iterable<{ avatar_url: string | null }>;
  for (const { avatar_url } of characters) {
    if (avatar_url) yield avatar_url;
  }

  try {
    const personas = db.prepare('SELECT avatar_url FROM personas')
      .iterate() as Iterable<{ avatar_url: string | null }>;
    for (const { avatar_url } of personas) {
      if (avatar_url) yield avatar_url;
    }
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes('no such table: personas')) throw err;
  }

  const messages = db.prepare('SELECT metadata, content FROM messages').iterate() as Iterable<MessageRow>;
  for (const message of messages) {
    yield* collectMessageLocalAssetUrls(message);
    // 兼容非标准字段和损坏的历史 JSON，保留原文中仍可辨认的本地引用。
    const raw = typeof message.metadata === 'string' ? message.metadata : JSON.stringify(message.metadata);
    if (raw) yield* collectLocalAssetUrlsFromContent(raw);
  }

  yield* agentAttachmentUrls(db);
}

const MAX_SQL_NEEDLES = 4;

function assetIdentity(url: string) {
  const asset = resolveLocalAssetUrl(url);
  return asset && `${asset.dir}/${asset.filename}`;
}

function extractFilterNeedles(identities: Iterable<string>): string[] {
  const list = [...identities];
  const leaves = new Set<string>();
  const collectDirNeedles = () => {
    // 退化为目录前缀 token（generated/avatars/attachments 均为 ASCII 固定目录名，不会被 JSON 转义），保持每张表仅执行一次查询。
    const dirs = new Set<string>();
    for (const id of list) {
      const firstSlash = id.indexOf('/');
      if (firstSlash > 0) dirs.add(id.slice(0, firstSlash));
    }
    return [...dirs];
  };
  for (const identity of list) {
    const slash = identity.lastIndexOf('/');
    const leaf = slash === -1 ? identity : identity.slice(slash + 1);
    // 非 ASCII 或引号等字符在 JSON 中可能被转义为 \uXXXX 或 \"，按叶子文件名筛会漏判引用，退化为按目录名筛。
    if (leaf && !/^[A-Za-z0-9._-]+$/.test(leaf)) return collectDirNeedles();
    if (leaf) leaves.add(leaf);
    if (leaves.size > MAX_SQL_NEEDLES) {
      return collectDirNeedles();
    }
  }
  return [...leaves];
}

function queryCandidateCharacters(db: Database, needles: string[]): Iterable<{ avatar_url: string | null }> {
  if (needles.length === 1) {
    return db.prepare(`
      SELECT avatar_url FROM characters
      WHERE avatar_url IS NOT NULL AND instr(avatar_url, ?) > 0
    `).iterate(needles[0]) as Iterable<{ avatar_url: string | null }>;
  }
  const placeholders = needles.map(() => '(?)').join(', ');
  return db.prepare(`
    SELECT avatar_url FROM characters
    WHERE avatar_url IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM (VALUES ${placeholders}) AS needles
        WHERE instr(characters.avatar_url, needles.column1) > 0
      )
  `).iterate(...needles) as Iterable<{ avatar_url: string | null }>;
}

function queryCandidatePersonas(db: Database, needles: string[]): Iterable<{ avatar_url: string | null }> {
  try {
    if (needles.length === 1) {
      return db.prepare(`
        SELECT avatar_url FROM personas
        WHERE avatar_url IS NOT NULL AND instr(avatar_url, ?) > 0
      `).iterate(needles[0]) as Iterable<{ avatar_url: string | null }>;
    }
    const placeholders = needles.map(() => '(?)').join(', ');
    return db.prepare(`
      SELECT avatar_url FROM personas
      WHERE avatar_url IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM (VALUES ${placeholders}) AS needles
          WHERE instr(personas.avatar_url, needles.column1) > 0
        )
    `).iterate(...needles) as Iterable<{ avatar_url: string | null }>;
  } catch (err) {
    if (err instanceof Error && err.message.includes('no such table: personas')) return [];
    throw err;
  }
}

function queryCandidateMessages(db: Database, needles: string[]): Iterable<MessageRow> {
  if (needles.length === 1) {
    return db.prepare(`
      SELECT metadata, content FROM messages
      WHERE instr(metadata, ?) > 0 OR instr(content, ?) > 0
    `).iterate(needles[0], needles[0]) as Iterable<MessageRow>;
  }
  const placeholders = needles.map(() => '(?)').join(', ');
  return db.prepare(`
    SELECT metadata, content FROM messages
    WHERE EXISTS (
      SELECT 1 FROM (VALUES ${placeholders}) AS needles
      WHERE instr(messages.metadata, needles.column1) > 0
         OR instr(messages.content, needles.column1) > 0
    )
  `).iterate(...needles) as Iterable<MessageRow>;
}

function queryCandidateAgentMessages(db: Database, needles: string[]): Iterable<{ attachments_json: string }> {
  if (needles.length === 1) {
    return db.prepare(`
      SELECT attachments_json FROM agent_messages
      WHERE attachments_json IS NOT NULL AND instr(attachments_json, ?) > 0
    `).iterate(needles[0]) as Iterable<{ attachments_json: string }>;
  }
  const placeholders = needles.map(() => '(?)').join(', ');
  return db.prepare(`
    SELECT attachments_json FROM agent_messages
    WHERE attachments_json IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM (VALUES ${placeholders}) AS needles
        WHERE instr(agent_messages.attachments_json, needles.column1) > 0
      )
  `).iterate(...needles) as Iterable<{ attachments_json: string }>;
}

/** 先在 SQLite 按叶文件名用 instr 预筛候选行，再用 JS 域解析器精确校验，避免全表 JSON/正则扫描。 */
function findReferencedIdentities(db: Database, targetIdentities: Iterable<string>): Set<string> {
  const remaining = new Set<string>(targetIdentities);
  const found = new Set<string>();
  if (remaining.size === 0) return found;

  const markReferenced = (url: string) => {
    const identity = assetIdentity(url);
    if (identity && remaining.delete(identity)) found.add(identity);
    return remaining.size === 0;
  };

  const characterNeedles = extractFilterNeedles(remaining);
  if (characterNeedles.length === 0) return found;
  for (const { avatar_url } of queryCandidateCharacters(db, characterNeedles)) {
    if (avatar_url && markReferenced(avatar_url)) return found;
  }

  const personaNeedles = extractFilterNeedles(remaining);
  if (personaNeedles.length === 0) return found;
  for (const { avatar_url } of queryCandidatePersonas(db, personaNeedles)) {
    if (avatar_url && markReferenced(avatar_url)) return found;
  }

  const messageNeedles = extractFilterNeedles(remaining);
  if (messageNeedles.length === 0) return found;
  for (const message of queryCandidateMessages(db, messageNeedles)) {
    for (const url of collectMessageLocalAssetUrls(message)) {
      if (markReferenced(url)) return found;
    }
    // 兼容非标准字段和损坏的历史 JSON，仅在仍有未命中候选时回退到原文扫描。
    const raw = typeof message.metadata === 'string' ? message.metadata : JSON.stringify(message.metadata);
    if (raw) {
      for (const url of collectLocalAssetUrlsFromContent(raw)) {
        if (markReferenced(url)) return found;
      }
    }
  }

  const agentNeedles = extractFilterNeedles(remaining);
  if (agentNeedles.length === 0) return found;
  for (const row of queryCandidateAgentMessages(db, agentNeedles)) {
    for (const attachment of parseStoredAttachments(row.attachments_json)) {
      if (attachment.type === 'image' && attachment.url && markReferenced(attachment.url)) {
        return found;
      }
    }
  }

  return found;
}

function* referencedIdentities(db: Database) {
  for (const url of referencedUrls(db)) {
    const identity = assetIdentity(url);
    if (identity) yield identity;
  }
}

export function filterUnreferencedLocalAssetUrls(db: Database, candidates: Iterable<string>): string[] {
  const remaining = new Map<string, string>();
  for (const url of candidates) {
    const identity = assetIdentity(url);
    if (identity && !remaining.has(identity)) remaining.set(identity, url);
  }
  if (remaining.size === 0) return [];

  const referenced = findReferencedIdentities(db, remaining.keys());
  for (const identity of referenced) remaining.delete(identity);
  return [...remaining.values()];
}

// 单写入连接下，异步文件检查期间若有写入，在发起 unlink 前同步刷新目标候选的引用状态。
// 没有写入时只读 SQLite 连接计数器，不按文件重复扫描数据库。
function watchNewReferences(db: Database, targetIdentities: Iterable<string> | (() => Iterable<string>)) {
  const changes = db.prepare('SELECT total_changes()').pluck();
  let previous = changes.get();
  let refreshed: Set<string> | undefined;
  return (identity: string) => {
    const current = changes.get();
    if (current !== previous) {
      const targets = typeof targetIdentities === 'function' ? targetIdentities() : targetIdentities;
      refreshed = findReferencedIdentities(db, targets);
      previous = current;
    }
    return refreshed?.has(identity) ?? false;
  };
}

/** 数据库修改提交后调用，只清理本次操作涉及且已无引用的文件。 */
export async function deleteUnreferencedLocalAssets(db: Database, candidates: Iterable<string>, publicRoot?: string) {
  const orphans = filterUnreferencedLocalAssetUrls(db, candidates);
  if (!orphans.length) return [];
  const orphanIdentities = orphans.map(url => assetIdentity(url)).filter((id): id is string => Boolean(id));
  return deleteLocalAssetUrls(orphans, publicRoot, watchNewReferences(db, orphanIdentities));
}

// 上传或生图写盘后，消息可能尚未落库。宽限期只用于全盘维护。
const ORPHAN_FILE_MIN_AGE_MS = 24 * 60 * 60 * 1000;

async function* listFiles(directory: string, recursive: boolean, prefix = ''): AsyncGenerator<string> {
  const entries = await readdir(/* turbopackIgnore: true */ directory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile()) yield prefix + entry.name;
    else if (recursive && entry.isDirectory()) {
      yield* listFiles(path.join(directory, entry.name), true, prefix + entry.name + '/');
    }
  }
}

async function scanOrphanFiles(db: Database, publicRoot: string, nowMs: number) {
  const referenced = new Set(referencedIdentities(db));

  const scans = {} as Record<LocalAssetDir, { total: number; orphans: string[] }>;
  for (const dir of LOCAL_ASSET_DIRS) {
    const directory = path.join(publicRoot, dir);
    scans[dir] = { total: 0, orphans: [] };
    try {
      if (!(await lstat(/* turbopackIgnore: true */ directory)).isDirectory()) continue;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    for await (const filename of listFiles(directory, dir === 'generated')) {
      scans[dir].total++;
      if (referenced.has(`${dir}/${filename}`)) continue;
      try {
        const info = await lstat(/* turbopackIgnore: true */ path.join(directory, filename));
        if (info.isFile() && nowMs - info.mtimeMs >= ORPHAN_FILE_MIN_AGE_MS) scans[dir].orphans.push(filename);
      } catch {
        // 文件已消失或无权读取，留到下次扫描。
      }
    }
  }
  return scans;
}

export async function previewMaintenance(db: Database, publicRoot = getPublicRoot(), nowMs = Date.now()) {
  const counts = countOrphans(db);
  const scans = await scanOrphanFiles(db, publicRoot, nowMs);
  const orphanFiles = {} as Record<LocalAssetDir, { total: number; orphanCount: number }>;
  for (const dir of LOCAL_ASSET_DIRS) {
    orphanFiles[dir] = { total: scans[dir].total, orphanCount: scans[dir].orphans.length };
  }
  return { ...counts, orphanFiles };
}

export async function cleanMaintenance(db: Database, publicRoot = getPublicRoot(), nowMs = Date.now()) {
  // 必须先清理数据库，已删除的孤儿消息不再保护文件。
  const dbDeleted = cleanOrphans(db);
  let orphanIdentities: string[] = [];
  const isReferenced = watchNewReferences(db, () => orphanIdentities);
  const scans = await scanOrphanFiles(db, publicRoot, nowMs);
  orphanIdentities = LOCAL_ASSET_DIRS.flatMap(dir => scans[dir].orphans.map(filename => `${dir}/${filename}`));
  const fileResults = {} as Record<LocalAssetDir, { deleted: number; errors: number }>;
  const deletedUrls: string[] = [];
  for (const dir of LOCAL_ASSET_DIRS) {
    fileResults[dir] = { deleted: 0, errors: 0 };
    for (const filename of scans[dir].orphans) {
      const aliases = await removeLocalAssetFile(publicRoot, dir, filename, isReferenced);
      if (aliases === 'referenced') continue;
      if (aliases) {
        fileResults[dir].deleted++;
        deletedUrls.push(aliases[1], aliases[0]);
      } else {
        fileResults[dir].errors++;
      }
    }
  }
  return { dbDeleted, fileResults, deletedUrls, after: countRemainingRecords(db) };
}
