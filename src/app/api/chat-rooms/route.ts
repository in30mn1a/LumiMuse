import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { readJsonObject } from '@/lib/request-json';
import { chatRoomCreateSchema, formatZodFieldErrors } from '@/lib/schemas';
import { ChatRoomValidationError, createChatRoom, listChatRooms } from '@/lib/chat-rooms';

export async function GET() {
  const db = getDb();
  return NextResponse.json(listChatRooms(db));
}

export async function POST(request: NextRequest) {
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;

  const parsed = chatRoomCreateSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  try {
    const room = createChatRoom(getDb(), parsed.data);
    return NextResponse.json(room, { status: 201 });
  } catch (error) {
    if (error instanceof ChatRoomValidationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
}
