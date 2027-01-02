import { lstat, mkdir, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from 'fs/promises';
import path from 'path';
import { randomUUID } from 'crypto';
import type { Stats } from 'fs';
import {
  ALLOWED_THUMBNAIL_WIDTHS,
  isAllowedThumbnailWidth,
  type ThumbnailWidth,
} from '@/lib/thumbnail-url';

export type ThumbnailRequest =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'valid'; width: ThumbnailWidth; format: 'webp' };

export function getThumbnailCacheRoot(customRoot?: string): string {
  return path.resolve(customRoot ?? path.join(/* turbopackIgnore: true */ process.cwd(), 'data', 'thumbnails'));
}

export function parseThumbnailRequest(searchParams: URLSearchParams | null | undefined): ThumbnailRequest {
  if (!searchParams) return { kind: 'none' };
  const rawWidth = searchParams.get('w');
  const rawFmt = searchParams.get('fmt');
  if (rawWidth === null && rawFmt === null) return { kind: 'none' };
  if (rawWidth === null || rawFmt === null) return { kind: 'invalid' };
  if (rawFmt !== 'webp') return { kind: 'invalid' };
  if (!/^\d+$/.test(rawWidth)) return { kind: 'invalid' };

  const width = Number.parseInt(rawWidth, 10);
  if (!isAllowedThumbnailWidth(width)) return { kind: 'invalid' };
  return { kind: 'valid', width, format: 'webp' };
}

export function resolveThumbnailPath(
  dir: string,
  filename: string,
  width: ThumbnailWidth,
  thumbRoot?: string,
): string | null {
  if (!filename || filename.includes('\\') || filename.includes('\0')) return null;
  const segments = filename.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) return null;

  const baseDir = path.resolve(getThumbnailCacheRoot(thumbRoot), dir);
  const thumbPath = path.resolve(baseDir, `${filename}.w${width}.webp`);
  const basePrefix = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
  if (thumbPath !== baseDir && !thumbPath.startsWith(basePrefix)) return null;
  return thumbPath;
}

async function hasLinkedParent(base: string, targetPath: string): Promise<boolean> {
  let directory = base;
  const parts = path.relative(base, targetPath).split(path.sep);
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

export async function getOrCreateWebpThumbnail(options: {
  sourcePath: string;
  sourceStat: Pick<Stats, 'mtimeMs'>;
  dir: string;
  filename: string;
  width: ThumbnailWidth;
  thumbRoot?: string;
}): Promise<{
  buffer: Buffer;
  etag: string;
  lastModified: string;
  cacheHit: boolean;
}> {
  const { sourcePath, sourceStat, dir, filename, width, thumbRoot } = options;
  const root = getThumbnailCacheRoot(thumbRoot);
  const thumbPath = resolveThumbnailPath(dir, filename, width, root);
  if (!thumbPath) {
    throw new Error('Invalid thumbnail cache path');
  }
  if (await hasLinkedParent(root, thumbPath)) {
    throw new Error('Invalid linked thumbnail cache directory');
  }

  // 检查磁盘缓存是否命中且不早于源文件修改时间
  try {
    const cachedStat = await stat(/* turbopackIgnore: true */ thumbPath);
    if (cachedStat.isFile() && cachedStat.mtimeMs >= sourceStat.mtimeMs) {
      const buffer = await readFile(/* turbopackIgnore: true */ thumbPath);
      return {
        buffer,
        etag: `"thumb-w${width}-${cachedStat.size.toString(16)}-${cachedStat.mtimeMs.toString(16)}"`,
        lastModified: new Date(cachedStat.mtime).toUTCString(),
        cacheHit: true,
      };
    }
  } catch {
    // 缓存未命中，继续生成
  }

  // 按需加载：原生库在当前平台不可用时只影响缩略图（调用方退回原图），不拖垮整个文件路由。
  const { default: sharp } = await import('sharp');
  const sourceBuffer = await readFile(/* turbopackIgnore: true */ sourcePath);
  const webpBuffer = await sharp(sourceBuffer)
    .rotate()
    .resize({
      width,
      height: width,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({ quality: 80 })
    .toBuffer();

  // 原子写入磁盘缓存：写盘失败不影响本次响应，仍返回已生成的 WebP
  let writtenStat: Stats | null = null;
  const parentDir = path.dirname(thumbPath);
  const tmpPath = path.join(parentDir, `.tmp-${randomUUID()}.webp`);
  try {
    await mkdir(/* turbopackIgnore: true */ parentDir, { recursive: true });
    await writeFile(/* turbopackIgnore: true */ tmpPath, webpBuffer);
    await rename(/* turbopackIgnore: true */ tmpPath, /* turbopackIgnore: true */ thumbPath);
    writtenStat = await stat(/* turbopackIgnore: true */ thumbPath);
  } catch {
    await unlink(/* turbopackIgnore: true */ tmpPath).catch(() => undefined);
  }

  const mtimeMs = writtenStat?.mtimeMs ?? sourceStat.mtimeMs;
  const mtime = writtenStat?.mtime ?? new Date(mtimeMs);
  return {
    buffer: webpBuffer,
    etag: `"thumb-w${width}-${webpBuffer.length.toString(16)}-${mtimeMs.toString(16)}"`,
    lastModified: new Date(mtime).toUTCString(),
    cacheHit: false,
  };
}

export async function deleteCachedThumbnailsForAsset(
  dir: string,
  filename: string,
  thumbRoot?: string,
): Promise<number> {
  const root = getThumbnailCacheRoot(thumbRoot);
  let deleted = 0;
  let parentDirToPrune: string | null = null;

  for (const width of ALLOWED_THUMBNAIL_WIDTHS) {
    const thumbPath = resolveThumbnailPath(dir, filename, width, root);
    if (!thumbPath) continue;
    try {
      if (await hasLinkedParent(root, thumbPath)) continue;
      await unlink(/* turbopackIgnore: true */ thumbPath);
      deleted += 1;
      parentDirToPrune = path.dirname(thumbPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`删除缩略图缓存失败：${thumbPath}`, err);
      }
    }
  }

  // 若是角色子目录且已清空，顺手回收空目录
  const dirRoot = path.resolve(root, dir);
  if (parentDirToPrune && parentDirToPrune !== dirRoot) {
    await rmdir(/* turbopackIgnore: true */ parentDirToPrune).catch(() => undefined);
  }

  return deleted;
}

async function* walkFiles(directory: string, prefix = ''): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(/* turbopackIgnore: true */ directory, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  for (const entry of entries) {
    if (entry.isFile()) {
      yield prefix + entry.name;
    } else if (entry.isDirectory()) {
      yield* walkFiles(path.join(directory, entry.name), `${prefix}${entry.name}/`);
    }
  }
}

const THUMB_SUFFIX_PATTERN = /\.w(?:384|512)\.webp$/;

/** 清理源文件已不存在的孤儿缩略图缓存。 */
export async function cleanOrphanThumbnails(
  publicRoot: string,
  thumbRoot?: string,
): Promise<number> {
  const root = getThumbnailCacheRoot(thumbRoot);
  let deleted = 0;

  for (const dir of ['generated', 'avatars', 'attachments'] as const) {
    const thumbDir = path.join(/* turbopackIgnore: true */ root, dir);
    for await (const relThumbPath of walkFiles(thumbDir)) {
      if (!THUMB_SUFFIX_PATTERN.test(relThumbPath)) continue;
      const sourceRelPath = relThumbPath.replace(THUMB_SUFFIX_PATTERN, '');
      const sourcePath = path.resolve(publicRoot, dir, sourceRelPath);
      const sourceBase = path.resolve(publicRoot, dir);
      const sourcePrefix = sourceBase.endsWith(path.sep) ? sourceBase : `${sourceBase}${path.sep}`;
      if (!sourcePath.startsWith(sourcePrefix)) continue;

      const sourceExists = await stat(/* turbopackIgnore: true */ sourcePath)
        .then(info => info.isFile(), () => false);
      if (sourceExists) continue;

      const thumbPath = path.join(/* turbopackIgnore: true */ thumbDir, relThumbPath);
      try {
        await unlink(/* turbopackIgnore: true */ thumbPath);
        deleted += 1;
      } catch {
        // 忽略并发删除
      }
    }
  }

  return deleted;
}
