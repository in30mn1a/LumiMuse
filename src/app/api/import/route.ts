import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { requireAuth } from '@/lib/route-auth';
import { readTextWithLimit } from '@/lib/request-json';
import { importBackup } from '@/lib/character-portability/import';

// 导入文件体积上限：200MB。
// 合法的大库备份（多角色 + 长期对话 + 记忆）可能接近或超过 100MB；
// 200MB 在现代服务器内存下可安全解析，同时仍能挡住明显异常的请求。
// 注意：/api/import 已从 src/proxy.ts 的 matcher 中排除，避免 11MB proxy 缓冲截断，
// 因此本路由自行承担 x-request-id、CSRF Content-Type 校验与 requireAuth 鉴权。
const MAX_IMPORT_BYTES = 200 * 1024 * 1024;
const REQUEST_ID_HEADER = 'x-request-id';

function resolveRequestId(request: NextRequest): string {
  const incoming = request.headers?.get(REQUEST_ID_HEADER)?.trim();
  return incoming && /^[A-Za-z0-9._-]{1,128}$/.test(incoming) ? incoming : crypto.randomUUID();
}

function attachRequestId(response: NextResponse, requestId: string): NextResponse {
  response.headers?.set(REQUEST_ID_HEADER, requestId);
  return response;
}

function isJsonContentType(request: NextRequest): boolean {
  const contentType = (request.headers?.get('content-type') || '').toLowerCase();
  const mimeType = contentType.split(';', 1)[0].trim();
  return mimeType === 'application/json';
}

export async function POST(request: NextRequest) {
  const requestId = resolveRequestId(request);
  const respond = (response: NextResponse) => attachRequestId(response, requestId);

  // 与 src/proxy.ts 保持一致：仅在启用访问密码时执行 CSRF 校验，且先于鉴权返回 415。
  if (process.env.ACCESS_PASSWORD && !isJsonContentType(request)) {
    return respond(NextResponse.json({ error: '请求 Content-Type 不被允许' }, { status: 415 }));
  }

  const unauthorized = await requireAuth(request);
  if (unauthorized) return respond(unauthorized);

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

  const { searchParams } = request.nextUrl;
  const result = importBackup(getDb, payload, {
    includeCharacter: searchParams.get('include_character') !== '0',
    includeMemories: searchParams.get('include_memories') !== '0',
    includeConversations: searchParams.get('include_conversations') !== '0',
    includeProfiles: searchParams.get('include_profiles') !== '0',
    includeEmbeddings: searchParams.get('include_embeddings') === '1',
  }, searchParams.get('target_character_id')?.trim());

  if (result.ok) return respond(NextResponse.json(result));
  return respond(NextResponse.json(result.details, { status: result.missingTarget ? 404 : 400 }));
}
