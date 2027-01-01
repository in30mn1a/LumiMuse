import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { deleteUnreferencedLocalAssets } from '@/lib/local-asset-store';
import { removeGeneratedImageReferences } from '@/lib/generated-image-assets';
import { findMessagesByImageUrls, queryGlobalImagesPage } from '@/lib/generated-image-index';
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
  const query = params.get('q')?.trim() || '';
  const fromMs = parseTimestampMs(params.get('from'), 'start');
  const toMs = parseTimestampMs(params.get('to'), 'end');
  const page = parsePositiveInt(params.get('page'), DEFAULT_PAGE);
  const pageSize = parsePositiveInt(params.get('pageSize'), DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);

  const result = queryGlobalImagesPage(db, {
    characterId,
    q: query,
    fromMs,
    toMs,
    page,
    pageSize,
  });

  return NextResponse.json(result);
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
    const rows = findMessagesByImageUrls(db, targetUrls);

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
