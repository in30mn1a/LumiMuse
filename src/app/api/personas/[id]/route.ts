import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { deletePersona, getPersona, updatePersona } from '@/lib/personas';
import { deleteUnreferencedLocalAssets } from '@/lib/local-asset-store';
import { readJsonObject } from '@/lib/request-json';
import { formatZodFieldErrors, personaUpdateSchema } from '@/lib/schemas';

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  const persona = getPersona(db, id);
  if (!persona) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return NextResponse.json(persona);
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;
  const parsed = personaUpdateSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }
  const db = getDb();
  const result = updatePersona(db, id, parsed.data);
  if (!result) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  if (result.previousAvatarUrl) {
    await deleteUnreferencedLocalAssets(db, [result.previousAvatarUrl]);
  }
  return NextResponse.json(result.persona);
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  const result = deletePersona(db, id);
  if (!result.deleted) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const deletedUrls = result.avatarUrl
    ? await deleteUnreferencedLocalAssets(db, [result.avatarUrl])
    : [];
  return NextResponse.json({ ok: true, deletedUrls });
}
