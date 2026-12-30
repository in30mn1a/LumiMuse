import { NextRequest, NextResponse } from 'next/server';
import type { z } from 'zod';

type JsonObject = Record<string, unknown>;

type ReadJsonObjectResult =
  | { ok: true; data: JsonObject }
  | { ok: false; response: NextResponse };

export type ParseJsonBodyResult<T> =
  | { ok: true; data: T }
  | { ok: false; response: NextResponse };

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function readJsonObject(request: NextRequest): Promise<ReadJsonObjectResult> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }),
    };
  }

  if (!isJsonObject(body)) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Invalid request body' }, { status: 400 }),
    };
  }

  return { ok: true, data: body };
}

export async function parseJsonBody<T>(
  request: NextRequest,
  schema: z.ZodType<T>,
): Promise<ParseJsonBodyResult<T>> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }),
    };
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const { formatZodFieldErrors } = await import('@/lib/schemas');
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
        { status: 400 },
      ),
    };
  }

  return { ok: true, data: parsed.data };
}
