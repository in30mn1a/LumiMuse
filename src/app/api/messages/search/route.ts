import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { loadSettings } from '@/lib/settings';
import { listMessageDays, searchMessages } from '@/lib/message-search';
import { isValidClientTimezone } from '@/lib/chat-time';

/**
 * GET /api/messages/search?q=关键词&limit=10&characterId=xxx
 * 按消息内容关键词搜索，支持日期搜索；带 characterId 时只搜该角色的对话
 * GET /api/messages/search?month=2024-02&characterId=xxx 返回角色当月有消息的日期
 */
export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams.get('q')?.trim() || '';
  const month = request.nextUrl.searchParams.get('month');
  const characterId = request.nextUrl.searchParams.get('characterId')?.trim() || null;
  if (!q && month === null) return NextResponse.json([]);

  // 日期跳转以打开日历的设备为准，避免另一台设备上报的时区改变日边界。
  const clientZone = request.nextUrl.searchParams.get('timeZone') || '';
  const timeZone = isValidClientTimezone(clientZone) ? clientZone : loadSettings().client_timezone;
  if (month !== null) {
    if (!characterId || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month)) {
      return NextResponse.json({ error: 'Expected characterId and month (YYYY-MM)' }, { status: 400 });
    }
    const [year, monthNumber] = month.split('-').map(Number);
    return NextResponse.json({ days: listMessageDays(getDb(), characterId, year, monthNumber, timeZone) });
  }

  const limitParam = Number(request.nextUrl.searchParams.get('limit') || '15');
  const offsetParam = Number(request.nextUrl.searchParams.get('offset') || '0');
  const limit = Math.floor(Math.min(Math.max(Number.isFinite(limitParam) ? limitParam : 15, 1), 50));
  const offset = Math.floor(Math.max(Number.isFinite(offsetParam) ? offsetParam : 0, 0));

  return NextResponse.json(searchMessages(getDb(), { q, characterId, limit, offset, timeZone }));
}
