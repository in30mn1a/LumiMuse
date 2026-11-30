const SAFE_OPERATIONAL_MESSAGES = [
  /^(?:SQLITE_[A-Z_]+:\s*)?(?:database is (?:locked|busy)|disk I\/O error|database or disk is full)$/i,
  /^(?:fetch failed|network error|connection (?:refused|reset|timed out)|socket hang up)$/i,
  /^(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND)(?:: [A-Za-z0-9 ._-]+)?$/,
  /^(?:The operation was aborted|This operation was aborted|operation timed out)$/i,
  // Agent 的固定文案，不含对话内容
  /^压缩摘要(?:被截断|被上游拦截|为空|没有实际内容|过短，可能是模型没有完成总结|超出输入预算|没有剩余输入空间)$/,
  /^模型没有返回内容。如果用的是推理模型，可能是思考用完了输出长度。$/,
];

const REDACTED_ERROR_MESSAGE = 'Error details redacted';

/**
 * Error messages may contain upstream response bodies, prompts, chat text, URLs, or credentials.
 * Only a deliberately small set of operational messages is safe enough for correlation logs.
 */
export function sanitizeLogErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return REDACTED_ERROR_MESSAGE;
  const message = error.message.trim();
  if (message.length === 0 || message.length > 160) return REDACTED_ERROR_MESSAGE;
  return SAFE_OPERATIONAL_MESSAGES.some(pattern => pattern.test(message))
    ? message
    : REDACTED_ERROR_MESSAGE;
}
