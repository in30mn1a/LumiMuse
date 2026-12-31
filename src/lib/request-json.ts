import { NextRequest, NextResponse } from 'next/server';
import type { z } from 'zod';

export const DEFAULT_MAX_JSON_BYTES = 2 * 1024 * 1024; // 2 MiB
// 与 next.config.ts 的 experimental.proxyClientMaxBodySize: '11mb' 保持一致（bytes 单位为 MiB）。
export const PROXY_MAX_BODY_BYTES = 11 * 1024 * 1024;

type JsonObject = Record<string, unknown>;

type ReadJsonObjectResult =
  | { ok: true; data: JsonObject }
  | { ok: false; response: NextResponse };

export type ReadTextWithLimitResult =
  | { ok: true; text: string }
  | { ok: false; reason: 'too_large' | 'read_error' };

export type ParseJsonBodyResult<T> =
  | { ok: true; data: T }
  | { ok: false; response: NextResponse };

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeMaxBytes(maxBytes: number): number {
  return Number.isFinite(maxBytes) && maxBytes >= 0 ? maxBytes : DEFAULT_MAX_JSON_BYTES;
}

function getContentLength(request: NextRequest): number | null {
  const raw = request.headers?.get('content-length');
  if (raw === null || raw === undefined || raw.trim() === '') return null;
  const contentLength = Number(raw);
  return Number.isFinite(contentLength) && contentLength >= 0 ? contentLength : null;
}

function isContentLengthOverLimit(request: NextRequest, maxBytes: number): boolean {
  const contentLength = getContentLength(request);
  return contentLength !== null && contentLength > maxBytes;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export async function readTextWithLimit(
  request: NextRequest,
  maxBytes: number,
): Promise<ReadTextWithLimitResult> {
  const limit = normalizeMaxBytes(maxBytes);

  if (isContentLengthOverLimit(request, limit)) {
    await request.body?.cancel().catch(() => {});
    return { ok: false, reason: 'too_large' };
  }

  if (request.body) {
    const contentLength = getContentLength(request);
    const reader = request.body.getReader();
    // TextDecoder 默认去除开头的 UTF-8 BOM，并通过 stream 模式缓冲跨 chunk 的不完整多字节序列。
    const decoder = new TextDecoder('utf-8');
    let text = '';
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        totalBytes += value.byteLength;
        if (totalBytes > limit) {
          await reader.cancel().catch(() => {});
          return { ok: false, reason: 'too_large' };
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } catch {
      return { ok: false, reason: 'read_error' };
    } finally {
      reader.releaseLock();
    }

    // Next.js proxy 超过 proxyClientMaxBodySize 时会静默截断流（不报错，直接结束）：
    // 此时实际收到的字节数严格少于 Content-Length。按超限处理返回 413，避免把截断 JSON 误报为 400 Invalid JSON body。
    if (contentLength !== null && totalBytes < contentLength) {
      return { ok: false, reason: 'too_large' };
    }

    return { ok: true, text: stripBom(text) };
  }

  if (typeof request.text === 'function') {
    let raw: string;
    try {
      raw = await request.text();
    } catch {
      return { ok: false, reason: 'read_error' };
    }
    const text = stripBom(raw);
    if (Buffer.byteLength(text, 'utf8') > limit) {
      return { ok: false, reason: 'too_large' };
    }
    return { ok: true, text };
  }

  return { ok: false, reason: 'read_error' };
}

export async function readJsonObject(
  request: NextRequest,
  maxBytes: number = DEFAULT_MAX_JSON_BYTES,
): Promise<ReadJsonObjectResult> {
  const limit = normalizeMaxBytes(maxBytes);

  if (isContentLengthOverLimit(request, limit)) {
    await request.body?.cancel().catch(() => {});
    return {
      ok: false,
      response: NextResponse.json({ error: 'Request body too large' }, { status: 413 }),
    };
  }

  let body: unknown;
  if (request.body || typeof request.text === 'function') {
    const rawResult = await readTextWithLimit(request, limit);
    if (!rawResult.ok) {
      if (rawResult.reason === 'too_large') {
        return {
          ok: false,
          response: NextResponse.json({ error: 'Request body too large' }, { status: 413 }),
        };
      }
      return {
        ok: false,
        response: NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }),
      };
    }

    try {
      body = JSON.parse(rawResult.text);
    } catch {
      return {
        ok: false,
        response: NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }),
      };
    }
  } else {
    try {
      body = await request.json();
    } catch {
      return {
        ok: false,
        response: NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }),
      };
    }
  }

  if (!isJsonObject(body)) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Invalid request body' }, { status: 400 }),
    };
  }

  return { ok: true, data: body };
}

export async function parseJsonBody<T>(
  request: NextRequest,
  schema: z.ZodType<T>,
): Promise<ParseJsonBodyResult<T>> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }),
    };
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const { formatZodFieldErrors } = await import('@/lib/schemas');
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
        { status: 400 },
      ),
    };
  }

  return { ok: true, data: parsed.data };
}
