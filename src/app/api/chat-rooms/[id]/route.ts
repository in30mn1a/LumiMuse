import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { readJsonObject } from '@/lib/request-json';
import { chatRoomUpdateSchema, formatZodFieldErrors } from '@/lib/schemas';
import { ChatRoomValidationError, deleteChatRoom, getChatRoomById, updateChatRoom } from '@/lib/chat-rooms';
import { collectConversationLocalAssetUrls, deleteUnreferencedLocalAssets } from '@/lib/local-asset-store';

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const room = getChatRoomById(getDb(), id);
  if (!room) return NextResponse.json({ error: 'Room not found' }, { status: 404 });
  return NextResponse.json(room);
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;

  const parsed = chatRoomUpdateSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  try {
    const updated = updateChatRoom(getDb(), id, parsed.data);
    if (!updated) return NextResponse.json({ error: 'Room not found' }, { status: 404 });
    return NextResponse.json(updated);
  } catch (error) {
    if (error instanceof ChatRoomValidationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();

  const convRows = db.prepare('SELECT id FROM conversations WHERE room_id = ?').all(id) as Array<{ id: string }>;
  const fileUrls: string[] = [];
  for (const row of convRows) {
    fileUrls.push(...collectConversationLocalAssetUrls(db, row.id));
  }

  const result = deleteChatRoom(db, id);
  if (!result.deleted) return NextResponse.json({ error: 'Room not found' }, { status: 404 });

  const deletedUrls = fileUrls.length > 0 ? await deleteUnreferencedLocalAssets(db, fileUrls) : [];
  return NextResponse.json({ ok: true, deletedUrls });
}
