import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { requireAuth } from '@/lib/route-auth';
import { readJsonObject } from '@/lib/request-json';
import {
  isReservedPromptModelKey,
  MAX_TASK_MODEL_NAME,
  MAX_TASK_PROMPT_CHARS,
  MAX_TASK_PROMPT_MODELS,
} from '@/lib/background-system-prompt';
import {
  loadAllTaskModelPrompts,
  loadTaskModelPrompts,
  setTaskModelPrompt,
  TASK_PROMPT_KINDS,
  type TaskPromptKind,
} from '@/lib/task-model-prompts';

function isTaskPromptKind(value: unknown): value is TaskPromptKind {
  return typeof value === 'string' && (TASK_PROMPT_KINDS as string[]).includes(value);
}

export async function GET(request: NextRequest) {
  const unauthorized = await requireAuth(request);
  if (unauthorized) return unauthorized;

  const db = getDb();
  return NextResponse.json(loadAllTaskModelPrompts(db));
}

export async function PUT(request: NextRequest) {
  const unauthorized = await requireAuth(request);
  if (unauthorized) return unauthorized;

  const parsed = await readJsonObject(request);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  if (!isTaskPromptKind(body.kind)) {
    return NextResponse.json({ error: 'kind 无效' }, { status: 400 });
  }
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (!model || model.length > MAX_TASK_MODEL_NAME || isReservedPromptModelKey(model)) {
    return NextResponse.json({ error: 'model 无效' }, { status: 400 });
  }
  if (typeof body.prompt !== 'string' || body.prompt.length > MAX_TASK_PROMPT_CHARS) {
    return NextResponse.json({ error: `prompt 必须是文本，且不超过 ${MAX_TASK_PROMPT_CHARS} 字` }, { status: 400 });
  }

  const db = getDb();
  if (body.prompt !== '') {
    const current = loadTaskModelPrompts(db, body.kind);
    if (!Object.hasOwn(current, model) && Object.keys(current).length >= MAX_TASK_PROMPT_MODELS) {
      return NextResponse.json({ error: `单独设置提示词的模型过多（最多 ${MAX_TASK_PROMPT_MODELS} 个）` }, { status: 400 });
    }
  }

  setTaskModelPrompt(db, body.kind, model, body.prompt);
  return NextResponse.json(loadAllTaskModelPrompts(db));
}
