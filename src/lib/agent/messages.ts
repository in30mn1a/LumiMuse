import { parseStoredAttachments } from '@/lib/attachment-payload';
import type { MessageAttachment } from '@/types';
import type { ProposalItemOp } from './proposals';
import type { AgentMessageRole, AgentMessageRow } from './store';
import type { AgentTaskPlan } from './task-plan';

/** 提案决定后每个被决定项的结果。 */
export interface ProposalDecisionEventItem {
  seq: number;
  op: ProposalItemOp;
  state: 'applied' | 'rejected' | 'stale' | 'failed';
  /** 主人的拒绝原因，或跳过、失败的说明 */
  reason?: string;
}

/** 存在 `event` 行 content 里的结构化记录；界面按 kind 本地化显示。 */
export type AgentEventPayload =
  | { kind: 'interrupted' }
  | { kind: 'round_limit'; rounds: number }
  | { kind: 'error'; message: string }
  | { kind: 'memory_undo'; version_id: number }
  | { kind: 'proposal_decision'; proposal_id: number; items: ProposalDecisionEventItem[] }
  | { kind: 'task_plan'; plan: AgentTaskPlan }
  /**
   * 自动压缩：`through_id` 及更早的消息由 `summary` 代替发给模型，数据库里的原始消息不变。
   * `tokens_before` 是压缩前的预计占用，只用于界面显示。
   */
  | { kind: 'compaction'; through_id: number; summary: string; tokens_before: number };

/** 存在 `tool_calls_json` 里、也原样发给上游的调用结构。 */
export interface StoredToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
  extra_content?: unknown;
}

/** 完整的思考块、没有闭合的思考块（到结尾为止）和落单的闭合标签。 */
const THINKING_MARKUP = /<(?:antml:)?think(?:ing)?\b[^>]*>[\s\S]*?(?:<\/(?:antml:)?think(?:ing)?>|$)|<\/(?:antml:)?think(?:ing)?>/gi;

/**
 * 压缩摘要去掉思考块后是否还有文字或数字。2026-11-30 实跑：模型的正文只有「䷀<thinking>」，
 * 被当成摘要存下后替换了整段历史，下一次请求又因此被上游拒绝，会话再也无法继续。
 */
export function hasSummaryContent(summary: string): boolean {
  return /[\p{L}\p{N}]/u.test(summary.replace(THINKING_MARKUP, ''));
}

export function parseEventPayload(content: string): AgentEventPayload | null {
  try {
    const value = JSON.parse(content) as { kind?: unknown };
    if (value && typeof value.kind === 'string') return value as AgentEventPayload;
  } catch {
    // 无法解析的记录当作不存在
  }
  return null;
}

export function parseStoredToolCalls(json: string | null): StoredToolCall[] | null {
  if (!json) return null;
  try {
    const value = JSON.parse(json) as unknown;
    return Array.isArray(value) && value.length > 0 ? value as StoredToolCall[] : null;
  } catch {
    return null;
  }
}

/** 文本全文只发给模型，不返回给界面。 */
export type AgentAttachmentView = Omit<MessageAttachment, 'data'>;

export function toAgentAttachmentView({ type, name, url, mimeType }: MessageAttachment): AgentAttachmentView {
  return { type, name, ...(url ? { url } : {}), mimeType };
}

/** 返回给界面的消息。不含思考链等上游回传字段。 */
export interface AgentMessageView {
  id: number;
  role: AgentMessageRole;
  content: string;
  tool_calls: { id: string; name: string; arguments: string }[] | null;
  tool_call_id: string | null;
  tool_name: string | null;
  /** 工具结果是否成功；非工具行或无法判断时为 null */
  tool_ok: boolean | null;
  event: AgentEventPayload | null;
  /** 主人消息的附件，没有时不带这个字段 */
  attachments?: AgentAttachmentView[];
  created_at: string;
}

/**
 * 工具行 content 的第一行是 `JSON.stringify(result)`（不含换行），之后可能附加重复提醒，
 * 所以只解析第一行。
 */
function parseToolOk(content: string): boolean | null {
  try {
    const value = JSON.parse(content.split('\n', 1)[0]) as { ok?: unknown };
    return typeof value?.ok === 'boolean' ? value.ok : null;
  } catch {
    return null;
  }
}

export function toAgentMessageView(row: AgentMessageRow): AgentMessageView {
  const event = row.role === 'event' ? parseEventPayload(row.content) : null;
  const attachments = parseStoredAttachments(row.attachments_json).map(toAgentAttachmentView);
  return {
    id: row.id,
    role: row.role,
    content: row.role === 'event' ? '' : row.content,
    tool_calls: parseStoredToolCalls(row.tool_calls_json)?.map(call => ({
      id: call.id,
      name: call.function.name,
      arguments: call.function.arguments,
    })) ?? null,
    tool_call_id: row.tool_call_id,
    tool_name: row.tool_name,
    tool_ok: row.role === 'tool' ? parseToolOk(row.content) : null,
    event,
    ...(attachments.length > 0 ? { attachments } : {}),
    created_at: row.created_at,
  };
}
