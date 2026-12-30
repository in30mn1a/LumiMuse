import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { setDefaultPersona } from '@/lib/personas';

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  const updated = setDefaultPersona(db, id);
  if (!updated) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return NextResponse.json(updated);
}
