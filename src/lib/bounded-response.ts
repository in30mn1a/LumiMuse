export const MAX_ERROR_RESPONSE_BYTES = 64 * 1024; // 64 KiB
export const MAX_SMALL_JSON_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_MEDIUM_JSON_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MiB
export const MAX_LARGE_JSON_RESPONSE_BYTES = 16 * 1024 * 1024; // 16 MiB

export interface BoundedReadOptions {
  signal?: AbortSignal;
  label?: string;
  /** 为 true 时，响应缺少 body 流会直接报错（用于图片/二进制下载路径）。 */
  requireBody?: boolean;
}

export class ResponseSizeLimitError extends Error {
  readonly actualBytes: number;
  readonly maxBytes: number;
  readonly label: string;

  constructor(label: string, actualBytes: number, maxBytes: number) {
    super(`${label}过大: ${actualBytes} 字节超过上限 ${maxBytes}`);
    this.name = 'ResponseSizeLimitError';
    this.label = label;
    this.actualBytes = actualBytes;
    this.maxBytes = maxBytes;
  }
}

/** 释放未消费的响应体，避免底层连接长时间占用连接池。 */
export function cancelResponseBody(response: Pick<Response, 'body'> | null | undefined): void {
  void response?.body?.cancel().catch(() => {});
}

function assertValidMaxBytes(maxBytes: number): number {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError(`无效的响应体字节上限: ${maxBytes}`);
  }
  return Math.floor(maxBytes);
}

function parseContentLength(response: Pick<Response, 'headers'>): number | null {
  const raw = response.headers?.get?.('content-length')?.trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function assertDeclaredLengthWithinLimit(
  response: Pick<Response, 'headers' | 'body'>,
  limit: number,
  label: string,
): void {
  const declared = parseContentLength(response);
  if (declared !== null && declared > limit) {
    cancelResponseBody(response);
    throw new ResponseSizeLimitError(label, declared, limit);
  }
}

/**
 * 以显式字节上限读取上游响应体为 Buffer：
 * 1. 先检查 Content-Length，超限时立即取消流并失败；
 * 2. 流式按 chunk 累计实际字节数，超限时立即 cancel 并抛出 ResponseSizeLimitError；
 * 3. 正确传播 AbortSignal / TimeoutError 取消语义并释放 reader 锁。
 */
export async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  options: BoundedReadOptions = {},
): Promise<Buffer> {
  const limit = assertValidMaxBytes(maxBytes);
  const label = options.label ?? '响应体';
  const { signal, requireBody = false } = options;

  assertDeclaredLengthWithinLimit(response, limit, label);

  if (signal?.aborted) {
    cancelResponseBody(response);
    signal.throwIfAborted();
  }

  if (!response.body) {
    if (requireBody) {
      throw new Error(`${label}为空`);
    }
    return Buffer.alloc(0);
  }

  const reader = response.body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    if (signal?.aborted) {
      onAbort();
      signal.throwIfAborted();
    }

    while (true) {
      let step: ReadableStreamReadResult<Uint8Array>;
      try {
        step = await reader.read();
      } catch (err) {
        signal?.throwIfAborted();
        if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
          throw err;
        }
        throw new Error(`${label}读取失败`, { cause: err });
      }

      signal?.throwIfAborted();
      if (step.done) break;
      if (!step.value || step.value.byteLength === 0) continue;

      total += step.value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new ResponseSizeLimitError(label, total, limit);
      }
      chunks.push(step.value);
    }

    return Buffer.concat(chunks, total);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

/** 以显式字节上限读取上游响应体并按 UTF-8 解码为字符串。 */
export async function readBoundedText(
  response: Response,
  maxBytes: number,
  options: BoundedReadOptions = {},
): Promise<string> {
  const limit = assertValidMaxBytes(maxBytes);
  const label = options.label ?? '响应体';
  const { signal } = options;

  assertDeclaredLengthWithinLimit(response, limit, label);

  if (signal?.aborted) {
    cancelResponseBody(response);
    signal.throwIfAborted();
  }

  if (response.body) {
    const bytes = await readBoundedBytes(response, limit, options);
    return new TextDecoder('utf-8').decode(bytes);
  }

  // 兼容单元测试中不提供 body 流、仅实现 text() 的轻量 Response mock。
  if (typeof response.text === 'function') {
    const text = await response.text();
    signal?.throwIfAborted();
    const byteLength = Buffer.byteLength(text, 'utf8');
    if (byteLength > limit) {
      throw new ResponseSizeLimitError(label, byteLength, limit);
    }
    return text;
  }

  return '';
}

/** 以显式字节上限读取上游响应体并解析为 JSON。 */
export async function readBoundedJson<T = unknown>(
  response: Response,
  maxBytes: number,
  options: BoundedReadOptions = {},
): Promise<T> {
  const limit = assertValidMaxBytes(maxBytes);
  const label = options.label ?? '响应体';
  const { signal } = options;

  assertDeclaredLengthWithinLimit(response, limit, label);

  if (signal?.aborted) {
    cancelResponseBody(response);
    signal.throwIfAborted();
  }

  if (response.body || typeof response.text === 'function') {
    const text = await readBoundedText(response, limit, options);
    return JSON.parse(text) as T;
  }

  // 兼容单元测试中仅实现 json() 的轻量 Response mock。
  if (typeof response.json === 'function') {
    const data = await response.json();
    signal?.throwIfAborted();
    const serialized = data === undefined ? '' : JSON.stringify(data);
    const byteLength = Buffer.byteLength(serialized, 'utf8');
    if (byteLength > limit) {
      throw new ResponseSizeLimitError(label, byteLength, limit);
    }
    return data as T;
  }

  throw new SyntaxError('Empty response body');
}
