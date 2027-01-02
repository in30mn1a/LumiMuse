export const ALLOWED_THUMBNAIL_WIDTHS = [384, 512] as const;
export type ThumbnailWidth = (typeof ALLOWED_THUMBNAIL_WIDTHS)[number];
export const DEFAULT_THUMBNAIL_WIDTH: ThumbnailWidth = 384;

const LOCAL_FILE_PREFIXES = [
  '/api/files/generated/',
  '/api/files/avatars/',
  '/api/files/attachments/',
  '/generated/',
  '/avatars/',
  '/attachments/',
] as const;

export function isAllowedThumbnailWidth(width: number): width is ThumbnailWidth {
  return (ALLOWED_THUMBNAIL_WIDTHS as readonly number[]).includes(width);
}

/**
 * 将本地媒体 URL 转为带缩略图参数的 `/api/files/...` 地址。
 * 远程 URL、blob:/data: 或已带缩略图参数的 URL 原样返回。
 */
export function toThumbnailUrl(
  url: string,
  width: ThumbnailWidth = DEFAULT_THUMBNAIL_WIDTH,
): string {
  if (!url || !url.startsWith('/')) return url;
  const matchedPrefix = LOCAL_FILE_PREFIXES.find(prefix => url.startsWith(prefix));
  if (!matchedPrefix) return url;

  const [basePath, rawQuery = ''] = url.split('?');
  const normalizedPath = basePath.startsWith('/api/files/')
    ? basePath
    : `/api/files${basePath}`;

  const params = new URLSearchParams(rawQuery);
  params.set('w', String(width));
  params.set('fmt', 'webp');
  return `${normalizedPath}?${params.toString()}`;
}

/** 返回该本地图片对应的全部允许缩略图 URL 变体，供客户端删除时同步清理缓存。 */
export function getThumbnailUrlVariants(url: string): string[] {
  if (!url || !url.startsWith('/')) return [];
  const matchedPrefix = LOCAL_FILE_PREFIXES.find(prefix => url.startsWith(prefix));
  if (!matchedPrefix) return [];
  return ALLOWED_THUMBNAIL_WIDTHS.map(width => toThumbnailUrl(url, width));
}
