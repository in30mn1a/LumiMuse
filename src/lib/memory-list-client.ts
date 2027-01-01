import { isValidMemorySummary, type MemorySummary } from '@/lib/character-context-cache';
import { parseJsonResponse } from '@/lib/http';

/**
 * 聊天页用的角色活跃记忆摘要（仅条数与估算 token，默认隐藏已归档等非 active 状态）。
 */
export async function fetchCharacterMemorySummary(
  characterId: string,
  init?: { signal?: AbortSignal },
): Promise<MemorySummary> {
  const response = await fetch(
    `/api/memories?character_id=${encodeURIComponent(characterId)}&summary=1`,
    init,
  );
  const data = await parseJsonResponse<unknown>(response);
  if (!isValidMemorySummary(data)) {
    throw new Error('Invalid memory summary response');
  }
  return {
    count: data.count,
    tokenEstimate: data.tokenEstimate,
  };
}
