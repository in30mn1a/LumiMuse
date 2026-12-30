import { NextRequest, NextResponse } from 'next/server';
import { deleteLorebook, getLorebook, listLorebookEntries, updateLorebook } from '@/lib/lorebooks';
import { readJsonObject } from '@/lib/request-json';
import { formatZodFieldErrors, lorebookUpdateSchema } from '@/lib/schemas';

/** GET /api/lorebooks/[id] */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const lorebook = getLorebook(id);
  if (!lorebook) return NextResponse.json({ error: 'Lorebook not found' }, { status: 404 });
  const entries = listLorebookEntries(id);
  return NextResponse.json({
    lorebook,
    entries,
    character_ids: lorebook.character_ids,
  });
}

/** PATCH /api/lorebooks/[id] */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const json = await readJsonObject(request);
  if (!json.ok) return json.response;
  const parsed = lorebookUpdateSchema.safeParse(json.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }
  try {
    const updated = updateLorebook(id, parsed.data);
    if (!updated) return NextResponse.json({ error: 'Lorebook not found' }, { status: 404 });
    return NextResponse.json({
      lorebook: updated,
      character_ids: updated.character_ids,
    });
  } catch (err) {
    console.error('[api/lorebooks/[id]] PATCH failed', err);
    return NextResponse.json({ error: 'Failed to update lorebook' }, { status: 500 });
  }
}

/** DELETE /api/lorebooks/[id] */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const deleted = deleteLorebook(id);
    if (!deleted) return NextResponse.json({ error: 'Lorebook not found' }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error('[api/lorebooks/[id]] DELETE failed', err);
    return NextResponse.json({ error: 'Failed to delete lorebook' }, { status: 500 });
  }
}
