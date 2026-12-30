import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { readJsonObject } from '@/lib/request-json';
import { requireAuth } from '@/lib/route-auth';
import { loadSettings } from '@/lib/settings';
import { safeFetch } from '@/lib/ssrf-guard';
import { formatZodFieldErrors, voiceTtsBodySchema } from '@/lib/schemas';

const DEFAULT_OPENAI_API_BASE = 'https://api.openai.com/v1';
const TTS_TIMEOUT_MS = 60_000;

function resolveTtsEndpoint(mode: string, configuredBase: string): string | null {
  const trimmed = configuredBase.trim();
  const base = trimmed || (mode === 'openai' ? DEFAULT_OPENAI_API_BASE : '');
  if (!base) return null;
  const normalized = base.replace(/\/+$/, '');
  if (normalized.endsWith('/audio/speech')) return normalized;
  return `${normalized}/audio/speech`;
}

function resolveSafeAudioContentType(upstreamType: string | null): string {
  const raw = (upstreamType || '').split(';')[0].trim().toLowerCase();
  if (raw.startsWith('audio/') || raw === 'application/octet-stream') {
    return raw;
  }
  return 'audio/mpeg';
}

export async function POST(request: NextRequest) {
  const unauthorized = await requireAuth(request);
  if (unauthorized) return unauthorized;

  const jsonResult = await readJsonObject(request);
  if (!jsonResult.ok) return jsonResult.response;

  const parsed = voiceTtsBodySchema.safeParse(jsonResult.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', fieldErrors: formatZodFieldErrors(parsed.error) },
      { status: 400 },
    );
  }

  const { text, voice: voiceOverride, speed: speedOverride, character_id } = parsed.data;
  const settings = loadSettings();
  const voiceSettings = settings.voice;

  if (voiceSettings.tts_mode === 'browser') {
    return NextResponse.json(
      { error: 'TTS is configured to use browser Web Speech API' },
      { status: 400 },
    );
  }

  const endpoint = resolveTtsEndpoint(voiceSettings.tts_mode, voiceSettings.tts_api_base);
  if (!endpoint) {
    return NextResponse.json(
      { error: 'TTS API base URL is not configured' },
      { status: 400 },
    );
  }

  let charVoiceId = '';
  let charVoiceSpeed: number | undefined;
  if (character_id) {
    const row = getDb()
      .prepare('SELECT voice_id, voice_speed FROM characters WHERE id = ?')
      .get(character_id) as { voice_id?: string; voice_speed?: number } | undefined;
    if (row) {
      charVoiceId = typeof row.voice_id === 'string' ? row.voice_id.trim() : '';
      if (typeof row.voice_speed === 'number' && Number.isFinite(row.voice_speed)) {
        charVoiceSpeed = row.voice_speed;
      }
    }
  }

  const resolvedVoice =
    voiceOverride?.trim()
    || charVoiceId
    || voiceSettings.tts_voice.trim()
    || 'alloy';
  const rawSpeed = speedOverride ?? charVoiceSpeed ?? voiceSettings.tts_speed ?? 1.0;
  const resolvedSpeed = Math.min(4, Math.max(0.25, Math.round(rawSpeed * 100) / 100));
  const resolvedModel = voiceSettings.tts_model.trim() || 'tts-1';

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const apiKey = voiceSettings.tts_api_key.trim();
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  let upstream: Response;
  try {
    upstream = await safeFetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: resolvedModel,
        input: text,
        voice: resolvedVoice,
        speed: resolvedSpeed,
        response_format: 'mp3',
      }),
      signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'TTS upstream request failed';
    const isSsrfBlocked = /私有|保留|内网|地址|协议|不安全|禁止|ALLOW_LOCAL_NETWORK/i.test(message);
    return NextResponse.json(
      { error: isSsrfBlocked ? message : 'Failed to reach TTS endpoint' },
      { status: isSsrfBlocked ? 403 : 502 },
    );
  }

  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => {});
    return NextResponse.json(
      { error: `TTS upstream returned HTTP ${upstream.status}` },
      { status: upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502 },
    );
  }

  const audioBuffer = await upstream.arrayBuffer();
  if (audioBuffer.byteLength === 0) {
    return NextResponse.json({ error: 'TTS upstream returned empty audio' }, { status: 502 });
  }

  return new NextResponse(audioBuffer, {
    status: 200,
    headers: {
      'Content-Type': resolveSafeAudioContentType(upstream.headers.get('content-type')),
      'Cache-Control': 'no-store',
    },
  });
}
