import { setTimeout as sleep } from 'node:timers/promises';
import { safeFetch } from '@/lib/ssrf-guard';

export const MAX_IMAGE_SIZE = 20 * 1024 * 1024;
export const MAX_JSON_RESPONSE_SIZE = 32 * 1024 * 1024;

export interface ImageGenerationIO {
  transport?: typeof safeFetch;
  delay?: (ms: number, signal: AbortSignal) => Promise<void>;
  publicRoot?: string;
}

// JSON 可能包含模型输出片段，解析失败时不要把解析器的原始错误传给客户端。
export function parseJson<T>(bytes: Buffer, label: string): T {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error(`${label} 返回格式无法解析`);
  }
}

/** 单次生图的所有请求共用同一信号，包括轮询和上游返回的远端图片下载。 */
export function createImageClient(label: string, signal: AbortSignal, io: ImageGenerationIO) {
  const transport = io.transport ?? safeFetch;

  async function request(url: string, init?: RequestInit) {
    signal.throwIfAborted();
    let response: Response;
    try {
      response = await transport(url, { ...init, signal });
    } catch (err) {
      // 地址校验错误可能包含完整 URL（含凭据）或内网地址，只保留可操作的原因。
      if (err instanceof Error) {
        if (err.name === 'AbortError') throw err;
        if (err.message.startsWith('SSRF 防护拒绝:')) throw new Error('SSRF 防护拒绝访问该地址');
        if (err.message.startsWith('URL 格式无效:') || err.message.startsWith('仅允许 http/https')) {
          throw new Error('URL 格式无效，仅允许 http/https 协议');
        }
      }
      throw new Error(`${label} 请求失败，请检查网络或服务地址`);
    }
    if (!response.ok || signal.aborted) {
      // 失败响应既不回显也不继续下载。ComfyUI 历史接口允许随后重试。
      void response.body?.cancel().catch(() => {});
      signal.throwIfAborted();
    }
    return response;
  }

  // 所有响应体均强制执行显式字节上限：图片和 NAI 原始响应受 MAX_IMAGE_SIZE 限制，
  // SD / ComfyUI / 自定义 API 的 JSON 响应受 MAX_JSON_RESPONSE_SIZE 限制（可容纳 20 MiB base64 图片及元数据）。
  async function readBody(response: Response, maxBytes: number, bodyLabel = `${label} 响应`): Promise<Buffer> {
    const declared = Number.parseInt(response.headers.get('content-length') ?? '', 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`${bodyLabel}过大: ${declared} 字节超过上限 ${maxBytes}`);
    }
    if (!response.body) throw new Error(`${bodyLabel}为空`);

    const reader = response.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      if (signal.aborted) cancel();
      while (true) {
        const { done, value } = await reader.read().catch(() => {
          throw new Error(`${bodyLabel}读取失败`);
        });
        signal.throwIfAborted();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          cancel();
          throw new Error(`${bodyLabel}过大: ${total} 字节超过上限 ${maxBytes}`);
        }
        chunks.push(value);
      }
      return Buffer.concat(chunks, total);
    } finally {
      signal.removeEventListener('abort', cancel);
      reader.releaseLock();
    }
  }

  return {
    label,
    signal,
    async post(url: string, body: unknown, apiKey?: string) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const response = await request(url, { method: 'POST', headers, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(`${label} 请求失败（HTTP ${response.status}）`);
      return response;
    },
    async json<T>(response: Response, maxBytes = MAX_JSON_RESPONSE_SIZE) {
      return parseJson<T>(await readBody(response, maxBytes), label);
    },
    async poll(url: string, ms: number) {
      if (io.delay) await io.delay(ms, signal);
      else await sleep(ms, undefined, { signal });
      const response = await request(url);
      return response.ok ? response : null;
    },
    async download(url: string) {
      const response = await request(url);
      if (!response.ok) throw new Error(`下载图片失败: ${response.status}`);
      return readBody(response, MAX_IMAGE_SIZE, '响应体');
    },
    readImageResponse: (response: Response) => readBody(response, MAX_IMAGE_SIZE, `${label} 响应`),
  };
}

export type ImageClient = ReturnType<typeof createImageClient>;
