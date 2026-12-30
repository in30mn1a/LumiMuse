import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { createPersona, listPersonas } from '@/lib/personas';
import { readJsonObject } from '@/lib/request-json';
import { formatZodFieldErrors, personaCreateSchema } from '@/lib/schemas';

export async function GET() {
  const db = getDb();
  return NextResponse.json({ personas: listPersonas(db) });
}

export async function POST(request: NextRequest) {
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;
  const parsed = personaCreateSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }
  const db = getDb();
  const created = createPersona(db, parsed.data);
  return NextResponse.json(created, { status: 201 });
}
