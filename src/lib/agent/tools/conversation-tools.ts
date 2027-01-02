import type Database from 'better-sqlite3';
import { z } from 'zod';
import { buildChainMessageScope, resolveConversationChain } from '@/lib/conversation-chain';
import { MEMORY_PROCESSED_SQL } from '@/lib/memory-extraction-scope';
import { zonedDayRangeToUtc, zonedMinuteRangeToUtc } from '@/lib/chat-time';
import { escapeLikePattern, parseDateRange } from '@/lib/message-search';
import { formatAmbiguousIdError, resolveIdPrefix, resolveRequiredId } from '@/lib/agent/id-prefix';
import { parseMessageMetadata } from '@/lib/messages';
import {
  collectUniqueGeneratedImageItems,
  normalizeGeneratedImageVersions,
  sanitizeGeneratedImages,
} from '@/lib/generated-image-assets';
import { defineReadTool } from './types';
import {
  errorMessage,
  pageFromOverfetch,
  pagingShape,
  parseJsonColumn,
  runReadTool,
  sqlPlaceholders,
  uniqueIds,
} from './shared';

/** 单段对话沿用消息路由的 `created_at, seq` 顺序；链式子对话按链内 seq。末尾补 id 保证稳定。 */
const PLAIN_ORDER = ['created_at', 'seq', 'id'] as const;
const CHAIN_ORDER = ['seq', 'created_at', 'id'] as const;

export interface ConversationMessageScope {
  sql: string;
  params: Array<string | number>;
  orderColumns: readonly string[];
  /** 父链损坏时退回只读本对话的消息，并把原因告诉模型 */
  chainError?: string;
}

/** 对话的消息可见范围：子对话会沿 parent 链带上继承的父对话消息，与聊天界面看到的一致。 */
export function conversationMessageScope(db: Database.Database, conversationId: string): ConversationMessageScope {
  try {
    const chain = resolveConversationChain(db, conversationId);
    const scope = buildChainMessageScope(chain);
    return { sql: scope.sql, params: scope.params, orderColumns: chain.length > 1 ? CHAIN_ORDER : PLAIN_ORDER };
  } catch (error) {
    return {
      sql: 'conversation_id = ?',
      params: [conversationId],
      orderColumns: PLAIN_ORDER,
      chainError: errorMessage(error),
    };
  }
}

export function orderSql(columns: readonly string[], direction: 'ASC' | 'DESC'): string {
  return columns.map(column => `${column} ${direction}`).join(', ');
}

export const MESSAGE_VIEW_COLUMNS_SQL = `
  id, conversation_id, role, content, created_at, seq, metadata,
  (${MEMORY_PROCESSED_SQL}) AS memory_processed
`;

export interface MessageView {
  id: string;
  /** 消息物理所属的对话；读取子对话时，继承来的消息显示父对话 ID */
  conversation_id: string;
  role: string;
  content: string;
  created_at: string;
  seq: number;
  is_summary: boolean;
  memory_processed: boolean;
}

export function toMessageView(row: Record<string, unknown>): MessageView {
  const metadata = parseJsonColumn(row.metadata);
  const isSummary = Boolean(metadata && typeof metadata === 'object' && (metadata as Record<string, unknown>).isSummary === true);
  return {
    id: String(row.id),
    conversation_id: String(row.conversation_id),
    role: String(row.role),
    content: String(row.content),
    created_at: String(row.created_at),
    seq: Number(row.seq),
    is_summary: isSummary,
    memory_processed: Number(row.memory_processed) === 1,
  };
}

export const listConversationsTool = defineReadTool({
  name: 'list_conversations',
  description: '列出对话（最近更新的在前），可按角色过滤。own_message_count 只计本对话自己的消息，不含从父对话继承的。',
  schema: z.object({
    character_id: z.string().min(1).optional().describe('只看该角色的对话'),
    ...pagingShape,
  }),
  execute: (args, ctx) => runReadTool(ctx, () => {
    const where = args.character_id ? 'WHERE cv.character_id = ?' : '';
    const rows = ctx.db.prepare(`
      SELECT
        cv.id,
        cv.character_id,
        ch.name AS character_name,
        cv.title,
        cv.parent_id,
        cv.ignore_memory,
        cv.created_at,
        cv.updated_at,
        (SELECT COUNT(*) FROM messages msg WHERE msg.conversation_id = cv.id) AS own_message_count
      FROM conversations cv
      LEFT JOIN characters ch ON ch.id = cv.character_id
      ${where}
      ORDER BY cv.updated_at DESC, cv.created_at DESC, cv.id DESC
      LIMIT ? OFFSET ?
    `).all(...(args.character_id ? [args.character_id] : []), args.limit + 1, args.offset) as Record<string, unknown>[];
    const page = pageFromOverfetch(rows, args.limit, args.offset);
    return {
      ok: true,
      conversations: page.items.map(row => ({ ...row, ignore_memory: Number(row.ignore_memory) === 1 })),
      has_more: page.has_more,
      next_offset: page.next_offset,
    };
  }),
});

/** 按对话顺序取锚点消息前后各若干条（不含锚点本身），都按从早到晚排列。anchor 须带齐 scope.orderColumns 的列。 */
export function loadNeighborMessages(
  db: Database.Database,
  anchor: Record<string, unknown>,
  scope: ConversationMessageScope,
  before: number,
  after: number,
): { before: Record<string, unknown>[]; after: Record<string, unknown>[] } {
  const tupleSql = `(${scope.orderColumns.join(', ')})`;
  const tupleParams = scope.orderColumns.map(column => anchor[column] as string | number);
  const placeholders = sqlPlaceholders(tupleParams.length);
  const beforeRows = db.prepare(`
    SELECT ${MESSAGE_VIEW_COLUMNS_SQL} FROM messages
    WHERE ${scope.sql} AND ${tupleSql} < (${placeholders})
    ORDER BY ${orderSql(scope.orderColumns, 'DESC')}
    LIMIT ?
  `).all(...scope.params, ...tupleParams, before) as Record<string, unknown>[];
  const afterRows = db.prepare(`
    SELECT ${MESSAGE_VIEW_COLUMNS_SQL} FROM messages
    WHERE ${scope.sql} AND ${tupleSql} > (${placeholders})
    ORDER BY ${orderSql(scope.orderColumns, 'ASC')}
    LIMIT ?
  `).all(...scope.params, ...tupleParams, after) as Record<string, unknown>[];
  return { before: beforeRows.reverse(), after: afterRows };
}

const MAX_NEIGHBOR_MESSAGES = 25;
const VERSION_PREVIEW_LENGTH = 200;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function toSourceSummary(value: unknown): { title: string; url: string } {
  const record = isPlainRecord(value) ? value : {};
  return {
    title: typeof record.title === 'string' ? record.title : '',
    url: sanitizeImageUrl(record.url),
  };
}

/** 导入备份不校验 url；若是 data: URL，原样返回会把几十万字符 base64 灌进上下文。 */
function sanitizeImageUrl(url: unknown): string {
  if (typeof url !== 'string') return '';
  if (url.trim().toLowerCase().startsWith('data:')) {
    return `[inline data URL omitted, ${url.length} chars]`;
  }
  return url;
}

/**
 * 消息扩展元数据摘要：只取展示与诊断所需字段，绝不返回附件 base64/大文本 data 或旧版本全文。
 * 没有对应数据时省略该字段，全部为空时是干净的 {}。
 */
function summarizeMessageMetadata(rawMetadata: unknown): Record<string, unknown> {
  const meta = parseMessageMetadata(rawMetadata);
  const summary: Record<string, unknown> = {};

  if (Array.isArray(meta.versions) && meta.versions.length > 0) {
    const versions = meta.versions.map((item, index) => {
      const content = isPlainRecord(item) && typeof item.content === 'string' ? item.content : '';
      return { index, length: content.length, preview: content.slice(0, VERSION_PREVIEW_LENGTH) };
    });
    summary.version_count = versions.length;
    summary.active_version = typeof meta.activeVersion === 'number' ? meta.activeVersion : null;
    summary.versions = versions;
  }

  if (Array.isArray(meta.attachments) && meta.attachments.length > 0) {
    summary.attachments = meta.attachments
      .filter(isPlainRecord)
      .map(item => {
        const dataLength = typeof item.data === 'string' ? item.data.length : undefined;
        return {
          type: typeof item.type === 'string' ? item.type : '',
          name: typeof item.name === 'string' ? item.name : '',
          mime_type: typeof item.mimeType === 'string' ? item.mimeType : '',
          ...(typeof item.url === 'string' && item.url ? { url: sanitizeImageUrl(item.url) } : {}),
          ...(dataLength !== undefined && item.type === 'text' ? { text_length: dataLength } : {}),
        };
      });
  }

  const generatedImages = sanitizeGeneratedImages(meta.generatedImages);
  if (generatedImages.length > 0) {
    summary.generated_images = generatedImages.map(image => ({
      id: image.id,
      url: image.url !== undefined ? sanitizeImageUrl(image.url) : null,
      prompt: image.prompt,
      status: image.status ?? null,
      version_count: normalizeGeneratedImageVersions(image).length,
      active_version: typeof image.activeVersion === 'number' ? image.activeVersion : null,
    }));
  }

  if (typeof meta.inlineImagePrompt === 'string' && meta.inlineImagePrompt) {
    summary.inline_image_prompt = meta.inlineImagePrompt;
  }

  if (isPlainRecord(meta.web_search)) {
    const webSearch = meta.web_search;
    summary.web_search = {
      queries: Array.isArray(webSearch.queries) ? webSearch.queries.filter(q => typeof q === 'string') : [],
      summary: typeof webSearch.summary === 'string' ? webSearch.summary : '',
      sources: Array.isArray(webSearch.sources) ? webSearch.sources.map(toSourceSummary) : [],
      searched_at: typeof webSearch.searched_at === 'string' ? webSearch.searched_at : '',
    };
  }

  if (Array.isArray(meta.web_search_sources)) {
    summary.web_search_sources = meta.web_search_sources.map(toSourceSummary);
  }

  return summary;
}

function toMessageViewWithOptionalMetadata(row: Record<string, unknown>, includeMetadata: boolean) {
  const view = toMessageView(row);
  return includeMetadata ? { ...view, metadata_summary: summarizeMessageMetadata(row.metadata) } : view;
}

export const readMessagesTool = defineReadTool({
  name: 'read_messages',
  description: '读取一个对话的消息，正文完整。子对话会包含从父对话继承的消息。两种用法：传 conversation_id 按对话顺序（从最早开始）分页，返回 total，想看最新消息时可用 total 计算 offset；传 around_message_id 读这条消息及其前后文（适合接在 search_messages 的命中之后），返回的 anchor_offset 是它在对话里的位置，可接着用 offset 翻页。include_metadata=true 时额外返回 metadata_summary（历史版本摘要、附件信息不含原始内容、生图列表、内联生图提示词、联网搜索资料）。',
  schema: z.object({
    conversation_id: z.string().min(1).optional().describe('对话 ID；传了 around_message_id 时可省略'),
    around_message_id: z.string().min(1).optional().describe('以这条消息为中心读取，此时忽略 limit 和 offset'),
    before: z.number().int().min(0).max(MAX_NEIGHBOR_MESSAGES).default(3).describe('around_message_id 之前带几条，默认 3'),
    after: z.number().int().min(0).max(MAX_NEIGHBOR_MESSAGES).default(3).describe('around_message_id 之后带几条，默认 3'),
    include_metadata: z.boolean().optional().describe('是否附带 metadata_summary 扩展元数据摘要（版本/附件/生图/联网搜索）；默认 false'),
    ...pagingShape,
  }),
  execute: (args, ctx) => runReadTool(ctx, () => {
    let anchorId: string | null = null;
    if (args.around_message_id) {
      const resolved = resolveRequiredId(
        ctx.db,
        { kind: 'messages' },
        args.around_message_id,
        '消息 ID',
        `消息不存在：${args.around_message_id}`,
      );
      if (!resolved.ok) return resolved;
      anchorId = resolved.id;
    }
    const anchor = anchorId
      ? ctx.db.prepare(`SELECT ${MESSAGE_VIEW_COLUMNS_SQL} FROM messages WHERE id = ?`).get(anchorId) as Record<string, unknown> | undefined
      : undefined;
    if (anchorId && !anchor) return { ok: false, error: `消息不存在：${anchorId}` };

    let conversationId: string | null = anchor ? String(anchor.conversation_id) : null;
    if (args.conversation_id) {
      const resolved = resolveRequiredId(
        ctx.db,
        { kind: 'conversations' },
        args.conversation_id,
        '对话 ID',
        `对话不存在：${args.conversation_id}`,
      );
      if (!resolved.ok) return resolved;
      conversationId = resolved.id;
    }
    if (!conversationId) return { ok: false, error: '需要 conversation_id 或 around_message_id' };

    const conversation = ctx.db.prepare(`
      SELECT id, character_id, title, parent_id, parent_seq_end, ignore_memory, created_at, updated_at
      FROM conversations WHERE id = ?
    `).get(conversationId) as Record<string, unknown> | undefined;
    if (!conversation) return { ok: false, error: `对话不存在：${conversationId}` };

    const scope = conversationMessageScope(ctx.db, conversationId);
    const total = (ctx.db.prepare(`SELECT COUNT(*) AS count FROM messages WHERE ${scope.sql}`)
      .get(...scope.params) as { count: number }).count;
    const conversationView = { ...conversation, ignore_memory: Number(conversation.ignore_memory) === 1 };
    const chainError = scope.chainError
      ? { chain_error: `父对话链损坏，只返回本对话自己的消息：${scope.chainError}` }
      : {};

    if (anchor) {
      const tupleSql = `(${scope.orderColumns.join(', ')})`;
      const tupleParams = scope.orderColumns.map(column => anchor[column] as string | number);
      if (!ctx.db.prepare(`SELECT 1 FROM messages WHERE id = ? AND ${scope.sql}`).get(anchorId, ...scope.params)) {
        return { ok: false, error: `消息 ${anchorId} 不在对话 ${conversationId} 的可见范围内` };
      }
      const anchorOffset = (ctx.db.prepare(`
        SELECT COUNT(*) AS count FROM messages
        WHERE ${scope.sql} AND ${tupleSql} < (${sqlPlaceholders(tupleParams.length)})
      `).get(...scope.params, ...tupleParams) as { count: number }).count;
      const neighbors = loadNeighborMessages(ctx.db, anchor, scope, args.before, args.after);
      return {
        ok: true,
        conversation: conversationView,
        total,
        anchor_message_id: anchorId,
        anchor_offset: anchorOffset,
        messages: [
          ...neighbors.before.map(row => ({ ...toMessageViewWithOptionalMetadata(row, Boolean(args.include_metadata)), is_anchor: false })),
          { ...toMessageViewWithOptionalMetadata(anchor, Boolean(args.include_metadata)), is_anchor: true },
          ...neighbors.after.map(row => ({ ...toMessageViewWithOptionalMetadata(row, Boolean(args.include_metadata)), is_anchor: false })),
        ],
        ...chainError,
      };
    }

    const rows = ctx.db.prepare(`
      SELECT ${MESSAGE_VIEW_COLUMNS_SQL}
      FROM messages
      WHERE ${scope.sql}
      ORDER BY ${orderSql(scope.orderColumns, 'ASC')}
      LIMIT ? OFFSET ?
    `).all(...scope.params, args.limit + 1, args.offset) as Record<string, unknown>[];
    const page = pageFromOverfetch(rows, args.limit, args.offset);

    return {
      ok: true,
      conversation: conversationView,
      total,
      messages: page.items.map(row => toMessageViewWithOptionalMetadata(row, Boolean(args.include_metadata))),
      has_more: page.has_more,
      next_offset: page.next_offset,
      ...chainError,
    };
  }),
});

/** 不超过这个长度的消息直接给全文，片段省不了多少 */
const SNIPPET_MIN_CONTENT = 400;
const SNIPPET_BEFORE = 60;
const SNIPPET_AFTER = 140;

/** 每个关键词首次命中处前后各留一段，重叠的合并；没有关键词（按时间或来源列出）时取开头。 */
function snippetAround(content: string, terms: string[]): string {
  const lower = content.toLowerCase();
  // 极少数字符转小写后长度会变，那时下标对不上，只按原样匹配
  const haystack = lower.length === content.length ? lower : content;
  const ranges: Array<[number, number]> = [];
  for (const term of terms) {
    const index = haystack.indexOf(haystack === lower ? term.toLowerCase() : term);
    if (index === -1) continue;
    ranges.push([Math.max(0, index - SNIPPET_BEFORE), Math.min(content.length, index + term.length + SNIPPET_AFTER)]);
  }
  if (ranges.length === 0) ranges.push([0, Math.min(content.length, SNIPPET_BEFORE + SNIPPET_AFTER)]);
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  const body = merged.map(([start, end]) => content.slice(start, end)).join('…');
  return (merged[0][0] > 0 ? '…' : '') + body + (merged[merged.length - 1][1] < content.length ? '…' : '');
}

/** from / to：`YYYY-MM-DD` 取那一天的开头或结尾，`YYYY-MM-DD HH:MM` 取那一分钟的开头或结尾，都按主人的时区。 */
function parseTimeBound(input: string, edge: 'start' | 'end', timeZone: string | undefined): string | null {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?$/.exec(input.trim());
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const range = match[4] === undefined
    ? zonedDayRangeToUtc(year, month, day, timeZone)
    : zonedMinuteRangeToUtc(year, month, day, Number(match[4]), Number(match[5]), timeZone);
  return range ? range[edge === 'start' ? 0 : 1] : null;
}

const TIME_BOUND_FORMAT = '格式应为 YYYY-MM-DD 或 YYYY-MM-DD HH:MM（主人的时区）';
const SEARCH_FROM_SQL = `
  FROM messages m
  JOIN conversations c ON m.conversation_id = c.id
  JOIN characters ch   ON c.character_id = ch.id
`;
const TERM_SQL = `m.content LIKE ? ESCAPE '\\'`;

export const searchMessagesTool = defineReadTool({
  name: 'search_messages',
  description: '搜索聊天消息（只含用户和角色的发言）。关键词按子串匹配，须是原文里一字不差的片段，自己概括的说法搜不到；多个关键词用空格分隔，要求同一条消息同时包含全部关键词（不分先后）。整个 query 是日期（如 2026-03-30、3月30日）时返回主人时区那一天的消息。可用 character_id、conversation_id、memory_id、from/to 缩小范围，并可与关键词组合；给了 memory_id 或 from/to 时可以不传 query，按时间列出范围内的消息。核对或细化某条记忆的来源时优先传 memory_id，只在它现有的来源消息里找。长消息默认只返回命中处片段（content_truncated 为 true），要全文传 content: "full"，或用 read_messages 的 around_message_id 连前后文一起读。total 是命中总数；多个关键词零命中时 term_hits 给出每个词单独的命中数，据此换掉或去掉命中为 0 的词。',
  schema: z.object({
    query: z.string().trim().min(1).optional().describe('关键词（空格分隔表示同时包含）或日期'),
    character_id: z.string().min(1).optional().describe('只搜该角色的对话'),
    conversation_id: z.string().min(1).optional().describe('只搜该对话（含从父对话继承的消息）'),
    memory_id: z.string().min(1).optional().describe('只搜该记忆现有的来源消息'),
    from: z.string().trim().min(1).optional().describe('起始时间，YYYY-MM-DD 或 YYYY-MM-DD HH:MM，主人的时区，含当刻'),
    to: z.string().trim().min(1).optional().describe('结束时间，格式同 from；只写日期时含当天全天'),
    content: z.enum(['snippet', 'full']).default('snippet').describe('snippet：长消息只给命中处片段（默认）；full：完整正文'),
    ...pagingShape,
  }),
  execute: (args, ctx) => runReadTool(ctx, () => {
    const timeZone = ctx.settings.client_timezone || undefined;
    const conditions = [`m.role IN ('user', 'assistant')`];
    const params: Array<string | number> = [];
    let timeWindow = false;

    // 界面搜索把整串当一个短语；模型习惯用空格拼多个关键词，整串匹配必然落空，所以按空格拆开后 AND
    let terms = uniqueIds((args.query ?? '').split(/\s+/).filter(Boolean));
    const dateRange = args.query ? parseDateRange(args.query, timeZone) : null;
    if (dateRange) {
      conditions.push('m.created_at >= ? AND m.created_at <= ?');
      params.push(...dateRange);
      terms = [];
      timeWindow = true;
    }
    for (const [key, edge, operator] of [['from', 'start', '>='], ['to', 'end', '<=']] as const) {
      const value = args[key];
      if (!value) continue;
      const bound = parseTimeBound(value, edge, timeZone);
      if (!bound) return { ok: false, error: `${key} 无法识别：${value}。${TIME_BOUND_FORMAT}` };
      conditions.push(`m.created_at ${operator} ?`);
      params.push(bound);
      timeWindow = true;
    }

    if (args.character_id) {
      conditions.push('ch.id = ?');
      params.push(args.character_id);
    }
    if (args.conversation_id) {
      const resolved = resolveIdPrefix(ctx.db, { kind: 'conversations' }, args.conversation_id);
      if (resolved.status === 'ambiguous') return { ok: false, error: formatAmbiguousIdError('对话 ID', resolved) };
      const convId = resolved.status === 'not_found' ? args.conversation_id : resolved.id;
      const scope = conversationMessageScope(ctx.db, convId);
      conditions.push(`m.id IN (SELECT id FROM messages WHERE ${scope.sql})`);
      params.push(...scope.params);
    }

    let memoryScope: { memory_id: string; source_total: number } | null = null;
    if (args.memory_id) {
      const resolved = resolveRequiredId(
        ctx.db,
        { kind: 'memories' },
        args.memory_id,
        '记忆 ID',
        `记忆不存在：${args.memory_id}`,
      );
      if (!resolved.ok) return resolved;
      const memoryId = resolved.id;
      const memory = ctx.db.prepare('SELECT source_msg_ids FROM memories WHERE id = ?')
        .get(memoryId) as { source_msg_ids: string | null } | undefined;
      if (!memory) return { ok: false, error: `记忆不存在：${args.memory_id}` };
      const parsed = parseJsonColumn(memory.source_msg_ids);
      const sourceIds = uniqueIds(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []);
      memoryScope = { memory_id: memoryId, source_total: sourceIds.length };
      if (sourceIds.length === 0) {
        return {
          ok: true,
          results: [],
          total: 0,
          has_more: false,
          next_offset: null,
          memory_scope: memoryScope,
          note: '这条记忆没有记录来源消息，去掉 memory_id 改用 character_id 搜索。',
        };
      }
      conditions.push(`m.id IN (${sqlPlaceholders(sourceIds.length)})`);
      params.push(...sourceIds);
    }

    if (terms.length === 0 && !timeWindow && !memoryScope) {
      return { ok: false, error: '至少给出 query、from/to、memory_id 中的一个；要通读一个对话请用 read_messages' };
    }

    const likeParam = (term: string) => `%${escapeLikePattern(term)}%`;
    const countHits = (subset: string[]) => (ctx.db.prepare(`
      SELECT COUNT(*) AS count ${SEARCH_FROM_SQL}
      WHERE ${[...conditions, ...subset.map(() => TERM_SQL)].join(' AND ')}
    `).get(...params, ...subset.map(likeParam)) as { count: number }).count;

    const total = countHits(terms);
    // 关键词搜索先给最近的；限定了时间段或记忆来源时范围已经很小，按时间先后更便于对照
    const direction = timeWindow || memoryScope ? 'ASC' : 'DESC';
    const rows = total === 0 ? [] : ctx.db.prepare(`
      SELECT
        m.id AS message_id,
        c.id AS conversation_id,
        c.title AS conversation_title,
        ch.id AS character_id,
        ch.name AS character_name,
        m.role AS role,
        m.created_at AS created_at,
        m.content AS content
      ${SEARCH_FROM_SQL}
      WHERE ${[...conditions, ...terms.map(() => TERM_SQL)].join(' AND ')}
      ORDER BY m.created_at ${direction}, m.seq ${direction}, m.id ${direction}
      LIMIT ? OFFSET ?
    `).all(...params, ...terms.map(likeParam), args.limit, args.offset) as Array<Record<string, string>>;
    const hasMore = args.offset + rows.length < total;

    return {
      ok: true,
      results: rows.map(row => {
        const truncated = args.content === 'snippet' && row.content.length > SNIPPET_MIN_CONTENT;
        return {
          ...row,
          content: truncated ? snippetAround(row.content, terms) : row.content,
          content_length: row.content.length,
          content_truncated: truncated,
        };
      }),
      total,
      has_more: hasMore,
      next_offset: hasMore ? args.offset + args.limit : null,
      ...(memoryScope ? { memory_scope: memoryScope } : {}),
      ...(total === 0 && terms.length > 1
        ? { term_hits: terms.map(term => ({ term, hits: countHits([term]) })) }
        : {}),
    };
  }),
});

const SQLITE_UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

/** 消息 created_at 可能是 ISO 或 SQLite datetime('now')（UTC、无时区后缀），统一解析成毫秒。 */
function parseStoredTimestampMs(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = SQLITE_UTC_TIMESTAMP.test(trimmed) ? `${trimmed.replace(' ', 'T')}Z` : trimmed;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

interface GeneratedImageCandidateRow {
  messageId: string;
  createdAt: string;
  metadata: string;
  conversationId: string;
  conversationTitle: string;
  characterId: string;
  characterName: string;
  seq: number;
}

export const listGeneratedImagesTool = defineReadTool({
  name: 'list_generated_images',
  description: '检索历史生图记录与生图提示词（同一图片 URL 去重，含其历史版本与提示词）。可按角色、对话、提示词/对话标题关键词（大小写不敏感）、时间范围过滤并分页，最新的在前。只列已有图片文件记录，提示词还没出图的失败占位请到消息 metadata_summary 查看。',
  schema: z.object({
    character_id: z.string().min(1).optional().describe('只看该角色的生图'),
    conversation_id: z.string().min(1).optional().describe('只看该对话的生图（支持至少 8 位唯一前缀；按消息所属对话精确匹配，不含父对话继承）'),
    query: z.string().optional().describe('关键词，大小写不敏感子串匹配生图提示词 prompt 或对话标题'),
    from: z.string().trim().min(1).optional().describe('起始时间，YYYY-MM-DD 或 YYYY-MM-DD HH:MM，主人的时区，含当刻'),
    to: z.string().trim().min(1).optional().describe('结束时间，格式同 from；只写日期时含当天全天'),
    ...pagingShape,
  }),
  execute: (args, ctx) => runReadTool(ctx, () => {
    const timeZone = ctx.settings?.client_timezone || undefined;
    const where = [
      `m.role = 'assistant'`,
      `m.metadata IS NOT NULL`,
      `m.metadata LIKE '%"generatedImages"%'`,
    ];
    const params: string[] = [];

    if (args.character_id) {
      where.push('c.character_id = ?');
      params.push(args.character_id);
    }

    if (args.conversation_id) {
      const resolved = resolveIdPrefix(ctx.db, { kind: 'conversations' }, args.conversation_id);
      if (resolved.status === 'ambiguous') return { ok: false, error: formatAmbiguousIdError('对话 ID', resolved) };
      if (resolved.status === 'not_found') return { ok: false, error: `对话不存在：${args.conversation_id}` };
      where.push('c.id = ?');
      params.push(resolved.id);
    }

    let fromMs: number | null = null;
    let toMs: number | null = null;
    if (args.from) {
      const bound = parseTimeBound(args.from, 'start', timeZone);
      if (!bound) return { ok: false, error: `from 无法识别：${args.from}。${TIME_BOUND_FORMAT}` };
      fromMs = Date.parse(bound);
    }
    if (args.to) {
      const bound = parseTimeBound(args.to, 'end', timeZone);
      if (!bound) return { ok: false, error: `to 无法识别：${args.to}。${TIME_BOUND_FORMAT}` };
      toMs = Date.parse(bound);
    }

    const rawRows = ctx.db.prepare(`
      SELECT
        m.id AS messageId,
        m.created_at AS createdAt,
        m.metadata AS metadata,
        c.id AS conversationId,
        c.title AS conversationTitle,
        c.character_id AS characterId,
        ch.name AS characterName,
        m.seq AS seq
      FROM messages m
      INNER JOIN conversations c ON c.id = m.conversation_id
      INNER JOIN characters ch ON ch.id = c.character_id
      WHERE ${where.join(' AND ')}
    `).all(...params) as GeneratedImageCandidateRow[];

    // created_at 混存 ISO 与 SQLite datetime('now')，不能按字符串排；统一解析成 UTC 毫秒后排序。
    // 无法解析时间的行排在最早一端（升序靠前），且不会被带时间范围的查询命中。
    const indexed = rawRows.map(row => ({ row, ms: parseStoredTimestampMs(row.createdAt) ?? Number.NEGATIVE_INFINITY }));
    const compareId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const ascending = [...indexed].sort((a, b) => (a.ms - b.ms) || (a.row.seq - b.row.seq) || compareId(a.row.messageId, b.row.messageId));

    const ownerByConversation = new Map<string, { characterId: string; characterName: string }>();
    for (const row of rawRows) {
      if (!ownerByConversation.has(row.conversationId)) {
        ownerByConversation.set(row.conversationId, { characterId: row.characterId, characterName: row.characterName });
      }
    }

    // collectUniqueGeneratedImageItems 对同一 URL 保留首次出现的引用：按时间升序喂入可拿到首发生成时的 prompt 与时间，
    // 再按解析后的毫秒倒序 + seq 倒序 + messageId 倒序输出，与图库一致且翻页稳定。
    const seqByMessageId = new Map<string, number>(rawRows.map(row => [row.messageId, Number(row.seq)]));
    const query = (args.query ?? '').trim().toLowerCase();
    const filtered = collectUniqueGeneratedImageItems(ascending.map(entry => entry.row))
      .map(item => ({ item, ms: parseStoredTimestampMs(item.createdAt), seq: seqByMessageId.get(item.messageId) ?? 0 }))
      .filter(({ item, ms }) => {
        if (query) {
          const promptMatch = item.prompt.toLowerCase().includes(query);
          const titleMatch = item.conversationTitle.toLowerCase().includes(query);
          if (!promptMatch && !titleMatch) return false;
        }
        if (fromMs !== null || toMs !== null) {
          if (ms === null) return false;
          if (fromMs !== null && ms < fromMs) return false;
          if (toMs !== null && ms > toMs) return false;
        }
        return true;
      })
      .sort((a, b) =>
        ((b.ms ?? Number.NEGATIVE_INFINITY) - (a.ms ?? Number.NEGATIVE_INFINITY))
        || (b.seq - a.seq)
        || compareId(b.item.messageId, a.item.messageId));

    const total = filtered.length;
    const items = filtered.slice(args.offset, args.offset + args.limit).map(entry => entry.item);
    const hasMore = args.offset + items.length < total;

    return {
      ok: true,
      total,
      images: items.map(item => {
        const owner = ownerByConversation.get(item.conversationId);
        return {
          url: sanitizeImageUrl(item.url),
          prompt: item.prompt,
          message_id: item.messageId,
          image_id: item.imageId,
          version_id: item.versionId,
          conversation_id: item.conversationId,
          conversation_title: item.conversationTitle,
          character_id: owner?.characterId ?? '',
          character_name: owner?.characterName ?? '',
          created_at: item.createdAt,
        };
      }),
      has_more: hasMore,
      next_offset: hasMore ? args.offset + args.limit : null,
    };
  }),
});
