import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { publicErrorMessage } from '@/lib/public-error';
import { loadSettings } from '@/lib/settings';
import type { Settings } from '@/types';
import { readJsonObject } from '@/lib/request-json';
import { agentCompactionUndoSchema, formatZodFieldErrors } from '@/lib/schemas';
import { compactAgentSession, undoAgentCompaction } from '@/lib/agent/context';
import { finishAgentRun, isAgentRunActive, startAgentRun } from '@/lib/agent/runs';
import { getAgentSession } from '@/lib/agent/store';
import { agentToolsFor } from '@/lib/agent/tools';
import { redactCredentials } from '@/lib/agent/tools/credentials';
import { AGENT_SKILLS } from '@/lib/agent/skills/memory-review';

type RouteContext = { params: Promise<{ id: string }> };

/** 压缩空闲会话，包括刚完成的一轮；与聊天共用会话锁，不开始下一轮任务。 */
export async function POST(request: NextRequest, { params }: RouteContext) {
  const { id } = await params;
  const db = getDb();
  if (!getAgentSession(db, id)) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }
  const run = startAgentRun(id);
  if (!run) {
    return NextResponse.json({ error: '这个会话正在运行，请等它结束或先停止', code: 'agent_busy' }, { status: 409 });
  }

  const abortRun = () => run.abort();
  request.signal.addEventListener('abort', abortRun, { once: true });
  if (request.signal.aborted) run.abort();
  let settings: Settings | undefined;
  try {
    settings = loadSettings();
    const result = await compactAgentSession({
      db,
      sessionId: id,
      tools: agentToolsFor(settings),
      skills: AGENT_SKILLS,
      settings,
      signal: run.signal,
    });
    return NextResponse.json(result);
  } catch (error) {
    if (run.signal.aborted) {
      return NextResponse.json({ error: '上下文压缩已取消', code: 'agent_compaction_aborted' }, { status: 499 });
    }
    let message = '上下文压缩失败';
    try {
      const result = redactCredentials({ db, settings: settings ?? loadSettings(), sessionId: id }, {
        ok: false,
        error: publicErrorMessage(error, message),
      });
      if (!result.ok) message = result.error;
    } catch {
      // 脱敏失败时只返回固定文案。
    }
    return NextResponse.json({ error: message }, { status: 500 });
  } finally {
    request.signal.removeEventListener('abort', abortRun);
    finishAgentRun(id, run);
  }
}

/** 撤回最近一次压缩。原始消息一直都在，不调用模型。 */
export async function DELETE(request: NextRequest, { params }: RouteContext) {
  const { id } = await params;
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;
  const parsed = agentCompactionUndoSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }
  const db = getDb();
  if (!getAgentSession(db, id)) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }
  if (isAgentRunActive(id)) {
    return NextResponse.json({ error: '这个会话正在运行，请等它结束或先停止', code: 'agent_busy' }, { status: 409 });
  }
  if (!undoAgentCompaction(db, id, parsed.data.message_id, new Date().toISOString())) {
    return NextResponse.json({ error: '这不是最近一次压缩，请刷新后再试', code: 'agent_compaction_outdated' }, { status: 409 });
  }
  return NextResponse.json({ success: true });
}
