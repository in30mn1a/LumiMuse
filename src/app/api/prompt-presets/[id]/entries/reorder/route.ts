import { NextRequest, NextResponse } from 'next/server';
import { getPreset, reorderEntries } from '@/lib/prompt-presets';
import { readJsonObject } from '@/lib/request-json';
import { formatZodFieldErrors, promptPresetEntriesReorderSchema } from '@/lib/schemas';
import { estimateTokens } from '@/lib/token-counter';

/** PUT /api/prompt-presets/[id]/entries/reorder — 批量原子更新预设条目排序 */
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const preset = getPreset(id);
  if (!preset) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const body = await readJsonObject(request);
  if (!body.ok) return body.response;

  const parsed = promptPresetEntriesReorderSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  const reordered = reorderEntries(id, parsed.data.ids);
  if (!reordered) {
    return NextResponse.json(
      { error: 'ids must be unique entry IDs belonging to this preset' },
      { status: 400 },
    );
  }

  const entries = reordered.map(entry => ({
    ...entry,
    token_count: estimateTokens(entry.content),
  }));
  const total_enabled_tokens = entries.reduce(
    (sum, entry) => sum + (entry.enabled ? entry.token_count : 0),
    0,
  );

  return NextResponse.json({ ok: true, entries, total_enabled_tokens });
}
