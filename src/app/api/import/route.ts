import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { requireAuth } from '@/lib/route-auth';
import { readTextWithLimit } from '@/lib/request-json';
import { importBackup } from '@/lib/character-portability/import';
import { MAX_IMPORT_BYTES, unpackAndImportBackupZip } from '@/lib/character-portability/zip';

// 导入文件体积上限：200MB（定义在 zip.ts 中并由 JSON 与 ZIP 路径共享）。
// 合法的大库备份（多角色 + 长期对话 + 记忆 + 媒体）可能接近或超过 100MB；
// 200MB 在现代服务器内存下可安全解析，同时仍能挡住明显异常的请求。
// 注意：/api/import 已从 src/proxy.ts 的 matcher 中排除，避免 11MB proxy 缓冲截断，
// 因此本路由自行承担 x-request-id、CSRF Content-Type 校验与 requireAuth 鉴权。
const REQUEST_ID_HEADER = 'x-request-id';

function resolveRequestId(request: NextRequest): string {
  const incoming = request.headers?.get(REQUEST_ID_HEADER)?.trim();
  return incoming && /^[A-Za-z0-9._-]{1,128}$/.test(incoming) ? incoming : crypto.randomUUID();
}

function attachRequestId(response: NextResponse, requestId: string): NextResponse {
  response.headers?.set(REQUEST_ID_HEADER, requestId);
  return response;
}

function getRequestMimeType(request: NextRequest): string {
  const contentType = (request.headers?.get('content-type') || '').toLowerCase();
  return contentType.split(';', 1)[0].trim();
}

function isAllowedImportContentType(request: NextRequest): boolean {
  const mimeType = getRequestMimeType(request);
  return mimeType === 'application/json' || mimeType === 'application/zip';
}

function getContentLength(request: NextRequest): number | null {
  const raw = request.headers?.get('content-length');
  if (raw === null || raw === undefined || raw.trim() === '') return null;
  const contentLength = Number(raw);
  return Number.isFinite(contentLength) && contentLength >= 0 ? contentLength : null;
}

async function readBytesWithLimit(
  request: NextRequest,
  maxBytes: number,
): Promise<{ ok: true; buffer: Buffer } | { ok: false; reason: 'too_large' | 'read_error' }> {
  const contentLength = getContentLength(request);
  if (contentLength !== null && contentLength > maxBytes) {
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
        if (totalBytes > maxBytes) {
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

    if (contentLength !== null && totalBytes < contentLength) {
      return { ok: false, reason: 'too_large' };
    }

    return { ok: true, buffer: Buffer.concat(chunks, totalBytes) };
  }

  try {
    const buffer = Buffer.from(await request.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      return { ok: false, reason: 'too_large' };
    }
    return { ok: true, buffer };
  } catch {
    return { ok: false, reason: 'read_error' };
  }
}

export async function POST(request: NextRequest) {
  const requestId = resolveRequestId(request);
  const respond = (response: NextResponse) => attachRequestId(response, requestId);

  // 与 src/proxy.ts 保持一致：仅在启用访问密码时执行 CSRF 校验，且先于鉴权返回 415。
  if (process.env.ACCESS_PASSWORD && !isAllowedImportContentType(request)) {
    return respond(NextResponse.json({ error: '请求 Content-Type 不被允许' }, { status: 415 }));
  }

  const unauthorized = await requireAuth(request);
  if (unauthorized) return respond(unauthorized);

  const { searchParams } = request.nextUrl;
  const parts = {
    includeCharacter: searchParams.get('include_character') !== '0',
    includeMemories: searchParams.get('include_memories') !== '0',
    includeConversations: searchParams.get('include_conversations') !== '0',
    includeProfiles: searchParams.get('include_profiles') !== '0',
    includeEmbeddings: searchParams.get('include_embeddings') === '1',
    includeSettings: searchParams.get('include_settings') === '1',
  };
  const targetId = searchParams.get('target_character_id')?.trim() || '';

  if (getRequestMimeType(request) === 'application/zip') {
    const zipResult = await readBytesWithLimit(request, MAX_IMPORT_BYTES);
    if (!zipResult.ok) {
      if (zipResult.reason === 'too_large') {
        return respond(NextResponse.json({ error: '导入文件过大' }, { status: 413 }));
      }
      return respond(NextResponse.json({ error: '读取请求体失败' }, { status: 400 }));
    }

    const result = await unpackAndImportBackupZip(zipResult.buffer, getDb, parts, targetId);
    if (result.ok) return respond(NextResponse.json(result));
    return respond(NextResponse.json(result.details, { status: result.status }));
  }

  // 先检查 Content-Length 快速拒绝，再通过流式字节计数读取请求体，
  // 即使客户端使用 Transfer-Encoding: chunked 省略 Content-Length 也会在超限时立即中止。
  const rawResult = await readTextWithLimit(request, MAX_IMPORT_BYTES);
  if (!rawResult.ok) {
    if (rawResult.reason === 'too_large') {
      return respond(NextResponse.json({ error: '导入文件过大' }, { status: 413 }));
    }
    return respond(NextResponse.json({ error: '读取请求体失败' }, { status: 400 }));
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawResult.text);
  } catch {
    return respond(NextResponse.json({ error: '无效的 JSON 格式' }, { status: 400 }));
  }

  const result = importBackup(getDb, payload, parts, targetId);

  if (result.ok) return respond(NextResponse.json(result));
  return respond(NextResponse.json(result.details, { status: result.missingTarget ? 404 : 400 }));
}
