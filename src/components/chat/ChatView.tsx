'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { ChatRoom, ChatRoomTurnMode, Message, ReasoningEffort, Settings } from '@/types';
import {
  planModelReasoningSwitch,
  rememberReasoningEffortForModel,
  resolveReasoningEffortForModel,
  sanitizeReasoningEffortByModel,
} from '@/lib/reasoning-effort';
import { sanitizePinnedModels, togglePinnedModel } from '@/lib/pinned-models';
import ChatInput, { type ChatInputHandle } from './ChatInput';
import ChatHeader from './ChatHeader';
import ChatToolbar from './ChatToolbar';
import ChatMessageList from './ChatMessageList';
import ChatModals from './ChatModals';
import MessageSelectionBar from './MessageSelectionBar';
import RoomParticipantBar from './RoomParticipantBar';
import ChatRoomEditorModal from '@/components/sidebar/ChatRoomEditorModal';
import type { DuplicateMode } from './DuplicateConvModal';
import type { TokenBreakdownItem, RealUsage, MemoryInjectionInfo, WorksCatalogInjectionInfo } from './TokenBreakdownModal';
import { ConversationDrawer } from './ConversationListPanels';
import { useTranslation } from '@/lib/i18n-context';
import { useChatSession, type ChatSessionOptions } from '@/hooks/chat/useChatSession';
import { useWebSearchToggle } from '@/hooks/chat/useWebSearchToggle';
import { formatTemplate } from '@/lib/i18n';
import { estimateClientTokens } from '@/lib/token-counter-client';
import { countSummaryContextTokens } from '@/lib/summary-context-tokens';
import { getVersionInfo } from '@/lib/chat-view-utils';
import {
  pruneSelectedIds,
  selectableMessageIds,
  toggleMessageSelection,
  type MessageSelection,
} from '@/lib/message-selection';
import { readRenderMarkdownCache, writeRenderMarkdownCache } from '@/lib/message-markdown';
import { getErrorMessage, parseJsonResponse } from '@/lib/http';
import { fetchExtractionStatus } from '@/lib/chat-stream-client';
import { loadCharacterImageList } from '@/lib/character-image-list-cache';
import { MenuIcon } from '@/components/ui/icons';
import type { SidebarChat } from '@/components/sidebar/CharacterList';
import { useToast } from '@/components/ui/Toast';
import ErrorBoundary from '@/components/ui/ErrorBoundary';
import ConfirmModal from '@/components/ui/ConfirmModal';

const ResetExtractionModal = dynamic(() => import('./ResetExtractionModal'));
const ImageManagerModal = dynamic(() => import('./ImageManagerModal'));
const TokenBreakdownModal = dynamic(() => import('./TokenBreakdownModal'));
const CharacterMemoriesModal = dynamic(() => import('./CharacterMemoriesModal'));
const BehaviorPillModal = dynamic(() => import('./BehaviorPillModal'));
const prefetchImageManagerModal = () => import('./ImageManagerModal');

/** 绑定发起时所属 { characterId, convId } 的操作弹窗；切角色或切对话时自动失效，防止误操作新对话。 */
type ScopedModal =
  | { kind: 'rename-conv'; characterId: string; convId: string; title: string }
  | { kind: 'delete-conv'; characterId: string; convId: string }
  | { kind: 'duplicate-conv'; characterId: string; convId: string; upToMessageId?: string }
  | { kind: 'reset-extraction'; characterId: string; convId: string }
  | { kind: 'delete-message'; characterId: string; convId: string; messageId: string }
  | { kind: 'delete-web-search'; characterId: string; convId: string; messageId: string; searchId: string | null }
  | null;

interface Props extends ChatSessionOptions {
  /** 角色详情加载失败时的错误说明（摘要已显示但设定未就绪） */
  characterDetailError?: string | null;
  onRetryCharacterDetail?: () => void;
  onOpenSidebar?: () => void;
  onOpenSearch?: () => void;
  /** 从图片管理跳到图片所在的消息（可能属于同角色的另一段对话） */
  onJumpToImage?: (conversationId: string, messageId: string, imageId: string) => void;
  /** 把当前角色的对话列表与操作交给侧栏展示；没有角色时回传 null。必须是稳定引用。 */
  onSidebarChatChange?: (chat: SidebarChat | null) => void;
  onRoomUpdated?: (room: ChatRoom) => void;
  onRoomDeleted?: (roomId: string) => void;
}

function useChatRoomControls({
  character,
  room,
  onRoomUpdated,
  showToast,
  t,
}: {
  character: ChatSessionOptions['character'];
  room: ChatRoom | null;
  onRoomUpdated?: (room: ChatRoom) => void;
  showToast: (message: string, type?: 'error' | 'info' | 'success') => void;
  t: (key: string) => string;
}) {
  const [roomEditorOpen, setRoomEditorOpen] = useState(false);
  const [selectedSpeakerState, setSelectedSpeakerState] = useState<{ roomId: string; speakerId: string | null }>({
    roomId: '',
    speakerId: null,
  });

  const roomId = room?.id ?? null;
  const selectedSpeakerId = roomId && selectedSpeakerState.roomId === roomId
    ? selectedSpeakerState.speakerId
    : null;
  const setSelectedSpeakerId = useCallback((speakerId: string | null) => {
    setSelectedSpeakerState({ roomId: roomId ?? '', speakerId });
  }, [roomId]);

  const speakerLookup = useMemo(() => {
    const map = new Map<string, { name: string; avatar_url: string | null }>();
    if (room) {
      for (const member of room.members) {
        map.set(member.character_id, {
          name: member.name,
          avatar_url: member.avatar_url,
        });
      }
    }
    if (character) {
      map.set(character.id, { name: character.name, avatar_url: character.avatar_url });
    }
    return map;
  }, [character, room]);

  const handleChangeRoomTurnMode = useCallback(async (mode: ChatRoomTurnMode) => {
    if (!room || room.turn_mode === mode) return;
    try {
      const updated = await parseJsonResponse<ChatRoom>(await fetch(`/api/chat-rooms/${encodeURIComponent(room.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ turn_mode: mode }),
      }));
      onRoomUpdated?.(updated);
    } catch (err) {
      showToast(`${t('common.operationFailed')}: ${getErrorMessage(err)}`, 'error');
    }
  }, [onRoomUpdated, room, showToast, t]);

  const targetSpeakerMember = room && selectedSpeakerId
    ? room.members.find(m => m.character_id === selectedSpeakerId && !m.muted)
    : undefined;
  const targetSpeaker = targetSpeakerMember
    ? { id: targetSpeakerMember.character_id, name: targetSpeakerMember.name }
    : null;

  return {
    roomId,
    roomEditorOpen,
    setRoomEditorOpen,
    selectedSpeakerId,
    setSelectedSpeakerId,
    speakerLookup,
    handleChangeRoomTurnMode,
    targetSpeaker,
  };
}

function ChatEmptyState({ onOpenSidebar, t }: { onOpenSidebar?: () => void; t: (key: string) => string }) {
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col items-center justify-center px-4 py-4">
      {/* 移动/平板竖屏侧边栏入口（lg 以下） */}
      {onOpenSidebar && (
        <div className="absolute left-1 top-1.5 lg:hidden">
          <button
            onClick={onOpenSidebar}
            className="flex min-h-11 min-w-11 items-center justify-center rounded-xl text-text-secondary hover:bg-surface-2"
            aria-label={t('chat.openCharacterList')}
          >
            <MenuIcon className="h-5 w-5" />
          </button>
        </div>
      )}
      <div className="relative flex -translate-y-16 flex-col items-center md:translate-y-0">
        <h1
          className="home-title text-4xl font-semibold tracking-tight text-accent-dark md:text-5xl"
          style={{ fontFamily: 'var(--font-display)' }}
        >
          LumiMuse
        </h1>
        <p className="mt-5 text-base leading-relaxed text-text-muted md:text-lg">
          {t('chat.homeTagline')}
        </p>
      </div>
    </div>
  );
}

export default function ChatView({
  characterDetailError,
  onRetryCharacterDetail,
  onOpenSidebar,
  onOpenSearch,
  onJumpToImage,
  onSidebarChatChange,
  onRoomUpdated,
  onRoomDeleted,
  ...sessionOptions
}: Props) {
  const { character, room = null } = sessionOptions;
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [showTimestamps, setShowTimestamps] = useState(true);
  const [renderMarkdown, setRenderMarkdown] = useState(readRenderMarkdownCache);
  // undefined 表示 /api/settings 尚未返回；空串才是已加载但未设置显示名。
  const [userName, setUserName] = useState<string | undefined>(undefined);
  const [clientTimezone, setClientTimezone] = useState('');
  const [currentModel, setCurrentModel] = useState('');
  // 思考强度：'default' 时请求体不发送 reasoning_effort 字段
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('default');
  const [reasoningEffortByModel, setReasoningEffortByModel] = useState<Record<string, ReasoningEffort>>({});
  const [pinnedModels, setPinnedModels] = useState<string[]>([]);
  // 记忆包 token 预算（后端 trimByTokenBudget 的裁剪上限）与记忆注入开关，用于前端估算实际注入量
  const [memoryPackageBudget, setMemoryPackageBudget] = useState(12000);
  const [memoryInjectEnabled, setMemoryInjectEnabled] = useState(true);
  // limit_inject=false（关闭增强记忆）时全量注入 active 记忆，不受 budget 裁剪
  const [limitInject, setLimitInject] = useState(false);

  const [scopedModal, setScopedModal] = useState<ScopedModal>(null);
  const [deletingMessage, setDeletingMessage] = useState(false);
  const [deletingWebSearch, setDeletingWebSearch] = useState(false);
  // 多选删除：选择集合绑定发起时的对话，切换对话后自动退出，无需 effect 清理
  const [messageSelection, setMessageSelection] = useState<MessageSelection | null>(null);
  const [batchDeleteConfirmOpen, setBatchDeleteConfirmOpen] = useState(false);
  const [batchDeletingMessages, setBatchDeletingMessages] = useState(false);

  const [memoriesOpen, setMemoriesOpen] = useState(false);
  const [convDrawerOpen, setConvDrawerOpen] = useState(false);
  const [imageManagerOpen, setImageManagerOpen] = useState(false);
  const [tokenBreakdownOpen, setTokenBreakdownOpen] = useState(false);
  const [pillsOpen, setPillsOpen] = useState(false);
  // 设置里启用了联网搜索，输入框才显示「联网」按钮
  const [webSearchAvailable, setWebSearchAvailable] = useState(false);
  const [webSearchEnabled, setWebSearchEnabled] = useWebSearchToggle();

  const {
    roomId,
    roomEditorOpen,
    setRoomEditorOpen,
    selectedSpeakerId,
    setSelectedSpeakerId,
    speakerLookup,
    handleChangeRoomTurnMode,
    targetSpeaker,
  } = useChatRoomControls({ character, room, onRoomUpdated, showToast, t });

  const singleCharacterId = character?.id ?? null;
  const characterId = roomId ? `room:${roomId}` : singleCharacterId;

  // 进入角色页即预热：图库列表 API + 弹窗 chunk + 首屏缩略图 HTTP cache
  useEffect(() => {
    if (!singleCharacterId) return;
    void loadCharacterImageList(singleCharacterId).catch(() => {
      // 预热失败静默：打开弹窗时仍会走正式加载路径
    });
    void prefetchImageManagerModal();
  }, [singleCharacterId]);

  const { activeConversation, navigation, status, messageList, pill, actions } = useChatSession({
    ...sessionOptions,
    userName,
    clientTimezone,
  });
  const { activeConvId, conversations, onSelect: requestConversationSelection, onNewChat: requestNewChat } = navigation;
  const { visibleMessages, isStreamingHere } = messageList;
  const {
    conversationLoadError, initialMessagesError, memories, memoryExtractStatus,
    serverUnextractedCount, serverTotalTokens, streamingUsage,
  } = status;
  const { getActiveContext, handleSummarize, isMessageListNearBottom, scrollToBottom } = actions;
  const openConvDrawer = useCallback(() => setConvDrawerOpen(true), []);
  const chatInputRef = useRef<ChatInputHandle>(null);
  const handleInsertQuickReply = useCallback((text: string) => {
    chatInputRef.current?.insertDraft(text);
  }, []);

  useEffect(() => {
    onSidebarChatChange?.(singleCharacterId ? {
      characterId: singleCharacterId,
      conversations,
      activeConversationId: activeConvId,
      onSelectConversation: requestConversationSelection,
      onNewChat: requestNewChat,
      onShowAll: openConvDrawer,
    } : null);
  }, [activeConvId, conversations, onSidebarChatChange, openConvDrawer, requestConversationSelection, requestNewChat, singleCharacterId]);

  // 切角色或切对话时，发起自旧上下文的操作确认框立即失效关闭，避免误删/误改新对话
  if (scopedModal !== null && (scopedModal.characterId !== characterId || scopedModal.convId !== activeConvId)) {
    setScopedModal(null);
  }
  const activeScopedModal = scopedModal !== null
    && scopedModal.characterId === characterId
    && scopedModal.convId === activeConvId
    ? scopedModal
    : null;

  const versionInfoByMessageId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof getVersionInfo>>();
    for (const message of visibleMessages) {
      map.set(message.id, getVersionInfo(message));
    }
    return map;
  }, [visibleMessages]);

  const requestDeleteMessage = useCallback((id: string) => {
    const { characterId: currentCharId, convId: currentConvId } = getActiveContext();
    if (!currentCharId || !currentConvId) return;
    setScopedModal({ kind: 'delete-message', characterId: currentCharId, convId: currentConvId, messageId: id });
  }, [getActiveContext]);

  const requestBranchFromMessage = useCallback((messageId: string) => {
    if (isStreamingHere || status.duplicating) return;
    const { characterId: currentCharId, convId: currentConvId } = getActiveContext();
    if (!currentCharId || !currentConvId) return;
    setScopedModal({ kind: 'duplicate-conv', characterId: currentCharId, convId: currentConvId, upToMessageId: messageId });
  }, [getActiveContext, isStreamingHere, status.duplicating]);

  const pendingDeleteMessageModal = activeScopedModal?.kind === 'delete-message' ? activeScopedModal : null;
  const pendingDeleteVersionInfo = pendingDeleteMessageModal
    ? versionInfoByMessageId.get(pendingDeleteMessageModal.messageId)
    : undefined;

  const confirmDeleteMessage = async () => {
    if (!pendingDeleteMessageModal) return;
    const { convId, messageId } = pendingDeleteMessageModal;
    setDeletingMessage(true);
    try {
      await actions.handleDeleteMessage(messageId, convId);
    } finally {
      setDeletingMessage(false);
      setScopedModal(prev => (
        prev?.kind === 'delete-message' && prev.convId === convId && prev.messageId === messageId ? null : prev
      ));
    }
  };

  const requestDeleteWebSearch = useCallback((id: string, searchId: string | null) => {
    const { characterId: currentCharId, convId: currentConvId } = getActiveContext();
    if (!currentCharId || !currentConvId) return;
    setScopedModal({ kind: 'delete-web-search', characterId: currentCharId, convId: currentConvId, messageId: id, searchId });
  }, [getActiveContext]);

  const pendingWebSearchDeleteModal = activeScopedModal?.kind === 'delete-web-search' ? activeScopedModal : null;

  const confirmDeleteWebSearch = async () => {
    if (!pendingWebSearchDeleteModal) return;
    const { convId, messageId, searchId } = pendingWebSearchDeleteModal;
    setDeletingWebSearch(true);
    try {
      await actions.handleDeleteWebSearch(messageId, searchId, convId);
    } finally {
      setDeletingWebSearch(false);
      setScopedModal(prev => prev === pendingWebSearchDeleteModal ? null : prev);
    }
  };

  // ── 多选删除 ──
  // 离开发起多选的对话即退出（渲染期间按上一轮状态调整，切回来不会残留选择）
  if (messageSelection !== null && messageSelection.conversationId !== activeConvId) {
    setMessageSelection(null);
    setBatchDeleteConfirmOpen(false);
  }
  const selectableIds = useMemo(() => selectableMessageIds(visibleMessages), [visibleMessages]);
  const selectingMessages = messageSelection !== null && messageSelection.conversationId === activeConvId;
  // 只认仍在列表里的已选项：刷新、翻页、被删后不残留
  const selectedMessageIds = useMemo(
    () => pruneSelectedIds(selectingMessages ? messageSelection.ids : new Set<string>(), selectableIds),
    [messageSelection, selectingMessages, selectableIds],
  );
  const selectedMessageIdSet = useMemo(() => new Set(selectedMessageIds), [selectedMessageIds]);
  const selectedHasVersions = selectedMessageIds.some(id => (versionInfoByMessageId.get(id)?.total ?? 1) > 1);

  const startMessageSelection = useCallback(() => {
    const currentConvId = getActiveContext().convId;
    if (!currentConvId) return;
    setMessageSelection({ conversationId: currentConvId, ids: new Set(), anchorId: null });
  }, [getActiveContext]);

  const exitMessageSelection = useCallback(() => {
    const followBottom = isMessageListNearBottom();
    setMessageSelection(null);
    setBatchDeleteConfirmOpen(false);
    if (followBottom) requestAnimationFrame(() => requestAnimationFrame(() => scrollToBottom('instant')));
  }, [isMessageListNearBottom, scrollToBottom]);

  const toggleSelectedMessage = useCallback((id: string, extendRange: boolean) => {
    setMessageSelection(prev => (prev ? toggleMessageSelection(prev, id, selectableIds, extendRange) : prev));
  }, [selectableIds]);

  const toggleSelectAllMessages = useCallback(() => {
    setMessageSelection(prev => {
      if (!prev) return prev;
      const allSelected = selectableIds.length > 0 && selectableIds.every(id => prev.ids.has(id));
      return { ...prev, ids: allSelected ? new Set() : new Set(selectableIds), anchorId: null };
    });
  }, [selectableIds]);

  const confirmBatchDeleteMessages = async () => {
    if (!selectingMessages || selectedMessageIds.length === 0 || batchDeletingMessages) return;
    const targetConvId = messageSelection.conversationId;
    setBatchDeletingMessages(true);
    try {
      const deletedCount = await actions.handleDeleteMessages(selectedMessageIds, targetConvId);
      if (deletedCount === null) return;
      exitMessageSelection();
      showToast(formatTemplate(t('message.batchDeleted'), { count: deletedCount }), 'success');
    } finally {
      setBatchDeletingMessages(false);
      setBatchDeleteConfirmOpen(false);
    }
  };

  const memoryCount = memories.length;

  const messageTokens = useMemo(() => {
    const localSum = countSummaryContextTokens(visibleMessages);
    const serverValue = serverTotalTokens && serverTotalTokens.convId === activeConvId ? serverTotalTokens.value : 0;
    return Math.max(localSum, serverValue);
  }, [visibleMessages, serverTotalTokens, activeConvId]);

  const systemPromptParts = useMemo(() => {
    // 摘要尚未带设定字段时返回 0，详情到达后 character 引用变化会立即重算真实值
    if (!character || !('system_prompt' in character)) {
      return { systemPrompt: 0, basicInfo: 0, personality: 0, scenario: 0, otherInfo: 0, exampleDialogue: 0 };
    }
    return {
      systemPrompt: character.system_prompt ? estimateClientTokens(character.system_prompt) : 0,
      basicInfo: character.basic_info ? estimateClientTokens(character.basic_info) : 0,
      personality: character.personality ? estimateClientTokens(character.personality) : 0,
      scenario: character.scenario ? estimateClientTokens(character.scenario) : 0,
      otherInfo: character.other_info ? estimateClientTokens(character.other_info) : 0,
      exampleDialogue: character.example_dialogue ? estimateClientTokens(character.example_dialogue) : 0,
    };
  }, [character]);

  const memoriesTokens = useMemo(() => {
    if (!memoryInjectEnabled || memories.length === 0) return 0;
    const memText = memories.map((m, i) => `${i + 1}. ${m.content}`).join('\n');
    const fullTokens = estimateClientTokens(memText);
    return limitInject ? Math.min(fullTokens, memoryPackageBudget) : fullTokens;
  }, [memories, memoryInjectEnabled, memoryPackageBudget, limitInject]);

  const lastWorksCatalogInjection = useMemo(
    () => extractLastWorksCatalogInjection(visibleMessages),
    [visibleMessages],
  );
  const worksCatalogTokens = memoryInjectEnabled ? (lastWorksCatalogInjection?.tokens ?? 0) : 0;

  const systemPromptTokens = useMemo(() => (
    systemPromptParts.systemPrompt
    + systemPromptParts.basicInfo
    + systemPromptParts.personality
    + systemPromptParts.scenario
    + systemPromptParts.otherInfo
    + systemPromptParts.exampleDialogue
    + memoriesTokens
    + worksCatalogTokens
  ), [systemPromptParts, memoriesTokens, worksCatalogTokens]);

  const estimatedTokenCount = messageTokens + systemPromptTokens;

  const tokenBreakdownItems = useMemo<TokenBreakdownItem[]>(() => [
    { labelKey: 'token.systemPrompt', tokens: systemPromptParts.systemPrompt },
    { labelKey: 'token.basicInfo', tokens: systemPromptParts.basicInfo },
    { labelKey: 'token.personality', tokens: systemPromptParts.personality },
    { labelKey: 'token.scenario', tokens: systemPromptParts.scenario },
    { labelKey: 'token.otherInfo', tokens: systemPromptParts.otherInfo },
    { labelKey: 'token.exampleDialogue', tokens: systemPromptParts.exampleDialogue },
    {
      labelKey: 'token.memories',
      tokens: memoriesTokens,
      detail: formatTemplate(t('token.memoriesDetail'), { count: memories.length }),
    },
    { labelKey: 'token.worksCatalog', tokens: worksCatalogTokens },
    { labelKey: 'token.messages', tokens: messageTokens },
  ], [systemPromptParts, memoriesTokens, worksCatalogTokens, messageTokens, memories.length, t]);

  const lastRealUsage = useMemo(
    () => streamingUsage ?? extractLastRealUsage(visibleMessages),
    [streamingUsage, visibleMessages],
  );
  const lastMemoryInjection = useMemo(
    () => extractLastMemoryInjection(visibleMessages),
    [visibleMessages],
  );

  const tokenCount = lastRealUsage ? lastRealUsage.prompt_tokens : estimatedTokenCount;
  const unextractedCount = serverUnextractedCount;

  // 模型与思考强度按操作顺序串行落库；失败回滚只认服务端最后确认的状态
  const modelSettingsWritesRef = useRef<{
    chain: Promise<void>;
    pending: number;
    failed: boolean;
    confirmed: { model: string; effort: ReasoningEffort; byModel: Record<string, ReasoningEffort> };
  }>({ chain: Promise.resolve(), pending: 0, failed: false, confirmed: { model: '', effort: 'default', byModel: {} } });

  const queueModelSettingsWrite = useCallback((body: {
    model?: string;
    reasoning_effort: ReasoningEffort;
    reasoning_effort_by_model: Record<string, ReasoningEffort>;
  }) => {
    const writes = modelSettingsWritesRef.current;
    writes.pending += 1;
    writes.chain = writes.chain.then(async () => {
      try {
        await parseJsonResponse<void>(await fetch('/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }));
        writes.confirmed = {
          model: body.model ?? writes.confirmed.model,
          effort: body.reasoning_effort,
          byModel: body.reasoning_effort_by_model,
        };
      } catch (err) {
        writes.failed = true;
        showToast(err instanceof Error ? err.message : t('settings.saveFailed'), 'error');
      }
      writes.pending -= 1;
      if (writes.pending > 0 || !writes.failed) return;
      writes.failed = false;
      setCurrentModel(writes.confirmed.model);
      setReasoningEffort(writes.confirmed.effort);
      setReasoningEffortByModel(writes.confirmed.byModel);
    });
  }, [showToast, t]);

  const pinnedModelsWritesRef = useRef({ chain: Promise.resolve(), pending: 0, failed: false, confirmed: [] as string[] });

  const handleTogglePinnedModel = (model: string) => {
    const next = togglePinnedModel(pinnedModels, model);
    setPinnedModels(next);
    const writes = pinnedModelsWritesRef.current;
    writes.pending += 1;
    writes.chain = writes.chain.then(async () => {
      try {
        await parseJsonResponse<void>(await fetch('/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pinned_models: next }),
        }));
        writes.confirmed = next;
      } catch (err) {
        writes.failed = true;
        showToast(err instanceof Error ? err.message : t('settings.saveFailed'), 'error');
      }
      writes.pending -= 1;
      if (writes.pending > 0 || !writes.failed) return;
      writes.failed = false;
      setPinnedModels(writes.confirmed);
    });
  };

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/settings', { signal: controller.signal })
      .then(r => parseJsonResponse<Partial<Settings>>(r))
      .then(s => {
        if (controller.signal.aborted) return;
        setShowTimestamps(s.show_timestamps ?? true);
        setRenderMarkdown(s.render_markdown ?? false);
        writeRenderMarkdownCache(s.render_markdown ?? false);
        setUserName(s.user_name ?? '');
        setClientTimezone(s.client_timezone ?? '');
        const model = s.model || '';
        const storedEffort = s.reasoning_effort ?? 'default';
        const byModel = sanitizeReasoningEffortByModel(s.reasoning_effort_by_model);
        const effort = resolveReasoningEffortForModel(model, byModel, storedEffort);
        const writes = modelSettingsWritesRef.current;
        // 若用户在首屏拉取返回前已发起模型/思考强度切换，不覆盖用户的最新选择
        if (writes.pending === 0) {
          setCurrentModel(model);
          setReasoningEffort(effort);
          setReasoningEffortByModel(byModel);
          writes.confirmed = { model, effort, byModel };
          if (effort !== storedEffort) {
            writes.chain = writes.chain.then(() => fetch('/api/settings', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ reasoning_effort: effort }),
            }).then(() => undefined).catch(() => {}));
          }
        }
        const pinned = sanitizePinnedModels(s.pinned_models);
        if (pinnedModelsWritesRef.current.pending === 0) {
          setPinnedModels(pinned);
          pinnedModelsWritesRef.current.confirmed = pinned;
        }
        setMemoryPackageBudget(s.memory_engine?.memory_package_token_budget ?? 12000);
        setMemoryInjectEnabled(s.memory_inject ?? true);
        setWebSearchAvailable(s.web_search?.enabled === true);
        setLimitInject(s.limit_inject ?? false);
      })
      .catch(err => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        showToast(`${t('settings.loadFailed')}: ${getErrorMessage(err)}`, 'error');
      });
    return () => controller.abort();
  }, [showToast, t]);

  const openScopedConvModal = useCallback((kind: 'delete-conv' | 'duplicate-conv' | 'reset-extraction') => {
    if (!characterId || !activeConvId) return;
    setScopedModal({ kind, characterId, convId: activeConvId });
  }, [characterId, activeConvId]);

  const openRename = useCallback(() => {
    if (!characterId || !activeConversation) return;
    setScopedModal({
      kind: 'rename-conv',
      characterId,
      convId: activeConversation.id,
      title: activeConversation.title,
    });
  }, [characterId, activeConversation]);

  const openResetExtraction = useCallback(() => openScopedConvModal('reset-extraction'), [openScopedConvModal]);
  const openDuplicateConv = useCallback(() => openScopedConvModal('duplicate-conv'), [openScopedConvModal]);
  const openDeleteConv = useCallback(() => openScopedConvModal('delete-conv'), [openScopedConvModal]);
  const openMemories = useCallback(() => setMemoriesOpen(true), []);
  const openTokenBreakdown = useCallback(() => setTokenBreakdownOpen(true), []);
  const openImageManager = useCallback(() => setImageManagerOpen(true), []);
  const handleHeaderSummarize = useCallback(() => {
    if (activeConvId) void handleSummarize(activeConvId);
  }, [activeConvId, handleSummarize]);

  const isRealTokenCount = Boolean(lastRealUsage);
  const headerStatus = useMemo(() => (
    <ChatToolbar
      activeConversation={activeConversation}
      unextractedCount={unextractedCount}
      memoryExtractStatus={memoryExtractStatus}
      tokenCount={tokenCount}
      isRealTokenCount={isRealTokenCount}
      onOpenResetExtraction={openResetExtraction}
      onOpenMemories={openMemories}
      onOpenTokenBreakdown={openTokenBreakdown}
    />
  ), [
    activeConversation,
    unextractedCount,
    memoryExtractStatus,
    tokenCount,
    isRealTokenCount,
    openResetExtraction,
    openMemories,
    openTokenBreakdown,
  ]);

  if (!character && !room) {
    return <ChatEmptyState onOpenSidebar={onOpenSidebar} t={t} />;
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <ChatHeader
        character={character}
        room={room}
        activeConversation={activeConversation}
        memoryCount={memoryCount}
        isStreamingHere={isStreamingHere}
        creating={status.creating}
        summarizing={status.summarizing}
        duplicating={status.duplicating}
        canSelectMessages={Boolean(activeConversation) && !isStreamingHere && selectableIds.length > 0}
        status={character ? headerStatus : undefined}
        onOpenSidebar={onOpenSidebar}
        onOpenSearch={onOpenSearch}
        onOpenConvDrawer={openConvDrawer}
        onNewChat={requestNewChat}
        onRename={openRename}
        onSummarize={handleHeaderSummarize}
        onDuplicate={openDuplicateConv}
        onSelectMessages={startMessageSelection}
        onOpenImageManager={openImageManager}
        onRequestDelete={openDeleteConv}
      />

      {room && (
        <RoomParticipantBar
          room={room}
          selectedSpeakerId={selectedSpeakerId}
          onSelectSpeaker={setSelectedSpeakerId}
          onChangeTurnMode={mode => void handleChangeRoomTurnMode(mode)}
          onContinueTurn={() => {
            const target = selectedSpeakerId;
            setSelectedSpeakerId(null);
            void actions.handleContinueRoomTurn(target);
          }}
          onOpenRoomSettings={() => setRoomEditorOpen(true)}
          disabled={isStreamingHere}
        />
      )}

      <div className="flex min-h-0 flex-1">
        <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {characterDetailError && (
            <div role="alert" className="mx-3 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              <span>{characterDetailError}</span>
              {onRetryCharacterDetail && (
                <button
                  type="button"
                  onClick={onRetryCharacterDetail}
                  className="rounded-lg px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-100"
                >
                  {t('common.retry')}
                </button>
              )}
            </div>
          )}
          {conversationLoadError && (
            <div role="alert" className="mx-3 mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {t('chat.conversationLoadFailed')}: {conversationLoadError}
            </div>
          )}
          {initialMessagesError && (
            <div role="alert" className="mx-3 mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {t('chat.messageLoadFailed')}: {initialMessagesError}
            </div>
          )}

          <ErrorBoundary>
            <ChatMessageList
              {...messageList}
              onInsertQuickReply={handleInsertQuickReply}
              showTimestamps={showTimestamps}
              renderMarkdown={renderMarkdown}
              character={character}
              speakerLookup={speakerLookup}
              versionInfoByMessageId={versionInfoByMessageId}
              onDelete={requestDeleteMessage}
              onBranchFromHere={requestBranchFromMessage}
              branchDisabled={isStreamingHere || status.duplicating}
              regenerateDisabled={isStreamingHere || status.duplicating}
              onDeleteWebSearch={requestDeleteWebSearch}
              selectMode={selectingMessages}
              selectedIds={selectedMessageIdSet}
              onToggleSelect={toggleSelectedMessage}
            />
          </ErrorBoundary>

          {selectingMessages && (
            <MessageSelectionBar
              selectedCount={selectedMessageIds.length}
              selectableCount={selectableIds.length}
              deleting={batchDeletingMessages}
              onToggleAll={toggleSelectAllMessages}
              onCancel={exitMessageSelection}
              onDelete={() => setBatchDeleteConfirmOpen(true)}
            />
          )}

          {/* 多选时只隐藏不卸载：输入框里没发出去的草稿和附件要留着 */}
          <div className={selectingMessages ? 'hidden' : 'contents'}>
            <ChatInput
              ref={chatInputRef}
              onSend={(content, attachments) => {
                const target = room ? selectedSpeakerId : null;
                if (target) setSelectedSpeakerId(null);
                void actions.handleSend(content, attachments, target ? { speakerCharacterId: target } : undefined);
              }}
              onStop={actions.handleStop}
              disabled={isStreamingHere}
              isGenerating={isStreamingHere}
              webSearchEnabled={webSearchEnabled}
              onWebSearchChange={webSearchAvailable ? setWebSearchEnabled : undefined}
              armedPill={pill.armed}
              onOpenPills={() => setPillsOpen(true)}
              onRemovePill={() => pill.onArm(null)}
              targetSpeaker={targetSpeaker}
              onClearTargetSpeaker={() => setSelectedSpeakerId(null)}
              currentModel={currentModel}
              onModelChange={(model: string) => {
                if (model === currentModel) return;
                const planned = planModelReasoningSwitch({
                  previousModel: currentModel,
                  previousEffort: reasoningEffort,
                  nextModel: model,
                  byModel: reasoningEffortByModel,
                });
                setCurrentModel(model);
                setReasoningEffort(planned.effort);
                setReasoningEffortByModel(planned.byModel);
                queueModelSettingsWrite({
                  model,
                  reasoning_effort: planned.effort,
                  reasoning_effort_by_model: planned.byModel,
                });
              }}
              pinnedModels={pinnedModels}
              onTogglePinnedModel={handleTogglePinnedModel}
              reasoningEffort={reasoningEffort}
              onReasoningEffortChange={(effort: ReasoningEffort) => {
                const nextByModel = rememberReasoningEffortForModel(reasoningEffortByModel, currentModel, effort);
                setReasoningEffort(effort);
                setReasoningEffortByModel(nextByModel);
                queueModelSettingsWrite({
                  reasoning_effort: effort,
                  reasoning_effort_by_model: nextByModel,
                });
              }}
            />
          </div>
        </section>
      </div>

      <ConfirmModal
        open={pendingDeleteMessageModal !== null}
        title={t('message.deleteConfirmTitle')}
        message={pendingDeleteVersionInfo && pendingDeleteVersionInfo.total > 1
          ? formatTemplate(t('message.deleteVersionConfirm'), {
            active: Math.min(pendingDeleteVersionInfo.active, pendingDeleteVersionInfo.total - 1) + 1,
            total: pendingDeleteVersionInfo.total,
          })
          : t('message.deleteConfirm')}
        danger
        busy={deletingMessage}
        onConfirm={() => void confirmDeleteMessage()}
        onCancel={() => setScopedModal(null)}
      />

      <ConfirmModal
        open={pendingWebSearchDeleteModal !== null}
        title={t('message.webSearchDeleteTitle')}
        message={t('message.webSearchDeleteConfirm')}
        confirmLabel={t('common.delete')}
        danger
        busy={deletingWebSearch}
        onConfirm={() => void confirmDeleteWebSearch()}
        onCancel={() => setScopedModal(null)}
      />

      <ConfirmModal
        open={batchDeleteConfirmOpen && selectingMessages}
        title={t('message.batchDeleteTitle')}
        message={formatTemplate(
          t(selectedHasVersions ? 'message.batchDeleteConfirmVersions' : 'message.batchDeleteConfirm'),
          { count: selectedMessageIds.length },
        )}
        confirmLabel={t('common.delete')}
        danger
        busy={batchDeletingMessages}
        onConfirm={() => void confirmBatchDeleteMessages()}
        onCancel={() => setBatchDeleteConfirmOpen(false)}
      />

      <ChatModals
        renameOpen={activeScopedModal?.kind === 'rename-conv'}
        renameValue={activeScopedModal?.kind === 'rename-conv' ? activeScopedModal.title : ''}
        onCloseRename={() => setScopedModal(null)}
        onConfirmRename={async (newTitle) => {
          const targetCharId = activeScopedModal?.kind === 'rename-conv' ? activeScopedModal.characterId : characterId;
          const targetConvId = activeScopedModal?.kind === 'rename-conv' ? activeScopedModal.convId : activeConvId;
          if (!targetCharId || !targetConvId) return;
          setScopedModal({ kind: 'rename-conv', characterId: targetCharId, convId: targetConvId, title: newTitle });
          const ok = await actions.handleRenameConv(targetCharId, targetConvId, newTitle);
          if (ok) {
            setScopedModal(prev => (
              prev?.kind === 'rename-conv' && prev.convId === targetConvId ? null : prev
            ));
          }
        }}
        deleteOpen={activeScopedModal?.kind === 'delete-conv'}
        onCloseDelete={() => setScopedModal(null)}
        onConfirmDelete={async () => {
          const targetCharId = activeScopedModal?.kind === 'delete-conv' ? activeScopedModal.characterId : characterId;
          const targetConvId = activeScopedModal?.kind === 'delete-conv' ? activeScopedModal.convId : activeConvId;
          if (!targetCharId || !targetConvId) return;
          setScopedModal(null);
          await actions.handleDeleteConv(targetCharId, targetConvId, {
            onRollbackReopen: () => setScopedModal({ kind: 'delete-conv', characterId: targetCharId, convId: targetConvId }),
          });
        }}
        duplicateOpen={activeScopedModal?.kind === 'duplicate-conv'}
        duplicateUpToMessageId={activeScopedModal?.kind === 'duplicate-conv' ? activeScopedModal.upToMessageId : undefined}
        onCloseDuplicate={() => setScopedModal(null)}
        onConfirmDuplicate={async (mode: DuplicateMode) => {
          const targetCharId = activeScopedModal?.kind === 'duplicate-conv' ? activeScopedModal.characterId : characterId;
          const targetConvId = activeScopedModal?.kind === 'duplicate-conv' ? activeScopedModal.convId : activeConvId;
          const upToMessageId = activeScopedModal?.kind === 'duplicate-conv' ? activeScopedModal.upToMessageId : undefined;
          if (!targetCharId || !targetConvId) return;
          setScopedModal(null);
          await actions.handleDuplicateConv(targetCharId, targetConvId, mode, upToMessageId);
        }}
        resetExtractionOpen={activeScopedModal?.kind === 'reset-extraction'}
        activeConvId={activeConvId}
        activeConversation={activeConversation}
        serverUnextractedCount={serverUnextractedCount}
        memoryExtractStatus={memoryExtractStatus}
        onCloseResetExtraction={() => setScopedModal(null)}
        onSubmitResetExtraction={async (messageIds, action) => {
          const targetConvId = activeScopedModal?.kind === 'reset-extraction' ? activeScopedModal.convId : activeConvId;
          if (!targetConvId) return;
          const ok = await actions.handleResetExtraction(targetConvId, messageIds, action);
          if (ok) {
            setScopedModal(prev => (
              prev?.kind === 'reset-extraction' && prev.convId === targetConvId ? null : prev
            ));
          }
        }}
        onToggleIgnore={async () => {
          if (!characterId || !activeConvId) return;
          await actions.handleToggleIgnoreMemory(characterId, activeConvId, Boolean(activeConversation?.ignore_memory));
        }}
        onManualExtract={async () => {
          if (!characterId || !activeConvId) return;
          await actions.handleManualExtract(characterId, activeConvId);
        }}
        loadExtractionStatus={fetchExtractionStatus}
        ResetExtractionModalComponent={ResetExtractionModal}
      >
        {/* 对话切换抽屉（全断点：<lg 底部抽屉，lg+ 居中弹窗） */}
        <ConversationDrawer
          open={convDrawerOpen}
          {...navigation}
          onClose={() => setConvDrawerOpen(false)}
        />

        {/* 图片管理弹窗 */}
        {character ? (
          <>
            {imageManagerOpen && (
              <ImageManagerModal
                open={imageManagerOpen}
                character={character}
                onClose={() => setImageManagerOpen(false)}
                onJumpToImage={onJumpToImage && (image => {
                  // 复制出来的对话会引用同一张图：当前对话里有就留在当前对话
                  const target = image.references.find(ref => ref.conversationId === activeConvId) ?? image;
                  onJumpToImage(target.conversationId, target.messageId, target.imageId);
                })}
                onAfterBatchDelete={async () => {
                  if (activeConvId) await actions.refreshMessages();
                }}
                showToast={showToast}
              />
            )}
          </>
        ) : null}

        {/* 当前角色记忆弹窗 */}
        {memoriesOpen && character && (
          <CharacterMemoriesModal
            characterId={character.id}
            characterName={character.name}
            onClose={() => {
              setMemoriesOpen(false);
              void actions.refreshMemories();
            }}
          />
        )}

        {/* 群聊室设置弹窗 */}
        {room && (
          <ChatRoomEditorModal
            open={roomEditorOpen}
            room={room}
            onClose={() => setRoomEditorOpen(false)}
            onSaved={updated => onRoomUpdated?.(updated)}
            onDeleted={deletedId => onRoomDeleted?.(deletedId)}
          />
        )}

        {/* 行为药丸面板 */}
        {pillsOpen && (
          <BehaviorPillModal
            {...pill}
            onClose={() => setPillsOpen(false)}
          />
        )}

        {/* Token 拆分弹窗 */}
        {tokenBreakdownOpen && (
          <TokenBreakdownModal
            open={tokenBreakdownOpen}
            onClose={() => setTokenBreakdownOpen(false)}
            items={tokenBreakdownItems}
            lastRealUsage={lastRealUsage}
            lastMemoryInjection={lastMemoryInjection}
            lastWorksCatalogInjection={memoryInjectEnabled ? lastWorksCatalogInjection : null}
          />
        )}
      </ChatModals>
    </div>
  );
}

/**
 * 从最近 assistant 消息 metadata.last_memory_injection 派生上轮记忆注入统计。
 */
function extractLastMemoryInjection(messages: Message[]): MemoryInjectionInfo | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role !== 'assistant') continue;
    const meta = (msg.metadata || {}) as Record<string, unknown>;
    const injection = meta.last_memory_injection as { count?: number; tokens?: number; mode?: string } | undefined;
    if (injection && Number.isFinite(injection.count)) {
      return {
        count: Number(injection.count),
        tokens: Number.isFinite(injection.tokens) ? Number(injection.tokens) : 0,
        mode: injection.mode,
      };
    }
  }
  return null;
}

/**
 * 从最近一轮注入记忆的 assistant 消息派生作品片单占用。
 */
function extractLastWorksCatalogInjection(messages: Message[]): WorksCatalogInjectionInfo | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role !== 'assistant') continue;
    const meta = (msg.metadata || {}) as Record<string, unknown>;
    if (!meta.last_memory_injection) continue;
    const injection = meta.last_works_catalog_injection as { count?: number; tokens?: number } | undefined;
    if (!injection || !Number.isFinite(injection.count) || Number(injection.count) <= 0) return null;
    return {
      count: Number(injection.count),
      tokens: Number.isFinite(injection.tokens) ? Number(injection.tokens) : 0,
    };
  }
  return null;
}

/**
 * 从最近 assistant 消息 metadata.last_usage 派生真实用量。
 */
function extractLastRealUsage(messages: Message[]): RealUsage | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role !== 'assistant') continue;
    const meta = (msg.metadata || {}) as Record<string, unknown>;
    const usage = meta.last_usage as { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | undefined;
    if (usage && Number.isFinite(usage.prompt_tokens) && Number.isFinite(usage.completion_tokens)) {
      return {
        prompt_tokens: Number(usage.prompt_tokens),
        completion_tokens: Number(usage.completion_tokens),
        total_tokens: Number.isFinite(usage.total_tokens) ? Number(usage.total_tokens) : Number(usage.prompt_tokens) + Number(usage.completion_tokens),
      };
    }
  }
  return null;
}
