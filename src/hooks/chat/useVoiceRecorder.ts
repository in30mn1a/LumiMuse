'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_VOICE_SETTINGS, type VoiceSettings } from '@/types';

export type VoiceRecordingStatus = 'idle' | 'recording' | 'transcribing';

interface SpeechRecognitionEventLike {
  results: ArrayLike<{
    isFinal?: boolean;
    0?: { transcript?: string };
  }>;
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getBrowserSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

export function shouldUseBrowserStt(voiceSettings?: VoiceSettings | null): boolean {
  const settings = voiceSettings ?? DEFAULT_VOICE_SETTINGS;
  if (settings.stt_mode === 'browser') return true;
  if (settings.stt_mode === 'custom' && !settings.stt_api_base.trim()) return true;
  return false;
}

function pickRecorderMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/mp4',
  ];
  return candidates.find(type => MediaRecorder.isTypeSupported(type)) ?? '';
}

function extensionForMime(mime: string): string {
  const base = mime.split(';')[0].trim().toLowerCase();
  if (base === 'audio/ogg') return 'ogg';
  if (base === 'audio/mp4') return 'm4a';
  if (base === 'audio/mpeg' || base === 'audio/mp3') return 'mp3';
  if (base === 'audio/wav' || base === 'audio/x-wav') return 'wav';
  return 'webm';
}

export function useVoiceRecorder(options: {
  voiceSettings?: VoiceSettings | null;
  appLanguage: 'zh' | 'en';
  onBeforeRecord?: () => void;
  onTranscript: (text: string) => void;
  onError?: (message: string) => void;
  unsupportedMessage: string;
  micPermissionErrorMessage: string;
}) {
  const {
    voiceSettings,
    appLanguage,
    onBeforeRecord,
    onTranscript,
    onError,
    unsupportedMessage,
    micPermissionErrorMessage,
  } = options;

  const [status, setStatus] = useState<VoiceRecordingStatus>('idle');
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const transcriptBufferRef = useRef<string>('');
  const mountedRef = useRef(true);

  const stopTracks = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        try { recorderRef.current.stop(); } catch { /* ignore */ }
      }
      recorderRef.current = null;
      stopTracks();
      if (recognitionRef.current) {
        try { recognitionRef.current.abort(); } catch { /* ignore */ }
        recognitionRef.current = null;
      }
    };
  }, [stopTracks]);

  const stopRecording = useCallback(() => {
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        recognitionRef.current = null;
        if (mountedRef.current) setStatus('idle');
      }
      return;
    }
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      try {
        recorderRef.current.stop();
      } catch {
        recorderRef.current = null;
        stopTracks();
        if (mountedRef.current) setStatus('idle');
      }
    }
  }, [stopTracks]);

  const startRecording = useCallback(async () => {
    if (status !== 'idle') return;
    // Stop any active TTS playback before starting microphone recording
    onBeforeRecord?.();

    const settings = voiceSettings ?? DEFAULT_VOICE_SETTINGS;
    if (shouldUseBrowserStt(settings)) {
      const Ctor = getBrowserSpeechRecognitionCtor();
      if (!Ctor) {
        onError?.(unsupportedMessage);
        return;
      }
      try {
        const recognition = new Ctor();
        recognition.lang = settings.stt_language.trim() || (appLanguage === 'zh' ? 'zh-CN' : 'en-US');
        recognition.continuous = true;
        recognition.interimResults = false;
        transcriptBufferRef.current = '';

        recognition.onresult = (event) => {
          const parts: string[] = [];
          for (let i = 0; i < event.results.length; i += 1) {
            const segment = event.results[i]?.[0]?.transcript?.trim();
            if (segment) parts.push(segment);
          }
          transcriptBufferRef.current = parts.join(' ').trim();
        };
        recognition.onerror = (event) => {
          if (event.error && event.error !== 'no-speech' && event.error !== 'aborted') {
            onError?.(event.error === 'not-allowed' ? micPermissionErrorMessage : event.error);
          }
        };
        recognition.onend = () => {
          recognitionRef.current = null;
          if (!mountedRef.current) return;
          setStatus('idle');
          const result = transcriptBufferRef.current.trim();
          transcriptBufferRef.current = '';
          if (result) {
            onTranscript(result);
          }
        };

        recognitionRef.current = recognition;
        setStatus('recording');
        recognition.start();
      } catch (err) {
        recognitionRef.current = null;
        setStatus('idle');
        onError?.(err instanceof Error ? err.message : unsupportedMessage);
      }
      return;
    }

    // Backend STT via MediaRecorder + /api/voice/stt
    if (
      typeof navigator === 'undefined'
      || !navigator.mediaDevices?.getUserMedia
      || typeof MediaRecorder === 'undefined'
    ) {
      onError?.(unsupportedMessage);
      return;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      onError?.(micPermissionErrorMessage);
      return;
    }

    if (!mountedRef.current) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }

    streamRef.current = stream;
    chunksRef.current = [];
    const mimeType = pickRecorderMimeType();
    let recorder: MediaRecorder;
    try {
      recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    } catch {
      stopTracks();
      onError?.(unsupportedMessage);
      return;
    }

    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        chunksRef.current.push(event.data);
      }
    };

    recorder.onstop = async () => {
      const actualMime = recorder.mimeType || mimeType || 'audio/webm';
      const chunks = chunksRef.current;
      chunksRef.current = [];
      recorderRef.current = null;
      stopTracks();

      if (!mountedRef.current) return;
      const blob = new Blob(chunks, { type: actualMime });
      if (blob.size === 0) {
        setStatus('idle');
        return;
      }

      setStatus('transcribing');
      try {
        const formData = new FormData();
        const ext = extensionForMime(actualMime);
        formData.append('file', new File([blob], `recording.${ext}`, { type: actualMime }));
        if (settings.stt_language.trim()) {
          formData.append('language', settings.stt_language.trim());
        }
        const response = await fetch('/api/voice/stt', {
          method: 'POST',
          body: formData,
        });
        const data = await response.json().catch(() => ({})) as { text?: string; error?: string };
        if (!response.ok) {
          throw new Error(data.error || `HTTP ${response.status}`);
        }
        const text = typeof data.text === 'string' ? data.text.trim() : '';
        if (mountedRef.current && text) {
          onTranscript(text);
        }
      } catch (err) {
        if (mountedRef.current) {
          onError?.(err instanceof Error ? err.message : 'Transcription failed');
        }
      } finally {
        if (mountedRef.current) {
          setStatus('idle');
        }
      }
    };

    recorderRef.current = recorder;
    setStatus('recording');
    recorder.start();
  }, [
    appLanguage,
    micPermissionErrorMessage,
    onBeforeRecord,
    onError,
    onTranscript,
    status,
    stopTracks,
    unsupportedMessage,
    voiceSettings,
  ]);

  const toggleRecording = useCallback(() => {
    if (status === 'recording') {
      stopRecording();
    } else if (status === 'idle') {
      void startRecording();
    }
  }, [startRecording, status, stopRecording]);

  return {
    status,
    isRecording: status === 'recording',
    isTranscribing: status === 'transcribing',
    startRecording,
    stopRecording,
    toggleRecording,
  };
}
