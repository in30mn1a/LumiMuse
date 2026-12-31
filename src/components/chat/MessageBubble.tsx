'use client';

import { Fragment, memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import type React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Message, type MemoryInjectionMetadata, type RecalledMemoryLayer } from '@/types';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { splitByHighlightRanges, type TextHighlightRange } from '@/lib/text-highlight';
import { copyTextToClipboard } from '@/lib/clipboard';
import { sanitizeGeneratedImages, type GeneratedImage, type GeneratedImageVersion } from '@/lib/generated-image-assets';
import { BranchIcon, CheckIcon, ChevronDownIcon, ClockIcon, CopyIcon, MemoryIcon, PencilIcon, PinIcon, RefreshIcon, TrashIcon, ReplyIcon, SummaryIcon, ImageIcon } from '@/components/ui/icons';
import ReservedChatImage from '@/components/chat/ReservedChatImage';
import ImageGenCard from '@/components/chat/ImageGenCard';
import MessageMarkdown from '@/components/chat/MessageMarkdown';

interface VersionInfo {
  total: number;
  active: number;
}

interface Props {
  isStreaming?: boolean;
  isLoading?: boolean;
  /** 等待阶段在三点旁显示的说明（如「正在联网搜索」） */
  loadingLabel?: string;
  showTimestamps?: boolean;
  /** 正文按 Markdown 渲染（设置里默认关闭） */
  renderMarkdown?: boolean;
  message: Message;
  characterName: string;
  avatarUrl: string | null;
  versionInfo?: VersionInfo;
  /** 搜索跳转命中的精确正文坐标：匹配处套黄色高亮 */
  highlightRanges?: readonly TextHighlightRange[] | null;
  /** 返回（或 resolve 为）false 表示保存失败，编辑框保持打开并保留草稿；不返回值视为成功 */
  onEdit?: (id: string, content: string, attachments?: Array<{ type: string; name: string; data?: string; url?: string; mimeType: string }>) => void | boolean | Promise<void | boolean>;
  /** 仅用户消息：保存编辑并立即重新生成回复；返回 false 表示保存失败并保留草稿 */
  onEditAndRegenerate?: (id: string, content: string, attachments?: Array<{ type: string; name: string; data?: string; url?: string; mimeType: string }>) => void | boolean | Promise<void | boolean>;
  onDelete?: (id: string) => void;
  onBranchFromHere?: (id: string) => void;
  branchDisabled?: boolean;
  regenerateDisabled?: boolean;
  onRegenerate?: (id: string) => void;
  onRegenerateFromHere?: (id: string) => void;
  onSwitchVersion?: (id: string, versionIndex: number) => void;
  onGenerateImage?: (id: string, existingPrompt?: string, replaceImageId?: string) => void;
  isGeneratingImage?: boolean;
  generatingImageIds?: ReadonlySet<string>;
  onDeleteImage?: (messageId: string, imgId: string, versionId?: string) => void;
  onEditImagePrompt?: (messageId: string, imgId: string, newPrompt: string) => void;
  onSetPrimaryImage?: (messageId: string, imgId: string, versionId: string) => void;
  /** 删除这条回复依据的联网资料（来源行上的删除按钮） */
  onDeleteWebSearch?: (id: string, searchId: string | null) => void;
  /** 从召回记忆抽屉跳转到当前角色记忆弹窗并定位编辑指定记忆 */
  onInspectMemory?: (memoryId: string) => void;
  /** 多选消息中：整条气泡只作为勾选目标，隐藏自身的操作按钮（触屏上它们默认常显） */
  selectionMode?: boolean;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function getImageVersions(img: GeneratedImage): Array<GeneratedImageVersion> {
  if (img.versions && img.versions.length > 0) return img.versions;
  return img.url ? [{ id: img.id, url: img.url, prompt: img.prompt }] : [];
}

function getActiveImageIndex(img: GeneratedImage): number {
  const versions = getImageVersions(img);
  if (versions.length === 0) return 0;

  if (typeof img.activeVersion === 'number' && img.activeVersion >= 0 && img.activeVersion < versions.length) {
    return img.activeVersion;
  }

  const currentIndex = versions.findIndex(version => version.url === img.url && version.prompt === img.prompt);
  return currentIndex >= 0 ? currentIndex : Math.max(versions.length - 1, 0);
}

/** 角色头像；无图时显示名字首字。alt 为空表示纯装饰，整块对读屏隐藏 */
function CharacterAvatar({ avatarUrl, characterName, alt, className }: {
  avatarUrl: string | null;
  characterName: string;
  alt: string;
  className: string;
}) {
  return (
    <div className={`shrink-0 overflow-hidden bg-accent/12 ${className}`} aria-hidden={alt ? undefined : true}>
      {avatarUrl ? (
        <img src={avatarUrl} alt={alt} className="h-full w-full object-cover" loading="lazy" />
      ) : (
        <div className="flex h-full w-full items-center justify-center text-sm font-semibold text-accent-dark">
          {characterName[0]}
        </div>
      )}
    </div>
  );
}

/** 根据气泡颜色（用户/助手）返回对应的 markdown 组件样式映射（模块级缓存） */
const MD_COMPONENTS_ASSISTANT = buildMarkdownComponents(false);

function buildMarkdownComponents(isUser: boolean): React.ComponentProps<typeof ReactMarkdown>['components'] {
  const text = isUser ? 'text-white' : 'text-text-primary';
  const muted = isUser ? 'text-white/70' : 'text-text-muted';
  const border = isUser ? 'border-white/30' : 'border-border-light';
  const codeBg = isUser ? 'bg-white/15 text-white' : 'bg-[var(--code-inline-bg)] text-text-primary';
  const blockBg = isUser ? 'bg-white/10 border-white/25' : 'bg-[var(--code-block-bg)] border-accent/20';
  const linkColor = isUser ? 'text-white underline decoration-white/50' : 'text-accent-dark underline decoration-accent/40';

  return {
    p: ({ children }) => <p className={`leading-relaxed ${text}`}>{children}</p>,
    h1: ({ children }) => <h1 className={`mb-2 mt-3 text-base font-semibold first:mt-0 ${text}`}>{children}</h1>,
    h2: ({ children }) => <h2 className={`mb-1.5 mt-3 text-sm font-semibold first:mt-0 ${text}`}>{children}</h2>,
    h3: ({ children }) => <h3 className={`mb-1 mt-2 text-sm font-medium first:mt-0 ${text}`}>{children}</h3>,
    ul: ({ children }) => <ul className={`mb-2 ml-4 list-disc space-y-0.5 last:mb-0 ${text}`}>{children}</ul>,
    ol: ({ children }) => <ol className={`mb-2 ml-4 list-decimal space-y-0.5 last:mb-0 ${text}`}>{children}</ol>,
    li: ({ children }) => <li className="leading-relaxed">{children}</li>,
    code: ({ children, className }) => {
      const isBlock = className?.startsWith('language-');
      if (isBlock) {
        return <code className={`block overflow-x-auto rounded-xl px-3 py-2.5 font-mono text-xs leading-relaxed ${codeBg}`}>{children}</code>;
      }
      return <code className={`rounded px-1 py-0.5 font-mono text-[0.8em] ${codeBg}`}>{children}</code>;
    },
    pre: ({ children }) => (
      <pre className={`mb-2 overflow-x-auto rounded-xl border px-3 py-2.5 last:mb-0 ${blockBg}`}>{children}</pre>
    ),
    blockquote: ({ children }) => (
      <blockquote className={`mb-2 border-l-2 pl-3 last:mb-0 ${border} ${muted}`}>{children}</blockquote>
    ),
    hr: () => <hr className={`my-2 border-t ${border}`} />,
    a: ({ href, children }) => (
      <a href={href} target="_blank" rel="noopener noreferrer" className={linkColor}>{children}</a>
    ),
    strong: ({ children }) => <strong className={`font-semibold ${text}`}>{children}</strong>,
    em: ({ children }) => <em className={`italic ${text}`}>{children}</em>,
    del: ({ children }) => <del className={`line-through ${muted}`}>{children}</del>,
    table: ({ children }) => (
      <div className="mb-2 overflow-x-auto last:mb-0">
        <table className={`w-full border-collapse text-xs ${text}`}>{children}</table>
      </div>
    ),
    thead: ({ children }) => <thead className={`border-b ${border}`}>{children}</thead>,
    tbody: ({ children }) => <tbody>{children}</tbody>,
    tr: ({ children }) => <tr className={`border-b last:border-0 ${border}`}>{children}</tr>,
    th: ({ children }) => <th className={`px-2 py-1 text-left font-semibold ${text}`}>{children}</th>,
    td: ({ children }) => <td className={`px-2 py-1 ${text}`}>{children}</td>,
  };
}

function SummaryCard({
  message,
  showTimestamps,
  selectionMode,
  onEdit,
  onDelete,
}: {
  message: Message;
  showTimestamps?: boolean;
  selectionMode?: boolean;
  onEdit?: (id: string, content: string) => void | boolean | Promise<void | boolean>;
  onDelete?: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [editContent, setEditContent] = useState(message.content);
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    try {
      // 等保存结果：明确得到 false 才算失败，留在编辑态保住草稿
      const saved = await onEdit?.(message.id, editContent);
      if (saved === false) return;
    } finally {
      setSaving(false);
    }
    setEditing(false);
  };

  const handleCancel = () => {
    setEditContent(message.content);
    setEditing(false);
  };

  return (
    <div className="my-6 flex flex-col gap-0">
      {/* 分隔线 + 标签 + 操作按钮 */}
      <div className="flex items-center gap-3">
        <div className="h-px flex-1 bg-gradient-to-r from-transparent via-accent/30 to-transparent" />
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1.5 rounded-full border border-accent/20 bg-accent/6 px-3 py-1 text-xs font-medium text-accent-dark">
            <SummaryIcon className="h-3.5 w-3.5" />
            {t('chat.summaryLabel')}
          </div>
          {!editing && !selectionMode && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setEditing(true)}
                className="rounded-lg p-1 text-text-muted/50 transition-colors hover:bg-accent/10 hover:text-accent-dark"
                title={t('memory.edit')}
                aria-label={t('memory.edit')}
              >
                <PencilIcon className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => onDelete?.(message.id)}
                className="rounded-lg p-1 text-text-muted/50 transition-colors hover:bg-red-50 hover:text-red-400"
                title={t('memory.delete')}
                aria-label={t('memory.delete')}
              >
                <TrashIcon className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
        <div className="h-px flex-1 bg-gradient-to-r from-transparent via-accent/30 to-transparent" />
      </div>

      {/* 总结内容卡片 */}
      <div className="mt-3 rounded-2xl border border-accent/15 bg-gradient-to-br from-accent/5 to-accent-light/8 px-5 py-4">
        <p className="mb-3 text-xs text-text-muted">{t('chat.summaryHint')}</p>
        {editing ? (
          <div className="flex flex-col gap-2">
            <textarea
              aria-label={t('message.editSummaryLabel')}
              value={editContent}
              onChange={e => setEditContent(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) handleSave();
                if (e.key === 'Escape') handleCancel();
              }}
              rows={8}
              className="textarea-rich text-sm"
              autoFocus
            />
            <div className="flex items-center gap-2 text-xs text-text-muted">
              <span>{t('message.editKeyHint')}</span>
            </div>
            <div className="flex gap-2">
              <button onClick={handleSave} disabled={saving} className="soft-button soft-button-primary px-3 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-50">
                {t('memory.save')}
              </button>
              <button onClick={handleCancel} className="soft-button soft-button-secondary px-3 py-1.5 text-xs">
                {t('common.cancel')}
              </button>
            </div>
          </div>
        ) : (
          <div
            className="prose-bubble prose-bubble-assistant text-sm"
            onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) handleSave(); if (e.key === 'Escape') handleCancel(); }}
          >
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={MD_COMPONENTS_ASSISTANT}>
              {message.content}
            </ReactMarkdown>
          </div>
        )}
        {showTimestamps && message.created_at && !editing && (
          <div className="mt-3 flex items-center gap-1 text-xs text-text-muted">
            <ClockIcon className="h-3 w-3" />
            {formatTime(message.created_at)}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * 联网回复的来源（气泡正下方，默认折叠）。链接来自外部搜索结果，只渲染 http/https。
 * 删除按钮与展开按钮并排，不能放进 <summary>（按钮嵌在里面会被当成展开点击），所以不用 <details>。
 */
function WebSearchSources({ sources, onDelete }: {
  sources: Message['metadata']['web_search_sources'];
  onDelete?: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const links = Array.isArray(sources)
    ? sources.filter(source => typeof source?.url === 'string' && /^https?:\/\//i.test(source.url))
    : [];
  if (links.length === 0) return null;
  return (
    <div className="mt-1.5 max-w-full text-xs text-text-muted md:ml-13">
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          onClick={() => setOpen(prev => !prev)}
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          className="inline-flex min-h-8 select-none items-center gap-1.5 rounded-lg px-2 hover:bg-accent/8 hover:text-accent-dark"
        >
          <span>{t('message.webSearched')}</span>
          <span aria-hidden="true">·</span>
          <span>{formatTemplate(t('message.webSearchSources'), { count: String(links.length) })}</span>
        </button>
        {onDelete && (
          <button
            type="button"
            onClick={onDelete}
            className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-lg text-text-muted/60 transition-colors hover:bg-danger/10 hover:text-danger"
            title={t('message.webSearchDelete')}
            aria-label={t('message.webSearchDelete')}
          >
            <TrashIcon className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {open && (
        <ol id={listId} className="mt-1 list-decimal space-y-1 pl-7 pr-2">
          {links.map((source, index) => (
            <li key={`${index}-${source.url}`} className="break-words [overflow-wrap:anywhere]">
              <a href={source.url} target="_blank" rel="noopener noreferrer" className="text-accent-dark hover:underline">
                {source.title || source.url}
              </a>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

const KNOWN_MEMORY_MODES = new Set(['local', 'hybrid', 'vector', 'full', 'legacy-fallback', 'failed']);
const KNOWN_MEMORY_LAYERS = new Set<RecalledMemoryLayer>([
  'fixed',
  'promises',
  'user_context',
  'relationship_events',
  'relevant',
]);

/**
 * 助手回复的召回记忆抽屉（气泡正下方，默认折叠）。
 * 直接渲染持久化在 message.metadata.last_memory_injection 中的快照，不发额外网络请求。
 * 兼容历史消息（仅有 count/tokens/mode 无 items 时渲染仅计数药丸）。
 */
function RecalledMemoriesDrawer({
  injection,
  onInspectMemory,
}: {
  injection?: MemoryInjectionMetadata;
  onInspectMemory?: (memoryId: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const panelId = useId();

  if (!injection || typeof injection !== 'object') return null;

  const count = Number.isFinite(injection.count) ? Math.max(0, Number(injection.count)) : 0;
  const mode = typeof injection.mode === 'string' && KNOWN_MEMORY_MODES.has(injection.mode)
    ? injection.mode
    : undefined;
  const isFailed = mode === 'failed';
  const usedFallback = Boolean(injection.used_fallback) || mode === 'legacy-fallback';
  const diagnostics = injection.diagnostics && typeof injection.diagnostics === 'object'
    ? injection.diagnostics
    : undefined;
  const hasDiagnosticError = Boolean(
    diagnostics?.embeddingFailed || diagnostics?.rerankerFailed || diagnostics?.totalRetrievalTimedOut,
  );
  const hasWarning = isFailed || usedFallback || hasDiagnosticError;
  const items = Array.isArray(injection.items) ? injection.items : null;

  if (count === 0 && !hasWarning) return null;

  const modeLabel = mode && mode !== 'failed' ? t(`token.mode.${mode}`) : null;

  // 兼容旧消息：没有 items 且无异常警告时仅展示紧凑计数，不显示空抽屉
  if (items === null && !hasWarning) {
    return (
      <div className="mt-1.5 max-w-full text-xs text-text-muted md:ml-13">
        <div className="inline-flex min-h-8 select-none items-center gap-1.5 rounded-lg px-2">
          <MemoryIcon className="h-3.5 w-3.5 shrink-0" />
          <span>{t('message.recalledMemories')}</span>
          <span aria-hidden="true">·</span>
          <span>{formatTemplate(t('message.recalledMemoriesCount'), { count: String(count) })}</span>
          {modeLabel && (
            <>
              <span aria-hidden="true">·</span>
              <span>{modeLabel}</span>
            </>
          )}
        </div>
      </div>
    );
  }

  const diagnosticReasons: string[] = [];
  if (isFailed) {
    diagnosticReasons.push(t('message.memoryDiagnosticFailed'));
  } else {
    if (diagnostics?.totalRetrievalTimedOut) {
      diagnosticReasons.push(t('message.memoryDiagnosticTimeout'));
    }
    if (diagnostics?.embeddingFailed) {
      diagnosticReasons.push(
        formatTemplate(t('message.memoryDiagnosticEmbeddingFailed'), { reason: diagnostics.embeddingFailed }),
      );
    }
    if (diagnostics?.rerankerFailed) {
      diagnosticReasons.push(
        formatTemplate(t('message.memoryDiagnosticRerankerFailed'), { reason: diagnostics.rerankerFailed }),
      );
    }
    if (diagnosticReasons.length === 0 && usedFallback) {
      diagnosticReasons.push(t('message.memoryDiagnosticFallback'));
    }
  }

  return (
    <div className="mt-1.5 max-w-full text-xs text-text-muted md:ml-13">
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          onClick={() => setOpen(prev => !prev)}
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          className="inline-flex min-h-8 select-none flex-wrap items-center gap-1.5 rounded-lg px-2 hover:bg-accent/8 hover:text-accent-dark"
        >
          <MemoryIcon className="h-3.5 w-3.5 shrink-0" />
          <span>{t('message.recalledMemories')}</span>
          <span aria-hidden="true">·</span>
          <span>{formatTemplate(t('message.recalledMemoriesCount'), { count: String(count) })}</span>
          {modeLabel && (
            <>
              <span aria-hidden="true">·</span>
              <span>{modeLabel}</span>
            </>
          )}
          {isFailed ? (
            <span className="inline-flex items-center rounded-full border border-red-200 bg-red-50 px-1.5 py-0.5 text-[11px] font-medium text-red-600 dark:border-red-900/70 dark:bg-red-950/40 dark:text-red-300">
              {t('token.mode.failed')}
            </span>
          ) : hasWarning ? (
            <span className="inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-300">
              {t('message.memoryFallbackBadge')}
            </span>
          ) : null}
          <ChevronDownIcon className={`h-3.5 w-3.5 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
        </button>
      </div>
      {open && (
        <div
          id={panelId}
          className="mt-1.5 max-w-2xl space-y-2 rounded-xl border border-border-light bg-surface-panel/80 p-2.5"
        >
          {diagnosticReasons.length > 0 && (
            <div
              role="status"
              className={`rounded-lg border px-2.5 py-1.5 text-[11px] leading-relaxed ${
                isFailed
                  ? 'border-red-200 bg-red-50/90 text-red-700 dark:border-red-900/70 dark:bg-red-950/40 dark:text-red-300'
                  : 'border-amber-200 bg-amber-50/90 text-amber-800 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200'
              }`}
            >
              {diagnosticReasons.join(' ')}
            </div>
          )}
          {items && items.length > 0 && (
            <ul className="space-y-1.5">
              {items.map((item, index) => {
                const layerLabel = KNOWN_MEMORY_LAYERS.has(item.layer)
                  ? t(`memory.layer.${item.layer}`)
                  : item.layer;
                return (
                  <li
                    key={`${index}-${item.id}`}
                    className="rounded-lg border border-border-light/80 bg-surface/60 px-2.5 py-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {item.category && (
                          <span className="inline-flex items-center rounded-md bg-accent/10 px-1.5 py-0.5 text-[11px] font-medium text-accent-dark">
                            {item.category}
                          </span>
                        )}
                        {layerLabel && (
                          <span className="inline-flex items-center rounded-md border border-border-light bg-surface-2/60 px-1.5 py-0.5 text-[11px] text-text-muted">
                            {layerLabel}
                          </span>
                        )}
                        {item.pinned && (
                          <PinIcon className="h-3 w-3 text-accent-dark" />
                        )}
                        {typeof item.score === 'number' && Number.isFinite(item.score) && (
                          <span className="tabular-nums text-[11px] text-text-muted">
                            {formatTemplate(t('message.memoryScore'), { score: item.score.toFixed(2) })}
                          </span>
                        )}
                      </div>
                      {onInspectMemory && item.id && (
                        <button
                          type="button"
                          onClick={() => onInspectMemory(item.id)}
                          className="inline-flex min-h-7 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-accent-dark transition-colors hover:bg-accent/10"
                          title={t('message.inspectMemory')}
                        >
                          <PencilIcon className="h-3 w-3" />
                          <span>{t('message.inspectMemory')}</span>
                        </button>
                      )}
                    </div>
                    <p className="mt-1 break-words text-xs leading-relaxed text-text-secondary [overflow-wrap:anywhere]">
                      {item.snippet}
                    </p>
                  </li>
                );
              })}
            </ul>
          )}
          {items && count > items.length && (
            <div className="pt-0.5 text-[11px] text-text-muted">
              {formatTemplate(t('message.recalledMemoriesTruncated'), {
                shown: String(items.length),
                total: String(count),
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function MessageBubbleInner({
  message,
  characterName,
  avatarUrl,
  isStreaming,
  isLoading,
  loadingLabel,
  showTimestamps,
  renderMarkdown,
  versionInfo,
  highlightRanges,
  onEdit,
  onEditAndRegenerate,
  onDelete,
  onBranchFromHere,
  branchDisabled = false,
  regenerateDisabled = false,
  onRegenerate,
  onRegenerateFromHere,
  onSwitchVersion,
  onGenerateImage,
  isGeneratingImage,
  generatingImageIds,
  onDeleteImage,
  onEditImagePrompt,
  onSetPrimaryImage,
  onDeleteWebSearch,
  onInspectMemory,
  selectionMode = false,
}: Props) {
  const { t } = useTranslation();
  const isUser = message.role === 'user';
  const roleLabel = isUser ? t('message.you') : characterName;
  const [editing, setEditing] = useState(false);
  const [editContent, setEditContent] = useState('');
  const [editAttachments, setEditAttachments] = useState<Array<{ type: string; name: string; data?: string; url?: string; mimeType: string }>>([]);
  const [savingEdit, setSavingEdit] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (copyState === 'idle') return;
    const timer = window.setTimeout(() => setCopyState('idle'), 1500);
    return () => window.clearTimeout(timer);
  }, [copyState]);
  const [showActions, setShowActions] = useState(false);
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);

  const hasVersions = versionInfo && versionInfo.total > 1;

  // 搜索跳转命中的关键词高亮。流式期间正文还在追加，跳过；无命中时返回 null 走原文渲染。
  const highlightedContent = useMemo(() => {
    if (!highlightRanges || isStreaming || renderMarkdown) return null;
    const segments = splitByHighlightRanges(message.content, highlightRanges);
    if (!segments.some(segment => segment.isMatch)) return null;
    return segments.map((segment, index) => (
      segment.isMatch
        ? <mark key={index} className="search-hit">{segment.text}</mark>
        : <Fragment key={index}>{segment.text}</Fragment>
    ));
  }, [highlightRanges, isStreaming, renderMarkdown, message.content]);

  // 编辑框高度自适应内容：长消息进入编辑时不再被压成固定 3 行的小框，而是撑到原内容高度（与 ChatInput 同款 auto-grow），超长封顶 60vh 内部滚动
  useEffect(() => {
    const el = editTextareaRef.current;
    if (!editing || !el) return;
    // 读 scrollHeight 会强制同步布局，而此刻 textarea 已被压到 min-height（3.25rem）。
    // 移动端浏览器会在这一刻把光标滚回这个矮视口内、改掉 scrollTop，高度恢复后不还原，
    // 表现为编辑长消息时第一次增删字符整段文本突然跳动。测量前后自行保存/恢复 scrollTop。
    // prevScrollTop 取自浏览器处理完 input 的结果，本身已保证光标可见，还原不会把光标顶出视口。
    const prevScrollTop = el.scrollTop;
    el.style.height = '0px';
    el.style.height = `${Math.min(el.scrollHeight, Math.round(window.innerHeight * 0.6))}px`;
    el.scrollTop = prevScrollTop;
  }, [editing, editContent]);

  const handleCopy = async () => {
    try {
      await copyTextToClipboard(message.content);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  };
  const copyLabelKey = copyState === 'copied'
    ? 'message.copied'
    : copyState === 'failed' ? 'message.copyFailed' : 'message.copy';

  const handleEditStart = () => {
    setEditContent(message.content);
    // 初始化编辑时的附件列表（从 metadata 读取）
    const meta = message.metadata as Record<string, unknown> || {};
    const atts = meta.attachments as Array<{ type: string; name: string; data?: string; url?: string; mimeType: string }> | undefined;
    setEditAttachments(atts ? [...atts] : []);
    setEditing(true);
  };

  const handleEditSave = async (regenerate = false) => {
    if (savingEdit) return;
    if (regenerate && (!isUser || !onEditAndRegenerate || regenerateDisabled)) return;
    if (editContent.trim() || editAttachments.length > 0) {
      setSavingEdit(true);
      try {
        // 始终传 editAttachments（即使是空数组），让 API 能清除旧附件
        // 等保存结果：明确得到 false 才算失败，留在编辑态保住草稿
        const saved = regenerate
          ? await onEditAndRegenerate?.(message.id, editContent.trim(), editAttachments)
          : await onEdit?.(message.id, editContent.trim(), editAttachments);
        if (saved === false) return;
      } finally {
        setSavingEdit(false);
      }
    }
    setEditing(false);
  };

  const handleEditKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (e.shiftKey && isUser && onEditAndRegenerate) {
        if (!regenerateDisabled) void handleEditSave(true);
        return;
      }
      void handleEditSave(false);
    }
    if (e.key === 'Escape') {
      setEditing(false);
    }
  };

  /* 操作按钮样式 */
  const btnBase = 'rounded-lg p-1.5 transition-all duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2';
  const btnUser = `${btnBase} text-white/60 hover:bg-white/20 hover:text-white`;
  const btnAssistant = `${btnBase} text-text-muted/50 hover:bg-black/5 hover:text-text-secondary dark:hover:bg-white/10`;

  // ── 总结消息：特殊卡片样式（通过 metadata.isSummary 识别）──
  const msgMeta = (message.metadata || {}) as Record<string, unknown>;
  if (msgMeta.isSummary) {
    return <SummaryCard
      message={message}
      showTimestamps={showTimestamps}
      selectionMode={selectionMode}
      onEdit={onEdit}
      onDelete={onDelete}
    />;
  }

  return (
    <div className={`message-appear ${isUser ? 'flex justify-end' : 'flex flex-col items-start'}`}>
      {/* <md：角色头像放在气泡上方，气泡保持满宽；名字已在气泡 meta 行，这里只作装饰 */}
      {!isUser && (
        <CharacterAvatar avatarUrl={avatarUrl} characterName={characterName} alt="" className="mb-1.5 h-8 w-8 rounded-xl md:hidden" />
      )}
      {/* 头像 + 气泡 行 */}
      <div className={`flex w-full gap-3 ${isUser ? 'flex-row-reverse' : ''}`}>
        {/* md+：角色头像在气泡左侧 */}
        {!isUser && (
          <CharacterAvatar avatarUrl={avatarUrl} characterName={characterName} alt={characterName} className="mt-1 hidden h-10 w-10 rounded-2xl md:block" />
        )}

      <div className={`message-card group ${editing ? 'message-card-editing' : ''} ${isUser ? 'message-user' : 'message-assistant'}`}
        onClick={() => {
          // 触屏设备：点击气泡切换操作按钮显示
          if ('ontouchstart' in window && !editing) {
            setShowActions(prev => !prev);
          }
        }}
      >

        {/* ── 顶部 meta 行：角色名 + 时间 + 操作按钮 ── */}
        <div className={`message-meta flex items-center gap-2 whitespace-nowrap ${isUser ? 'text-white/75' : 'text-text-muted'}`}>
          {/* 名字过长时截断，保证时间和操作按钮留在气泡内；上下内边距避免裁掉字形，负外边距抵消行高变化 */}
          <span className="-my-0.5 min-w-0 truncate py-0.5 font-medium">{roleLabel}</span>
          {showTimestamps && message.created_at && (
            <span className="inline-flex shrink-0 items-center gap-1">
              <ClockIcon className="h-3 w-3" />
              {formatTime(message.created_at)}
            </span>
          )}

          {/* 操作按钮：PC hover 淡入，移动端点击切换 */}
          {!isStreaming && !isLoading && !editing && !selectionMode && (
            <div
              className={`ml-auto flex shrink-0 items-center gap-0.5 transition-opacity duration-150 ${isUser ? 'flex-row-reverse' : ''} ${showActions ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100'}`}
              onClick={e => e.stopPropagation()}
            >
              {/* 复制：已复制时显示 ✓，失败时提示手动复制 */}
              <button
                onClick={handleCopy}
                className={isUser ? btnUser : btnAssistant}
                title={t(copyLabelKey)}
                aria-label={t(copyLabelKey)}
              >
                {copyState === 'copied'
                  ? <CheckIcon className="h-3.5 w-3.5" />
                  : <CopyIcon className="h-3.5 w-3.5" />
                }
              </button>

              {/* 编辑 */}
              <button
                onClick={handleEditStart}
                className={isUser ? btnUser : btnAssistant}
                title={t('message.edit')}
                aria-label={t('message.edit')}
              >
                <PencilIcon className="h-3.5 w-3.5" />
              </button>

              {/* 删除 */}
              <button
                onClick={() => onDelete?.(message.id)}
                className={isUser ? btnUser : btnAssistant}
                title={t('message.delete')}
                aria-label={t('message.delete')}
              >
                <TrashIcon className="h-3.5 w-3.5" />
              </button>

              {/* 从此处分支 */}
              {onBranchFromHere && (
                <button
                  onClick={() => onBranchFromHere(message.id)}
                  disabled={branchDisabled}
                  className={`${isUser ? btnUser : btnAssistant} disabled:cursor-not-allowed disabled:opacity-40`}
                  title={t('message.branchFromHere')}
                  aria-label={t('message.branchFromHere')}
                >
                  <BranchIcon className="h-3.5 w-3.5" />
                </button>
              )}

              {/* 用户消息：重新回答 */}
              {isUser && (
                <button
                  onClick={() => onRegenerateFromHere?.(message.id)}
                  className={btnUser}
                  title={t('message.regenerateFromHere')}
                  aria-label={t('message.regenerateFromHere')}
                >
                  <ReplyIcon className="h-3.5 w-3.5" />
                </button>
              )}

              {/* AI 消息：重新生成 */}
              {!isUser && (
                <button
                  onClick={() => onRegenerate?.(message.id)}
                  className={btnAssistant}
                  title={t('message.regenerate')}
                  aria-label={t('message.regenerate')}
                >
                  <RefreshIcon className="h-3.5 w-3.5" />
                </button>
              )}

              {/* AI 消息：生图 */}
              {!isUser && onGenerateImage && (
                <button
                  onClick={() => onGenerateImage(message.id)}
                  disabled={isGeneratingImage}
                  aria-busy={isGeneratingImage}
                  className={`${btnAssistant} disabled:cursor-wait disabled:opacity-50`}
                  title={t('imageGen.button')}
                  aria-label={t('imageGen.button')}
                >
                  <ImageIcon className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}
        </div>

        {/* ── 消息正文 / 编辑框 / loading ── */}
        {editing ? (
          <div className="editor-surface-wide mt-1 w-full">
            {/* 编辑时的附件列表（仅用户消息） */}
            {isUser && editAttachments.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-2">
                {editAttachments.map((att, i) => (
                  <div key={i} className="flex items-center gap-2 rounded-xl bg-white/20 px-2.5 py-1.5 text-xs text-white/90">
                    {att.type === 'image' ? (
                      <img src={att.url || att.data} alt={att.name} className="h-6 w-6 rounded-lg object-cover" loading="lazy" />
                    ) : (
                      <span className="font-medium opacity-70">{att.name.split('.').pop()?.toUpperCase()}</span>
                    )}
                    <span className="max-w-[8rem] truncate opacity-80">{att.name}</span>
                    <button
                      onClick={() => setEditAttachments(prev => prev.filter((_, j) => j !== i))}
                      className="ml-0.5 rounded-full p-0.5 text-white/50 hover:bg-white/20 hover:text-white"
                      aria-label={formatTemplate(t('message.removeAttachment'), { name: att.name })}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="h-3 w-3" aria-hidden="true">
                        <path d="M18 6L6 18M6 6l12 12" />
                      </svg>
                    </button>
                  </div>
                ))}
              </div>
            )}
            <textarea
              ref={editTextareaRef}
              aria-label={t('message.edit')}
              value={editContent}
              onChange={e => setEditContent(e.target.value)}
              onKeyDown={handleEditKeyDown}
              className={`max-h-[60vh] min-h-[3.25rem] w-full resize-none overflow-y-auto rounded-xl border p-2 text-sm outline-none ${
                isUser
                  ? 'border-white/30 bg-white/20 text-white placeholder-white/50 focus:border-white/60'
                  : 'border-border-light bg-surface/90 text-text-primary focus:border-accent/40 dark:bg-white/10'
              }`}
              rows={3}
              autoFocus
            />
            <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
              <span className={`text-xs ${isUser ? 'text-white/50' : 'text-text-muted/60'}`}>
                {t(isUser && onEditAndRegenerate ? 'message.editKeyHintUser' : 'message.editKeyHint')}
              </span>
              <button
                type="button"
                onClick={() => setEditing(false)}
                className={`rounded-lg px-3 py-1 text-xs transition-colors ${
                  isUser ? 'text-white/70 hover:bg-white/20' : 'text-text-muted hover:bg-surface/60 dark:hover:bg-white/10'
                }`}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                onClick={() => void handleEditSave(false)}
                disabled={savingEdit}
                className={`rounded-lg px-3 py-1 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                  isUser ? 'bg-white/25 text-white hover:bg-white/35' : 'bg-accent-solid text-white hover:bg-accent-dark'
                }`}
              >
                {t('common.save')}
              </button>
              {isUser && onEditAndRegenerate && (
                <button
                  type="button"
                  onClick={() => void handleEditSave(true)}
                  disabled={savingEdit || regenerateDisabled}
                  className="rounded-lg bg-white px-3 py-1 text-xs font-medium text-[var(--bubble-user-bg)] transition-colors hover:bg-white/90 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t('message.saveAndRegenerate')}
                </button>
              )}
            </div>
          </div>
        ) : isLoading ? (
          /* 三点跳动：等待 API 响应阶段 */
          <div className="flex items-center gap-1.5 py-1">
            <span className="typing-dot" style={{ animationDelay: '0ms' }} />
            <span className="typing-dot" style={{ animationDelay: '160ms' }} />
            <span className="typing-dot" style={{ animationDelay: '320ms' }} />
            {loadingLabel && <span className="ml-1.5 text-xs text-text-muted" role="status">{loadingLabel}</span>}
          </div>
        ) : (
          <>
            {/* 附件预览（仅用户消息） */}
            {isUser && (() => {
              const meta = message.metadata as Record<string, unknown> || {};
              const atts = meta.attachments as Array<{ type: string; name: string; data?: string; url?: string }> | undefined;
              if (!atts || atts.length === 0) return null;
              return (
                <div className="mb-2 flex flex-wrap items-start gap-2">
                  {atts.map((att, i) => (
                    att.type === 'image' ? (
                      <ReservedChatImage
                        key={i}
                        src={att.url || att.data}
                        alt={att.name}
                        maxWidthClassName="max-w-[16rem]"
                        maxWidth="16rem"
                        maxHeight="12rem"
                        className="rounded-xl ring-1 ring-white/30"
                      />
                    ) : (
                      <div key={i} className="flex items-center gap-2 rounded-xl bg-white/20 px-3 py-2 text-xs text-white/90">
                        <span className="font-medium">{att.name.split('.').pop()?.toUpperCase()}</span>
                        <span className="max-w-[10rem] truncate opacity-80">{att.name}</span>
                      </div>
                    )
                  ))}
                </div>
              );
            })()}
            <div className={`leading-relaxed ${isUser ? 'text-white' : 'text-text-primary'}`}
              style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'anywhere' }}
            >
              {renderMarkdown ? (
                <MessageMarkdown
                  // 编辑、切换版本后换掉整个实例，上一版正文渲染出错的状态不会留下来
                  key={isStreaming ? 'streaming' : message.content}
                  content={isStreaming ? message.content + '▍' : message.content}
                  highlightRanges={isStreaming ? null : highlightRanges}
                />
              ) : isStreaming ? message.content + '▍' : highlightedContent ?? message.content}
            </div>
          </>
        )}

        {/* ── 版本导航 ── */}
        {hasVersions && !isStreaming && !editing && (
          <div className={`mt-2 flex items-center gap-1 text-xs ${isUser ? 'justify-end text-white/60' : 'justify-start text-text-muted'}`}>
            <button
              onClick={() => onSwitchVersion?.(message.id, versionInfo.active - 1)}
              disabled={versionInfo.active <= 0}
              className="rounded px-1.5 py-0.5 transition-colors hover:bg-white/30 disabled:opacity-30"
              aria-label={t('message.prevVersion')}
            >
              ‹
            </button>
            <span aria-label={t('message.versionStatus').replace('{active}', String(versionInfo.active + 1)).replace('{total}', String(versionInfo.total))}>
              {versionInfo.active + 1}/{versionInfo.total}
            </span>
            <button
              onClick={() => onSwitchVersion?.(message.id, versionInfo.active + 1)}
              disabled={versionInfo.active >= versionInfo.total - 1}
              className="rounded px-1.5 py-0.5 transition-colors hover:bg-white/30 disabled:opacity-30"
              aria-label={t('message.nextVersion')}
            >
              ›
            </button>
          </div>
        )}

      </div>
      </div>
      {!isUser && !isStreaming && (
        <WebSearchSources
          sources={message.metadata?.web_search_sources}
          onDelete={onDeleteWebSearch && !isLoading && !selectionMode
            ? () => onDeleteWebSearch(message.id, message.metadata?.web_search_id || null)
            : undefined}
        />
      )}
      {!isUser && !isStreaming && (
        <RecalledMemoriesDrawer
          injection={message.metadata?.last_memory_injection}
          onInspectMemory={onInspectMemory && !selectionMode ? onInspectMemory : undefined}
        />
      )}
      {/* ── 生成的图片（气泡正下方，缩进对齐气泡） ── */}
      {!isUser && (() => {
        const meta = (message.metadata || {}) as Record<string, unknown>;
        const images = sanitizeGeneratedImages(meta.generatedImages);
        if (images.length === 0) return null;
        return (
          <div className="generated-image-list mt-2 flex md:ml-13 flex-col items-start gap-2 self-stretch">
            {images.map((img) => (
              <ImageGenCard
                key={img.id}
                img={img}
                allImages={getImageVersions(img)}
                initialIndex={getActiveImageIndex(img)}
                messageId={message.id}
                onRegenerate={onGenerateImage}
                isGenerating={generatingImageIds !== undefined ? generatingImageIds.has(img.id) : isGeneratingImage}
                onDelete={onDeleteImage}
                onEditPrompt={onEditImagePrompt}
                onSetPrimary={(versionId) => onSetPrimaryImage?.(message.id, img.id, versionId)}
              />
            ))}
          </div>
        );
      })()}
    </div>
  );
}

const MessageBubble = memo(MessageBubbleInner);
export default MessageBubble;
