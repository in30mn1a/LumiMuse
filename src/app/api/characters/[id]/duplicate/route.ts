import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { duplicateCharacter } from '@/lib/character-portability/duplicate';
import { publicErrorMessage } from '@/lib/public-error';

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const character = await duplicateCharacter(getDb(), id);
    if (!character) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return NextResponse.json(character, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: publicErrorMessage(err, '复制角色失败') },
      { status: 500 },
    );
  }
}
