import { DEFAULT_VOICE_SETTINGS, type VoiceSettings } from '@/types';
import { stripMarkdownForSpeech } from '@/lib/voice-text';

export type VoicePlaybackStatus = 'idle' | 'loading' | 'playing' | 'paused';

export interface VoicePlaybackState {
  messageId: string | null;
  status: VoicePlaybackStatus;
}

export interface PlayVoiceOptions {
  messageId: string;
  text: string;
  voiceSettings?: VoiceSettings | null;
  characterId?: string;
  voiceId?: string;
  speed?: number;
  language?: string;
  fetchImpl?: typeof fetch;
}

export type PlayVoiceResult =
  | { status: 'started' }
  | { status: 'autoplay_blocked' }
  | { status: 'empty' }
  | { status: 'unsupported' }
  | { status: 'error'; error: string };

const MAX_CACHE_ENTRIES = 50;

/**
 * In-memory LRU cache for synthesized audio blobs during the active browser session.
 * Prevents duplicate billing and latency when replaying the same message.
 */
export class VoiceAudioCache {
  private readonly store = new Map<string, Blob>();
  private readonly maxEntries: number;

  constructor(maxEntries = MAX_CACHE_ENTRIES) {
    this.maxEntries = maxEntries;
  }

  get(key: string): Blob | undefined {
    const existing = this.store.get(key);
    if (!existing) return undefined;
    // Refresh recency for LRU
    this.store.delete(key);
    this.store.set(key, existing);
    return existing;
  }

  set(key: string, blob: Blob): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, blob);
  }

  has(key: string): boolean {
    return this.store.has(key);
  }

  clear(): void {
    this.store.clear();
  }

  get size(): number {
    return this.store.size;
  }
}

export function shouldUseBrowserTts(voiceSettings?: VoiceSettings | null): boolean {
  const settings = voiceSettings ?? DEFAULT_VOICE_SETTINGS;
  if (settings.tts_mode === 'browser') return true;
  if (settings.tts_mode === 'custom' && !settings.tts_api_base.trim()) return true;
  return false;
}

export function buildVoiceCacheKey(params: {
  mode: string;
  model: string;
  voice: string;
  speed: number;
  text: string;
}): string {
  return `${params.mode}|${params.model}|${params.voice}|${params.speed.toFixed(2)}|${params.text}`;
}

export async function fetchOrCacheTtsBlob(
  cache: VoiceAudioCache,
  params: {
    text: string;
    voiceSettings: VoiceSettings;
    characterId?: string;
    voiceId?: string;
    speed?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  },
): Promise<Blob> {
  const voice = params.voiceId?.trim() || params.voiceSettings.tts_voice.trim() || 'alloy';
  const rawSpeed = params.speed ?? params.voiceSettings.tts_speed ?? 1.0;
  const speed = Math.min(4, Math.max(0.25, Math.round(rawSpeed * 100) / 100));
  const model = params.voiceSettings.tts_model.trim() || 'tts-1';

  const cacheKey = buildVoiceCacheKey({
    mode: params.voiceSettings.tts_mode,
    model,
    voice,
    speed,
    text: params.text,
  });

  const cached = cache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const doFetch = params.fetchImpl ?? fetch;
  const response = await doFetch('/api/voice/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: params.text,
      voice,
      speed,
      ...(params.characterId ? { character_id: params.characterId } : {}),
    }),
    signal: params.signal,
  });

  if (!response.ok) {
    let errorMessage = `HTTP ${response.status}`;
    try {
      const data = await response.json() as { error?: string };
      if (typeof data.error === 'string' && data.error.trim()) {
        errorMessage = data.error.trim();
      }
    } catch {
      // ignore non-JSON error body
    }
    throw new Error(errorMessage);
  }

  const blob = await response.blob();
  if (blob.size === 0) {
    throw new Error('Empty audio response');
  }

  cache.set(cacheKey, blob);
  return blob;
}

type StateListener = (state: VoicePlaybackState) => void;

/**
 * Single-active-playback controller shared across the app (chat + character preview).
 * Starting a new message or stopping immediately cancels any active audio or speech synthesis.
 */
class VoicePlayerController {
  readonly cache = new VoiceAudioCache();
  private state: VoicePlaybackState = { messageId: null, status: 'idle' };
  private readonly listeners = new Set<StateListener>();
  private audioEl: HTMLAudioElement | null = null;
  private objectUrl: string | null = null;
  private abortController: AbortController | null = null;
  private speechActive = false;
  private runId = 0;

  getState(): VoicePlaybackState {
    return this.state;
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setState(next: VoicePlaybackState): void {
    this.state = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  stop(): void {
    this.runId += 1;
    this.cleanupActiveMedia();
    if (this.state.status !== 'idle' || this.state.messageId !== null) {
      this.setState({ messageId: null, status: 'idle' });
    }
  }

  pause(): void {
    if (this.state.status !== 'playing') return;
    if (this.audioEl) {
      this.audioEl.pause();
      this.setState({ ...this.state, status: 'paused' });
      return;
    }
    if (this.speechActive && typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.pause();
        this.setState({ ...this.state, status: 'paused' });
      } catch {
        // Fallback: stop if pause is unsupported
        this.stop();
      }
    }
  }

  resume(): void {
    if (this.state.status !== 'paused') return;
    if (this.audioEl) {
      void this.audioEl.play().then(() => {
        this.setState({ ...this.state, status: 'playing' });
      }).catch(() => {
        this.stop();
      });
      return;
    }
    if (this.speechActive && typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.resume();
        this.setState({ ...this.state, status: 'playing' });
      } catch {
        this.stop();
      }
    }
  }

  private cleanupActiveMedia(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    if (this.audioEl) {
      this.audioEl.onended = null;
      this.audioEl.onerror = null;
      this.audioEl.onpause = null;
      this.audioEl.onplay = null;
      try {
        this.audioEl.pause();
        this.audioEl.src = '';
      } catch {
        // ignore cleanup errors
      }
      this.audioEl = null;
    }
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    if (this.speechActive && typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore cancel errors
      }
    }
    this.speechActive = false;
  }

  async play(options: PlayVoiceOptions): Promise<PlayVoiceResult> {
    const cleanText = stripMarkdownForSpeech(options.text);
    if (!cleanText) {
      return { status: 'empty' };
    }

    // Stop any previous playback first (single active audio rule)
    this.cleanupActiveMedia();
    const myRunId = ++this.runId;
    const settings = options.voiceSettings ?? DEFAULT_VOICE_SETTINGS;

    if (shouldUseBrowserTts(settings)) {
      return this.playWithBrowserSpeech(myRunId, options.messageId, cleanText, options);
    }

    this.setState({ messageId: options.messageId, status: 'loading' });
    const controller = new AbortController();
    this.abortController = controller;

    let blob: Blob;
    try {
      blob = await fetchOrCacheTtsBlob(this.cache, {
        text: cleanText,
        voiceSettings: settings,
        characterId: options.characterId,
        voiceId: options.voiceId,
        speed: options.speed,
        signal: controller.signal,
        fetchImpl: options.fetchImpl,
      });
    } catch (err) {
      if (myRunId !== this.runId || controller.signal.aborted) {
        return { status: 'error', error: 'Cancelled' };
      }
      this.setState({ messageId: null, status: 'idle' });
      return { status: 'error', error: err instanceof Error ? err.message : 'TTS request failed' };
    }

    if (myRunId !== this.runId) {
      return { status: 'error', error: 'Cancelled' };
    }

    const url = URL.createObjectURL(blob);
    this.objectUrl = url;
    const audio = new Audio(url);
    this.audioEl = audio;

    audio.onended = () => {
      if (myRunId !== this.runId) return;
      this.cleanupActiveMedia();
      this.setState({ messageId: null, status: 'idle' });
    };
    audio.onerror = () => {
      if (myRunId !== this.runId) return;
      this.cleanupActiveMedia();
      this.setState({ messageId: null, status: 'idle' });
    };

    try {
      await audio.play();
      if (myRunId !== this.runId) return { status: 'error', error: 'Cancelled' };
      this.setState({ messageId: options.messageId, status: 'playing' });
      return { status: 'started' };
    } catch (err) {
      const isAutoplayBlocked =
        err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'AbortError');
      if (myRunId !== this.runId) return { status: 'error', error: 'Cancelled' };
      this.cleanupActiveMedia();
      this.setState({ messageId: null, status: 'idle' });
      if (isAutoplayBlocked) {
        return { status: 'autoplay_blocked' };
      }
      return { status: 'error', error: err instanceof Error ? err.message : 'Audio playback failed' };
    }
  }

  private playWithBrowserSpeech(
    myRunId: number,
    messageId: string,
    cleanText: string,
    options: PlayVoiceOptions,
  ): PlayVoiceResult {
    if (typeof window === 'undefined' || !('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') {
      this.setState({ messageId: null, status: 'idle' });
      return { status: 'unsupported' };
    }

    const utterance = new SpeechSynthesisUtterance(cleanText);
    const settings = options.voiceSettings ?? DEFAULT_VOICE_SETTINGS;
    const rawSpeed = options.speed ?? settings.tts_speed ?? 1.0;
    utterance.rate = Math.min(4, Math.max(0.25, rawSpeed));

    const targetVoice = (options.voiceId || settings.tts_voice || '').trim().toLowerCase();
    const voices = window.speechSynthesis.getVoices();
    if (targetVoice && voices.length > 0) {
      const matched = voices.find(
        v => v.name.toLowerCase() === targetVoice || v.voiceURI.toLowerCase() === targetVoice,
      ) ?? voices.find(v => v.name.toLowerCase().includes(targetVoice));
      if (matched) {
        utterance.voice = matched;
      }
    }
    if (options.language) {
      utterance.lang = options.language;
    }

    utterance.onend = () => {
      if (myRunId !== this.runId) return;
      this.speechActive = false;
      this.setState({ messageId: null, status: 'idle' });
    };
    utterance.onerror = (event) => {
      if (myRunId !== this.runId) return;
      this.speechActive = false;
      this.setState({ messageId: null, status: 'idle' });
      // `not-allowed` happens when autoplay is blocked before user gesture
      if (event.error === 'not-allowed') {
        return;
      }
    };

    try {
      window.speechSynthesis.cancel();
      this.speechActive = true;
      this.setState({ messageId, status: 'playing' });
      window.speechSynthesis.speak(utterance);
      return { status: 'started' };
    } catch (err) {
      this.speechActive = false;
      this.setState({ messageId: null, status: 'idle' });
      return { status: 'error', error: err instanceof Error ? err.message : 'Browser speech failed' };
    }
  }
}

export const voicePlayer = new VoicePlayerController();
