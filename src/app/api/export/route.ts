import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import {
  exportBackup,
  exportSillyTavernCardJson,
  exportSillyTavernCardPng,
} from '@/lib/character-portability/export';
import { createBackupZip } from '@/lib/character-portability/zip-export';
import { requireAuth } from '@/lib/route-auth';
import { readJsonValue } from '@/lib/request-json';
import { isPngBuffer, parsePngChunks, PngCardError } from '@/lib/character-portability/png-card';

export async function GET(request: NextRequest) {
  const unauthorized = await requireAuth(request);
  if (unauthorized) return unauthorized;

  const { searchParams } = request.nextUrl;
  // 缺省 type 视为 all；显式传了未知 type 时必须 Fail-Fast，禁止静默扩大导出范围。
  const type = searchParams.get('type') || 'all';
  const id = searchParams.get('id');
  const format = searchParams.get('format') || 'zip';

  if (type !== 'all' && type !== 'character') {
    return NextResponse.json(
      { error: 'Invalid type. Expected "all" or "character".' },
      { status: 400 },
    );
  }

  if (
    format !== 'zip'
    && format !== 'backup'
    && format !== 'json'
    && format !== 'st_json'
    && format !== 'st_png'
  ) {
    return NextResponse.json(
      { error: 'Invalid format. Expected "zip", "backup", "json", "st_json", or "st_png".' },
      { status: 400 },
    );
  }

  if (type === 'character' && !id) {
    return NextResponse.json(
      { error: 'Missing id. Character export requires type=character&id=...' },
      { status: 400 },
    );
  }

  if (format === 'st_json' || format === 'st_png') {
    if (type !== 'character' || !id) {
      return NextResponse.json(
        { error: 'SillyTavern card export requires type=character&id=...' },
        { status: 400 },
      );
    }

    if (format === 'st_json') {
      const exported = exportSillyTavernCardJson(getDb(), id);
      if (!exported) return NextResponse.json({ error: 'Not found' }, { status: 404 });
      return new Response(JSON.stringify(exported.card, null, 2), {
        headers: {
          'Content-Type': 'application/json',
          'Content-Disposition': `attachment; filename="${exported.filename}"`,
        },
      });
    }

    const exported = await exportSillyTavernCardPng(getDb(), id);
    if (!exported) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    if (exported.status === 'non_png_avatar') {
      return NextResponse.json({
        error: '角色头像不是 PNG 格式，请在导出对话框中将头像转换为 PNG 后再下载',
        code: 'non_png_avatar',
      }, { status: 409 });
    }
    return new Response(new Uint8Array(exported.buffer), {
      headers: {
        'Content-Type': 'image/png',
        'Content-Disposition': `attachment; filename="${exported.filename}"`,
        'X-LumiMuse-Avatar-Fallback': exported.usedFallback ? '1' : '0',
      },
    });
  }

  const parts = {
    includeCharacter: searchParams.get('include_characters') !== '0',
    includeMemories: searchParams.get('include_memories') !== '0',
    includeConversations: searchParams.get('include_conversations') !== '0',
    includeProfiles: searchParams.get('include_profiles') !== '0',
    includeEmbeddings: searchParams.get('include_embeddings') === '1',
    includeSettings: searchParams.get('include_settings') === '1',
  };
  const includeMedia = searchParams.get('include_media') !== '0';
  const scope = type === 'character' && id ? { id } : 'all' as const;

  const labels = [
    parts.includeCharacter && 'chars',
    parts.includeMemories && 'mems',
    parts.includeConversations && 'convs',
    parts.includeProfiles && 'profiles',
    parts.includeMemories && parts.includeEmbeddings && 'embeds',
    (format === 'zip' || format === 'backup') && includeMedia && 'media',
    type === 'all' && parts.includeSettings && 'settings',
  ].filter(Boolean).join('-');

  if (format === 'json') {
    const payload = exportBackup(getDb(), scope, parts);
    if (!payload) return NextResponse.json({ error: 'Not found' }, { status: 404 });

    const filename = type === 'character'
      ? `lumimuse-character-${id}.json`
      : `lumimuse-${labels}-${payload.exported_at.slice(0, 10)}.json`;

    return new Response(JSON.stringify(payload), {
      headers: {
        'Content-Type': 'application/json',
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    });
  }

  const archived = await createBackupZip(getDb(), scope, parts, { includeMedia });
  if (!archived) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const filename = type === 'character'
    ? `lumimuse-character-${id}.zip`
    : `lumimuse-${labels}-${archived.exportedAt.slice(0, 10)}.zip`;

  return new Response(new Uint8Array(archived.buffer), {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
}

const MAX_CARRIER_PNG_BYTES = 25 * 1024 * 1024;

/**
 * 浏览器端将非 PNG 头像转成 PNG 后，携带转换结果下载角色卡，避免服务端悄悄退回占位图。
 */
export async function POST(request: NextRequest) {
  const unauthorized = await requireAuth(request);
  if (unauthorized) return unauthorized;

  const { searchParams } = request.nextUrl;
  const id = searchParams.get('id');
  const format = searchParams.get('format') || 'st_png';
  if (format !== 'st_png' || !id) {
    return NextResponse.json({ error: 'POST export requires format=st_png&id=...' }, { status: 400 });
  }

  const parsed = await readJsonValue(request, MAX_CARRIER_PNG_BYTES * 2);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value && typeof parsed.value === 'object'
    ? parsed.value as { avatar_png_base64?: unknown }
    : {};
  if (typeof body.avatar_png_base64 !== 'string' || !body.avatar_png_base64.trim()) {
    return NextResponse.json({ error: '缺少转换后的 PNG 头像数据（avatar_png_base64）' }, { status: 400 });
  }

  let carrierPng: Buffer;
  try {
    carrierPng = Buffer.from(body.avatar_png_base64, 'base64');
    if (!isPngBuffer(carrierPng) || carrierPng.length > MAX_CARRIER_PNG_BYTES) {
      throw new PngCardError('转换后的头像不是有效的 PNG 或超出大小上限');
    }
    parsePngChunks(carrierPng);
  } catch (error) {
    const message = error instanceof PngCardError ? error.message : '无效的 PNG 头像数据';
    return NextResponse.json({ error: message }, { status: 400 });
  }

  try {
    const exported = await exportSillyTavernCardPng(getDb(), id, { carrierPng });
    if (!exported) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    if (exported.status !== 'ok') {
      return NextResponse.json({ error: '无法生成 PNG 角色卡' }, { status: 400 });
    }
    return new Response(new Uint8Array(exported.buffer), {
      headers: {
        'Content-Type': 'image/png',
        'Content-Disposition': `attachment; filename="${exported.filename}"`,
        'X-LumiMuse-Avatar-Fallback': exported.usedFallback ? '1' : '0',
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '生成 PNG 角色卡失败';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
