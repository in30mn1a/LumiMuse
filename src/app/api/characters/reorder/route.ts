import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getDb } from '@/lib/db';
import { readJsonObject } from '@/lib/request-json';
import {
  CHARACTER_GROUP_ID_PATTERN,
  normalizeCharacterGroupName,
  type CharacterLayoutEntry,
} from '@/lib/character-groups';
import { applyCharacterLayoutToDb } from '@/lib/character-group-store';

const MAX_LAYOUT_ITEMS = 10_000;
const characterIdSchema = z.string().min(1).max(64);

const layoutItemSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('character'), id: characterIdSchema }),
  z.object({
    type: z.literal('group'),
    id: z.string().regex(CHARACTER_GROUP_ID_PATTERN),
    name: z.string().max(200),
    members: z.array(characterIdSchema).min(1).max(MAX_LAYOUT_ITEMS),
  }),
]);

const layoutSchema = z.array(layoutItemSchema).max(MAX_LAYOUT_ITEMS);

/** 校验布局：角色、分组各自不能重复出现；新分组名字非法时退回默认名 */
function parseLayout(raw: unknown, allowEmpty = false): { ok: true; items: CharacterLayoutEntry[] } | { ok: false; error: string } {
  const parsed = layoutSchema.safeParse(raw);
  if (!parsed.success || (!allowEmpty && parsed.data.length === 0)) {
    return { ok: false, error: allowEmpty ? 'baseItems must be a layout array' : 'items must be a non-empty layout array' };
  }

  const seenCharacters = new Set<string>();
  const seenGroups = new Set<string>();
  const items: CharacterLayoutEntry[] = [];
  for (const item of parsed.data) {
    const ids = item.type === 'character' ? [item.id] : item.members;
    for (const id of ids) {
      if (seenCharacters.has(id)) return { ok: false, error: `duplicate character id: ${id}` };
      seenCharacters.add(id);
    }
    if (item.type === 'character') {
      items.push({ type: 'character', id: item.id });
      continue;
    }
    if (seenGroups.has(item.id)) return { ok: false, error: `duplicate group id: ${item.id}` };
    seenGroups.add(item.id);
    items.push({
      type: 'group',
      id: item.id,
      name: normalizeCharacterGroupName(item.name) ?? 'New group',
      members: item.members,
    });
  }
  return { ok: true, items };
}

/**
 * 批量更新侧边栏角色顺序
 * - { items: [...], baseItems?: [...] }：完整布局与操作者所见的基准布局，见 applyCharacterLayoutToDb
 * - { ids: string[] }：旧格式，只按数组顺序写入角色 sort_order（0,1,2...），不改分组归属
 */
export async function PUT(request: NextRequest) {
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;

  if (body.data.items !== undefined) {
    const layout = parseLayout(body.data.items);
    if (!layout.ok) return NextResponse.json({ error: layout.error }, { status: 400 });
    const base = body.data.baseItems === undefined ? null : parseLayout(body.data.baseItems, true);
    if (base && !base.ok) return NextResponse.json({ error: base.error }, { status: 400 });
    if (!applyCharacterLayoutToDb(getDb(), layout.items, base?.items)) {
      return NextResponse.json({ error: 'Character layout has changed' }, { status: 409 });
    }
    return NextResponse.json({ ok: true });
  }

  const ids = body.data.ids;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id): id is string => typeof id === 'string')) {
    return NextResponse.json({ error: 'ids must be a non-empty array' }, { status: 400 });
  }
  const db = getDb();

  const update = db.prepare('UPDATE characters SET sort_order = ? WHERE id = ?');

  // 用事务保证整批排序原子写入
  const tx = db.transaction((ids: string[]) => {
    for (let i = 0; i < ids.length; i++) {
      update.run(i, ids[i]);
    }
  });
  tx(ids);

  return NextResponse.json({ ok: true });
}
