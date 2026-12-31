import { NextRequest } from 'next/server';
import { runChat } from '@/lib/chat-engine';
import { getDb } from '@/lib/db';
import { loadSettings, recordClientTimezone } from '@/lib/settings';
import { ChatTimeContext } from '@/lib/chat-time';
import { chatBodySchema, formatZodFieldErrors, validateChatAttachmentTotals } from '@/lib/schemas';
import { PROXY_MAX_BODY_BYTES, readJsonValue } from '@/lib/request-json';
import { publicErrorMessage } from '@/lib/public-error';
import { structuredLog } from '@/lib/structured-log';
import { getLlmRequestModel } from '@/lib/upstream-error';

const EXTRACTING_SIGNAL = JSON.stringify({ status: 'extracting' });
const STREAM_CLOSE_DELAY_MS = 100;
const UNKNOWN_ERROR_LABEL = 'Unknown error';

export async function POST(request: NextRequest) {
  // 经 11 MiB 限流读取：请求超过 proxyClientMaxBodySize 或被 proxy 截断时明确返回 413，
  // 不把半截 JSON 误报为 400 Invalid JSON body。
  const rawBody = await readJsonValue(request, PROXY_MAX_BODY_BYTES);
  if (!rawBody.ok) {
    const errorBody = rawBody.response;
    if (errorBody.status === 413) return errorBody;
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), { status: 400 });
  }
  const parsedBody = rawBody.value;

  const parsed = chatBodySchema.safeParse(parsedBody);
  if (!parsed.success) {
    return new Response(
      JSON.stringify({ error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const {
    conversation_id,
    content,
    regenerate_assistant_id,
    insert_assistant_after_user_id,
    skip_user_insert,
    attachments,
    client_now_iso,
    client_timezone,
    client_utc_offset_minutes,
    web_search,
    behavior_pill,
    speaker_character_id,
    max_turns,
  } = parsed.data;

  if (!regenerate_assistant_id && !skip_user_insert && !content && (!attachments || attachments.length === 0)) {
    return new Response(JSON.stringify({ error: 'Missing conversation_id or content' }), { status: 400 });
  }

  const attachmentLimitError = validateChatAttachmentTotals(attachments);
  if (attachmentLimitError) {
    return new Response(
      JSON.stringify({ error: attachmentLimitError.error }),
      { status: attachmentLimitError.status, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const db = getDb();
  const settings = loadSettings();
  // 记录浏览器时区：后台任务（记忆提取 / 画像更新）没有客户端上下文，
  // 靠这个值把消息时间戳渲染成用户本地时间。仅在变化时写库。
  recordClientTimezone(client_timezone, settings.client_timezone);
  const timeContext: ChatTimeContext = {
    clientNowIso: client_now_iso,
    timeZone: client_timezone,
    utcOffsetMinutes: typeof client_utc_offset_minutes === 'number' ? client_utc_offset_minutes : undefined,
  };

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      // 用 closed 标志保证 controller 只被关一次
      // 并且所有 enqueue 都在 try/catch 中兜底，避免异步回调在流已关闭后抛 ERR_INVALID_STATE
      let closed = false;
      const safeClose = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // 已被底层关闭（如客户端 abort），忽略
        }
      };
      const send = (event: string, data: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${data}\n\n`));
        } catch {
          // 流已关闭（客户端断开或 abort），标记为 closed 防止后续再写
          closed = true;
        }
      };

      // 客户端断开 / abort 时立刻标记关闭，避免后续 onChunk/onDone 异步回调继续 enqueue
      const onAbort = () => {
        closed = true;
      };
      request.signal.addEventListener('abort', onAbort);

      const logReplyFailed = (error: unknown) => {
        // 客户端主动停止不算回复失败
        if (request.signal.aborted) return;
        let characterId: string | undefined;
        try {
          const row = db.prepare('SELECT character_id FROM conversations WHERE id = ?').get(conversation_id) as { character_id: string } | undefined;
          characterId = row?.character_id;
        } catch {
          // 诊断字段查不到时仍要记录失败并下发错误
        }
        structuredLog('error', 'chat.reply_failed', {
          conversationId: conversation_id,
          characterId,
          model: getLlmRequestModel(error) ?? settings.model,
          providerId: settings.active_provider_id || undefined,
        }, error);
      };

      try {
        const options = regenerate_assistant_id
          ? { regenerateAssistantId: regenerate_assistant_id, skipUserInsert: true, signal: request.signal }
          : skip_user_insert
            ? {
                skipUserInsert: true,
                ...(insert_assistant_after_user_id
                  ? { insertAssistantAfterUserId: insert_assistant_after_user_id }
                  : {}),
                signal: request.signal,
              }
            : attachments && attachments.length > 0
              ? { attachments, signal: request.signal }
              : { signal: request.signal };

        await runChat(conversation_id, content, settings, {
          onSpeaker: (speaker) => send('speaker', JSON.stringify(speaker)),
          onChunk: (text) => send('chunk', JSON.stringify({ text })),
          onUsage: (usage) => send('usage', JSON.stringify(usage)),
          onSearch: (event) => send('search', JSON.stringify(event.status === 'failed'
            ? { status: 'failed', message: publicErrorMessage(event.error, UNKNOWN_ERROR_LABEL) }
            : event)),
          onTurnDone: (turn) => send('turn_done', JSON.stringify({
            message_id: turn.message_id,
            speaker_character_id: turn.speaker_character_id,
            token_count: turn.tokenCount,
          })),
          onDone: (_fullText, tokenCount, suggestions, suggestionStatus) => {
            send('done', JSON.stringify({
              token_count: tokenCount,
              suggestions,
              ...(suggestionStatus ? { suggestion_status: suggestionStatus } : {}),
            }));
            if (suggestions) {
              structuredLog('info', 'chat.reply_suggestions.delivery', {
                conversationId: conversation_id, messageId: suggestions.messageId,
                status: closed ? 'disconnected' : 'enqueued',
              });
            }
          },
          onMemory: () => send('memory', EXTRACTING_SIGNAL),
          onError: (error) => {
            // 上游 LLM 错误在 api-client 抛出前已过 sanitizeUpstreamError 脱敏，
            // 用户需要看到（如 401 invalid key）才能修配置，普通 Error 透传；
            // DB / 系统级异常收口为固定文案，避免 SQL 与本地路径直通客户端。
            logReplyFailed(error);
            send('error', JSON.stringify({ message: publicErrorMessage(error, UNKNOWN_ERROR_LABEL) }));
            safeClose();
          },
        // 联网要先在设置里开启；客户端残留的开关状态不能绕过它。
        }, {
          ...options,
          timeContext,
          ...(web_search && settings.web_search.enabled ? { webSearch: true } : {}),
          ...(behavior_pill ? { behaviorPill: behavior_pill } : {}),
          ...(speaker_character_id ? { speakerCharacterId: speaker_character_id } : {}),
          ...(max_turns !== undefined ? { maxTurns: max_turns } : {}),
        });

        setTimeout(() => safeClose(), STREAM_CLOSE_DELAY_MS);
      } catch (err) {
        // 同 onError：已脱敏上游错误透传（用户修配置需要），系统级异常收口
        logReplyFailed(err);
        send('error', JSON.stringify({ message: publicErrorMessage(err, UNKNOWN_ERROR_LABEL) }));
        safeClose();
      } finally {
        request.signal.removeEventListener('abort', onAbort);
      }
    },
    cancel() {
      // 客户端主动断开（abort/关闭标签页），ReadableStream 会调用 cancel
      // 不需要做额外事情：send/safeClose 会在 closed 标志下自动变成 no-op
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}
