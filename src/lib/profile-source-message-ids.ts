/** 每项是一条必需来源。一个数组表示同一来源在多个对话中的等价副本。 */
export type ProfileSourceMessageIds = Array<string | string[]>;

function isMessageId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** 无法验证整组来源时保留未知状态，避免把不完整的来源认作同一时刻的全部消息。 */
export function parseProfileSourceMessageIds(value: unknown): ProfileSourceMessageIds | null {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;

  const ids: ProfileSourceMessageIds = [];
  for (const source of parsed) {
    if (isMessageId(source)) {
      ids.push(source);
      continue;
    }
    if (!Array.isArray(source) || source.length === 0 || !source.every(isMessageId)) return null;
    ids.push(source.length === 1 ? source[0] : source);
  }
  return ids;
}

export function remapProfileSourceMessageIds(
  value: unknown,
  messageIdMap: ReadonlyMap<string, string | readonly string[]> | undefined,
): string | null {
  const sourceIds = parseProfileSourceMessageIds(value);
  if (!sourceIds || !messageIdMap) return null;

  const ids: ProfileSourceMessageIds = [];
  for (const source of sourceIds) {
    const copies = typeof source === 'string' ? [source] : source;
    const mapped = [...new Set(copies.flatMap(id => messageIdMap.get(id) ?? []))];
    if (mapped.length === 0) return null;
    ids.push(mapped.length === 1 ? mapped[0] : mapped);
  }
  return JSON.stringify(ids);
}
