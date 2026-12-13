import { readFile, stat } from 'fs/promises';
import path from 'path';
import type { MessageAttachment } from '@/types';

const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
const LOCAL_ATTACHMENT_PREFIX = '/api/files/attachments/';
const LEGACY_ATTACHMENT_PREFIX = '/attachments/';
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

function getDataUrlByteLength(dataUrl: string): number | null {
  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex < 0) return null;

  const meta = dataUrl.slice(0, commaIndex).toLowerCase();
  if (!meta.startsWith('data:image/')) return null;

  const payload = dataUrl.slice(commaIndex + 1);
  if (meta.endsWith(';base64')) {
    const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
    return Math.floor(payload.length * 3 / 4) - padding;
  }

  try {
    return Buffer.byteLength(decodeURIComponent(payload), 'utf8');
  } catch {
    return null;
  }
}

function resolveLocalAttachmentPath(url?: string): string | null {
  if (!url) return null;

  let pathname = url.split('?')[0].split('#')[0];
  if (/^https?:\/\//i.test(url)) {
    try {
      pathname = new URL(url).pathname;
    } catch {
      return null;
    }
  }

  let filename = '';
  if (pathname.startsWith(LOCAL_ATTACHMENT_PREFIX)) {
    filename = pathname.slice(LOCAL_ATTACHMENT_PREFIX.length);
  } else if (pathname.startsWith(LEGACY_ATTACHMENT_PREFIX)) {
    filename = pathname.slice(LEGACY_ATTACHMENT_PREFIX.length);
  } else {
    return null;
  }

  try {
    filename = decodeURIComponent(filename);
  } catch {
    return null;
  }

  if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..') || filename.includes('\0')) return null;
  return path.join(process.cwd(), 'public', 'attachments', filename);
}

export async function resolveAttachmentImageForModel(att: MessageAttachment): Promise<{ url?: string; note?: string }> {
  const directDataUrl = att.data || (att.url?.startsWith('data:image/') ? att.url : undefined);
  if (directDataUrl) {
    const byteLength = getDataUrlByteLength(directDataUrl);
    if (byteLength !== null && byteLength <= MAX_INLINE_IMAGE_BYTES) {
      return { url: directDataUrl };
    }
    return { note: '图片超过 5MB，已作为文字提示保留。' };
  }

  const localPath = resolveLocalAttachmentPath(att.url);
  if (localPath) {
    try {
      const fileStat = await stat(localPath);
      if (!fileStat.isFile()) return { note: '图片文件不可读取。' };
      if (fileStat.size > MAX_INLINE_IMAGE_BYTES) return { note: '图片超过 5MB，已作为文字提示保留。' };

      const ext = path.extname(localPath).slice(1).toLowerCase();
      const mimeType = IMAGE_MIME_BY_EXT[ext] || att.mimeType;
      if (!mimeType?.startsWith('image/')) return { note: '图片格式无法识别。' };

      const buffer = await readFile(localPath);
      return { url: 'data:' + mimeType + ';base64,' + buffer.toString('base64') };
    } catch {
      return { note: '图片文件不可读取。' };
    }
  }

  if (att.url && /^https?:\/\//i.test(att.url)) {
    return { url: att.url };
  }

  return { note: '图片附件没有可传给模型的内容。' };
}
