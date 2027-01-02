'use client';

import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { isSafeWebUrl, remarkSafeImages } from '@/lib/message-markdown';
import { hasSummaryContent, type AgentAttachmentView, type AgentEventPayload, type AgentMessageView } from '@/lib/agent/messages';
import { PROPOSAL_TOOL_NAMES } from '@/lib/agent/proposal-descriptor';
import type { LiveSegment, LiveTurn } from '@/hooks/agent/useAgentChat';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import ReservedChatImage from '@/components/chat/ReservedChatImage';
import { CheckIcon, ChevronDownIcon, CopyIcon } from '@/components/ui/icons';
import { useToast } from '@/components/ui/Toast';
import ProposalCard from './ProposalCard';
import AgentMemoryNote, { type AgentMemoryNoteData } from './AgentMemoryNote';
import { formatTokenCount } from './AgentContextMeter';

type DisplayItem =
  | { kind: 'user'; key: string; content: string; attachments?: AgentAttachmentView[] }
  | { kind: 'assistant'; key: string; content: string }
  | { kind: 'tool'; key: string; callId: string; name: string; arguments: string; result: string | null; ok: boolean | null }
  | { kind: 'event'; key: string; messageId: number; event: AgentEventPayload }
  | { kind: 'memory'; key: string; note: AgentMemoryNoteData; undone: boolean }
  | { kind: 'proposal'; key: string; proposalId: number }
  | { kind: 'round_summary'; key: string; progress: string; nextRound: string };

type ToolState = 'running' | 'ok' | 'error' | 'unknown';

interface ToolCallView {
  callId: string;
  name: string;
  arguments: string;
  result: string | null;
  state: ToolState;
  error?: string;
}

/** 连续的工具调用合成一组折叠显示 */
type ToolGroupBlock = { kind: 'tools'; key: string; calls: ToolCallView[] };
export type DisplayBlock = { kind: 'item'; item: Exclude<DisplayItem, { kind: 'tool' }> } | ToolGroupBlock;
type LiveBlock =
  | { kind: 'text'; key: string; text: string }
  | { kind: 'note'; key: string; text: string }
  | { kind: 'compaction'; key: string; running: boolean; summary: string; tokensBefore: number }
  | ToolGroupBlock;

function rememberedNote(name: string, result: string | null): AgentMemoryNoteData | null {
  if (name !== 'remember' || result === null) return null;
  try {
    const value = JSON.parse(result.split('\n', 1)[0]) as Record<string, unknown>;
    if (value.ok === true && typeof value.version_id === 'number' && typeof value.content === 'string' && typeof value.session_id === 'string') {
      return { versionId: value.version_id, content: value.content, sessionId: value.session_id };
    }
  } catch {
    // 工具失败或不认识的历史格式只显示原工具行。
  }
  return null;
}

/** 提案工具成功时返回 proposal_id；卡片紧跟在这次工具调用后面。 */
function createdProposalId(name: string, result: string | null): number | null {
  if (!PROPOSAL_TOOL_NAMES.has(name) || result === null) return null;
  try {
    const parsed = JSON.parse(result.split('\n', 1)[0]) as { ok?: unknown; proposal_id?: unknown };
    return parsed.ok === true && typeof parsed.proposal_id === 'number' ? parsed.proposal_id : null;
  } catch {
    return null;
  }
}

/**
 * 本会话里有没有还在等主人决定的提案：创建时含可执行项，之后还没有对应的决定记录。
 * 这时继续由卡片上的「批准并继续」负责；另给一个「继续」会让提案悬着、Agent 接着往下做。
 */
export function hasUndecidedProposal(messages: readonly AgentMessageView[]): boolean {
  const pending = new Set<number>();
  for (const message of messages) {
    if (message.role === 'tool' && PROPOSAL_TOOL_NAMES.has(message.tool_name ?? '')) {
      try {
        const parsed = JSON.parse(message.content.split('\n', 1)[0]) as { ok?: unknown; proposal_id?: unknown; pending_items?: unknown };
        if (parsed.ok === true && typeof parsed.proposal_id === 'number' && typeof parsed.pending_items === 'number' && parsed.pending_items > 0) {
          pending.add(parsed.proposal_id);
        }
      } catch {
        // 不认识的结果不算待决定
      }
    } else if (message.event?.kind === 'proposal_decision') {
      pending.delete(message.event.proposal_id);
    }
  }
  return pending.size > 0;
}

interface RoundSummary {
  progress: string;
  nextRound: string;
}

/**
 * 以工具调用收尾的回合（可执行提案或 round_complete 会立即结束本轮）模型看不到结果，也就没有收尾回复。
 * 这一轮保存过任务计划时，用计划里的进度和下一轮补一段小结，挂在本轮最后一条 assistant 后面。
 * 中断、出错和达到回合上限的回合已有提示，不补。`lastRoundOpen` 时最后一轮还在服务端运行，也不补。
 */
function roundSummaries(messages: AgentMessageView[], lastRoundOpen: boolean): Map<number, RoundSummary> {
  const summaries = new Map<number, RoundSummary>();
  let lastAssistant: AgentMessageView | null = null;
  let plan: RoundSummary | null = null;
  let stopped = false;
  const finish = () => {
    if (lastAssistant?.tool_calls?.length && plan && !stopped && (plan.progress || plan.nextRound)) {
      summaries.set(lastAssistant.id, plan);
    }
    lastAssistant = null;
    plan = null;
    stopped = false;
  };
  for (const message of messages) {
    if (message.role === 'user') finish();
    else if (message.role === 'assistant') lastAssistant = message;
    else if (message.event?.kind === 'task_plan') {
      const { progress, next_round: nextRound } = message.event.plan ?? {};
      plan = {
        progress: typeof progress === 'string' ? progress.trim() : '',
        nextRound: typeof nextRound === 'string' ? nextRound.trim() : '',
      };
    } else if (message.event?.kind === 'interrupted' || message.event?.kind === 'error' || message.event?.kind === 'round_limit') {
      stopped = true;
    }
  }
  if (!lastRoundOpen) finish();
  return summaries;
}

/** 把存储的消息排成显示顺序：每轮先是回复正文，再是这轮的工具调用（与结果配对）。 */
export function buildAgentDisplayItems(messages: AgentMessageView[], options: { lastRoundOpen?: boolean } = {}): DisplayItem[] {
  const undoneVersions = new Set(messages.flatMap(message => message.event?.kind === 'memory_undo' ? [message.event.version_id] : []));
  const summaries = roundSummaries(messages, options.lastRoundOpen ?? false);
  const items: DisplayItem[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role === 'user') {
      items.push({
        kind: 'user',
        key: `m${message.id}`,
        content: message.content,
        ...(message.attachments ? { attachments: message.attachments } : {}),
      });
    } else if (message.role === 'assistant') {
      // 调用 ID 只在本回合内唯一；结果是紧随 assistant 入库的连续工具行。
      const results = new Map<string, AgentMessageView>();
      for (let next = index + 1; next < messages.length && messages[next].role === 'tool'; next += 1) {
        const result = messages[next];
        if (result.tool_call_id) results.set(result.tool_call_id, result);
      }
      if (message.content.trim()) items.push({ kind: 'assistant', key: `m${message.id}`, content: message.content });
      for (const call of message.tool_calls ?? []) {
        const result = results.get(call.id);
        items.push({
          kind: 'tool',
          key: `m${message.id}-${call.id}`,
          callId: call.id,
          name: call.name,
          arguments: call.arguments,
          result: result ? result.content : null,
          ok: result ? result.tool_ok : null,
        });
        const proposalId = createdProposalId(call.name, result ? result.content : null);
        if (proposalId !== null) items.push({ kind: 'proposal', key: `proposal-${proposalId}`, proposalId });
        const note = rememberedNote(call.name, result ? result.content : null);
        if (note) items.push({ kind: 'memory', key: `memory-${note.versionId}`, note, undone: undoneVersions.has(note.versionId) });
      }
      const summary = summaries.get(message.id);
      if (summary) items.push({ kind: 'round_summary', key: `summary-${message.id}`, ...summary });
    } else if (message.role === 'event' && message.event && message.event.kind !== 'task_plan') {
      items.push({ kind: 'event', key: `m${message.id}`, messageId: message.id, event: message.event });
    }
  }
  return items;
}

/**
 * 组的 key：首个调用 id 加同 id 的出现序号，供应商跨轮复用调用 id 时也不重复。
 * 历史与实时内容按同一顺序编号，一轮结束换成入库历史时同一组的 key 不变，展开状态和 DOM 都保留。
 */
function nextGroupKey(firstCallId: string, counts: Map<string, number>): string {
  const seen = counts.get(firstCallId) ?? 0;
  counts.set(firstCallId, seen + 1);
  return `tools:${firstCallId}:${seen}`;
}

/**
 * 连续的工具调用合成一组（正文为空的回合不打断）。组内产生的提案卡片和笔记移到组后面，折叠时也看得见。
 * @param counts 组 key 的出现计数；实时内容接着这里继续编号
 */
export function groupAgentDisplayItems(items: DisplayItem[], counts = new Map<string, number>()): DisplayBlock[] {
  const blocks: DisplayBlock[] = [];
  let calls: ToolCallView[] = [];
  let held: DisplayBlock[] = [];
  const flush = () => {
    if (calls.length > 0) blocks.push({ kind: 'tools', key: nextGroupKey(calls[0].callId, counts), calls });
    blocks.push(...held);
    calls = [];
    held = [];
  };
  for (const item of items) {
    if (item.kind === 'tool') {
      calls.push({
        callId: item.callId,
        name: item.name,
        arguments: item.arguments,
        result: item.result,
        state: item.ok === null ? 'unknown' : item.ok ? 'ok' : 'error',
      });
    } else if (calls.length > 0 && (item.kind === 'proposal' || item.kind === 'memory')) {
      held.push({ kind: 'item', item });
    } else {
      flush();
      blocks.push({ kind: 'item', item });
    }
  }
  flush();
  return blocks;
}

/** 实时内容按同样的规则分块；只有空白的文本段不打断分组，与历史里跳过空正文一致。 */
function groupLiveSegments(segments: LiveSegment[], counts: Map<string, number>): LiveBlock[] {
  const blocks: LiveBlock[] = [];
  let calls: ToolCallView[] = [];
  const flush = () => {
    if (calls.length > 0) blocks.push({ kind: 'tools', key: nextGroupKey(calls[0].callId, counts), calls });
    calls = [];
  };
  segments.forEach((segment, index) => {
    if (segment.kind === 'tool') {
      calls.push({ callId: segment.id, name: segment.name, arguments: segment.arguments, result: null, state: segment.state, error: segment.error });
      return;
    }
    if (segment.kind === 'text' && !segment.text.trim()) return;
    flush();
    // 段只会追加，下标可以当 key；压缩完成时原地替换，key 不变
    if (segment.kind === 'compaction') {
      blocks.push({
        kind: 'compaction',
        key: `live-compaction-${index}`,
        running: segment.state === 'running',
        summary: segment.summary ?? '',
        tokensBefore: segment.tokensBefore ?? 0,
      });
      return;
    }
    blocks.push(segment.kind === 'text'
      ? { kind: 'text', key: `live-text-${index}`, text: segment.text }
      : { kind: 'note', key: `live-note-${index}`, text: segment.text });
  });
  flush();
  return blocks;
}

const TOOL_DOT: Record<ToolState, string> = {
  running: 'bg-accent motion-safe:animate-pulse',
  ok: 'bg-emerald-500',
  error: 'bg-danger',
  unknown: 'bg-text-muted',
};

const MD_COMPONENTS: React.ComponentProps<typeof ReactMarkdown>['components'] = {
  p: ({ children }) => <p className="mb-2 leading-relaxed last:mb-0">{children}</p>,
  h1: ({ children }) => <h1 className="mb-2 mt-3 text-base font-semibold first:mt-0">{children}</h1>,
  h2: ({ children }) => <h2 className="mb-1.5 mt-3 text-sm font-semibold first:mt-0">{children}</h2>,
  h3: ({ children }) => <h3 className="mb-1 mt-2 text-sm font-medium first:mt-0">{children}</h3>,
  ul: ({ children }) => <ul className="mb-2 ml-4 list-disc space-y-0.5 last:mb-0">{children}</ul>,
  ol: ({ children }) => <ol className="mb-2 ml-4 list-decimal space-y-0.5 last:mb-0">{children}</ol>,
  li: ({ children }) => <li className="leading-relaxed">{children}</li>,
  code: ({ children, className }) => (className?.startsWith('language-')
    ? <code className="block font-mono text-xs leading-relaxed">{children}</code>
    : <code className="rounded bg-[var(--code-inline-bg)] px-1 py-0.5 font-mono text-[0.8em]">{children}</code>),
  pre: ({ children }) => (
    <pre className="mb-2 overflow-x-auto rounded-xl border border-accent/20 bg-[var(--code-block-bg)] px-3 py-2.5 last:mb-0">{children}</pre>
  ),
  blockquote: ({ children }) => <blockquote className="mb-2 border-l-2 border-border-light pl-3 text-text-muted last:mb-0">{children}</blockquote>,
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer" className="text-accent-dark underline decoration-accent/40">{children}</a>
  ),
  img: ({ src, alt }) => {
    const url = typeof src === 'string' ? src : '';
    if (isSafeWebUrl(url)) {
      return (
        <a href={url} target="_blank" rel="noopener noreferrer" className="text-accent-dark underline decoration-accent/40">
          {alt || url}
        </a>
      );
    }
    return <>{alt || url}</>;
  },
  table: ({ children }) => (
    <div className="mb-2 overflow-x-auto last:mb-0">
      <table className="w-full border-collapse text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="border-b border-border-light">{children}</thead>,
  tr: ({ children }) => <tr className="border-b border-border-light last:border-0">{children}</tr>,
  th: ({ children }) => <th className="px-2 py-1 text-left font-semibold">{children}</th>,
  td: ({ children }) => <td className="px-2 py-1">{children}</td>,
};

const REMARK_PLUGINS = [remarkGfm, remarkSafeImages];
const PRETTY_JSON_CACHE_LIMIT = 500;
const prettyJsonCache = new Map<string, string>();

function prettyJson(text: string): string {
  const cached = prettyJsonCache.get(text);
  if (cached !== undefined) return cached;
  let formatted: string;
  try {
    formatted = JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    formatted = text;
  }
  if (prettyJsonCache.size >= PRETTY_JSON_CACHE_LIMIT) {
    const oldestKey = prettyJsonCache.keys().next().value;
    if (oldestKey !== undefined) prettyJsonCache.delete(oldestKey);
  }
  prettyJsonCache.set(text, formatted);
  return formatted;
}

const UserBubble = memo(function UserBubble({ content, attachments = [], appear = false }: { content: string; attachments?: AgentAttachmentView[]; appear?: boolean }) {
  return (
    <div className={`flex justify-end ${appear ? 'message-appear' : ''}`}>
      <div className="message-user max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md px-4 py-2.5 text-sm leading-relaxed [overflow-wrap:anywhere]">
        {attachments.length > 0 && (
          <div className={`flex flex-wrap items-start gap-2 ${content ? 'mb-2' : ''}`}>
            {attachments.map((attachment, index) => (attachment.type === 'image' ? (
              <ReservedChatImage
                key={index}
                src={attachment.url}
                alt={attachment.name}
                maxWidthClassName="max-w-[16rem]"
                maxWidth="16rem"
                maxHeight="12rem"
                className="rounded-xl ring-1 ring-white/30"
              />
            ) : (
              <div key={index} className="flex min-w-0 items-center gap-2 rounded-xl bg-white/20 px-3 py-2 text-xs text-white/90">
                <span className="font-medium">{attachment.name.split('.').pop()?.toUpperCase()}</span>
                <span className="max-w-[10rem] truncate opacity-80">{attachment.name}</span>
              </div>
            )))}
          </div>
        )}
        {content}
      </div>
    </div>
  );
});

const AssistantBubble = memo(function AssistantBubble({ content, copyable, appear = false }: { content: string; copyable: boolean; appear?: boolean }) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
    } catch {
      showToast(t('agent.copyFailed'), 'error');
    }
  };

  return (
    <div className={`flex flex-col items-start gap-1 ${appear ? 'message-appear' : ''}`}>
      <div className="w-full min-w-0 rounded-2xl rounded-bl-md border border-border-light bg-surface px-4 py-2.5 text-sm text-text-primary [overflow-wrap:anywhere]">
        <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MD_COMPONENTS}>{content}</ReactMarkdown>
      </div>
      {copyable && (
        <button
          type="button"
          onClick={() => void copy()}
          className="inline-flex min-h-8 items-center gap-1 rounded-lg px-2 text-xs text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary"
        >
          {copied ? <CheckIcon className="h-3.5 w-3.5" /> : <CopyIcon className="h-3.5 w-3.5" />}
          {copied ? t('agent.copied') : t('agent.copy')}
        </button>
      )}
    </div>
  );
});

const ToolRow = memo(function ToolRow({ call, appear }: { call: ToolCallView; appear: boolean }) {
  const { t } = useTranslation();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { name, arguments: args, result, state, error } = call;
  const stateLabel = state === 'running'
    ? t('agent.toolRunning')
    : state === 'ok' ? t('agent.toolOk') : state === 'error' ? t('agent.toolFailed') : t('agent.toolNoResult');
  // 只看 detailsOpen：外层工具组收起有 200ms 过渡，立刻卸载详情会让高度跳变
  const showBody = detailsOpen;
  const formattedArgs = useMemo(() => (showBody ? prettyJson(args) || '{}' : ''), [showBody, args]);
  const formattedResult = useMemo(
    () => (showBody ? (result !== null ? prettyJson(result) : error || stateLabel) : ''),
    [showBody, result, error, stateLabel],
  );
  return (
    <details
      className={`group min-w-0 rounded-lg border border-border-light bg-surface text-xs ${appear ? 'animate-fadeIn' : ''}`}
      data-agent-tool={name}
      onToggle={event => setDetailsOpen(event.currentTarget.open)}
    >
      <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 px-3 py-1.5 [&::-webkit-details-marker]:hidden">
        <span className={`h-2 w-2 shrink-0 rounded-full ${TOOL_DOT[state]}`} aria-hidden="true" />
        <span className="shrink-0 font-mono text-text-secondary">{name}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-text-muted">{args}</span>
        <span className="shrink-0 text-text-muted">{stateLabel}</span>
      </summary>
      {showBody && (
        <div className="space-y-2 border-t border-border-light px-3 py-2">
          <div>
            <p className="mb-1 text-text-muted">{t('agent.toolArguments')}</p>
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2/40 px-2 py-1.5 font-mono [overflow-wrap:anywhere]">{formattedArgs}</pre>
          </div>
          <div>
            <p className="mb-1 text-text-muted">{t('agent.toolResult')}</p>
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2/40 px-2 py-1.5 font-mono [overflow-wrap:anywhere]">
              {formattedResult}
            </pre>
          </div>
        </div>
      )}
    </details>
  );
});

/** 一组工具调用：默认折叠，标题显示数量、失败数和正在运行的工具；展开收起有过渡。 */
const ToolGroup = memo(function ToolGroup({ groupKey, calls, open, onToggle, appear }: {
  groupKey: string;
  calls: ToolCallView[];
  open: boolean;
  onToggle: (key: string) => void;
  /** 实时内容：出现时有入场动画 */
  appear: boolean;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  const running = calls.filter(call => call.state === 'running');
  const failed = calls.filter(call => call.state === 'error').length;
  const state: ToolState = running.length > 0
    ? 'running'
    : failed > 0 ? 'error' : calls.some(call => call.state === 'unknown') ? 'unknown' : 'ok';
  return (
    <div className={`min-w-0 rounded-xl border border-border-light bg-surface-2/40 text-xs ${appear ? 'message-appear' : ''}`} data-agent-tool-group="">
      <button
        type="button"
        onClick={() => onToggle(groupKey)}
        aria-expanded={open}
        aria-controls={bodyId}
        className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-xl px-3 py-1.5 text-left md:min-h-9"
      >
        <span className={`h-2 w-2 shrink-0 rounded-full ${TOOL_DOT[state]}`} aria-hidden="true" />
        <span className="shrink-0 font-medium text-text-secondary">{formatTemplate(t('agent.toolGroup'), { count: calls.length })}</span>
        {failed > 0 && <span className="shrink-0 text-danger">{formatTemplate(t('agent.toolGroupFailed'), { count: failed })}</span>}
        {running.length > 0 ? (
          // 读工具依次执行、结果在回合末一起返回，最后开始的就是正在执行的
          <span className="min-w-0 flex-1 truncate text-text-muted">
            {formatTemplate(t('agent.toolGroupRunning'), { name: running[running.length - 1].name })}
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate font-mono text-text-muted">{[...new Set(calls.map(call => call.name))].join(' · ')}</span>
        )}
        <ChevronDownIcon className={`h-3.5 w-3.5 shrink-0 text-text-muted transition-transform duration-200 ${open ? 'rotate-180' : ''}`} />
      </button>
      {/* 0fr 与 1fr 之间过渡，高度平滑展开收起；收起时 inert，键盘和读屏跳过里面的行 */}
      <div
        id={bodyId}
        inert={!open}
        className={`grid transition-[grid-template-rows] duration-200 ease-out ${open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
      >
        <div className="min-h-0 overflow-hidden">
          <div className="space-y-1.5 px-2 pb-2">
            {/* 组内只会追加，下标 key 让实时行在换成入库历史时原地保留 */}
            {calls.map((call, index) => <ToolRow key={index} call={call} appear={appear} />)}
          </div>
        </div>
      </div>
    </div>
  );
});

/** 压缩分隔线：说明从这里起较早的对话以摘要发给模型，展开可看摘要全文；最近一次压缩可以撤回。 */
const CompactionDivider = memo(function CompactionDivider({ summary, tokensBefore, messageId, onUndo, undoDisabled = false, appear = false }: {
  summary: string;
  tokensBefore: number;
  messageId?: number;
  onUndo?: (messageId: number) => void;
  undoDisabled?: boolean;
  appear?: boolean;
}) {
  const { t } = useTranslation();
  const valid = hasSummaryContent(summary);
  return (
    <details className={`group mx-auto w-full max-w-full text-xs text-text-muted ${appear ? 'message-appear' : ''}`}>
      <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 rounded-lg px-1 hover:text-text-secondary [&::-webkit-details-marker]:hidden">
        <span className="h-px flex-1 bg-border-light" aria-hidden="true" />
        <span className="shrink-0">
          {!valid
            ? t('agent.event.compactionInvalid')
            : tokensBefore > 0
            ? formatTemplate(t('agent.event.compaction'), { tokens: formatTokenCount(tokensBefore) })
            : t('agent.event.compactionShort')}
        </span>
        <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
        <span className="h-px flex-1 bg-border-light" aria-hidden="true" />
      </summary>
      <div className="mt-2 rounded-xl border border-border-light bg-surface-2 px-3 py-2 text-left">
        <p className="mb-1 font-medium text-text-secondary">
          {t(valid ? 'agent.event.compactionSummary' : 'agent.event.compactionInvalidHint')}
        </p>
        <p className="whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">{summary}</p>
        {onUndo && messageId !== undefined && (
          <button
            type="button"
            onClick={() => onUndo(messageId)}
            disabled={undoDisabled}
            className="soft-button soft-button-secondary mt-2 min-h-11 border-border-light bg-surface px-3 text-xs hover:bg-surface-3 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('agent.compaction.undo')}
          </button>
        )}
      </div>
    </details>
  );
});

/**
 * 计划里的进度是累计的，每轮小结都会重复前面的内容：只展开最新的一段，较早的折叠成一行。
 * 有了更新的小结后，原来展开的那段随之收起。
 */
const RoundSummaryNote = memo(function RoundSummaryNote({ progress, nextRound, latest }: RoundSummary & { latest: boolean }) {
  const { t } = useTranslation();
  return (
    <details
      open={latest}
      className="group rounded-xl border border-border-light bg-surface-2/60 px-3 py-1 text-xs leading-relaxed text-text-secondary [overflow-wrap:anywhere]"
      data-round-summary=""
    >
      <summary className="flex min-h-9 cursor-pointer list-none items-center gap-1 font-medium text-text-primary [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 flex-1">{t('agent.roundSummary')}</span>
        <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-text-muted transition-transform group-open:rotate-180" aria-hidden="true" />
      </summary>
      <div className="pb-1.5">
        {progress && <p className="whitespace-pre-wrap"><span className="font-medium">{t('agent.plan.progress')}：</span>{progress}</p>}
        {nextRound && <p className="mt-1 whitespace-pre-wrap"><span className="font-medium">{t('agent.plan.nextRound')}：</span>{nextRound}</p>}
      </div>
    </details>
  );
});

const EventNote = memo(function EventNote({ event }: { event: Exclude<AgentEventPayload, { kind: 'compaction' | 'task_plan' }> }) {
  const { t } = useTranslation();
  const text = event.kind === 'interrupted'
    ? t('agent.event.interrupted')
    : event.kind === 'memory_undo'
      ? t('agent.memory.undoEvent')
    : event.kind === 'round_limit'
      ? formatTemplate(t('agent.event.roundLimit'), { rounds: event.rounds })
      : event.kind === 'proposal_decision'
        ? formatTemplate(t('agent.event.proposalDecision'), {
          applied: event.items.filter(item => item.state === 'applied').length,
          rejected: event.items.filter(item => item.state === 'rejected').length,
          skipped: event.items.filter(item => item.state === 'stale' || item.state === 'failed').length,
        })
        : formatTemplate(t('agent.event.error'), { message: event.message });
  return (
    <p
      className={`mx-auto max-w-full rounded-xl border px-3 py-2 text-center text-xs [overflow-wrap:anywhere] ${
        event.kind === 'error' ? 'border-danger/30 text-danger' : 'border-border-light text-text-muted'
      }`}
      role={event.kind === 'error' ? 'alert' : undefined}
    >
      {text}
    </p>
  );
});

interface Props {
  messages: AgentMessageView[];
  live: LiveTurn | null;
  emptyState: React.ReactNode;
  /** 会话正在运行，提案暂时不能批准 */
  proposalBusy?: boolean;
  /** 本轮在服务端后台运行，历史里的最后一轮还没结束 */
  runningOnServer?: boolean;
  onProposalDecided?: (continueNext: boolean) => void;
  onUndoCompaction?: (messageId: number) => void;
}

/** 消息流。贴近底部时新内容自动滚到底；主人往上翻时不打扰。 */
export default function AgentMessageList({ messages, live, emptyState, proposalBusy = false, runningOnServer = false, onProposalDecided, onUndoCompaction }: Props) {
  const { t } = useTranslation();
  const history = useMemo(() => {
    const counts = new Map<string, number>();
    const blocks = groupAgentDisplayItems(buildAgentDisplayItems(messages, { lastRoundOpen: runningOnServer }), counts);
    const latestSummary = blocks.findLast(block => block.kind === 'item' && block.item.kind === 'round_summary');
    return {
      blocks,
      counts,
      latestSummaryKey: latestSummary?.kind === 'item' ? latestSummary.item.key : null,
      latestCompactionId: messages.findLast(message => message.event?.kind === 'compaction')?.id ?? null,
    };
  }, [messages, runningOnServer]);
  const liveBlocks = useMemo(
    () => (live ? groupLiveSegments(live.segments, new Map(history.counts)) : []),
    [live, history],
  );
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(() => new Set());
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const hadLiveRef = useRef(false);

  useEffect(() => {
    const element = scrollRef.current;
    // 刚发出一条消息时总是回到底部，哪怕之前往上翻过
    if (live && !hadLiveRef.current) stickToBottomRef.current = true;
    hadLiveRef.current = live !== null;
    if (element && stickToBottomRef.current) element.scrollTop = element.scrollHeight;
  }, [history, live]);

  const handleScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    stickToBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
  };

  const toggleGroup = useCallback((key: string) => setOpenGroups(prev => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    return next;
  }), []);

  const renderGroup = (block: ToolGroupBlock, appear: boolean) => (
    <ToolGroup key={block.key} groupKey={block.key} calls={block.calls} open={openGroups.has(block.key)} onToggle={toggleGroup} appear={appear} />
  );
  const renderItem = (item: Exclude<DisplayItem, { kind: 'tool' }>) => {
    if (item.kind === 'user') return <UserBubble key={item.key} content={item.content} attachments={item.attachments} />;
    if (item.kind === 'assistant') return <AssistantBubble key={item.key} content={item.content} copyable />;
    if (item.kind === 'event') {
      if (item.event.kind === 'task_plan') return null;
      return item.event.kind === 'compaction'
        ? (
          <CompactionDivider
            key={item.key}
            summary={item.event.summary}
            tokensBefore={item.event.tokens_before}
            messageId={item.messageId}
            onUndo={onUndoCompaction && item.messageId === history.latestCompactionId ? onUndoCompaction : undefined}
            undoDisabled={proposalBusy}
          />
        )
        : <EventNote key={item.key} event={item.event} />;
    }
    if (item.kind === 'memory') return <AgentMemoryNote key={item.key} note={item.note} undone={item.undone} disabled={proposalBusy} />;
    if (item.kind === 'round_summary') {
      return <RoundSummaryNote key={item.key} progress={item.progress} nextRound={item.nextRound} latest={item.key === history.latestSummaryKey} />;
    }
    return <ProposalCard key={item.key} proposalId={item.proposalId} busy={proposalBusy} onDecided={onProposalDecided} />;
  };

  // 历史与实时内容放在同一个数组里：一轮结束换成入库历史时，同 key 的工具组原地保留，不闪也不收起
  const rows = history.blocks.map(block => (block.kind === 'tools' ? renderGroup(block, false) : renderItem(block.item)));
  if (live) {
    rows.push(<UserBubble key="live-user" content={live.userContent} attachments={live.userAttachments} appear />);
    for (const block of liveBlocks) {
      if (block.kind === 'tools') rows.push(renderGroup(block, true));
      else if (block.kind === 'text') rows.push(<AssistantBubble key={block.key} content={block.text} copyable={false} appear />);
      else if (block.kind === 'compaction') {
        rows.push(block.running
          ? (
            <p key={block.key} className="message-appear text-center text-xs text-text-muted" role="status">
              <span className="motion-safe:animate-pulse">{t('agent.event.compacting')}</span>
            </p>
          )
          : <CompactionDivider key={block.key} summary={block.summary} tokensBefore={block.tokensBefore} appear />);
      } else rows.push(<p key={block.key} className="message-appear text-center text-xs text-text-muted">{block.text}</p>);
    }
    const last = liveBlocks[liveBlocks.length - 1];
    // 回合之间模型还在想、没有任何输出时也要有反馈；正文在流式输出或工具在跑时不需要
    const thinking = !live.error && (
      !last || last.kind === 'note' || (last.kind === 'compaction' && !last.running)
      || (last.kind === 'tools' && last.calls.every(call => call.state !== 'running'))
    );
    if (thinking) {
      rows.push(
        <p key="live-thinking" className="animate-fadeIn text-xs text-text-muted" role="status">
          <span className="motion-safe:animate-pulse">{t('agent.thinking')}</span>
        </p>,
      );
    }
    if (live.error) {
      rows.push(
        <p key="live-error" className="message-appear rounded-xl border border-danger/30 px-3 py-2 text-xs text-danger [overflow-wrap:anywhere]" role="alert">
          {live.error}
        </p>,
      );
    }
  }

  const isEmpty = history.blocks.length === 0 && !live;

  return (
    <div ref={scrollRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
      {isEmpty ? emptyState : (
        <div className="mx-auto flex max-w-3xl flex-col gap-3 px-3 py-4 lg:px-6" aria-live="polite">
          {rows}
        </div>
      )}
    </div>
  );
}
