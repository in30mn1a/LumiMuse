import type { Conversation } from '@/types';

export interface ConversationTreeNode {
  conversation: Conversation;
  depth: number;
  children: ConversationTreeNode[];
  /** 直接子节点数量 */
  directChildCount: number;
  /** 全部递归后代数量 */
  descendantCount: number;
  /** 该对话有 parent_id，但父对话不在当前加载的列表中（例如分页截断或脏数据） */
  missingParent: boolean;
  /** 当前对话或其某个后代正处于激活状态 */
  isInActiveLineage: boolean;
}

export interface ConversationTreeResult {
  roots: ConversationTreeNode[];
  byId: Map<string, ConversationTreeNode>;
}

/**
 * 将扁平的 Conversation 列表按 parent_id / parent_seq_end 组装成多级分支树。
 *
 * - 根对话严格保持传入数组中的相对顺序（即 sort_order 拖拽顺序）。
 * - 子对话在同父下按 parent_seq_end ASC、created_at ASC 排列，便于对照分支演进。
 * - 若某个子对话的 parent_id 不在当前列表中，干净地挂载为顶层节点并标记 missingParent = true。
 * - 若存在异常环路，自动断开环路将其作为顶层节点，避免渲染死循环。
 */
export function buildConversationTree(
  conversations: readonly Conversation[],
  activeConvId: string | null,
): ConversationTreeResult {
  const convById = new Map<string, Conversation>();
  for (const conv of conversations) {
    convById.set(conv.id, conv);
  }

  // 检测并断开任何环路，确保每个节点的有效父节点构成森林（无环有向图）
  const effectiveParent = new Map<string, string | null>();
  const missingParentIds = new Set<string>();

  for (const conv of conversations) {
    const pid = conv.parent_id ?? null;
    if (!pid) {
      effectiveParent.set(conv.id, null);
      continue;
    }
    if (!convById.has(pid)) {
      effectiveParent.set(conv.id, null);
      missingParentIds.add(conv.id);
      continue;
    }
    // 向上回溯检测成环
    const seen = new Set<string>([conv.id]);
    let cursor: string | null = pid;
    let hasCycle = false;
    while (cursor && convById.has(cursor)) {
      if (seen.has(cursor)) {
        hasCycle = true;
        break;
      }
      seen.add(cursor);
      cursor = convById.get(cursor)?.parent_id ?? null;
    }
    effectiveParent.set(conv.id, hasCycle ? null : pid);
  }

  // 计算激活谱系（activeConvId 及其全部祖先）
  const activeLineage = new Set<string>();
  if (activeConvId && convById.has(activeConvId)) {
    let cursor: string | null = activeConvId;
    while (cursor && !activeLineage.has(cursor)) {
      activeLineage.add(cursor);
      cursor = effectiveParent.get(cursor) ?? null;
    }
  }

  const childrenMap = new Map<string, Conversation[]>();
  const rootConvs: Conversation[] = [];

  for (const conv of conversations) {
    const pid = effectiveParent.get(conv.id) ?? null;
    if (pid === null) {
      rootConvs.push(conv);
    } else {
      const list = childrenMap.get(pid);
      if (list) list.push(conv);
      else childrenMap.set(pid, [conv]);
    }
  }

  // 同父下的子节点按 parent_seq_end 升序，再按 created_at 升序排列
  for (const list of childrenMap.values()) {
    list.sort((a, b) => {
      const seqA = typeof a.parent_seq_end === 'number' ? a.parent_seq_end : Number.MAX_SAFE_INTEGER;
      const seqB = typeof b.parent_seq_end === 'number' ? b.parent_seq_end : Number.MAX_SAFE_INTEGER;
      if (seqA !== seqB) return seqA - seqB;
      return a.created_at.localeCompare(b.created_at);
    });
  }

  const byId = new Map<string, ConversationTreeNode>();

  function buildNode(conv: Conversation, depth: number): ConversationTreeNode {
    const childConvs = childrenMap.get(conv.id) ?? [];
    const childNodes = childConvs.map(child => buildNode(child, depth + 1));
    let descendantCount = childNodes.length;
    for (const childNode of childNodes) {
      descendantCount += childNode.descendantCount;
    }
    const node: ConversationTreeNode = {
      conversation: conv,
      depth,
      children: childNodes,
      directChildCount: childNodes.length,
      descendantCount,
      missingParent: missingParentIds.has(conv.id),
      isInActiveLineage: activeLineage.has(conv.id),
    };
    byId.set(conv.id, node);
    return node;
  }

  const roots = rootConvs.map(conv => buildNode(conv, 0));
  return { roots, byId };
}

/**
 * 从客户端已加载的会话列表中收集某个会话的全部递归后代 ID（不含自身）。
 * 用于级联删除前的乐观切换规避，避免切到即将被一同删除的子分支。
 */
export function collectLocalDescendantIds(
  conversations: readonly Conversation[],
  rootId: string,
): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const conv of conversations) {
    if (!conv.parent_id) continue;
    const list = childrenByParent.get(conv.parent_id);
    if (list) list.push(conv.id);
    else childrenByParent.set(conv.parent_id, [conv.id]);
  }

  const visited = new Set<string>([rootId]);
  const result: string[] = [];
  const queue: string[] = [rootId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = childrenByParent.get(current);
    if (!children) continue;
    for (const childId of children) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      result.push(childId);
      queue.push(childId);
    }
  }
  return result;
}
