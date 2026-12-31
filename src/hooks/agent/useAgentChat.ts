'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AgentContextStatus } from '@/lib/agent/context';
import { toAgentAttachmentView, type AgentAttachmentView, type AgentMessageView } from '@/lib/agent/messages';
import type { AgentSession } from '@/lib/agent/store';
import type { AgentTaskPlan } from '@/lib/agent/task-plan';
import type { MessageAttachment as AttachmentItem } from '@/types';
import { HttpResponseError, getErrorMessage, parseJsonResponse } from '@/lib/http';
import { readAgentStream, type AgentStreamEvent } from './agent-stream';

export interface AgentSessionDetail {
  session: AgentSession;
  messages: AgentMessageView[];
  /** 服务端仍有一轮在跑（例如刷新页面、或停止后服务端还没收尾） */
  running: boolean;
  /** 当前上下文占用；服务端算不出来时为 null */
  context?: AgentContextStatus | null;
  task_plan?: AgentTaskPlan | null;
}

export type LiveSegment =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; id: string; name: string; arguments: string; state: 'running' | 'ok' | 'error'; error?: string }
  | { kind: 'note'; text: string }
  | { kind: 'compaction'; state: 'running' | 'done'; summary?: string; tokensBefore?: number };

/** 正在流式进行的一轮。结束后重新读取会话历史，以数据库为准。 */
export interface LiveTurn {
  sessionId: string;
  userContent: string;
  userAttachments: AgentAttachmentView[];
  /**
   * 发送时已知的最大消息 id（id 自增且不复用）。服务端在一轮开头就写入主人的消息，
   * 这一轮进行中读到的历史里比它新的行（例如新会话导航后的首次读取）由实时内容显示，不再重复列出。
   */
  afterMessageId: number;
  segments: LiveSegment[];
  error: string | null;
  /** 本轮最近一次请求前的上下文占用；还没收到时为 null */
  context: AgentContextStatus | null;
  /** 流已结束，但因重读历史失败或服务端仍在运行而暂时保留在界面上 */
  finished?: boolean;
}

export type AgentSendFailure = { kind: 'busy' } | { kind: 'error' | 'interrupted'; message: string };

/** 服务端仍在运行时的轮询间隔 */
const RUNNING_POLL_MS = 1500;

export function applyAgentStreamEvent(turn: LiveTurn, event: AgentStreamEvent): LiveTurn {
  switch (event.type) {
    case 'text': {
      const last = turn.segments[turn.segments.length - 1];
      if (last?.kind === 'text') {
        return { ...turn, segments: [...turn.segments.slice(0, -1), { kind: 'text', text: last.text + event.text }] };
      }
      return { ...turn, segments: [...turn.segments, { kind: 'text', text: event.text }] };
    }
    case 'tool_start':
      return {
        ...turn,
        segments: [...turn.segments, { kind: 'tool', id: event.id, name: event.name, arguments: event.arguments, state: 'running' }],
      };
    case 'tool_end': {
      // 前一回合已完成的同 ID 调用保持原状态，只结束当前运行的实例。
      const index = turn.segments.findIndex(segment => segment.kind === 'tool'
        && segment.id === event.id && segment.name === event.name && segment.state === 'running');
      if (index === -1) return turn;
      return {
        ...turn,
        segments: turn.segments.map((segment, current) => (current === index && segment.kind === 'tool'
          ? { ...segment, state: event.ok ? 'ok' : 'error', error: event.error }
          : segment)),
      };
    }
    case 'note':
      return { ...turn, segments: [...turn.segments, { kind: 'note', text: event.text }] };
    case 'context':
      return { ...turn, context: event.context };
    case 'compaction': {
      const index = turn.segments.findLastIndex(segment => segment.kind === 'compaction' && segment.state === 'running');
      if (event.phase === 'start') {
        return { ...turn, segments: [...turn.segments, { kind: 'compaction', state: 'running' }] };
      }
      // 失败时只撤下进行中的提示，失败原因由随后的 note 显示
      const rest = index === -1 ? turn.segments : turn.segments.filter((_, current) => current !== index);
      if (event.phase === 'failed') return { ...turn, segments: rest };
      const done: LiveSegment = { kind: 'compaction', state: 'done', summary: event.summary, tokensBefore: event.tokensBefore };
      return {
        ...turn,
        segments: index === -1 ? [...rest, done] : [...rest.slice(0, index), done, ...rest.slice(index)],
      };
    }
    case 'error':
      return { ...turn, error: event.error };
    default:
      return turn;
  }
}

async function fetchSessionDetail(sessionId: string): Promise<AgentSessionDetail> {
  return parseJsonResponse<AgentSessionDetail>(await fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}`));
}

/**
 * 一个 Agent 会话的历史与发送。同一时间只有一条流；切换会话不会中止正在进行的流，
 * 它照常在服务端跑完，界面只显示当前会话的内容。
 */
export function useAgentChat(sessionId: string | null, options: { onTurnFinished?: () => void } = {}) {
  const [detail, setDetail] = useState<AgentSessionDetail | null>(null);
  const [loadError, setLoadError] = useState<{ sessionId: string; message: string; notFound: boolean } | null>(null);
  const [live, setLive] = useState<LiveTurn | null>(null);
  const [compactTarget, setCompactTarget] = useState<string | null>(null);
  /** 最近一次读到的历史，发送时据此确定实时内容从哪条消息之后开始 */
  const detailRef = useRef<AgentSessionDetail | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  /** 本页这条流属于哪个会话；停止当前会话时据此决定中止本地流还是请服务端停 */
  const streamSessionRef = useRef<string | null>(null);
  const currentIdRef = useRef(sessionId);
  const historyRequestRef = useRef(0);
  const onTurnFinishedRef = useRef(options.onTurnFinished);
  const pendingEventsRef = useRef<AgentStreamEvent[]>([]);
  const cancelFlushRef = useRef<(() => void) | null>(null);
  /** 每轮发送一个令牌：旧轮收尾晚到时不得清空或覆盖新一轮的实时内容 */
  const liveTurnTokenRef = useRef<object | null>(null);

  const flushPendingEvents = useCallback(() => {
    if (cancelFlushRef.current) {
      cancelFlushRef.current();
      cancelFlushRef.current = null;
    }
    const queued = pendingEventsRef.current;
    if (queued.length === 0) return;
    pendingEventsRef.current = [];
    setLive(prev => {
      if (!prev) return prev;
      let next = prev;
      for (const event of queued) {
        next = applyAgentStreamEvent(next, event);
      }
      return next;
    });
  }, []);

  const scheduleFlush = useCallback(() => {
    if (cancelFlushRef.current !== null) return;
    if (typeof globalThis.requestAnimationFrame === 'function') {
      const handle = globalThis.requestAnimationFrame(() => {
        cancelFlushRef.current = null;
        flushPendingEvents();
      });
      cancelFlushRef.current = () => {
        if (typeof globalThis.cancelAnimationFrame === 'function') {
          globalThis.cancelAnimationFrame(handle);
        }
      };
    } else if (typeof globalThis.queueMicrotask === 'function') {
      let cancelled = false;
      globalThis.queueMicrotask(() => {
        if (cancelled) return;
        cancelFlushRef.current = null;
        flushPendingEvents();
      });
      cancelFlushRef.current = () => { cancelled = true; };
    } else {
      flushPendingEvents();
    }
  }, [flushPendingEvents]);

  // 卸载时取消未触发的帧并丢弃队列即可，不要在组件卸载后 setLive
  useEffect(() => () => {
    if (cancelFlushRef.current) {
      cancelFlushRef.current();
      cancelFlushRef.current = null;
    }
    pendingEventsRef.current = [];
  }, []);

  useLayoutEffect(() => {
    currentIdRef.current = sessionId;
    historyRequestRef.current += 1;
    return () => { historyRequestRef.current += 1; };
  }, [sessionId]);

  useEffect(() => {
    onTurnFinishedRef.current = options.onTurnFinished;
  });

  const load = useCallback(async (id: string): Promise<AgentSessionDetail | null> => {
    const requestId = ++historyRequestRef.current;
    try {
      const next = await fetchSessionDetail(id);
      if (currentIdRef.current !== id || historyRequestRef.current !== requestId) return null;
      detailRef.current = next;
      setDetail(next);
      setLoadError(null);
      return next;
    } catch (error) {
      if (currentIdRef.current !== id || historyRequestRef.current !== requestId) return null;
      setLoadError({
        sessionId: id,
        message: getErrorMessage(error),
        notFound: error instanceof HttpResponseError && error.status === 404,
      });
      return null;
    }
  }, []);

  useEffect(() => {
    // 状态写入都在请求返回之后
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (sessionId) void load(sessionId);
  }, [sessionId, load]);

  const sending = (live !== null && !live.finished) || compactTarget !== null;
  const currentDetail = detail && detail.session.id === sessionId ? detail : null;
  const serverRunning = Boolean(currentDetail?.running) && !sending;

  // 保留中的已结束实时内容：一旦读到更新的、已结束的历史，就交还给入库历史显示
  const retainedDetailRef = useRef<AgentSessionDetail | null>(null);
  useEffect(() => {
    if (!live || !live.finished || live.sessionId !== sessionId) return;
    if (currentDetail && currentDetail !== retainedDetailRef.current && !currentDetail.running) {
      retainedDetailRef.current = null;
      setLive(prev => (prev && prev.finished ? null : prev));
    }
  }, [live, sessionId, currentDetail]);

  // 刷新页面后、服务端还在收尾，或流结束后重读历史尚未确认完成时，轮询到能交接为止
  const pendingHandoff = Boolean(live?.finished);
  useEffect(() => {
    if ((!serverRunning && !pendingHandoff) || !sessionId) return;
    const timer = window.setTimeout(() => void load(sessionId), RUNNING_POLL_MS);
    return () => window.clearTimeout(timer);
  }, [serverRunning, pendingHandoff, sessionId, currentDetail, loadError, load]);

  /**
   * 未接受的请求返回 error/busy。已接受后流断开不算失败：这一轮在服务端继续跑，
   * 随后读到的历史带 running，由轮询等它结束。
   */
  const send = useCallback(async (
    targetId: string,
    content: string,
    options: { attachments?: AttachmentItem[]; webSearch?: boolean } = {},
  ): Promise<AgentSendFailure | null> => {
    const { attachments = [], webSearch = false } = options;
    if (controllerRef.current) return { kind: 'busy' };
    // 先排空上一轮可能残留的事件，再初始化本轮实时内容，避免串轮
    flushPendingEvents();
    const controller = new AbortController();
    const turnToken = {};
    controllerRef.current = controller;
    liveTurnTokenRef.current = turnToken;
    streamSessionRef.current = targetId;
    // 发送前读取的历史不含这一轮，不能在它完成后回写旧消息或 running 状态。
    historyRequestRef.current += 1;
    const known = detailRef.current?.session.id === targetId ? detailRef.current.messages : [];
    const afterMessageId = known.reduce((max, message) => Math.max(max, message.id), 0);
    setLive({
      sessionId: targetId,
      userContent: content,
      userAttachments: attachments.map(toAgentAttachmentView),
      afterMessageId,
      segments: [],
      error: null,
      context: null,
    });
    let failure: AgentSendFailure | null = null;
    let accepted = false;
    try {
      const response = await fetch('/api/agent/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: targetId,
          content,
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(webSearch ? { web_search: true } : {}),
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        try {
          await parseJsonResponse<unknown>(response);
          failure = { kind: 'error', message: `HTTP ${response.status}` };
        } catch (error) {
          const busy = error instanceof HttpResponseError && error.status === 409;
          failure = busy ? { kind: 'busy' } : { kind: 'error', message: getErrorMessage(error) };
        }
        return failure;
      }
      accepted = true;
      if (!response.body) {
        failure = { kind: 'interrupted', message: '' };
        return failure;
      }
      await readAgentStream(response.body, event => {
        pendingEventsRef.current.push(event);
        scheduleFlush();
      });
      flushPendingEvents();
    } catch (error) {
      flushPendingEvents();
      if (!accepted && !controller.signal.aborted) {
        const message = getErrorMessage(error);
        failure = { kind: 'error', message };
        setLive(prev => (prev ? { ...prev, error: message } : prev));
      }
    } finally {
      flushPendingEvents();
      // 收尾期间若已开始了新一轮，旧轮不得清掉或覆盖新一轮的实时内容
      if (liveTurnTokenRef.current === turnToken) {
        controllerRef.current = null;
        streamSessionRef.current = null;
        if (currentIdRef.current === targetId) {
          if (accepted || !failure) {
            const next = await load(targetId);
            flushPendingEvents();
            // 只有读到本轮已结束的最新历史才清实时内容；重读失败或服务端仍在跑且有已流出内容时保留末段，由轮询接管交接
            if (liveTurnTokenRef.current === turnToken) {
              if (next && !next.running) {
                retainedDetailRef.current = null;
                setLive(null);
              } else {
                setLive(prev => {
                  if (!prev || prev.segments.length === 0) return null;
                  retainedDetailRef.current = next ?? detailRef.current;
                  return { ...prev, finished: true };
                });
              }
            }
          } else {
            // 请求未被接受：重读历史与还原草稿都不能延迟，立即收起本轮临时实时块
            void load(targetId);
            setLive(null);
          }
        } else if (accepted || !failure) {
          // 已切到别的会话：保留本流内容供切回时查看（若服务端仍在跑，切回后由 serverRunning 轮询接管）
          retainedDetailRef.current = detailRef.current;
          setLive(prev => (prev && prev.sessionId === targetId ? { ...prev, finished: true } : prev));
        } else {
          setLive(null);
        }
      } else {
        controllerRef.current = null;
        streamSessionRef.current = null;
        if (currentIdRef.current === targetId) void load(targetId);
      }
      if (accepted || !failure) onTurnFinishedRef.current?.();
    }
    return failure;
  }, [flushPendingEvents, load, scheduleFlush]);

  /** 压缩本身不添加主人消息，也不自动发送下一轮。与发送共用本页操作约束。 */
  const compact = useCallback(async (targetId: string): Promise<boolean | null> => {
    if (controllerRef.current) throw new Error('这个会话正在运行，请先停止');
    const controller = new AbortController();
    controllerRef.current = controller;
    streamSessionRef.current = targetId;
    historyRequestRef.current += 1;
    setCompactTarget(targetId);
    try {
      const result = await parseJsonResponse<{ compacted: boolean }>(await fetch(
        `/api/agent/sessions/${encodeURIComponent(targetId)}/compact`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal },
      ));
      return result.compacted;
    } catch (error) {
      if (controller.signal.aborted) return null;
      throw error;
    } finally {
      controllerRef.current = null;
      streamSessionRef.current = null;
      if (currentIdRef.current === targetId) await load(targetId);
      setCompactTarget(null);
      onTurnFinishedRef.current?.();
    }
  }, [load]);

  /** 撤回最近一次压缩；成功与否都按库里的历史刷新。 */
  const undoCompaction = useCallback(async (targetId: string, messageId: number): Promise<void> => {
    try {
      await parseJsonResponse<{ success: boolean }>(await fetch(
        `/api/agent/sessions/${encodeURIComponent(targetId)}/compact`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message_id: messageId }),
        },
      ));
    } finally {
      if (currentIdRef.current === targetId) await load(targetId);
    }
  }, [load]);

  /**
   * 停止总是请服务端中止：断开连接不会让这一轮停下。本页持有当前会话的流时同时放掉它，
   * 由发送收尾时的读取和 running 轮询等服务端写完中断记录。
   */
  const stop = useCallback(() => {
    const id = currentIdRef.current;
    if (!id) return;
    const holdsStream = controllerRef.current !== null && streamSessionRef.current === id;
    // 写请求必须带 JSON Content-Type：设了访问密码时 proxy 的 CSRF 校验会以 415 拒绝其它类型
    void fetch(`/api/agent/sessions/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    })
      .catch(() => undefined)
      .finally(() => {
        if (!holdsStream && currentIdRef.current === id) void load(id);
      });
    if (holdsStream) controllerRef.current?.abort();
  }, [load]);

  const visibleLive = live && live.sessionId === sessionId ? live : null;
  // 只依赖基线数字：流式文本每来一段都会换 live 对象，不能每次都重排整段历史
  const liveBaseline = visibleLive ? visibleLive.afterMessageId : null;
  const visibleDetail = useMemo(() => {
    if (!currentDetail || liveBaseline === null) return currentDetail;
    if (!currentDetail.messages.some(message => message.id > liveBaseline)) return currentDetail;
    return { ...currentDetail, messages: currentDetail.messages.filter(message => message.id <= liveBaseline) };
  }, [currentDetail, liveBaseline]);

  return {
    detail: visibleDetail,
    /** 当前会话的上下文占用：本轮进行中用实时值，否则用最近读到的历史里的值 */
    context: visibleLive?.context ?? currentDetail?.context ?? null,
    loadError: loadError && loadError.sessionId === sessionId ? loadError : null,
    live: visibleLive,
    /** 本页有一条流在进行（可能属于别的会话） */
    sending,
    compacting: compactTarget === sessionId && compactTarget !== null,
    serverRunning,
    send,
    compact,
    undoCompaction,
    stop,
    reload: () => (sessionId ? load(sessionId) : Promise.resolve()),
  };
}
