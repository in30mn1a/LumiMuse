'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Character, CharacterDisplay, CharacterSummary, ChatRoom } from '@/types';
import Sidebar from '@/components/sidebar/Sidebar';
import type { SidebarChat } from '@/components/sidebar/CharacterList';
import ChatView from '@/components/chat/ChatView';
import GlobalSearch from '@/components/search/GlobalSearch';
import Modal from '@/components/ui/Modal';
import { useToast } from '@/components/ui/Toast';
import { useTranslation } from '@/lib/i18n-context';
import { fetchCharacterDetailShared, hasInflightCharacterDetail, isFullCharacter } from '@/lib/character-detail-cache';
import { getErrorMessage } from '@/lib/http';
import type { TextHighlightRange } from '@/lib/text-highlight';
import { useDocumentTitle } from '@/lib/use-document-title';

interface HomeSelection {
  characterId: string | null;
  /** 完整详情或列表摘要；摘要状态明确不带 greeting 等设定字段 */
  character: CharacterDisplay | null;
  roomId: string | null;
  room: ChatRoom | null;
  conversationId: string | null;
  targetMessageId: string | null;
  /** 从图片管理跳转时，目标消息里要居中的那张图；搜索跳转没有 */
  targetImageId?: string | null;
  /** 区分同一消息的多次搜索跳转；普通对话选择没有请求 id */
  targetRequestId: number | null;
  /** 由搜索结果快照带入，只高亮后端确认命中的原文区间 */
  searchHighlightRanges: readonly TextHighlightRange[];
}

/** 上次打开的角色与对话（只存 id）：桌面端启动时直接回到那段对话，而不是空白首页 */
const LAST_CHAT_KEY = 'lumimuse_last_chat';
const GALLERY_JUMP_STORAGE_KEY = 'lumimuse_gallery_jump';

interface GalleryJumpPayload {
  characterId: string;
  conversationId: string;
  messageId: string | null;
  imageId: string | null;
}

function consumeGalleryJump(): GalleryJumpPayload | null {
  try {
    const raw = sessionStorage.getItem(GALLERY_JUMP_STORAGE_KEY);
    if (raw) {
      sessionStorage.removeItem(GALLERY_JUMP_STORAGE_KEY);
      const parsed = JSON.parse(raw) as Partial<GalleryJumpPayload>;
      if (typeof parsed.characterId === 'string' && parsed.characterId && typeof parsed.conversationId === 'string' && parsed.conversationId) {
        return {
          characterId: parsed.characterId,
          conversationId: parsed.conversationId,
          messageId: typeof parsed.messageId === 'string' ? parsed.messageId : null,
          imageId: typeof parsed.imageId === 'string' ? parsed.imageId : null,
        };
      }
    }
  } catch {
    // ignore storage errors
  }

  const params = new URLSearchParams(window.location.search);
  const characterId = params.get('characterId');
  const conversationId = params.get('conversationId');
  if (!characterId || !conversationId) return null;
  return {
    characterId,
    conversationId,
    messageId: params.get('messageId'),
    imageId: params.get('imageId'),
  };
}

/** 侧栏常驻断点（lg）。以下走抽屉：iPad 竖屏 ~768–834 走抽屉，横屏 ≥1024 常驻 */
const DESKTOP_LAYOUT_QUERY = '(min-width: 1024px)';

function isDesktopLayout(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(DESKTOP_LAYOUT_QUERY).matches;
}

function readLastChat(): { characterId: string; conversationId: string | null } | null {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(LAST_CHAT_KEY) ?? 'null');
    if (!saved || typeof saved !== 'object') return null;
    const { characterId, conversationId } = saved as { characterId?: unknown; conversationId?: unknown };
    if (typeof characterId !== 'string' || !characterId) return null;
    return { characterId, conversationId: typeof conversationId === 'string' ? conversationId : null };
  } catch {
    return null;
  }
}

export default function Home() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [selection, setSelection] = useState<HomeSelection>({
    characterId: null,
    character: null,
    roomId: null,
    room: null,
    conversationId: null,
    targetMessageId: null,
    targetRequestId: null,
    searchHighlightRanges: [],
  });
  const [roomRefreshTrigger, setRoomRefreshTrigger] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  // null = 全局搜索（侧栏 / Ctrl+K）；非空 = 只搜该角色（聊天页顶部搜索）
  const [searchCharacterId, setSearchCharacterId] = useState<string | null>(null);
  const selectionGenerationRef = useRef(0);
  // 用户当前意图所在的 characterId：手动「新对话」/ 切会话只改对话导航代次，不改这个 id，
  // 所以迟到详情只要这个 id 仍是同一角色就能补上；切到别的角色才丢弃。
  const targetCharacterIdRef = useRef<string | null>(null);
  // 记录正在加载/加载失败详情的角色，不用空字符串冒充已加载详情
  const [detailStatus, setDetailStatus] = useState<{ characterId: string; state: 'loading' | 'error' } | null>(null);
  const [sidebarChat, setSidebarChat] = useState<SidebarChat | null>(null);
  const selectedCharacterIdRef = useRef<string | null>(null);
  const {
    characterId: selectedCharacterId,
    character: selectedCharacter,
    roomId: selectedRoomId,
    room: selectedRoom,
    conversationId: selectedConversationId,
    targetMessageId,
    targetImageId,
    targetRequestId,
    searchHighlightRanges,
  } = selection;
  useLayoutEffect(() => {
    selectedCharacterIdRef.current = selectedCharacterId;
  }, [selectedCharacterId]);

  useDocumentTitle('title.home', selectedRoom?.name ?? selectedCharacter?.name);

  useEffect(() => {
    if (sessionStorage.getItem('lumimuse_open_sidebar') !== '1') return;
    sessionStorage.removeItem('lumimuse_open_sidebar');
    window.history.replaceState(null, '', window.location.pathname);
    requestAnimationFrame(() => {
      // 桌面侧栏常驻，抽屉被 CSS 隐藏；此时打开它只会让 Modal 把整页设成 inert，页面点不动
      if (!isDesktopLayout()) setSidebarOpen(true);
    });
  }, []);

  const applyLoadedDetail = useCallback((full: Character) => {
    if (targetCharacterIdRef.current !== full.id) return;
    setDetailStatus(current => (current?.characterId === full.id ? null : current));
    setSelection(current => {
      // 只补同一角色且当前还不是完整详情的 selection，保留用户刚选的会话/跳转目标
      if (current.characterId !== full.id) return current;
      if (isFullCharacter(current.character) && current.character === full) return current;
      return { ...current, character: full };
    });
  }, []);

  useEffect(() => {
    const jump = consumeGalleryJump();
    if (jump) {
      if (window.location.search) {
        window.history.replaceState(null, '', window.location.pathname);
      }
      const generation = ++selectionGenerationRef.current;
      targetCharacterIdRef.current = jump.characterId;
      fetchCharacterDetailShared(jump.characterId)
        .then((full: Character) => {
          if (selectionGenerationRef.current !== generation) return;
          setSelection({
            characterId: full.id,
            character: full,
            roomId: null,
            room: null,
            conversationId: jump.conversationId,
            targetMessageId: jump.messageId,
            targetImageId: jump.imageId,
            targetRequestId: jump.messageId ? generation : null,
            searchHighlightRanges: [],
          });
        })
        .catch(() => {/* 角色已删除或离线：留在首页 */});
      return;
    }

    // 抽屉布局（手机/平板竖屏）启动停在首页，由用户从角色列表自己挑；
    // 桌面侧栏常驻，回到上次对话不会挡住选择别的角色。
    if (!isDesktopLayout()) return;
    const last = readLastChat();
    if (!last) return;
    targetCharacterIdRef.current = last.characterId;
    fetchCharacterDetailShared(last.characterId)
      .then((full: Character) => {
        // 恢复期间用户已经自己选了别的角色或群聊室：以用户的选择为准
        if (targetCharacterIdRef.current !== last.characterId) return;
        setDetailStatus(null);
        setSelection(current => (
          current.characterId === full.id
            ? { ...current, character: full }
            : {
              characterId: full.id,
              character: full,
              roomId: null,
              room: null,
              conversationId: last.conversationId,
              targetMessageId: null,
              targetRequestId: null,
              searchHighlightRanges: [],
            }
        ));
      })
      .catch(() => {/* 角色已删除或离线：留在首页 */});
  }, []);

  const handleSidebarChatChange = useCallback((chat: SidebarChat | null) => {
    setSidebarChat(chat);
    if (!chat) return;
    try {
      localStorage.setItem(LAST_CHAT_KEY, JSON.stringify({
        characterId: chat.characterId,
        conversationId: chat.activeConversationId,
      }));
    } catch {
      /* 隐私模式等写不进去时只是下次不恢复 */
    }
  }, []);

  const handleManualConversationNavigation = useCallback(() => {
    ++selectionGenerationRef.current;
    // 在当前角色里手动「新对话」或切会话：导航代次加一作废旧搜索，
    // 同时把目标角色对齐为当前仍显示的角色——本角色的迟到详情不会被误丢，指向其他角色的迟到详情仍会丢弃。
    targetCharacterIdRef.current = selectedCharacterIdRef.current;
  }, []);
  const getNavigationGeneration = useCallback(() => selectionGenerationRef.current, []);

  // 侧栏里的对话操作在移动端抽屉内触发，执行前先收起抽屉
  const sidebarChatProps: SidebarChat | null = sidebarChat && {
    ...sidebarChat,
    onSelectConversation: id => {
      setSidebarOpen(false);
      sidebarChat.onSelectConversation(id);
    },
    onNewChat: () => {
      setSidebarOpen(false);
      sidebarChat.onNewChat();
    },
    onShowAll: () => {
      setSidebarOpen(false);
      sidebarChat.onShowAll();
    },
  };

  const ensureCharacterDetail = useCallback((target: CharacterDisplay): Character | null | Promise<Character | null> => {
    // 只有摘要时先取详情再建对话；即使已有完整详情，只要该角色仍有刚发起、尚未返回的详情请求在途，
    // 就等这次在途请求拿最新设定（避免刚重选角色、新详情还在路上就用了旧开场白）。
    // 已持有完整详情且无在途请求时同步返回，保持原有建会话时序。
    if (isFullCharacter(target) && !hasInflightCharacterDetail(target.id)) {
      return target;
    }
    return fetchCharacterDetailShared(target.id)
      .then((full) => {
        if (typeof full?.greeting !== 'string') {
          throw new Error('Invalid character detail response');
        }
        if (targetCharacterIdRef.current !== target.id) return null;
        applyLoadedDetail(full);
        return full;
      })
      .catch((error: unknown) => {
        if (targetCharacterIdRef.current === target.id) {
          setDetailStatus({ characterId: target.id, state: 'error' });
        }
        showToast(`${t('common.loadFailed')}: ${getErrorMessage(error)}`, 'error');
        return null;
      });
  }, [applyLoadedDetail, showToast, t]);

  const loadCharacterDetail = useCallback((id: string) => {
    if (targetCharacterIdRef.current === id) {
      setDetailStatus(current => (current?.characterId === id && current.state === 'error'
        ? { characterId: id, state: 'loading' }
        : current));
    }
    fetchCharacterDetailShared(id)
      .then((full: Character) => {
        if (typeof full?.greeting !== 'string') {
          throw new Error('Invalid character detail response');
        }
        applyLoadedDetail(full);
      })
      .catch((error: unknown) => {
        if (targetCharacterIdRef.current !== id) return;
        setDetailStatus({ characterId: id, state: 'error' });
        showToast(`${t('common.loadFailed')}: ${getErrorMessage(error)}`, 'error');
      });
  }, [applyLoadedDetail, showToast, t]);

  const handleCharacterSelect = (id: string, characterSnapshot?: CharacterSummary | Character) => {
    ++selectionGenerationRef.current;
    targetCharacterIdRef.current = id;
    setSidebarOpen(false);
    // 重新请求期间若当前已显示同一角色的完整详情则继续显示它（不闪空、不退回摘要）；
    // 否则先用侧栏快照（或跨角色跳转时保留旧完整 selection 直到请求返回）垫底。
    const currentFull = selection.characterId === id && isFullCharacter(selection.character)
      ? selection.character
      : null;
    const immediate: CharacterDisplay | null = currentFull
      ?? characterSnapshot
      ?? null;

    if (immediate) {
      setSelection({
        characterId: id,
        character: immediate,
        roomId: null,
        room: null,
        conversationId: null,
        targetMessageId: null,
        targetImageId: undefined,
        targetRequestId: null,
        searchHighlightRanges: [],
      });
    }
    // 每次选中角色都重新拉取详情，后台校验期间有旧详情可显示时不切整页 loading 状态
    loadCharacterDetail(id);
  };

  const handleRoomSelect = (room: ChatRoom) => {
    ++selectionGenerationRef.current;
    targetCharacterIdRef.current = null;
    setDetailStatus(null);
    setSidebarOpen(false);
    setSelection({
      characterId: null,
      character: null,
      roomId: room.id,
      room,
      conversationId: null,
      targetMessageId: null,
      targetRequestId: null,
      searchHighlightRanges: [],
    });
  };

  const handleRoomUpdated = useCallback((updated: ChatRoom) => {
    setRoomRefreshTrigger(prev => prev + 1);
    setSelection(prev => (prev.roomId === updated.id ? { ...prev, room: updated } : prev));
  }, []);

  const handleRoomDeleted = useCallback((roomId: string) => {
    setRoomRefreshTrigger(prev => prev + 1);
    setSelection(prev => (
      prev.roomId === roomId
        ? {
          characterId: null,
          character: null,
          roomId: null,
          room: null,
          conversationId: null,
          targetMessageId: null,
          targetRequestId: null,
          searchHighlightRanges: [],
        }
        : prev
    ));
  }, []);

  const openSearch = (scopeCharacterId: string | null) => {
    setSearchCharacterId(scopeCharacterId);
    setSearchOpen(true);
  };

  const handleConversationSelect = async (
    characterId: string,
    conversationId: string,
    messageId?: string,
    highlightRanges?: readonly TextHighlightRange[],
    imageId?: string,
  ) => {
    const generation = ++selectionGenerationRef.current;
    targetCharacterIdRef.current = characterId;
    const nextTargetMessageId = messageId ?? null;
    const nextTargetRequestId = nextTargetMessageId ? generation : null;
    const nextSearchHighlightRanges = nextTargetMessageId ? [...(highlightRanges ?? [])] : [];
    setSidebarOpen(false);

    if (characterId === selectedCharacterId && selectedCharacter?.id === characterId) {
      setSelection({
        characterId,
        character: selectedCharacter,
        roomId: null,
        room: null,
        conversationId,
        targetMessageId: nextTargetMessageId,
        targetImageId: imageId,
        targetRequestId: nextTargetRequestId,
        searchHighlightRanges: nextSearchHighlightRanges,
      });
      if (!isFullCharacter(selectedCharacter)) {
        loadCharacterDetail(characterId);
      }
      return;
    }

    try {
      const full = await fetchCharacterDetailShared(characterId);
      if (targetCharacterIdRef.current !== characterId) return;
      setDetailStatus(null);
      if (selectionGenerationRef.current !== generation) {
        // 期间只改了同角色的会话选择：详情照补，但不抢用户后来选的会话
        applyLoadedDetail(full);
        return;
      }
      setSelection({
        characterId,
        character: full,
        roomId: null,
        room: null,
        conversationId,
        targetMessageId: nextTargetMessageId,
        targetImageId: imageId,
        targetRequestId: nextTargetRequestId,
        searchHighlightRanges: nextSearchHighlightRanges,
      });
    } catch {
      /* 请求失败时保留上一组完整 selection */
    }
  };

  const handleSearchTargetConsumed = useCallback((requestId: number) => {
    setSelection(current => {
      if (current.targetRequestId !== requestId) return current;
      return {
        ...current,
        targetMessageId: null,
        targetImageId: null,
        targetRequestId: null,
        searchHighlightRanges: [],
      };
    });
  }, []);

  // Ctrl+K / Cmd+K 打开全局搜索
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        setSearchOpen(prev => {
          if (!prev) setSearchCharacterId(null);
          return !prev;
        });
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  // Modal 的焦点陷阱/Escape 只看 open，不看 CSS 断点。
  // 移动/平板竖屏打开侧栏后扩到 lg+ 时必须关掉，否则会「看不见 dialog 却困住 Tab」。
  // 文档级滚动锁只在移动端抽屉打开期间生效。抽屉关着时不能锁：iOS Safari 上
  // 页面会比可视区略高，用户要靠拖动整页把顶栏拉回来；常驻 overflow:hidden 会把顶栏钉死在状态栏后面。
  // 桌面常驻侧栏也不走这里，保留触控板左右滑动返回等浏览器手势。
  useEffect(() => {
    if (!sidebarOpen) return;
    const html = document.documentElement;
    const body = document.body;
    const previous = {
      htmlOverflow: html.style.overflow,
      bodyOverflow: body.style.overflow,
      htmlOverscroll: html.style.overscrollBehavior,
      bodyOverscroll: body.style.overscrollBehavior,
    };
    html.style.overflow = 'hidden';
    body.style.overflow = 'hidden';
    html.style.overscrollBehavior = 'none';
    body.style.overscrollBehavior = 'none';
    const onMove = (event: TouchEvent) => {
      const element = event.target instanceof Element ? event.target : null;
      // 输入框保留原生触摸行为（选字、光标定位）
      if (element?.closest('input, textarea, [contenteditable="true"]')) return;
      // 真能滚动的列表整段手势都交给原生滚动，到边界由 overscroll-behavior: contain 截住、不串到页面。
      // 不在手势中途按「到顶/到底」preventDefault：打断 iOS 的惯性或回弹会让列表卡住拖不动。
      const scroller = element?.closest('[data-sidebar-scroll]');
      if (scroller instanceof HTMLElement && scroller.scrollHeight > scroller.clientHeight + 1) return;
      // 抽屉里其余不可滚动的区域（标题、底部入口、内容不满一屏的列表）不让页面跟着动
      if (event.cancelable) event.preventDefault();
    };
    document.addEventListener('touchmove', onMove, { passive: false });
    return () => {
      document.removeEventListener('touchmove', onMove);
      html.style.overflow = previous.htmlOverflow;
      body.style.overflow = previous.bodyOverflow;
      html.style.overscrollBehavior = previous.htmlOverscroll;
      body.style.overscrollBehavior = previous.bodyOverscroll;
    };
  }, [sidebarOpen]);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(DESKTOP_LAYOUT_QUERY);
    const closeIfDesktop = () => {
      if (mq.matches) setSidebarOpen(false);
    };
    closeIfDesktop();
    mq.addEventListener('change', closeIfDesktop);
    return () => mq.removeEventListener('change', closeIfDesktop);
  }, []);

  return (
    <div className="app-shell flex h-dvh">
      {/* 桌面 lg+：static 侧栏。移动/平板竖屏抽屉仅在 sidebarOpen 时挂载，避免双 Sidebar 常驻分叉。 */}
      <div className="hidden h-full min-h-0 lg:block lg:static">
        <Sidebar
          selectedCharacterId={selectedCharacterId}
          onCharacterSelect={handleCharacterSelect}
          selectedRoomId={selectedRoomId}
          onRoomSelect={handleRoomSelect}
          onRoomUpdated={handleRoomUpdated}
          onRoomDeleted={handleRoomDeleted}
          roomRefreshTrigger={roomRefreshTrigger}
          onConversationSelect={handleConversationSelect}
          chat={sidebarChatProps}
        />
      </div>

      {/* 打开时焦点落在抽屉本身而不是搜索框：触屏上程序化聚焦输入框会让搜索框一打开就处于激活态。
          遮罩不加 backdrop-filter，抽屉里的滚动列表不落进滤镜合成层。 */}
      <Modal
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        ariaLabel="角色列表"
        padded={false}
        initialFocus="dialog"
        viewportBound={false}
        scrollable={false}
        overlayClassName="fixed inset-0 z-30 bg-black/35 animate-fadeIn lg:hidden"
        dialogClassName="fixed left-0 top-0 z-40 h-full min-h-0 outline-none lg:hidden"
      >
        <Sidebar
          selectedCharacterId={selectedCharacterId}
          onCharacterSelect={handleCharacterSelect}
          selectedRoomId={selectedRoomId}
          onRoomSelect={handleRoomSelect}
          onRoomUpdated={handleRoomUpdated}
          onRoomDeleted={handleRoomDeleted}
          roomRefreshTrigger={roomRefreshTrigger}
          onConversationSelect={handleConversationSelect}
          chat={sidebarChatProps}
        />
      </Modal>

      {/* 与侧栏同用父级 h-dvh，避免 100vh/100dvh 混用导致底边错位 */}
      <main id="main-content" tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <ChatView
          character={selectedCharacter}
          room={selectedRoom}
          onRoomUpdated={handleRoomUpdated}
          onRoomDeleted={handleRoomDeleted}
          characterDetailError={detailStatus?.state === 'error' && detailStatus.characterId === selectedCharacterId
            ? t('common.loadFailed')
            : null}
          onRetryCharacterDetail={selectedCharacterId ? () => loadCharacterDetail(selectedCharacterId) : undefined}
          ensureCharacterDetail={ensureCharacterDetail}
          conversationId={selectedConversationId}
          targetMessageId={targetMessageId}
          targetImageId={targetImageId}
          targetRequestId={targetRequestId}
          searchHighlightRanges={searchHighlightRanges}
          onSearchTargetConsumed={handleSearchTargetConsumed}
          onManualConversationNavigation={handleManualConversationNavigation}
          getNavigationGeneration={getNavigationGeneration}
          onOpenSidebar={() => setSidebarOpen(true)}
          onOpenSearch={() => openSearch(selectedCharacterId)}
          onJumpToImage={(conversationId, messageId, imageId) => {
            if (!selectedCharacterId) return;
            void handleConversationSelect(selectedCharacterId, conversationId, messageId, undefined, imageId);
          }}
          onSidebarChatChange={handleSidebarChatChange}
        />
      </main>

      {/* 全局搜索弹窗 */}
      <GlobalSearch
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        characterId={searchCharacterId}
        onConversationSelect={(characterId, conversationId, messageId, highlightRanges) =>
          handleConversationSelect(characterId, conversationId, messageId, highlightRanges)
        }
      />
    </div>
  );
}
