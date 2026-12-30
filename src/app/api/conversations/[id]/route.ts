import { NextRequest, NextResponse } from 'next/server';
import * as crypto from 'crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { getDb } from '@/lib/db';
import { collectConversationLocalAssetUrls, deleteUnreferencedLocalAssets } from '@/lib/local-asset-store';
import { conversationUpdateSchema, formatZodFieldErrors } from '@/lib/schemas';
import {
  findChildConversations,
  findDescendantConversationIds,
  findDirectChildConversationsWithBounds,
} from '@/lib/conversation-chain';
import { readJsonObject } from '@/lib/request-json';
import { parseMessageMetadata } from '@/lib/messages';
import { remapMetadataReferences } from '@/lib/character-portability/references';

const deleteStrategySchema = z.enum(['block', 'cascade', 'reparent']);
type DeleteStrategy = z.infer<typeof deleteStrategySchema>;

type StoredMessageRow = {
  id: string;
  conversation_id: string;
  role: string;
  content: string;
  token_count: number;
  created_at: string;
  seq: number;
  metadata: string;
};

type ParentLinkRow = {
  id: string;
  parent_id: string | null;
  parent_seq_end: number | null;
};

async function parseDeleteStrategy(
  request: NextRequest,
): Promise<{ ok: true; strategy: DeleteStrategy } | { ok: false; response: NextResponse }> {
  const queryStrategy = request.nextUrl?.searchParams?.get('strategy')
    ?? (() => {
      if (typeof request.url !== 'string') return null;
      try {
        return new URL(request.url).searchParams.get('strategy');
      } catch {
        return null;
      }
    })();

  if (queryStrategy !== null) {
    const parsed = deleteStrategySchema.safeParse(queryStrategy);
    if (!parsed.success) {
      return { ok: false, response: NextResponse.json({ error: 'Invalid delete strategy' }, { status: 400 }) };
    }
    return { ok: true, strategy: parsed.data };
  }

  if (typeof request.text === 'function') {
    let rawText = '';
    try {
      rawText = await request.text();
    } catch {
      return { ok: false, response: NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }) };
    }
    if (rawText.trim() !== '') {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        return { ok: false, response: NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }) };
      }
      if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
        return { ok: false, response: NextResponse.json({ error: 'Invalid request body' }, { status: 400 }) };
      }
      const record = parsedJson as Record<string, unknown>;
      if (record.strategy !== undefined) {
        const parsed = deleteStrategySchema.safeParse(record.strategy);
        if (!parsed.success) {
          return { ok: false, response: NextResponse.json({ error: 'Invalid delete strategy' }, { status: 400 }) };
        }
        return { ok: true, strategy: parsed.data };
      }
    }
  } else if (request.body !== null && typeof request.json === 'function') {
    const body = await readJsonObject(request);
    if (!body.ok) return body;
    if (body.data.strategy !== undefined) {
      const parsed = deleteStrategySchema.safeParse(body.data.strategy);
      if (!parsed.success) {
        return { ok: false, response: NextResponse.json({ error: 'Invalid delete strategy' }, { status: 400 }) };
      }
      return { ok: true, strategy: parsed.data };
    }
  }

  return { ok: true, strategy: 'block' };
}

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
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const strategyResult = await parseDeleteStrategy(request);
  if (!strategyResult.ok) return strategyResult.response;
  const strategy = strategyResult.strategy;

  const db = getDb();

  const target = db.prepare(
    'SELECT id, parent_id, parent_seq_end FROM conversations WHERE id = ?',
  ).get(id) as ParentLinkRow | undefined;

  if (!target) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  if (strategy === 'block') {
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

  if (strategy === 'cascade') {
    const descendantIds = findDescendantConversationIds(db, id);
    const allIdsToDelete = [id, ...descendantIds];

    const fileUrls = new Set<string>();
    for (const convId of allIdsToDelete) {
      for (const url of collectConversationLocalAssetUrls(db, convId)) {
        fileUrls.add(url);
      }
    }

    const deleteConvStmt = db.prepare('DELETE FROM conversations WHERE id = ?');
    const deleteMsgsStmt = db.prepare('DELETE FROM messages WHERE conversation_id = ?');
    const deleteTasksStmt = db.prepare('DELETE FROM memory_tasks WHERE conversation_id = ?');

    // 先删最深后代，最后删目标父对话，整棵子树在单一事务内原子清除
    db.transaction(() => {
      for (let i = allIdsToDelete.length - 1; i >= 0; i--) {
        const convId = allIdsToDelete[i];
        deleteTasksStmt.run(convId);
        deleteMsgsStmt.run(convId);
        deleteConvStmt.run(convId);
      }
    })();

    const deletedUrls = await deleteUnreferencedLocalAssets(db, fileUrls);
    return NextResponse.json({ ok: true, strategy, deletedIds: allIdsToDelete, deletedUrls });
  }

  // strategy === 'reparent'
  // 在单一事务中：
  // 1) 把当前对话物理持有的消息（seq <= child.parent_seq_end）物化复制到每个直接子对话中，保留原 seq 顺序；
  // 2) 若当前对话自身有父对话（祖父 G），将子对话重挂到 G 且边界收敛为 min(child.parent_seq_end, target.parent_seq_end)；
  //    否则将子对话解除父引用（parent_id = NULL, parent_seq_end = NULL）；
  // 3) 删除当前对话及其消息、记忆任务，随后清理不再被引用的本地文件。
  const fileUrls = collectConversationLocalAssetUrls(db, id);
  const reparentedChildIds = db.transaction(() => {
    const directChildren = findDirectChildConversationsWithBounds(db, id);
    const parentOwnMessages = db.prepare(
      'SELECT id, conversation_id, role, content, token_count, created_at, seq, metadata FROM messages WHERE conversation_id = ? ORDER BY seq ASC, created_at ASC, id ASC',
    ).all(id) as StoredMessageRow[];

    const insertMsg = db.prepare(`
      INSERT INTO messages (id, conversation_id, role, content, token_count, created_at, seq, metadata)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const updateChildLink = db.prepare(
      'UPDATE conversations SET parent_id = ?, parent_seq_end = ? WHERE id = ?',
    );
    const selectChildOwnMsgs = db.prepare(
      'SELECT id, metadata FROM messages WHERE conversation_id = ?',
    );
    const updateMsgMeta = db.prepare(
      'UPDATE messages SET metadata = ? WHERE id = ?',
    );

    const hasGrandparent = Boolean(target.parent_id) && typeof target.parent_seq_end === 'number';

    for (const child of directChildren) {
      const childSeqEnd = typeof child.parent_seq_end === 'number' ? child.parent_seq_end : 0;
      const inheritedFromParent = parentOwnMessages.filter(msg => msg.seq <= childSeqEnd);
      const messageIdMap = new Map(
        inheritedFromParent.map(msg => [msg.id, crypto.randomUUID().slice(0, 12)]),
      );

      for (const msg of inheritedFromParent) {
        const newMsgId = messageIdMap.get(msg.id)!;
        const metadata = parseMessageMetadata(msg.metadata);
        const remapped = remapMetadataReferences(metadata, { messageIdMap });
        const metaStr = typeof msg.metadata === 'string' && isDeepStrictEqual(remapped, metadata)
          ? msg.metadata
          : JSON.stringify(remapped);

        insertMsg.run(
          newMsgId,
          child.id,
          msg.role,
          msg.content,
          msg.token_count,
          msg.created_at,
          msg.seq,
          metaStr,
        );
      }

      // 若子对话自身的消息（如 summary）引用了父对话被复制的消息 id，一并重映射
      if (messageIdMap.size > 0) {
        const childOwnMsgs = selectChildOwnMsgs.all(child.id) as { id: string; metadata: string }[];
        const copiedNewIds = new Set(messageIdMap.values());
        for (const ownMsg of childOwnMsgs) {
          if (copiedNewIds.has(ownMsg.id)) continue;
          const metadata = parseMessageMetadata(ownMsg.metadata);
          const remapped = remapMetadataReferences(metadata, { messageIdMap });
          if (!isDeepStrictEqual(remapped, metadata)) {
            updateMsgMeta.run(JSON.stringify(remapped), ownMsg.id);
          }
        }
      }

      if (hasGrandparent) {
        const nextParentSeqEnd = Math.min(childSeqEnd, target.parent_seq_end as number);
        updateChildLink.run(target.parent_id, nextParentSeqEnd, child.id);
      } else {
        updateChildLink.run(null, null, child.id);
      }
    }

    db.prepare('DELETE FROM memory_tasks WHERE conversation_id = ?').run(id);
    db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id);
    db.prepare('DELETE FROM conversations WHERE id = ?').run(id);

    return directChildren.map(child => child.id);
  })();

  const deletedUrls = await deleteUnreferencedLocalAssets(db, fileUrls);
  return NextResponse.json({
    ok: true,
    strategy,
    deletedIds: [id],
    reparentedChildIds,
    deletedUrls,
  });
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

  if (updates.length === 0) {
    return NextResponse.json({ error: "No fields to update" }, { status: 400 });
  }

  const now = new Date().toISOString();
  updates.push("updated_at = ?");
  values.push(now);
  values.push(id);
  db.prepare(`UPDATE conversations SET ${updates.join(", ")} WHERE id = ?`).run(...values);

  const updated = db.prepare("SELECT * FROM conversations WHERE id = ?").get(id);
  return NextResponse.json(updated);
}
