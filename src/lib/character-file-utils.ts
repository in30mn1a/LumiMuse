import { constants, copyFile, lstat, mkdir, rmdir, stat, unlink } from 'fs/promises';
import path from 'path';
import { randomUUID } from 'crypto';
import { parseMessageMetadata } from '@/lib/messages';

export const LOCAL_ASSET_DIRS = ['avatars', 'attachments', 'generated'] as const;
export type LocalAssetDir = typeof LOCAL_ASSET_DIRS[number];

export const GENERATED_CHARACTER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

interface CopyLocalAssetOptions {
  publicRoot?: string;
  generatedCharacterId?: string;
  createdGeneratedDirectory?: string;
}

export function getPublicRoot(): string {
  return path.resolve(process.cwd(), 'public');
}

export function resolveLocalAssetUrl(url: unknown, publicRoot?: string): { dir: LocalAssetDir; filename: string; filePath: string } | null {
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

    const allowedBase = path.resolve(publicRoot ?? getPublicRoot(), dir);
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

/** 从媒体目录向下检查，避免通过目录链接向其他位置写入或删除文件。 */
export async function hasLinkedParent(base: string, filePath: string) {
  let directory = base;
  const parts = path.relative(base, filePath).split(path.sep);
  for (const part of parts) {
    try {
      if ((await lstat(/* turbopackIgnore: true */ directory)).isSymbolicLink()) return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
    directory = path.join(directory, part);
  }
  return false;
}

export async function copyLocalAssetUrl(
  url: unknown,
  copiedUrls: Map<string, string>,
  options: CopyLocalAssetOptions = {},
): Promise<unknown> {
  if (typeof url !== 'string') return url;

  const asset = resolveLocalAssetUrl(url, options.publicRoot);
  if (!asset) return url;

  // 短路径、/api/files 路径及带查询参数的引用指向同一份磁盘文件。
  const identity = `${asset.dir}/${asset.filename}`;
  const suffix = url.match(/[?#].*$/)?.[0] ?? '';
  const copied = copiedUrls.get(identity);
  if (copied) return copied + suffix;

  const ext = path.extname(asset.filename);
  const newFilename = `${randomUUID().slice(0, 12)}${ext}`;
  const targetDir = path.resolve(options.publicRoot ?? getPublicRoot(), asset.dir);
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
  if (await hasLinkedParent(targetDir, targetPath)) throw new Error('Invalid linked asset directory');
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
  await deleteLocalAssetUrls(copiedUrls.values(), options.publicRoot);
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

/** 按映射表重写单个本地媒体 URL（保留查询参数与锚点）。 */
export function rewriteLocalAssetUrl(url: unknown, assetUrlMap: ReadonlyMap<string, string>): unknown {
  if (typeof url !== 'string') return url;
  const asset = resolveLocalAssetUrl(url);
  if (!asset) return url;
  const mapped = assetUrlMap.get(`${asset.dir}/${asset.filename}`);
  if (!mapped) return url;
  const suffix = url.match(/[?#].*$/)?.[0] ?? '';
  return mapped + suffix;
}

/** 按映射表重写消息正文中的本地媒体引用。 */
export function rewriteLocalAssetUrlsInContent(content: string, assetUrlMap: ReadonlyMap<string, string>): string {
  if (!content || assetUrlMap.size === 0) return content;
  let result = '';
  let cursor = 0;
  for (const match of localAssetMatches(content)) {
    const rewritten = rewriteLocalAssetUrl(match[0], assetUrlMap);
    result += content.slice(cursor, match.index) + String(rewritten);
    cursor = match.index + match[0].length;
  }
  return result + content.slice(cursor);
}

function rewriteValueAssetUrls(value: unknown, assetUrlMap: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(value)) {
    return value.map(item => rewriteValueAssetUrls(item, assetUrlMap));
  }
  if (!value || typeof value !== 'object') return value;

  const result: Record<string, unknown> = Object.create(null);
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    result[key] = key === 'url' || key === 'data'
      ? rewriteLocalAssetUrl(item, assetUrlMap)
      : rewriteValueAssetUrls(item, assetUrlMap);
  }
  return result;
}

/** 按映射表重写消息 metadata（含附件、生图及历史版本正文）中的本地媒体 URL。 */
export function rewriteLocalAssetUrlsInMetadata(
  metadata: unknown,
  assetUrlMap: ReadonlyMap<string, string>,
): unknown {
  if (assetUrlMap.size === 0) return metadata;
  const parsed = rewriteValueAssetUrls(parseMessageMetadata(metadata), assetUrlMap) as Record<string, unknown>;
  if (Array.isArray(parsed?.versions)) {
    for (const version of parsed.versions) {
      if (version && typeof version === 'object' && typeof (version as Record<string, unknown>).content === 'string') {
        (version as Record<string, unknown>).content = rewriteLocalAssetUrlsInContent(
          (version as Record<string, unknown>).content as string,
          assetUrlMap,
        );
      }
    }
  }
  return typeof metadata === 'string' ? JSON.stringify(parsed) : parsed;
}

/**
 * 仅处理经 URL 校验或目录遍历得到的相对文件名。父目录中的链接可能指向媒体目录外。
 * 文件已不存在也需要清除客户端缓存，其他失败不返回任何失效地址。
 */
export async function removeLocalAssetFile(
  publicRoot: string,
  dir: LocalAssetDir,
  filename: string,
  isReferenced?: (identity: string) => boolean,
) {
  const filePath = path.resolve(publicRoot, dir, filename);
  const base = path.resolve(publicRoot, dir);
  if (!filePath.startsWith(base + path.sep)) return null;
  try {
    if (await hasLinkedParent(base, filePath)) return null;
    if (isReferenced?.(`${dir}/${filename}`)) return 'referenced' as const;
    await unlink(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`删除本地文件失败：${filePath}`, err);
      return null;
    }
  }
  return toAssetUrlAliases(dir, filename);
}

/** 仅用于已确认无引用的文件，以及复制事务失败后回滚本次创建的副本。 */
export async function deleteLocalAssetUrls(
  urls: Iterable<string>,
  publicRoot = getPublicRoot(),
  isReferenced?: (identity: string) => boolean,
): Promise<string[]> {
  const deletedUrls = new Set<string>();
  for (const url of urls) {
    const asset = resolveLocalAssetUrl(url, publicRoot);
    if (!asset || deletedUrls.has(toAssetUrl(asset.dir, asset.filename))) continue;
    const aliases = await removeLocalAssetFile(publicRoot, asset.dir, asset.filename, isReferenced);
    if (!aliases || aliases === 'referenced') continue;
    for (const alias of aliases) deletedUrls.add(alias);
  }
  return [...deletedUrls];
}
