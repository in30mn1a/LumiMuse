import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { getPreset } from '@/lib/prompt-presets';
import { buildPresetPreview } from '@/lib/prompt-preset-preview';
import { loadSettings } from '@/lib/settings';
import { readJsonObject } from '@/lib/request-json';
import { formatZodFieldErrors, promptPresetPreviewSchema } from '@/lib/schemas';

/**
 * POST /api/prompt-presets/[id]/preview — 只读干跑组装预览，不写库、不调外部模型 API。
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  if (!getPreset(id, db)) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const body = await readJsonObject(request);
  if (!body.ok) return body.response;

  const parsed = promptPresetPreviewSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  const result = await buildPresetPreview(db, loadSettings(db), id, {
    characterId: parsed.data.characterId,
    conversationId: parsed.data.conversationId,
    generationType: parsed.data.generationType ?? 'normal',
    regenerateAssistantId: parsed.data.regenerateAssistantId,
    userName: parsed.data.userName,
  });

  if (!result.ok) {
    const status = result.code === 'preset_not_found'
      || result.code === 'character_not_found'
      || result.code === 'conversation_not_found'
      ? 404
      : 400;
    return NextResponse.json({ error: result.error }, { status });
  }

  return NextResponse.json({
    presetId: result.presetId,
    characterId: result.characterId,
    conversationId: result.conversationId,
    generationType: result.generationType,
    messages: result.messages,
    markers: result.markers,
    totals: result.totals,
  });
}
