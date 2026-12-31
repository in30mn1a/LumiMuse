import { NextRequest, NextResponse } from 'next/server';
import * as crypto from 'crypto';
import { mkdir, unlink, writeFile } from 'fs/promises';
import path from 'path';
import { getDb } from '@/lib/db';
import { requireAuth } from '@/lib/route-auth';
import { importBackup } from '@/lib/character-portability/import';
import { MAX_IMPORT_BYTES, unpackAndImportBackupZip } from '@/lib/character-portability/zip';
import {
  findDroppedSillyTavernCardFields,
  normalizeCharacterCard,
} from '@/lib/character-portability/format';
import { prepareImport } from '@/lib/character-portability/prepare-import';
import { extractPngCharacterCard, isPngBuffer, PngCardError } from '@/lib/character-portability/png-card';
import { readTextWithLimit } from '@/lib/request-json';
import { t as translate, type Lang } from '@/lib/i18n';

// 导入文件体积上限：200MB（定义在 zip.ts 中并由 JSON 与 ZIP 路径共享）。
// 合法的大库备份（多角色 + 长期对话 + 记忆 + 媒体）可能接近或超过 100MB；
// 200MB 在现代服务器内存下可安全解析，同时仍能挡住明显异常的请求。
// 注意：/api/import 已从 src/proxy.ts 的 matcher 中排除，避免 11MB proxy 缓冲截断，
// 因此本路由自行承担 x-request-id、CSRF Content-Type 校验与 requireAuth 鉴权。
// PNG 角色卡沿用 /api/upload 的单文件体积上限（10MB），防止超大二进制图拖垮内存或磁盘。
const MAX_PNG_IMPORT_BYTES = 10 * 1024 * 1024;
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
  // HTML form 提交无法设置 application/json、application/zip 或 image/png，天然免疫跨站 form CSRF。
  return mimeType === 'application/json' || mimeType === 'application/zip' || mimeType === 'image/png';
}

function getContentLength(request: NextRequest): number | null {
  const raw = request.headers?.get('content-length');
  if (raw === null || raw === undefined || raw.trim() === '') return null;
  const contentLength = Number(raw);
  return Number.isFinite(contentLength) && contentLength >= 0 ? contentLength : null;
}

type ReadBufferWithLimitResult =
  | { ok: true; buffer: Buffer }
  | { ok: false; reason: 'too_large' | 'read_error' };

/** 流式读取二进制原始字节（ZIP / PNG），与 request-json 的 readTextWithLimit 同等字节上限与超限中止语义。 */
async function readBufferWithLimit(
  request: NextRequest,
  maxBytes: number,
): Promise<ReadBufferWithLimitResult> {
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

  if (typeof request.arrayBuffer === 'function') {
    try {
      const buffer = Buffer.from(await request.arrayBuffer());
      if (buffer.length > maxBytes) {
        return { ok: false, reason: 'too_large' };
      }
      return { ok: true, buffer };
    } catch {
      return { ok: false, reason: 'read_error' };
    }
  }

  return { ok: false, reason: 'read_error' };
}

function parseJsonText(buffer: Buffer): unknown {
  // TextDecoder('utf-8') 默认去除开头的 UTF-8 BOM，再兜底去一次 \uFEFF（如 UTF-16 BOM 转换后残留）
  const decoded = new TextDecoder('utf-8').decode(buffer);
  const raw = decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
  return JSON.parse(raw);
}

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

function buildDroppedFieldsWarning(droppedFields: string[], lang: Lang) {
  const labels = droppedFields.map(field => {
    const key = `import.droppedField.${field}`;
    const label = translate(key, lang);
    return label === key ? field : label;
  });
  return {
    type: 'card_fields_dropped' as const,
    droppedFields,
    message: translate('import.droppedCardFieldsWarning', lang).replace('{fields}', labels.join(lang === 'zh' ? '、' : ', ')),
  };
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
  const uiLang = searchParams.get('lang') === 'en' ? 'en' : 'zh';
  const mimeType = getRequestMimeType(request);

  if (mimeType === 'application/zip') {
    const zipResult = await readBufferWithLimit(request, MAX_IMPORT_BYTES);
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

  const declaredPng = mimeType === 'image/png';

  let payload: unknown;
  let pngBuffer: Buffer | null = null;

  if (declaredPng) {
    const rawResult = await readBufferWithLimit(request, MAX_PNG_IMPORT_BYTES);
    if (!rawResult.ok) {
      const errorMessage = rawResult.reason === 'too_large' ? '导入 PNG 文件过大（最大 10MB）' : '读取请求体失败';
      return respond(NextResponse.json({ error: errorMessage }, { status: rawResult.reason === 'too_large' ? 413 : 400 }));
    }
    if (isPngBuffer(rawResult.buffer)) {
      pngBuffer = rawResult.buffer;
      try {
        payload = extractPngCharacterCard(pngBuffer);
      } catch (error) {
        const message = error instanceof PngCardError ? error.message : '解析 PNG 角色卡失败';
        return respond(NextResponse.json({ error: message }, { status: 400 }));
      }
    } else {
      // 扩展名/Content-Type 标成 PNG 但实际是 JSON 时也按 JSON 处理（在 10MB 内安全读取）
      try {
        payload = parseJsonText(rawResult.buffer);
      } catch {
        return respond(NextResponse.json({ error: '无效的 PNG 文件头' }, { status: 400 }));
      }
    }
  } else {
    // JSON 文本导入：复用 #122 修好的 readTextWithLimit（流式字节上限、跨 chunk TextDecoder、去 UTF-8 BOM）
    const textResult = await readTextWithLimit(request, MAX_IMPORT_BYTES);
    if (!textResult.ok) {
      return respond(NextResponse.json(
        { error: textResult.reason === 'too_large' ? '导入文件过大' : '读取请求体失败' },
        { status: textResult.reason === 'too_large' ? 413 : 400 },
      ));
    }
    try {
      payload = JSON.parse(textResult.text);
    } catch {
      return respond(NextResponse.json({ error: '无效的 JSON 格式' }, { status: 400 }));
    }
  }

  const droppedFields = parts.includeCharacter ? findDroppedSillyTavernCardFields(payload) : [];
  const attachWarnings = (result: Record<string, unknown>): Record<string, unknown> => {
    if (droppedFields.length === 0) return result;
    const existing = Array.isArray(result.warnings) ? result.warnings : [];
    return {
      ...result,
      droppedCardFields: droppedFields,
      warnings: [...existing, buildDroppedFieldsWarning(droppedFields, uiLang)],
    };
  };

  if (pngBuffer && parts.includeCharacter && !targetId) {
    // 新建角色模式导入 PNG：先校验负载再落盘头像；只有角色确实不带头像地址时保存 PNG 作为头像，
    // 若落盘后导入失败必须清理孤儿文件。
    const prepared = prepareImport(payload, parts, targetId);
    if (!prepared.ok) {
      return respond(NextResponse.json(prepared.details, { status: 400 }));
    }
    const normalized = normalizeCharacterCard(payload);
    let savedAvatar: { url: string; filepath: string } | null = null;
    let effectivePayload = payload;
    if (normalized && !normalized.avatar_url && payload && typeof payload === 'object' && !Array.isArray(payload)) {
      savedAvatar = await persistPngAvatar(pngBuffer);
      effectivePayload = attachDefaultAvatarToPayload(payload as Record<string, unknown>, savedAvatar.url);
    }
    const result = importBackup(getDb, effectivePayload, parts, targetId);
    if (result.ok) return respond(NextResponse.json(attachWarnings(result as unknown as Record<string, unknown>)));
    if (savedAvatar) {
      await unlink(savedAvatar.filepath).catch(() => {});
    }
    return respond(NextResponse.json(result.details, { status: result.missingTarget ? 404 : 400 }));
  }

  const result = importBackup(getDb, payload, parts, targetId);
  if (result.ok) {
    if (pngBuffer && parts.includeCharacter && result.characterDraft) {
      // 导入到已有角色：卡内未指定有效头像 URL（如 'none' / './avatar.png' 占位符）时，把 PNG 图本身作为草稿头像。
      if (!result.characterDraft.avatar_url) {
        const savedAvatar = await persistPngAvatar(pngBuffer);
        result.characterDraft.avatar_url = savedAvatar.url;
      }
    }
    return respond(NextResponse.json(attachWarnings(result as unknown as Record<string, unknown>)));
  }
  return respond(NextResponse.json(result.details, { status: result.missingTarget ? 404 : 400 }));
}
