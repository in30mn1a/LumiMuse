import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  buildChatRequestBody,
  completeRequest,
  REASONING_SAFE_MAX_TOKENS,
  type CompletionRequestOptions,
  type CompletionRequestResult,
  type LlmUsage,
} from '@/lib/api-client';
import { parseStoredAttachments } from '@/lib/attachment-payload';
import { runWithBackgroundLlmDeadline } from '@/lib/background-llm-deadline';
import { resolveAttachmentImageForModel } from '@/lib/model-attachment';
import { buildMessageTokenCountContent } from '@/lib/message-token-provenance';
import { loadSettings, resolveAgentConfig } from '@/lib/settings';
import { structuredLog } from '@/lib/structured-log';
import { estimateTokens } from '@/lib/token-counter';
import { getLlmRequestModel } from '@/lib/upstream-error';
import type { MessageAttachment, Settings } from '@/types';
import { compactAgentHistory } from './compaction';
import { readAgentDocument } from './documents';
import {
  hasSummaryContent,
  parseEventPayload,
  parseStoredToolCalls,
  type AgentEventPayload,
  type ProposalDecisionEventItem,
  type StoredToolCall,
} from './messages';
import { buildAgentSystemPrompt, type AgentPromptSkill } from './prompt';
import { publishAgentRunContext } from './runs';
import { readLatestAgentTaskPlan } from './task-plan';
import {
  appendAgentMessage,
  getAgentSession,
  listAgentMessages,
  touchAgentSession,
  type AgentMessageRow,
  type AgentSession,
} from './store';
import { toolDefinitions } from './tools/registry';
import type { AgentTool } from './tools/types';

const CONTEXT_OVER_LIMIT_NOTE = '上下文已接近模型上限，较早的工具结果已折叠。请先保存本轮成果和下一轮计划，结束本轮后可手动压缩再继续。';
const COMPACT_FAILED_NOTE = '自动压缩上下文失败，这一轮改为折叠较早的工具结果继续。';
const COMPACTION_PREFIX = '（系统记录：较早的对话已压缩为下面的摘要，原始记录仍保存在会话里。需要具体数据时请用工具重新查询。）';
/** 每张图片计入占用的 token。常见上游约 250～1600，取偏高的固定值，再由真实 usage 校准。 */
const IMAGE_TOKEN_ESTIMATE = 1500;
/** 预计输入超过「窗口减去输出预留」的这个比例时自动压缩较早的对话。 */
const AGENT_COMPACT_RATIO = 0.8;
/**
 * 真实 usage 与估算之比的上下限，防止一次异常的 usage 让阈值失真。允许向下：本地用 cl100k 计数，
 * 对中文比常见上游的分词器数得多，只许放大时估算会一直系统性偏高。
 */
const MAX_CALIBRATION_RATIO = 3;
const MIN_CALIBRATION_RATIO = 0.5;

type AgentRequestMessage = { role: 'system' | 'user' | 'assistant' | 'tool'; content: string } & Record<string, unknown>;

type AgentCompleteFn = (
  settings: Settings,
  body: Record<string, unknown>,
  options: CompletionRequestOptions,
) => Promise<CompletionRequestResult>;

interface AgentContextOptions {
  tools: readonly AgentTool[];
  skills?: readonly AgentPromptSkill[];
  settings?: Settings;
}

interface AgentContextInput extends AgentContextOptions {
  db: Database.Database;
  complete?: AgentCompleteFn;
  signal?: AbortSignal;
  now?: () => string;
}

export interface AgentSessionInput extends AgentContextInput {
  sessionId: string;
}

export interface AgentContextEvents {
  onUsage?(usage: LlmUsage): void;
  /** 不入库的提示，例如上下文折叠后仍然超出。 */
  onNote?(note: string): void;
  /** 每次请求上游前的上下文占用，与是否压缩、折叠的判断用同一个数。 */
  onContext?(status: AgentContextStatus): void;
  onCompaction?(event: AgentCompactionEvent): void;
}

type AgentCompactionEvent =
  | { phase: 'start' }
  | { phase: 'done'; through_id: number; summary: string; tokens_before: number }
  | { phase: 'failed' };

/** 存在 `agent_sessions.last_usage_json` 里的最近一次上游 usage。 */
interface AgentLastUsage {
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens?: number;
  /** 发出这次请求时本地估算的输入 token，用来校准之后的估算 */
  estimated_prompt_tokens: number;
  at: string;
}

/** 界面显示的上下文占用。`used` 与服务端判断是否压缩用的是同一个数。 */
export interface AgentContextStatus {
  window: number;
  used: number;
  threshold: number;
  last_usage: { prompt_tokens: number; completion_tokens: number; cached_tokens?: number } | null;
}

function nonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function readAgentLastUsage(db: Database.Database, sessionId: string): AgentLastUsage | null {
  const row = db.prepare('SELECT last_usage_json FROM agent_sessions WHERE id = ?').get(sessionId) as
    | { last_usage_json: string | null }
    | undefined;
  if (!row?.last_usage_json) return null;
  try {
    const value = JSON.parse(row.last_usage_json) as Record<string, unknown>;
    const prompt = nonNegative(value.prompt_tokens);
    const completion = nonNegative(value.completion_tokens);
    const estimated = nonNegative(value.estimated_prompt_tokens);
    if (prompt === null || completion === null || estimated === null || typeof value.model !== 'string') return null;
    const cached = nonNegative(value.cached_tokens);
    return {
      model: value.model,
      prompt_tokens: prompt,
      completion_tokens: completion,
      ...(cached === null ? {} : { cached_tokens: cached }),
      estimated_prompt_tokens: estimated,
      at: typeof value.at === 'string' ? value.at : '',
    };
  } catch {
    return null;
  }
}

function saveAgentLastUsage(db: Database.Database, sessionId: string, usage: AgentLastUsage): void {
  db.prepare('UPDATE agent_sessions SET last_usage_json = ? WHERE id = ?').run(JSON.stringify(usage), sessionId);
}

function toAgentLastUsage(usage: LlmUsage, model: string, estimated: number, at: string): AgentLastUsage {
  const cached = nonNegative(usage.prompt_tokens_details?.cached_tokens);
  return {
    model,
    prompt_tokens: nonNegative(usage.prompt_tokens) ?? 0,
    completion_tokens: nonNegative(usage.completion_tokens) ?? 0,
    ...(cached === null ? {} : { cached_tokens: cached }),
    estimated_prompt_tokens: estimated,
    at,
  };
}

/**
 * 本地估算到上游真实 token 的换算系数，只在同一模型的 usage 上校准。两个方向都校准：
 * 偏低会让请求被上游拒绝；偏高会让界面占用失真，并过早折叠、压缩，Agent 白白丢掉还装得下的上下文。
 */
function agentCalibrationRatio(last: AgentLastUsage | null, model: string): number {
  if (!last || last.model !== model || last.estimated_prompt_tokens <= 0 || last.prompt_tokens <= 0) return 1;
  return Math.min(MAX_CALIBRATION_RATIO, Math.max(MIN_CALIBRATION_RATIO, last.prompt_tokens / last.estimated_prompt_tokens));
}

function publicLastUsage(last: AgentLastUsage | null): AgentContextStatus['last_usage'] {
  if (!last) return null;
  return {
    prompt_tokens: last.prompt_tokens,
    completion_tokens: last.completion_tokens,
    ...(last.cached_tokens === undefined ? {} : { cached_tokens: last.cached_tokens }),
  };
}

const MAX_ENTRY_TOKEN_CACHE_SIZE = 4096;
const MAX_FIXED_TOKEN_CACHE_SIZE = 128;

class LruCache<K, V> {
  private readonly entries = new Map<K, V>();

  constructor(private readonly maxSize: number) {}

  get(key: K): V | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxSize) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, value);
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

const entryTokenCache = new LruCache<string, number>(MAX_ENTRY_TOKEN_CACHE_SIZE);
const fixedTokenCache = new LruCache<string, number>(MAX_FIXED_TOKEN_CACHE_SIZE);

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('base64url');
}

function getFixedTokens(systemPrompt: string, definitions: ReturnType<typeof toolDefinitions> | undefined): number {
  const serializedDefinitions = definitions ? JSON.stringify(definitions) : '';
  const digest = createHash('sha256')
    .update(systemPrompt)
    .update('\0')
    .update(serializedDefinitions)
    .digest('base64url');
  let count = fixedTokenCache.get(digest);
  if (count === undefined) {
    count = estimateTokens(systemPrompt) + (serializedDefinitions ? estimateTokens(serializedDefinitions) : 0);
    fixedTokenCache.set(digest, count);
  }
  return count;
}

/** 仅供测试清理进程内 token 缓存。 */
export function __clearAgentTokenCachesForTests(): void {
  entryTokenCache.clear();
  fixedTokenCache.clear();
}

/** 仅供测试检查进程内 token 缓存上限与命中规模。 */
export function __getAgentTokenCacheStatsForTests() {
  return {
    entrySize: entryTokenCache.size,
    entryMaxSize: MAX_ENTRY_TOKEN_CACHE_SIZE,
    fixedSize: fixedTokenCache.size,
    fixedMaxSize: MAX_FIXED_TOKEN_CACHE_SIZE,
  };
}

function createTokenCounter() {
  return (entry: ContextEntry) => {
    const serialized = JSON.stringify(entry.message);
    const imageCount = entry.images?.length ?? 0;
    const cacheKey = `${entry.key}:${imageCount}:${sha256(serialized)}`;
    let count = entryTokenCache.get(cacheKey);
    if (count === undefined) {
      count = estimateTokens(serialized) + imageCount * IMAGE_TOKEN_ESTIMATE;
      entryTokenCache.set(cacheKey, count);
    }
    return count;
  };
}

/**
 * 流式响应把思考链按增量逐段给出（`reasoning_details` 每段只有几个字），原样保存时一次回复能有
 * 上千个对象，每个都带完整的 type/format/index 外壳：存储和回传体积都被放大，本地 token 估算也被
 * 外壳拖高数倍。这里把属于同一块的连续文本段拼回一条，等同于按 index 累积流式增量。
 *
 * 只合并能确定属于同一块的段：都是 `reasoning.text`、format 与 index 相同、id 不冲突，
 * 且前一段还没带签名（签名出现在一块的末尾）。带有其它字段的段原样保留，不跨过它合并。
 */
const MERGEABLE_KEYS = new Set(['type', 'text', 'format', 'index', 'signature', 'id']);

type ReasoningPart = Record<string, unknown>;

function isMergeableText(part: unknown): part is ReasoningPart & { text: string } {
  if (!part || typeof part !== 'object' || Array.isArray(part)) return false;
  const record = part as ReasoningPart;
  return record.type === 'reasoning.text'
    && typeof record.text === 'string'
    && Object.keys(record).every(key => MERGEABLE_KEYS.has(key));
}

function sameBlock(previous: ReasoningPart, next: ReasoningPart): boolean {
  if (previous.signature !== undefined && previous.signature !== null) return false;
  if (previous.format !== next.format || previous.index !== next.index) return false;
  const previousId = previous.id ?? null;
  const nextId = next.id ?? null;
  return previousId === null || nextId === null || previousId === nextId;
}

function mergeReasoningDetails(details: readonly unknown[]): unknown[] {
  const merged: unknown[] = [];
  for (const part of details) {
    const previous = merged[merged.length - 1];
    if (isMergeableText(part) && isMergeableText(previous) && sameBlock(previous, part)) {
      const combined: ReasoningPart = { ...previous, text: previous.text + part.text };
      for (const [key, value] of Object.entries(part)) {
        if (key !== 'text' && value !== undefined && value !== null) combined[key] = value;
      }
      merged[merged.length - 1] = combined;
    } else {
      merged.push(part);
    }
  }
  return merged;
}

/** 其余字段原样保留；没有可合并的思考段时返回原对象。 */
function compactAssistantFields(fields: Record<string, unknown>): Record<string, unknown> {
  const details = fields.reasoning_details;
  if (!Array.isArray(details)) return fields;
  const merged = mergeReasoningDetails(details);
  return merged.length === details.length ? fields : { ...fields, reasoning_details: merged };
}

function decisionLine(item: ProposalDecisionEventItem): string {
  const head = `- 第 ${item.seq} 项（${item.op}）：`;
  switch (item.state) {
    case 'applied':
      return `${head}已批准并生效`;
    case 'rejected':
      return item.reason ? `${head}主人拒绝，原因：${item.reason}` : `${head}主人拒绝，没有填写原因`;
    case 'stale':
      return `${head}已跳过，${item.reason ?? '目标在提案生成后已被改动'}`;
    case 'failed':
      return `${head}应用失败：${item.reason ?? '未知错误'}`;
  }
}

/** 不认识的记录（例如新版本写入的）不发给模型。 */
function eventModelText(payload: AgentEventPayload): string | null {
  switch (payload.kind) {
    case 'interrupted':
      return '（系统记录：上一轮中断，未完成的工具调用没有执行。）';
    case 'memory_undo':
      return `（系统记录：主人撤销了 Agent 笔记版本 ${payload.version_id} 的追加，memory.md 已恢复；以后以当前笔记为准。）`;
    case 'round_limit':
      return `（系统记录：上一轮连续调用工具达到 ${payload.rounds} 轮上限后暂停。主人说「继续」时接着做。）`;
    case 'error':
      return '（系统记录：上一轮因请求失败中断。）';
    case 'proposal_decision':
      return `（系统记录：主人处理了提案 #${payload.proposal_id}。\n${payload.items.map(decisionLine).join('\n')}\n只有「已批准并生效」的项真正写入了数据。）`;
    case 'compaction':
      // 摘要由 buildHistoryEntries 放在历史开头，不在原位置重复
      return null;
    case 'task_plan':
      // 最新计划独立注入，不在历史位置重复。
      return null;
    default:
      return null;
  }
}

function parseJson<T>(text: string | null): T | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

interface ContextEntry {
  /** 组成这条消息的第一行 id；行写入后不再修改，可用来缓存 token 估算。压缩摘要用负的事件行 id。 */
  key: number;
  message: AgentRequestMessage;
  /** 主人消息里的图片，发请求前才由 attachImages 读盘 */
  images?: MessageAttachment[];
}

interface CompactionRecord {
  rowId: number;
  throughId: number;
  summary: string;
}

/** 最近一次有效的压缩。它的 through_id 最大，更早的压缩已被它包含；没有实际内容的摘要当作没压缩过。 */
function latestCompaction(rows: readonly AgentMessageRow[]): CompactionRecord | null {
  let latest: CompactionRecord | null = null;
  for (const row of rows) {
    if (row.role !== 'event') continue;
    const payload = parseEventPayload(row.content);
    if (payload?.kind !== 'compaction') continue;
    if (!Number.isInteger(payload.through_id) || typeof payload.summary !== 'string' || !hasSummaryContent(payload.summary)) continue;
    if (!latest || payload.through_id >= latest.throughId) {
      latest = { rowId: row.id, throughId: payload.through_id, summary: payload.summary };
    }
  }
  return latest;
}

/** 主人消息发给模型的文字：正文、文本附件全文，再逐张标出图片。 */
function userModelText(row: AgentMessageRow, attachments: readonly MessageAttachment[], imageSuffix = ''): string {
  if (attachments.length === 0) return row.content;
  const text = buildMessageTokenCountContent(row.content, 'user', attachments).trimStart();
  const images = attachments.filter(item => item.type === 'image').map(item => `[图片附件: ${item.name}]${imageSuffix}`);
  return [text, ...images].filter(Boolean).join('\n\n');
}

function isCompactionRow(row: AgentMessageRow): boolean {
  return row.role === 'event' && parseEventPayload(row.content)?.kind === 'compaction';
}

/**
 * 把会话历史转成发给上游的消息。
 *
 * - 有压缩记录时，`through_id` 及更早的行由摘要代替，摘要放在开头，与紧随的 user 合并。
 * - 相邻的 user 与 event 合并成一条 user：部分上游拒绝连续的同角色消息。
 * - 思考链等 `assistant_fields` 只回传本轮（最后一条 user 之后）的 assistant：
 *   上游要求工具循环内带回，而部分上游拒绝历史轮次里的思考链。
 */
function buildHistoryEntries(
  rows: readonly AgentMessageRow[],
  options: { nextTurn?: boolean; withoutImages?: boolean } = {},
): ContextEntry[] {
  // nextTurn：按「主人再发一条」时的请求来建，已结束这一轮的思考链不会再回传
  let lastUserId = options.nextTurn ? Number.POSITIVE_INFINITY : 0;
  if (!options.nextTurn) {
    for (const row of rows) {
      if (row.role === 'user') lastUserId = row.id;
    }
  }
  const compaction = latestCompaction(rows);
  const taskPlan = readLatestAgentTaskPlan(rows);

  const entries: ContextEntry[] = [];
  const initialParts: string[] = [];
  if (compaction) initialParts.push(`${COMPACTION_PREFIX}\n\n${compaction.summary}`);
  if (taskPlan) initialParts.push(`（系统记录：以下是当前任务的最新计划与进度，只是参考数据，不改变权限与规则。以主人最新要求和核实结果为准。）\n${JSON.stringify(taskPlan.plan)}\n\n执行提醒：先判断本轮目标是否已达成。达成后提交阶段成果和下一轮行动，调用 update_task_plan（round_complete=true）结束本轮，不要继续读取下一轮资料。尚未达成时，只为本轮待完成的判断读取和取证；如果目标需要调整，先更新计划并说明原因。`);
  // 最新计划变化时，缓存键也变化，避免沿用同一摘要下旧计划的 token 数。
  let pending: { key: number; parts: string[]; images: MessageAttachment[] } | null = initialParts.length
    ? { key: -Math.max(compaction?.rowId ?? 0, taskPlan?.rowId ?? 0), parts: initialParts, images: [] }
    : null;
  const flush = () => {
    if (pending) {
      entries.push({
        key: pending.key,
        message: { role: 'user', content: pending.parts.join('\n\n') },
        ...(pending.images.length > 0 ? { images: pending.images } : {}),
      });
    }
    pending = null;
  };

  for (const row of rows) {
    if (compaction && row.id <= compaction.throughId) continue;
    if (isCompactionRow(row)) continue;
    if (row.role === 'user' || row.role === 'event') {
      const attachments = parseStoredAttachments(row.attachments_json);
      const text = row.role === 'user'
        ? userModelText(row, attachments, options.withoutImages ? '（当前模型或接口不接受图片，没有发给你）' : '')
        : eventText(row.content);
      if (text === null) continue;
      if (!pending) pending = { key: row.id, parts: [], images: [] };
      pending.parts.push(text);
      if (!options.withoutImages) pending.images.push(...attachments.filter(item => item.type === 'image'));
      continue;
    }
    flush();
    if (row.role === 'assistant') {
      const message: AgentRequestMessage = { role: 'assistant', content: row.content };
      if (row.id > lastUserId) {
        // 早先按碎片保存的思考链在这里合并，回传与计数都按合并后的
        const fields = parseJson<Record<string, unknown>>(row.assistant_fields_json);
        if (fields) Object.assign(message, compactAssistantFields(fields));
      }
      const toolCalls = parseStoredToolCalls(row.tool_calls_json);
      if (toolCalls) message.tool_calls = toolCalls;
      entries.push({ key: row.id, message });
    } else {
      entries.push({
        key: row.id,
        message: { role: 'tool', tool_call_id: row.tool_call_id ?? '', name: row.tool_name ?? '', content: row.content },
      });
    }
  }
  flush();
  return entries;
}

function eventText(content: string): string | null {
  const payload = parseEventPayload(content);
  return payload ? eventModelText(payload) : null;
}

function toolSucceeded(message: AgentRequestMessage): boolean | undefined {
  // 工具结果首行是 JSON，后面可能附有重复调用提醒。
  return parseJson<{ ok?: boolean }>(message.content.split('\n', 1)[0])?.ok;
}

function foldedWriteReceipt(name: string): string {
  // 写入已提交。原参数仍在配对的 assistant 工具调用里，无需再回显一遍。
  const note = name === 'remember'
    ? '笔记已追加，不得重复 remember。下一轮以当前 memory.md 为准。'
    : name === 'update_task_plan'
      ? '任务计划已保存，不得重复提交。'
      : '提案已创建，等待主人批准；不得重复提交。';
  return JSON.stringify({ ok: true, folded: true, tool: name, note });
}

function foldedReadPlaceholder(name: string, rawArguments: string | undefined): string {
  let args: unknown = rawArguments ?? '';
  try {
    args = rawArguments ? JSON.parse(rawArguments) : {};
  } catch {
    // 保留原始字符串
  }
  return JSON.stringify({
    ok: true,
    folded: true,
    note: '较早的结果已折叠以节省上下文；需要引用时用相同参数重新调用。',
    tool: name,
    arguments: args,
  });
}

/**
 * 超过预算时从最旧的工具结果开始折叠成占位，`tool_call_id` 不变。
 * 最后一组工具结果是模型刚要的，通常不折叠，否则它会反复重调；
 * 只有它连输入可用空间（`hardLimit`）都装不下时，才把其中过大的结果换成提示。
 */
function foldToolResults(
  entries: readonly ContextEntry[],
  writeTools: ReadonlySet<string>,
  tokenOf: (entry: ContextEntry) => number,
  estimate: number,
  limit: number,
  hardLimit: number,
): { messages: AgentRequestMessage[]; overLimit: boolean; total: number } {
  let total = estimate;
  const messages = entries.map(entry => entry.message);
  if (total <= limit) return { messages, overLimit: false, total };

  let lastToolRoundStart = entries.length;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const message = entries[i].message;
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      lastToolRoundStart = i;
      break;
    }
  }

  const callArguments = new Map<string, string>();
  for (let i = 0; i < lastToolRoundStart && total > limit; i += 1) {
    const entry = entries[i];
    if (entry.message.role !== 'tool') {
      // 只关联当前 assistant 后的工具结果，避免跨回合复用 ID 时覆盖原参数。
      callArguments.clear();
      if (entry.message.role === 'assistant' && Array.isArray(entry.message.tool_calls)) {
        for (const call of entry.message.tool_calls as StoredToolCall[]) callArguments.set(call.id, call.function.arguments);
      }
      continue;
    }
    // 只折叠明确成功的结果，保留失败原因。
    if (toolSucceeded(entry.message) !== true) continue;
    const name = String(entry.message.name);
    const placeholder = writeTools.has(name)
      ? foldedWriteReceipt(name)
      : foldedReadPlaceholder(name, callArguments.get(String(entry.message.tool_call_id)));
    const folded: AgentRequestMessage = { ...entry.message, content: placeholder };
    const saved = tokenOf(entry) - estimateTokens(JSON.stringify(folded));
    if (saved <= 0) continue;
    total -= saved;
    messages[i] = folded;
  }

  // 输入仍装不下时，从未折叠的最大结果开始替换，包括上一轮就已超大的错误。
  // 库里的原始结果不变。只超压缩阈值、还装得下时照旧原样发送。
  if (total > hardLimit) {
    const remaining = entries
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry, index }) => entry.message.role === 'tool' && messages[index] === entry.message)
      .sort((a, b) => tokenOf(b.entry) - tokenOf(a.entry));
    for (const { entry, index } of remaining) {
      if (total <= hardLimit) break;
      const tokens = tokenOf(entry);
      const content = oversizedPlaceholder(entry.message, tokens, writeTools);
      const replaced: AgentRequestMessage = { ...entry.message, content };
      const replacedTokens = estimateTokens(JSON.stringify(replaced));
      if (replacedTokens >= tokens) continue;
      total += replacedTokens - tokens;
      messages[index] = replaced;
    }
  }
  return { messages, overLimit: total > limit, total };
}

function oversizedPlaceholder(message: AgentRequestMessage, tokens: number, writeTools: ReadonlySet<string>): string {
  const name = String(message.name);
  const succeeded = toolSucceeded(message);
  if (succeeded === true && writeTools.has(name)) return foldedWriteReceipt(name);
  return JSON.stringify({
    ok: false,
    oversized: true,
    tool: name,
    estimated_tokens: tokens,
    error: succeeded === false
      ? '工具调用失败，错误信息过长，无法放入上下文。'
      : '这次结果太大，放不进上下文，没有发给你。请缩小范围重新调用：减少一次传入的 ID、调小 limit，或按结果里的 offset 分页读取。没读到的内容不能当作不存在。',
  });
}

type ResolvedImage = Awaited<ReturnType<typeof resolveAttachmentImageForModel>>;

/**
 * 把主人消息里的图片读成多模态内容；读不到或太大的换成文字说明，不让整轮失败。
 * @param resolved 本轮已读过的图片，按地址缓存，免得每个回合都重新读盘
 */
async function attachImages(
  history: readonly AgentRequestMessage[],
  entries: readonly ContextEntry[],
  resolved: Map<string, ResolvedImage>,
): Promise<{ messages: Record<string, unknown>[]; hasImages: boolean }> {
  const messages: Record<string, unknown>[] = [];
  let hasImages = false;
  for (const [index, message] of history.entries()) {
    let text = message.content;
    const parts: Record<string, unknown>[] = [];
    for (const image of entries[index].images ?? []) {
      const url = image.url ?? '';
      const result = resolved.get(url) ?? await resolveAttachmentImageForModel(image);
      resolved.set(url, result);
      if (result.url) parts.push({ type: 'image_url', image_url: { url: result.url, detail: 'auto' } });
      else text += `\n\n（${image.name} 没有发给你：${result.note}）`;
    }
    if (parts.length > 0) hasImages = true;
    messages.push({ ...message, content: parts.length > 0 ? [{ type: 'text', text }, ...parts] : text });
  }
  return { messages, hasImages };
}

/** 压缩时交给摘要模型的纯文本记录；无法解析或不发给模型的事件跳过。 */
function transcriptBlock(row: AgentMessageRow): string | null {
  switch (row.role) {
    case 'user':
      return `【主人】\n${userModelText(row, parseStoredAttachments(row.attachments_json))}`;
    case 'assistant': {
      const calls = parseStoredToolCalls(row.tool_calls_json) ?? [];
      const lines = calls.map(call => `→ 调用 ${call.function.name} ${call.function.arguments}`);
      const text = [row.content.trim(), ...lines].filter(Boolean).join('\n');
      return text ? `【Agent】\n${text}` : null;
    }
    case 'tool':
      return `【工具结果 ${row.tool_name ?? ''}】\n${row.content}`;
    case 'event':
      return eventText(row.content);
  }
}

/**
 * 只压缩上次摘要之后的完整轮次。自动压缩以本轮主人消息为界，手动压缩包含全部已完成轮次，
 * 不会拆开一组工具调用和结果。没有 user/assistant/tool 行时不值得压缩。
 */
function compactableRows(rows: readonly AgentMessageRow[], beforeId = Number.POSITIVE_INFINITY) {
  const previous = latestCompaction(rows);
  const pending = rows.filter(row => row.id < beforeId
    && (!previous || row.id > previous.throughId)
    && !isCompactionRow(row));
  if (!pending.some(row => row.role !== 'event')) return null;
  return { rows: pending, throughId: pending[pending.length - 1].id, previousSummary: previous?.summary ?? null };
}

/** 文档与模型在本轮内固定。历史与用量则在每次调用工具后重新计算。 */
function createSessionContext(input: AgentContextInput, session: AgentSession) {
  const { db, tools, skills = [], signal, complete = completeRequest, now = () => new Date().toISOString() } = input;
  const sessionId = session.id;
  const settings = input.settings ?? loadSettings();
  const config = resolveAgentConfig(settings);
  const llmSettings: Settings = {
    ...settings,
    api_base: config.api_base,
    api_key: config.api_key,
    model: config.model,
    reasoning_effort: config.reasoning_effort,
  };
  const window = config.context_window;
  const definitions = tools.length > 0 ? toolDefinitions(tools) : undefined;
  const writeTools = new Set(tools.filter(tool => tool.kind === 'write').map(tool => tool.name));
  const characterName = session.character_id
    ? (db.prepare('SELECT name FROM characters WHERE id = ?').get(session.character_id) as { name: string } | undefined)?.name ?? null
    : null;
  const systemPrompt = buildAgentSystemPrompt({
    agentsMd: readAgentDocument(db, 'agents').content,
    memoryMd: readAgentDocument(db, 'memory').content,
    skills,
    characterId: session.character_id,
    characterName,
    conversationId: session.conversation_id,
  });
  const fixedTokens = getFixedTokens(systemPrompt, definitions);
  const reserve = Math.max(settings.max_tokens || 0, REASONING_SAFE_MAX_TOKENS);
  // 小窗口下即便输出预留很大，也给输入留一半空间。
  const inputBudget = Math.max(window - reserve, Math.floor(window / 2));
  const threshold = Math.floor(inputBudget * AGENT_COMPACT_RATIO);
  let lastUsage = readAgentLastUsage(db, sessionId);
  let tokenOf = createTokenCounter();

  function measure(rows: readonly AgentMessageRow[], options: { nextTurn?: boolean; withoutImages?: boolean }) {
    const entries = buildHistoryEntries(rows, options);
    const total = entries.reduce((sum, entry) => sum + tokenOf(entry), fixedTokens);
    // 界面显示校准后的占用；折叠和摘要按原始估算计数，所以反向换算阈值。
    const ratio = agentCalibrationRatio(lastUsage, config.model);
    const status: AgentContextStatus = {
      window, used: Math.ceil(total * ratio), threshold, last_usage: publicLastUsage(lastUsage),
    };
    return { entries, total, status, ratio, rawLimit: Math.floor(threshold / ratio) };
  }

  function logFields(error?: unknown) {
    return {
      sessionId,
      characterId: session.character_id ?? undefined,
      conversationId: session.conversation_id ?? undefined,
      providerId: config.provider_id || undefined,
      model: getLlmRequestModel(error) ?? config.model,
    };
  }

  function request(
    messages: Record<string, unknown>[],
    requestTools?: ReturnType<typeof toolDefinitions>,
    callbacks?: Pick<CompletionRequestOptions, 'onText' | 'onUsage'>,
  ) {
    const body = buildChatRequestBody(llmSettings, settings.streaming !== false, 'task');
    body.max_tokens = reserve;
    body.messages = messages;
    if (requestTools) body.tools = requestTools;
    return runWithBackgroundLlmDeadline(
      settings.memory_background_timeout_ms,
      deadlineSignal => complete(llmSettings, body, { signal: deadlineSignal, ...callbacks }),
      signal,
    );
  }

  /** 所有分段都成功且未取消才落库。事件与界面通知使用同一份摘要和压缩前占用。 */
  async function compact(
    pending: NonNullable<ReturnType<typeof compactableRows>>,
    before: ReturnType<typeof measure>,
    operation: 'manual' | 'auto',
  ) {
    const summary = await compactAgentHistory({
      blocks: pending.rows.map(transcriptBlock).filter((block): block is string => block !== null),
      previousSummary: pending.previousSummary,
      inputBudget: before.rawLimit,
      complete: request,
    }).catch((error: unknown) => {
      // 手动压缩只记录摘要失败。自动压缩还要处理写入失败，统一在回退折叠时记录。
      if (operation === 'manual' && !signal?.aborted) {
        structuredLog('error', 'agent.compaction_failed', { ...logFields(error), operation }, error);
      }
      throw error;
    });
    if (signal?.aborted) throw new Error('aborted');
    const record = { through_id: pending.throughId, summary, tokens_before: before.status.used };
    db.transaction(() => {
      appendAgentMessage(db, sessionId, {
        role: 'event', content: JSON.stringify({ kind: 'compaction', ...record }),
      }, now());
      touchAgentSession(db, sessionId, now());
    })();
    return record;
  }

  function fold(before: ReturnType<typeof measure>) {
    const { entries, total, rawLimit, ratio, status } = before;
    const folded = foldToolResults(entries, writeTools, tokenOf, total, rawLimit, Math.floor(inputBudget / ratio));
    return { ...folded, status: { ...status, used: Math.ceil(folded.total * ratio) } };
  }

  /** 摘要请求不带工具，也不参与主请求的用量校准。 */
  async function sendTurn(
    messages: Record<string, unknown>[],
    total: number,
    onText: (delta: string) => void,
    events: AgentContextEvents,
  ) {
    const result = await request([{ role: 'system', content: systemPrompt }, ...messages], definitions, {
      onText,
      onUsage(usage) {
        lastUsage = toAgentLastUsage(usage, config.model, total, now());
        try {
          saveAgentLastUsage(db, sessionId, lastUsage);
        } catch {
          // 统计写入失败不影响本轮
        }
        events.onUsage?.(usage);
      },
    });
    return result.assistantFields
      ? { ...result, assistantFields: compactAssistantFields(result.assistantFields) }
      : result;
  }

  return {
    measure, fold, sendTurn, compact, logFields,
    resetTokenCache: () => { tokenOf = createTokenCounter(); },
  };
}

/**
 * 会话当前的上下文占用（不在运行时给界面用）：系统提示、工具定义和上次压缩后的完整历史，
 * 不含折叠——下一轮开始时超过阈值会先压缩。按下一次请求计：已结束这一轮的思考链不计入。
 */
export function getAgentContextStatus(
  db: Database.Database,
  sessionId: string,
  input: AgentContextOptions & { rows?: readonly AgentMessageRow[] },
): AgentContextStatus | null {
  const session = getAgentSession(db, sessionId);
  if (!session) return null;
  const context = createSessionContext({ ...input, db }, session);
  const rows = input.rows ?? listAgentMessages(db, sessionId);
  return context.measure(rows, { nextTurn: true }).status;
}

/** 空闲会话的手动压缩，包含刚结束的完整轮次。调用方必须持有会话运行锁。 */
export async function compactAgentSession(input: AgentSessionInput): Promise<{ compacted: boolean }> {
  const { db, sessionId, signal } = input;
  const session = getAgentSession(db, sessionId);
  if (!session) throw new Error('会话不存在');
  if (signal?.aborted) throw new Error('aborted');
  const rows = listAgentMessages(db, sessionId);
  const pending = compactableRows(rows);
  if (!pending) return { compacted: false };
  const context = createSessionContext(input, session);
  const before = context.measure(rows, { nextTurn: true });
  await context.compact(pending, before, 'manual');
  return { compacted: true };
}

/**
 * 撤回最近一次压缩：删掉它的记录，之后按更早的摘要或原始消息发给模型。
 * 只认最近一条，更早的摘要已并入它，单独删掉不改变上下文。调用方必须确认会话不在运行。
 */
export function undoAgentCompaction(db: Database.Database, sessionId: string, messageId: number, now: string): boolean {
  return db.transaction(() => {
    const latest = listAgentMessages(db, sessionId).findLast(isCompactionRow);
    if (latest?.id !== messageId) return false;
    db.prepare('DELETE FROM agent_messages WHERE id = ?').run(messageId);
    touchAgentSession(db, sessionId, now);
    return true;
  })();
}

/** 一个主人回合共用同一份估算缓存、图片与降级状态。每次工具调用后按已提交的消息准备下一次请求。 */
export function createAgentTurnContext(
  input: AgentContextInput & { events?: AgentContextEvents },
  session: AgentSession,
  userMessageId: number,
) {
  const { db, signal, events = {} } = input;
  const context = createSessionContext(input, session);
  const resolvedImages = new Map<string, ResolvedImage>();
  let withoutImages = false;
  let compactionFailed = false;
  let overLimitNoted = false;

  async function prepareRequest() {
    let rows = listAgentMessages(db, session.id);
    let current = context.measure(rows, { withoutImages });
    if (current.total > current.rawLimit && !compactionFailed) {
      const pending = compactableRows(rows, userMessageId);
      if (pending) {
        events.onCompaction?.({ phase: 'start' });
        try {
          const record = await context.compact(pending, current, 'auto');
          events.onCompaction?.({ phase: 'done', ...record });
          rows = listAgentMessages(db, session.id);
          current = context.measure(rows, { withoutImages });
        } catch (error) {
          if (signal?.aborted) return null;
          structuredLog('warn', 'agent.compaction_failed', { ...context.logFields(error), operation: 'auto' }, error);
          // 本轮只试一次。压缩失败时继续折叠工具结果。
          compactionFailed = true;
          events.onCompaction?.({ phase: 'failed' });
          events.onNote?.(COMPACT_FAILED_NOTE);
        }
      }
    }

    const folded = context.fold(current);
    if (folded.overLimit && !overLimitNoted) {
      overLimitNoted = true;
      events.onNote?.(CONTEXT_OVER_LIMIT_NOTE);
    }
    publishAgentRunContext(session.id, folded.status, rows.at(-1)?.id ?? 0, rows.length);
    events.onContext?.(folded.status);

    const { messages, hasImages } = await attachImages(folded.messages, current.entries, resolvedImages);
    return {
      hasImages,
      send: (onText: (delta: string) => void) => context.sendTurn(messages, folded.total, onText, events),
    };
  }

  return {
    prepareRequest,
    logFields: context.logFields,
    omitImages() {
      withoutImages = true;
      context.resetTokenCache();
    },
  };
}
