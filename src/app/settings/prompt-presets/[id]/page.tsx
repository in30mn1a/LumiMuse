'use client';

import ConfirmModal from '@/components/ui/ConfirmModal';
import ContentState from '@/components/ui/ContentState';
import FormField from '@/components/ui/FormField';
import Modal from '@/components/ui/Modal';
import NumberInput from '@/components/ui/NumberInput';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { use } from 'react';
import {
  DndContext,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useTranslation } from '@/lib/i18n-context';
import { useDocumentTitle } from '@/lib/use-document-title';
import { formatTemplate } from '@/lib/i18n';
import { useToast } from '@/components/ui/Toast';
import {
  ArrowLeftIcon,
  CheckIcon,
  GripVerticalIcon,
  PencilIcon,
  SearchIcon,
  XIcon,
} from '@/components/ui/icons';
import { comparePresetEntryOrder, computeReorderedSortOrders } from '@/lib/preset-entry-order';
import { LEGACY_STORY_PLOT_TAGS, usesLegacyStoryPlotRules } from '@/lib/story-plot-strip';
import { estimateClientTokens } from '@/lib/token-counter-client';
import PresetCompatibilityReport from '@/components/ui/PresetCompatibilityReport';
import RegexScriptsManager from '@/components/regex/RegexScriptsManager';
import AssemblyDebuggerPanel from '@/components/presets/AssemblyDebuggerPanel';
import type { PromptPreset } from '@/types';

interface PresetEntry {
  id: string;
  preset_id: string;
  name: string;
  role: 'system' | 'user' | 'assistant';
  content: string;
  is_marker: boolean;
  marker_key: string | null;
  is_system_prompt: boolean;
  injection_position: 0 | 1;
  injection_depth: number;
  injection_order: number;
  forbid_overrides: boolean;
  injection_trigger?: string[];
  enabled: boolean;
  sort_order: number;
  token_count?: number;
}

const KNOWN_TRIGGERS = ['normal', 'regenerate'] as const;

type RoleFilter = 'all' | 'system' | 'user' | 'assistant';
type StatusFilter = 'all' | 'enabled' | 'disabled';
type TriggerFilter = 'all' | 'always' | 'normal' | 'regenerate';

interface Props {
  params: Promise<{ id: string }>;
}

function normalizeEntry(entry: PresetEntry): PresetEntry {
  return {
    ...entry,
    injection_trigger: Array.isArray(entry.injection_trigger) ? entry.injection_trigger : [],
  };
}

function getEntryTokenCount(entry: PresetEntry): number {
  if (typeof entry.token_count === 'number' && Number.isFinite(entry.token_count)) {
    return entry.token_count;
  }
  return estimateClientTokens(entry.content);
}

function matchesEntryFilters(
  entry: PresetEntry,
  query: string,
  roleFilter: RoleFilter,
  statusFilter: StatusFilter,
  triggerFilter: TriggerFilter,
): boolean {
  if (roleFilter !== 'all' && entry.role !== roleFilter) return false;
  if (statusFilter === 'enabled' && !entry.enabled) return false;
  if (statusFilter === 'disabled' && entry.enabled) return false;
  const triggers = entry.injection_trigger ?? [];
  if (triggerFilter === 'always' && triggers.length > 0) return false;
  if (triggerFilter === 'normal' && !triggers.includes('normal')) return false;
  if (triggerFilter === 'regenerate' && !triggers.includes('regenerate')) return false;
  if (query) {
    const lower = query.toLowerCase();
    const inName = entry.name.toLowerCase().includes(lower);
    const inContent = entry.content.toLowerCase().includes(lower);
    const inMarker = (entry.marker_key ?? '').toLowerCase().includes(lower);
    if (!inName && !inContent && !inMarker) return false;
  }
  return true;
}

/** 条目编辑器草稿字段；dirty 比较只看这几项，不受未编辑字段影响 */
const ENTRY_DRAFT_FIELDS = [
  'name',
  'content',
  'role',
  'injection_position',
  'injection_depth',
  'injection_order',
  'injection_trigger',
  'sort_order',
] as const;

function buildEntryDraft(entry: PresetEntry): Partial<PresetEntry> {
  return {
    name: entry.name,
    content: entry.content,
    role: entry.role,
    injection_position: entry.injection_position,
    injection_depth: entry.injection_depth,
    injection_order: entry.injection_order,
    injection_trigger: [...(entry.injection_trigger ?? [])],
    sort_order: entry.sort_order,
  };
}

function isEntryDraftDirty(draft: Partial<PresetEntry>, initialDraft: Partial<PresetEntry> | null): boolean {
  if (!initialDraft) return false;
  return ENTRY_DRAFT_FIELDS.some(field => {
    if (field === 'injection_trigger') {
      const a = draft.injection_trigger ?? [];
      const b = initialDraft.injection_trigger ?? [];
      return a.length !== b.length || a.some((item, index) => item !== b[index]);
    }
    return draft[field] !== initialDraft[field];
  });
}

/**
 * RONG 旧协议模式（strip_tags 含 block 规则 story_plot）下剥离流程是硬编码的，
 * 只有 LEGACY_STORY_PLOT_TAGS 里的容器会被处理，列表中其余规则一律不参与——
 * 必须在 UI 上标出来，否则用户加了 tag 却看不出它永远不会生效。
 */
function isStripTagEffective(tag: string, legacyMode: boolean): boolean {
  if (!legacyMode) return true;
  if (tag.startsWith('#')) return false;
  return LEGACY_STORY_PLOT_TAGS.includes(tag.trim().toLowerCase());
}

interface EntryRowProps {
  entry: PresetEntry;
  pending: boolean;
  dragDisabled: boolean;
  filterActive: boolean;
  t: ReturnType<typeof useTranslation>['t'];
  onToggle: (entry: PresetEntry) => void;
  onEdit: (entry: PresetEntry) => void;
  onDelete: (entry: PresetEntry) => void;
}

function EntryRow({
  entry,
  pending,
  dragDisabled,
  filterActive,
  t,
  onToggle,
  onEdit,
  onDelete,
}: EntryRowProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: entry.id, disabled: dragDisabled });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.6 : 1,
    zIndex: isDragging ? 10 : 'auto',
  };

  const toggleLabel = `${entry.enabled ? t('preset.enabled') : t('preset.disabled')}: ${entry.name}`;
  const editLabel = `${t('preset.edit')}: ${entry.name}`;
  const deleteLabel = `${t('preset.delete')}: ${entry.name}`;
  const dragLabel = formatTemplate(
    t(filterActive ? 'preset.dragPausedLabel' : 'preset.dragHandleLabel'),
    { name: entry.name },
  );
  const tokenCount = getEntryTokenCount(entry);
  const triggers = entry.injection_trigger ?? [];
  const iconButtonClassName = 'soft-button h-11 min-h-11 w-11 min-w-11 shrink-0 touch-manipulation rounded-xl p-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:translate-y-0';

  return (
    <li
      ref={setNodeRef}
      style={style}
      className={`flex flex-col gap-3 rounded-xl border px-4 py-3 sm:flex-row sm:items-start sm:justify-between ${
        entry.enabled
          ? 'border-border-light bg-surface'
          : 'border-border-light bg-surface-2'
      }`}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <button
          type="button"
          className={`${iconButtonClassName} soft-button-secondary cursor-grab active:cursor-grabbing`}
          disabled={dragDisabled}
          aria-label={dragLabel}
          title={dragLabel}
          {...attributes}
          {...(dragDisabled ? {} : listeners)}
        >
          <GripVerticalIcon className="h-5 w-5" />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="line-clamp-2 basis-full break-words text-sm font-medium text-text-primary sm:basis-auto"
              title={entry.name}
            >
              {entry.name}
            </span>
            <span className={`rounded-full px-2 py-0.5 text-xs ${
              entry.role === 'system' ? 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300' :
              entry.role === 'user' ? 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300' :
              'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
            }`}>
              {entry.role}
            </span>
            {entry.is_marker && entry.marker_key && (
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-700 dark:bg-amber-900/30 dark:text-amber-300" title={t('preset.markerHint')}>
                marker: {entry.marker_key}
              </span>
            )}
            {entry.injection_position === 1 && (
              <span className="rounded-full bg-rose-100 px-2 py-0.5 text-xs text-rose-700 dark:bg-rose-900/30 dark:text-rose-300" title={t('preset.inChatHint')}>
                in-chat d{entry.injection_depth}/o{entry.injection_order}
              </span>
            )}
            {triggers.map(trigger => (
              <span
                key={trigger}
                className="rounded-full bg-indigo-100 px-2 py-0.5 text-xs text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300"
              >
                {formatTemplate(t('preset.triggerBadge'), { trigger })}
              </span>
            ))}
            <span className="rounded-full bg-surface-2 px-2 py-0.5 text-xs text-text-secondary">
              {formatTemplate(t('preset.tokenCount'), { count: tokenCount })}
            </span>
            <span className="text-xs text-text-muted">#{entry.sort_order}</span>
          </div>
          {entry.content && (
            <p className="mt-1 line-clamp-2 text-xs text-text-muted">{entry.content}</p>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2 self-end sm:self-auto">
        <button
          type="button"
          onClick={() => onToggle(entry)}
          className={`${iconButtonClassName} ${
            entry.enabled
              ? 'bg-emerald-100 text-emerald-700 hover:bg-emerald-200 dark:bg-emerald-900/30 dark:text-emerald-300'
              : 'bg-surface-2 text-text-secondary hover:bg-surface-3'
          }`}
          disabled={pending}
          aria-label={toggleLabel}
          aria-pressed={entry.enabled}
          title={toggleLabel}
        >
          <CheckIcon className="h-5 w-5" />
        </button>
        <button
          type="button"
          onClick={() => onEdit(entry)}
          className={`${iconButtonClassName} soft-button-secondary`}
          disabled={pending}
          aria-label={editLabel}
          title={editLabel}
        >
          <PencilIcon className="h-5 w-5" />
        </button>
        <button
          type="button"
          onClick={() => onDelete(entry)}
          className={`${iconButtonClassName} soft-button-danger`}
          disabled={pending}
          aria-label={deleteLabel}
          title={deleteLabel}
        >
          <XIcon className="h-5 w-5" />
        </button>
      </div>
    </li>
  );
}

export default function PresetDetailPage({ params }: Props) {
  const { id } = use(params);
  const { t } = useTranslation();
  const { showToast } = useToast();
  const searchInputId = useId();
  const roleFilterId = useId();
  const statusFilterId = useId();
  const triggerFilterId = useId();

  const [preset, setPreset] = useState<Pick<PromptPreset,
    'id' | 'name' | 'description' | 'story_plot_strip' | 'strip_tags' | 'import_warnings'
  > | null>(null);
  useDocumentTitle('title.promptPresetDetail', preset?.name);
  const [newTagInput, setNewTagInput] = useState('');
  const [entries, setEntries] = useState<PresetEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editingEntry, setEditingEntry] = useState<PresetEntry | null>(null);
  const [draft, setDraft] = useState<Partial<PresetEntry>>({});
  const [initialDraft, setInitialDraft] = useState<Partial<PresetEntry> | null>(null);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState<RoleFilter>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [triggerFilter, setTriggerFilter] = useState<TriggerFilter>('all');

  const loadRequestRef = useRef<{ controller: AbortController; sequence: number } | null>(null);
  const loadSequenceRef = useRef(0);
  const pendingActionRef = useRef<string | null>(null);
  const translateRef = useRef(t);
  const showToastRef = useRef(showToast);

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 180, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  useEffect(() => {
    translateRef.current = t;
    showToastRef.current = showToast;
  }, [showToast, t]);

  const beginAction = (action: string): boolean => {
    if (pendingActionRef.current) return false;
    pendingActionRef.current = action;
    setPendingAction(action);
    return true;
  };

  const finishAction = () => {
    pendingActionRef.current = null;
    setPendingAction(null);
  };

  const toggleStoryPlotStrip = async () => {
    if (!preset || !beginAction('story-plot-strip')) return;
    const next = !preset.story_plot_strip;
    try {
      const res = await fetch(`/api/prompt-presets/${preset.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ story_plot_strip: next }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setPreset(current => current?.id === preset.id ? { ...current, story_plot_strip: next } : current);
      showToast(t('preset.storyPlotToggleSuccess'), 'success');
    } catch (err) {
      showToast(`${t('preset.toggleError')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      finishAction();
    }
  };

  const updateStripTags = async (nextTags: string[]): Promise<boolean> => {
    if (!preset || !beginAction('strip-tags')) return false;
    try {
      const res = await fetch(`/api/prompt-presets/${preset.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ strip_tags: nextTags }),
      });
      if (!res.ok) {
        const errorBody: unknown = await res.json().catch(() => null);
        let detail = `HTTP ${res.status}`;
        if (errorBody && typeof errorBody === 'object') {
          const { error, fieldErrors } = errorBody as { error?: unknown; fieldErrors?: unknown };
          const stripTagErrors = fieldErrors && typeof fieldErrors === 'object'
            ? (fieldErrors as { strip_tags?: unknown }).strip_tags
            : undefined;
          if (Array.isArray(stripTagErrors) && stripTagErrors.length > 0
            && stripTagErrors.every(message => typeof message === 'string')) {
            detail = stripTagErrors.join('; ');
          } else if (typeof error === 'string' && error) {
            detail = error;
          }
        }
        throw new Error(detail);
      }
      setPreset(current => current?.id === preset.id ? { ...current, strip_tags: nextTags } : current);
      showToast(t('preset.stripTagsUpdateSuccess'), 'success');
      return true;
    } catch (err) {
      showToast(`${t('preset.stripTagsUpdateError')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
      return false;
    } finally {
      finishAction();
    }
  };

  const addStripTag = async () => {
    const tag = newTagInput.trim();
    if (!tag || !preset) return;
    if (preset.strip_tags.includes(tag)) { setNewTagInput(''); return; }
    const legacyMode = usesLegacyStoryPlotRules(preset.strip_tags);
    const updated = await updateStripTags([...preset.strip_tags, tag]);
    if (!updated) return;
    setNewTagInput('');
    // 规则已存下但不会参与剥离时当场告知，避免用户以为加上就生效了
    if (!isStripTagEffective(tag, legacyMode)) {
      showToast(t('preset.stripTagInactiveToast'), 'info');
    }
  };

  const removeStripTag = async (tag: string) => {
    if (!preset) return;
    await updateStripTags(preset.strip_tags.filter(tg => tg !== tag));
  };

  // 统一的"保留视口位置"工具：执行任何会触发整列重渲染的 setState，需要包住它
  // 防止浏览器自动跳到顶部（内容长度变化导致 scroll 被重置）。
  const withScrollPreserved = <T,>(fn: () => Promise<T> | T): Promise<T> | T => {
    const scrollY = window.scrollY;
    const result = fn();
    const restore = () => {
      requestAnimationFrame(() => {
        window.scrollTo({ top: scrollY, behavior: 'instant' as ScrollBehavior });
      });
    };
    if (result && typeof (result as Promise<T>).then === 'function') {
      return (result as Promise<T>).then(r => { restore(); return r; });
    }
    restore();
    return result;
  };

  const load = useCallback(async () => {
    const sequence = loadSequenceRef.current + 1;
    loadSequenceRef.current = sequence;
    loadRequestRef.current?.controller.abort();
    const controller = new AbortController();
    loadRequestRef.current = { controller, sequence };
    setLoadError(null);
    try {
      const [presetRes, entriesRes] = await Promise.all([
        fetch(`/api/prompt-presets/${id}`, { signal: controller.signal }),
        fetch(`/api/prompt-presets/${id}/entries`, { signal: controller.signal }),
      ]);
      if (!presetRes.ok) throw new Error(`/api/prompt-presets/${id}: HTTP ${presetRes.status}`);
      if (!entriesRes.ok) throw new Error(`/api/prompt-presets/${id}/entries: HTTP ${entriesRes.status}`);
      const [presetData, entriesData] = await Promise.all([
        presetRes.json(),
        entriesRes.json(),
      ]);
      if (loadSequenceRef.current !== sequence || controller.signal.aborted) return;
      // 与 entries 一样在入口归一化：strip_tags 缺失/畸形时兜底成空数组，
      // 让模式判定、标签渲染与增删路径拿到的一律是数组
      setPreset({
        ...presetData,
        strip_tags: Array.isArray(presetData.strip_tags) ? presetData.strip_tags : [],
      });
      setEntries(
        Array.isArray(entriesData.entries)
          ? (entriesData.entries as PresetEntry[]).map(normalizeEntry)
          : [],
      );
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return;
      if (loadSequenceRef.current !== sequence) return;
      const message = err instanceof Error ? err.message : String(err);
      setLoadError(message);
      showToastRef.current(`${translateRef.current('preset.loadError')}: ${message}`, 'error');
    } finally {
      if (loadSequenceRef.current === sequence && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [id]);

  useEffect(() => {
    // 路由 id 变化时由 effect 启动受 sequence/abort 守护的加载。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true);
    void load();
    return () => {
      loadSequenceRef.current += 1;
      loadRequestRef.current?.controller.abort();
    };
  }, [load]);

  const toggleEnabled = async (entry: PresetEntry) => {
    if (!beginAction(`toggle:${entry.id}`)) return;
    try {
      const res = await fetch(`/api/prompt-presets/${id}/entries/${entry.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !entry.enabled }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setEntries(prev => prev.map(e => e.id === entry.id ? { ...e, enabled: !e.enabled } : e));
    } catch (err) {
      showToast(`${t('preset.toggleError')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      finishAction();
    }
  };

  const handleEditClick = (entry: PresetEntry) => {
    withScrollPreserved(() => {
      const nextDraft = buildEntryDraft(entry);
      setEditingEntry(entry);
      setDraft(nextDraft);
      setInitialDraft(nextDraft);
      setConfirmDiscardOpen(false);
    });
  };

  // 任何关闭编辑器的方式都先经过这里：未保存内容需先确认放弃，保存中一律不关
  const requestCloseEditor = () => {
    if (pendingActionRef.current) return;
    if (isEntryDraftDirty(draft, initialDraft)) {
      setConfirmDiscardOpen(true);
      return;
    }
    withScrollPreserved(() => setEditingEntry(null));
  };

  const editorDirty = editingEntry !== null && isEntryDraftDirty(draft, initialDraft);

  // 有未保存修改时拦截浏览器刷新/关闭/前进后退，避免绕过确认丢稿
  useEffect(() => {
    if (!editorDirty) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [editorDirty]);

  const toggleDraftTrigger = (trigger: (typeof KNOWN_TRIGGERS)[number]) => {
    setDraft(current => {
      const existing = Array.isArray(current.injection_trigger) ? current.injection_trigger : [];
      const next = existing.includes(trigger)
        ? existing.filter(item => item !== trigger)
        : [...existing, trigger];
      return { ...current, injection_trigger: next };
    });
  };

  const handleSaveDraft = async () => {
    if (!editingEntry || !beginAction(`save:${editingEntry.id}`)) return;
    await withScrollPreserved(async () => {
      try {
        const res = await fetch(`/api/prompt-presets/${id}/entries/${editingEntry.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(draft),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || `HTTP ${res.status}`);
        }
        showToast(t('preset.saveEntrySuccess'), 'success');
        setEditingEntry(null);
        await load();
      } catch (err) {
        showToast(`${t('preset.saveEntryError')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
      } finally {
        finishAction();
      }
    });
  };

  const handleDelete = async (entry: PresetEntry) => {
    if (pendingActionRef.current) return;
    if (!window.confirm(formatTemplate(t('preset.confirmDeleteEntry'), { name: entry.name }))) return;
    if (!beginAction(`delete:${entry.id}`)) return;
    await withScrollPreserved(async () => {
      try {
        const res = await fetch(`/api/prompt-presets/${id}/entries/${entry.id}`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await load();
      } catch (err) {
        showToast(`${t('preset.deleteEntryError')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
      } finally {
        finishAction();
      }
    });
  };

  const handleAddEntry = async () => {
    if (!preset || !beginAction('add')) return;
    await withScrollPreserved(async () => {
      try {
        const res = await fetch(`/api/prompt-presets/${id}/entries`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: '新条目',
            role: 'user',
            content: '',
            enabled: false,
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await load();
      } catch (err) {
        showToast(`${t('preset.addEntryError')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
      } finally {
        finishAction();
      }
    });
  };

  const trimmedQuery = searchQuery.trim();
  const isFilterActive = Boolean(
    trimmedQuery || roleFilter !== 'all' || statusFilter !== 'all' || triggerFilter !== 'all',
  );

  const clearFilters = () => {
    setSearchQuery('');
    setRoleFilter('all');
    setStatusFilter('all');
    setTriggerFilter('all');
  };

  const handleReorderSection = async (position: 0 | 1, event: DragEndEvent) => {
    if (isFilterActive) return;
    const { active, over } = event;
    if (!over || active.id === over.id) return;

    const sectionEntries = entries.filter(e => e.injection_position === position);
    const oldIndex = sectionEntries.findIndex(e => e.id === String(active.id));
    const newIndex = sectionEntries.findIndex(e => e.id === String(over.id));
    if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;

    if (!beginAction(`reorder:${position}`)) return;
    const previousEntries = entries;
    const reorderedIds = arrayMove(sectionEntries, oldIndex, newIndex).map(entry => entry.id);
    const nextOrders = computeReorderedSortOrders(entries, reorderedIds);
    const optimisticEntries = entries
      .map(entry => ({ ...entry, sort_order: nextOrders.get(entry.id)! }))
      .sort(comparePresetEntryOrder);

    await withScrollPreserved(async () => {
      setEntries(optimisticEntries);
      try {
        const res = await fetch(`/api/prompt-presets/${id}/entries/reorder`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: reorderedIds }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({})) as { error?: unknown };
          throw new Error(typeof err.error === 'string' && err.error ? err.error : `HTTP ${res.status}`);
        }
        const data = await res.json().catch(() => null) as { entries?: PresetEntry[] } | null;
        if (data && Array.isArray(data.entries)) {
          setEntries(data.entries.map(normalizeEntry));
        }
        showToast(t('preset.reorderSuccess'), 'success');
      } catch (err) {
        setEntries(previousEntries);
        showToast(`${t('preset.reorderError')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
      } finally {
        finishAction();
      }
    });
  };

  const enabledCount = useMemo(
    () => entries.filter(entry => entry.enabled).length,
    [entries],
  );
  const totalEnabledTokens = useMemo(
    () => entries.reduce((sum, entry) => sum + (entry.enabled ? getEntryTokenCount(entry) : 0), 0),
    [entries],
  );

  if (loading) return (
    <main id="main-content" tabIndex={-1} className="app-shell min-h-dvh px-4 py-4" aria-busy="true">
      <div className="surface-panel mx-auto max-w-5xl">
        <ContentState mode="loading" title={t('preset.loading')} />
      </div>
    </main>
  );
  if (loadError && !preset) {
    return (
      <main id="main-content" tabIndex={-1}>
        <div role="alert" className="m-6 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-950/30 dark:text-red-300">
          {t('preset.loadError')}: {loadError}
        </div>
      </main>
    );
  }
  if (!preset) return (
    <main id="main-content" tabIndex={-1} className="app-shell min-h-dvh px-4 py-4">
      <ContentState mode="empty" title={t('preset.notFound')} action={(
        <Link href="/settings/prompt-presets" className="soft-button soft-button-secondary">{t('preset.backList')}</Link>
      )} />
    </main>
  );

  const legacyStoryPlotMode = usesLegacyStoryPlotRules(preset.strip_tags);
  const relativeEntries = entries.filter(e => e.injection_position === 0);
  const inChatEntries = entries.filter(e => e.injection_position === 1);
  const visibleRelativeEntries = relativeEntries.filter(
    e => matchesEntryFilters(e, trimmedQuery, roleFilter, statusFilter, triggerFilter),
  );
  const visibleInChatEntries = inChatEntries.filter(
    e => matchesEntryFilters(e, trimmedQuery, roleFilter, statusFilter, triggerFilter),
  );
  const dragDisabled = pendingAction !== null || isFilterActive;

  return (
    <div className="app-shell min-h-dvh px-4 py-4">
      <div className="mx-auto flex max-w-5xl flex-col gap-4">
        <header className="min-w-0 border-b border-border-light pb-4">
          <div className="flex min-w-0 flex-col gap-4">
            <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0 flex-1">
                <h1 className="section-title text-xl break-words">{preset.name}</h1>
                {preset.description && (
                  <p className="mt-1 break-words text-sm leading-relaxed text-text-secondary">{preset.description}</p>
                )}
                <p className="mt-1.5 text-xs font-medium text-text-secondary">
                  {formatTemplate(t('preset.enabledTokensSummary'), {
                    enabled: enabledCount,
                    total: entries.length,
                    tokens: totalEnabledTokens,
                  })}
                </p>
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-2 sm:justify-end">
                <Link href="/settings/prompt-presets" className="soft-button soft-button-secondary shrink-0 px-3 py-2">
                  <ArrowLeftIcon className="h-4 w-4" />
                  {t('preset.backList')}
                </Link>
                <a
                  href={`/api/prompt-presets/${preset.id}/export?format=lumimuse`}
                  className="soft-button soft-button-secondary shrink-0 text-xs"
                  download
                >
                  {t('preset.exportLumiMuse')}
                </a>
                <a
                  href={`/api/prompt-presets/${preset.id}/export?format=sillytavern`}
                  className="soft-button soft-button-secondary shrink-0 text-xs"
                  download
                >
                  {t('preset.exportSt')}
                </a>
              </div>
            </div>
            <div className="flex min-w-0 flex-col gap-2">
              <label className="flex min-h-11 min-w-0 items-start gap-2 text-xs text-text-muted">
                <input
                  type="checkbox"
                  checked={preset.story_plot_strip}
                  onChange={toggleStoryPlotStrip}
                  disabled={pendingAction !== null}
                  className="mt-0.5 shrink-0"
                />
                <span className="min-w-0 break-words">{t('preset.storyPlotStripLabel')}</span>
              </label>
              {preset.story_plot_strip && (
                <div className="flex min-w-0 flex-col gap-1.5">
                  <p className="min-w-0 break-words text-xs text-text-muted">{t('preset.stripTagsHint')}</p>
                  {legacyStoryPlotMode && (
                    <p className="min-w-0 break-words text-xs text-amber-700">{t('preset.stripTagsLegacyHint')}</p>
                  )}
                  <div className="flex min-w-0 flex-wrap gap-1.5">
                    {preset.strip_tags.map(tag => {
                      const effective = isStripTagEffective(tag, legacyStoryPlotMode);
                      return (
                        <span
                          key={tag}
                          title={effective ? undefined : t('preset.stripTagInactiveToast')}
                          className={`inline-flex max-w-full min-w-0 items-center gap-1 rounded bg-surface-2 px-2 py-0.5 text-xs ${
                            effective ? 'text-text-secondary' : 'text-text-muted line-through'
                          }`}
                        >
                          <code className="min-w-0 break-all">{tag}</code>
                          <button
                            type="button"
                            onClick={() => void removeStripTag(tag)}
                            disabled={pendingAction !== null}
                            className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg text-text-muted hover:bg-surface-3 hover:text-danger disabled:opacity-40"
                            aria-label={`remove ${tag}`}
                          >
                            ×
                          </button>
                        </span>
                      );
                    })}
                  </div>
                  <div className="flex min-w-0 items-center gap-1.5">
                    <input
                      type="text"
                      value={newTagInput}
                      onChange={e => setNewTagInput(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') void addStripTag(); }}
                      placeholder={t('preset.stripTagPlaceholder')}
                      disabled={pendingAction !== null}
                      aria-label={t('preset.stripTagPlaceholder')}
                      className="input-rich min-w-0 flex-1 text-xs"
                    />
                    <button
                      type="button"
                      onClick={() => void addStripTag()}
                      disabled={pendingAction !== null || !newTagInput.trim()}
                      className="soft-button soft-button-secondary shrink-0 px-2 py-1 text-xs disabled:opacity-40"
                    >
                      {t('preset.stripTagAdd')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </header>

        <main id="main-content" tabIndex={-1} className="flex flex-col gap-4">
        {loadError && (
          <p role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950/30 dark:text-red-300">
            {t('preset.loadError')}: {loadError}
          </p>
        )}

        <PresetCompatibilityReport
          total={entries.length}
          enabled={enabledCount}
          warnings={preset.import_warnings}
          t={t}
        />

        <AssemblyDebuggerPanel presetId={preset.id} t={t} />

        <section className="surface-panel p-4" aria-label={t('preset.searchPlaceholder')}>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-12 sm:items-center">
            <div className="relative sm:col-span-5">
              <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted" />
              <input
                id={searchInputId}
                type="search"
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                placeholder={t('preset.searchPlaceholder')}
                aria-label={t('preset.searchPlaceholder')}
                className="input-rich pl-9 text-sm"
              />
            </div>
            <div className="sm:col-span-2">
              <select
                id={roleFilterId}
                value={roleFilter}
                onChange={e => setRoleFilter(e.target.value as RoleFilter)}
                aria-label={t('preset.filterRole')}
                className="input-rich text-sm"
              >
                <option value="all">{t('preset.filterRoleAll')}</option>
                <option value="system">system</option>
                <option value="user">user</option>
                <option value="assistant">assistant</option>
              </select>
            </div>
            <div className="sm:col-span-2">
              <select
                id={statusFilterId}
                value={statusFilter}
                onChange={e => setStatusFilter(e.target.value as StatusFilter)}
                aria-label={t('preset.filterStatus')}
                className="input-rich text-sm"
              >
                <option value="all">{t('preset.filterStatusAll')}</option>
                <option value="enabled">{t('preset.enabled')}</option>
                <option value="disabled">{t('preset.disabled')}</option>
              </select>
            </div>
            <div className="sm:col-span-3 flex items-center gap-2">
              <select
                id={triggerFilterId}
                value={triggerFilter}
                onChange={e => setTriggerFilter(e.target.value as TriggerFilter)}
                aria-label={t('preset.filterTrigger')}
                className="input-rich min-w-0 flex-1 text-sm"
              >
                <option value="all">{t('preset.filterTriggerAll')}</option>
                <option value="always">{t('preset.filterTriggerAlways')}</option>
                <option value="normal">{t('preset.filterTriggerNormal')}</option>
                <option value="regenerate">{t('preset.filterTriggerRegenerate')}</option>
              </select>
              {isFilterActive && (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="soft-button soft-button-secondary shrink-0 px-2.5 py-2 text-xs"
                >
                  {t('preset.clearFilters')}
                </button>
              )}
            </div>
          </div>
          {isFilterActive && (
            <p className="mt-2.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
              {t('preset.filterActiveDragHint')}
            </p>
          )}
        </section>

        <section className="surface-panel p-5">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
            <h2 className="min-w-0 flex-1 break-words text-base font-semibold text-text-primary">{t('preset.relativeEntries')}</h2>
            <button
              onClick={handleAddEntry}
              className="soft-button soft-button-secondary shrink-0 self-start text-xs"
              disabled={pendingAction !== null}
            >
              {t('preset.addEntry')}
            </button>
          </div>
          <p className="mt-1 text-xs text-text-muted">{t('preset.relativeHint')}</p>
          {relativeEntries.length === 0 ? (
            <ul className="mt-3 space-y-2">
              <li><ContentState mode="empty" title={t('preset.noEntries')} /></li>
            </ul>
          ) : visibleRelativeEntries.length === 0 ? (
            <ul className="mt-3 space-y-2">
              <li><ContentState mode="empty" title={t('preset.noMatchingEntries')} /></li>
            </ul>
          ) : (
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={event => { void handleReorderSection(0, event); }}
            >
              <SortableContext
                items={visibleRelativeEntries.map(e => e.id)}
                strategy={verticalListSortingStrategy}
              >
                <ul className="mt-3 space-y-2">
                  {visibleRelativeEntries.map(e => (
                    <EntryRow
                      key={e.id}
                      entry={e}
                      pending={pendingAction !== null}
                      dragDisabled={dragDisabled}
                      filterActive={isFilterActive}
                      t={t}
                      onToggle={toggleEnabled}
                      onEdit={handleEditClick}
                      onDelete={handleDelete}
                    />
                  ))}
                </ul>
              </SortableContext>
            </DndContext>
          )}
        </section>

        <section className="surface-panel p-5">
          <h2 className="min-w-0 break-words text-base font-semibold text-text-primary">{t('preset.inChatEntries')}</h2>
          <p className="mt-1 text-xs text-text-muted">{t('preset.inChatHint2')}</p>
          {inChatEntries.length === 0 ? (
            <ul className="mt-3 space-y-2">
              <li><ContentState mode="empty" title={t('preset.noEntries')} /></li>
            </ul>
          ) : visibleInChatEntries.length === 0 ? (
            <ul className="mt-3 space-y-2">
              <li><ContentState mode="empty" title={t('preset.noMatchingEntries')} /></li>
            </ul>
          ) : (
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={event => { void handleReorderSection(1, event); }}
            >
              <SortableContext
                items={visibleInChatEntries.map(e => e.id)}
                strategy={verticalListSortingStrategy}
              >
                <ul className="mt-3 space-y-2">
                  {visibleInChatEntries.map(e => (
                    <EntryRow
                      key={e.id}
                      entry={e}
                      pending={pendingAction !== null}
                      dragDisabled={dragDisabled}
                      filterActive={isFilterActive}
                      t={t}
                      onToggle={toggleEnabled}
                      onEdit={handleEditClick}
                      onDelete={handleDelete}
                    />
                  ))}
                </ul>
              </SortableContext>
            </DndContext>
          )}
        </section>

        {editingEntry && (
          <Modal
            open
            onClose={requestCloseEditor}
            suspended={confirmDiscardOpen}
            title={formatTemplate(t('preset.editEntryTitle'), { name: editingEntry.name })}
            maxWidth="max-w-2xl"
            closeOnBackdrop={false}
            initialFocus="dialog"
          >
            <div className="flex flex-col gap-4">
              <FormField label={t('preset.entryName')} labelClassName="mb-1 block text-xs font-medium text-text-secondary">
                <input
                  className="input-rich"
                  value={draft.name ?? ''}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  disabled={pendingAction !== null}
                />
              </FormField>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <FormField label={t('preset.entryRole')} labelClassName="mb-1 block text-xs font-medium text-text-secondary">
                  <select
                    className="input-rich"
                    value={draft.role ?? 'user'}
                    onChange={(e) => setDraft({ ...draft, role: e.target.value as 'system' | 'user' | 'assistant' })}
                    disabled={pendingAction !== null}
                  >
                    <option value="system">system</option>
                    <option value="user">user</option>
                    <option value="assistant">assistant</option>
                  </select>
                </FormField>
                <FormField label={t('preset.entryPos')} labelClassName="mb-1 block text-xs font-medium text-text-secondary">
                  <select
                    className="input-rich"
                    value={draft.injection_position ?? 0}
                    onChange={(e) => setDraft({ ...draft, injection_position: Number(e.target.value) === 1 ? 1 : 0 })}
                    disabled={pendingAction !== null}
                  >
                    <option value={0}>{t('preset.posRelative')}</option>
                    <option value={1}>{t('preset.posInChat')}</option>
                  </select>
                </FormField>
                <FormField label={t('preset.entrySortOrder')} labelClassName="mb-1 block text-xs font-medium text-text-secondary">
                  <NumberInput
                    className="input-rich"
                    value={draft.sort_order ?? 0}
                    onValueChange={v => setDraft({ ...draft, sort_order: v })}
                    disabled={pendingAction !== null}
                  />
                </FormField>
              </div>
              {(draft.injection_position ?? 0) === 1 && (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <FormField label={t('preset.entryDepth')} labelClassName="mb-1 block text-xs font-medium text-text-secondary">
                    <NumberInput
                      className="input-rich"
                      value={draft.injection_depth ?? 4}
                      onValueChange={v => setDraft({ ...draft, injection_depth: v })}
                      disabled={pendingAction !== null}
                    />
                  </FormField>
                  <FormField label={t('preset.entryOrder')} labelClassName="mb-1 block text-xs font-medium text-text-secondary">
                    <NumberInput
                      className="input-rich"
                      value={draft.injection_order ?? 100}
                      onValueChange={v => setDraft({ ...draft, injection_order: v })}
                      disabled={pendingAction !== null}
                    />
                  </FormField>
                </div>
              )}
              <fieldset className="rounded-xl border border-border-light bg-surface-2 px-3 py-2.5">
                <legend className="px-1 text-xs font-medium text-text-secondary">{t('preset.entryTriggers')}</legend>
                <div className="mt-1 flex flex-wrap gap-4">
                  <label className="flex items-center gap-2 text-xs text-text-primary">
                    <input
                      type="checkbox"
                      checked={(draft.injection_trigger ?? []).includes('normal')}
                      onChange={() => toggleDraftTrigger('normal')}
                      disabled={pendingAction !== null}
                    />
                    <span>{t('preset.triggerNormal')}</span>
                  </label>
                  <label className="flex items-center gap-2 text-xs text-text-primary">
                    <input
                      type="checkbox"
                      checked={(draft.injection_trigger ?? []).includes('regenerate')}
                      onChange={() => toggleDraftTrigger('regenerate')}
                      disabled={pendingAction !== null}
                    />
                    <span>{t('preset.triggerRegenerate')}</span>
                  </label>
                </div>
                <p className="mt-1.5 text-xs text-text-muted">{t('preset.entryTriggersHint')}</p>
              </fieldset>
              <FormField label={t('preset.entryContent')} labelClassName="mb-1 block text-xs font-medium text-text-secondary">
                <textarea
                  rows={12}
                  className="textarea-rich font-mono text-sm"
                  value={draft.content ?? ''}
                  onChange={(e) => setDraft({ ...draft, content: e.target.value })}
                  disabled={pendingAction !== null}
                />
              </FormField>
              <div className="flex flex-wrap justify-end gap-2">
                <button
                  onClick={requestCloseEditor}
                  className="soft-button soft-button-secondary"
                  disabled={pendingAction !== null}
                >
                  {t('preset.cancel')}
                </button>
                <button
                  onClick={handleSaveDraft}
                  className="soft-button soft-button-primary"
                  disabled={pendingAction !== null}
                >
                  {t('preset.save')}
                </button>
              </div>
            </div>
          </Modal>
        )}
        <section className="surface-panel p-5">
          <RegexScriptsManager
            scope="preset"
            targetId={id}
            title={t('regex.sectionTitle')}
            subtitle={t('regex.presetSubtitle')}
          />
        </section>

        <ConfirmModal
          open={confirmDiscardOpen}
          title={t('common.unsavedChanges')}
          message={t('common.discardChangesConfirm')}
          danger
          confirmLabel={t('common.discardChanges')}
          onConfirm={() => {
            setConfirmDiscardOpen(false);
            withScrollPreserved(() => setEditingEntry(null));
          }}
          onCancel={() => setConfirmDiscardOpen(false)}
        />
        </main>
      </div>
    </div>
  );
}
