import type Database from 'better-sqlite3';
import type {
  GalleryImageItem,
  GeneratedImageReference,
  UniqueGeneratedImageItem,
} from '@/lib/generated-image-assets';

export const GENERATED_IMAGE_INDEX_MIGRATION_KEY = 'migration_generated_image_index_v1';

export interface PaginatedCharacterImages {
  items: UniqueGeneratedImageItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasMore: boolean;
}

export interface PaginatedGalleryImages {
  items: GalleryImageItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasMore: boolean;
}

const initializedDbs = new WeakSet<Database.Database>();

const INSERT_FROM_NEW_MESSAGE_SQL = `
  INSERT INTO generated_image_index (
    url, prompt, character_id, conversation_id, message_id, image_id, version_id,
    created_at, created_at_ms, message_seq, item_order
  )
  SELECT
    json_extract(ver.value, '$.url'),
    json_extract(ver.value, '$.prompt'),
    c.character_id,
    new.conversation_id,
    new.id,
    json_extract(img.value, '$.id'),
    json_extract(ver.value, '$.id'),
    new.created_at,
    COALESCE(CAST(round(unixepoch(new.created_at, 'subsec') * 1000) AS INTEGER), 0),
    new.seq,
    (CAST(img.key AS INTEGER) * 10000) + CAST(ver.key AS INTEGER)
  FROM conversations c
  JOIN json_each(new.metadata, '$.generatedImages') AS img
  JOIN json_each(img.value, '$.versions') AS ver
  WHERE c.id = new.conversation_id
    AND json_type(img.value) = 'object'
    AND json_type(img.value, '$.id') = 'text'
    AND json_type(img.value, '$.prompt') = 'text'
    AND json_type(img.value, '$.versions') = 'array'
    AND json_type(ver.value) = 'object'
    AND json_type(ver.value, '$.id') = 'text'
    AND json_type(ver.value, '$.url') = 'text'
    AND json_extract(ver.value, '$.url') != ''
    AND json_type(ver.value, '$.prompt') = 'text'
  UNION ALL
  SELECT
    json_extract(img.value, '$.url'),
    json_extract(img.value, '$.prompt'),
    c.character_id,
    new.conversation_id,
    new.id,
    json_extract(img.value, '$.id'),
    json_extract(img.value, '$.id'),
    new.created_at,
    COALESCE(CAST(round(unixepoch(new.created_at, 'subsec') * 1000) AS INTEGER), 0),
    new.seq,
    CAST(img.key AS INTEGER) * 10000
  FROM conversations c
  JOIN json_each(new.metadata, '$.generatedImages') AS img
  WHERE c.id = new.conversation_id
    AND json_type(img.value) = 'object'
    AND json_type(img.value, '$.id') = 'text'
    AND json_type(img.value, '$.prompt') = 'text'
    AND json_type(img.value, '$.url') = 'text'
    AND json_extract(img.value, '$.url') != ''
    AND NOT (
      json_type(img.value, '$.versions') = 'array'
      AND EXISTS (
        SELECT 1 FROM json_each(img.value, '$.versions') AS ver
        WHERE json_type(ver.value) = 'object'
          AND json_type(ver.value, '$.id') = 'text'
          AND json_type(ver.value, '$.url') = 'text'
          AND json_extract(ver.value, '$.url') != ''
          AND json_type(ver.value, '$.prompt') = 'text'
      )
    );
`;

const SCHEMA_AND_TRIGGERS_SQL = `
  CREATE TABLE IF NOT EXISTS generated_image_index (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL,
    prompt TEXT NOT NULL DEFAULT '',
    character_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    image_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    message_seq INTEGER NOT NULL DEFAULT 0,
    item_order INTEGER NOT NULL DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_generated_image_index_char_sort
    ON generated_image_index(character_id, created_at_ms DESC, message_seq DESC, item_order ASC);
  CREATE INDEX IF NOT EXISTS idx_generated_image_index_global_sort
    ON generated_image_index(created_at_ms DESC, message_seq DESC, item_order ASC);
  CREATE INDEX IF NOT EXISTS idx_generated_image_index_url
    ON generated_image_index(url, character_id);
  CREATE INDEX IF NOT EXISTS idx_generated_image_index_message
    ON generated_image_index(message_id);
  CREATE INDEX IF NOT EXISTS idx_generated_image_index_conversation
    ON generated_image_index(conversation_id);

  CREATE TRIGGER IF NOT EXISTS generated_image_index_ai
  AFTER INSERT ON messages
  WHEN new.role = 'assistant'
    AND new.metadata LIKE '%"generatedImages"%'
    AND json_valid(new.metadata) = 1
    AND json_type(new.metadata, '$.generatedImages') = 'array'
  BEGIN
    ${INSERT_FROM_NEW_MESSAGE_SQL}
  END;

  CREATE TRIGGER IF NOT EXISTS generated_image_index_ad
  AFTER DELETE ON messages
  WHEN old.role = 'assistant' AND old.metadata LIKE '%"generatedImages"%'
  BEGIN
    DELETE FROM generated_image_index WHERE message_id = old.id;
  END;

  CREATE TRIGGER IF NOT EXISTS generated_image_index_au
  AFTER UPDATE OF role, conversation_id, created_at, seq, metadata ON messages
  WHEN (old.role = 'assistant' AND old.metadata LIKE '%"generatedImages"%')
    OR (new.role = 'assistant' AND new.metadata LIKE '%"generatedImages"%')
  BEGIN
    DELETE FROM generated_image_index WHERE message_id = old.id;
    INSERT INTO generated_image_index (
      url, prompt, character_id, conversation_id, message_id, image_id, version_id,
      created_at, created_at_ms, message_seq, item_order
    )
    SELECT
      json_extract(ver.value, '$.url'),
      json_extract(ver.value, '$.prompt'),
      c.character_id,
      new.conversation_id,
      new.id,
      json_extract(img.value, '$.id'),
      json_extract(ver.value, '$.id'),
      new.created_at,
      COALESCE(CAST(round(unixepoch(new.created_at, 'subsec') * 1000) AS INTEGER), 0),
      new.seq,
      (CAST(img.key AS INTEGER) * 10000) + CAST(ver.key AS INTEGER)
    FROM conversations c
    JOIN json_each(
      CASE
        WHEN new.role = 'assistant'
          AND new.metadata LIKE '%"generatedImages"%'
          AND json_valid(new.metadata) = 1
          AND json_type(new.metadata, '$.generatedImages') = 'array'
        THEN json_extract(new.metadata, '$.generatedImages')
        ELSE '[]'
      END
    ) AS img
    JOIN json_each(img.value, '$.versions') AS ver
    WHERE c.id = new.conversation_id
      AND json_type(img.value) = 'object'
      AND json_type(img.value, '$.id') = 'text'
      AND json_type(img.value, '$.prompt') = 'text'
      AND json_type(img.value, '$.versions') = 'array'
      AND json_type(ver.value) = 'object'
      AND json_type(ver.value, '$.id') = 'text'
      AND json_type(ver.value, '$.url') = 'text'
      AND json_extract(ver.value, '$.url') != ''
      AND json_type(ver.value, '$.prompt') = 'text'
    UNION ALL
    SELECT
      json_extract(img.value, '$.url'),
      json_extract(img.value, '$.prompt'),
      c.character_id,
      new.conversation_id,
      new.id,
      json_extract(img.value, '$.id'),
      json_extract(img.value, '$.id'),
      new.created_at,
      COALESCE(CAST(round(unixepoch(new.created_at, 'subsec') * 1000) AS INTEGER), 0),
      new.seq,
      CAST(img.key AS INTEGER) * 10000
    FROM conversations c
    JOIN json_each(
      CASE
        WHEN new.role = 'assistant'
          AND new.metadata LIKE '%"generatedImages"%'
          AND json_valid(new.metadata) = 1
          AND json_type(new.metadata, '$.generatedImages') = 'array'
        THEN json_extract(new.metadata, '$.generatedImages')
        ELSE '[]'
      END
    ) AS img
    WHERE c.id = new.conversation_id
      AND json_type(img.value) = 'object'
      AND json_type(img.value, '$.id') = 'text'
      AND json_type(img.value, '$.prompt') = 'text'
      AND json_type(img.value, '$.url') = 'text'
      AND json_extract(img.value, '$.url') != ''
      AND NOT (
        json_type(img.value, '$.versions') = 'array'
        AND EXISTS (
          SELECT 1 FROM json_each(img.value, '$.versions') AS ver
          WHERE json_type(ver.value) = 'object'
            AND json_type(ver.value, '$.id') = 'text'
            AND json_type(ver.value, '$.url') = 'text'
            AND json_extract(ver.value, '$.url') != ''
            AND json_type(ver.value, '$.prompt') = 'text'
        )
      );
  END;
`;

const BACKFILL_SQL = `
  DELETE FROM generated_image_index;
  INSERT INTO generated_image_index (
    url, prompt, character_id, conversation_id, message_id, image_id, version_id,
    created_at, created_at_ms, message_seq, item_order
  )
  SELECT
    json_extract(ver.value, '$.url'),
    json_extract(ver.value, '$.prompt'),
    c.character_id,
    m.conversation_id,
    m.id,
    json_extract(img.value, '$.id'),
    json_extract(ver.value, '$.id'),
    m.created_at,
    COALESCE(CAST(round(unixepoch(m.created_at, 'subsec') * 1000) AS INTEGER), 0),
    m.seq,
    (CAST(img.key AS INTEGER) * 10000) + CAST(ver.key AS INTEGER)
  FROM messages m
  INNER JOIN conversations c ON c.id = m.conversation_id
  JOIN json_each(m.metadata, '$.generatedImages') AS img
  JOIN json_each(img.value, '$.versions') AS ver
  WHERE m.role = 'assistant'
    AND m.metadata IS NOT NULL
    AND m.metadata LIKE '%"generatedImages"%'
    AND json_valid(m.metadata) = 1
    AND json_type(m.metadata, '$.generatedImages') = 'array'
    AND json_type(img.value) = 'object'
    AND json_type(img.value, '$.id') = 'text'
    AND json_type(img.value, '$.prompt') = 'text'
    AND json_type(img.value, '$.versions') = 'array'
    AND json_type(ver.value) = 'object'
    AND json_type(ver.value, '$.id') = 'text'
    AND json_type(ver.value, '$.url') = 'text'
    AND json_extract(ver.value, '$.url') != ''
    AND json_type(ver.value, '$.prompt') = 'text'
  UNION ALL
  SELECT
    json_extract(img.value, '$.url'),
    json_extract(img.value, '$.prompt'),
    c.character_id,
    m.conversation_id,
    m.id,
    json_extract(img.value, '$.id'),
    json_extract(img.value, '$.id'),
    m.created_at,
    COALESCE(CAST(round(unixepoch(m.created_at, 'subsec') * 1000) AS INTEGER), 0),
    m.seq,
    CAST(img.key AS INTEGER) * 10000
  FROM messages m
  INNER JOIN conversations c ON c.id = m.conversation_id
  JOIN json_each(m.metadata, '$.generatedImages') AS img
  WHERE m.role = 'assistant'
    AND m.metadata IS NOT NULL
    AND m.metadata LIKE '%"generatedImages"%'
    AND json_valid(m.metadata) = 1
    AND json_type(m.metadata, '$.generatedImages') = 'array'
    AND json_type(img.value) = 'object'
    AND json_type(img.value, '$.id') = 'text'
    AND json_type(img.value, '$.prompt') = 'text'
    AND json_type(img.value, '$.url') = 'text'
    AND json_extract(img.value, '$.url') != ''
    AND NOT (
      json_type(img.value, '$.versions') = 'array'
      AND EXISTS (
        SELECT 1 FROM json_each(img.value, '$.versions') AS ver
        WHERE json_type(ver.value) = 'object'
          AND json_type(ver.value, '$.id') = 'text'
          AND json_type(ver.value, '$.url') = 'text'
          AND json_extract(ver.value, '$.url') != ''
          AND json_type(ver.value, '$.prompt') = 'text'
      )
    );
`;

export function migrateGeneratedImageIndex(db: Database.Database): void {
  db.exec(SCHEMA_AND_TRIGGERS_SQL);

  const marker = db.prepare('SELECT value FROM settings WHERE key = ?')
    .get(GENERATED_IMAGE_INDEX_MIGRATION_KEY) as { value: string } | undefined;

  if (marker?.value !== '1') {
    db.transaction(() => {
      db.exec(BACKFILL_SQL);
      db.prepare(`
        INSERT INTO settings (key, value) VALUES (?, '1')
        ON CONFLICT(key) DO UPDATE SET value = '1'
      `).run(GENERATED_IMAGE_INDEX_MIGRATION_KEY);
    })();
  }

  initializedDbs.add(db);
}

/**
 * 生产环境由 db.ts 的 migrate() 提前建表并标记 initializedDbs（热路径零开销）。
 * 对绕过 __migrateForTests 的轻量内存测试库，首次查询时自动建表、装触发器并回填。
 */
export function ensureGeneratedImageIndex(db: Database.Database): void {
  if (initializedDbs.has(db)) return;
  if (typeof db.exec !== 'function') return;

  const existing = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'generated_image_index'",
  ).get();
  if (existing) {
    initializedDbs.add(db);
    return;
  }

  db.transaction(() => {
    db.exec(SCHEMA_AND_TRIGGERS_SQL);
    db.exec(BACKFILL_SQL);
  })();

  initializedDbs.add(db);
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, char => `\\${char}`);
}

type IndexedRowBase = {
  url: string;
  prompt: string;
  messageId: string;
  conversationId: string;
  conversationTitle: string;
  createdAt: string;
  imageId: string;
  versionId: string;
  referenceCount: number;
};

type ReferenceRow = GeneratedImageReference & { url: string };

function loadReferencesByUrls(
  db: Database.Database,
  urls: string[],
  characterId?: string,
): Map<string, GeneratedImageReference[]> {
  const byUrl = new Map<string, GeneratedImageReference[]>();
  if (urls.length === 0) return byUrl;

  const placeholders = urls.map(() => '?').join(', ');
  const sql = `
    SELECT
      gi.url AS url,
      gi.message_id AS messageId,
      gi.conversation_id AS conversationId,
      c.title AS conversationTitle,
      gi.created_at AS createdAt,
      gi.image_id AS imageId,
      gi.version_id AS versionId
    FROM generated_image_index gi
    INNER JOIN conversations c ON c.id = gi.conversation_id
    WHERE gi.url IN (${placeholders})
      ${characterId ? 'AND gi.character_id = ?' : ''}
    ORDER BY gi.created_at_ms DESC, gi.message_seq DESC, gi.item_order ASC
  `;
  const bindParams: unknown[] = characterId ? [...urls, characterId] : urls;
  const rows = db.prepare(sql).all(...bindParams) as ReferenceRow[];

  for (const row of rows) {
    const list = byUrl.get(row.url) ?? [];
    list.push({
      messageId: row.messageId,
      conversationId: row.conversationId,
      conversationTitle: row.conversationTitle,
      createdAt: row.createdAt,
      imageId: row.imageId,
      versionId: row.versionId,
    });
    byUrl.set(row.url, list);
  }
  return byUrl;
}

export function queryCharacterImagesPage(
  db: Database.Database,
  characterId: string,
  options: { page: number; pageSize: number },
): PaginatedCharacterImages {
  ensureGeneratedImageIndex(db);
  const { page, pageSize } = options;
  const offset = (page - 1) * pageSize;

  const totalRow = db.prepare(`
    SELECT COUNT(DISTINCT gi.url) AS total
    FROM generated_image_index gi
    INNER JOIN conversations c ON c.id = gi.conversation_id
    WHERE gi.character_id = ?
  `).get(characterId) as { total: number };
  const total = totalRow?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const pageRows = db.prepare(`
    WITH ranked AS (
      SELECT
        gi.url AS url,
        gi.prompt AS prompt,
        gi.message_id AS messageId,
        gi.conversation_id AS conversationId,
        c.title AS conversationTitle,
        gi.created_at AS createdAt,
        gi.created_at_ms AS createdAtMs,
        gi.message_seq AS messageSeq,
        gi.item_order AS itemOrder,
        gi.image_id AS imageId,
        gi.version_id AS versionId,
        ROW_NUMBER() OVER (
          PARTITION BY gi.url
          ORDER BY gi.created_at_ms DESC, gi.message_seq DESC, gi.item_order ASC
        ) AS rn,
        COUNT(*) OVER (PARTITION BY gi.url) AS referenceCount
      FROM generated_image_index gi
      INNER JOIN conversations c ON c.id = gi.conversation_id
      WHERE gi.character_id = ?
    )
    SELECT
      url, prompt, messageId, conversationId, conversationTitle,
      createdAt, imageId, versionId, referenceCount
    FROM ranked
    WHERE rn = 1
    ORDER BY createdAtMs DESC, messageSeq DESC, itemOrder ASC
    LIMIT ? OFFSET ?
  `).all(characterId, pageSize, offset) as IndexedRowBase[];

  const refsByUrl = loadReferencesByUrls(db, pageRows.map(row => row.url), characterId);
  const items: UniqueGeneratedImageItem[] = pageRows.map(row => ({
    url: row.url,
    prompt: row.prompt,
    messageId: row.messageId,
    conversationId: row.conversationId,
    conversationTitle: row.conversationTitle,
    createdAt: row.createdAt,
    imageId: row.imageId,
    versionId: row.versionId,
    referenceCount: row.referenceCount,
    references: refsByUrl.get(row.url) ?? [],
  }));

  return {
    items,
    total,
    page,
    pageSize,
    totalPages,
    hasMore: offset + items.length < total,
  };
}

export function queryGlobalImagesPage(
  db: Database.Database,
  options: {
    characterId?: string;
    q?: string;
    fromMs?: number | null;
    toMs?: number | null;
    page: number;
    pageSize: number;
  },
): PaginatedGalleryImages {
  ensureGeneratedImageIndex(db);
  const { characterId = '', q = '', fromMs = null, toMs = null, page, pageSize } = options;
  const offset = (page - 1) * pageSize;

  const baseWhere: string[] = [];
  const baseParams: unknown[] = [];
  if (characterId) {
    baseWhere.push('gi.character_id = ?');
    baseParams.push(characterId);
  }

  const filterWhere: string[] = ['rn = 1'];
  const filterParams: unknown[] = [];
  if (q) {
    const pattern = `%${escapeSqlLike(q.toLowerCase())}%`;
    filterWhere.push("(LOWER(prompt) LIKE ? ESCAPE '\\' OR LOWER(conversationTitle) LIKE ? ESCAPE '\\')");
    filterParams.push(pattern, pattern);
  }
  if (fromMs !== null) {
    filterWhere.push('createdAtMs >= ?');
    filterParams.push(fromMs);
  }
  if (toMs !== null) {
    filterWhere.push('createdAtMs <= ?');
    filterParams.push(toMs);
  }

  const cteSql = `
    WITH ranked AS (
      SELECT
        gi.url AS url,
        gi.prompt AS prompt,
        gi.character_id AS characterId,
        ch.name AS characterName,
        gi.conversation_id AS conversationId,
        c.title AS conversationTitle,
        gi.message_id AS messageId,
        gi.image_id AS imageId,
        gi.version_id AS versionId,
        gi.created_at AS createdAt,
        gi.created_at_ms AS createdAtMs,
        gi.message_seq AS messageSeq,
        gi.item_order AS itemOrder,
        ROW_NUMBER() OVER (
          PARTITION BY gi.url
          ORDER BY gi.created_at_ms DESC, gi.message_seq DESC, gi.item_order ASC
        ) AS rn,
        COUNT(*) OVER (PARTITION BY gi.url) AS referenceCount
      FROM generated_image_index gi
      INNER JOIN conversations c ON c.id = gi.conversation_id
      INNER JOIN characters ch ON ch.id = gi.character_id
      ${baseWhere.length > 0 ? `WHERE ${baseWhere.join(' AND ')}` : ''}
    ),
    filtered AS (
      SELECT
        url, prompt, characterId, characterName, conversationId, conversationTitle,
        messageId, imageId, versionId, createdAt, createdAtMs, messageSeq, itemOrder, referenceCount
      FROM ranked
      WHERE ${filterWhere.join(' AND ')}
    )
  `;

  const sharedParams = [...baseParams, ...filterParams];
  const totalRow = db.prepare(`${cteSql} SELECT COUNT(*) AS total FROM filtered`).get(...sharedParams) as { total: number };
  const total = totalRow?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const pageRows = db.prepare(`
    ${cteSql}
    SELECT
      url, prompt, characterId, characterName, conversationId, conversationTitle,
      messageId, imageId, versionId, createdAt, referenceCount
    FROM filtered
    ORDER BY createdAtMs DESC, messageSeq DESC, itemOrder ASC
    LIMIT ? OFFSET ?
  `).all(...sharedParams, pageSize, offset) as Array<IndexedRowBase & { characterId: string; characterName: string }>;

  const refsByUrl = loadReferencesByUrls(
    db,
    pageRows.map(row => row.url),
    characterId || undefined,
  );
  const items: GalleryImageItem[] = pageRows.map(row => ({
    url: row.url,
    prompt: row.prompt,
    characterId: row.characterId,
    characterName: row.characterName,
    conversationId: row.conversationId,
    conversationTitle: row.conversationTitle,
    messageId: row.messageId,
    imageId: row.imageId,
    versionId: row.versionId,
    createdAt: row.createdAt,
    referenceCount: row.referenceCount,
    references: refsByUrl.get(row.url) ?? [],
  }));

  return {
    items,
    total,
    page,
    pageSize,
    totalPages,
    hasMore: offset + items.length < total,
  };
}

export function findMessagesByImageUrls(
  db: Database.Database,
  urls: Iterable<string>,
  characterId?: string,
): Array<{ id: string; metadata: string }> {
  ensureGeneratedImageIndex(db);
  const urlList = [...new Set(urls)];
  if (urlList.length === 0) return [];

  const seen = new Map<string, { id: string; metadata: string }>();
  const batchSize = 400;
  for (let offset = 0; offset < urlList.length; offset += batchSize) {
    const batch = urlList.slice(offset, offset + batchSize);
    const placeholders = batch.map(() => '?').join(', ');
    const sql = `
      SELECT DISTINCT m.id, m.metadata
      FROM generated_image_index gi
      INNER JOIN messages m ON m.id = gi.message_id
      WHERE gi.url IN (${placeholders})
        ${characterId ? 'AND gi.character_id = ?' : ''}
    `;
    const params: unknown[] = characterId ? [...batch, characterId] : batch;
    const rows = db.prepare(sql).all(...params) as Array<{ id: string; metadata: string }>;
    for (const row of rows) {
      if (!seen.has(row.id)) seen.set(row.id, row);
    }
  }
  return [...seen.values()];
}
