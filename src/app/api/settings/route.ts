import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import {
  enqueueUnindexedMemoryEmbeddings,
  ensureMemoryEmbeddingTables,
} from '@/lib/memory-embeddings';
import { triggerMemoryIndexProcessing } from '@/lib/memory-index-trigger';
import { loadSettings } from '@/lib/settings';
import { resolveMemoryRuntimePolicy } from '@/lib/memory-runtime-policy';
import { DEFAULT_SETTINGS, Settings, type MemoryEngineSettings, type WebSearchProviderId, type WebSearchSettings } from '@/types';
import { API_KEY_MASK } from '@/lib/constants';
import { formatZodFieldErrors, settingsUpdateSchema } from '@/lib/schemas';
import { requireAuth } from '@/lib/route-auth';
import { structuredLog } from '@/lib/structured-log';


// 对设置中的敏感密钥做脱敏，返回可安全回传给前端的结构。
// GET 与 PUT 共用此函数，避免两处脱敏逻辑漂移导致明文密钥泄漏。
function maskSettings(settings: Settings): Settings {
  return {
    ...settings,
    api_key: settings.api_key ? API_KEY_MASK : '',
    image_gen: settings.image_gen ? {
      ...settings.image_gen,
      nai_api_key: settings.image_gen.nai_api_key ? API_KEY_MASK : '',
      nai_custom_api_key: settings.image_gen.nai_custom_api_key ? API_KEY_MASK : '',
      custom_api_key: settings.image_gen.custom_api_key ? API_KEY_MASK : '',
    } : settings.image_gen,
    memory_engine: settings.memory_engine ? {
      ...settings.memory_engine,
      embedding_api_key: settings.memory_engine.embedding_api_key ? API_KEY_MASK : '',
      reranker_api_key: settings.memory_engine.reranker_api_key ? API_KEY_MASK : '',
    } : settings.memory_engine,
    web_search: settings.web_search ? {
      ...settings.web_search,
      api_keys: Object.fromEntries(
        Object.entries(settings.web_search.api_keys).map(([id, key]) => [id, key ? API_KEY_MASK : '']),
      ) as WebSearchSettings['api_keys'],
    } : settings.web_search,
  };
}

export async function GET(request: NextRequest) {
  const unauthorized = await requireAuth(request);
  if (unauthorized) return unauthorized;

  return NextResponse.json(maskSettings(loadSettings()));
}

export async function PUT(request: NextRequest) {
  const unauthorized = await requireAuth(request);
  if (unauthorized) return unauthorized;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = settingsUpdateSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 }
    );
  }

  const updates = parsed.data as Partial<Settings>;
  const db = getDb();
  const upsert = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  const currentSettings = loadSettings();

  // 处理 image_gen 中的密钥掩码
  if (updates.image_gen) {
    const currentImgGen = currentSettings.image_gen;
    const incomingImgGen = updates.image_gen;

    updates.image_gen = {
      ...currentImgGen,
      ...incomingImgGen,
    };
    if (updates.image_gen.nai_api_key === API_KEY_MASK) {
      updates.image_gen.nai_api_key = currentImgGen?.nai_api_key || '';
    }
    // 与 api_base / embedding / reranker 同一策略：自定义地址换了又没给新密钥时清空旧密钥，
    // 否则旧密钥会以 Bearer 头发往新地址
    for (const [urlField, keyField] of [
      ['custom_url', 'custom_api_key'],
      ['nai_custom_url', 'nai_custom_api_key'],
    ] as const) {
      const isUrlChanging =
        typeof incomingImgGen[urlField] === 'string' &&
        incomingImgGen[urlField] !== currentImgGen?.[urlField];
      const providesNewKey =
        typeof incomingImgGen[keyField] === 'string' &&
        incomingImgGen[keyField] !== API_KEY_MASK;
      if (isUrlChanging && !providesNewKey) {
        updates.image_gen[keyField] = '';
      } else if (updates.image_gen[keyField] === API_KEY_MASK) {
        updates.image_gen[keyField] = currentImgGen?.[keyField] || '';
      }
    }
  }
  if (updates.memory_engine) {
    const currentMemoryEngine = currentSettings.memory_engine;
    const incomingMemoryEngine = updates.memory_engine;
    const isEmbeddingBaseChanging =
      typeof incomingMemoryEngine.embedding_api_base === 'string' &&
      incomingMemoryEngine.embedding_api_base !== currentMemoryEngine?.embedding_api_base;
    const providesNewEmbeddingKey =
      typeof incomingMemoryEngine.embedding_api_key === 'string' &&
      incomingMemoryEngine.embedding_api_key !== API_KEY_MASK;
    const isRerankerBaseChanging =
      typeof incomingMemoryEngine.reranker_api_base === 'string' &&
      incomingMemoryEngine.reranker_api_base !== currentMemoryEngine?.reranker_api_base;
    const providesNewRerankerKey =
      typeof incomingMemoryEngine.reranker_api_key === 'string' &&
      incomingMemoryEngine.reranker_api_key !== API_KEY_MASK;

    updates.memory_engine = {
      ...currentMemoryEngine,
      ...incomingMemoryEngine,
    };
    if (isEmbeddingBaseChanging && !providesNewEmbeddingKey) {
      updates.memory_engine.embedding_api_key = '';
    } else if (updates.memory_engine.embedding_api_key === API_KEY_MASK) {
      updates.memory_engine.embedding_api_key = currentMemoryEngine?.embedding_api_key || '';
    }
    if (isRerankerBaseChanging && !providesNewRerankerKey) {
      updates.memory_engine.reranker_api_key = '';
    } else if (updates.memory_engine.reranker_api_key === API_KEY_MASK) {
      updates.memory_engine.reranker_api_key = currentMemoryEngine?.reranker_api_key || '';
    }
    // embedding_dimension：0 表示使用模型默认维度（不发送 dimensions 参数）。
    // 保存时只确保非负整数，允许 0。
    if (updates.memory_engine.embedding_dimension !== undefined) {
      const dimension = Math.floor(Number(updates.memory_engine.embedding_dimension));
      updates.memory_engine.embedding_dimension = Number.isFinite(dimension) ? Math.max(0, dimension) : 0;
    }
  }

  if (updates.web_search) {
    const currentWebSearch = currentSettings.web_search;
    // 密钥按来源逐个合并：只回写了部分来源时其余保留，回写掩码时保留库中原值。
    // 部署后还没刷新的旧页面只会提交 api_key，当作 DeepSeek 的密钥，不能显示保存成功却没生效。
    const { api_key: legacyKey, ...incomingWebSearch } = updates.web_search as Partial<WebSearchSettings> & { api_key?: string };
    const incomingKeys = { ...incomingWebSearch.api_keys };
    if (incomingKeys.deepseek === undefined && legacyKey !== undefined) incomingKeys.deepseek = legacyKey;
    const api_keys = { ...currentWebSearch.api_keys };
    for (const [id, key] of Object.entries(incomingKeys) as [WebSearchProviderId, string | undefined][]) {
      if (typeof key === 'string' && key !== API_KEY_MASK) api_keys[id] = key;
    }
    updates.web_search = { ...currentWebSearch, ...incomingWebSearch, api_keys };
  }

  // ── 跨 provider 密钥保护 ─────────────────────────────────────
  // 当 api_base 被切换到不同地址时，旧 api_key 不应再被发往新 base，
  // 否则会出现"旧账号密钥发到了陌生供应商"的跨账号泄漏窗口。
  // 策略：检测 api_base 变化，若客户端未在同一请求中显式提供新 api_key
  // （或仍是掩码 '********'，意味着保留旧值），则强制将 api_key 清空。
  // 客户端必须主动重新填入新 base 对应的 key 才能继续调用 LLM。
  const isApiBaseChanging =
    typeof updates.api_base === 'string' && updates.api_base !== currentSettings.api_base;
  const providesNewApiKey =
    typeof updates.api_key === 'string' && updates.api_key !== API_KEY_MASK;
  const shouldClearApiKey = isApiBaseChanging && !providesNewApiKey;

  const transaction = db.transaction(() => {
    for (const [key, value] of Object.entries(updates)) {
      if (!(key in DEFAULT_SETTINGS)) continue;
      // api_key === MASK 表示客户端要求保留旧值，不写入
      if (key === 'api_key' && value === API_KEY_MASK) continue;
      if (typeof value === 'number' && !Number.isFinite(value)) continue;
      upsert.run(key, JSON.stringify(value));
    }
    // api_base 切换且无新 key 时，强制清空旧 key
    // 必须在循环之后执行，避免被本次 updates 中遗留的 api_key 字段覆盖
    if (shouldClearApiKey) {
      upsert.run('api_key', JSON.stringify(''));
    }
  });

  transaction();

  const nextSettings = loadSettings();
  const memoryIndexBackfill = maybeBackfillMemoryIndexAfterSettingsChange(
    currentSettings.memory_engine,
    nextSettings.memory_engine,
  );

  // 与 GET 保持一致的脱敏结构，避免明文密钥随写入响应回流到前端
  return NextResponse.json({
    ...maskSettings(nextSettings),
    memory_index_backfill: memoryIndexBackfill,
  });
}

function isEmbeddingIndexRunnable(engine: MemoryEngineSettings | undefined): boolean {
  if (
    !engine
    || !resolveMemoryRuntimePolicy({ memory_engine: engine, limit_inject: false }).indexEnabled
    || engine.allow_external_memory_payloads === false
  ) return false;
  return Boolean(engine.embedding_api_base?.trim() && engine.embedding_model?.trim());
}

/**
 * 开启 embedding / 切换模型或维度后，自动为当前 target 补齐未索引的活跃记忆。
 * 不会删除旧模型索引行（可用「清理其他模型索引」）。
 */
function maybeBackfillMemoryIndexAfterSettingsChange(
  previousEngine: MemoryEngineSettings | undefined,
  nextEngine: MemoryEngineSettings,
): { queued: number; processing_started: boolean; reason: string | null } {
  if (!isEmbeddingIndexRunnable(nextEngine)) {
    return { queued: 0, processing_started: false, reason: null };
  }

  const becameRunnable = !isEmbeddingIndexRunnable(previousEngine);
  const previousModel = previousEngine?.embedding_model?.trim() || '';
  const nextModel = nextEngine.embedding_model.trim();
  const previousDimension = Math.floor(Number(previousEngine?.embedding_dimension || 0));
  const nextDimension = Math.floor(Number(nextEngine.embedding_dimension || 0));
  const targetChanged = previousModel !== nextModel || previousDimension !== nextDimension;

  if (!becameRunnable && !targetChanged) {
    return { queued: 0, processing_started: false, reason: null };
  }

  try {
    const db = getDb();
    ensureMemoryEmbeddingTables(db);
    const queued = enqueueUnindexedMemoryEmbeddings(undefined, {
      provider: 'openai-compatible',
      model: nextModel,
      dimension: nextDimension,
      db,
    });
    const processing_started = queued > 0 ? triggerMemoryIndexProcessing() : false;
    return {
      queued,
      processing_started,
      reason: becameRunnable ? 'index_enabled' : 'target_changed',
    };
  } catch (error) {
    structuredLog('error', 'memory.index.auto_backfill_failed', {
      operation: 'settings_auto_backfill',
      status: 'failed',
    }, error);
    return { queued: 0, processing_started: false, reason: null };
  }
}
