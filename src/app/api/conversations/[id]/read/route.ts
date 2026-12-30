import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { markConversationAsRead } from '@/lib/proactive-checkin';

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  const { updated, lastReadAt } = markConversationAsRead(db, id);
  if (!updated) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  return NextResponse.json({
    ok: true,
    id,
    unread_count: 0,
    last_read_at: lastReadAt,
  });
}
