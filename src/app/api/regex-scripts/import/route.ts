import { NextRequest, NextResponse } from 'next/server';
import { readJsonObject } from '@/lib/request-json';
import { importSillyTavernRegexScripts } from '@/lib/regex-scripts-store';
import { formatZodFieldErrors, regexScriptImportSchema } from '@/lib/schemas';

export async function POST(request: NextRequest) {
  const jsonResult = await readJsonObject(request);
  if (!jsonResult.ok) return jsonResult.response;

  const parsed = regexScriptImportSchema.safeParse(jsonResult.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  try {
    const summary = importSillyTavernRegexScripts({
      data: parsed.data.data,
      scope: parsed.data.scope,
      targetId: parsed.data.target_id ?? null,
    });
    return NextResponse.json(summary, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to import regex scripts' },
      { status: 400 },
    );
  }
}
