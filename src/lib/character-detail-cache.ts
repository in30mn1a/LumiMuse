import type { Character, CharacterDisplay } from '@/types';
import { parseJsonResponse } from '@/lib/http';

/** 区分「完整详情」与「仅摘要」：详情里 greeting 一定是字符串（含空串），摘要则没有该字段。 */
export function isFullCharacter(character: CharacterDisplay | null | undefined): character is Character {
  return Boolean(character) && typeof (character as Character).greeting === 'string';
}

/**
 * 角色详情请求合并（**只合并同一 id 的在途请求，不做跨时间结果缓存**）：
 * - 首页选中角色预取详情与紧接着点击「新建对话」共享同一个在途 GET，避免重复打接口；
 * - 请求 settle 后立刻从 inflight 移除，下次选中角色或新建对话必定重新请求最新设定
 *   （编辑页保存角色、Agent 批准角色卡修改、导入角色卡后无需手动清缓存）。
 */
const inflight = new Map<string, Promise<Character>>();

export function fetchCharacterDetailShared(id: string): Promise<Character> {
  const existing = inflight.get(id);
  if (existing) return existing;

  const request: Promise<Character> = fetch(`/api/characters/${id}`)
    .then(response => parseJsonResponse<unknown>(response))
    .then((data) => {
      if (!data || typeof data !== 'object' || (data as { id?: unknown }).id !== id) {
        throw new Error('Invalid character detail response');
      }
      return data as Character;
    })
    .finally(() => {
      if (inflight.get(id) === request) {
        inflight.delete(id);
      }
    });

  inflight.set(id, request);
  return request;
}

/** 当前该角色是否已有在途详情请求（选中角色预取尚未返回时，新建对话需先等它而非用旧详情）。 */
export function hasInflightCharacterDetail(id: string): boolean {
  return inflight.has(id);
}
