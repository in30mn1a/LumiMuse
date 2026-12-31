import type { RealUsage } from '@/components/chat/TokenBreakdownModal';
import type { ReplySuggestionParseStatus, ReplySuggestions, ReplySuggestionStatus } from '@/lib/reply-suggestions';

export type ReplySuggestionFailureReason = Exclude<ReplySuggestionParseStatus, 'parsed'> | 'request_failed';

export type StreamAbortReason = 'user' | 'deleted';

export type ActiveChatContext = {
  readonly characterId: string | null;
  readonly convId: string | null;
};

export type StreamingSpeaker = {
  readonly characterId: string;
  readonly name: string;
  readonly avatarUrl: string | null;
};

export type ConvRuntimeSnapshot = {
  readonly streaming: boolean;
  readonly streamToken: number;
  readonly streamingText: string;
  readonly streamingSpeaker: StreamingSpeaker | null;
  readonly regenerateAssistantId: string | null;
  readonly insertAfterUserId: string | null;
  readonly webSearching: boolean;
  readonly streamingUsage: RealUsage | null;
  readonly replySuggestions: (ReplySuggestions & { sourceContent: string }) | null;
  readonly replySuggestionStatus: ReplySuggestionStatus;
  readonly replySuggestionFailureReason: ReplySuggestionFailureReason | null;
  readonly replySuggestionTargetId: string | null;
  readonly summarizing: boolean;
  readonly seedingGreeting: boolean;
  readonly loadingOlder: boolean;
};

export type CharRuntimeFlags = {
  readonly creating: boolean;
  readonly duplicating: boolean;
  readonly reordering: boolean;
};

export type BeginStreamOptions = {
  regenerateAssistantId?: string;
  insertAfterUserMessageId?: string;
};

export type FinishStreamOptions = {
  clearRegenerationState?: boolean;
  replySuggestions?: ConvRuntimeSnapshot['replySuggestions'];
  replySuggestionStatus?: ReplySuggestionStatus;
  replySuggestionFailureReason?: ReplySuggestionFailureReason | null;
  replySuggestionTargetId?: string | null;
};

export type FinishSuggestionRefreshOptions = {
  token: number;
  status: Exclude<ReplySuggestionStatus, 'loading'>;
  replySuggestions?: ConvRuntimeSnapshot['replySuggestions'];
  failureReason?: ReplySuggestionFailureReason | null;
  targetMessageId?: string | null;
};

export type ChatRuntimeScheduler = {
  raf(callback: () => void): number;
  cancelRaf(handle: number): void;
};

export const IDLE_ACTIVE_CONTEXT: ActiveChatContext = Object.freeze({
  characterId: null,
  convId: null,
});

export const IDLE_CONV_RUNTIME: ConvRuntimeSnapshot = Object.freeze({
  streaming: false,
  streamToken: 0,
  streamingText: '',
  streamingSpeaker: null,
  regenerateAssistantId: null,
  insertAfterUserId: null,
  webSearching: false,
  streamingUsage: null,
  replySuggestions: null,
  replySuggestionStatus: 'idle',
  replySuggestionFailureReason: null,
  replySuggestionTargetId: null,
  summarizing: false,
  seedingGreeting: false,
  loadingOlder: false,
});

export const IDLE_CHAR_FLAGS: CharRuntimeFlags = Object.freeze({
  creating: false,
  duplicating: false,
  reordering: false,
});

function createDefaultScheduler(): ChatRuntimeScheduler {
  return {
    raf(callback) {
      if (typeof globalThis.requestAnimationFrame === 'function') {
        return globalThis.requestAnimationFrame(callback);
      }
      return Number(setTimeout(callback, 16));
    },
    cancelRaf(handle) {
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(handle);
        return;
      }
      clearTimeout(handle);
    },
  };
}

function isIdleConvRuntime(entry: ConvRuntimeSnapshot): boolean {
  return !entry.streaming
    && entry.streamToken === 0
    && entry.streamingText === ''
    && entry.streamingSpeaker === null
    && entry.regenerateAssistantId === null
    && entry.insertAfterUserId === null
    && !entry.webSearching
    && entry.streamingUsage === null
    && entry.replySuggestions === null
    && entry.replySuggestionStatus === 'idle'
    && entry.replySuggestionFailureReason === null
    && entry.replySuggestionTargetId === null
    && !entry.summarizing
    && !entry.seedingGreeting
    && !entry.loadingOlder;
}

function isIdleCharFlags(flags: CharRuntimeFlags): boolean {
  return !flags.creating && !flags.duplicating && !flags.reordering;
}

export type ChatRuntimeStore = {
  getActiveContext(): ActiveChatContext;
  getServerActiveContext(): ActiveChatContext;
  setActiveContext(characterId: string | null, convId: string | null): void;
  setActiveConvId(convId: string | null): void;
  subscribeActive(listener: () => void): () => void;

  getConvSnapshot(convId: string | null): ConvRuntimeSnapshot;
  getServerConvSnapshot(): ConvRuntimeSnapshot;
  subscribeConv(convId: string | null, listener: () => void): () => void;

  getStreamingText(convId: string | null): string;
  getServerStreamingText(): string;
  subscribeStreamingText(convId: string | null, listener: () => void): () => void;

  /** 流式气泡 DOM 提交完成后同步通知（在同一帧内、浏览器绘制前），供贴底跟随直接写 scrollTop。 */
  subscribeStreamingCommit(listener: () => void): () => void;
  notifyStreamingCommit(): void;

  isStreaming(convId: string | null): boolean;
  canBeginSend(convId: string | null, characterId: string | null): boolean;

  getCharFlags(characterId: string | null): CharRuntimeFlags;
  getServerCharFlags(): CharRuntimeFlags;
  setCharFlag(characterId: string, key: keyof CharRuntimeFlags, value: boolean): void;
  subscribeCharFlags(characterId: string | null, listener: () => void): () => void;

  beginStream(convId: string, options?: BeginStreamOptions): { controller: AbortController; token: number };
  scheduleStreamingText(convId: string, text: string, token?: number): void;
  setStreamingSpeaker(convId: string, speaker: StreamingSpeaker | null, token?: number): void;
  setWebSearching(convId: string, searching: boolean, token?: number): void;
  setStreamingUsage(convId: string, usage: RealUsage | null, token?: number): void;
  clearStreamingUsage(convId: string): void;
  finishStream(convId: string, options?: FinishStreamOptions & { token?: number }): void;
  abortStream(convId: string | null, reason?: StreamAbortReason): boolean;
  getAbortReason(convId: string, token: number): StreamAbortReason | null;

  beginSuggestionRefresh(convId: string, targetMessageId: string): { controller: AbortController; token: number };
  finishSuggestionRefresh(convId: string, options: FinishSuggestionRefreshOptions): void;
  abortSuggestionRefresh(convId: string | null): boolean;

  setConvFlag(convId: string, key: 'summarizing' | 'seedingGreeting' | 'loadingOlder', value: boolean): void;
  clearConversationRuntime(convId: string): void;
  reset(): void;
};

/**
 * 纯 TypeScript 聊天前端运行态容器（零 React 依赖、可实例化测试）。
 * 统一托管：
 * - 当前活跃角色与对话指针（消除跨 hook 的多份 activeConvIdRef / characterRef 影子）
 * - 每对话独立的并发流状态、RAF 文本缓冲、AbortController 与中止原因（user / deleted）
 * - 每对话独立的联网搜索态、SSE 用量、总结/开场白写入/翻页中标志
 * - 每角色独立的创建/复制/排序并发锁
 */
export function createChatRuntimeStore(scheduler: ChatRuntimeScheduler = createDefaultScheduler()): ChatRuntimeStore {
  let activeContext: ActiveChatContext = IDLE_ACTIVE_CONTEXT;
  const convEntries = new Map<string, ConvRuntimeSnapshot>();
  const charEntries = new Map<string, CharRuntimeFlags>();
  const abortControllers = new Map<string, { controller: AbortController; token: number }>();
  const suggestionAbortControllers = new Map<string, { controller: AbortController; token: number }>();
  const abortReasons = new Map<string, StreamAbortReason>();
  const pendingTextByConv = new Map<string, { token: number; text: string }>();
  let rafHandle: number | null = null;
  let nextStreamToken = 1;
  let nextSuggestionToken = 1;

  const activeListeners = new Set<() => void>();
  const convListeners = new Map<string, Set<() => void>>();
  const streamingTextListeners = new Map<string, Set<() => void>>();
  const streamingCommitListeners = new Set<() => void>();
  const charListeners = new Map<string, Set<() => void>>();

  const emitSet = (set: Set<() => void>) => {
    for (const listener of [...set]) listener();
  };

  const emitConv = (convId: string) => {
    const set = convListeners.get(convId);
    if (set) emitSet(set);
  };

  const emitStreamingText = (convId: string) => {
    const set = streamingTextListeners.get(convId);
    if (set) emitSet(set);
  };

  const emitChar = (characterId: string) => {
    const set = charListeners.get(characterId);
    if (set) emitSet(set);
  };

  const cancelPendingRafIfEmpty = () => {
    if (pendingTextByConv.size === 0 && rafHandle !== null) {
      scheduler.cancelRaf(rafHandle);
      rafHandle = null;
    }
  };

  const cancelPendingTextForConv = (convId: string) => {
    if (pendingTextByConv.delete(convId)) {
      cancelPendingRafIfEmpty();
    }
  };

  const writeConvEntry = (convId: string, next: ConvRuntimeSnapshot) => {
    const prev = convEntries.get(convId) ?? IDLE_CONV_RUNTIME;
    const textChanged = prev.streamingText !== next.streamingText;
    const coarseChanged =
      prev.streaming !== next.streaming
      || prev.streamToken !== next.streamToken
      || prev.streamingSpeaker !== next.streamingSpeaker
      || prev.regenerateAssistantId !== next.regenerateAssistantId
      || prev.insertAfterUserId !== next.insertAfterUserId
      || prev.webSearching !== next.webSearching
      || prev.streamingUsage !== next.streamingUsage
      || prev.replySuggestions !== next.replySuggestions
      || prev.replySuggestionStatus !== next.replySuggestionStatus
      || prev.replySuggestionFailureReason !== next.replySuggestionFailureReason
      || prev.replySuggestionTargetId !== next.replySuggestionTargetId
      || prev.summarizing !== next.summarizing
      || prev.seedingGreeting !== next.seedingGreeting
      || prev.loadingOlder !== next.loadingOlder;
    if (!coarseChanged && !textChanged) {
      return;
    }
    if (isIdleConvRuntime(next)) {
      convEntries.delete(convId);
    } else {
      convEntries.set(convId, next);
    }
    if (coarseChanged) emitConv(convId);
    if (textChanged) emitStreamingText(convId);
  };

  const patchConvEntry = (convId: string, patch: Partial<ConvRuntimeSnapshot>) => {
    const prev = convEntries.get(convId) ?? IDLE_CONV_RUNTIME;
    writeConvEntry(convId, { ...prev, ...patch });
  };

  const isStreaming = (convId: string | null) => Boolean(convId && convEntries.get(convId)?.streaming);

  const matchesStreamToken = (convId: string, token?: number): boolean => {
    const current = convEntries.get(convId);
    if (!current || !current.streaming) return false;
    return token === undefined || current.streamToken === token;
  };

  const flushPendingText = () => {
    rafHandle = null;
    if (pendingTextByConv.size === 0) return;
    const batch = [...pendingTextByConv.entries()];
    pendingTextByConv.clear();
    for (const [convId, pending] of batch) {
      const current = convEntries.get(convId);
      if (!current || !current.streaming || current.streamToken !== pending.token) continue;
      if (current.streamingText === pending.text) continue;
      writeConvEntry(convId, { ...current, streamingText: pending.text });
    }
  };

  const abortReasonKey = (convId: string, token: number) => `${convId}:${token}`;

  const abortSuggestionRefreshInternal = (convId: string | null, resetLoadingStatus = true): boolean => {
    if (!convId) return false;
    const tracked = suggestionAbortControllers.get(convId);
    if (!tracked) return false;
    suggestionAbortControllers.delete(convId);
    tracked.controller.abort();
    if (resetLoadingStatus) {
      const current = convEntries.get(convId);
      if (current && current.replySuggestionStatus === 'loading') {
        patchConvEntry(convId, {
          replySuggestionStatus: current.replySuggestions ? 'ready' : 'idle',
          replySuggestionFailureReason: null,
          replySuggestionTargetId: current.replySuggestions?.messageId ?? null,
        });
      }
    }
    return true;
  };

  const setActiveContext = (characterId: string | null, convId: string | null) => {
    if (activeContext.characterId === characterId && activeContext.convId === convId) return;
    const previousConvId = activeContext.convId;
    if (previousConvId && previousConvId !== convId) {
      abortSuggestionRefreshInternal(previousConvId);
    }
    activeContext = (characterId === null && convId === null)
      ? IDLE_ACTIVE_CONTEXT
      : Object.freeze({ characterId, convId });
    emitSet(activeListeners);
  };

  return {
    getActiveContext() {
      return activeContext;
    },

    getServerActiveContext() {
      return IDLE_ACTIVE_CONTEXT;
    },

    setActiveContext,

    setActiveConvId(convId) {
      setActiveContext(activeContext.characterId, convId);
    },

    subscribeActive(listener) {
      activeListeners.add(listener);
      return () => {
        activeListeners.delete(listener);
      };
    },

    getConvSnapshot(convId) {
      if (!convId) return IDLE_CONV_RUNTIME;
      return convEntries.get(convId) ?? IDLE_CONV_RUNTIME;
    },

    getServerConvSnapshot() {
      return IDLE_CONV_RUNTIME;
    },

    subscribeConv(convId, listener) {
      if (!convId) return () => {};
      let set = convListeners.get(convId);
      if (!set) {
        set = new Set();
        convListeners.set(convId, set);
      }
      set.add(listener);
      return () => {
        const current = convListeners.get(convId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) {
          convListeners.delete(convId);
        }
      };
    },

    getStreamingText(convId) {
      if (!convId) return '';
      return convEntries.get(convId)?.streamingText ?? '';
    },

    getServerStreamingText() {
      return '';
    },

    subscribeStreamingText(convId, listener) {
      if (!convId) return () => {};
      let set = streamingTextListeners.get(convId);
      if (!set) {
        set = new Set();
        streamingTextListeners.set(convId, set);
      }
      set.add(listener);
      return () => {
        const current = streamingTextListeners.get(convId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) {
          streamingTextListeners.delete(convId);
        }
      };
    },

    subscribeStreamingCommit(listener) {
      streamingCommitListeners.add(listener);
      return () => {
        streamingCommitListeners.delete(listener);
      };
    },

    notifyStreamingCommit() {
      emitSet(streamingCommitListeners);
    },

    isStreaming,

    canBeginSend(convId, characterId) {
      // 同一帧内的重复点击也必须读到刚开始的流。角色创建锁只阻止重复建会话。
      if (convId) return !isStreaming(convId);
      return !characterId || !charEntries.get(characterId)?.creating;
    },

    getCharFlags(characterId) {
      if (!characterId) return IDLE_CHAR_FLAGS;
      return charEntries.get(characterId) ?? IDLE_CHAR_FLAGS;
    },

    getServerCharFlags() {
      return IDLE_CHAR_FLAGS;
    },

    setCharFlag(characterId, key, value) {
      const prev = charEntries.get(characterId) ?? IDLE_CHAR_FLAGS;
      if (prev[key] === value) return;
      const next: CharRuntimeFlags = { ...prev, [key]: value };
      if (isIdleCharFlags(next)) {
        charEntries.delete(characterId);
      } else {
        charEntries.set(characterId, next);
      }
      emitChar(characterId);
    },

    subscribeCharFlags(characterId, listener) {
      if (!characterId) return () => {};
      let set = charListeners.get(characterId);
      if (!set) {
        set = new Set();
        charListeners.set(characterId, set);
      }
      set.add(listener);
      return () => {
        const current = charListeners.get(characterId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) {
          charListeners.delete(characterId);
        }
      };
    },

    beginStream(convId, options) {
      cancelPendingTextForConv(convId);
      abortSuggestionRefreshInternal(convId, false);
      const token = nextStreamToken++;
      const controller = new AbortController();
      abortControllers.set(convId, { controller, token });

      const targetId = options?.regenerateAssistantId ?? null;
      const insertAfterId = targetId ? null : (options?.insertAfterUserMessageId ?? null);

      patchConvEntry(convId, {
        streaming: true,
        streamToken: token,
        streamingText: '',
        streamingSpeaker: null,
        webSearching: false,
        streamingUsage: null,
        replySuggestions: null,
        replySuggestionStatus: 'idle',
        replySuggestionFailureReason: null,
        replySuggestionTargetId: null,
        regenerateAssistantId: targetId,
        insertAfterUserId: insertAfterId,
      });

      return { controller, token };
    },

    scheduleStreamingText(convId, text, token) {
      const current = convEntries.get(convId);
      if (!current || !current.streaming) return;
      if (token !== undefined && current.streamToken !== token) return;
      pendingTextByConv.set(convId, { token: current.streamToken, text });
      if (rafHandle === null) {
        rafHandle = scheduler.raf(flushPendingText);
      }
    },

    setStreamingSpeaker(convId, speaker, token) {
      if (!matchesStreamToken(convId, token)) return;
      patchConvEntry(convId, { streamingSpeaker: speaker });
    },

    setWebSearching(convId, searching, token) {
      if (!matchesStreamToken(convId, token)) return;
      patchConvEntry(convId, { webSearching: searching });
    },

    setStreamingUsage(convId, usage, token) {
      if (token !== undefined && !matchesStreamToken(convId, token)) return;
      patchConvEntry(convId, { streamingUsage: usage });
    },

    clearStreamingUsage(convId) {
      const current = convEntries.get(convId);
      if (!current || current.streamingUsage === null) return;
      writeConvEntry(convId, { ...current, streamingUsage: null });
    },

    finishStream(convId, options) {
      const current = convEntries.get(convId);
      const expectedToken = options?.token;
      if (expectedToken !== undefined) {
        abortReasons.delete(abortReasonKey(convId, expectedToken));
      }
      if (!current) {
        if (expectedToken === undefined) abortControllers.delete(convId);
        return;
      }
      if (expectedToken !== undefined && current.streamToken !== expectedToken) {
        // 已有更新的流占用了该对话，旧流的迟到收尾不得清理新流状态。
        return;
      }

      cancelPendingTextForConv(convId);
      const tracked = abortControllers.get(convId);
      if (!tracked || expectedToken === undefined || tracked.token === expectedToken) {
        abortControllers.delete(convId);
      }
      if (current.streamToken !== 0) {
        abortReasons.delete(abortReasonKey(convId, current.streamToken));
      }

      const nextSuggestions = options?.replySuggestions ?? null;
      const nextSuggestionStatus: ReplySuggestionStatus = nextSuggestions
        ? 'ready'
        : (options?.replySuggestionStatus ?? 'idle');
      const nextFailureReason = nextSuggestionStatus === 'error'
        ? (options?.replySuggestionFailureReason ?? null)
        : null;
      const nextTargetId = nextSuggestions
        ? nextSuggestions.messageId
        : nextSuggestionStatus === 'error'
          ? (options?.replySuggestionTargetId ?? null)
          : null;

      patchConvEntry(convId, {
        streaming: false,
        streamToken: 0,
        streamingText: '',
        streamingSpeaker: null,
        webSearching: false,
        replySuggestions: nextSuggestions,
        replySuggestionStatus: nextSuggestionStatus,
        replySuggestionFailureReason: nextFailureReason,
        replySuggestionTargetId: nextTargetId,
        ...(options?.clearRegenerationState
          ? { regenerateAssistantId: null, insertAfterUserId: null }
          : {}),
      });
    },

    abortStream(convId, reason = 'user') {
      if (!convId) return false;
      const tracked = abortControllers.get(convId);
      if (!tracked) return false;
      const { controller, token } = tracked;
      abortReasons.set(abortReasonKey(convId, token), reason);
      if (reason === 'deleted') {
        cancelPendingTextForConv(convId);
        abortSuggestionRefreshInternal(convId, false);
        abortControllers.delete(convId);
        patchConvEntry(convId, {
          streaming: false,
          streamToken: 0,
          streamingText: '',
          streamingSpeaker: null,
          webSearching: false,
          streamingUsage: null,
          replySuggestions: null,
          replySuggestionStatus: 'idle',
          replySuggestionFailureReason: null,
          replySuggestionTargetId: null,
          regenerateAssistantId: null,
          insertAfterUserId: null,
          summarizing: false,
          seedingGreeting: false,
          loadingOlder: false,
        });
      }
      controller.abort();
      return true;
    },

    getAbortReason(convId, token) {
      return abortReasons.get(abortReasonKey(convId, token)) ?? null;
    },

    beginSuggestionRefresh(convId, targetMessageId) {
      abortSuggestionRefreshInternal(convId, false);
      const token = nextSuggestionToken++;
      const controller = new AbortController();
      suggestionAbortControllers.set(convId, { controller, token });
      const prev = convEntries.get(convId);
      // 刷新期间保留旧建议：只对齐仍属于当前目标的旧建议归属，不清空内容。
      const keepSuggestions = prev?.replySuggestions && prev.replySuggestions.messageId === targetMessageId
        ? prev.replySuggestions
        : null;
      patchConvEntry(convId, {
        replySuggestions: keepSuggestions,
        replySuggestionStatus: 'loading',
        replySuggestionFailureReason: null,
        replySuggestionTargetId: targetMessageId,
      });
      return { controller, token };
    },

    finishSuggestionRefresh(convId, options) {
      const tracked = suggestionAbortControllers.get(convId);
      if (!tracked || tracked.token !== options.token) return;
      suggestionAbortControllers.delete(convId);
      if (isStreaming(convId)) return;
      const prev = convEntries.get(convId);
      // 只有成功才替换建议；失败/取消时原样保留原三条与对应归属，同时记录失败原因供提示展示。
      if (options.status !== 'ready' || !options.replySuggestions) {
        const keepSuggestions = prev?.replySuggestions ?? null;
        patchConvEntry(convId, {
          replySuggestions: keepSuggestions,
          replySuggestionStatus: options.status === 'error' ? 'error' : (keepSuggestions ? 'ready' : 'idle'),
          replySuggestionFailureReason: options.status === 'error' ? (options.failureReason ?? 'request_failed') : null,
          replySuggestionTargetId: keepSuggestions?.messageId ?? (options.status === 'error' ? (options.targetMessageId ?? null) : null),
        });
        return;
      }
      patchConvEntry(convId, {
        replySuggestions: options.replySuggestions,
        replySuggestionStatus: 'ready',
        replySuggestionFailureReason: null,
        replySuggestionTargetId: options.replySuggestions.messageId,
      });
    },

    abortSuggestionRefresh(convId) {
      return abortSuggestionRefreshInternal(convId);
    },

    setConvFlag(convId, key, value) {
      patchConvEntry(convId, { [key]: value });
    },

    clearConversationRuntime(convId) {
      cancelPendingTextForConv(convId);
      abortSuggestionRefreshInternal(convId, false);
      const tracked = abortControllers.get(convId);
      if (tracked) {
        abortReasons.delete(abortReasonKey(convId, tracked.token));
        abortControllers.delete(convId);
      }
      const prev = convEntries.get(convId);
      if (convEntries.delete(convId)) {
        emitConv(convId);
        if (prev && prev.streamingText !== '') emitStreamingText(convId);
      }
    },

    reset() {
      if (rafHandle !== null) {
        scheduler.cancelRaf(rafHandle);
        rafHandle = null;
      }
      pendingTextByConv.clear();
      for (const { controller } of abortControllers.values()) {
        controller.abort();
      }
      abortControllers.clear();
      for (const { controller } of suggestionAbortControllers.values()) {
        controller.abort();
      }
      suggestionAbortControllers.clear();
      abortReasons.clear();
      const prevConvEntries = [...convEntries.entries()];
      const prevCharIds = [...charEntries.keys()];
      const hadActive = activeContext !== IDLE_ACTIVE_CONTEXT;
      convEntries.clear();
      charEntries.clear();
      activeContext = IDLE_ACTIVE_CONTEXT;
      if (hadActive) emitSet(activeListeners);
      for (const [convId, prev] of prevConvEntries) {
        emitConv(convId);
        if (prev.streamingText !== '') emitStreamingText(convId);
      }
      for (const charId of prevCharIds) emitChar(charId);
    },
  };
}

export const chatRuntimeStore: ChatRuntimeStore = createChatRuntimeStore();
