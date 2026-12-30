import { NextRequest, NextResponse } from 'next/server';
import { deleteLorebookEntry, getLorebookEntry, updateLorebookEntry } from '@/lib/lorebooks';
import { readJsonObject } from '@/lib/request-json';
import { formatZodFieldErrors, lorebookEntryUpdateSchema } from '@/lib/schemas';

/** GET /api/lorebooks/[id]/entries/[entryId] */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string; entryId: string }> },
) {
  const { id, entryId } = await params;
  const entry = getLorebookEntry(entryId);
  if (!entry || entry.lorebook_id !== id) {
    return NextResponse.json({ error: 'Entry not found' }, { status: 404 });
  }
  return NextResponse.json(entry);
}

/** PATCH /api/lorebooks/[id]/entries/[entryId] */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; entryId: string }> },
) {
  const { id, entryId } = await params;
  const existing = getLorebookEntry(entryId);
  if (!existing || existing.lorebook_id !== id) {
    return NextResponse.json({ error: 'Entry not found' }, { status: 404 });
  }
  const json = await readJsonObject(request);
  if (!json.ok) return json.response;
  const parsed = lorebookEntryUpdateSchema.safeParse(json.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }
  try {
    const updated = updateLorebookEntry(entryId, parsed.data);
    return NextResponse.json(updated);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to update entry';
    if (message.startsWith('Invalid or unsafe regex')) {
      return NextResponse.json({ error: message }, { status: 400 });
    }
    console.error('[api/lorebooks/[id]/entries/[entryId]] PATCH failed', err);
    return NextResponse.json({ error: 'Failed to update entry' }, { status: 500 });
  }
}

/** DELETE /api/lorebooks/[id]/entries/[entryId] */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string; entryId: string }> },
) {
  const { id, entryId } = await params;
  const existing = getLorebookEntry(entryId);
  if (!existing || existing.lorebook_id !== id) {
    return NextResponse.json({ error: 'Entry not found' }, { status: 404 });
  }
  deleteLorebookEntry(entryId);
  return NextResponse.json({ ok: true });
}
