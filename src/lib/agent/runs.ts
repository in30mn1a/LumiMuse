import type { AgentContextStatus } from './context';

export interface ActiveRunContextSnapshot {
  status: AgentContextStatus;
  lastMessageId: number;
  rowCount: number;
}

interface ActiveRunEntry {
  controller: AbortController;
  context: ActiveRunContextSnapshot | null;
}

/**
 * 进程内的运行登记：同一会话同时只允许一轮，按项目「单写入实例」的部署假设，不跨进程协调。
 */
const activeRuns = new Map<string, ActiveRunEntry>();

function cloneContextStatus(status: AgentContextStatus): AgentContextStatus {
  return {
    ...status,
    last_usage: status.last_usage ? { ...status.last_usage } : null,
  };
}

/** 登记一轮；该会话已有一轮在运行时返回 null。 */
export function startAgentRun(sessionId: string): AbortController | null {
  if (activeRuns.has(sessionId)) return null;
  const controller = new AbortController();
  activeRuns.set(sessionId, { controller, context: null });
  return controller;
}

/** 只移除自己登记的那一轮，避免误删之后新开的一轮。 */
export function finishAgentRun(sessionId: string, controller: AbortController): void {
  if (activeRuns.get(sessionId)?.controller === controller) activeRuns.delete(sessionId);
}

export function isAgentRunActive(sessionId: string): boolean {
  return activeRuns.has(sessionId);
}

/** 记录运行中会话最近一次算出的上下文占用快照，供轮询详情直接复用。 */
export function publishAgentRunContext(
  sessionId: string,
  status: AgentContextStatus,
  lastMessageId: number,
  rowCount: number,
): void {
  const entry = activeRuns.get(sessionId);
  if (!entry) return;
  entry.context = {
    status: cloneContextStatus(status),
    lastMessageId,
    rowCount,
  };
}

/** 读取运行中会话的上下文快照；未在运行或尚未算出时返回 null。 */
export function getAgentRunContext(sessionId: string): ActiveRunContextSnapshot | null {
  const snapshot = activeRuns.get(sessionId)?.context;
  if (!snapshot) return null;
  return {
    status: cloneContextStatus(snapshot.status),
    lastMessageId: snapshot.lastMessageId,
    rowCount: snapshot.rowCount,
  };
}

/**
 * 中止该会话正在运行的一轮，供「切走后回来」的页面停止它：那时页面已不持有原来的流。
 * 登记仍由那一轮收尾时自己移除，中断记录照常入库。没有在运行时返回 false。
 */
export function abortAgentRun(sessionId: string): boolean {
  const entry = activeRuns.get(sessionId);
  if (!entry) return false;
  entry.controller.abort();
  return true;
}
