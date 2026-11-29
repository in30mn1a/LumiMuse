import type { BehaviorPill } from '@/types';

/** 行为药丸：只改发往上游的请求副本。这里保持纯函数，不依赖 db / chat-engine，前后端都能引用。 */

const PILL_MACRO_RE = /\{\{(user|char)\}\}/gi;

// 药丸和主人的原话同处一条 user 消息，用标签隔开，避免被当成主人说出口的台词。
const PILL_INTRO = '以下是只对接下来这一条回复生效的临时要求，不是用户说的话，也不属于对话内容。始终保持角色，让要求自然体现在这条回复里，不要在正文中提及或复述它。';

/** 渲染成可直接拼进请求的文本；内容空白时返回 ''，调用方据此保证请求逐字节不变。 */
export function renderBehaviorPill(
  content: string,
  { charName, userName }: { charName: string; userName: string },
): string {
  const trimmed = content.trim();
  if (!trimmed) return '';
  // 函数式 replacer：角色名里的 `$&` 之类不能被当成替换模式。
  const body = trimmed.replace(PILL_MACRO_RE, (_, name: string) => (name.toLowerCase() === 'char' ? charName : userName));
  return `<next_reply_note>\n${PILL_INTRO}\n\n${body}\n</next_reply_note>`;
}

/** 库里的药盒可能是旧数据或手改过的：丢掉坏条目、按 id 去重，条数不设上限。 */
export function sanitizeBehaviorPills(value: unknown): BehaviorPill[] {
  if (!Array.isArray(value)) return [];
  const pills = new Map<string, BehaviorPill>();
  for (const item of value as unknown[]) {
    if (!item || typeof item !== 'object') continue;
    const { id, name, content } = item as Record<string, unknown>;
    if (typeof id !== 'string' || !id.trim() || pills.has(id)) continue;
    if (typeof content !== 'string' || !content.trim()) continue;
    pills.set(id, { id, name: typeof name === 'string' ? name : '', content });
  }
  return [...pills.values()];
}
