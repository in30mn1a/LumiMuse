import { NextRequest, NextResponse } from 'next/server';
import { readJsonObject } from '@/lib/request-json';
import { reorderRegexScripts } from '@/lib/regex-scripts-store';
import { formatZodFieldErrors, regexScriptReorderSchema } from '@/lib/schemas';

export async function POST(request: NextRequest) {
  const jsonResult = await readJsonObject(request);
  if (!jsonResult.ok) return jsonResult.response;

  const parsed = regexScriptReorderSchema.safeParse(jsonResult.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  try {
    const scripts = reorderRegexScripts(
      parsed.data.scope,
      parsed.data.target_id ?? null,
      parsed.data.ordered_ids,
    );
    return NextResponse.json({ scripts });
  } catch (err) {
    console.error('[api/regex-scripts/reorder] POST failed', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to reorder regex scripts' },
      { status: 400 },
    );
  }
}
