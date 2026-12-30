import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { collectConversationLocalAssetUrls, deleteUnreferencedLocalAssets } from '@/lib/local-asset-store';
import { conversationUpdateSchema, formatZodFieldErrors } from '@/lib/schemas';
import { findChildConversations } from '@/lib/conversation-chain';
import { normalizePersonaId, personaExists } from '@/lib/personas';

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  const conversation = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
  if (!conversation) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return NextResponse.json(conversation);
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();

  // 链式子对话不物理持有历史消息：父对话一旦删除，子对话的历史会静默消失。
  const children = findChildConversations(db, id);
  if (children.length > 0) {
    return NextResponse.json(
      {
        error: 'Conversation is referenced by linked copies',
        code: 'HAS_LINKED_CHILDREN',
        children,
      },
      { status: 409 },
    );
  }

  const fileUrls = collectConversationLocalAssetUrls(db, id);

  // 用事务包裹三条 DELETE，避免中途失败留下不一致状态
  const changes = db.transaction(() => {
    const result = db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
    if (result.changes === 0) return 0;
    db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id);
    db.prepare('DELETE FROM memory_tasks WHERE conversation_id = ?').run(id);
    return result.changes;
  })();
  if (changes === 0) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  // 清理该对话独有的本地文件
  const deletedUrls = await deleteUnreferencedLocalAssets(db, fileUrls);

  return NextResponse.json({ ok: true, deletedUrls });
}


export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const parsed = conversationUpdateSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }
  const body = parsed.data;
  const updates: string[] = [];
  const values: unknown[] = [];

  if (body.title !== undefined) {
    updates.push("title = ?");
    values.push(body.title);
  }

  if (body.ignore_memory !== undefined) {
    updates.push("ignore_memory = ?");
    values.push(body.ignore_memory ? 1 : 0);
  }

  if (body.persona_id !== undefined) {
    const nextPersonaId = normalizePersonaId(body.persona_id);
    if (nextPersonaId && !personaExists(db, nextPersonaId)) {
      return NextResponse.json(
        { error: 'Invalid request body', fieldErrors: { persona_id: [`persona not found: ${nextPersonaId}`] } },
        { status: 400 },
      );
    }
    updates.push("persona_id = ?");
    values.push(nextPersonaId);
  }

  if (updates.length === 0) {
    return NextResponse.json({ error: "No fields to update" }, { status: 400 });
  }

  const existing = db.prepare('SELECT id FROM conversations WHERE id = ?').get(id);
  if (!existing) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const now = new Date().toISOString();
  updates.push("updated_at = ?");
  values.push(now);
  values.push(id);
  db.prepare(`UPDATE conversations SET ${updates.join(", ")} WHERE id = ?`).run(...values);

  const updated = db.prepare("SELECT * FROM conversations WHERE id = ?").get(id);
  return NextResponse.json(updated);
}
