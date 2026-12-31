'use client';

import { Fragment, useCallback, useId, useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import {
  DndContext,
  DragOverlay,
  KeyboardCode,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useDroppable,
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
import { Character, CharacterGroup, CharacterSummary, Conversation } from '@/types';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { formatShortDate } from '@/lib/chat-view-utils';
import { expectOkResponse, HttpResponseError, parseJsonResponse } from '@/lib/http';
import {
  enqueueCharacterLayoutWrite,
  getCharacterGroupsCache,
  getCharacterListCache,
  loadCharacterList,
  saveCharacterGroupName,
  saveCharacterLayout,
  setCharacterListCache,
  subscribeCharacterGroups,
  subscribeCharacterList,
} from '@/lib/character-list-cache';
import {
  buildCharacterLayout,
  characterLayoutPayload,
  combineCharacters,
  createCharacterGroup,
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
  GROUP_EXIT_ZONE_ID,
  computeCharacterDropIntent,
  computeGroupExitIntent,
  dropIntentKey,
  type CharacterDndSnapshot,
  type CharacterDropIntent,
} from '@/lib/character-list-dnd';
import { ArrowLeftIcon, ChevronDownIcon, MoreVerticalIcon, PencilIcon, PlusIcon, SparkIcon, TrashIcon } from '@/components/ui/icons';
import ActionMenu, { type ActionMenuItem } from '@/components/ui/ActionMenu';
import ContentState from '@/components/ui/ContentState';
import CharacterGroupEditor, { type CharacterGroupCreateSeed, type CharacterGroupEditResult } from './CharacterGroupEditor';

/**
 * 列表滚动位置（模块级）：移动端抽屉每次打开都会重新挂载 CharacterList，
 * 进编辑页再返回首页也会重挂载；记住位置，重新打开时回到上次浏览处而不是顶部。
 * 主列表与分组页各记各的：从分组返回时回到进入前的位置。
 */
let savedScrollTop = 0;
const savedGroupScroll = new Map<string, number>();

/** 当前打开的分组页、上次处理过的选中角色（模块级，抽屉重挂载后保持） */
let savedOpenGroupId: string | null = null;
let savedSeenSelectedId: string | null = null;
/** 展开了对话列表的角色（模块级，抽屉重挂载后保持）；换一个角色就收起，进入角色时默认收起 */
let savedExpandedChatId: string | null = null;

/** 选中角色卡下方直接列出的最近对话条数；其余走「全部 N 个对话」打开对话抽屉 */
const SIDEBAR_CONVERSATION_PREVIEW = 5;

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
  onSelect: (id: string, character: CharacterSummary) => void;
  chat?: SidebarChat | null;
}

const CONVERSATION_ROW = 'flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 text-left text-sm transition-colors';

/**
 * 选中角色卡下方的对话入口：默认收起，只露出一条紧贴角色卡底边、居中一个箭头的长条，
 * 点开才列出对话。长条固定在角色卡下面，展开后不移位，原地再点即收起。
 */
function ConversationSection({ chat, expanded, onToggle }: {
  chat: SidebarChat;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const listId = useId();
  return (
    // -mt-1 抵消列表 space-y-1 的间距，长条和角色卡拼成一整块
    <div className="-mt-1">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        aria-label={expanded
          ? t('sidebar.collapseConversations')
          : formatTemplate(t('sidebar.expandConversations'), { count: chat.conversations.length })}
        className="flex h-7 w-full items-center justify-center rounded-b-xl bg-accent/10 text-accent-dark/60 transition-colors hover:bg-accent/15 hover:text-accent-dark focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        <ChevronDownIcon className={`h-4 w-4 transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`} />
      </button>
      {expanded && (
        <div className="ml-7 mt-1 border-l border-border-light pl-2">
          <ConversationRows id={listId} chat={chat} />
        </div>
      )}
    </div>
  );
}

function ConversationRows({ id, chat }: { id: string; chat: SidebarChat }) {
  const { t } = useTranslation();
  const preview = chat.conversations.slice(0, SIDEBAR_CONVERSATION_PREVIEW);
  // 当前对话不在前几条里时也要看得到选中态
  const active = chat.conversations.find(item => item.id === chat.activeConversationId);
  const rows = active && !preview.includes(active) ? [...preview.slice(0, -1), active] : preview;
  return (
    <div id={id} className="space-y-0.5">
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

interface CardProps {
  character: CharacterSummary;
  selected: boolean;
  onSelect: (id: string, character: CharacterSummary) => void;
  actionMenuLabel: string;
  actionMenuItems: ActionMenuItem[];
  /** 正被另一个角色拖到上面：松手就会合并成分组 */
  combineTarget?: boolean;
  /** 拖动时由 DragOverlay 跟手（分组页），原位只留一个淡淡的占位 */
  overlayDrag?: boolean;
  /** 下方紧贴着对话列表的展开长条：底边不圆角，与长条拼成一块 */
  attached?: boolean;
}

/** 单张可拖拽角色卡片：主按钮负责选择与拖拽排序，右侧操作菜单作为兄弟元素避免嵌套交互控件 */
function SortableCharacterCard({
  character,
  selected,
  onSelect,
  actionMenuLabel,
  actionMenuItems,
  combineTarget = false,
  overlayDrag = false,
  attached = false,
}: CardProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: character.id });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    // 拖拽中的卡片轻微提亮，让其他卡片让位时视觉更清晰
    opacity: isDragging ? (overlayDrag ? 0.35 : 0.6) : 1,
    zIndex: isDragging ? 5 : 'auto',
    touchAction: 'manipulation',
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      // h-14（56px）与 master 的 py-1.5 + min-h-11 及拖拽预览一致；左右内边距移进主按钮，消除不可点空隙
      className={`group flex h-14 w-full items-center pr-2 text-left transition-colors duration-200 ${
        attached && !isDragging ? 'rounded-t-xl' : 'rounded-xl'
      } ${
        combineTarget
          ? 'bg-accent/12 ring-2 ring-accent'
          : selected ? 'bg-accent/10' : 'hover:bg-surface-2'
      } ${isDragging ? (overlayDrag ? '' : 'bg-surface shadow-lg') : ''}`}
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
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
        className={`flex min-w-0 flex-1 items-center gap-3 self-stretch rounded-xl py-1.5 pl-2 pr-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent ${
          isDragging ? 'cursor-grabbing' : 'cursor-grab'
        }`}
      >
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
      </button>

      <ActionMenu triggerLabel={actionMenuLabel} items={actionMenuItems} />
    </div>
  );
}

/** 分组页拖动时跟手的卡片副本（不受列表滚动区裁切，能拖到标题栏上） */
function CharacterCardPreview({ character, selected }: { character: CharacterSummary; selected: boolean }) {
  return (
    <div className="flex w-full cursor-grabbing items-center gap-3 rounded-xl bg-surface px-2 py-1.5 shadow-lg ring-1 ring-border-light">
      <div
        className={`flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-xl ${
          selected ? 'bg-accent-solid text-white' : 'bg-surface-2 text-text-secondary'
        }`}
      >
        {character.avatar_url ? (
          <img src={character.avatar_url} alt="" className="h-full w-full object-cover" draggable={false} />
        ) : (
          <span className="text-sm font-semibold">{character.name[0]}</span>
        )}
      </div>
      <span className={`min-w-0 flex-1 truncate text-[0.9375rem] text-text-primary ${selected ? 'font-semibold' : ''}`}>{character.name}</span>
      <span aria-hidden="true" className="flex min-h-11 min-w-11 shrink-0 items-center justify-center p-2 text-text-muted">
        <MoreVerticalIcon className="h-4 w-4" />
      </span>
    </div>
  );
}

/** 分组图标：最多四个成员头像拼成 2×2 */
function GroupAvatarStack({ members, highlighted = false }: { members: CharacterSummary[]; highlighted?: boolean }) {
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

function MemberCount({ count }: { count: number }) {
  const { t } = useTranslation();
  return (
    <span className="shrink-0 rounded-full bg-surface-2 px-1.5 text-[0.6875rem] leading-5 text-text-muted">
      <span aria-hidden="true">{count}</span>
      <span className="sr-only">{formatTemplate(t('sidebar.groupCount'), { count })}</span>
    </span>
  );
}

interface GroupRowProps {
  group: CharacterGroupEntry;
  members: CharacterSummary[];
  /** 选中的角色在这个分组里 */
  containsSelected: boolean;
  /** 正被角色拖到上面：松手就会加入 */
  joinTarget: boolean;
  onOpen: () => void;
  actionMenuLabel: string;
  actionMenuItems: ActionMenuItem[];
}

/** 主列表里的分组行：与角色卡一样整行可拖动排序，点击进入分组页 */
function SortableGroupRow({
  group,
  members,
  containsSelected,
  joinTarget,
  onOpen,
  actionMenuLabel,
  actionMenuItems,
}: GroupRowProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: groupKey(group.id) });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.6 : 1,
    zIndex: isDragging ? 5 : 'auto',
    touchAction: 'manipulation',
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      onClick={() => {
        if (isDragging) return;
        onOpen();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          if (isDragging) return;
          e.preventDefault();
          onOpen();
          return;
        }
        listeners?.onKeyDown?.(e);
      }}
      role="button"
      tabIndex={0}
      data-character-group={group.id}
      className={`group flex min-h-[3.25rem] w-full items-center gap-3 rounded-xl px-2 py-1.5 text-left transition-colors duration-200 ${
        joinTarget
          ? 'bg-accent/12 ring-2 ring-accent'
          : containsSelected ? 'bg-accent/10' : 'hover:bg-surface-2'
      } ${isDragging ? 'cursor-grabbing bg-surface shadow-lg' : 'cursor-grab'}`}
    >
      <GroupAvatarStack members={members} highlighted={containsSelected} />
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className={`truncate text-[0.9375rem] text-text-primary ${containsSelected ? 'font-semibold' : ''}`}>{group.name}</span>
        <MemberCount count={members.length} />
        <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 -rotate-90 text-text-muted" />
      </div>
      <div
        onPointerDown={e => e.stopPropagation()}
        onMouseDown={e => e.stopPropagation()}
        onTouchStart={e => e.stopPropagation()}
        onClick={e => e.stopPropagation()}
        className="shrink-0"
      >
        <ActionMenu triggerLabel={actionMenuLabel} items={actionMenuItems} />
      </div>
    </div>
  );
}

interface GroupHeaderProps {
  group: CharacterGroupEntry;
  members: CharacterSummary[];
  /** 正在拖动组内成员：标题栏变成「移出分组」的落点 */
  dragging: boolean;
  /** 被拖的成员此刻就在标题栏上 */
  exitActive: boolean;
  onEdit: () => void;
}

/** 分组页标题栏：名称 + 编辑；拖动成员时兼作「拖到这里移出分组」的落点 */
function GroupViewHeader({ group, members, dragging, exitActive, onEdit }: GroupHeaderProps) {
  const { t } = useTranslation();
  const { setNodeRef } = useDroppable({ id: GROUP_EXIT_ZONE_ID });

  return (
    <div ref={setNodeRef} data-group-header className="px-3 pb-2">
      <div
        className={`flex min-h-14 items-center gap-3 rounded-xl px-2 py-1.5 transition-colors duration-200 ${
          dragging
            ? `border-2 border-dashed ${exitActive ? 'border-accent bg-accent/12' : 'border-border bg-surface-2'}`
            : 'border-2 border-transparent bg-surface-2'
        }`}
      >
        <GroupAvatarStack members={members} />
        {dragging ? (
          <span className={`min-w-0 flex-1 truncate text-sm ${exitActive ? 'font-medium text-accent-dark' : 'text-text-secondary'}`}>
            {t('sidebar.groupExitHint')}
          </span>
        ) : (
          <>
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <h3 className="truncate text-[0.9375rem] font-semibold text-text-primary">{group.name}</h3>
              <MemberCount count={members.length} />
            </div>
            <button
              type="button"
              onClick={onEdit}
              className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full p-2 text-text-muted transition-colors hover:bg-surface hover:text-accent"
              aria-label={`${t('sidebar.groupEdit')}：${group.name}`}
            >
              <PencilIcon className="h-4 w-4" />
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function readDropIntent(collisions: Collision[] | null | undefined): CharacterDropIntent | null {
  const intent = collisions?.[0]?.data?.intent as CharacterDropIntent | undefined;
  return intent ?? null;
}

interface ListSnapshot extends CharacterDndSnapshot {
  /** 打开的分组页里的成员；在主列表时为 null */
  groupMembers: string[] | null;
}

/** 与被拖条目同一层的 key：分组页里是组内成员，主列表里是顶层条目 */
function siblingKeys(snapshot: ListSnapshot): Set<string> {
  return new Set(snapshot.groupMembers ?? snapshot.topKeys);
}

export default function CharacterList({ selectedId, onSelect, chat }: Props) {
  const router = useRouter();
  // 优先用模块缓存做首屏，避免移动端 Modal 重挂载时空白闪一下
  const [characters, setCharacters] = useState<CharacterSummary[]>(() => getCharacterListCache() ?? []);
  const [groups, setGroups] = useState<CharacterGroup[]>(() => getCharacterGroupsCache() ?? []);
  const [listError, setListError] = useState('');
  const [loading, setLoading] = useState(() => getCharacterListCache() === null);
  const [retryRevision, setRetryRevision] = useState(0);
  const [openGroupId, setOpenGroupId] = useState<string | null>(() => savedOpenGroupId);
  const [activeDragId, setActiveDragId] = useState<string | null>(null);
  const dragging = activeDragId !== null;
  const [dropIntent, setDropIntent] = useState<CharacterDropIntent | null>(null);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [creatingGroupSeed, setCreatingGroupSeed] = useState<CharacterGroupCreateSeed | null>(null);
  const [statusMessage, setStatusMessage] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);
  const keyboardDragRef = useRef(false);
  const { t } = useTranslation();

  const layout = useMemo(() => buildCharacterLayout(characters, groups), [characters, groups]);
  const characterById = useMemo(() => new Map(characters.map(character => [character.id, character])), [characters]);
  // 分组被解散或清空后自动回到主列表
  const openGroup = openGroupId ? findCharacterGroup(layout, openGroupId) : null;
  const openGroupKey = openGroup?.id ?? null;
  const selectedGroupId = selectedId ? findGroupOfCharacter(layout, selectedId) : null;

  // 从外部选中了角色（初次进入、全局搜索跳转等）：切到它所在的列表——分组里的进那个分组页，
  // 未分组的回主列表，让选中的角色和它下面的对话行露出来。
  // 只在选中目标变化时触发一次；角色加载出来之前不算「看过」，加载后再判断。
  const [seenSelectedId, setSeenSelectedId] = useState<string | null>(() => savedSeenSelectedId);
  const [expandedChatId, setExpandedChatId] = useState<string | null>(() => savedExpandedChatId);
  if (selectedId !== seenSelectedId && (selectedId === null || characterById.has(selectedId))) {
    setSeenSelectedId(selectedId);
    if (selectedId !== null && selectedGroupId !== openGroupId) setOpenGroupId(selectedGroupId);
    if (expandedChatId !== null && expandedChatId !== selectedId) setExpandedChatId(null);
  }

  useEffect(() => {
    savedOpenGroupId = openGroupId;
    savedSeenSelectedId = seenSelectedId;
    savedExpandedChatId = expandedChatId;
  }, [openGroupId, seenSelectedId, expandedChatId]);

  /** 碰撞检测读取的快照 */
  const snapshot = useMemo<ListSnapshot>(() => {
    const memberCounts = new Map<string, number>();
    for (const entry of layout) {
      if (entry.type === 'group') memberCounts.set(groupKey(entry.id), entry.members.length);
    }
    return { topKeys: layout.map(layoutEntryKey), memberCounts, groupMembers: openGroup?.members ?? null };
  }, [layout, openGroup]);
  const snapshotRef = useRef(snapshot);
  useLayoutEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  // 首帧已由模块缓存渲染出完整列表，绘制前恢复滚动位置，避免先闪顶部再跳走；
  // 进出分组页时各自回到上次的位置（新进入的分组从顶部开始）
  useLayoutEffect(() => {
    if (!scrollRef.current) return;
    scrollRef.current.scrollTop = openGroupKey
      ? (savedGroupScroll.get(openGroupKey) ?? 0)
      : savedScrollTop;
  }, [openGroupKey]);

  /**
   * 主列表里指针拖动角色：按落点区分排序 / 合并 / 加入分组（见 character-list-dnd）。
   * 分组页里指针拖动：拖到标题栏移出分组，其余是组内排序。
   * 拖动分组、键盘拖动：沿用原来的 closestCenter，只在同一层里比较，行为与分组功能上线前一致。
   */
  const collisionDetection = useCallback<CollisionDetection>((args) => {
    const activeKey = String(args.active.id);
    const current = snapshotRef.current;
    if (!keyboardDragRef.current && args.collisionRect) {
      const centerY = args.collisionRect.top + args.collisionRect.height / 2;
      const intent = current.groupMembers
        ? computeGroupExitIntent(activeKey, centerY, args.droppableRects)
        : computeCharacterDropIntent(activeKey, centerY, args.droppableRects, current);
      if (intent) return [{ id: intent.overId, data: { intent } }];
    }
    const siblings = siblingKeys(current);
    return closestCenter({
      ...args,
      droppableContainers: args.droppableContainers.filter(container => siblings.has(String(container.id))),
    });
  }, []);

  /** 键盘拖动只在同一层里移动 */
  const keyboardCoordinates = useCallback<KeyboardCoordinateGetter>((event, args) => {
    const { droppableContainers } = args.context;
    const siblings = siblingKeys(snapshotRef.current);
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

  /** 乐观写入布局，并让服务端校验本次操作采用的基准。 */
  const commitLayout = async (base: CharacterLayoutEntry[], next: CharacterLayoutEntry[]) => {
    try {
      const saved = await saveCharacterLayout(base, next, async () => {
        const response = await fetch('/api/characters/reorder', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ baseItems: characterLayoutPayload(base), items: characterLayoutPayload(next) }),
        });
        await expectOkResponse(response);
      });
      if (!saved) setListError(t('sidebar.layoutConflict'));
    } catch (err) {
      const conflict = err instanceof HttpResponseError && err.status === 409;
      setListError(t(conflict ? 'sidebar.layoutConflict' : 'common.operationFailed'));
    }
  };

  const handleCreate = async () => {
    setListError('');
    const targetGroupId = openGroup?.id ?? null;
    try {
      const newCharacter = await enqueueCharacterLayoutWrite(async () => {
        const created = await parseJsonResponse<Character>(await fetch('/api/characters', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: t('char.newCharacterName') }),
        }));
        setCharacterListCache([created, ...(getCharacterListCache() ?? characters)]);
        return created;
      });
      if (targetGroupId) {
        // 在分组页里新建：直接放进这个分组的最前面
        const current = buildCharacterLayout(getCharacterListCache() ?? [], getCharacterGroupsCache() ?? groups);
        const next = insertIntoGroup(current, newCharacter.id, targetGroupId, 0);
        if (!sameCharacterLayout(current, next)) void commitLayout(current, next);
        savedGroupScroll.set(targetGroupId, 0);
      } else {
        // 新角色插在列表顶部，编辑完返回时要能直接看到它
        savedScrollTop = 0;
      }
      sessionStorage.setItem('lumimuse_new_character_id', newCharacter.id);
      onSelect(newCharacter.id, newCharacter);
      router.push(`/characters/${newCharacter.id}`);
    } catch {
      setListError(t('common.operationFailed'));
    }
  };

  const renameGroup = async (groupId: string, name: string) => {
    try {
      await saveCharacterGroupName(groupId, name, async () => {
        const response = await fetch(`/api/character-groups/${encodeURIComponent(groupId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        });
        await expectOkResponse(response);
      });
    } catch (err) {
      console.warn('[character-group] 分组改名失败：', err);
      setListError(t('common.operationFailed'));
    }
  };

  // 主列表滚动位置由 onScroll 持续记录，进出分组页时 useLayoutEffect 负责恢复
  const openGroupView = (groupId: string) => setOpenGroupId(groupId);
  const closeGroupView = () => setOpenGroupId(null);

  const handleDragStart = (event: DragStartEvent) => {
    keyboardDragRef.current = typeof KeyboardEvent !== 'undefined' && event.activatorEvent instanceof KeyboardEvent;
    setActiveDragId(String(event.active.id));
    setDropIntent(null);
  };

  const handleDragMove = (event: DragMoveEvent) => {
    const intent = readDropIntent(event.collisions);
    setDropIntent(current => (dropIntentKey(current) === dropIntentKey(intent) ? current : intent));
  };

  const resetDrag = () => {
    keyboardDragRef.current = false;
    setActiveDragId(null);
    setDropIntent(null);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    resetDrag();
    const { active, over } = event;
    const activeKey = String(active.id);
    const intent = readDropIntent(event.collisions);
    let next = layout;

    if (openGroup) {
      if (intent?.kind === 'exit') {
        // 移出后排在分组正下方
        next = moveCharacterToTopLevel(layout, activeKey, groupKey(openGroup.id), 'after');
      } else {
        const overKey = intent?.kind === 'reorder' ? intent.overId : over ? String(over.id) : null;
        if (!overKey || overKey === activeKey || !openGroup.members.includes(overKey)) return;
        next = moveGroupMember(layout, openGroup.id, activeKey, overKey);
      }
    } else if (intent?.kind === 'combine') {
      next = combineCharacters(layout, activeKey, intent.targetId, { id: createCharacterGroupId(), name: t('sidebar.groupDefaultName') });
    } else if (intent?.kind === 'join') {
      next = insertIntoGroup(layout, activeKey, intent.groupId, intent.index);
    } else {
      const overKey = intent?.kind === 'reorder' ? intent.overId : over ? String(over.id) : null;
      if (!overKey || overKey === activeKey) return;
      next = moveTopLevelEntry(layout, activeKey, overKey);
    }

    if (sameCharacterLayout(next, layout)) return;
    void commitLayout(layout, next);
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
    if (!sameCharacterLayout(next, layout)) void commitLayout(layout, next);
  };

  const handleGroupDissolve = (groupId: string) => {
    const group = findCharacterGroup(layout, groupId);
    setEditingGroupId(null);
    const next = dissolveCharacterGroup(layout, groupId);
    if (!sameCharacterLayout(next, layout)) {
      void commitLayout(layout, next);
      if (group) {
        setStatusMessage(formatTemplate(t('sidebar.statusGroupDissolved'), { name: group.name }));
      }
    }
  };

  const handleGroupCreate = (result: CharacterGroupEditResult) => {
    const seed = creatingGroupSeed;
    setCreatingGroupSeed(null);
    const next = createCharacterGroup(layout, {
      id: createCharacterGroupId(),
      name: result.name,
      memberIds: result.memberIds,
      anchorCharacterId: seed?.characterId,
    });
    if (!sameCharacterLayout(next, layout)) {
      void commitLayout(layout, next);
      setStatusMessage(formatTemplate(t('sidebar.statusGroupCreated'), { name: result.name }));
    }
  };

  const moveTopLevelByOffset = (entryKey: string, label: string, offset: -1 | 1) => {
    const index = layout.findIndex(entry => layoutEntryKey(entry) === entryKey);
    const targetIndex = index + offset;
    if (index < 0 || targetIndex < 0 || targetIndex >= layout.length) return;
    const next = moveTopLevelEntry(layout, entryKey, layoutEntryKey(layout[targetIndex]));
    if (sameCharacterLayout(next, layout)) return;
    void commitLayout(layout, next);
    setStatusMessage(formatTemplate(t('sidebar.statusMoved'), {
      name: label,
      position: targetIndex + 1,
      total: layout.length,
    }));
  };

  const moveGroupMemberByOffset = (group: CharacterGroupEntry, character: CharacterSummary, offset: -1 | 1) => {
    const index = group.members.indexOf(character.id);
    const targetIndex = index + offset;
    if (index < 0 || targetIndex < 0 || targetIndex >= group.members.length) return;
    const next = moveGroupMember(layout, group.id, character.id, group.members[targetIndex]);
    if (sameCharacterLayout(next, layout)) return;
    void commitLayout(layout, next);
    setStatusMessage(formatTemplate(t('sidebar.statusMoved'), {
      name: character.name,
      position: targetIndex + 1,
      total: group.members.length,
    }));
  };

  const handleAddCharacterToGroup = (character: CharacterSummary, targetGroup: CharacterGroupEntry) => {
    const next = insertIntoGroup(layout, character.id, targetGroup.id, targetGroup.members.length);
    if (sameCharacterLayout(next, layout)) return;
    void commitLayout(layout, next);
    setStatusMessage(formatTemplate(t('sidebar.statusAddedToGroup'), {
      name: character.name,
      group: targetGroup.name,
    }));
  };

  const handleRemoveCharacterFromGroup = (character: CharacterSummary, group: CharacterGroupEntry) => {
    const next = moveCharacterToTopLevel(layout, character.id, groupKey(group.id), 'after');
    if (sameCharacterLayout(next, layout)) return;
    void commitLayout(layout, next);
    setStatusMessage(formatTemplate(t('sidebar.statusRemovedFromGroup'), {
      name: character.name,
      group: group.name,
    }));
  };

  const topGroups = useMemo(
    () => layout.filter((entry): entry is CharacterGroupEntry => entry.type === 'group'),
    [layout],
  );

  const membersOf = (group: CharacterGroupEntry) => group.members
    .map(id => characterById.get(id))
    .filter((member): member is CharacterSummary => Boolean(member));

  const combineTargetId = dropIntent?.kind === 'combine' ? dropIntent.targetId : null;
  const joinGroupId = dropIntent?.kind === 'join' ? dropIntent.groupId : null;

  const buildCharacterMenuItems = (character: CharacterSummary, index: number, total: number): ActionMenuItem[] => {
    const items: ActionMenuItem[] = [
      {
        type: 'link',
        id: 'edit',
        label: t('char.edit'),
        href: `/characters/${character.id}`,
        icon: <PencilIcon className="h-4 w-4" />,
      },
      { type: 'separator', id: 'sep-move' },
      {
        type: 'action',
        id: 'move-up',
        label: t('sidebar.moveUp'),
        disabled: index <= 0,
        keepOpen: true,
        onSelect: () => {
          if (openGroup) moveGroupMemberByOffset(openGroup, character, -1);
          else moveTopLevelByOffset(character.id, character.name, -1);
        },
      },
      {
        type: 'action',
        id: 'move-down',
        label: t('sidebar.moveDown'),
        disabled: index < 0 || index >= total - 1,
        keepOpen: true,
        onSelect: () => {
          if (openGroup) moveGroupMemberByOffset(openGroup, character, 1);
          else moveTopLevelByOffset(character.id, character.name, 1);
        },
      },
      { type: 'separator', id: 'sep-group' },
    ];

    if (openGroup) {
      items.push({
        type: 'action',
        id: 'remove-from-group',
        label: t('sidebar.groupRemoveMember'),
        onSelect: () => handleRemoveCharacterFromGroup(character, openGroup),
      });
    } else {
      items.push({
        type: 'action',
        id: 'create-group',
        label: t('sidebar.groupCreate'),
        icon: <PlusIcon className="h-4 w-4" />,
        focusTriggerBeforeAction: true,
        onSelect: () => {
          setEditingGroupId(null);
          setCreatingGroupSeed({ characterId: character.id, defaultName: t('sidebar.groupDefaultName') });
        },
      });
      if (topGroups.length > 0) {
        items.push({ type: 'separator', id: 'sep-add-to-group' });
        items.push({ type: 'section', id: 'add-to-group-heading', label: t('sidebar.groupAddTo') });
        for (const group of topGroups) {
          items.push({
            type: 'action',
            id: `add-to-group:${group.id}`,
            label: group.name,
            onSelect: () => handleAddCharacterToGroup(character, group),
          });
        }
      }
    }

    return items;
  };

  const buildGroupMenuItems = (group: CharacterGroupEntry, index: number, total: number): ActionMenuItem[] => [
    {
      type: 'action',
      id: 'move-up',
      label: t('sidebar.moveUp'),
      disabled: index <= 0,
      keepOpen: true,
      onSelect: () => moveTopLevelByOffset(groupKey(group.id), group.name, -1),
    },
    {
      type: 'action',
      id: 'move-down',
      label: t('sidebar.moveDown'),
      disabled: index < 0 || index >= total - 1,
      keepOpen: true,
      onSelect: () => moveTopLevelByOffset(groupKey(group.id), group.name, 1),
    },
    { type: 'separator', id: 'sep-manage' },
    {
      type: 'action',
      id: 'edit-group',
      label: t('sidebar.groupEdit'),
      icon: <PencilIcon className="h-4 w-4" />,
      focusTriggerBeforeAction: true,
      onSelect: () => {
        setCreatingGroupSeed(null);
        setEditingGroupId(group.id);
      },
    },
    {
      type: 'action',
      id: 'dissolve-group',
      label: t('sidebar.groupDissolve'),
      icon: <TrashIcon className="h-4 w-4" />,
      danger: true,
      onSelect: () => handleGroupDissolve(group.id),
    },
  ];

  const renderCharacter = (character: CharacterSummary, index: number, total: number) => {
    const sidebarChat = chat && chat.characterId === character.id && selectedId === character.id ? chat : null;
    return (
      <Fragment key={character.id}>
        <SortableCharacterCard
          character={character}
          selected={selectedId === character.id}
          onSelect={onSelect}
          actionMenuLabel={formatTemplate(t('sidebar.rowActions'), { name: character.name })}
          actionMenuItems={buildCharacterMenuItems(character, index, total)}
          combineTarget={combineTargetId === character.id}
          overlayDrag={Boolean(openGroup)}
          attached={sidebarChat !== null}
        />
        {sidebarChat && (
          <ConversationSection
            chat={sidebarChat}
            expanded={expandedChatId === character.id}
            onToggle={() => setExpandedChatId(current => (current === character.id ? null : character.id))}
          />
        )}
      </Fragment>
    );
  };

  const editingGroup = editingGroupId ? findCharacterGroup(layout, editingGroupId) : null;
  const openGroupMembers = openGroup ? membersOf(openGroup) : [];

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between pb-1 pl-5 pr-3">
        {openGroup ? (
          <button
            type="button"
            onClick={closeGroupView}
            className="-ml-2 flex min-h-11 items-center gap-1 rounded-lg px-2 text-xs font-medium text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary"
            aria-label={t('sidebar.groupBack')}
          >
            <ArrowLeftIcon className="h-4 w-4" />
            {t('sidebar.characters')}
          </button>
        ) : (
          <span className="text-xs font-medium text-text-muted" title={t('sidebar.groupDragHint')}>{t('sidebar.characters')}</span>
        )}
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

      <DndContext
        sensors={sensors}
        collisionDetection={collisionDetection}
        onDragStart={handleDragStart}
        onDragMove={handleDragMove}
        onDragEnd={handleDragEnd}
        onDragCancel={resetDrag}
      >
        {openGroup && (
          <GroupViewHeader
            group={openGroup}
            members={membersOf(openGroup)}
            dragging={dragging}
            exitActive={dropIntent?.kind === 'exit'}
            onEdit={() => setEditingGroupId(openGroup.id)}
          />
        )}

        <div
          ref={scrollRef}
          data-sidebar-scroll
          onScroll={e => {
            const top = e.currentTarget.scrollTop;
            if (openGroupKey) savedGroupScroll.set(openGroupKey, top);
            else savedScrollTop = top;
          }}
          className="min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-contain px-3 pb-4"
        >
          {loading && characters.length === 0 && (
            <ContentState mode="loading" title={t('common.loading')} className="px-2 py-6" />
          )}
          {!loading && !listError && characters.length === 0 && (
            <ContentState mode="empty" title={t('sidebar.empty')} icon={<SparkIcon className="h-5 w-5" />} className="px-2 py-6" />
          )}

          {openGroup ? (
            <SortableContext key={`group:${openGroup.id}`} items={openGroup.members} strategy={verticalListSortingStrategy}>
              <div className="space-y-1">
                {openGroupMembers.map((member, index) => renderCharacter(member, index, openGroupMembers.length))}
              </div>
            </SortableContext>
          ) : (
            <SortableContext key="top" items={snapshot.topKeys} strategy={verticalListSortingStrategy}>
              <div className="space-y-1">
                {layout.map((entry, index) => {
                  if (entry.type === 'character') {
                    const character = characterById.get(entry.id);
                    return character ? renderCharacter(character, index, layout.length) : null;
                  }
                  return (
                    <SortableGroupRow
                      key={groupKey(entry.id)}
                      group={entry}
                      members={membersOf(entry)}
                      containsSelected={selectedGroupId === entry.id}
                      joinTarget={joinGroupId === entry.id}
                      onOpen={() => openGroupView(entry.id)}
                      actionMenuLabel={formatTemplate(t('sidebar.rowActions'), { name: entry.name })}
                      actionMenuItems={buildGroupMenuItems(entry, index, layout.length)}
                    />
                  );
                })}
              </div>
            </SortableContext>
          )}
        </div>

        {openGroup && typeof document !== 'undefined' && createPortal(
          <DragOverlay>
            {activeDragId && characterById.get(activeDragId) ? (
              <CharacterCardPreview character={characterById.get(activeDragId)!} selected={selectedId === activeDragId} />
            ) : null}
          </DragOverlay>,
          document.body,
        )}
      </DndContext>

      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {statusMessage}
      </div>

      <CharacterGroupEditor
        group={editingGroup}
        createSeed={creatingGroupSeed}
        layout={layout}
        characterById={characterById}
        onSave={handleGroupSave}
        onCreate={handleGroupCreate}
        onDissolve={handleGroupDissolve}
        onClose={() => {
          setEditingGroupId(null);
          setCreatingGroupSeed(null);
        }}
      />
    </div>
  );
}
