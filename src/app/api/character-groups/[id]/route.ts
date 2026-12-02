import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { readJsonObject } from '@/lib/request-json';
import { normalizeCharacterGroupName } from '@/lib/character-groups';
import { renameCharacterGroup } from '@/lib/character-group-store';

/**
 * 重命名侧边栏角色分组。请求体：{ name: string }
 * 分组的创建、成员与顺序都走 PUT /api/characters/reorder 的布局写入。
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;

  const name = normalizeCharacterGroupName(body.data.name);
  if (!name) {
    return NextResponse.json({ error: 'Invalid request body', fieldErrors: { name: ['invalid group name'] } }, { status: 400 });
  }

  const group = renameCharacterGroup(getDb(), id, name);
  if (!group) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return NextResponse.json(group);
}
