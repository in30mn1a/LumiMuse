import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { clearReplyWebSearch } from '@/lib/message-mutations';

/**
 * 删除一条回复依据的联网资料（聊天界面来源行上的删除按钮）。
 * id 是助手消息；资料本体在它对应的用户消息上，见 clearReplyWebSearch。
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const { searchParams } = new URL(request.url);
  const conversationId = searchParams.get('conversation_id') ?? undefined;
  const searchId = searchParams.get('search_id');
  // 省略参数时兼容旧客户端；空参数表示点击时看到的是没有标识的旧资料。
  const result = clearReplyWebSearch(getDb(), id, conversationId, searchId === '' ? null : searchId ?? undefined);
  if (!result) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  if (result.conflict) return NextResponse.json({ error: 'Search results changed' }, { status: 409 });
  return NextResponse.json({ ok: true, ...result });
}
