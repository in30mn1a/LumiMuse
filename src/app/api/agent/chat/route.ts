import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import {
  agentChatRequestSchema,
  formatZodFieldErrors,
  MAX_TOTAL_TEXT_ATTACHMENT_CHARS,
  validateChatAttachmentTotals,
} from '@/lib/schemas';
import { publicErrorMessage } from '@/lib/public-error';
import { readJsonObject } from '@/lib/request-json';
import { runAgentTurn } from '@/lib/agent/loop';
import { finishAgentRun, startAgentRun } from '@/lib/agent/runs';
import { getAgentSession } from '@/lib/agent/store';
import { AGENT_TOOLS, agentToolsFor } from '@/lib/agent/tools';
import { loadSettings } from '@/lib/settings';
import { structuredLog } from '@/lib/structured-log';
import { AGENT_SKILLS } from '@/lib/agent/skills/memory-review';

const WEB_SEARCH_UNAVAILABLE_NOTE = '联网搜索没有启用，或当前搜索来源没有密钥，这一轮不能联网。';

/**
 * 运行一轮 Agent 对话，以 SSE 推送进度。事件：
 * text、tool_start、tool_end、note、usage、context、compaction、error，最后总是 done（带本轮结束状态）。
 * 连接断开不中止本轮：手机切后台、线路抖动都会掉线，而一次建卡要静默生成几十秒。
 * 这一轮在服务端跑完并入库，页面靠会话详情的 running 轮询接回结果；只有 stop 接口能中止它。
 */
export async function POST(request: NextRequest) {
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;
  const parsed = agentChatRequestSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }
  const { session_id: sessionId, content, attachments, web_search: webSearch } = parsed.data;
  // 图片只带地址，超限的只可能是文本
  const attachmentLimitError = validateChatAttachmentTotals(attachments);
  if (attachmentLimitError) {
    return NextResponse.json(
      { error: `文本附件总长超过 ${MAX_TOTAL_TEXT_ATTACHMENT_CHARS} 字符，请拆分或精简后再发` },
      { status: attachmentLimitError.status },
    );
  }
  const db = getDb();
  if (!getAgentSession(db, sessionId)) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }
  const run = startAgentRun(sessionId);
  if (!run) {
    return NextResponse.json({ error: '这个会话正在运行，请等它结束或先停止', code: 'agent_busy' }, { status: 409 });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          closed = true;
        }
      };
      try {
        const settings = loadSettings();
        const tools = agentToolsFor(settings, webSearch);
        if (webSearch && tools === AGENT_TOOLS) send('note', { text: WEB_SEARCH_UNAVAILABLE_NOTE });
        const result = await runAgentTurn({
          db,
          sessionId,
          userContent: content,
          userAttachments: attachments,
          tools,
          settings,
          skills: AGENT_SKILLS,
          signal: run.signal,
          events: {
            onText: text => send('text', { text }),
            onToolStart: call => send('tool_start', call),
            onToolEnd: ({ id, name, result: toolResult }) => send('tool_end', {
              id,
              name,
              ok: toolResult.ok,
              ...(toolResult.ok ? {} : { error: toolResult.error }),
            }),
            onUsage: usage => send('usage', usage),
            onNote: text => send('note', { text }),
            onContext: status => send('context', status),
            onCompaction: event => send('compaction', event),
          },
        });
        if (result.status === 'error') send('error', { error: result.error });
        send('done', { status: result.status, rounds: result.rounds });
      } catch (error) {
        structuredLog('error', 'agent.turn_failed', { sessionId }, error);
        send('error', { error: publicErrorMessage(error, 'Agent 运行失败') });
        send('done', { status: 'error', rounds: 0 });
      } finally {
        finishAgentRun(sessionId, run);
        closed = true;
        try {
          controller.close();
        } catch {
          // 客户端已断开
        }
      }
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
