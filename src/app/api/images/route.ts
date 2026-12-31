import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { deleteUnreferencedLocalAssets } from '@/lib/local-asset-store';
import {
  collectUniqueGeneratedImageItems,
  removeGeneratedImageReferences,
  type GalleryImageItem,
} from '@/lib/generated-image-assets';
import { readJsonObject } from '@/lib/request-json';

const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_SIZE = 24;
const MAX_PAGE_SIZE = 100;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SQLITE_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

type DeleteImageTarget = {
  url?: string;
  messageId?: string;
  imageId?: string;
  versionId?: string;
};

function isDeleteImageTarget(value: unknown): value is DeleteImageTarget {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePositiveInt(raw: string | null, fallback: number, max?: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return max !== undefined ? Math.min(parsed, max) : parsed;
}

function parseTimestampMs(raw: string | null | undefined, boundary: 'start' | 'end' | 'exact'): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // 纯日期按用户本地时区的日界切分，避免东八区 0–8 点的图片被算进前一天。
  if (DATE_ONLY_PATTERN.test(trimmed)) {
    const [yearStr, monthStr, dayStr] = trimmed.split('-');
    const year = Number(yearStr);
    const month = Number(monthStr);
    const day = Number(dayStr);
    const localDate = boundary === 'end'
      ? new Date(year, month - 1, day, 23, 59, 59, 999)
      : new Date(year, month - 1, day, 0, 0, 0, 0);
    if (
      localDate.getFullYear() !== year
      || localDate.getMonth() !== month - 1
      || localDate.getDate() !== day
    ) return null;
    return localDate.getTime();
  }

  // messages.created_at 存的是 UTC（ISO 字符串或 SQLite datetime('now') 的 UTC 格式）。
  const normalized = SQLITE_TIMESTAMP_PATTERN.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

export async function GET(request: NextRequest) {
  const db = getDb();
  const params = request.nextUrl.searchParams;

  const characterId = params.get('characterId')?.trim() || '';
  const query = params.get('q')?.trim().toLowerCase() || '';
  const fromMs = parseTimestampMs(params.get('from'), 'start');
  const toMs = parseTimestampMs(params.get('to'), 'end');
  const page = parsePositiveInt(params.get('page'), DEFAULT_PAGE);
  const pageSize = parsePositiveInt(params.get('pageSize'), DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);

  let sql = `
    SELECT
      messages.id AS messageId,
      messages.created_at AS createdAt,
      messages.metadata AS metadata,
      conversations.id AS conversationId,
      conversations.title AS conversationTitle,
      conversations.character_id AS characterId,
      characters.name AS characterName
    FROM messages
    INNER JOIN conversations ON conversations.id = messages.conversation_id
    INNER JOIN characters ON characters.id = conversations.character_id
    WHERE messages.role = 'assistant'
      AND messages.metadata IS NOT NULL
      AND messages.metadata LIKE '%"generatedImages"%'
  `;
  const sqlParams: unknown[] = [];

  if (characterId) {
    sql += ' AND conversations.character_id = ?';
    sqlParams.push(characterId);
  }

  sql += ' ORDER BY messages.created_at DESC, messages.seq DESC';

  const rows = db.prepare(sql).all(...sqlParams) as Array<{
    messageId: string;
    createdAt: string;
    metadata: string;
    conversationId: string;
    conversationTitle: string;
    characterId: string;
    characterName: string;
  }>;

  const characterByConversation = new Map<string, { characterId: string; characterName: string }>();
  for (const row of rows) {
    if (!characterByConversation.has(row.conversationId)) {
      characterByConversation.set(row.conversationId, {
        characterId: row.characterId,
        characterName: row.characterName,
      });
    }
  }

  const uniqueImages = collectUniqueGeneratedImageItems(rows);
  const enriched: GalleryImageItem[] = [];

  for (const item of uniqueImages) {
    const owner = characterByConversation.get(item.conversationId);
    if (!owner) continue;

    if (query) {
      const promptMatch = item.prompt.toLowerCase().includes(query);
      const titleMatch = item.conversationTitle.toLowerCase().includes(query);
      if (!promptMatch && !titleMatch) continue;
    }

    if (fromMs !== null || toMs !== null) {
      const itemMs = parseTimestampMs(item.createdAt, 'exact');
      if (itemMs === null) continue;
      if (fromMs !== null && itemMs < fromMs) continue;
      if (toMs !== null && itemMs > toMs) continue;
    }

    enriched.push({
      ...item,
      characterId: owner.characterId,
      characterName: owner.characterName,
    });
  }

  const total = enriched.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const offset = (page - 1) * pageSize;
  const items = enriched.slice(offset, offset + pageSize);

  return NextResponse.json({
    items,
    total,
    page,
    pageSize,
    totalPages,
    hasMore: offset + items.length < total,
  });
}

export async function DELETE(request: NextRequest) {
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;

  const rawItems = body.data.items;
  const items = Array.isArray(rawItems) ? rawItems.filter(isDeleteImageTarget) : [];

  if (items.length === 0) {
    return NextResponse.json({ error: '缺少待删除图片' }, { status: 400 });
  }

  const db = getDb();
  const updateMessage = db.prepare('UPDATE messages SET metadata = ? WHERE id = ?');
  const fileUrls = new Set<string>();
  let deletedCount = 0;

  const targetUrls = new Set(
    items
      .map(item => item.url)
      .filter((url): url is string => typeof url === 'string' && url.length > 0),
  );

  if (targetUrls.size > 0) {
    const rows = db.prepare(`
      SELECT id, metadata
      FROM messages
      WHERE role = 'assistant'
        AND metadata IS NOT NULL
        AND metadata LIKE '%"generatedImages"%'
    `).all() as Array<{ id: string; metadata: string }>;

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
    const messageQuery = db.prepare(`
      SELECT id, metadata
      FROM messages
      WHERE id = ?
        AND role = 'assistant'
    `);
    const targetsByMessage = new Map<string, Array<DeleteImageTarget>>();

    for (const item of items) {
      if (!item.messageId || !item.imageId || !item.versionId) continue;
      const grouped = targetsByMessage.get(item.messageId) || [];
      grouped.push(item);
      targetsByMessage.set(item.messageId, grouped);
    }

    const cleanup = db.transaction(() => {
      for (const [messageId, messageItems] of targetsByMessage) {
        const row = messageQuery.get(messageId) as { id: string; metadata: string } | undefined;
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
