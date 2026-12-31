import { NextRequest, NextResponse } from 'next/server';
import { loadSettings } from '@/lib/settings';
import { formatZodFieldErrors, replySuggestionsRefreshBodySchema } from '@/lib/schemas';
import { publicErrorMessage } from '@/lib/public-error';
import { DEFAULT_MAX_JSON_BYTES, readTextWithLimit } from '@/lib/request-json';
import { BackgroundLlmTimeoutError } from '@/lib/background-llm-deadline';
import { structuredLog } from '@/lib/structured-log';
import { getLlmRequestModel } from '@/lib/upstream-error';
import {
  refreshConversationReplySuggestions,
  ReplySuggestionRefreshError,
} from '@/lib/reply-suggestions-refresh';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

  let rawBody: unknown = {};
  const raw = await readTextWithLimit(request, DEFAULT_MAX_JSON_BYTES);
  if (!raw.ok) {
    return raw.reason === 'too_large'
      ? NextResponse.json({ error: 'Request body too large' }, { status: 413 })
      : NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  if (raw.text.trim()) {
    try {
      rawBody = JSON.parse(raw.text);
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
  }

  const parsed = replySuggestionsRefreshBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  const settings = loadSettings();

  try {
    const { client_now_iso, client_timezone, client_utc_offset_minutes } = parsed.data;
    const timeContext = (client_now_iso || client_timezone) ? {
      clientNowIso: client_now_iso,
      timeZone: client_timezone,
      utcOffsetMinutes: client_utc_offset_minutes,
    } : undefined;
    const result = await refreshConversationReplySuggestions(id, settings, {
      messageId: parsed.data.message_id,
      signal: request.signal,
      timeContext,
    });
    return NextResponse.json(result);
  } catch (error) {
    const requestId = request.headers?.get('x-request-id') ?? undefined;
    if (error instanceof ReplySuggestionRefreshError) {
      if (error.status >= 500) {
        const underlying = error.cause ?? error;
        structuredLog('error', 'chat.reply_suggestions.failed', {
          requestId,
          conversationId: id,
          messageId: parsed.data.message_id,
          model: getLlmRequestModel(underlying),
          operation: 'refresh',
          status: 'failed',
        }, underlying);
      }
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof BackgroundLlmTimeoutError) {
      structuredLog('warn', 'chat.reply_suggestions.failed', {
        requestId,
        conversationId: id,
        messageId: parsed.data.message_id,
        operation: 'refresh',
        status: 'timeout',
      }, error);
      return NextResponse.json(
        { error: '刷新建议超过服务器处理时限', code: 'UPSTREAM_TIMEOUT' },
        { status: 504 },
      );
    }
    if (request.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
      return NextResponse.json({ error: 'Request aborted' }, { status: 499 });
    }
    structuredLog('error', 'chat.reply_suggestions.failed', {
      requestId,
      conversationId: id,
      messageId: parsed.data.message_id,
      model: getLlmRequestModel(error),
      operation: 'refresh',
      status: 'failed',
    }, error);
    return NextResponse.json(
      { error: publicErrorMessage(error, 'Failed to generate reply suggestions') },
      { status: 502 },
    );
  }
}
