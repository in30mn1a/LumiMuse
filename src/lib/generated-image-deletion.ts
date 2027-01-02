import type { Database } from 'better-sqlite3';
import { removeGeneratedImageReferences } from '@/lib/generated-image-assets';
import { deleteUnreferencedLocalAssets as defaultDeleteUnreferencedLocalAssets } from '@/lib/local-asset-store';

export type DeleteImageTarget = {
  url?: string;
  messageId?: string;
  imageId?: string;
  versionId?: string;
};

export type DeleteUnreferencedLocalAssetsFn = (
  db: Database,
  candidates: Iterable<string>,
) => Promise<string[]>;

export type DeleteGeneratedImagesOptions = {
  characterId?: string;
  deleteUnreferencedLocalAssets?: DeleteUnreferencedLocalAssetsFn;
};

export type DeleteGeneratedImagesResult = {
  deletedCount: number;
  deletedUrls: string[];
};

export function isDeleteImageTarget(value: unknown): value is DeleteImageTarget {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseDeleteImageTargets(rawItems: unknown): DeleteImageTarget[] {
  return Array.isArray(rawItems) ? rawItems.filter(isDeleteImageTarget) : [];
}

export async function deleteGeneratedImages(
  db: Database,
  items: ReadonlyArray<DeleteImageTarget>,
  options: DeleteGeneratedImagesOptions = {},
): Promise<DeleteGeneratedImagesResult> {
  const {
    characterId,
    deleteUnreferencedLocalAssets = defaultDeleteUnreferencedLocalAssets,
  } = options;
  const scoped = characterId !== undefined;

  const updateMessage = db.prepare('UPDATE messages SET metadata = ? WHERE id = ?');
  const fileUrls = new Set<string>();
  let deletedCount = 0;

  const targetUrls = new Set(
    items
      .map(item => item.url)
      .filter((url): url is string => typeof url === 'string' && url.length > 0),
  );

  if (targetUrls.size > 0) {
    const rows = (scoped
      ? db.prepare(`
          SELECT messages.id, messages.metadata
          FROM messages
          INNER JOIN conversations ON conversations.id = messages.conversation_id
          WHERE conversations.character_id = ?
            AND messages.role = 'assistant'
            AND messages.metadata IS NOT NULL
            AND messages.metadata LIKE '%"generatedImages"%'
        `).all(characterId)
      : db.prepare(`
          SELECT id, metadata
          FROM messages
          WHERE role = 'assistant'
            AND metadata IS NOT NULL
            AND metadata LIKE '%"generatedImages"%'
        `).all()) as Array<{ id: string; metadata: string }>;

    const cleanup = db.transaction(() => {
      for (const row of rows) {
        const result = removeGeneratedImageReferences(row.metadata, { urls: targetUrls });
        if (!result.changed) continue;
        for (const url of result.removedUrls) fileUrls.add(url);
        deletedCount += result.removedUrls.length;
        updateMessage.run(JSON.stringify(result.metadata), row.id);
      }
    });
    cleanup();
  } else {
    const messageQuery = scoped
      ? db.prepare(`
          SELECT messages.id, messages.metadata
          FROM messages
          INNER JOIN conversations ON conversations.id = messages.conversation_id
          WHERE messages.id = ?
            AND conversations.character_id = ?
            AND messages.role = 'assistant'
        `)
      : db.prepare(`
          SELECT id, metadata
          FROM messages
          WHERE id = ?
            AND role = 'assistant'
        `);
    const targetsByMessage = new Map<string, Array<DeleteImageTarget>>();

    for (const item of items) {
      if (!item.messageId || !item.imageId || !item.versionId) continue;
      const grouped = targetsByMessage.get(item.messageId) || [];
      grouped.push(item);
      targetsByMessage.set(item.messageId, grouped);
    }

    const cleanup = db.transaction(() => {
      for (const [messageId, messageItems] of targetsByMessage) {
        const row = (scoped
          ? messageQuery.get(messageId, characterId)
          : messageQuery.get(messageId)) as { id: string; metadata: string } | undefined;
        if (!row) continue;

        let latestMetadata: unknown = row.metadata;
        let changed = false;
        for (const item of messageItems) {
          const result = removeGeneratedImageReferences(latestMetadata, {
            imageId: item.imageId,
            versionId: item.versionId,
          });
          latestMetadata = result.metadata;
          if (!result.changed) continue;
          changed = true;
          for (const url of result.removedUrls) fileUrls.add(url);
          deletedCount += result.removedUrls.length;
        }

        if (changed) {
          updateMessage.run(JSON.stringify(latestMetadata), messageId);
        }
      }
    });
    cleanup();
  }

  const deletedUrls = await deleteUnreferencedLocalAssets(db, fileUrls);

  return {
    deletedCount,
    deletedUrls,
  };
}
