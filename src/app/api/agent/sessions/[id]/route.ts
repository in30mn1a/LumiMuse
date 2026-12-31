import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { collectAgentAttachmentUrls, deleteUnreferencedLocalAssets } from '@/lib/local-asset-store';
import { agentSessionUpdateSchema, formatZodFieldErrors } from '@/lib/schemas';
import { readJsonObject } from '@/lib/request-json';
import { getAgentContextStatus } from '@/lib/agent/context';
import { toAgentMessageView } from '@/lib/agent/messages';
import { getAgentRunContext, isAgentRunActive } from '@/lib/agent/runs';
import { deleteAgentSession, getAgentSession, listAgentMessages, renameAgentSession } from '@/lib/agent/store';
import { agentToolsFor } from '@/lib/agent/tools';
import { loadSettings } from '@/lib/settings';
import { AGENT_SKILLS } from '@/lib/agent/skills/memory-review';
import { readLatestAgentTaskPlan } from '@/lib/agent/task-plan';

type RouteContext = { params: Promise<{ id: string }> };

/**
 * 会话与完整历史。`running` 表示服务端仍有一轮在跑（例如刷新页面后）。
 * `context` 是当前上下文占用；算不出来时为 null，不影响读取历史。
 */
export async function GET(_request: NextRequest, { params }: RouteContext) {
  const { id } = await params;
  const db = getDb();
  const session = getAgentSession(db, id);
  if (!session) return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  const rows = listAgentMessages(db, id);
  const running = isAgentRunActive(id);
  let context = null;
  if (running) {
    const snapshot = getAgentRunContext(id);
    const lastMessageId = rows.at(-1)?.id ?? 0;
    if (snapshot && snapshot.lastMessageId === lastMessageId && snapshot.rowCount === rows.length) {
      context = snapshot.status;
    }
  }
  if (!context) {
    try {
      const settings = loadSettings();
      context = getAgentContextStatus(db, id, { tools: agentToolsFor(settings), skills: AGENT_SKILLS, settings, rows });
    } catch {
      // 占用只是附加信息
    }
  }
  return NextResponse.json({
    session,
    messages: rows.map(toAgentMessageView),
    task_plan: readLatestAgentTaskPlan(rows)?.plan ?? null,
    running,
    context,
  });
}

export async function PATCH(request: NextRequest, { params }: RouteContext) {
  const { id } = await params;
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;
  const parsed = agentSessionUpdateSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }
  const db = getDb();
  if (!renameAgentSession(db, id, parsed.data.title, new Date().toISOString())) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }
  return NextResponse.json(getAgentSession(db, id));
}

export async function DELETE(_request: NextRequest, { params }: RouteContext) {
  const { id } = await params;
  if (isAgentRunActive(id)) {
    return NextResponse.json({ error: '这个会话正在运行，请先停止', code: 'agent_busy' }, { status: 409 });
  }
  const db = getDb();
  const attachmentUrls = collectAgentAttachmentUrls(db, id);
  if (!deleteAgentSession(db, id, new Date().toISOString())) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }
  const deletedUrls = await deleteUnreferencedLocalAssets(db, attachmentUrls);
  return NextResponse.json({ success: true, deletedUrls });
}
