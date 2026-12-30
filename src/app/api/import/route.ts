import { NextRequest, NextResponse } from 'next/server';
import * as crypto from 'crypto';
import { mkdir, unlink, writeFile } from 'fs/promises';
import path from 'path';
import { getDb } from '@/lib/db';
import { requireAuth } from '@/lib/route-auth';
import { importBackup } from '@/lib/character-portability/import';
import { normalizeCharacterCard } from '@/lib/character-portability/format';
import { prepareImport } from '@/lib/character-portability/prepare-import';
import { extractPngCharacterCard, isPngBuffer, PngCardError } from '@/lib/character-portability/png-card';

// 导入文件体积上限：200MB。
// 合法的大库备份（多角色 + 长期对话 + 记忆）可能接近或超过 100MB；
// 200MB 在现代服务器内存下可安全解析，同时仍能挡住明显异常的请求。
const MAX_IMPORT_BYTES = 200 * 1024 * 1024;
// PNG 角色卡沿用 /api/upload 的单文件体积上限（10MB），防止超大二进制图拖垮内存或磁盘。
const MAX_PNG_IMPORT_BYTES = 10 * 1024 * 1024;

async function persistPngAvatar(buffer: Buffer): Promise<{ url: string; filepath: string }> {
  const filename = `${crypto.randomUUID()}.png`;
  const avatarsDir = path.join(/* turbopackIgnore: true */ process.cwd(), 'public', 'avatars');
  const filepath = path.join(/* turbopackIgnore: true */ avatarsDir, filename);
  await mkdir(avatarsDir, { recursive: true });
  await writeFile(filepath, buffer);
  return { url: `/api/files/avatars/${filename}`, filepath };
}

function attachDefaultAvatarToPayload(payload: Record<string, unknown>, avatarUrl: string): Record<string, unknown> {
  if (payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) {
    return {
      ...payload,
      data: { ...(payload.data as Record<string, unknown>), avatar_url: avatarUrl },
    };
  }
  if (payload.character && typeof payload.character === 'object' && !Array.isArray(payload.character)) {
    return {
      ...payload,
      character: { ...(payload.character as Record<string, unknown>), avatar_url: avatarUrl },
    };
  }
  return { ...payload, avatar_url: avatarUrl };
}

export async function POST(request: NextRequest) {
  const unauthorized = await requireAuth(request);
  if (unauthorized) return unauthorized;

  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  const declaredPng = contentType.startsWith('image/png');

  // 提前用 Content-Length 拒绝超大请求，避免先把整个 body 读进内存才发现超限。
  // 注：恶意 client 可能伪造 / 省略 Content-Length，因此这只是第一道闸门。
  const contentLength = Number(request.headers.get('content-length') || '0');
  if (contentLength > (declaredPng ? MAX_PNG_IMPORT_BYTES : MAX_IMPORT_BYTES)) {
    return NextResponse.json({ error: '导入文件过大' }, { status: 413 });
  }

  let buffer: Buffer;
  try {
    if (typeof request.arrayBuffer === 'function') {
      buffer = Buffer.from(await request.arrayBuffer());
    } else {
      buffer = Buffer.from(await request.text(), 'utf8');
    }
  } catch {
    return NextResponse.json({ error: '读取请求体失败' }, { status: 400 });
  }

  // 二次校验：即使缺失 Content-Length，也要在解析前拦截超大 body。
  if (buffer.length > MAX_IMPORT_BYTES) {
    return NextResponse.json({ error: '导入文件过大' }, { status: 413 });
  }

  const detectedPng = isPngBuffer(buffer);
  const isPng = declaredPng || detectedPng;

  let payload: unknown;
  if (isPng) {
    if (!detectedPng) {
      return NextResponse.json({ error: '无效的 PNG 文件头' }, { status: 400 });
    }
    if (buffer.length > MAX_PNG_IMPORT_BYTES) {
      return NextResponse.json({ error: '导入 PNG 文件过大（最大 10MB）' }, { status: 413 });
    }
    try {
      payload = extractPngCharacterCard(buffer);
    } catch (error) {
      const message = error instanceof PngCardError ? error.message : '解析 PNG 角色卡失败';
      return NextResponse.json({ error: message }, { status: 400 });
    }
  } else {
    const raw = buffer.toString('utf8');
    try {
      payload = JSON.parse(raw);
    } catch {
      return NextResponse.json({ error: '无效的 JSON 格式' }, { status: 400 });
    }
  }

  const { searchParams } = request.nextUrl;
  const parts = {
    includeCharacter: searchParams.get('include_character') !== '0',
    includeMemories: searchParams.get('include_memories') !== '0',
    includeConversations: searchParams.get('include_conversations') !== '0',
    includeProfiles: searchParams.get('include_profiles') !== '0',
    includeEmbeddings: searchParams.get('include_embeddings') === '1',
  };
  const targetId = searchParams.get('target_character_id')?.trim() || '';

  if (isPng && parts.includeCharacter && !targetId) {
    // 非草稿模式导入 PNG 时，先校验负载，再持久化头像，避免非法卡留下孤儿头像文件。
    const prepared = prepareImport(payload, parts, targetId);
    if (!prepared.ok) {
      return NextResponse.json(prepared.details, { status: 400 });
    }
    const normalized = normalizeCharacterCard(payload);
    let savedAvatar: { url: string; filepath: string } | null = null;
    let effectivePayload = payload;
    if (normalized && !normalized.avatar_url && payload && typeof payload === 'object' && !Array.isArray(payload)) {
      savedAvatar = await persistPngAvatar(buffer);
      effectivePayload = attachDefaultAvatarToPayload(payload as Record<string, unknown>, savedAvatar.url);
    }
    const result = importBackup(getDb, effectivePayload, parts, targetId);
    if (result.ok) return NextResponse.json(result);
    if (savedAvatar) {
      await unlink(savedAvatar.filepath).catch(() => {});
    }
    return NextResponse.json(result.details, { status: result.missingTarget ? 404 : 400 });
  }

  const result = importBackup(getDb, payload, parts, targetId);
  if (result.ok) {
    if (isPng && parts.includeCharacter && result.characterDraft && !result.characterDraft.avatar_url) {
      const savedAvatar = await persistPngAvatar(buffer);
      result.characterDraft.avatar_url = savedAvatar.url;
    }
    return NextResponse.json(result);
  }
  return NextResponse.json(result.details, { status: result.missingTarget ? 404 : 400 });
}
