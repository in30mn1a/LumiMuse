'use client';

import { useCallback, useEffect, useState } from 'react';
import type { CharacterDisplay, VoiceSettings } from '@/types';
import { isFullCharacter } from '@/lib/character-detail-cache';
import {
  voicePlayer,
  type VoicePlaybackState,
  type VoicePlaybackStatus,
} from '@/lib/voice-player';

export interface AutoPlayBlockedPrompt {
  messageId: string;
  text: string;
}

export function useVoicePlayback(options: {
  voiceSettings: VoiceSettings;
  character: CharacterDisplay | null;
  language: 'zh' | 'en';
  onError?: (message: string) => void;
  unsupportedMessage: string;
}) {
  const { voiceSettings, character, language, onError, unsupportedMessage } = options;
  const fullCharacter = isFullCharacter(character) ? character : null;
  const [playback, setPlayback] = useState<VoicePlaybackState>(() => voicePlayer.getState());
  const [autoPlayBlocked, setAutoPlayBlocked] = useState<AutoPlayBlockedPrompt | null>(null);

  useEffect(() => voicePlayer.subscribe(setPlayback), []);

  const stop = useCallback(() => {
    voicePlayer.stop();
    setAutoPlayBlocked(null);
  }, []);

  const pause = useCallback(() => {
    voicePlayer.pause();
  }, []);

  const resume = useCallback(() => {
    voicePlayer.resume();
  }, []);

  const speak = useCallback(async (messageId: string, text: string, opts?: { isAutoPlay?: boolean }) => {
    setAutoPlayBlocked(null);
    const result = await voicePlayer.play({
      messageId,
      text,
      voiceSettings,
      characterId: character?.id,
      voiceId: fullCharacter?.voice_id || undefined,
      speed: fullCharacter?.voice_speed,
      language: language === 'zh' ? 'zh-CN' : 'en-US',
    });

    if (result.status === 'autoplay_blocked') {
      if (opts?.isAutoPlay) {
        setAutoPlayBlocked({ messageId, text });
      }
      return result;
    }

    if (result.status === 'unsupported') {
      if (!opts?.isAutoPlay) {
        onError?.(unsupportedMessage);
      }
      return result;
    }

    if (result.status === 'error' && result.error !== 'Cancelled') {
      if (!opts?.isAutoPlay) {
        onError?.(result.error);
      }
    }

    return result;
  }, [character?.id, fullCharacter?.voice_id, fullCharacter?.voice_speed, language, onError, unsupportedMessage, voiceSettings]);

  const dismissAutoPlayBlocked = useCallback(() => {
    setAutoPlayBlocked(null);
  }, []);

  const getStatusForMessage = useCallback((messageId: string): VoicePlaybackStatus => {
    return playback.messageId === messageId ? playback.status : 'idle';
  }, [playback.messageId, playback.status]);

  return {
    playback,
    autoPlayBlocked,
    speak,
    pause,
    resume,
    stop,
    dismissAutoPlayBlocked,
    getStatusForMessage,
  };
}
