import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { loadSettings } from '@/lib/settings';
import { searchMessages } from '@/lib/message-search';
import { isValidClientTimezone } from '@/lib/chat-time';

/**
 * GET /api/messages/search?q=关键词&limit=10&characterId=xxx
 * 按消息内容关键词搜索，支持日期搜索；带 characterId 时只搜该角色的对话
 */
export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams.get('q')?.trim();
  const characterId = request.nextUrl.searchParams.get('characterId')?.trim() || null;
  const limitParam = Number(request.nextUrl.searchParams.get('limit') || '15');
  const offsetParam = Number(request.nextUrl.searchParams.get('offset') || '0');
  const limit = Math.floor(Math.min(Math.max(Number.isFinite(limitParam) ? limitParam : 15, 1), 50));
  const offset = Math.floor(Math.max(Number.isFinite(offsetParam) ? offsetParam : 0, 0));

  if (!q) return NextResponse.json([]);

  const db = getDb();
  // 日期跳转以打开日历的设备为准，避免另一台设备上报的时区改变日边界。
  const timeZone = request.nextUrl.searchParams.get('timeZone') || '';
  return NextResponse.json(searchMessages(db, {
    q,
    characterId,
    limit,
    offset,
    timeZone: isValidClientTimezone(timeZone) ? timeZone : loadSettings().client_timezone,
  }));
}
