import { NextRequest, NextResponse } from 'next/server';
import { importSillyTavernWorldInfo } from '@/lib/lorebook-portability';
import { readJsonObject } from '@/lib/request-json';
import { formatZodFieldErrors, lorebookImportSchema } from '@/lib/schemas';

/** POST /api/lorebooks/import — 导入独立 SillyTavern World Info JSON */
export async function POST(request: NextRequest) {
  const json = await readJsonObject(request);
  if (!json.ok) return json.response;
  const parsed = lorebookImportSchema.safeParse(json.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }
  try {
    const result = importSillyTavernWorldInfo(parsed.data.json, parsed.data.name);
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to import world info';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
