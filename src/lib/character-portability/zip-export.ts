import type { Database } from 'better-sqlite3';
import { lstat, readFile } from 'fs/promises';
import path from 'path';
import JSZip from 'jszip';
import {
  getPublicRoot,
  hasLinkedParent,
  resolveLocalAssetUrl,
} from '@/lib/character-file-utils';
import { exportBackup } from '@/lib/character-portability/export';
import type { BackupParts } from '@/lib/character-portability/format';
import { collectBackupLocalAssetUrls } from '@/lib/local-asset-store';

export interface ExportWarning {
  type: 'missing_media' | 'skipped_media';
  path: string;
  message: string;
}

export interface CreateBackupZipOptions {
  includeMedia?: boolean;
  publicRoot?: string;
}

export async function createBackupZip(
  db: Database,
  scope: 'all' | { id: string },
  parts: BackupParts,
  options: CreateBackupZipOptions = {},
): Promise<{ buffer: Buffer; exportedAt: string; warnings: ExportWarning[] } | null> {
  const payload = exportBackup(db, scope, parts);
  if (!payload) return null;

  const publicRoot = options.publicRoot ?? getPublicRoot();
  const includeMedia = options.includeMedia !== false;
  const warnings: ExportWarning[] = [];
  const zip = new JSZip();

  if (includeMedia) {
    const urls = collectBackupLocalAssetUrls(db, scope, {
      includeCharacter: parts.includeCharacter,
      includeConversations: parts.includeConversations,
    });
    const seen = new Set<string>();
    for (const url of urls) {
      const asset = resolveLocalAssetUrl(url, publicRoot);
      if (!asset) continue;
      const identity = `${asset.dir}/${asset.filename}`;
      if (seen.has(identity)) continue;
      seen.add(identity);

      const allowedBase = path.resolve(publicRoot, asset.dir);
      if (await hasLinkedParent(allowedBase, asset.filePath)) {
        warnings.push({
          type: 'skipped_media',
          path: identity,
          message: `跳过符号链接路径媒体文件：${identity}`,
        });
        continue;
      }

      try {
        const info = await lstat(/* turbopackIgnore: true */ asset.filePath);
        if (!info.isFile() || info.isSymbolicLink()) {
          warnings.push({
            type: 'skipped_media',
            path: identity,
            message: `跳过非常规媒体文件：${identity}`,
          });
          continue;
        }
        const bytes = await readFile(/* turbopackIgnore: true */ asset.filePath);
        zip.file(identity, bytes);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          warnings.push({
            type: 'missing_media',
            path: identity,
            message: `本地媒体文件缺失，已跳过：${identity}`,
          });
          continue;
        }
        throw err;
      }
    }
  }

  const manifest = warnings.length > 0
    ? { ...payload, export_warnings: warnings }
    : payload;
  zip.file('manifest.json', JSON.stringify(manifest));

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  return { buffer, exportedAt: payload.exported_at, warnings };
}
