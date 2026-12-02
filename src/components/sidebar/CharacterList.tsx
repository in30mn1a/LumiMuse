'use client';

import { Fragment, useCallback, useLayoutEffect, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  DndContext,
  KeyboardCode,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type Collision,
  type CollisionDetection,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
  type KeyboardCoordinateGetter,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Character, CharacterGroup, Conversation } from '@/types';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { formatShortDate } from '@/lib/chat-view-utils';
import { parseJsonResponse } from '@/lib/http';
import {
  getCharacterGroupsCache,
  getCharacterListCache,
  loadCharacterList,
  setCharacterLayoutCache,
  setCharacterListCache,
  subscribeCharacterGroups,
  subscribeCharacterList,
} from '@/lib/character-list-cache';
import {
  applyCharacterLayout,
  buildCharacterLayout,
  characterLayoutPayload,
  combineCharacters,
  createCharacterGroupId,
  dissolveCharacterGroup,
  findCharacterGroup,
  findGroupOfCharacter,
  groupKey,
  insertIntoGroup,
  layoutEntryKey,
  moveCharacterToTopLevel,
  moveGroupMember,
  moveTopLevelEntry,
  renameCharacterGroupInLayout,
  sameCharacterLayout,
  setCharacterGroupMembers,
  type CharacterGroupEntry,
  type CharacterLayoutEntry,
} from '@/lib/character-groups';
import {
  computeCharacterDropIntent,
  dropIntentKey,
  type CharacterDndSnapshot,
  type CharacterDropIntent,
} from '@/lib/character-list-dnd';
import { ChevronDownIcon, PencilIcon, PlusIcon, SparkIcon } from '@/components/ui/icons';
import ContentState from '@/components/ui/ContentState';
import CharacterGroupEditor, { type CharacterGroupEditResult } from './CharacterGroupEditor';

/**
 * 列表滚动位置（模块级）：移动端抽屉每次打开都会重新挂载 CharacterList，
 * 进编辑页再返回首页也会重挂载；记住位置，重新打开时回到上次浏览处而不是顶部。
 */
let savedScrollTop = 0;

/** 选中角色卡下方直接列出的最近对话条数；其余走「全部 N 个对话」打开对话抽屉 */
const SIDEBAR_CONVERSATION_PREVIEW = 5;

/**
 * 展开的分组：模块级内存 + localStorage。抽屉重挂载、刷新页面后都保持上次的展开状态；
 * 读写失败（隐私模式等）时只退回默认全部收起，不影响列表本身。
 */
const EXPANDED_GROUPS_STORAGE_KEY = 'lumimuse_expanded_character_groups';
let savedExpandedGroups: Set<string> | null = null;

function readExpandedGroups(): Set<string> {
  if (savedExpandedGroups) return new Set(savedExpandedGroups);
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(EXPANDED_GROUPS_STORAGE_KEY) ?? '[]');
    if (Array.isArray(parsed)) return new Set(parsed.filter((id): id is string => typeof id === 'string'));
  } catch {
    /* 读不到就按全部收起处理 */
  }
  return new Set();
}

function writeExpandedGroups(groups: Set<string>): void {
  savedExpandedGroups = new Set(groups);
  try {
    window.localStorage.setItem(EXPANDED_GROUPS_STORAGE_KEY, JSON.stringify(Array.from(groups)));
  } catch {
    /* 存不进去时只在本次会话内记住 */
  }
}

/**
 * 排序 / 分组写请求串行发送：新建分组后马上改名时，PATCH 不会抢在建组的 PUT 前面到达服务端。
 * 本地乐观更新不等队列，立即生效。
 */
let layoutWriteQueue: Promise<unknown> = Promise.resolve();

function enqueueLayoutWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = layoutWriteQueue.then(task, task);
  layoutWriteQueue = run.catch(() => undefined);
  return run;
}

/** 选中角色的对话列表；数据与操作都来自 ChatView，侧栏只负责展示 */
export interface SidebarChat {
  characterId: string;
  conversations: Conversation[];
  activeConversationId: string | null;
  onSelectConversation: (id: string) => void;
  onNewChat: () => void;
  onShowAll: () => void;
}

interface Props {
  selectedId: string | null;
  onSelect: (id: string, character: Character) => void;
  chat?: SidebarChat | null;
}

const CONVERSATION_ROW = 'flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 text-left text-sm transition-colors';

function ConversationRows({ chat }: { chat: SidebarChat }) {
  const { t } = useTranslation();
  const preview = chat.conversations.slice(0, SIDEBAR_CONVERSATION_PREVIEW);
  // 当前对话不在前几条里时也要看得到选中态
  const active = chat.conversations.find(item => item.id === chat.activeConversationId);
  const rows = active && !preview.includes(active) ? [...preview.slice(0, -1), active] : preview;
  return (
    <div className="ml-7 space-y-0.5 border-l border-border-light pl-2">
      <button type="button" onClick={chat.onNewChat} className={`${CONVERSATION_ROW} font-medium text-accent-dark hover:bg-accent/10`}>
        <PlusIcon className="h-4 w-4 shrink-0" />
        {t('chat.newChat')}
      </button>
      {rows.map(conversation => (
        <button
          key={conversation.id}
          type="button"
          onClick={() => chat.onSelectConversation(conversation.id)}
          aria-current={conversation.id === chat.activeConversationId ? 'true' : undefined}
          className={`${CONVERSATION_ROW} ${
            conversation.id === chat.activeConversationId
              ? 'bg-accent/12 font-medium text-accent-dark'
              : 'text-text-secondary hover:bg-surface-2 hover:text-text-primary'
          }`}
        >
          <span className="min-w-0 flex-1 truncate">{conversation.title}</span>
          <time className="shrink-0 text-xs font-normal text-text-muted">{formatShortDate(conversation.updated_at)}</time>
        </button>
      ))}
      {chat.conversations.length > rows.length && (
        <button type="button" onClick={chat.onShowAll} className={`${CONVERSATION_ROW} text-text-muted hover:bg-surface-2 hover:text-text-primary`}>
          {formatTemplate(t('sidebar.allConversations'), { count: chat.conversations.length })}
        </button>
      )}
    </div>
  );
}

type DropLine = 'before' | 'after' | null;

/** 插入线：绝对定位，不改变布局（拖拽中的矩形是开始时量的，不能让它们错位） */
function DropLineMarker({ place }: { place: DropLine }) {
  if (!place) return null;
  return (
    <span
      aria-hidden="true"
      className={`pointer-events-none absolute inset-x-2 z-10 h-0.5 rounded-full bg-accent ${place === 'before' ? '-top-[3px]' : '-bottom-[3px]'}`}
    />
  );
}

interface CardProps {
  character: Character;
  selected: boolean;
  onSelect: (id: string, character: Character) => void;
  editLabel: string;
  /** 正被另一个角色拖到上面：松手就会合并成分组 */
  combineTarget?: boolean;
  dropLine?: DropLine;
}

/** 单张可拖拽角色卡片：卡片本体作为拖拽手柄，右侧编辑按钮独立可点 */
function SortableCharacterCard({ character, selected, onSelect, editLabel, combineTarget = false, dropLine = null }: CardProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: character.id });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    // 拖拽中的卡片轻微提亮，让其他卡片让位时视觉更清晰
    opacity: isDragging ? 0.6 : 1,
    zIndex: isDragging ? 5 : 'auto',
    touchAction: 'manipulation',
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`group relative flex w-full items-center gap-3 rounded-xl px-2 py-1.5 text-left transition-colors duration-200 ${
        combineTarget
          ? 'bg-accent/12 ring-2 ring-accent'
          : selected ? 'bg-accent/10' : 'hover:bg-surface-2'
      } ${isDragging ? 'cursor-grabbing bg-surface shadow-lg' : 'cursor-grab'}`}
      // 拖拽 listeners 只挂在卡片本体，编辑按钮自行 stopPropagation 即可豁免
      {...attributes}
      {...listeners}
      onClick={() => {
        if (isDragging) return;
        onSelect(character.id, character);
      }}
      // Enter 保留角色选择语义；其余按键继续交给 dnd-kit，避免覆盖 KeyboardSensor listener。
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          if (isDragging) return;
          e.preventDefault();
          onSelect(character.id, character);
          return;
        }
        listeners?.onKeyDown?.(e);
      }}
      role="button"
      tabIndex={0}
    >
      <DropLineMarker place={dropLine} />
      <div
        className={`flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-xl ${
          selected ? 'bg-accent-solid text-white' : 'bg-surface-2 text-text-secondary'
        }`}
      >
        {character.avatar_url ? (
          <img
            src={character.avatar_url}
            alt={character.name}
            className="h-full w-full object-cover"
            loading="lazy"
            draggable={false}
          />
        ) : (
          <span className="text-sm font-semibold">{character.name[0]}</span>
        )}
      </div>

      <div className="min-w-0 flex-1">
        <span className={`block truncate text-[0.9375rem] text-text-primary ${selected ? 'font-semibold' : ''}`}>{character.name}</span>
      </div>

      <Link
        href={`/characters/${character.id}`}
        // 编辑按钮要避开拖拽手势：阻止 pointerdown 冒泡到卡片，否则 dnd-kit 会把按下当成开始拖
        onPointerDown={e => e.stopPropagation()}
        onMouseDown={e => e.stopPropagation()}
        onTouchStart={e => e.stopPropagation()}
        onClick={e => e.stopPropagation()}
        // 触控设备没有可靠 hover：始终显示编辑按钮，避免平板侧栏变窄后「消失」
        className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full p-2 text-text-muted transition-colors hover:bg-surface-2 hover:text-accent"
        aria-label={editLabel}
      >
        <PencilIcon className="h-4 w-4" />
      </Link>
    </div>
  );
}

/** 分组图标：最多四个成员头像拼成 2×2 */
function GroupAvatarStack({ members, highlighted }: { members: Character[]; highlighted: boolean }) {
  return (
    <div
      aria-hidden="true"
      className={`grid h-9 w-9 shrink-0 grid-cols-2 grid-rows-2 gap-0.5 overflow-hidden rounded-xl p-0.5 ${
        highlighted ? 'bg-accent-solid/80' : 'bg-surface-3'
      }`}
    >
      {members.slice(0, 4).map(member => (
        <div
          key={member.id}
          className="flex items-center justify-center overflow-hidden rounded-[5px] bg-surface text-[0.5625rem] font-semibold leading-none text-text-secondary"
        >
          {member.avatar_url ? (
            <img src={member.avatar_url} alt="" className="h-full w-full object-cover" loading="lazy" draggable={false} />
          ) : (
            member.name[0]
          )}
        </div>
      ))}
    </div>
  );
}

interface GroupProps {
  group: CharacterGroupEntry;
  members: Character[];
  expanded: boolean;
  /** 选中的角色在这个分组里（收起时给标题行一点提示） */
  containsSelected: boolean;
  /** 正被角色拖进来 */
  joinTarget: boolean;
  dropLine: DropLine;
  onToggle: () => void;
  onEdit: () => void;
  children: ReactNode;
}

/**
 * 可拖拽的分组：整块（标题 + 展开的成员）一起排序，只有标题行是拖拽手柄；
 * 成员各自在内层 SortableContext 里排序，也能拖出分组。
 */
function SortableCharacterGroup({ group, members, expanded, containsSelected, joinTarget, dropLine, onToggle, onEdit, children }: GroupProps) {
  const { t } = useTranslation();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: groupKey(group.id) });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.6 : 1,
    zIndex: isDragging ? 5 : 'auto',
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`relative rounded-xl transition-colors duration-200 ${
        joinTarget ? 'bg-accent/8 ring-2 ring-accent' : ''
      } ${isDragging ? 'bg-surface shadow-lg' : ''}`}
    >
      <DropLineMarker place={dropLine} />
      <div
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        onClick={() => {
          if (isDragging) return;
          onToggle();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            if (isDragging) return;
            e.preventDefault();
            onToggle();
            return;
          }
          listeners?.onKeyDown?.(e);
        }}
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        data-character-group={group.id}
        style={{ touchAction: 'manipulation' }}
        className={`group flex w-full items-center gap-3 rounded-xl px-2 py-1.5 text-left transition-colors duration-200 ${
          !expanded && containsSelected ? 'bg-accent/10' : 'hover:bg-surface-2'
        } ${isDragging ? 'cursor-grabbing' : 'cursor-grab'}`}
      >
        <GroupAvatarStack members={members} highlighted={!expanded && containsSelected} />
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className={`truncate text-[0.9375rem] text-text-primary ${!expanded && containsSelected ? 'font-semibold' : ''}`}>
            {group.name}
          </span>
          <span className="shrink-0 rounded-full bg-surface-2 px-1.5 text-[0.6875rem] leading-5 text-text-muted" aria-label={formatTemplate(t('sidebar.groupCount'), { count: members.length })}>
            {members.length}
          </span>
          <ChevronDownIcon className={`h-3.5 w-3.5 shrink-0 text-text-muted transition-transform duration-200 ${expanded ? '' : '-rotate-90'}`} />
        </div>
        <button
          type="button"
          // 与角色卡的编辑按钮一样避开拖拽手势
          onPointerDown={e => e.stopPropagation()}
          onMouseDown={e => e.stopPropagation()}
          onTouchStart={e => e.stopPropagation()}
          onKeyDown={e => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onEdit();
          }}
          className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full p-2 text-text-muted transition-colors hover:bg-surface-2 hover:text-accent"
          aria-label={`${t('sidebar.groupEdit')}：${group.name}`}
        >
          <PencilIcon className="h-4 w-4" />
        </button>
      </div>
      {expanded && (
        <div className="ml-[1.375rem] mt-1 space-y-1 border-l border-border-light pb-0.5 pl-2">
          {children}
        </div>
      )}
    </div>
  );
}

function readDropIntent(collisions: Collision[] | null | undefined): CharacterDropIntent | null {
  const intent = collisions?.[0]?.data?.intent as CharacterDropIntent | undefined;
  return intent ?? null;
}

/** 与被拖条目同一层（同一个 SortableContext）的 key：组内成员只和同组成员比，其余在顶层比 */
function siblingKeys(activeKey: string, snapshot: CharacterDndSnapshot): Set<string> {
  for (const members of snapshot.expandedMembers.values()) {
    if (members.includes(activeKey)) return new Set(members);
  }
  return new Set(snapshot.topKeys);
}

function renderedGroupOf(activeKey: string, snapshot: CharacterDndSnapshot): string | null {
  for (const [key, members] of snapshot.expandedMembers) {
    if (members.includes(activeKey)) return key;
  }
  return null;
}

export default function CharacterList({ selectedId, onSelect, chat }: Props) {
  const router = useRouter();
  // 优先用模块缓存做首屏，避免移动端 Modal 重挂载时空白闪一下
  const [characters, setCharacters] = useState<Character[]>(() => getCharacterListCache() ?? []);
  const [groups, setGroups] = useState<CharacterGroup[]>(() => getCharacterGroupsCache() ?? []);
  const [listError, setListError] = useState('');
  const [loading, setLoading] = useState(() => getCharacterListCache() === null);
  const [retryRevision, setRetryRevision] = useState(0);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(readExpandedGroups);
  const [dropIntent, setDropIntent] = useState<CharacterDropIntent | null>(null);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const keyboardDragRef = useRef(false);
  const { t } = useTranslation();

  const layout = useMemo(() => buildCharacterLayout(characters, groups), [characters, groups]);
  const characterById = useMemo(() => new Map(characters.map(character => [character.id, character])), [characters]);

  // 选中的角色在收起的分组里时自动展开（只在选中目标或它所在分组变化时触发一次，之后仍可手动收起）
  const selectedGroupId = selectedId ? findGroupOfCharacter(layout, selectedId) : null;
  const autoExpandKey = selectedId && selectedGroupId ? `${selectedId}:${selectedGroupId}` : null;
  const [autoExpandedFor, setAutoExpandedFor] = useState<string | null>(null);
  if (autoExpandKey !== autoExpandedFor) {
    setAutoExpandedFor(autoExpandKey);
    if (selectedGroupId && !expandedGroups.has(selectedGroupId)) {
      setExpandedGroups(current => new Set(current).add(selectedGroupId));
    }
  }

  useEffect(() => {
    writeExpandedGroups(expandedGroups);
  }, [expandedGroups]);

  /** 碰撞检测读取的布局快照：只包含当前真正渲染出来的条目 */
  const snapshot = useMemo<CharacterDndSnapshot>(() => {
    const expandedMembers = new Map<string, string[]>();
    const memberCounts = new Map<string, number>();
    for (const entry of layout) {
      if (entry.type !== 'group') continue;
      const key = groupKey(entry.id);
      memberCounts.set(key, entry.members.length);
      if (expandedGroups.has(entry.id)) expandedMembers.set(key, entry.members);
    }
    return { topKeys: layout.map(layoutEntryKey), expandedMembers, memberCounts };
  }, [layout, expandedGroups]);
  const snapshotRef = useRef(snapshot);
  useLayoutEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  // 首帧已由模块缓存渲染出完整列表，绘制前恢复滚动位置，避免先闪顶部再跳走
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = savedScrollTop;
  }, []);

  /**
   * 指针拖动角色：按落点区分排序 / 合并 / 加入分组 / 拖出分组（见 character-list-dnd）。
   * 拖动分组、键盘拖动：沿用原来的 closestCenter，只在同一层里比较，行为与分组功能上线前一致。
   */
  const collisionDetection = useCallback<CollisionDetection>((args) => {
    const activeKey = String(args.active.id);
    const current = snapshotRef.current;
    if (!keyboardDragRef.current && args.collisionRect) {
      const centerY = args.collisionRect.top + args.collisionRect.height / 2;
      const intent = computeCharacterDropIntent(activeKey, centerY, args.droppableRects, current);
      if (intent) return [{ id: intent.overId, data: { intent } }];
    }
    const siblings = siblingKeys(activeKey, current);
    return closestCenter({
      ...args,
      droppableContainers: args.droppableContainers.filter(container => siblings.has(String(container.id))),
    });
  }, []);

  /** 键盘拖动只在同一层里移动，不会跳进分组成员或跳出分组 */
  const keyboardCoordinates = useCallback<KeyboardCoordinateGetter>((event, args) => {
    const { droppableContainers, active } = args.context;
    if (!active) return sortableKeyboardCoordinates(event, args);
    const siblings = siblingKeys(String(active.id), snapshotRef.current);
    // sortableKeyboardCoordinates 只用到 getEnabled / get；Map 方法不能换 receiver，逐个转发
    const scoped = {
      getEnabled: () => droppableContainers.getEnabled().filter(container => siblings.has(String(container.id))),
      get: (id: Parameters<typeof droppableContainers.get>[0]) => droppableContainers.get(id),
    } as unknown as typeof droppableContainers;
    return sortableKeyboardCoordinates(event, { ...args, context: { ...args.context, droppableContainers: scoped } });
  }, []);

  // 桌面端鼠标按下后移动 5px 才进入拖拽，避免误触；
  // 移动端长按 220ms 进入拖拽，避免和列表纵向滚动冲突
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 220, tolerance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: keyboardCoordinates,
      keyboardCodes: {
        start: [KeyboardCode.Space],
        cancel: [KeyboardCode.Esc],
        end: [KeyboardCode.Space],
      },
    }),
  );

  useEffect(() => subscribeCharacterList(setCharacters), []);
  useEffect(() => subscribeCharacterGroups(setGroups), []);

  useEffect(() => {
    let cancelled = false;
    loadCharacterList()
      .then(() => {
        if (!cancelled) setListError('');
      })
      .catch(() => {
        if (!cancelled) setListError(t('common.loadFailed'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [retryRevision, t]);

  const handleCreate = async () => {
    setListError('');
    try {
      const newCharacter = await parseJsonResponse<Character>(await fetch('/api/characters', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: t('char.newCharacterName') }),
      }));
      setCharacterListCache([newCharacter, ...(getCharacterListCache() ?? characters)]);
      // 新角色插在列表顶部，编辑完返回时要能直接看到它
      savedScrollTop = 0;
      sessionStorage.setItem('lumimuse_new_character_id', newCharacter.id);
      onSelect(newCharacter.id, newCharacter);
      router.push(`/characters/${newCharacter.id}`);
    } catch {
      setListError(t('common.operationFailed'));
    }
  };

  /** 乐观写入布局：先改本地缓存（多实例同步），再整体 PUT；失败则回滚 */
  const commitLayout = async (next: CharacterLayoutEntry[]) => {
    const previousCharacters = getCharacterListCache() ?? characters;
    const previousGroups = getCharacterGroupsCache() ?? groups;
    const applied = applyCharacterLayout(previousCharacters, previousGroups, next);
    setCharacterLayoutCache(applied.characters, applied.groups);
    try {
      const res = await enqueueLayoutWrite(() => fetch('/api/characters/reorder', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: characterLayoutPayload(next) }),
      }));
      if (!res.ok) throw new Error('reorder failed');
    } catch (err) {
      console.warn('[character-reorder] 排序持久化失败，已回滚：', err);
      setListError(t('common.operationFailed'));
      setCharacterLayoutCache(previousCharacters, previousGroups);
    }
  };

  const renameGroup = async (groupId: string, name: string) => {
    const current = getCharacterGroupsCache() ?? groups;
    const previousName = current.find(group => group.id === groupId)?.name;
    if (previousName === undefined || previousName === name) return;
    const withName = (list: CharacterGroup[], value: string) => list.map(group => (group.id === groupId ? { ...group, name: value } : group));
    setCharacterLayoutCache(getCharacterListCache() ?? characters, withName(current, name));
    try {
      const res = await enqueueLayoutWrite(() => fetch(`/api/character-groups/${encodeURIComponent(groupId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      }));
      if (!res.ok) throw new Error('rename failed');
    } catch (err) {
      console.warn('[character-group] 分组改名失败，已回滚：', err);
      setListError(t('common.operationFailed'));
      // 只回滚名字，不动这期间可能发生的其他排序
      setCharacterLayoutCache(getCharacterListCache() ?? characters, withName(getCharacterGroupsCache() ?? [], previousName));
    }
  };

  const toggleGroup = (groupId: string) => {
    setExpandedGroups(current => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };

  const handleDragStart = (event: DragStartEvent) => {
    keyboardDragRef.current = typeof KeyboardEvent !== 'undefined' && event.activatorEvent instanceof KeyboardEvent;
    setDropIntent(null);
  };

  const handleDragMove = (event: DragMoveEvent) => {
    const intent = readDropIntent(event.collisions);
    setDropIntent(current => (dropIntentKey(current) === dropIntentKey(intent) ? current : intent));
  };

  const handleDragCancel = () => {
    keyboardDragRef.current = false;
    setDropIntent(null);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    keyboardDragRef.current = false;
    setDropIntent(null);
    const { active, over } = event;
    const activeKey = String(active.id);
    const ownGroupKey = renderedGroupOf(activeKey, snapshot);
    const ownGroupId = ownGroupKey ? findGroupOfCharacter(layout, activeKey) : null;
    const intent = readDropIntent(event.collisions);
    let next = layout;
    let createdGroupId: string | null = null;

    if (intent?.kind === 'combine') {
      createdGroupId = createCharacterGroupId();
      next = combineCharacters(layout, activeKey, intent.targetId, { id: createdGroupId, name: t('sidebar.groupDefaultName') });
    } else if (intent?.kind === 'join') {
      next = insertIntoGroup(layout, activeKey, intent.groupId, intent.index);
    } else if (intent?.kind === 'out') {
      next = moveCharacterToTopLevel(layout, activeKey, intent.referenceKey, intent.place);
    } else {
      const overKey = intent?.kind === 'reorder' ? intent.overId : over ? String(over.id) : null;
      if (!overKey || overKey === activeKey) return;
      next = ownGroupId
        ? moveGroupMember(layout, ownGroupId, activeKey, overKey)
        : moveTopLevelEntry(layout, activeKey, overKey);
    }

    if (sameCharacterLayout(next, layout)) return;
    // 新建的分组直接展开，让人看到刚拖进去的两个角色
    if (createdGroupId && findCharacterGroup(next, createdGroupId)) {
      const id = createdGroupId;
      setExpandedGroups(current => new Set(current).add(id));
    }
    void commitLayout(next);
  };

  const handleGroupSave = (groupId: string, result: CharacterGroupEditResult) => {
    setEditingGroupId(null);
    const group = findCharacterGroup(layout, groupId);
    if (!group) return;
    const renamed = result.name !== group.name;
    let next = setCharacterGroupMembers(layout, groupId, result.memberIds);
    const stillExists = Boolean(findCharacterGroup(next, groupId));
    if (stillExists && renamed) {
      next = renameCharacterGroupInLayout(next, groupId, result.name);
      void renameGroup(groupId, result.name);
    }
    if (!sameCharacterLayout(next, layout)) void commitLayout(next);
  };

  const handleGroupDissolve = (groupId: string) => {
    setEditingGroupId(null);
    const next = dissolveCharacterGroup(layout, groupId);
    if (!sameCharacterLayout(next, layout)) void commitLayout(next);
  };

  const combineTargetId = dropIntent?.kind === 'combine' ? dropIntent.targetId : null;
  const joinGroupId = dropIntent?.kind === 'join' ? dropIntent.groupId : null;
  const topDropLine = (key: string): DropLine => (
    dropIntent?.kind === 'out' && dropIntent.referenceKey === key ? dropIntent.place : null
  );
  /** 拖进展开的分组时，在成员之间画插入线 */
  const memberDropLine = (group: CharacterGroupEntry, memberIndex: number): DropLine => {
    if (dropIntent?.kind !== 'join' || dropIntent.groupId !== group.id || !expandedGroups.has(group.id)) return null;
    if (dropIntent.index === memberIndex) return 'before';
    if (dropIntent.index >= group.members.length && memberIndex === group.members.length - 1) return 'after';
    return null;
  };

  const renderCharacter = (character: Character, options: { dropLine?: DropLine } = {}) => (
    <Fragment key={character.id}>
      <SortableCharacterCard
        character={character}
        selected={selectedId === character.id}
        onSelect={onSelect}
        editLabel={t('char.edit')}
        combineTarget={combineTargetId === character.id}
        dropLine={options.dropLine ?? null}
      />
      {chat && chat.characterId === character.id && selectedId === character.id && (
        <ConversationRows chat={chat} />
      )}
    </Fragment>
  );

  const editingGroup = editingGroupId ? findCharacterGroup(layout, editingGroupId) : null;

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between pb-1 pl-5 pr-3">
        <span className="text-xs font-medium text-text-muted" title={t('sidebar.groupDragHint')}>{t('sidebar.characters')}</span>
        <button
          onClick={handleCreate}
          className="flex min-h-11 items-center gap-1 rounded-lg px-2 text-xs font-medium text-accent-dark transition-colors hover:bg-accent/10"
        >
          <PlusIcon className="h-4 w-4" />
          {t('sidebar.create')}
        </button>
      </div>
      {listError && (
        <div role="alert" className="flex items-center gap-2 px-5 pb-2 text-xs text-danger">
          <span className="flex-1">{listError}</span>
          <button type="button" className="soft-button soft-button-ghost" onClick={() => {
            setListError('');
            setLoading(characters.length === 0);
            setRetryRevision(current => current + 1);
          }}>{t('common.retry')}</button>
        </div>
      )}

      <div
        ref={scrollRef}
        data-sidebar-scroll
        onScroll={e => { savedScrollTop = e.currentTarget.scrollTop; }}
        className="min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-contain px-3 pb-4"
      >
        {loading && characters.length === 0 && (
          <ContentState mode="loading" title={t('common.loading')} className="px-2 py-6" />
        )}
        {!loading && !listError && characters.length === 0 && (
          <ContentState mode="empty" title={t('sidebar.empty')} icon={<SparkIcon className="h-5 w-5" />} className="px-2 py-6" />
        )}

        <DndContext
          sensors={sensors}
          collisionDetection={collisionDetection}
          onDragStart={handleDragStart}
          onDragMove={handleDragMove}
          onDragEnd={handleDragEnd}
          onDragCancel={handleDragCancel}
        >
          <SortableContext items={snapshot.topKeys} strategy={verticalListSortingStrategy}>
            <div className="space-y-1">
              {layout.map(entry => {
                if (entry.type === 'character') {
                  const character = characterById.get(entry.id);
                  return character ? renderCharacter(character, { dropLine: topDropLine(entry.id) }) : null;
                }
                const members = entry.members
                  .map(id => characterById.get(id))
                  .filter((member): member is Character => Boolean(member));
                const expanded = expandedGroups.has(entry.id);
                return (
                  <SortableCharacterGroup
                    key={groupKey(entry.id)}
                    group={entry}
                    members={members}
                    expanded={expanded}
                    containsSelected={selectedGroupId === entry.id}
                    joinTarget={joinGroupId === entry.id}
                    dropLine={topDropLine(groupKey(entry.id))}
                    onToggle={() => toggleGroup(entry.id)}
                    onEdit={() => setEditingGroupId(entry.id)}
                  >
                    {expanded && (
                      <SortableContext items={entry.members} strategy={verticalListSortingStrategy}>
                        {members.map(member => renderCharacter(member, {
                          dropLine: memberDropLine(entry, entry.members.indexOf(member.id)),
                        }))}
                      </SortableContext>
                    )}
                  </SortableCharacterGroup>
                );
              })}
            </div>
          </SortableContext>
        </DndContext>
      </div>

      <CharacterGroupEditor
        group={editingGroup}
        layout={layout}
        characterById={characterById}
        onSave={handleGroupSave}
        onDissolve={handleGroupDissolve}
        onClose={() => setEditingGroupId(null)}
      />
    </div>
  );
}
