import { z } from 'zod';

/**
 * 把 zod SafeParseError 的字段错误打平成 `{ field: ["message", ...] }`。
 * 只暴露最外层 fieldErrors，避免把内部对象路径泄漏给客户端。
 */
export function formatZodFieldErrors(error: z.ZodError): Record<string, string[]> {
  const flat = z.flattenError(error);
  const result: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(flat.fieldErrors)) {
    if (Array.isArray(value) && value.length > 0) {
      result[key] = value as string[];
    }
  }
  // formErrors 也带上一个特殊键 _form，便于客户端区分
  if (flat.formErrors.length > 0) {
    result._form = flat.formErrors;
  }
  return result;
}
