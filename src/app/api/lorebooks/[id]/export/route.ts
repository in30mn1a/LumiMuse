import { NextRequest, NextResponse } from 'next/server';
import { exportSillyTavernWorldInfo } from '@/lib/lorebook-portability';

/** GET /api/lorebooks/[id]/export — 导出为 SillyTavern World Info JSON */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const exported = exportSillyTavernWorldInfo(id);
  if (!exported) {
    return NextResponse.json({ error: 'Lorebook not found' }, { status: 404 });
  }
  const safeName = (exported.name || 'lorebook').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80);
  return new NextResponse(JSON.stringify(exported, null, 2), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${encodeURIComponent(safeName)}.worldinfo.json"`,
    },
  });
}
