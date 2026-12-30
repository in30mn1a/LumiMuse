import type { CharacterGroup, CharacterSummary } from '@/types';
import { applyCharacterLayout, buildCharacterLayout, sameCharacterLayout, type CharacterLayoutEntry } from '@/lib/character-groups';
import { parseJsonResponse } from '@/lib/http';

type CharacterListData = { characters: CharacterSummary[]; groups: CharacterGroup[] };

/**
 * 模块级角色列表缓存：
 * - 移动端 Modal 侧栏每次打开会重新挂载 CharacterList，缓存避免重复冷启动闪空白
 * - 多实例（桌面常驻 + 移动抽屉）通过 subscribe 共享同一份列表与乐观更新
 * - 侧栏分组与角色一起读取、一起缓存，保证角色的 group_id 总能对上分组
 *
 * writeEpoch：本地写入（乐观 create/reorder）递增；在飞 GET 仅当 epoch 未变时才写回，
 * 避免慢请求覆盖用户刚完成的乐观更新。
 */
let cache: CharacterSummary[] | null = null;
let groupCache: CharacterGroup[] | null = null;
// 保留最近一次已确认的状态，失败时不会回到上一笔尚未保存的乐观布局。
let savedLayout: CharacterListData = { characters: [], groups: [] };
let inflight: Promise<CharacterSummary[]> | null = null;
let layoutWriteQueue: Promise<unknown> | null = null;
let writeEpoch = 0;
const listeners = new Set<(characters: CharacterSummary[]) => void>();
const groupListeners = new Set<(groups: CharacterGroup[]) => void>();

/** 侧栏读取地址：带上分组 */
export const CHARACTER_LIST_URL = '/api/characters?include=groups';

export function getCharacterListCache(): CharacterSummary[] | null {
  return cache;
}

export function getCharacterGroupsCache(): CharacterGroup[] | null {
  return groupCache;
}

/** 同一页面的布局请求串行发送，保证后一笔写入的基准可以承接上一笔。 */
export function enqueueCharacterLayoutWrite<T>(write: () => Promise<T>): Promise<T> {
  const result = (layoutWriteQueue ?? Promise.resolve()).then(write);
  const tail = result.catch(() => undefined);
  layoutWriteQueue = tail;
  void tail.then(() => {
    if (layoutWriteQueue === tail) layoutWriteQueue = null;
  });
  return result;
}

function publish(characters: CharacterSummary[], groups: CharacterGroup[] | null): void {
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

export function setCharacterListCache(next: CharacterSummary[]): void {
  // 创建和删除已经保存。同步角色集合，同时保留排序操作各自的确认状态。
  const nextById = new Map(next.map(character => [character.id, character]));
  const savedCharacters = savedLayout.characters.flatMap(saved => {
    const current = nextById.get(saved.id);
    if (!current) return [];
    nextById.delete(saved.id);
    return [{ ...current, group_id: saved.group_id, sort_order: saved.sort_order }];
  });
  savedLayout = { ...savedLayout, characters: [...nextById.values(), ...savedCharacters] };
  writeEpoch += 1;
  publish(next, null);
}

/** 同时写入角色与分组（分组拖拽、改名等乐观更新） */
function setCharacterLayoutCache({ characters, groups }: CharacterListData): void {
  writeEpoch += 1;
  publish(characters, groups);
}

async function recoverCharacterLayout(): Promise<void> {
  // 等后续写入一并结算，以便保留其中已保存的排序、改名和角色创建。
  while (layoutWriteQueue) await layoutWriteQueue;
  if (cache !== savedLayout.characters || groupCache !== savedLayout.groups) {
    setCharacterLayoutCache(savedLayout);
    inflight = null;
  }
  // 跨页面冲突仍需要读取最新布局；读取失败时已恢复到本地最后确认的状态。
  await loadCharacterList();
}

function enqueueOptimisticLayoutWrite(write: () => Promise<void>): Promise<void> {
  return enqueueCharacterLayoutWrite(write).catch(error => {
    void recoverCharacterLayout().catch(() => {});
    throw error;
  });
}

export async function saveCharacterLayout(
  base: CharacterLayoutEntry[],
  next: CharacterLayoutEntry[],
  persist: () => Promise<void>,
): Promise<boolean> {
  const characters = cache ?? [];
  const groups = groupCache ?? [];
  if (!sameCharacterLayout(base, buildCharacterLayout(characters, groups))) return false;
  setCharacterLayoutCache(applyCharacterLayout(characters, groups, next));
  await enqueueOptimisticLayoutWrite(async () => {
    await persist();
    savedLayout = applyCharacterLayout(savedLayout.characters, savedLayout.groups, next);
  });
  return true;
}

export async function saveCharacterGroupName(groupId: string, name: string, persist: () => Promise<void>): Promise<void> {
  const groups = groupCache ?? [];
  const group = groups.find(group => group.id === groupId);
  if (!group || group.name === name) return;
  const withName = (list: CharacterGroup[]) => list.map(group => group.id === groupId ? { ...group, name } : group);
  setCharacterLayoutCache({ characters: cache ?? [], groups: withName(groups) });
  await enqueueOptimisticLayoutWrite(async () => {
    await persist();
    savedLayout = { ...savedLayout, groups: withName(savedLayout.groups) };
  });
}

export function subscribeCharacterList(listener: (characters: CharacterSummary[]) => void): () => void {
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
function readListPayload(data: unknown): CharacterListData {
  if (Array.isArray(data)) return { characters: data as CharacterSummary[], groups: [] };
  const payload = (data ?? {}) as { characters?: unknown; groups?: unknown };
  return {
    characters: Array.isArray(payload.characters) ? payload.characters as CharacterSummary[] : [],
    groups: Array.isArray(payload.groups)
      ? payload.groups.filter(isCharacterGroup).map(group => ({ ...group, sort_order: Number(group.sort_order) || 0 }))
      : [],
  };
}

/** 拉取角色列表；并发请求合并为同一 inflight，成功后写入缓存并通知订阅者。 */
export function loadCharacterList(): Promise<CharacterSummary[]> {
  // 抽屉重挂载和其他角色变更触发的 GET 都等本地写入结算，避免把中途读取的数据库状态覆盖到乐观布局。
  if (layoutWriteQueue) return layoutWriteQueue.then(loadCharacterList);
  if (inflight) return inflight;

  const epochAtStart = writeEpoch;

  const request: Promise<CharacterSummary[]> = fetch(CHARACTER_LIST_URL)
    .then((response) => parseJsonResponse<unknown>(response))
    .then((data) => {
      const loaded = readListPayload(data);
      // 飞行期间若发生过乐观写入，丢弃陈旧 GET，保留本地缓存
      if (writeEpoch !== epochAtStart) {
        return cache ?? loaded.characters;
      }
      // 直接写 cache + 通知，不走 setCharacterListCache，避免无意义抬高 epoch
      // （否则会让后续并发语义变脆）；服务端权威列表覆盖本地
      savedLayout = loaded;
      publish(loaded.characters, loaded.groups);
      return loaded.characters;
    })
    .finally(() => {
      if (inflight === request) inflight = null;
    });

  inflight = request;
  return request;
}

/** 服务端角色变更后重新读取；批准前的在飞请求不能覆盖这次结果。 */
export function refreshCharacterList(): Promise<CharacterSummary[]> {
  writeEpoch += 1;
  inflight = null;
  return loadCharacterList();
}

/** 测试 / 调试用：清空缓存与订阅。 */
export function resetCharacterListCache(): void {
  cache = null;
  groupCache = null;
  savedLayout = { characters: [], groups: [] };
  inflight = null;
  layoutWriteQueue = null;
  writeEpoch = 0;
  listeners.clear();
  groupListeners.clear();
}
