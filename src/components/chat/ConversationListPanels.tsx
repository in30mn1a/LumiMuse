'use client';

import { useMemo, useState } from 'react';
import {
  DndContext,
  type DragEndEvent,
  KeyboardCode,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { Conversation } from '@/types';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { formatDateTime, formatShortDate } from '@/lib/chat-view-utils';
import { buildConversationTree, type ConversationTreeNode } from '@/lib/conversation-tree';
import { ChevronDownIcon, ChevronRightIcon, ClockIcon, GitBranchIcon, PlusIcon } from '@/components/ui/icons';
import Modal from '@/components/ui/Modal';

interface BranchNodeProps {
  node: ConversationTreeNode;
  activeConvId: string | null;
  collapsedIds: ReadonlySet<string>;
  onToggleCollapse: (id: string) => void;
  onSelect: (id: string) => void;
}

/** 渲染子分支节点及其递归后代（带缩进连接线、激活谱系高亮与折叠开关） */
function BranchChildItem({
  node,
  activeConvId,
  collapsedIds,
  onToggleCollapse,
  onSelect,
}: BranchNodeProps) {
  const { t } = useTranslation();
  const { conversation, children, descendantCount, isInActiveLineage } = node;
  const isActive = activeConvId === conversation.id;
  const hasChildren = children.length > 0;
  const isCollapsed = collapsedIds.has(conversation.id);

  return (
    <div className="relative pl-4">
      {/* 树形连接线 */}
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute bottom-0 left-1.5 top-0 w-px ${
          isInActiveLineage ? 'bg-accent/55' : 'bg-border-light'
        }`}
      />
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute left-1.5 top-5 h-px w-2.5 ${
          isInActiveLineage ? 'bg-accent/55' : 'bg-border-light'
        }`}
      />

      <div className="flex items-start gap-1">
        {hasChildren && (
          <button
            type="button"
            aria-expanded={!isCollapsed}
            aria-label={isCollapsed ? t('chat.expandBranches') : t('chat.collapseBranches')}
            onClick={() => onToggleCollapse(conversation.id)}
            className="mt-2.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-warm-100 hover:text-text-primary"
          >
            {isCollapsed
              ? <ChevronRightIcon className="h-3.5 w-3.5" />
              : <ChevronDownIcon className="h-3.5 w-3.5" />}
          </button>
        )}
        <button
          type="button"
          onClick={() => onSelect(conversation.id)}
          className={`min-w-0 flex-1 select-none rounded-2xl border px-3 py-2.5 text-left transition-colors duration-200 ${
            isActive
              ? 'border-accent/40 bg-accent/12'
              : isInActiveLineage
                ? 'border-accent/25 bg-accent/5 hover:bg-accent/10'
                : 'border-border-light bg-surface/65 hover:bg-surface'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5">
              <GitBranchIcon className={`h-3.5 w-3.5 shrink-0 ${isActive || isInActiveLineage ? 'text-accent-dark' : 'text-text-muted'}`} />
              <span className="truncate text-sm font-medium text-text-primary">{conversation.title}</span>
            </span>
            <span className="shrink-0 text-xs text-text-muted">{formatShortDate(conversation.updated_at)}</span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-text-muted">
            <span className="inline-flex items-center gap-1">
              <ClockIcon className="h-3 w-3" />
              {formatDateTime(conversation.updated_at)}
            </span>
            {hasChildren && (
              <span className="inline-flex items-center gap-1 rounded-full bg-accent/10 px-1.5 py-0.5 text-[11px] font-medium text-accent-dark">
                <GitBranchIcon className="h-3 w-3" />
                {formatTemplate(t('chat.branchChildrenCount'), { count: descendantCount })}
              </span>
            )}
          </div>
        </button>
      </div>

      {hasChildren && !isCollapsed && (
        <div className="mt-1.5 space-y-1.5">
          {children.map(child => (
            <BranchChildItem
              key={child.conversation.id}
              node={child}
              activeConvId={activeConvId}
              collapsedIds={collapsedIds}
              onToggleCollapse={onToggleCollapse}
              onSelect={onSelect}
            />
          ))}
        </div>
      )}
    </div>
  );
}

interface SortableRootBranchProps {
  node: ConversationTreeNode;
  activeConvId: string | null;
  reorderDisabled: boolean;
  collapsedIds: ReadonlySet<string>;
  onToggleCollapse: (id: string) => void;
  onSelect: (id: string) => void;
}

/** 可拖拽的根对话分支：卡片本体即拖拽手柄（鼠标移动 5px / 触屏长按 220ms 才进入拖拽），轻点仍是切换对话 */
function SortableRootBranch({
  node,
  activeConvId,
  reorderDisabled,
  collapsedIds,
  onToggleCollapse,
  onSelect,
}: SortableRootBranchProps) {
  const { t } = useTranslation();
  const { conversation, children, descendantCount, missingParent, isInActiveLineage } = node;
  const active = activeConvId === conversation.id;
  const hasChildren = children.length > 0;
  const isCollapsed = collapsedIds.has(conversation.id);

  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: conversation.id, disabled: reorderDisabled });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.6 : 1,
    zIndex: isDragging ? 5 : 'auto',
    position: 'relative',
    touchAction: 'manipulation',
  };

  return (
    <div ref={setNodeRef} style={style} className="space-y-1.5">
      <div className="flex items-start gap-1">
        {hasChildren && (
          <button
            type="button"
            aria-expanded={!isCollapsed}
            aria-label={isCollapsed ? t('chat.expandBranches') : t('chat.collapseBranches')}
            onClick={() => onToggleCollapse(conversation.id)}
            className="mt-3 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-warm-100 hover:text-text-primary"
          >
            {isCollapsed
              ? <ChevronRightIcon className="h-3.5 w-3.5" />
              : <ChevronDownIcon className="h-3.5 w-3.5" />}
          </button>
        )}

        <div
          {...attributes}
          {...listeners}
          role="button"
          tabIndex={0}
          onClick={() => {
            if (isDragging) return;
            onSelect(conversation.id);
          }}
          // Enter 保留切换语义；其余按键交给 dnd-kit 的 KeyboardSensor（Space 拿起/放下）
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              if (isDragging) return;
              e.preventDefault();
              onSelect(conversation.id);
              return;
            }
            listeners?.onKeyDown?.(e);
          }}
          className={`min-w-0 flex-1 select-none rounded-2xl border px-3 py-3 text-left transition-colors duration-200 ${
            active
              ? 'border-accent/40 bg-accent/12'
              : isInActiveLineage
                ? 'border-accent/25 bg-accent/5 hover:bg-accent/10'
                : 'border-border-light bg-surface/75 hover:bg-surface'
          } ${isDragging ? 'cursor-grabbing shadow-lg' : reorderDisabled ? 'cursor-default' : 'cursor-grab'}`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-sm font-medium text-text-primary">{conversation.title}</span>
            <span className="shrink-0 text-xs text-text-muted">{formatShortDate(conversation.updated_at)}</span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-text-muted">
            <span className="inline-flex items-center gap-1.5">
              <ClockIcon className="h-3.5 w-3.5" />
              {formatDateTime(conversation.updated_at)}
            </span>
            {hasChildren && (
              <span className="inline-flex items-center gap-1 rounded-full bg-accent/10 px-1.5 py-0.5 text-[11px] font-medium text-accent-dark">
                <GitBranchIcon className="h-3 w-3" />
                {formatTemplate(t('chat.branchChildrenCount'), { count: descendantCount })}
              </span>
            )}
            {missingParent && (
              <span className="inline-flex items-center gap-1 rounded-full border border-border-light bg-warm-100/80 px-1.5 py-0.5 text-[11px] text-text-muted">
                <GitBranchIcon className="h-3 w-3" />
                {t('chat.missingParentBadge')}
              </span>
            )}
          </div>
        </div>
      </div>

      {hasChildren && !isCollapsed && (
        <div className="ml-2 space-y-1.5">
          {children.map(child => (
            <BranchChildItem
              key={child.conversation.id}
              node={child}
              activeConvId={activeConvId}
              collapsedIds={collapsedIds}
              onToggleCollapse={onToggleCollapse}
              onSelect={onSelect}
            />
          ))}
        </div>
      )}
    </div>
  );
}

interface DrawerProps {
  open: boolean;
  conversations: Conversation[];
  activeConvId: string | null;
  onSelect: (id: string) => void;
  onNewChat?: () => void;
  /** 拖拽结束：新顺序与拖拽前顺序（失败时用于回滚） */
  onReorder?: (orderedIds: string[], previousIds: string[]) => void;
  reorderPending?: boolean;
  onClose: () => void;
}

/**
 * 对话切换抽屉（全断点）：
 * <lg 从底部滑出的抽屉；lg+ 居中弹窗（入口是 ChatHeader 的标题与侧栏的「全部 N 个对话」）。
 * 按 parent_id 渲染可折叠分支树，同时保留根对话的拖拽排序能力。
 */
export function ConversationDrawer({
  open,
  conversations,
  activeConvId,
  onSelect,
  onNewChat,
  onReorder,
  reorderPending = false,
  onClose,
}: DrawerProps) {
  const { t } = useTranslation();
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());

  const { roots } = useMemo(
    () => buildConversationTree(conversations, activeConvId),
    [conversations, activeConvId],
  );

  const rootIds = useMemo(() => roots.map(node => node.conversation.id), [roots]);

  const toggleCollapse = (id: string) => {
    setCollapsedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 220, tolerance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      keyboardCodes: {
        start: [KeyboardCode.Space],
        cancel: [KeyboardCode.Esc],
        end: [KeyboardCode.Space],
      },
    }),
  );

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (reorderPending || !over || active.id === over.id || !onReorder) return;
    const oldIndex = rootIds.indexOf(String(active.id));
    const newIndex = rootIds.indexOf(String(over.id));
    if (oldIndex < 0 || newIndex < 0) return;

    const rootIdSet = new Set(rootIds);
    const nonRootIds = conversations.filter(c => !rootIdSet.has(c.id)).map(c => c.id);
    const nextRootIds = arrayMove(rootIds, oldIndex, newIndex);
    onReorder([...nextRootIds, ...nonRootIds], [...rootIds, ...nonRootIds]);
  };

  const handleSelectConversation = (id: string) => {
    onSelect(id);
    onClose();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      ariaLabel={t('chat.quickResume')}
      padded={false}
      // 浮层内部列表已自管滚动（max-h + overflow-y-auto）；外层不加 overflow-y-auto，避免裁掉 surface-panel 阴影
      viewportBound={false}
      scrollable={false}
      overlayClassName="fixed inset-0 z-50 bg-black/35 backdrop-blur-[2px] animate-fadeIn"
      dialogClassName="fixed inset-x-0 bottom-0 z-50 animate-slideUp outline-none lg:bottom-auto lg:left-1/2 lg:right-auto lg:top-[16dvh] lg:w-[26rem] lg:max-w-[calc(100vw-3rem)] lg:-translate-x-1/2 lg:animate-fadeIn"
    >
      <div className="surface-panel rounded-b-none rounded-t-[28px] px-4 pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))] pt-4 lg:rounded-3xl lg:pb-5">
        <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-border-light lg:hidden" />
        <div className="mb-3 flex items-center justify-between">
          <p className="text-sm font-semibold text-text-primary">
            {t('chat.quickResume')}
            <span className="ml-1.5 font-normal text-text-muted">({conversations.length})</span>
          </p>
          <button
            onClick={onClose}
            className="rounded-full p-1.5 text-text-muted hover:bg-warm-100"
            aria-label={t('chat.closeDrawer')}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className="h-4 w-4" aria-hidden="true">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
        <div className="max-h-[55dvh] space-y-2 overflow-y-auto pb-1">
          {onNewChat && (
            <button
              type="button"
              onClick={() => {
                onNewChat();
                onClose();
              }}
              className="flex min-h-11 w-full items-center gap-2 rounded-2xl border border-dashed border-accent/30 px-3 text-sm font-medium text-accent-dark transition-colors hover:bg-accent/10"
            >
              <PlusIcon className="h-4 w-4" />
              {t('chat.newChat')}
            </button>
          )}
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
            <SortableContext items={rootIds} strategy={verticalListSortingStrategy}>
              <div className="space-y-2">
                {roots.map(node => (
                  <SortableRootBranch
                    key={node.conversation.id}
                    node={node}
                    activeConvId={activeConvId}
                    reorderDisabled={reorderPending || !onReorder}
                    collapsedIds={collapsedIds}
                    onToggleCollapse={toggleCollapse}
                    onSelect={handleSelectConversation}
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>
          {conversations.length === 0 && (
            <div className="rounded-2xl border border-dashed border-border-light px-4 py-8 text-center text-sm text-text-muted">
              {t('chat.noConversationBody')}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
