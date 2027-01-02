import { API_KEY_MASK } from '@/lib/constants';
import { parseJsonResponse } from '@/lib/http';

/** 读哪个接口的模型列表；全部留空时读取当前主接口。 */
export interface ModelListRequest {
  /** 跳过服务端缓存，重新向上游拉取 */
  refresh?: boolean;
  providerId?: string;
  apiBase?: string;
  apiKey?: string;
  /** 密钥留空时，由服务端取哪一份已保存的密钥 */
  credentialSource?: 'embedding' | 'reranker';
}

export interface ModelListResult {
  models: string[];
  /** 拿到了列表但有问题，例如上游连不上、显示的是上次缓存 */
  error: string | null;
}

/** 前端读取模型列表的唯一入口。请求失败时抛出带服务端说明的错误。 */
export async function fetchModelList(request: ModelListRequest = {}, signal?: AbortSignal): Promise<ModelListResult> {
  const { refresh, providerId, apiBase, apiKey, credentialSource } = request;
  // 用 POST 传密钥，避免出现在 URL、访问日志和历史记录里；值为 undefined 的键不会进 JSON
  const data = await parseJsonResponse<{ models?: unknown; error?: string | null }>(await fetch('/api/models', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      refresh,
      provider_id: providerId || undefined,
      api_base: apiBase || undefined,
      // 脱敏占位值不是真实密钥，不能发出去
      api_key: apiKey && apiKey !== API_KEY_MASK ? apiKey : undefined,
      credential_source: credentialSource,
    }),
    signal,
  }));
  return {
    models: Array.isArray(data.models)
      ? data.models.filter((model): model is string => typeof model === 'string' && model.trim() !== '')
      : [],
    error: data.error || null,
  };
}
