import { constants, copyFile, mkdir, rmdir, stat, unlink } from 'fs/promises';
import path from 'path';
import { randomUUID } from 'crypto';
import type { Database } from 'better-sqlite3';
import { parseMessageMetadata } from '@/lib/messages';
import { parseStoredAttachments } from '@/lib/attachment-payload';

const LOCAL_ASSET_DIRS = ['avatars', 'generated', 'attachments'] as const;
type LocalAssetDir = typeof LOCAL_ASSET_DIRS[number];

const GENERATED_CHARACTER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

interface CopyLocalAssetOptions {
  generatedCharacterId?: string;
  createdGeneratedDirectory?: string;
}

type MessageRow = {
  metadata: string | Record<string, unknown>;
};

function getPublicRoot(): string {
  return path.resolve(process.cwd(), 'public');
}

export function resolveLocalAssetUrl(url: unknown): { dir: LocalAssetDir; filename: string; filePath: string } | null {
  if (typeof url !== 'string' || !url.startsWith('/')) return null;

  for (const dir of LOCAL_ASSET_DIRS) {
    const prefixes = [`/${dir}/`, `/api/files/${dir}/`];
    const matchedPrefix = prefixes.find(prefix => url.startsWith(prefix));
    if (!matchedPrefix) continue;

    const rawRelativePath = url.slice(matchedPrefix.length).split(/[?#]/)[0];
    if (
      !rawRelativePath
      || rawRelativePath.includes('\\')
      || rawRelativePath.includes('\0')
      || /%(?:2f|5c|00)/i.test(rawRelativePath)
    ) return null;

    const segments = rawRelativePath.split('/');
    if (segments.some(segment => !segment || segment === '.' || segment === '..')) return null;
    if (dir === 'generated') {
      if (segments.length > 2) return null;
      if (segments.length === 2 && !GENERATED_CHARACTER_ID_PATTERN.test(segments[0])) return null;
    } else if (segments.length !== 1) {
      return null;
    }

    const filename = segments.join('/');

    const allowedBase = path.resolve(getPublicRoot(), dir);
    const filePath = path.resolve(allowedBase, filename);
    const allowedPrefix = allowedBase.endsWith(path.sep) ? allowedBase : `${allowedBase}${path.sep}`;
    if (filePath !== allowedBase && !filePath.startsWith(allowedPrefix)) return null;

    return { dir, filename, filePath };
  }

  return null;
}

function toAssetUrl(dir: LocalAssetDir, filename: string): string {
  return `/api/files/${dir}/${filename}`;
}

function toAssetUrlAliases(dir: LocalAssetDir, filename: string): [string, string] {
  return [`/${dir}/${filename}`, toAssetUrl(dir, filename)];
}

function getLocalAssetIdentity(url: unknown): string | null {
  const asset = resolveLocalAssetUrl(url);
  return asset ? `${asset.dir}/${asset.filename}` : null;
}

export async function copyLocalAssetUrl(
  url: unknown,
  copiedUrls: Map<string, string>,
  options: CopyLocalAssetOptions = {},
): Promise<unknown> {
  if (typeof url !== 'string') return url;

  const asset = resolveLocalAssetUrl(url);
  if (!asset) return url;

  // 短路径、/api/files 路径及带查询参数的引用指向同一份磁盘文件。
  const identity = `${asset.dir}/${asset.filename}`;
  const suffix = url.match(/[?#].*$/)?.[0] ?? '';
  const copied = copiedUrls.get(identity);
  if (copied) return copied + suffix;

  const ext = path.extname(asset.filename);
  const newFilename = `${randomUUID().slice(0, 12)}${ext}`;
  const targetDir = path.resolve(getPublicRoot(), asset.dir);
  const targetRelativePath = asset.dir === 'generated' && options.generatedCharacterId
    ? `${options.generatedCharacterId}/${newFilename}`
    : newFilename;
  if (
    asset.dir === 'generated'
    && options.generatedCharacterId
    && !GENERATED_CHARACTER_ID_PATTERN.test(options.generatedCharacterId)
  ) {
    throw new Error('Invalid generated character directory');
  }
  const targetPath = path.resolve(targetDir, ...targetRelativePath.split('/'));
  const allowedPrefix = targetDir.endsWith(path.sep) ? targetDir : `${targetDir}${path.sep}`;
  if (targetPath !== targetDir && !targetPath.startsWith(allowedPrefix)) return url;

  const directory = path.dirname(targetPath);
  const created = await mkdir(directory, { recursive: true });
  if (created && asset.dir === 'generated' && options.generatedCharacterId) {
    options.createdGeneratedDirectory = directory;
  }
  try {
    await copyFile(asset.filePath, targetPath, constants.COPYFILE_EXCL);
  } catch (error) {
    // JSON 备份不带本地文件，只有源文件确实缺失时保留原引用。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      // 用户媒体由部署环境提供，不应让构建器把工作区当作静态依赖。
      const missing = await stat(/* turbopackIgnore: true */ asset.filePath)
        .then(() => false, (err: NodeJS.ErrnoException) => err.code === 'ENOENT');
      if (missing) {
        if (created && directory === options.createdGeneratedDirectory) {
          await removeEmptyDirectory(directory);
          delete options.createdGeneratedDirectory;
        }
        return url;
      }
    }
    throw error;
  }

  const newUrl = toAssetUrl(asset.dir, targetRelativePath);
  copiedUrls.set(identity, newUrl);
  return newUrl + suffix;
}

async function removeEmptyDirectory(directory: string) {
  try {
    await rmdir(directory);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('清理副本空目录失败', err);
  }
}

export async function rollbackCharacterFiles(copiedUrls: Map<string, string>, options: CopyLocalAssetOptions) {
  await deleteLocalAssetUrls(copiedUrls.values());
  if (options.createdGeneratedDirectory) await removeEmptyDirectory(options.createdGeneratedDirectory);
}

async function duplicateValueFiles(
  value: unknown,
  copiedUrls: Map<string, string>,
  options: CopyLocalAssetOptions,
): Promise<unknown> {
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value) {
      items.push(await duplicateValueFiles(item, copiedUrls, options));
    }
    return items;
  }

  if (!value || typeof value !== 'object') return value;

  const result: Record<string, unknown> = Object.create(null);
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    result[key] = key === 'url' || key === 'data'
      ? await copyLocalAssetUrl(item, copiedUrls, options)
      : await duplicateValueFiles(item, copiedUrls, options);
  }
  return result;
}

export async function duplicateCharacterFilesInMetadata(
  metadata: unknown,
  copiedUrls: Map<string, string>,
  options: CopyLocalAssetOptions = {},
): Promise<string> {
  const parsed = await duplicateValueFiles(parseMessageMetadata(metadata), copiedUrls, options) as Record<string, unknown>;
  if (Array.isArray(parsed?.versions)) {
    for (const version of parsed.versions) {
      if (typeof version?.content === 'string') {
        version.content = await duplicateCharacterFilesInContent(version.content, copiedUrls, options);
      }
    }
  }
  return JSON.stringify(parsed);
}

function collectValueUrls(value: unknown, urls: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectValueUrls(item, urls);
    return;
  }

  if (!value || typeof value !== 'object') return;

  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if ((key === 'url' || key === 'data') && typeof item === 'string' && resolveLocalAssetUrl(item)) {
      urls.add(item);
      continue;
    }
    collectValueUrls(item, urls);
  }
}

export function collectLocalAssetUrlsFromMetadata(metadata: unknown): Set<string> {
  const urls = new Set<string>();
  const parsed = parseMessageMetadata(metadata);
  collectValueUrls(parsed.generatedImages, urls);
  collectValueUrls(parsed.attachments, urls);
  // 历史版本可能独占图片，旧数据还允许版本自身带附件。
  if (Array.isArray(parsed.versions)) {
    for (const version of parsed.versions) {
      if (!version || typeof version !== 'object') continue;
      collectValueUrls(version, urls);
      if (typeof version.content === 'string') {
        for (const url of collectLocalAssetUrlsFromContent(version.content)) urls.add(url);
      }
    }
  }
  return urls;
}

/**
 * 外链遇到反引号或紧邻的 Markdown 图片（![）和链接（)[）时停止。
 * 单独的右括号可能属于 URL 路径，不能把其后部分误认为本地地址。
 */
const CONTENT_URL_TOKEN_REGEX = /(?:(?:[a-z][a-z0-9+.-]*:)?\/\/|www\.)(?:(?![!)]\[)[^\s<>"'`])+|\/(?:api\/files\/)?(?:avatars|attachments)\/[a-z0-9._-]+|\/(?:api\/files\/)?generated\/(?:[a-z0-9_-]+\/)?[a-z0-9._-]+/gi;

function* localAssetMatches(content: string) {
  for (const match of content.matchAll(CONTENT_URL_TOKEN_REGEX)) {
    const token = match[0];
    // 先吞掉完整的绝对/协议相对 URL，避免从其 path、query 或 hash 中截出伪本地路径。
    if (token.startsWith('/') && !token.startsWith('//') && resolveLocalAssetUrl(token)) yield match;
  }
}

export function collectLocalAssetUrlsFromContent(content: string | null): Set<string> {
  const urls = new Set<string>();
  if (content) {
    for (const match of localAssetMatches(content)) urls.add(match[0]);
  }
  return urls;
}

/** 只替换原文中的完整匹配，避免短路径再次命中新生成的 /api/files 地址。 */
export async function duplicateCharacterFilesInContent(
  content: string,
  copiedUrls: Map<string, string>,
  options: CopyLocalAssetOptions,
): Promise<string> {
  let result = '';
  let cursor = 0;
  for (const match of localAssetMatches(content)) {
    const copied = await copyLocalAssetUrl(match[0], copiedUrls, options);
    result += content.slice(cursor, match.index) + copied;
    cursor = match.index + match[0].length;
  }
  return result + content.slice(cursor);
}

// 删除角色或整段对话时，副本历史版本独有的文件也要进入后续的无引用检查。
function collectStoredMessageAssets(rows: (MessageRow & { content: string | null })[], urls: Set<string>) {
  for (const row of rows) {
    for (const url of collectLocalAssetUrlsFromMetadata(row.metadata)) urls.add(url);
    for (const url of collectLocalAssetUrlsFromContent(row.content)) urls.add(url);
  }
}

export function collectCharacterLocalAssetUrls(db: Database, characterId: string): Set<string> {
  const urls = new Set<string>();
  const character = db.prepare('SELECT avatar_url FROM characters WHERE id = ?').get(characterId) as { avatar_url: string | null } | undefined;
  if (character?.avatar_url && resolveLocalAssetUrl(character.avatar_url)) urls.add(character.avatar_url);

  const rows = db.prepare(`
    SELECT messages.metadata, messages.content
    FROM messages
    INNER JOIN conversations ON conversations.id = messages.conversation_id
    WHERE conversations.character_id = ?
  `).all(characterId) as (MessageRow & { content: string | null })[];

  collectStoredMessageAssets(rows, urls);
  return urls;
}

export function collectConversationLocalAssetUrls(db: Database, conversationId: string): Set<string> {
  const urls = new Set<string>();
  const rows = db.prepare('SELECT metadata, content FROM messages WHERE conversation_id = ?').all(conversationId) as (MessageRow & { content: string | null })[];

  collectStoredMessageAssets(rows, urls);
  return urls;
}

/** Agent 会话消息里的图片附件；不传 sessionId 时取全部会话。 */
export function collectAgentAttachmentUrls(db: Database, sessionId?: string): Set<string> {
  const urls = new Set<string>();
  const rows = db.prepare(`
    SELECT attachments_json FROM agent_messages
    WHERE attachments_json IS NOT NULL AND (@sessionId IS NULL OR session_id = @sessionId)
  `).iterate({ sessionId: sessionId ?? null }) as Iterable<{ attachments_json: string }>;
  for (const row of rows) {
    for (const attachment of parseStoredAttachments(row.attachments_json)) {
      if (attachment.type === 'image' && attachment.url && resolveLocalAssetUrl(attachment.url)) urls.add(attachment.url);
    }
  }
  return urls;
}

/**
 * 判断候选 URL 是否仍被任意行引用，返回"已无引用"的资源子集。
 * 所有候选以资源身份去重，剩余表各迭代一次，避免候选数量放大全表扫描次数。
 */
export function filterUnreferencedLocalAssetUrls(db: Database, candidates: Iterable<string>): string[] {
  const remaining = new Map<string, string>();
  for (const url of candidates) {
    const identity = getLocalAssetIdentity(url);
    if (identity && !remaining.has(identity)) remaining.set(identity, url);
  }
  if (remaining.size === 0) return [];

  const markReferenced = (url: unknown): void => {
    const identity = getLocalAssetIdentity(url);
    if (identity) remaining.delete(identity);
  };

  const characters = db.prepare('SELECT avatar_url FROM characters')
    .iterate() as Iterable<{ avatar_url: string | null }>;
  for (const character of characters) {
    markReferenced(character.avatar_url);
    if (remaining.size === 0) return [];
  }

  const messages = db.prepare('SELECT metadata, content FROM messages')
    .iterate() as Iterable<MessageRow & { content: string | null }>;
  for (const message of messages) {
    for (const url of collectLocalAssetUrlsFromMetadata(message.metadata)) {
      markReferenced(url);
      if (remaining.size === 0) return [];
    }
    const metadataText = typeof message.metadata === 'string'
      ? message.metadata
      : JSON.stringify(message.metadata);
    for (const url of collectLocalAssetUrlsFromContent(metadataText || null)) {
      markReferenced(url);
      if (remaining.size === 0) return [];
    }
    for (const url of collectLocalAssetUrlsFromContent(message.content)) {
      markReferenced(url);
      if (remaining.size === 0) return [];
    }
  }

  for (const url of collectAgentAttachmentUrls(db)) markReferenced(url);

  return [...remaining.values()];
}

/**
 * 删除本地资源，并仅返回已确认不再存在的 URL。
 *
 * ENOENT 也算成功：文件已经不存在，客户端仍需清掉可能残留的持久缓存。
 * 其它错误不返回，避免服务端删除失败时误导客户端失效仍有效的图片。
 */
export async function deleteLocalAssetUrls(urls: Iterable<string>): Promise<string[]> {
  const deletedUrls = new Set<string>();
  const confirmedAssets = new Set<string>();
  for (const url of urls) {
    const asset = resolveLocalAssetUrl(url);
    if (!asset) continue;
    const identity = `${asset.dir}/${asset.filename}`;
    if (confirmedAssets.has(identity)) continue;

    try {
      await unlink(asset.filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`删除本地文件失败：${asset.filePath}`, err);
        continue;
      }
    }

    confirmedAssets.add(identity);
    for (const alias of toAssetUrlAliases(asset.dir, asset.filename)) {
      deletedUrls.add(alias);
    }
  }
  return [...deletedUrls];
}
