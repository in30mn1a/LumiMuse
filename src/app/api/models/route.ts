import { createHash } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { loadSettings } from '@/lib/settings';
import { safeFetch } from '@/lib/ssrf-guard';
import {
  cancelResponseBody,
  MAX_SMALL_JSON_RESPONSE_BYTES,
  readBoundedJson,
} from '@/lib/bounded-response';
import { API_KEY_MASK } from '@/lib/constants';

const CACHE_TTL_MS = 30 * 60 * 1000; // 30 分钟

interface ModelsRequestParams {
  apiBase: string;
  apiKey: string;
  forceRefresh: boolean;
}

type PostParamsResult =
  | { params: ModelsRequestParams }
  | { response: NextResponse };

type CredentialSource = 'chat' | 'embedding' | 'reranker';

interface ModelsPostBody {
  api_base?: string;
  api_key?: string;
  refresh?: boolean;
  credential_source?: CredentialSource;
  provider_id?: string;
}

/**
 * 解析模型列表请求参数：
 * - GET 仅支持 refresh 标志，api_base/api_key 必须从已保存的 settings 中读取（避免敏感信息进 URL）
 * - POST 允许 body 中传入临时凭证（用于设置页未保存时试连），仅在请求生命周期内使用，不会落 URL
 */
function readGetParams(request: NextRequest): ModelsRequestParams {
  const settings = loadSettings();
  return {
    apiBase: settings.api_base || '',
    apiKey: settings.api_key || '',
    forceRefresh: request.nextUrl.searchParams.get('refresh') === '1',
  };
}

async function readPostParams(request: NextRequest): Promise<PostParamsResult> {
  let body: ModelsPostBody = {};
  const rawBody = await request.text();
  if (rawBody.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return { response: NextResponse.json({ models: [], error: '请求体不是有效 JSON' }, { status: 400 }) };
    }
    // 合法 JSON 不等于合法形状：null / 数组 / 标量，或字符串字段传了别的类型，
    // 下面的 .trim() 与字符串拼接会抛 TypeError 变成 500。
    if (!isValidPostBody(parsed)) {
      return { response: NextResponse.json({ models: [], error: '请求体格式无效' }, { status: 400 }) };
    }
    body = parsed;
  }
  const forceRefresh = body.refresh === true;
  const providerId = body.provider_id?.trim();
  if (providerId) {
    const provider = readProviderParams(providerId);
    return {
      params: {
        apiBase: provider?.api_base || '',
        apiKey: provider?.api_key || '',
        forceRefresh,
      },
    };
  }

  const settings = loadSettings();
  const apiBase = body.api_base || settings.api_base || '';
  const apiKey = resolvePostApiKey(settings, apiBase, body);
  return {
    params: {
      apiBase,
      apiKey,
      forceRefresh,
    },
  };
}

function isValidPostBody(value: unknown): value is ModelsPostBody {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return ['api_base', 'api_key', 'provider_id'].every(
    field => record[field] == null || typeof record[field] === 'string',
  );
}

function readProviderParams(providerId: string): { api_base: string; api_key: string; model: string } | undefined {
  return getDb()
    .prepare('SELECT api_base, api_key, model FROM api_providers WHERE id = ?')
    .get(providerId) as { api_base: string; api_key: string; model: string } | undefined;
}

function sameApiBase(a: string | undefined, b: string | undefined): boolean {
  const normalize = (value: string | undefined) => (value || '').trim().replace(/\/+$/, '');
  return normalize(a) !== '' && normalize(a) === normalize(b);
}

function resolvePostApiKey(
  settings: ReturnType<typeof loadSettings>,
  apiBase: string,
  body: { api_key?: string; credential_source?: CredentialSource },
): string {
  if (body.api_key && body.api_key !== API_KEY_MASK) return body.api_key;

  const engine = settings.memory_engine;
  if (
    body.credential_source === 'embedding' &&
    sameApiBase(apiBase, engine.embedding_api_base)
  ) {
    return engine.embedding_api_key || '';
  }
  if (
    body.credential_source === 'reranker' &&
    sameApiBase(apiBase, engine.reranker_api_base)
  ) {
    return engine.reranker_api_key || '';
  }
  if (sameApiBase(apiBase, settings.api_base)) return settings.api_key || '';

  if (sameApiBase(apiBase, engine.embedding_api_base)) return engine.embedding_api_key || '';
  if (sameApiBase(apiBase, engine.reranker_api_base)) return engine.reranker_api_key || '';

  return '';
}

async function handle(params: ModelsRequestParams): Promise<NextResponse> {
  const { apiBase, apiKey, forceRefresh } = params;
  if (!apiBase || !apiKey) {
    return NextResponse.json({ models: [], error: '请先配置 API 地址和密钥' }, { status: 400 });
  }

  const db = getDb();
  // 缓存归属到「api_base + 密钥指纹」：同一地址下不同 key 可见的模型可能不同（中转站按 key 分组），
  // 也可能根本无效；只按 api_base 命中会让错误的 key 试连时拿到别的 key 的列表、看起来像成功。
  const keyHash = createHash('sha256').update(apiKey).digest('hex');

  // 读缓存
  if (!forceRefresh) {
    const cached = db.prepare('SELECT models, cached_at FROM model_cache WHERE api_base = ? AND key_hash = ?').get(apiBase, keyHash) as
      | { models: string; cached_at: string }
      | undefined;
    if (cached) {
      const age = Date.now() - new Date(cached.cached_at).getTime();
      if (age < CACHE_TTL_MS) {
        return NextResponse.json({ models: JSON.parse(cached.models), error: null, cached: true });
      }
    }
  }

  // 拉取最新列表
  try {
    const timeoutSignal = AbortSignal.timeout(10000);
    const res = await safeFetch(`${apiBase}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: timeoutSignal,
    });
    if (!res.ok) {
      cancelResponseBody(res);
      return NextResponse.json(
        { models: [], error: `获取模型列表失败（上游状态 ${res.status}）` },
        { status: 502 },
      );
    }
    const data = await readBoundedJson<{
      data?: Array<{ id: string } | string>;
      models?: Array<{ id: string } | string>;
    }>(res, MAX_SMALL_JSON_RESPONSE_BYTES, {
      signal: timeoutSignal,
      label: '模型列表响应',
    });
    const models: string[] = (data.data || data.models || [])
      .map((m: { id: string } | string) => typeof m === 'string' ? m : m.id)
      .sort();

    // 写入缓存
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO model_cache (api_base, models, cached_at, key_hash)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(api_base) DO UPDATE SET models = excluded.models, cached_at = excluded.cached_at, key_hash = excluded.key_hash
    `).run(apiBase, JSON.stringify(models), now, keyHash);

    return NextResponse.json({ models, error: null, cached: false });
  } catch {
    // 拉取失败时尝试返回旧缓存
    const stale = db.prepare('SELECT models FROM model_cache WHERE api_base = ? AND key_hash = ?').get(apiBase, keyHash) as
      | { models: string }
      | undefined;
    if (stale) {
      return NextResponse.json({ models: JSON.parse(stale.models), error: '网络错误，显示上次缓存', cached: true });
    }
    return NextResponse.json({ models: [], error: '无法连接模型服务' }, { status: 502 });
  }
}

export async function GET(request: NextRequest) {
  return handle(readGetParams(request));
}

export async function POST(request: NextRequest) {
  const result = await readPostParams(request);
  if ('response' in result) return result.response;
  return handle(result.params);
}
