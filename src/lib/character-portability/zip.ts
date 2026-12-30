import type { Database } from 'better-sqlite3';
import { randomUUID } from 'crypto';
import { mkdir, unlink, writeFile } from 'fs/promises';
import path from 'path';
import JSZip from 'jszip';
import {
  getPublicRoot,
  hasLinkedParent,
  LOCAL_ASSET_DIRS,
  resolveLocalAssetUrl,
  rewriteLocalAssetUrl,
  rewriteLocalAssetUrlsInContent,
  rewriteLocalAssetUrlsInMetadata,
  type LocalAssetDir,
} from '@/lib/character-file-utils';
import { asArray, asRecord, type BackupParts } from '@/lib/character-portability/format';
import { importBackup } from '@/lib/character-portability/import';
import { prepareImport } from '@/lib/character-portability/prepare-import';

export const MAX_IMPORT_BYTES = 200 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 10_000;
export const MAX_ZIP_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_ZIP_UNCOMPRESSED_BYTES = 500 * 1024 * 1024;

export interface UnpackZipOptions {
  publicRoot?: string;
  maxCompressedBytes?: number;
  maxEntries?: number;
  maxFileBytes?: number;
  maxUncompressedBytes?: number;
}

class ZipSecurityError extends Error {
  status: 400 | 413;
  constructor(message: string, status: 400 | 413) {
    super(message);
    this.status = status;
  }
}

function isZipSymlink(entry: JSZip.JSZipObject): boolean {
  const perm = entry.unixPermissions;
  if (typeof perm !== 'number') return false;
  // JSZip 可能以 16 位 mode 或左移 16 位的 32 位 external attributes 存放权限
  const mode = perm > 0xffff ? (perm >>> 16) : perm;
  return (mode & 0o170000) === 0o120000;
}

function hasUnsafePathChars(rawName: string): boolean {
  return (
    !rawName
    || rawName.startsWith('/')
    || rawName.startsWith('\\')
    || rawName.includes('\\')
    || rawName.includes('\0')
    || /%(?:2f|5c|00)/i.test(rawName)
  );
}

function validateDirectoryEntry(rawName: string): boolean {
  if (hasUnsafePathChars(rawName)) return false;
  const trimmed = rawName.replace(/\/+$/, '');
  if (!trimmed) return false;
  const segments = trimmed.split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) return false;
  if (!(LOCAL_ASSET_DIRS as readonly string[]).includes(segments[0])) return false;
  if (segments[0] === 'generated') return segments.length <= 2;
  return segments.length === 1;
}

function safeExtension(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '';
}

function readZipEntryLimited(
  entry: JSZip.JSZipObject,
  maxFileBytes: number,
  remainingTotalBytes: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const limit = Math.min(maxFileBytes, remainingTotalBytes);
    const stream = entry.nodeStream('nodebuffer');
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      stream.pause();
      if ('destroy' in stream && typeof stream.destroy === 'function') {
        stream.destroy();
      }
      reject(err);
    };

    stream.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > limit) {
        fail(new ZipSecurityError('ZIP 解压体积超过安全上限', 413));
        return;
      }
      chunks.push(chunk);
    });

    stream.on('error', (err: Error) => {
      fail(new ZipSecurityError(`读取 ZIP 条目失败: ${err.message}`, 400));
    });

    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
  });
}

async function rollbackWrittenFiles(files: string[]): Promise<void> {
  for (const filePath of files) {
    try {
      await unlink(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[zip-import] 回滚清理媒体文件失败: ${filePath}`, err);
      }
    }
  }
}

function rewriteManifestAssetUrls(
  manifest: Record<string, unknown>,
  assetUrlMap: ReadonlyMap<string, string>,
): Record<string, unknown> {
  if (assetUrlMap.size === 0) return manifest;
  const next: Record<string, unknown> = { ...manifest };

  const rewriteCharacterRecord = (char: Record<string, unknown>) => {
    const copy = { ...char };
    if (typeof copy.avatar_url === 'string') {
      copy.avatar_url = rewriteLocalAssetUrl(copy.avatar_url, assetUrlMap);
    }
    if (typeof copy.avatar === 'string') {
      copy.avatar = rewriteLocalAssetUrl(copy.avatar, assetUrlMap);
    }
    return copy;
  };

  const singleChar = asRecord(next.character);
  if (singleChar) next.character = rewriteCharacterRecord(singleChar);

  if (Array.isArray(next.characters)) {
    next.characters = next.characters.map(item => {
      const rec = asRecord(item);
      return rec ? rewriteCharacterRecord(rec) : item;
    });
  }

  // V1 顶层单角色卡兼容
  if (typeof next.avatar_url === 'string') {
    next.avatar_url = rewriteLocalAssetUrl(next.avatar_url, assetUrlMap);
  }
  if (typeof next.avatar === 'string') {
    next.avatar = rewriteLocalAssetUrl(next.avatar, assetUrlMap);
  }
  const dataRecord = asRecord(next.data);
  if (dataRecord) {
    next.data = rewriteCharacterRecord(dataRecord);
  }

  if (Array.isArray(next.conversations)) {
    next.conversations = next.conversations.map(convItem => {
      const conv = asRecord(convItem);
      if (!conv) return convItem;
      const messages = asArray<unknown>(conv.messages).map(msgItem => {
        const msg = asRecord(msgItem);
        if (!msg) return msgItem;
        const updatedMsg = { ...msg };
        if (typeof updatedMsg.content === 'string') {
          updatedMsg.content = rewriteLocalAssetUrlsInContent(updatedMsg.content, assetUrlMap);
        }
        if (updatedMsg.metadata !== undefined && updatedMsg.metadata !== null) {
          updatedMsg.metadata = rewriteLocalAssetUrlsInMetadata(updatedMsg.metadata, assetUrlMap);
        }
        return updatedMsg;
      });
      return { ...conv, messages };
    });
  }

  return next;
}

export async function unpackAndImportBackupZip(
  zipBuffer: Buffer,
  openDb: () => Database,
  parts: BackupParts,
  targetId = '',
  options: UnpackZipOptions = {},
) {
  const publicRoot = options.publicRoot ?? getPublicRoot();
  const maxCompressedBytes = options.maxCompressedBytes ?? MAX_IMPORT_BYTES;
  const maxEntries = options.maxEntries ?? MAX_ZIP_ENTRIES;
  const maxFileBytes = options.maxFileBytes ?? MAX_ZIP_FILE_BYTES;
  const maxUncompressedBytes = options.maxUncompressedBytes ?? MAX_ZIP_UNCOMPRESSED_BYTES;

  if (zipBuffer.byteLength > maxCompressedBytes) {
    return { ok: false as const, status: 413 as const, details: { error: '导入文件过大' } };
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(zipBuffer);
  } catch {
    return { ok: false as const, status: 400 as const, details: { error: '无效的 ZIP 备份文件' } };
  }

  const entries = Object.values(zip.files);
  if (entries.length > maxEntries) {
    return { ok: false as const, status: 413 as const, details: { error: 'ZIP 备份包含的文件数量过多' } };
  }

  let manifestEntry: JSZip.JSZipObject | null = null;
  const mediaEntries: Array<{
    entry: JSZip.JSZipObject;
    dir: LocalAssetDir;
    filename: string;
    identity: string;
  }> = [];

  for (const entry of entries) {
    if (isZipSymlink(entry)) {
      return { ok: false as const, status: 400 as const, details: { error: `ZIP 备份包含非法符号链接：${entry.name}` } };
    }
    if (entry.dir) {
      if (!validateDirectoryEntry(entry.name)) {
        return { ok: false as const, status: 400 as const, details: { error: `ZIP 备份包含非法目录路径：${entry.name}` } };
      }
      continue;
    }
    if (hasUnsafePathChars(entry.name)) {
      return { ok: false as const, status: 400 as const, details: { error: `ZIP 备份包含非法路径：${entry.name}` } };
    }
    if (entry.name === 'manifest.json') {
      manifestEntry = entry;
      continue;
    }
    const resolved = resolveLocalAssetUrl(`/${entry.name}`, publicRoot);
    if (!resolved) {
      return { ok: false as const, status: 400 as const, details: { error: `ZIP 备份包含不允许的文件路径：${entry.name}` } };
    }
    mediaEntries.push({
      entry,
      dir: resolved.dir,
      filename: resolved.filename,
      identity: `${resolved.dir}/${resolved.filename}`,
    });
  }

  if (!manifestEntry) {
    return { ok: false as const, status: 400 as const, details: { error: 'ZIP 备份缺少 manifest.json' } };
  }

  let remainingBytes = maxUncompressedBytes;
  let manifestRaw: string;
  try {
    const manifestBytes = await readZipEntryLimited(manifestEntry, maxCompressedBytes, remainingBytes);
    remainingBytes -= manifestBytes.byteLength;
    manifestRaw = manifestBytes.toString('utf8');
  } catch (err) {
    if (err instanceof ZipSecurityError) {
      return { ok: false as const, status: err.status, details: { error: err.message } };
    }
    return { ok: false as const, status: 400 as const, details: { error: '读取 manifest.json 失败' } };
  }

  let manifestPayload: unknown;
  try {
    manifestPayload = JSON.parse(manifestRaw);
  } catch {
    return { ok: false as const, status: 400 as const, details: { error: 'manifest.json 不是有效的 JSON 格式' } };
  }

  const manifestRecord = asRecord(manifestPayload);
  if (!manifestRecord) {
    return { ok: false as const, status: 400 as const, details: { error: '导入数据必须是 JSON 对象' } };
  }

  // 在向磁盘写入任何媒体文件之前，先校验 manifest 结构与目标角色存在性。
  const precheck = prepareImport(manifestRecord, parts, targetId);
  if (!precheck.ok) {
    return { ok: false as const, status: 400 as const, details: precheck.details };
  }

  const db = openDb();
  if (targetId) {
    const exists = db.prepare('SELECT id FROM characters WHERE id = ?').get(targetId);
    if (!exists) {
      return { ok: false as const, status: 404 as const, details: { error: '目标角色不存在' } };
    }
  }

  const writtenFiles: string[] = [];
  const assetUrlMap = new Map<string, string>();

  try {
    for (const item of mediaEntries) {
      const fileBytes = await readZipEntryLimited(item.entry, maxFileBytes, remainingBytes);
      remainingBytes -= fileBytes.byteLength;

      const ext = safeExtension(item.filename);
      const newFilename = `${randomUUID().slice(0, 12)}${ext}`;
      const targetDir = path.resolve(publicRoot, item.dir);
      const targetPath = path.resolve(targetDir, newFilename);
      const allowedPrefix = targetDir.endsWith(path.sep) ? targetDir : `${targetDir}${path.sep}`;
      if (targetPath !== targetDir && !targetPath.startsWith(allowedPrefix)) {
        throw new ZipSecurityError(`ZIP 媒体目标路径非法：${item.identity}`, 400);
      }

      if (await hasLinkedParent(targetDir, targetPath)) {
        throw new ZipSecurityError(`媒体目标目录包含符号链接：${item.dir}`, 400);
      }

      await mkdir(targetDir, { recursive: true });
      await writeFile(targetPath, fileBytes, { flag: 'wx' });
      writtenFiles.push(targetPath);
      assetUrlMap.set(item.identity, `/api/files/${item.dir}/${newFilename}`);
    }

    const rewrittenManifest = rewriteManifestAssetUrls(manifestRecord, assetUrlMap);
    const result = importBackup(() => db, rewrittenManifest, parts, targetId);
    if (!result.ok) {
      await rollbackWrittenFiles(writtenFiles);
      return {
        ok: false as const,
        status: (result.missingTarget ? 404 : 400) as 400 | 404,
        details: result.details,
      };
    }

    return {
      ...result,
      mediaImported: writtenFiles.length,
    };
  } catch (err) {
    await rollbackWrittenFiles(writtenFiles);
    if (err instanceof ZipSecurityError) {
      return { ok: false as const, status: err.status, details: { error: err.message } };
    }
    throw err;
  }
}
