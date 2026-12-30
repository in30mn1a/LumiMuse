import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { exportBackup } from '@/lib/character-portability/export';
import { createBackupZip } from '@/lib/character-portability/zip-export';
import { requireAuth } from '@/lib/route-auth';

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

  if (format !== 'zip' && format !== 'json') {
    return NextResponse.json(
      { error: 'Invalid format. Expected "zip" or "json".' },
      { status: 400 },
    );
  }

  if (type === 'character' && !id) {
    return NextResponse.json(
      { error: 'Missing id. Character export requires type=character&id=...' },
      { status: 400 },
    );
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
    format === 'zip' && includeMedia && 'media',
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
