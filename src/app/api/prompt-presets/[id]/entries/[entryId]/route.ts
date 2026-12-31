import { NextRequest, NextResponse } from 'next/server';
import { deleteEntry, getEntry, upsertEntry } from '@/lib/prompt-presets';
import { promptPresetEntryUpsertSchema } from '@/lib/schemas';
import { MEDIUM_JSON_MAX_BYTES, parseJsonBody } from '@/lib/request-json';
import { estimateTokens } from '@/lib/token-counter';

/** GET /api/prompt-presets/[id]/entries/[entryId] */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string; entryId: string }> },
) {
  const { id, entryId } = await params;
  const entry = getEntry(entryId);
  if (!entry || entry.preset_id !== id) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  return NextResponse.json({ ...entry, token_count: estimateTokens(entry.content) });
}

/** PATCH /api/prompt-presets/[id]/entries/[entryId] — 局部更新 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; entryId: string }> },
) {
  const { id, entryId } = await params;
  const existing = getEntry(entryId);
  if (!existing || existing.preset_id !== id) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  // PATCH 允许部分字段：对 upsertSchema 做 partial
  const parsed = await parseJsonBody(request, promptPresetEntryUpsertSchema.partial(), { maxBytes: MEDIUM_JSON_MAX_BYTES });
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  const updated = upsertEntry({
    id: entryId,
    preset_id: existing.preset_id,
    name: body.name ?? existing.name,
    role: body.role ?? existing.role,
    content: body.content,
    is_marker: body.is_marker,
    marker_key: body.marker_key !== undefined ? body.marker_key : existing.marker_key,
    is_system_prompt: body.is_system_prompt,
    injection_position: body.injection_position,
    injection_depth: body.injection_depth,
    injection_order: body.injection_order,
    forbid_overrides: body.forbid_overrides,
    injection_trigger: body.injection_trigger,
    enabled: body.enabled,
    sort_order: body.sort_order,
  });
  return NextResponse.json({ ...updated, token_count: estimateTokens(updated.content) });
}

/** DELETE /api/prompt-presets/[id]/entries/[entryId] */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string; entryId: string }> },
) {
  const { id, entryId } = await params;
  const existing = getEntry(entryId);
  if (!existing || existing.preset_id !== id) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  deleteEntry(entryId);
  return NextResponse.json({ ok: true });
}
