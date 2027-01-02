import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { deleteUnreferencedLocalAssets } from '@/lib/local-asset-store';
import { collectUniqueGeneratedImageItems } from '@/lib/generated-image-assets';
import {
  deleteGeneratedImages,
  parseDeleteImageTargets,
} from '@/lib/generated-image-deletion';
import { readJsonObject } from '@/lib/request-json';

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();

  const rows = db.prepare(`
    SELECT
      messages.id AS messageId,
      messages.created_at AS createdAt,
      messages.metadata AS metadata,
      conversations.id AS conversationId,
      conversations.title AS conversationTitle
    FROM messages
    INNER JOIN conversations ON conversations.id = messages.conversation_id
    WHERE conversations.character_id = ?
      AND messages.role = 'assistant'
      AND messages.metadata LIKE '%"generatedImages"%'
    ORDER BY messages.created_at DESC, messages.seq DESC
  `).all(id) as Array<{
    messageId: string;
    createdAt: string;
    metadata: string;
    conversationId: string;
    conversationTitle: string;
  }>;

  const images = collectUniqueGeneratedImageItems(rows);

  return NextResponse.json(images);
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;

  const items = parseDeleteImageTargets(body.data.items);

  if (items.length === 0) {
    return NextResponse.json({ error: '缺少待删除图片' }, { status: 400 });
  }

  const db = getDb();
  const { deletedCount, deletedUrls } = await deleteGeneratedImages(db, items, {
    characterId: id,
    deleteUnreferencedLocalAssets,
  });

  return NextResponse.json({
    ok: true,
    deletedCount,
    deletedUrls,
  });
}
