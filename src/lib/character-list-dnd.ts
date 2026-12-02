import { groupIdFromKey, isGroupKey } from '@/lib/character-groups';

/**
 * 侧边栏角色拖拽的落点判定（纯几何计算，不依赖 DOM）。
 *
 * 矩形均为 dnd-kit 拖拽开始时量到的「未位移」位置，与拖拽中其他卡片让位的动画无关，
 * 所以判定结果稳定。y 是被拖卡片的中心纵坐标。
 *
 * 顶层角色拖到另一个条目上时，把目标分成三段（按拖动方向区分）：
 *   向下拖：上 20% 停在目标之前 · 中间 20%–60% 合并 · 60% 之后排到目标之后
 *   向上拖：下 20% 停在目标之后 · 中间 40%–80% 合并 · 40% 之前排到目标之前
 * 合并段内目标保持原位并高亮，松手即建组（目标是分组则加入该分组）。
 *
 * 每个结果都带 overId：交给 dnd-kit 作为 over，用来驱动原有的让位动画。
 * 它总是落在被拖条目所在的同一个 SortableContext 里，被拖卡片才会继续跟手。
 */

export interface DropRect {
  top: number;
  bottom: number;
  height: number;
}

export interface CharacterDndSnapshot {
  /** 顶层条目 key（角色 id / group:分组 id），按显示顺序 */
  topKeys: string[];
  /** 已展开分组的 key → 当前渲染出的成员 id（按显示顺序） */
  expandedMembers: ReadonlyMap<string, string[]>;
  /** 分组 key → 成员总数；收起的分组用来计算「追加到末尾」 */
  memberCounts: ReadonlyMap<string, number>;
}

export type CharacterDropIntent =
  /** 普通排序：overId 即 dnd-kit 的 over，语义同 arrayMove */
  | { kind: 'reorder'; overId: string }
  /** 与另一个角色合并成新分组（目标已在分组里则加入那个分组） */
  | { kind: 'combine'; overId: string; targetId: string }
  /** 加入分组的第 index 位 */
  | { kind: 'join'; overId: string; groupId: string; index: number }
  /** 组内成员拖出分组，放到顶层参照条目之前或之后 */
  | { kind: 'out'; overId: string; referenceKey: string; place: 'before' | 'after' };

type RectMap = ReadonlyMap<string | number, DropRect>;

interface Target {
  key: string;
  index: number;
  rect: DropRect;
}

/** 两个合并段边界（占目标行高的比例） */
const NEAR_EDGE = 0.2;
const FAR_EDGE = 0.4;
/** 拖出分组后不再有让位动画，用对称的上下 25% 作排序带 */
const OUT_EDGE = 0.25;

function distanceTo(rect: DropRect, y: number): number {
  if (y < rect.top) return rect.top - y;
  if (y > rect.bottom) return y - rect.bottom;
  return 0;
}

/** 包含 y 的条目；都不包含时取最近的（列表间隙、选中角色下方的对话行等） */
function pickTarget(keys: string[], rects: RectMap, y: number): Target | null {
  let best: Target | null = null;
  let bestDistance = Infinity;
  keys.forEach((key, index) => {
    const rect = rects.get(key);
    if (!rect) return;
    const distance = distanceTo(rect, y);
    if (distance < bestDistance) {
      best = { key, index, rect };
      bestDistance = distance;
    }
  });
  return best;
}

/** 展开分组的标题行高度 = 分组顶部到第一个成员顶部；收起时就是整行 */
function headerHeight(groupKey: string, rect: DropRect, rects: RectMap, snapshot: CharacterDndSnapshot): number {
  const first = snapshot.expandedMembers.get(groupKey)?.[0];
  const firstRect = first ? rects.get(first) : undefined;
  if (firstRect && firstRect.top > rect.top) return firstRect.top - rect.top;
  return rect.height;
}

/** 加入分组时的插入位置：展开的分组按指针落在哪两个成员之间；收起的追加到末尾 */
function joinIndex(groupKey: string, y: number, rects: RectMap, snapshot: CharacterDndSnapshot): number {
  const members = snapshot.expandedMembers.get(groupKey);
  if (!members || members.length === 0) return snapshot.memberCounts.get(groupKey) ?? 0;
  let index = 0;
  for (const id of members) {
    const rect = rects.get(id);
    if (rect && rect.top + rect.height / 2 < y) index += 1;
  }
  return index;
}

function middleIntent(target: Target, overId: string, y: number, rects: RectMap, snapshot: CharacterDndSnapshot): CharacterDropIntent {
  if (isGroupKey(target.key)) {
    return { kind: 'join', overId, groupId: groupIdFromKey(target.key), index: joinIndex(target.key, y, rects, snapshot) };
  }
  return { kind: 'combine', overId, targetId: target.key };
}

function computeTopLevelIntent(activeKey: string, y: number, rects: RectMap, snapshot: CharacterDndSnapshot): CharacterDropIntent | null {
  const { topKeys } = snapshot;
  const activeIndex = topKeys.indexOf(activeKey);
  if (activeIndex < 0) return null;
  const target = pickTarget(topKeys, rects, y);
  if (!target) return null;
  if (target.key === activeKey) return { kind: 'reorder', overId: activeKey };

  const below = target.index > activeIndex;
  // 被拖条目与目标之间紧挨目标的那一项（可能就是被拖条目自己）：以它为 over 时目标不让位
  const neighbor = topKeys[below ? target.index - 1 : target.index + 1];
  const { rect } = target;
  const row = isGroupKey(target.key) ? headerHeight(target.key, rect, rects, snapshot) : rect.height;

  if (below) {
    if (y < rect.top + row * NEAR_EDGE) return { kind: 'reorder', overId: neighbor };
    if (y > rect.bottom - row * FAR_EDGE) return { kind: 'reorder', overId: target.key };
  } else {
    if (y > rect.bottom - row * NEAR_EDGE) return { kind: 'reorder', overId: neighbor };
    if (y < rect.top + row * FAR_EDGE) return { kind: 'reorder', overId: target.key };
  }
  return middleIntent(target, neighbor, y, rects, snapshot);
}

function computeMemberIntent(
  activeKey: string,
  ownGroupKey: string,
  y: number,
  rects: RectMap,
  snapshot: CharacterDndSnapshot,
): CharacterDropIntent | null {
  const groupRect = rects.get(ownGroupKey);
  if (!groupRect) return null;

  // 仍在本分组范围内（含标题行）：组内排序
  if (y >= groupRect.top && y <= groupRect.bottom) {
    const members = snapshot.expandedMembers.get(ownGroupKey) ?? [];
    const target = pickTarget(members, rects, y);
    return { kind: 'reorder', overId: target ? target.key : activeKey };
  }

  // 拖出了分组：顶层不让位，overId 固定为自己，靠插入线提示落点
  const outside = (referenceKey: string, place: 'before' | 'after'): CharacterDropIntent => (
    { kind: 'out', overId: activeKey, referenceKey, place }
  );
  const target = pickTarget(snapshot.topKeys.filter(key => key !== ownGroupKey), rects, y);
  if (!target || distanceTo(groupRect, y) < distanceTo(target.rect, y)) {
    return outside(ownGroupKey, y < groupRect.top ? 'before' : 'after');
  }

  const { rect } = target;
  const row = isGroupKey(target.key) ? headerHeight(target.key, rect, rects, snapshot) : rect.height;
  if (y < rect.top + row * OUT_EDGE) return outside(target.key, 'before');
  if (y > rect.bottom - row * OUT_EDGE) return outside(target.key, 'after');
  return middleIntent(target, activeKey, y, rects, snapshot);
}

/**
 * 计算拖拽落点。分组本身的拖动只做排序，返回 null 交给 closestCenter。
 */
export function computeCharacterDropIntent(
  activeKey: string,
  y: number,
  rects: RectMap,
  snapshot: CharacterDndSnapshot,
): CharacterDropIntent | null {
  if (isGroupKey(activeKey)) return null;
  for (const [key, members] of snapshot.expandedMembers) {
    if (members.includes(activeKey)) return computeMemberIntent(activeKey, key, y, rects, snapshot);
  }
  return computeTopLevelIntent(activeKey, y, rects, snapshot);
}

/** 用于判断落点是否变化，避免拖动中每一帧都触发重渲染 */
export function dropIntentKey(intent: CharacterDropIntent | null): string {
  if (!intent) return '';
  switch (intent.kind) {
    case 'reorder': return `reorder:${intent.overId}`;
    case 'combine': return `combine:${intent.targetId}`;
    case 'join': return `join:${intent.groupId}:${intent.index}`;
    case 'out': return `out:${intent.referenceKey}:${intent.place}`;
  }
}
