import type { Message } from '@/types';
import { isOptimisticMessage } from '@/lib/chat-message-cache';

/**
 * 聊天多选删除的选择状态。绑定发起时的对话：切到别的对话后自然失效，不需要 effect 清理。
 * anchorId 是最近一次单击切换的消息，用于 Shift+点击连选。
 */
export interface MessageSelection {
  conversationId: string;
  ids: ReadonlySet<string>;
  anchorId: string | null;
}

/** 可以被多选的消息 id（按显示顺序）。乐观占位消息还没落库，不可选。 */
export function selectableMessageIds(messages: readonly Message[]): string[] {
  const ids: string[] = [];
  for (const message of messages) {
    if (!isOptimisticMessage(message)) ids.push(message.id);
  }
  return ids;
}

/** 只保留仍在列表里的已选 id（消息刷新、被删后选择集合不残留幽灵项），顺序与列表一致。 */
export function pruneSelectedIds(selected: ReadonlySet<string>, orderedIds: readonly string[]): string[] {
  if (selected.size === 0) return [];
  return orderedIds.filter(id => selected.has(id));
}

/**
 * 点选一条消息：普通点击切换这一条；Shift+点击把锚点到这一条之间的整段都设为选中。
 * 锚点不在当前列表里时退回普通切换。
 */
export function toggleMessageSelection(
  selection: MessageSelection,
  messageId: string,
  orderedIds: readonly string[],
  extendRange = false,
): MessageSelection {
  const next = new Set(selection.ids);
  const anchorIndex = extendRange && selection.anchorId ? orderedIds.indexOf(selection.anchorId) : -1;
  const targetIndex = orderedIds.indexOf(messageId);
  if (anchorIndex !== -1 && targetIndex !== -1) {
    const [from, to] = anchorIndex <= targetIndex ? [anchorIndex, targetIndex] : [targetIndex, anchorIndex];
    for (let i = from; i <= to; i += 1) next.add(orderedIds[i]);
  } else if (next.has(messageId)) {
    next.delete(messageId);
  } else {
    next.add(messageId);
  }
  return { ...selection, ids: next, anchorId: messageId };
}
