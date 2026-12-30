import { NextRequest, NextResponse } from 'next/server';
import { createLorebookEntry, getLorebook, listLorebookEntries } from '@/lib/lorebooks';
import { readJsonObject } from '@/lib/request-json';
import { formatZodFieldErrors, lorebookEntryCreateSchema } from '@/lib/schemas';

/** GET /api/lorebooks/[id]/entries */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!getLorebook(id)) {
    return NextResponse.json({ error: 'Lorebook not found' }, { status: 404 });
  }
  const entries = listLorebookEntries(id);
  return NextResponse.json({ entries });
}

/** POST /api/lorebooks/[id]/entries */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!getLorebook(id)) {
    return NextResponse.json({ error: 'Lorebook not found' }, { status: 404 });
  }
  const json = await readJsonObject(request);
  if (!json.ok) return json.response;
  const parsed = lorebookEntryCreateSchema.safeParse(json.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }
  try {
    const entry = createLorebookEntry(id, parsed.data);
    return NextResponse.json(entry, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to create entry';
    if (message.startsWith('Invalid or unsafe regex')) {
      return NextResponse.json({ error: message }, { status: 400 });
    }
    console.error('[api/lorebooks/[id]/entries] POST failed', err);
    return NextResponse.json({ error: 'Failed to create entry' }, { status: 500 });
  }
}
