import { NextRequest, NextResponse } from 'next/server';
import { loadSettings } from '@/lib/settings';
import { safeFetch } from '@/lib/ssrf-guard';
import { readJsonObject } from '@/lib/request-json';
import { API_KEY_MASK } from '@/lib/constants';
import { formatZodFieldErrors, naiAccountBodySchema } from '@/lib/schemas';
import { NAI_OFFICIAL_SUBSCRIPTION_URL, parseNaiSubscription } from '@/lib/nai-account';

const QUERY_TIMEOUT_MS = 15_000;
const QUERY_TIMEOUT_MESSAGE = 'NovelAI 账户查询超时';

function isQueryTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/**
 * 查询官方 NovelAI 账户的订阅档位、Anlas 余额与 Opus 免费额度（只读，不扣费）。
 * POST body: { api_key?: string }
 * - 设置页里未保存的新 Key 放在 body 里；留空或为掩码时用已保存的 Key
 * - 用 POST 是为了不让 Key 出现在 URL / access log 里
 * 返回: { account: NaiAccountSummary } 或 { error: string }
 */
export async function POST(request: NextRequest) {
  const body = await readJsonObject(request);
  if (!body.ok) return body.response;
  const parsed = naiAccountBodySchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  const draftKey = parsed.data.api_key?.trim();
  const apiKey = draftKey && draftKey !== API_KEY_MASK
    ? draftKey
    : loadSettings().image_gen?.nai_api_key?.trim() || '';
  if (!apiKey) {
    return NextResponse.json({ error: '请先填写 NAI API Key' }, { status: 400 });
  }

  let response: Response;
  try {
    response = await safeFetch(NAI_OFFICIAL_SUBSCRIPTION_URL, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
    });
  } catch (err) {
    return NextResponse.json(
      { error: isQueryTimeout(err) ? QUERY_TIMEOUT_MESSAGE : 'NovelAI 账户查询失败' },
      { status: 502 },
    );
  }

  if (response.status === 401 || response.status === 403) {
    return NextResponse.json(
      { error: `NovelAI 拒绝了这个 Key（HTTP ${response.status}），请检查是否填对或已失效` },
      { status: 502 },
    );
  }
  if (!response.ok) {
    return NextResponse.json({ error: `NovelAI 账户查询失败（HTTP ${response.status}）` }, { status: 502 });
  }

  let data: unknown = null;
  try {
    data = await response.json();
  } catch (err) {
    if (isQueryTimeout(err)) {
      return NextResponse.json({ error: QUERY_TIMEOUT_MESSAGE }, { status: 502 });
    }
  }
  const account = parseNaiSubscription(data);
  if (!account) {
    return NextResponse.json({ error: 'NovelAI 返回的账户信息无法识别' }, { status: 502 });
  }
  return NextResponse.json({ account });
}
