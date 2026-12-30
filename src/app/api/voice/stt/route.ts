import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/route-auth';
import { loadSettings } from '@/lib/settings';
import { safeFetch } from '@/lib/ssrf-guard';

const DEFAULT_OPENAI_API_BASE = 'https://api.openai.com/v1';
const STT_TIMEOUT_MS = 60_000;
export const MAX_STT_AUDIO_BYTES = 10 * 1024 * 1024; // 10 MB

const ALLOWED_AUDIO_MIMES = new Set([
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/flac',
  'audio/x-flac',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'video/webm',
]);

function normalizeMime(rawType: string): string {
  return (rawType || '').split(';')[0].trim().toLowerCase();
}

function resolveSttEndpoint(mode: string, configuredBase: string): string | null {
  const trimmed = configuredBase.trim();
  const base = trimmed || (mode === 'openai' ? DEFAULT_OPENAI_API_BASE : '');
  if (!base) return null;
  const normalized = base.replace(/\/+$/, '');
  if (normalized.endsWith('/audio/transcriptions')) return normalized;
  return `${normalized}/audio/transcriptions`;
}

export async function POST(request: NextRequest) {
  const unauthorized = await requireAuth(request);
  if (unauthorized) return unauthorized;

  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  if (!contentType.startsWith('multipart/form-data')) {
    return NextResponse.json(
      { error: 'Expected multipart/form-data audio upload' },
      { status: 415 },
    );
  }

  const contentLength = Number(request.headers.get('content-length') || '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_STT_AUDIO_BYTES) {
    return NextResponse.json(
      { error: 'Audio file is too large (max 10MB)' },
      { status: 413 },
    );
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json({ error: 'Invalid multipart form data' }, { status: 400 });
  }

  const rawFile = formData.get('file');
  if (!(rawFile instanceof File)) {
    return NextResponse.json({ error: 'Missing audio file' }, { status: 400 });
  }

  if (rawFile.size <= 0) {
    return NextResponse.json({ error: 'Audio file is empty' }, { status: 400 });
  }

  if (rawFile.size > MAX_STT_AUDIO_BYTES) {
    return NextResponse.json(
      { error: 'Audio file is too large (max 10MB)' },
      { status: 413 },
    );
  }

  const mime = normalizeMime(rawFile.type);
  if (!ALLOWED_AUDIO_MIMES.has(mime)) {
    return NextResponse.json(
      { error: 'Unsupported audio content type' },
      { status: 400 },
    );
  }

  const settings = loadSettings();
  const voiceSettings = settings.voice;

  if (voiceSettings.stt_mode === 'browser') {
    return NextResponse.json(
      { error: 'STT is configured to use browser Web Speech API' },
      { status: 400 },
    );
  }

  const endpoint = resolveSttEndpoint(voiceSettings.stt_mode, voiceSettings.stt_api_base);
  if (!endpoint) {
    return NextResponse.json(
      { error: 'STT API base URL is not configured' },
      { status: 400 },
    );
  }

  const outbound = new FormData();
  const audioBytes = await rawFile.arrayBuffer();
  const safeName = (rawFile.name || 'recording.webm').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'recording.webm';
  outbound.append('file', new Blob([audioBytes], { type: mime }), safeName);
  outbound.append('model', voiceSettings.stt_model.trim() || 'whisper-1');

  const languageOverride = formData.get('language');
  const resolvedLanguage = (
    (typeof languageOverride === 'string' && languageOverride.trim())
    || voiceSettings.stt_language.trim()
  ).slice(0, 32);
  if (resolvedLanguage) {
    outbound.append('language', resolvedLanguage);
  }

  const headers: Record<string, string> = {};
  const apiKey = voiceSettings.stt_api_key.trim();
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  let upstream: Response;
  try {
    upstream = await safeFetch(endpoint, {
      method: 'POST',
      headers,
      body: outbound,
      signal: AbortSignal.timeout(STT_TIMEOUT_MS),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'STT upstream request failed';
    const isSsrfBlocked = /私有|保留|内网|地址|协议|不安全|禁止|ALLOW_LOCAL_NETWORK/i.test(message);
    return NextResponse.json(
      { error: isSsrfBlocked ? message : 'Failed to reach STT endpoint' },
      { status: isSsrfBlocked ? 403 : 502 },
    );
  }

  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => {});
    return NextResponse.json(
      { error: `STT upstream returned HTTP ${upstream.status}` },
      { status: upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502 },
    );
  }

  const upstreamType = (upstream.headers.get('content-type') || '').toLowerCase();
  if (upstreamType.includes('application/json')) {
    try {
      const data = await upstream.json() as { text?: unknown };
      const text = typeof data.text === 'string' ? data.text.trim() : '';
      return NextResponse.json({ text });
    } catch {
      return NextResponse.json({ error: 'Invalid JSON from STT upstream' }, { status: 502 });
    }
  }

  const plainText = (await upstream.text()).trim();
  return NextResponse.json({ text: plainText });
}
