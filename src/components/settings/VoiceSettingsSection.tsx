'use client';

import {
  DEFAULT_VOICE_SETTINGS,
  VOICE_BACKEND_MODES,
  type Settings,
  type VoiceBackendMode,
  type VoiceSettings,
} from '@/types';
import { VolumeIcon } from '@/components/ui/icons';
import NumberInput from '@/components/ui/NumberInput';

interface VoiceSettingsSectionProps {
  settings: Settings;
  update: (key: 'voice', value: VoiceSettings) => void;
  t: (key: string) => string;
}

export function VoiceSettingsSection({
  settings,
  update,
  t,
}: VoiceSettingsSectionProps) {
  const voice = settings.voice || DEFAULT_VOICE_SETTINGS;
  const set = <K extends keyof VoiceSettings>(key: K, value: VoiceSettings[K]) => {
    update('voice', { ...voice, [key]: value });
  };

  const setSpeed = (value: number) => {
    if (Number.isFinite(value) && value >= 0.25 && value <= 4) {
      set('tts_speed', Math.round(value * 100) / 100);
    }
  };

  const modeLabel = (mode: VoiceBackendMode) => t(`settings.voiceMode.${mode}`);

  return (
    <section className="surface-panel p-5">
      <div className="mb-2 flex items-center gap-3">
        <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-accent/10 text-accent-dark">
          <VolumeIcon className="h-4 w-4" />
        </div>
        <h2 className="section-title text-lg">{t('settings.voice')}</h2>
      </div>
      <p className="mb-4 text-sm leading-relaxed text-text-muted">{t('settings.voiceHint')}</p>

      <div className="space-y-4">
        {/* TTS Configuration */}
        <div className="space-y-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-4">
          <h3 className="text-sm font-semibold text-text-primary">{t('settings.voiceTtsTitle')}</h3>

          <div>
            <label htmlFor="settings-voice-tts-mode" className="mb-1.5 block text-sm font-medium text-text-secondary">
              {t('settings.voiceTtsMode')}
            </label>
            <select
              id="settings-voice-tts-mode"
              value={voice.tts_mode}
              onChange={event => set('tts_mode', event.target.value as VoiceBackendMode)}
              className="select-rich"
            >
              {VOICE_BACKEND_MODES.map(mode => (
                <option key={mode} value={mode}>{modeLabel(mode)}</option>
              ))}
            </select>
            <p className="mt-1.5 text-xs text-text-muted">
              {voice.tts_mode === 'browser'
                ? t('settings.voiceBrowserHint')
                : voice.tts_mode === 'custom'
                  ? t('settings.voiceLocalHint')
                  : t('settings.voiceOpenAiHint')}
            </p>
          </div>

          {voice.tts_mode !== 'browser' && (
            <>
              <div>
                <label htmlFor="settings-voice-tts-base" className="mb-1.5 block text-sm font-medium text-text-secondary">
                  {t('settings.voiceTtsApiBase')}
                </label>
                <input
                  id="settings-voice-tts-base"
                  value={voice.tts_api_base}
                  onChange={event => set('tts_api_base', event.target.value)}
                  className="input-rich"
                  placeholder={voice.tts_mode === 'openai' ? 'https://api.openai.com/v1' : 'http://127.0.0.1:8880/v1'}
                />
              </div>

              <div>
                <label htmlFor="settings-voice-tts-key" className="mb-1.5 block text-sm font-medium text-text-secondary">
                  {t('settings.voiceTtsApiKey')}
                </label>
                <input
                  id="settings-voice-tts-key"
                  type="password"
                  autoComplete="off"
                  value={voice.tts_api_key}
                  onChange={event => set('tts_api_key', event.target.value)}
                  className="input-rich"
                />
                <p className="mt-1.5 text-xs text-text-muted">{t('settings.voiceApiKeyHint')}</p>
              </div>

              <div>
                <label htmlFor="settings-voice-tts-model" className="mb-1.5 block text-sm font-medium text-text-secondary">
                  {t('settings.voiceTtsModel')}
                </label>
                <input
                  id="settings-voice-tts-model"
                  value={voice.tts_model}
                  onChange={event => set('tts_model', event.target.value)}
                  className="input-rich"
                  placeholder="tts-1"
                />
              </div>
            </>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="settings-voice-tts-voice" className="mb-1.5 block text-sm font-medium text-text-secondary">
                {t('settings.voiceTtsVoice')}
              </label>
              <input
                id="settings-voice-tts-voice"
                value={voice.tts_voice}
                onChange={event => set('tts_voice', event.target.value)}
                className="input-rich"
                placeholder="alloy"
              />
            </div>

            <div>
              <label htmlFor="settings-voice-tts-speed" className="mb-1.5 block text-sm font-medium text-text-secondary">
                {t('settings.voiceTtsSpeed')}
              </label>
              <NumberInput
                id="settings-voice-tts-speed"
                min="0.25"
                max="4"
                step="0.05"
                value={voice.tts_speed}
                onValueChange={setSpeed}
                className="input-rich"
              />
            </div>
          </div>
        </div>

        {/* STT Configuration */}
        <div className="space-y-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-4">
          <h3 className="text-sm font-semibold text-text-primary">{t('settings.voiceSttTitle')}</h3>

          <div>
            <label htmlFor="settings-voice-stt-mode" className="mb-1.5 block text-sm font-medium text-text-secondary">
              {t('settings.voiceSttMode')}
            </label>
            <select
              id="settings-voice-stt-mode"
              value={voice.stt_mode}
              onChange={event => set('stt_mode', event.target.value as VoiceBackendMode)}
              className="select-rich"
            >
              {VOICE_BACKEND_MODES.map(mode => (
                <option key={mode} value={mode}>{modeLabel(mode)}</option>
              ))}
            </select>
            <p className="mt-1.5 text-xs text-text-muted">
              {voice.stt_mode === 'browser'
                ? t('settings.voiceSttBrowserHint')
                : voice.stt_mode === 'custom'
                  ? t('settings.voiceLocalHint')
                  : t('settings.voiceOpenAiHint')}
            </p>
          </div>

          {voice.stt_mode !== 'browser' && (
            <>
              <div>
                <label htmlFor="settings-voice-stt-base" className="mb-1.5 block text-sm font-medium text-text-secondary">
                  {t('settings.voiceSttApiBase')}
                </label>
                <input
                  id="settings-voice-stt-base"
                  value={voice.stt_api_base}
                  onChange={event => set('stt_api_base', event.target.value)}
                  className="input-rich"
                  placeholder={voice.stt_mode === 'openai' ? 'https://api.openai.com/v1' : 'http://127.0.0.1:8000/v1'}
                />
              </div>

              <div>
                <label htmlFor="settings-voice-stt-key" className="mb-1.5 block text-sm font-medium text-text-secondary">
                  {t('settings.voiceSttApiKey')}
                </label>
                <input
                  id="settings-voice-stt-key"
                  type="password"
                  autoComplete="off"
                  value={voice.stt_api_key}
                  onChange={event => set('stt_api_key', event.target.value)}
                  className="input-rich"
                />
                <p className="mt-1.5 text-xs text-text-muted">{t('settings.voiceApiKeyHint')}</p>
              </div>
            </>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {voice.stt_mode !== 'browser' && (
              <div>
                <label htmlFor="settings-voice-stt-model" className="mb-1.5 block text-sm font-medium text-text-secondary">
                  {t('settings.voiceSttModel')}
                </label>
                <input
                  id="settings-voice-stt-model"
                  value={voice.stt_model}
                  onChange={event => set('stt_model', event.target.value)}
                  className="input-rich"
                  placeholder="whisper-1"
                />
              </div>
            )}

            <div>
              <label htmlFor="settings-voice-stt-language" className="mb-1.5 block text-sm font-medium text-text-secondary">
                {t('settings.voiceSttLanguage')}
              </label>
              <input
                id="settings-voice-stt-language"
                value={voice.stt_language}
                onChange={event => set('stt_language', event.target.value)}
                className="input-rich"
                placeholder={t('settings.voiceSttLanguagePlaceholder')}
              />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
