import { NextRequest, NextResponse } from 'next/server';
import { deletePreset, getPreset, updatePreset } from '@/lib/prompt-presets';
import { promptPresetUpdateSchema } from '@/lib/schemas';
import { parseJsonBody } from '@/lib/request-json';

/** GET /api/prompt-presets/[id] */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const preset = getPreset(id);
  if (!preset) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return NextResponse.json(preset);
}

/** PATCH /api/prompt-presets/[id] — 更新 name/description */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const parsed = await parseJsonBody(request, promptPresetUpdateSchema);
  if (!parsed.ok) return parsed.response;
  const existing = getPreset(id);
  if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  updatePreset(id, parsed.data);
  return NextResponse.json(getPreset(id));
}

/** DELETE /api/prompt-presets/[id] — 级联删除条目并解绑角色 */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const existing = getPreset(id);
  if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  deletePreset(id);
  return NextResponse.json({ ok: true });
}
