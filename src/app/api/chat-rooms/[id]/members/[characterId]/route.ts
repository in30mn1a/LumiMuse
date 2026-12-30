import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { readJsonObject } from '@/lib/request-json';
import { chatRoomMemberUpdateSchema, formatZodFieldErrors } from '@/lib/schemas';
import { ChatRoomValidationError, removeChatRoomMember, updateChatRoomMember } from '@/lib/chat-rooms';

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; characterId: string }> },
) {
  const { id, characterId } = await params;
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;

  const parsed = chatRoomMemberUpdateSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  const room = updateChatRoomMember(getDb(), id, characterId, parsed.data);
  if (!room) return NextResponse.json({ error: 'Member not found' }, { status: 404 });
  return NextResponse.json(room);
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string; characterId: string }> },
) {
  const { id, characterId } = await params;
  try {
    const room = removeChatRoomMember(getDb(), id, characterId);
    if (!room) return NextResponse.json({ error: 'Room not found' }, { status: 404 });
    return NextResponse.json(room);
  } catch (error) {
    if (error instanceof ChatRoomValidationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
}
