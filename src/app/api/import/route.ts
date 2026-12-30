import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { requireAuth } from '@/lib/route-auth';
import { importBackup } from '@/lib/character-portability/import';
import { MAX_IMPORT_BYTES, unpackAndImportBackupZip } from '@/lib/character-portability/zip';

export async function POST(request: NextRequest) {
  const unauthorized = await requireAuth(request);
  if (unauthorized) return unauthorized;

  // 提前用 Content-Length 拒绝超大请求，避免先把整个 body 读进内存才发现超限。
  // 注：恶意 client 可能伪造 / 省略 Content-Length，因此这只是第一道闸门。
  const contentLength = Number(request.headers.get('content-length') || '0');
  if (contentLength > MAX_IMPORT_BYTES) {
    return NextResponse.json({ error: '导入文件过大' }, { status: 413 });
  }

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

  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  if (contentType.startsWith('application/zip')) {
    let zipBuffer: Buffer;
    try {
      zipBuffer = Buffer.from(await request.arrayBuffer());
    } catch {
      return NextResponse.json({ error: '读取请求体失败' }, { status: 400 });
    }

    if (zipBuffer.byteLength > MAX_IMPORT_BYTES) {
      return NextResponse.json({ error: '导入文件过大' }, { status: 413 });
    }

    const result = await unpackAndImportBackupZip(zipBuffer, getDb, parts, targetId);
    if (result.ok) return NextResponse.json(result);
    return NextResponse.json(result.details, { status: result.status });
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return NextResponse.json({ error: '读取请求体失败' }, { status: 400 });
  }

  // 二次校验：即使缺失 Content-Length，也要在解析 JSON 前拦截超大 body。
  if (Buffer.byteLength(raw, 'utf8') > MAX_IMPORT_BYTES) {
    return NextResponse.json({ error: '导入文件过大' }, { status: 413 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: '无效的 JSON 格式' }, { status: 400 });
  }

  const result = importBackup(getDb, payload, parts, targetId);

  if (result.ok) return NextResponse.json(result);
  return NextResponse.json(result.details, { status: result.missingTarget ? 404 : 400 });
}
