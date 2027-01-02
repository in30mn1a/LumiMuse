import type { Settings } from '@/types';
import NumberInput from '@/components/ui/NumberInput';
import { formatTemplate } from '@/lib/i18n';

interface GenerationSettingsSectionProps {
  settings: Settings;
  update: <K extends keyof Settings>(key: K, value: Settings[K]) => void;
  t: (key: string) => string;
}

export function GenerationSettingsSection({ settings, update, t }: GenerationSettingsSectionProps) {
  return (
    <>
      <section className="surface-panel p-5">
        <div className="mb-4">
          <h2 className="section-title text-lg">{t('settings.modelParams')}</h2>
        </div>

        <div className="grid gap-4 md:grid-cols-3">
          <div>
            <label htmlFor="settings-temperature" className="mb-2 block text-sm font-medium text-text-secondary">{t('settings.temperature')}</label>
            <NumberInput
              id="settings-temperature"
              min="0"
              max="2"
              step="0.1"
              value={settings.temperature}
              onValueChange={v => update('temperature', v)}
              className="input-rich"
            />
          </div>

          <div>
            <label htmlFor="settings-max-tokens" className="mb-2 block text-sm font-medium text-text-secondary">{t('settings.maxTokens')}</label>
            <NumberInput
              id="settings-max-tokens"
              min="1"
              value={settings.max_tokens}
              onValueChange={v => update('max_tokens', v)}
              className="input-rich"
            />
          </div>

          <div>
            <label htmlFor="settings-context-window" className="mb-2 block text-sm font-medium text-text-secondary">{t('settings.contextWindow')}</label>
            <NumberInput
              id="settings-context-window"
              min="1"
              value={settings.context_window}
              onValueChange={v => update('context_window', v)}
              className="input-rich"
            />
          </div>
        </div>
      </section>

      <section className="surface-panel p-5">
        <div className="mb-2">
          <h2 className="section-title text-lg">{t('settings.advancedSampling')}</h2>
          <p className="mt-1 text-xs text-text-muted">{t('settings.advancedSamplingHint')}</p>
        </div>

        <div className="grid gap-3 md:grid-cols-2">
          <SamplingParamRow
            id="settings-top-p"
            label={t('settings.topP')}
            enableLabel={formatTemplate(t('settings.enableSamplingParam'), { label: t('settings.topP') })}
            value={settings.top_p}
            defaultValue={0.9}
            min={0} max={1} step={0.01}
            onChange={v => update('top_p', v)}
          />
          <SamplingParamRow
            id="settings-top-k"
            label={t('settings.topK')}
            enableLabel={formatTemplate(t('settings.enableSamplingParam'), { label: t('settings.topK') })}
            value={settings.top_k}
            defaultValue={40}
            min={1} max={1000} step={1}
            onChange={v => update('top_k', v)}
          />
          <SamplingParamRow
            id="settings-frequency-penalty"
            label={t('settings.frequencyPenalty')}
            enableLabel={formatTemplate(t('settings.enableSamplingParam'), { label: t('settings.frequencyPenalty') })}
            value={settings.frequency_penalty}
            defaultValue={0}
            min={-2} max={2} step={0.05}
            onChange={v => update('frequency_penalty', v)}
          />
          <SamplingParamRow
            id="settings-presence-penalty"
            label={t('settings.presencePenalty')}
            enableLabel={formatTemplate(t('settings.enableSamplingParam'), { label: t('settings.presencePenalty') })}
            value={settings.presence_penalty}
            defaultValue={0}
            min={-2} max={2} step={0.05}
            onChange={v => update('presence_penalty', v)}
          />
          <SamplingParamRow
            id="settings-repetition-penalty"
            label={t('settings.repetitionPenalty')}
            enableLabel={formatTemplate(t('settings.enableSamplingParam'), { label: t('settings.repetitionPenalty') })}
            value={settings.repetition_penalty}
            defaultValue={1.1}
            min={0} max={10} step={0.01}
            onChange={v => update('repetition_penalty', v)}
          />
          <SamplingParamRow
            id="settings-seed"
            label={t('settings.seed')}
            enableLabel={formatTemplate(t('settings.enableSamplingParam'), { label: t('settings.seed') })}
            value={settings.seed}
            defaultValue={0}
            min={0} max={2147483647} step={1}
            onChange={v => update('seed', v)}
          />
        </div>
      </section>

      <section className="surface-panel p-5">
        <div className="mb-4">
          <h2 className="section-title text-lg">{t('settings.chatBehavior')}</h2>
        </div>

        <div className="space-y-3">
          <label className="block rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
            <span className="mb-1.5 block">{t('settings.userName')}</span>
            <input
              type="text"
              value={settings.user_name}
              onChange={e => update('user_name', e.target.value)}
              placeholder={t('settings.userNamePlaceholder')}
              maxLength={128}
              className="input-rich w-full"
            />
            <span className="mt-1.5 block text-xs text-text-muted">{t('settings.userNameHint')}</span>
          </label>

          <label className="flex items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
            <input
              type="checkbox"
              checked={settings.streaming}
              onChange={e => update('streaming', e.target.checked)}
            />
            {t('settings.streaming')}
          </label>

          <label className="flex items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
            <input
              type="checkbox"
              checked={settings.example_dialogue}
              onChange={e => update('example_dialogue', e.target.checked)}
            />
            {t('settings.exampleDialogue')}
          </label>

          <label className="flex items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
            <input
              type="checkbox"
              checked={settings.show_timestamps}
              onChange={e => update('show_timestamps', e.target.checked)}
            />
            {t('settings.showTimestamps')}
          </label>
        </div>
      </section>
    </>
  );
}

// ========== 高级采样参数行 ==========
interface SamplingParamRowProps {
  id: string;
  label: string;
  value: number | null;
  /** 勾选启用时若当前值为 null，自动填入的初值 */
  defaultValue: number;
  enableLabel: string;
  min: number;
  max: number;
  step: number;
  onChange: (v: number | null) => void;
}

function SamplingParamRow({ id, label, enableLabel, value, defaultValue, min, max, step, onChange }: SamplingParamRowProps) {
  const enabled = value !== null;
  return (
    <div className={`flex items-center gap-3 rounded-2xl border px-4 py-3 transition-colors ${
      enabled
        ? 'border-accent/30 bg-accent/5'
        : 'border-border-light bg-surface/70'
    }`}>
      <input
        type="checkbox"
        aria-label={enableLabel}
        checked={enabled}
        onChange={e => {
          if (e.target.checked) {
            // 启用：若当前为 null，填入默认初值；已有值则保留
            onChange(value === null ? defaultValue : value);
          } else {
            // 禁用：置为 null，请求体将不包含该字段
            onChange(null);
          }
        }}
      />
      <label htmlFor={id} className="flex-1 text-sm text-text-secondary">{label}</label>
      <NumberInput
        id={id}
        min={min}
        max={max}
        step={step}
        value={enabled ? value : ''}
        disabled={!enabled}
        onValueChange={v => onChange(v)}
        className="input-rich w-28"
        placeholder="—"
      />
    </div>
  );
}
