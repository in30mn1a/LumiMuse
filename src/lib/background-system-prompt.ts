export const MAX_TASK_PROMPT_CHARS = 32 * 1024;
/** 通过设置接口手动新增模型提示词时的配额。 */
export const MAX_TASK_PROMPT_MODELS = 256;
export const MAX_TASK_MODEL_NAME = 200;

/** 拒绝会污染或碰撞 Object.prototype 的保留属性名作为模型键。 */
export function isReservedPromptModelKey(model: string): boolean {
  return model === '__proto__' || model === 'constructor' || model === 'prototype';
}

/** 清洗每条提示词，保留迁移或备份导入的全部合法模型键。 */
export function sanitizeBackgroundSystemPromptByModel(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};

  const result: Record<string, string> = {};
  for (const [rawModel, prompt] of Object.entries(value as Record<string, unknown>)) {
    const model = rawModel.trim();
    if (!model || model.length > MAX_TASK_MODEL_NAME) continue;
    if (isReservedPromptModelKey(model)) continue;
    if (typeof prompt === 'string') {
      result[model] = prompt.slice(0, MAX_TASK_PROMPT_CHARS);
    }
  }
  return result;
}
