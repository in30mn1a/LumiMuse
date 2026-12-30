import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { parseMessageMetadata, serializeMessage } from '@/lib/messages';
import { collectMessageLocalAssetUrls, deleteUnreferencedLocalAssets } from '@/lib/local-asset-store';
import { removeMessageImageVersion, sanitizeGeneratedImages } from '@/lib/generated-image-assets';
import { messageUpdateSchema, formatZodFieldErrors, MAX_MESSAGE_GENERATED_IMAGES } from '@/lib/schemas';
import type { MessageAttachment, MessageMetadata, MessageVersion } from '@/types';
import { createMessageTokenCount, metadataWithTokenCountProvenance } from '@/lib/message-token-provenance';
import { applyMessageEdit } from '@/lib/message-mutations';

class GeneratedImageLimitError extends Error {}

function syncTopLevelGenerationStop(
  meta: Record<string, unknown>,
  target: MessageVersion,
): void {
  if (target.generation_stopped === true) {
    meta.generation_stopped = true;
    if (target.generation_stop_reason === 'abort' || target.generation_stop_reason === 'error') {
      meta.generation_stop_reason = target.generation_stop_reason;
    } else {
      delete meta.generation_stop_reason;
    }
  } else {
    delete meta.generation_stopped;
    delete meta.generation_stop_reason;
  }
}

function mergeMessageMetadata(
  current: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  return { ...current, ...incoming };
}

function messageRole(value: unknown): 'user' | 'assistant' | 'system' {
  return value === 'assistant' || value === 'system' ? value : 'user';
}

function messageAttachments(metadata: MessageMetadata): MessageAttachment[] | undefined {
  return Array.isArray(metadata.attachments) ? metadata.attachments : undefined;
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const parsed = messageUpdateSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }
  const body = parsed.data;
  const db = getDb();

  const existing = db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  if (body.imageCancellation) {
    const cancellation = body.imageCancellation;
    db.transaction(() => {
      const latest = db.prepare('SELECT metadata FROM messages WHERE id = ?').get(id) as { metadata: unknown };
      const metadata = parseMessageMetadata(latest.metadata);
      if (!Array.isArray(metadata.generatedImages)) return;
      let changed = false;
      metadata.generatedImages = metadata.generatedImages.map(image => {
        if (image?.id !== cancellation.imageId || image.requestToken !== cancellation.requestToken
          || (cancellation.restoreFailed
            ? image.status !== 'failed' || !image.url
            : image.status !== 'pending_prompt' && image.status !== 'pending_image')) return image;
        changed = true;
        return { ...image, status: image.url ? 'ready' as const : 'failed' as const, error: image.url ? undefined : cancellation.error };
      });
      if (changed) db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), id);
    })();
    const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Record<string, unknown>;
    return NextResponse.json(serializeMessage(updated));
  }
  const previousFileUrls = collectMessageLocalAssetUrls(existing);

  // 用事务包裹多个 UPDATE，避免中途失败留下不一致状态
  const updateMessage = db.transaction(() => {
    if (body.imageDeletion) {
      const latest = db.prepare('SELECT metadata FROM messages WHERE id = ?').get(id) as { metadata: unknown };
      const metadata = parseMessageMetadata(latest.metadata);
      if (!Array.isArray(metadata.generatedImages)) return;
      const { imageId, versionId } = body.imageDeletion;
      const next = removeMessageImageVersion(metadata.generatedImages, imageId, versionId);
      if (next === metadata.generatedImages) return;
      metadata.generatedImages = next;
      if (next.length === 0) metadata.inlineImagePrompt = '';
      db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), id);
      return;
    }

    if (body.activeVersion !== undefined) {
      let meta: Record<string, unknown> = {};
      meta = parseMessageMetadata(existing.metadata);
      const versions = meta.versions as MessageVersion[] | undefined;
      if (versions && body.activeVersion >= 0 && body.activeVersion < versions.length) {
        meta.activeVersion = body.activeVersion;
        const target = versions[body.activeVersion];
        const tokenResult = createMessageTokenCount(
          target.content,
          messageRole(existing.role),
          messageAttachments(meta),
        );
        versions[body.activeVersion] = { ...target, token_count: tokenResult.tokenCount };
        meta.versions = versions;
        syncTopLevelGenerationStop(meta, versions[body.activeVersion]);
        meta = metadataWithTokenCountProvenance(meta, tokenResult.provenance);
        db.prepare('UPDATE messages SET content = ?, token_count = ?, metadata = ? WHERE id = ?')
          .run(target.content, tokenResult.tokenCount, JSON.stringify(meta), id);
      }
    } else if (body.content !== undefined || body.attachments !== undefined) {
      applyMessageEdit(db, existing, { content: body.content, attachments: body.attachments });
    }

    const shouldMergeIncomingMetadata = body.metadata !== undefined && body.activeVersion === undefined;
    if (shouldMergeIncomingMetadata) {
      const latest = db.prepare('SELECT metadata FROM messages WHERE id = ?').get(id) as { metadata: unknown } | undefined;
      const currentMeta = parseMessageMetadata(latest?.metadata ?? existing.metadata);
      const incomingMeta = { ...(body.metadata ?? {}) };
      delete incomingMeta.token_count_provenance;
      // 局部写入保留未选中条目的原始存档，避免抹去旧格式或扩展字段中的图片引用。
      if (body.imageUpdateIds && Array.isArray(incomingMeta.generatedImages)) {
        const updateIdSet = new Set(body.imageUpdateIds);
        const currentImages = Array.isArray(currentMeta.generatedImages) ? currentMeta.generatedImages : [];
        const incomingById = new Map(
          sanitizeGeneratedImages(incomingMeta.generatedImages)
            .filter(image => updateIdSet.has(image.id))
            .map(image => [image.id, image]),
        );
        const currentIds = new Set(currentImages.map(image => image?.id));
        const additions = [...incomingById.values()].filter(image => !currentIds.has(image.id));
        if (additions.length > 0 && currentImages.length + additions.length > MAX_MESSAGE_GENERATED_IMAGES) {
          throw new GeneratedImageLimitError();
        }
        incomingMeta.generatedImages = [
          ...currentImages.map(image => incomingById.get(image?.id) ?? image),
          ...additions,
        ];
      }
      // body.content !== undefined && body.metadata !== undefined 时，
      // currentMeta 已是上方刚写入的最新 versions/attachments。
      let mergedMeta = mergeMessageMetadata(currentMeta, incomingMeta);
      if (Object.hasOwn(incomingMeta, 'attachments')) {
        const latestRow = db.prepare('SELECT content, token_count FROM messages WHERE id = ?').get(id) as {
          content: string;
          token_count: number;
        };
        const tokenResult = createMessageTokenCount(
          latestRow.content,
          messageRole(existing.role),
          messageAttachments(mergedMeta),
        );
        mergedMeta = metadataWithTokenCountProvenance(mergedMeta, tokenResult.provenance);
        db.prepare('UPDATE messages SET token_count = ?, metadata = ? WHERE id = ?')
          .run(tokenResult.tokenCount, JSON.stringify(mergedMeta), id);
      } else {
        db.prepare('UPDATE messages SET metadata = ? WHERE id = ?').run(JSON.stringify(mergedMeta), id);
      }
    }
  });
  try {
    updateMessage();
  } catch (error) {
    if (!(error instanceof GeneratedImageLimitError)) throw error;
    return NextResponse.json({
      error: 'A message can contain at most ' + MAX_MESSAGE_GENERATED_IMAGES + ' generated images',
    }, { status: 400 });
  }

  // deleteUnreferencedLocalAssets 涉及文件 IO，必须在事务外执行
  const deletedUrls = await deleteUnreferencedLocalAssets(db, previousFileUrls);
  const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Record<string, unknown>;
  return NextResponse.json({
    ...serializeMessage(updated),
    deletedUrls,
  });
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();

  const existing = db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const previousFileUrls = collectMessageLocalAssetUrls(existing);

  // 如果消息有多个版本，只删除当前激活版本，保留其他版本
  let meta: Record<string, unknown> = {};
  meta = parseMessageMetadata(existing.metadata);
  const versions = meta.versions as MessageVersion[] | undefined;

  if (versions && versions.length > 1) {
    const activeIdx = typeof meta.activeVersion === 'number' ? meta.activeVersion : versions.length - 1;
    // 删除当前版本
    const newVersions = versions.filter((_, i) => i !== activeIdx);
    const newActiveIdx = Math.min(activeIdx, newVersions.length - 1);
    meta.versions = newVersions;
    meta.activeVersion = newActiveIdx;
    const target = newVersions[newActiveIdx];
    const tokenResult = createMessageTokenCount(
      target.content,
      messageRole(existing.role),
      messageAttachments(meta),
    );
    newVersions[newActiveIdx] = { ...target, token_count: tokenResult.tokenCount };
    syncTopLevelGenerationStop(meta, newVersions[newActiveIdx]);
    meta = metadataWithTokenCountProvenance(meta, tokenResult.provenance);
    const updated = db.transaction(() => {
      db.prepare('UPDATE messages SET content = ?, token_count = ?, metadata = ? WHERE id = ?')
        .run(target.content, tokenResult.tokenCount, JSON.stringify(meta), id);
      return db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Record<string, unknown>;
    })();
    const deletedUrls = await deleteUnreferencedLocalAssets(db, previousFileUrls);
    return NextResponse.json({
      ok: true,
      deleted: 'version',
      conversation_id: String(existing.conversation_id),
      message: serializeMessage(updated),
      deletedUrls,
    });
  }

  // 只有一个版本（或无版本信息）：删整条消息
  // 注：不自动 invalidate 该消息支撑的记忆。删除消息可能只是清理对话历史，
  // 记忆事实仍然有效；用户可在记忆管理页手动标记失效。
  const result = db.transaction(() => {
    return db.prepare('DELETE FROM messages WHERE id = ?').run(id);
  })();
  if (result.changes === 0) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const deletedUrls = await deleteUnreferencedLocalAssets(db, previousFileUrls);
  return NextResponse.json({
    ok: true,
    deleted: 'message',
    conversation_id: String(existing.conversation_id),
    deletedUrls,
  });
}
