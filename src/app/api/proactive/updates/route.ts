import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';

interface ProactiveUpdateRow {
  message_id: string;
  conversation_id: string;
  character_id: string;
  character_name: string;
  avatar_url: string | null;
  content: string;
  created_at: string;
  conversation_unread_count: number;
}

export async function GET(request: NextRequest) {
  const db = getDb();
  const sinceParam = request.nextUrl.searchParams.get('since')?.trim() || '';
  const sinceValid = sinceParam && !Number.isNaN(Date.parse(sinceParam));

  const unreadByCharacter = db.prepare(`
    SELECT character_id, COALESCE(SUM(unread_count), 0) AS unread_count
    FROM conversations
    WHERE unread_count > 0
    GROUP BY character_id
  `).all() as Array<{ character_id: string; unread_count: number }>;

  const totalUnread = unreadByCharacter.reduce((sum, row) => sum + Number(row.unread_count || 0), 0);

  const recentProactive = sinceValid
    ? db.prepare(`
        SELECT m.id AS message_id,
               m.conversation_id,
               c.character_id,
               ch.name AS character_name,
               ch.avatar_url,
               m.content,
               m.created_at,
               c.unread_count AS conversation_unread_count
        FROM messages m
        INNER JOIN conversations c ON c.id = m.conversation_id
        INNER JOIN characters ch ON ch.id = c.character_id
        WHERE m.role = 'assistant'
          AND json_extract(m.metadata, '$.proactive') = 1
          AND m.created_at > ?
        ORDER BY m.created_at ASC, m.seq ASC
        LIMIT 20
      `).all(sinceParam) as ProactiveUpdateRow[]
    : [];

  return NextResponse.json({
    server_now: new Date().toISOString(),
    total_unread: totalUnread,
    unread_by_character: Object.fromEntries(
      unreadByCharacter.map(row => [row.character_id, Number(row.unread_count || 0)]),
    ),
    recent_proactive: recentProactive.map(row => ({
      messageId: row.message_id,
      conversationId: row.conversation_id,
      characterId: row.character_id,
      characterName: row.character_name,
      avatarUrl: row.avatar_url,
      preview: row.content.slice(0, 140),
      createdAt: row.created_at,
      unreadCount: Number(row.conversation_unread_count || 0),
    })),
  });
}
