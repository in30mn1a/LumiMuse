import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { deleteUnreferencedLocalAssets } from '@/lib/local-asset-store';
import { queryCharacterImagesPage } from '@/lib/generated-image-index';
import {
  deleteGeneratedImages,
  parseDeleteImageTargets,
} from '@/lib/generated-image-deletion';
import { readJsonObject } from '@/lib/request-json';

const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_SIZE = 12;
const MAX_PAGE_SIZE = 100;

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
