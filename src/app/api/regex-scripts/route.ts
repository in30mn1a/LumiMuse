import { NextRequest, NextResponse } from 'next/server';
import { readJsonObject } from '@/lib/request-json';
import {
  createRegexScript,
  listRegexScripts,
  loadActiveRegexScripts,
} from '@/lib/regex-scripts-store';
import { validateRegexPattern } from '@/lib/regex-engine';
import {
  formatZodFieldErrors,
  regexScriptCreateSchema,
  regexScriptPlacementSchema,
  regexScriptScopeSchema,
} from '@/lib/schemas';

/**
 * GET /api/regex-scripts
 *   - `?active=1&characterId=...&presetId=...&placement=display_only` -> active enabled scripts in execution order
 *   - `?scope=global|character|preset&targetId=...` -> list scripts for management UI
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    if (searchParams.get('active') === '1') {
      const characterId = searchParams.get('characterId') || null;
      const presetId = searchParams.get('presetId') || null;
      const rawPlacement = searchParams.get('placement');
      const placementParsed = rawPlacement ? regexScriptPlacementSchema.safeParse(rawPlacement) : null;
      if (rawPlacement && !placementParsed?.success) {
        return NextResponse.json({ error: 'Invalid placement parameter' }, { status: 400 });
      }
      const scripts = loadActiveRegexScripts({
        characterId,
        presetId,
        placement: placementParsed?.success ? placementParsed.data : undefined,
      });
      return NextResponse.json({ scripts });
    }

    const rawScope = searchParams.get('scope');
    if (!rawScope) {
      return NextResponse.json({ scripts: listRegexScripts() });
    }
    const scopeParsed = regexScriptScopeSchema.safeParse(rawScope);
    if (!scopeParsed.success) {
      return NextResponse.json({ error: 'Invalid scope parameter' }, { status: 400 });
    }
    const targetId = searchParams.get('targetId');
    if (scopeParsed.data !== 'global' && (!targetId || !targetId.trim())) {
      return NextResponse.json({ error: 'targetId is required for character and preset scopes' }, { status: 400 });
    }
    const scripts = listRegexScripts({
      scope: scopeParsed.data,
      targetId: scopeParsed.data === 'global' ? null : targetId,
    });
    return NextResponse.json({ scripts });
  } catch (err) {
    console.error('[api/regex-scripts] GET failed', err);
    return NextResponse.json({ error: 'Failed to list regex scripts' }, { status: 500 });
  }
}

/** POST /api/regex-scripts — create a scoped regex script with syntax & ReDoS validation */
export async function POST(request: NextRequest) {
  const jsonResult = await readJsonObject(request);
  if (!jsonResult.ok) return jsonResult.response;

  const parsed = regexScriptCreateSchema.safeParse(jsonResult.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  const validation = validateRegexPattern(parsed.data.find_regex, parsed.data.regex_flags);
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

  try {
    const script = createRegexScript({
      ...parsed.data,
      regex_flags: validation.normalizedFlags ?? parsed.data.regex_flags,
    });
    return NextResponse.json(script, { status: 201 });
  } catch (err) {
    console.error('[api/regex-scripts] POST failed', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to create regex script' },
      { status: 400 },
    );
  }
}
