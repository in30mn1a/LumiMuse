import { groupIdFromKey, isGroupKey } from '@/lib/character-groups';

/**
 * 侧边栏角色拖拽的落点判定（纯几何计算，不依赖 DOM）。
 *
 * 矩形均为 dnd-kit 拖拽开始时量到的「未位移」位置，与拖拽中其他卡片让位的动画无关，
 * 所以判定结果稳定。y 是被拖卡片的中心纵坐标。
 *
 * 主列表里，顶层角色拖到另一个条目上时，把目标分成三段（按拖动方向区分）：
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
  /** 主列表顶层条目 key（角色 id / group:分组 id），按显示顺序 */
  topKeys: string[];
  /** 分组 key → 成员数，用于「加入分组」时追加到末尾 */
  memberCounts: ReadonlyMap<string, number>;
}

export type CharacterDropIntent =
  /** 普通排序：overId 即 dnd-kit 的 over，语义同 arrayMove */
  | { kind: 'reorder'; overId: string }
  /** 与另一个角色合并成新分组 */
  | { kind: 'combine'; overId: string; targetId: string }
  /** 加入分组，排在第 index 位 */
  | { kind: 'join'; overId: string; groupId: string; index: number }
  /** 分组页里拖到标题栏：移出分组 */
  | { kind: 'exit'; overId: string };

/** 分组页标题栏的 droppable id */
export const GROUP_EXIT_ZONE_ID = 'character-group-exit-zone';

type RectMap = ReadonlyMap<string | number, DropRect>;

interface Target {
  key: string;
  index: number;
  rect: DropRect;
}

/** 两个合并段边界（占目标行高的比例） */
const NEAR_EDGE = 0.2;
const FAR_EDGE = 0.4;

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

/**
 * 主列表的落点。分组本身的拖动只做排序，返回 null 交给 closestCenter。
 */
export function computeCharacterDropIntent(
  activeKey: string,
  y: number,
  rects: RectMap,
  snapshot: CharacterDndSnapshot,
): CharacterDropIntent | null {
  if (isGroupKey(activeKey)) return null;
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

  if (below) {
    if (y < rect.top + rect.height * NEAR_EDGE) return { kind: 'reorder', overId: neighbor };
    if (y > rect.bottom - rect.height * FAR_EDGE) return { kind: 'reorder', overId: target.key };
  } else {
    if (y > rect.bottom - rect.height * NEAR_EDGE) return { kind: 'reorder', overId: neighbor };
    if (y < rect.top + rect.height * FAR_EDGE) return { kind: 'reorder', overId: target.key };
  }

  if (isGroupKey(target.key)) {
    return { kind: 'join', overId: neighbor, groupId: groupIdFromKey(target.key), index: snapshot.memberCounts.get(target.key) ?? 0 };
  }
  return { kind: 'combine', overId: neighbor, targetId: target.key };
}

/**
 * 分组页：被拖卡片中心进到标题栏（或更上方）即移出分组。
 * overId 固定为自己，成员不让位、卡片继续跟手；其余情况返回 null，交给组内 closestCenter 排序。
 */
export function computeGroupExitIntent(activeKey: string, y: number, rects: RectMap): CharacterDropIntent | null {
  const zone = rects.get(GROUP_EXIT_ZONE_ID);
  if (!zone || y > zone.bottom) return null;
  return { kind: 'exit', overId: activeKey };
}

/** 用于判断落点是否变化，避免拖动中每一帧都触发重渲染 */
export function dropIntentKey(intent: CharacterDropIntent | null): string {
  if (!intent) return '';
  switch (intent.kind) {
    case 'reorder': return `reorder:${intent.overId}`;
    case 'combine': return `combine:${intent.targetId}`;
    case 'join': return `join:${intent.groupId}:${intent.index}`;
    case 'exit': return 'exit';
  }
}
