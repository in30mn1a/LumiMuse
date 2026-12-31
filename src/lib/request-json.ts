import { NextRequest, NextResponse } from 'next/server';

export const DEFAULT_MAX_JSON_BYTES = 2 * 1024 * 1024; // 2 MiB

type JsonObject = Record<string, unknown>;

type ReadJsonObjectResult =
  | { ok: true; data: JsonObject }
  | { ok: false; response: NextResponse };

export type ReadTextWithLimitResult =
  | { ok: true; text: string }
  | { ok: false; reason: 'too_large' | 'read_error' };

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeMaxBytes(maxBytes: number): number {
  return Number.isFinite(maxBytes) && maxBytes >= 0 ? maxBytes : DEFAULT_MAX_JSON_BYTES;
}

function isContentLengthOverLimit(request: NextRequest, maxBytes: number): boolean {
  const raw = request.headers?.get('content-length');
  if (raw === null || raw === undefined || raw.trim() === '') return false;
  const contentLength = Number(raw);
  return Number.isFinite(contentLength) && contentLength > maxBytes;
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
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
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
        chunks.push(value);
      }
    } catch {
      return { ok: false, reason: 'read_error' };
    } finally {
      reader.releaseLock();
    }

    return { ok: true, text: Buffer.concat(chunks, totalBytes).toString('utf8') };
  }

  if (typeof request.text === 'function') {
    let raw: string;
    try {
      raw = await request.text();
    } catch {
      return { ok: false, reason: 'read_error' };
    }
    if (Buffer.byteLength(raw, 'utf8') > limit) {
      return { ok: false, reason: 'too_large' };
    }
    return { ok: true, text: raw };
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
  if (request.body) {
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
