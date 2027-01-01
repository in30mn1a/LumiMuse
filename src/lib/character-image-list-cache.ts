import type { UniqueGeneratedImageItem } from '@/lib/generated-image-assets';
import { parseJsonResponse } from '@/lib/http';

export const DEFAULT_CHARACTER_IMAGE_PAGE_SIZE = 12;

export interface CharacterImagePage {
  items: UniqueGeneratedImageItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasMore: boolean;
}

/**
 * 角色图库分页缓存（按 characterId + page + pageSize）：
 * - ImageManagerModal 每次打开会 remount；有缓存时先秒开上次分页结果，再后台 revalidate
 * - writeEpoch 按 characterId 递增：删除或本地写入后抬高 epoch，防止慢 GET 覆盖最新状态
 * - 不再预加载整页原图二进制，缩略图由渲染中的卡片按需请求 WebP 变体
 */

const cache = new Map<string, CharacterImagePage>();
const inflight = new Map<string, Promise<CharacterImagePage>>();
const writeEpoch = new Map<string, number>();
const listeners = new Map<string, Set<(page: CharacterImagePage) => void>>();

function pageCacheKey(characterId: string, page: number, pageSize: number): string {
  return `${characterId}:${page}:${pageSize}`;
}

function getEpoch(characterId: string): number {
  return writeEpoch.get(characterId) ?? 0;
}

function bumpEpoch(characterId: string): void {
  writeEpoch.set(characterId, getEpoch(characterId) + 1);
}

function notify(key: string, data: CharacterImagePage): void {
  const set = listeners.get(key);
  if (!set) return;
  for (const listener of set) listener(data);
}

export function getCharacterImagePageCache(
  characterId: string,
  page = 1,
  pageSize = DEFAULT_CHARACTER_IMAGE_PAGE_SIZE,
): CharacterImagePage | null {
  return cache.get(pageCacheKey(characterId, page, pageSize)) ?? null;
}

export function setCharacterImagePageCache(
  characterId: string,
  next: CharacterImagePage,
): void {
  const key = pageCacheKey(characterId, next.page, next.pageSize);
  cache.set(key, next);
  bumpEpoch(characterId);
  notify(key, next);
}

export function subscribeCharacterImagePage(
  characterId: string,
  page: number,
  pageSize: number,
  listener: (data: CharacterImagePage) => void,
): () => void {
  const key = pageCacheKey(characterId, page, pageSize);
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (set!.size === 0) listeners.delete(key);
  };
}

/**
 * 拉取角色图库的指定页。
 * - 默认同角色同页并发请求合并为同一 inflight
 * - force: 忽略在飞请求并抬高角色 epoch，发起新的 GET（删除等写操作后用）
 */
export function loadCharacterImagePage(
  characterId: string,
  options?: { page?: number; pageSize?: number; force?: boolean },
): Promise<CharacterImagePage> {
  const page = options?.page ?? 1;
  const pageSize = options?.pageSize ?? DEFAULT_CHARACTER_IMAGE_PAGE_SIZE;
  const key = pageCacheKey(characterId, page, pageSize);

  if (!options?.force) {
    const existing = inflight.get(key);
    if (existing) return existing;
  } else {
    bumpEpoch(characterId);
  }

  const epochAtStart = getEpoch(characterId);
  const params = new URLSearchParams({
    page: String(page),
    pageSize: String(pageSize),
  });

  const promise = fetch(`/api/characters/${characterId}/images?${params.toString()}`)
    .then((response) => parseJsonResponse<CharacterImagePage>(response))
    .then((data) => {
      if (getEpoch(characterId) !== epochAtStart) {
        return cache.get(key) ?? data;
      }
      cache.set(key, data);
      notify(key, data);
      return data;
    })
    .finally(() => {
      if (inflight.get(key) === promise) {
        inflight.delete(key);
      }
    });

  inflight.set(key, promise);
  return promise;
}

/** 失效指定角色（或全部角色）的分页缓存并抬高 epoch。 */
export function invalidateCharacterImageListCache(characterId?: string): void {
  if (!characterId) {
    resetCharacterImageListCache();
    return;
  }
  bumpEpoch(characterId);
  const prefix = `${characterId}:`;
  for (const key of [...cache.keys()]) {
    if (key.startsWith(prefix)) cache.delete(key);
  }
  for (const key of [...inflight.keys()]) {
    if (key.startsWith(prefix)) inflight.delete(key);
  }
}

/** 清空全部角色的缓存、在飞请求与订阅。 */
export function resetCharacterImageListCache(): void {
  cache.clear();
  inflight.clear();
  writeEpoch.clear();
  listeners.clear();
}
