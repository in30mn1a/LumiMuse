import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { readJsonObject } from '@/lib/request-json';
import { chatRoomMemberAddSchema, chatRoomMembersReorderSchema, formatZodFieldErrors } from '@/lib/schemas';
import { addChatRoomMember, ChatRoomValidationError, reorderChatRoomMembers } from '@/lib/chat-rooms';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;

  const parsed = chatRoomMemberAddSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  try {
    const room = addChatRoomMember(getDb(), id, parsed.data);
    if (!room) return NextResponse.json({ error: 'Room not found' }, { status: 404 });
    return NextResponse.json(room, { status: 201 });
  } catch (error) {
    if (error instanceof ChatRoomValidationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;

  const parsed = chatRoomMembersReorderSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  try {
    const room = reorderChatRoomMembers(getDb(), id, parsed.data.character_ids);
    if (!room) return NextResponse.json({ error: 'Room not found' }, { status: 404 });
    return NextResponse.json(room);
  } catch (error) {
    if (error instanceof ChatRoomValidationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
}
