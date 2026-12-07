import type { ChatMessage } from '@/lib/api-client';

export const MAX_TASK_PROMPT_CHARS = 32 * 1024;
export const MAX_TASK_PROMPT_MODELS = 256;
export const MAX_TASK_MODEL_NAME = 200;

/** 拒绝会污染或碰撞 Object.prototype 的保留属性名作为模型键。 */
export function isReservedPromptModelKey(model: string): boolean {
  return model === '__proto__' || model === 'constructor' || model === 'prototype';
}

/** 丢弃非法 key 和超长提示词，保护按模型保存的后台系统提示词。 */
export function sanitizeBackgroundSystemPromptByModel(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};

  const result: Record<string, string> = {};
  for (const [rawModel, prompt] of Object.entries(value as Record<string, unknown>)) {
    if (Object.keys(result).length >= MAX_TASK_PROMPT_MODELS) break;
    const model = rawModel.trim();
    if (!model || model.length > MAX_TASK_MODEL_NAME) continue;
    if (isReservedPromptModelKey(model)) continue;
    if (typeof prompt === 'string') {
      result[model] = prompt.slice(0, MAX_TASK_PROMPT_CHARS);
    }
  }
  return result;
}

/**
 * 将后台系统提示词附加到后台任务消息列表的最顶部。
 * - 如果 messages 第一条是 system 角色，则将自定义提示词拼接在该 system 消息内容最前方（以双换行分隔）
 * - 否则在 messages 最前方新增一条 system 消息
 * - 若未配置后台系统提示词（空字符串或纯空格），原样返回原 messages
 */
export function applyBackgroundSystemPrompt(
  messages: ChatMessage[],
  prompt?: string,
): ChatMessage[] {
  const trimmed = typeof prompt === 'string' ? prompt.trim() : '';
  if (!trimmed) return messages;

  if (messages.length > 0 && messages[0].role === 'system') {
    const first = messages[0];
    if (typeof first.content === 'string') {
      const mergedContent = first.content.trim() ? `${trimmed}\n\n${first.content}` : trimmed;
      return [
        {
          ...first,
          content: mergedContent,
        },
        ...messages.slice(1),
      ];
    }
  }

  return [{ role: 'system', content: trimmed }, ...messages];
}
