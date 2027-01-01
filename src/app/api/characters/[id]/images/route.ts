import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { deleteUnreferencedLocalAssets } from '@/lib/local-asset-store';
import { removeGeneratedImageReferences } from '@/lib/generated-image-assets';
import { findMessagesByImageUrls, queryCharacterImagesPage } from '@/lib/generated-image-index';
import { readJsonObject } from '@/lib/request-json';

const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_SIZE = 12;
const MAX_PAGE_SIZE = 100;

type DeleteImageTarget = {
  url?: string;
  messageId?: string;
  imageId?: string;
  versionId?: string;
};

function isDeleteImageTarget(value: unknown): value is DeleteImageTarget {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePositiveInt(raw: string | null | undefined, fallback: number, max?: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return max !== undefined ? Math.min(parsed, max) : parsed;
}

function getSearchParams(request: NextRequest | undefined): URLSearchParams | null {
  if (request?.nextUrl?.searchParams) return request.nextUrl.searchParams;
  if (typeof request?.url === 'string' && request.url.length > 0) {
    try {
      return new URL(request.url, 'http://localhost').searchParams;
    } catch {
      return null;
    }
  }
  return null;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  const searchParams = getSearchParams(request);
  const page = parsePositiveInt(searchParams?.get('page'), DEFAULT_PAGE);
  const pageSize = parsePositiveInt(searchParams?.get('pageSize'), DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);

  const result = queryCharacterImagesPage(db, id, { page, pageSize });
  return NextResponse.json(result);
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;

  const rawItems = body.data.items;
  const items = Array.isArray(rawItems) ? rawItems.filter(isDeleteImageTarget) : [];

  if (items.length === 0) {
    return NextResponse.json({ error: '缺少待删除图片' }, { status: 400 });
  }

  const db = getDb();

  const messageQuery = db.prepare(`
    SELECT messages.id, messages.metadata
    FROM messages
    INNER JOIN conversations ON conversations.id = messages.conversation_id
    WHERE messages.id = ?
      AND conversations.character_id = ?
  `);
  const updateMessage = db.prepare('UPDATE messages SET metadata = ? WHERE id = ?');

  const fileUrls = new Set<string>();
  let deletedCount = 0;
  const targetUrls = new Set(items.map(item => item.url).filter((url): url is string => typeof url === 'string' && url.length > 0));

  if (targetUrls.size > 0) {
    const rows = findMessagesByImageUrls(db, targetUrls, id);

    const cleanup = db.transaction(() => {
      for (const row of rows) {
        const result = removeGeneratedImageReferences(row.metadata, { urls: targetUrls });
        if (!result.changed) continue;
        for (const url of result.removedUrls) fileUrls.add(url);
        deletedCount += result.removedUrls.length;
        updateMessage.run(JSON.stringify(result.metadata), row.id);
      }
    });
    cleanup();
  } else {
    const targetsByMessage = new Map<string, Array<DeleteImageTarget>>();

    for (const item of items) {
      if (!item.messageId || !item.imageId || !item.versionId) continue;
      const grouped = targetsByMessage.get(item.messageId) || [];
      grouped.push(item);
      targetsByMessage.set(item.messageId, grouped);
    }

    const cleanup = db.transaction(() => {
      for (const [messageId, messageItems] of targetsByMessage) {
        const row = messageQuery.get(messageId, id) as { id: string; metadata: string } | undefined;
        if (!row) continue;

        let latestMetadata: unknown = row.metadata;
        let changed = false;
        for (const item of messageItems) {
          const result = removeGeneratedImageReferences(latestMetadata, {
            imageId: item.imageId,
            versionId: item.versionId,
          });
          latestMetadata = result.metadata;
          if (!result.changed) continue;
          changed = true;
          for (const url of result.removedUrls) fileUrls.add(url);
          deletedCount += result.removedUrls.length;
        }

        if (changed) {
          updateMessage.run(JSON.stringify(latestMetadata), messageId);
        }
      }
    });
    cleanup();
  }

  const deletedUrls = await deleteUnreferencedLocalAssets(db, fileUrls);

  return NextResponse.json({
    ok: true,
    deletedCount,
    deletedUrls,
  });
}
