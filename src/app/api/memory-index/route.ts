import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getDb } from '@/lib/db';
import { readMemoryIndexStatus, runMemoryIndexCommand } from '@/lib/memory-index';
import { readJsonObject } from '@/lib/request-json';
import { publicErrorMessage } from '@/lib/public-error';

const memoryIndexActionSchema = z.enum([
  'rebuild',
  'retry_failed',
  'clear_index',
  'clear_other_targets',
  'stop_current',
  'index_unindexed',
]);

function emptyStatusResponse(characterId: string | null, error: string) {
  return {
    ok: false,
    character_id: characterId,
    total: 0,
    indexed: 0,
    ready: 0,
    pending: 0,
    queued: 0,
    processing: 0,
    failed: 0,
    embedding_rows: 0,
    other_target_ready: 0,
    target_provider: null,
    target_model: null,
    target_dimension: null,
    error,
  };
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingTableError(error: unknown): boolean {
  return /no such table/i.test(getErrorMessage(error));
}

export async function GET(request: NextRequest) {
  const characterId = request.nextUrl.searchParams.get('character_id')?.trim() || undefined;

  try {
    const status = readMemoryIndexStatus(getDb(), characterId);
    return NextResponse.json({
      ok: true, character_id: characterId || null, indexed: status.ready, queued: status.pending, ...status,
    });
  } catch (error) {
    if (isMissingTableError(error)) {
      return NextResponse.json(
        emptyStatusResponse(characterId || null, 'memory index tables are not ready'),
      );
    }

    return NextResponse.json(
      { error: 'Failed to read memory index status', detail: publicErrorMessage(error, 'internal error') },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  const rawQueryCharacterId = request.nextUrl.searchParams.get('character_id');
  const queryCharacterId = rawQueryCharacterId?.trim();
  const parsedBody = await readJsonObject(request);
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.data;
  if (body.action === undefined) {
    return NextResponse.json({ error: 'memory index action is required' }, { status: 400 });
  }
  const rawAction = body.action;
  const rawBodyCharacterId = typeof body.character_id === 'string' ? body.character_id : undefined;
  const bodyCharacterId = rawBodyCharacterId?.trim();
  const characterId = bodyCharacterId || queryCharacterId || undefined;

  const actionResult = memoryIndexActionSchema.safeParse(
    typeof rawAction === 'string' ? rawAction.trim() : rawAction,
  );
  if (!actionResult.success) {
    return NextResponse.json({ error: 'unsupported memory index action' }, { status: 400 });
  }
  const action = actionResult.data;
  if (body.character_id !== undefined && typeof body.character_id !== 'string') {
    return NextResponse.json({ error: 'character_id must be a string' }, { status: 400 });
  }
  if (rawBodyCharacterId?.trim() === '' || rawQueryCharacterId?.trim() === '') {
    return NextResponse.json({ error: 'character_id must not be empty' }, { status: 400 });
  }

  try {
    const result = runMemoryIndexCommand(getDb(), action, characterId);
    return NextResponse.json(result, { status: result.ok ? 200 : 400 });
  } catch (error) {
    if (isMissingTableError(error)) {
      return NextResponse.json(
        { ok: false, queued: 0, error: 'memory tables are not ready' },
        { status: 503 },
      );
    }

    return NextResponse.json(
      { ok: false, queued: 0, error: 'Failed to queue memory index rebuild', detail: publicErrorMessage(error, 'internal error') },
      { status: 500 },
    );
  }
}
