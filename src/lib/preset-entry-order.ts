interface OrderedEntry {
  id: string;
  sort_order: number;
}

/** 与 listEntries 的 ORDER BY sort_order, id 一致。 */
export function comparePresetEntryOrder(a: OrderedEntry, b: OrderedEntry): number {
  return a.sort_order - b.sort_order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * 把 ids 指定的条目按新次序放回它们原先占据的位置，其他条目的位置不变。
 * 返回每个条目的新 sort_order。沿用原有序号；序号有重复时只交换序号排不出新次序，
 * 改为按新的整体次序重新编号（间隔 10，与预设导入一致）。
 */
export function computeReorderedSortOrders(
  entries: readonly OrderedEntry[],
  ids: readonly string[],
): Map<string, number> {
  const current = [...entries].sort(comparePresetEntryOrder);
  const moved = new Set(ids);
  let next = 0;
  const orderedIds = current.map(entry => (moved.has(entry.id) ? ids[next++] : entry.id));
  const hasDuplicate = new Set(current.map(entry => entry.sort_order)).size < current.length;
  return new Map(orderedIds.map((id, index) => [id, hasDuplicate ? index * 10 : current[index].sort_order]));
}
