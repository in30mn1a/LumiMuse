import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import {
  exportBackup,
  exportSillyTavernCardJson,
  exportSillyTavernCardPng,
} from '@/lib/character-portability/export';
import { requireAuth } from '@/lib/route-auth';

export async function GET(request: NextRequest) {
  const unauthorized = await requireAuth(request);
  if (unauthorized) return unauthorized;

  const { searchParams } = request.nextUrl;
  // 缺省 type 视为 all；显式传了未知 type 时必须 Fail-Fast，禁止静默扩大导出范围。
  const type = searchParams.get('type') || 'all';
  const id = searchParams.get('id');
  const format = searchParams.get('format') || 'backup';

  if (type !== 'all' && type !== 'character') {
    return NextResponse.json(
      { error: 'Invalid type. Expected "all" or "character".' },
      { status: 400 },
    );
  }

  if (format !== 'backup' && format !== 'st_json' && format !== 'st_png') {
    return NextResponse.json(
      { error: 'Invalid format. Expected "backup", "st_json", or "st_png".' },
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
  };
  const payload = exportBackup(getDb(), type === 'character' && id ? { id } : 'all', parts);
  if (!payload) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const labels = [
    parts.includeCharacter && 'chars',
    parts.includeMemories && 'mems',
    parts.includeConversations && 'convs',
    parts.includeProfiles && 'profiles',
    parts.includeMemories && parts.includeEmbeddings && 'embeds',
  ].filter(Boolean).join('-');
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
