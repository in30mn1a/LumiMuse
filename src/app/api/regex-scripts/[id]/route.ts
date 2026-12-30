import { NextRequest, NextResponse } from 'next/server';
import { readJsonObject } from '@/lib/request-json';
import {
  deleteRegexScript,
  getRegexScript,
  updateRegexScript,
} from '@/lib/regex-scripts-store';
import { validateRegexPattern } from '@/lib/regex-engine';
import { formatZodFieldErrors, regexScriptUpdateSchema } from '@/lib/schemas';

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const script = getRegexScript(id);
  if (!script) {
    return NextResponse.json({ error: 'Regex script not found' }, { status: 404 });
  }
  return NextResponse.json(script);
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const existing = getRegexScript(id);
  if (!existing) {
    return NextResponse.json({ error: 'Regex script not found' }, { status: 404 });
  }

  const jsonResult = await readJsonObject(request);
  if (!jsonResult.ok) return jsonResult.response;

  const parsed = regexScriptUpdateSchema.safeParse(jsonResult.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  const nextPattern = parsed.data.find_regex ?? existing.find_regex;
  const nextFlags = parsed.data.regex_flags ?? existing.regex_flags;
  if (parsed.data.find_regex !== undefined || parsed.data.regex_flags !== undefined) {
    const validation = validateRegexPattern(nextPattern, nextFlags);
    if (!validation.valid) {
      return NextResponse.json(
        {
          error: validation.error ?? 'Invalid or unsafe regex pattern',
          code: validation.code,
          fieldErrors: { find_regex: [validation.error ?? 'Invalid regex pattern'] },
        },
        { status: 400 },
      );
    }
  }

  const nextMin = parsed.data.min_depth !== undefined ? parsed.data.min_depth : existing.min_depth;
  const nextMax = parsed.data.max_depth !== undefined ? parsed.data.max_depth : existing.max_depth;
  if (nextMin !== null && nextMax !== null && nextMin > nextMax) {
    return NextResponse.json(
      { error: 'min_depth cannot exceed max_depth', fieldErrors: { min_depth: ['min_depth cannot exceed max_depth'] } },
      { status: 400 },
    );
  }

  try {
    const updated = updateRegexScript(id, parsed.data);
    if (!updated) {
      return NextResponse.json({ error: 'Regex script not found' }, { status: 404 });
    }
    return NextResponse.json(updated);
  } catch (err) {
    console.error('[api/regex-scripts/[id]] PATCH failed', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to update regex script' },
      { status: 400 },
    );
  }
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const deleted = deleteRegexScript(id);
  if (!deleted) {
    return NextResponse.json({ error: 'Regex script not found' }, { status: 404 });
  }
  return NextResponse.json({ ok: true });
}
