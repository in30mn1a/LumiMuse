import type { Character, CharacterGroup } from '@/types';
import { parseJsonResponse } from '@/lib/http';

/**
 * 模块级角色列表缓存：
 * - 移动端 Modal 侧栏每次打开会重新挂载 CharacterList，缓存避免重复冷启动闪空白
 * - 多实例（桌面常驻 + 移动抽屉）通过 subscribe 共享同一份列表与乐观更新
 * - 侧栏分组与角色一起读取、一起缓存，保证角色的 group_id 总能对上分组
 *
 * writeEpoch：本地写入（乐观 create/reorder）递增；在飞 GET 仅当 epoch 未变时才写回，
 * 避免慢请求覆盖用户刚完成的乐观更新。
 */
let cache: Character[] | null = null;
let groupCache: CharacterGroup[] | null = null;
let inflight: Promise<Character[]> | null = null;
let writeEpoch = 0;
const listeners = new Set<(characters: Character[]) => void>();
const groupListeners = new Set<(groups: CharacterGroup[]) => void>();

/** 侧栏读取地址：带上分组 */
export const CHARACTER_LIST_URL = '/api/characters?include=groups';

export function getCharacterListCache(): Character[] | null {
  return cache;
}

export function getCharacterGroupsCache(): CharacterGroup[] | null {
  return groupCache;
}

function publish(characters: Character[], groups: CharacterGroup[] | null): void {
  cache = characters;
  for (const listener of listeners) {
    listener(characters);
  }
  if (groups) {
    groupCache = groups;
    for (const listener of groupListeners) {
      listener(groups);
    }
  }
}

export function setCharacterListCache(next: Character[]): void {
  writeEpoch += 1;
  publish(next, null);
}

/** 同时写入角色与分组（分组拖拽、改名等乐观更新） */
export function setCharacterLayoutCache(characters: Character[], groups: CharacterGroup[]): void {
  writeEpoch += 1;
  publish(characters, groups);
}

export function subscribeCharacterList(listener: (characters: Character[]) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function subscribeCharacterGroups(listener: (groups: CharacterGroup[]) => void): () => void {
  groupListeners.add(listener);
  return () => {
    groupListeners.delete(listener);
  };
}

function isCharacterGroup(value: unknown): value is CharacterGroup {
  if (!value || typeof value !== 'object') return false;
  const group = value as Record<string, unknown>;
  return typeof group.id === 'string' && typeof group.name === 'string';
}

/** 兼容两种返回：{ characters, groups }（带分组）与旧的纯数组 */
function readListPayload(data: unknown): { characters: Character[]; groups: CharacterGroup[] } {
  if (Array.isArray(data)) return { characters: data as Character[], groups: [] };
  const payload = (data ?? {}) as { characters?: unknown; groups?: unknown };
  return {
    characters: Array.isArray(payload.characters) ? payload.characters as Character[] : [],
    groups: Array.isArray(payload.groups)
      ? payload.groups.filter(isCharacterGroup).map(group => ({ ...group, sort_order: Number(group.sort_order) || 0 }))
      : [],
  };
}

/** 拉取角色列表；并发请求合并为同一 inflight，成功后写入缓存并通知订阅者。 */
export function loadCharacterList(): Promise<Character[]> {
  if (inflight) return inflight;

  const epochAtStart = writeEpoch;

  const request: Promise<Character[]> = fetch(CHARACTER_LIST_URL)
    .then((response) => parseJsonResponse<unknown>(response))
    .then((data) => {
      const { characters, groups } = readListPayload(data);
      // 飞行期间若发生过乐观写入，丢弃陈旧 GET，保留本地缓存
      if (writeEpoch !== epochAtStart) {
        return cache ?? characters;
      }
      // 直接写 cache + 通知，不走 setCharacterListCache，避免无意义抬高 epoch
      // （否则会让后续并发语义变脆）；服务端权威列表覆盖本地
      publish(characters, groups);
      return characters;
    })
    .finally(() => {
      if (inflight === request) inflight = null;
    });

  inflight = request;
  return request;
}

/** 服务端角色变更后重新读取；批准前的在飞请求不能覆盖这次结果。 */
export function refreshCharacterList(): Promise<Character[]> {
  writeEpoch += 1;
  inflight = null;
  return loadCharacterList();
}

/** 测试 / 调试用：清空缓存与订阅。 */
export function resetCharacterListCache(): void {
  cache = null;
  groupCache = null;
  inflight = null;
  writeEpoch = 0;
  listeners.clear();
  groupListeners.clear();
}
