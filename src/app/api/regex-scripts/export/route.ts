import { NextRequest, NextResponse } from 'next/server';
import { exportSillyTavernRegexScripts } from '@/lib/regex-scripts-store';
import { regexScriptScopeSchema } from '@/lib/schemas';

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const scopeParsed = regexScriptScopeSchema.safeParse(searchParams.get('scope'));
  if (!scopeParsed.success) {
    return NextResponse.json({ error: 'Invalid scope parameter' }, { status: 400 });
  }
  const targetId = searchParams.get('targetId');
  if (scopeParsed.data !== 'global' && (!targetId || !targetId.trim())) {
    return NextResponse.json({ error: 'targetId is required for character and preset scopes' }, { status: 400 });
  }
  const rawIds = searchParams.get('ids');
  const ids = rawIds
    ? rawIds.split(',').map(s => s.trim()).filter(Boolean)
    : undefined;

  try {
    const exported = exportSillyTavernRegexScripts({
      scope: scopeParsed.data,
      targetId: scopeParsed.data === 'global' ? null : targetId,
      ids,
    });
    return NextResponse.json(exported, {
      headers: {
        'Content-Disposition': `attachment; filename="regex-scripts-${scopeParsed.data}.json"`,
      },
    });
  } catch (err) {
    console.error('[api/regex-scripts/export] GET failed', err);
    return NextResponse.json({ error: 'Failed to export regex scripts' }, { status: 500 });
  }
}
