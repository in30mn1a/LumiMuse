/**
 * 角色备用开场白（alternate_greetings）的规范化与序列化工具。
 * 数据库以 JSON 字符串数组列（默认 '[]'）存储，API 与前端使用 string[]。
 */

export function normalizeAlternateGreetings(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string');
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === 'string');
      }
    } catch {
      return [];
    }
  }
  return [];
}

export function serializeAlternateGreetings(value: unknown): string {
  return JSON.stringify(normalizeAlternateGreetings(value));
}
