import type { Character, CharacterDisplay } from '@/types';
import { parseJsonResponse } from '@/lib/http';

/** 区分「完整详情」与「仅摘要」：详情里 greeting 一定是字符串（含空串），摘要则没有该字段。 */
export function isFullCharacter(character: CharacterDisplay | null | undefined): character is Character {
  return Boolean(character) && typeof (character as Character).greeting === 'string';
}

/**
 * 角色详情共享缓存：GET /api/characters 只返回摘要列后，首页先渲染摘要、详情后到。
 * - 在途请求按 id 合并，首页预取与「新建对话」前补取不会重复打接口；
 * - 成功后按对象引用缓存，已拿到完整详情的组件不会重复请求；
 * - 失败不缓存，允许「重试」或下次新建对话重新拉取。
 */

const cache = new Map<string, Character>();
const inflight = new Map<string, Promise<Character>>();
let cacheEpoch = 0;

function isCharacterDetail(value: unknown, id: string): value is Character {
  if (!value || typeof value !== 'object') return false;
  const record = value as { id?: unknown };
  return record.id === id;
}

export function getCachedCharacterDetail(id: string | null | undefined): Character | null {
  if (!id) return null;
  return cache.get(id) ?? null;
}

/** 拉取角色详情（在途合并 + 有缓存直接返回）。失败后再次调用会重新请求。 */
export function fetchCharacterDetailShared(id: string, options?: { force?: boolean }): Promise<Character> {
  const force = options?.force ?? false;
  const existing = inflight.get(id);
  if (existing) return existing;
  if (!force) {
    const cached = getCachedCharacterDetail(id);
    if (cached) return Promise.resolve(cached);
  }

  const epochAtStart = cacheEpoch;
  const request = fetch(`/api/characters/${id}`)
    .then(response => parseJsonResponse<unknown>(response))
    .then((data) => {
      if (!isCharacterDetail(data, id)) {
        throw new Error('Invalid character detail response');
      }
      if (cacheEpoch === epochAtStart) {
        cache.set(id, data);
      }
      return data;
    })
    .finally(() => {
      if (inflight.get(id) === request) {
        inflight.delete(id);
      }
    });

  inflight.set(id, request);
  return request;
}

/** 仅供测试清理模块级缓存与在途请求。 */
export function clearCharacterDetailCache(): void {
  cacheEpoch += 1;
  cache.clear();
  inflight.clear();
}
