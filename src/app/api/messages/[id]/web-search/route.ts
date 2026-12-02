import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { clearReplyWebSearch } from '@/lib/message-mutations';

/**
 * 删除一条回复依据的联网资料（聊天界面来源行上的删除按钮）。
 * id 是助手消息；资料本体在它对应的用户消息上，见 clearReplyWebSearch。
 */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const cleared = clearReplyWebSearch(getDb(), id);
  if (cleared === null) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return NextResponse.json({ ok: true, cleared });
}
