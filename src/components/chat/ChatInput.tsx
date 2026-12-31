'use client';

import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { prepareAttachmentPayload } from '@/lib/attachment-payload';
import { behaviorPillLabel } from '@/hooks/chat/useBehaviorPill';
import { useComposerAttachments } from '@/hooks/useComposerAttachments';
import { useVoiceRecorder } from '@/hooks/chat/useVoiceRecorder';
import { MicIcon, SendIcon, StopIcon, XIcon } from '@/components/ui/icons';
import { AttachmentButton, AttachmentChips, WebSearchButton } from '@/components/ui/ComposerActions';
import { ModelPicker, ReasoningEffortPicker } from '@/components/ui/ComposerModelPickers';
import InlineNotice from '@/components/ui/InlineNotice';
import type { MessageAttachment as AttachmentItem } from '@/types';
import type { BehaviorPill, ReasoningEffort, VoiceSettings } from '@/types';

export interface ChatInputHandle {
  insertDraft: (text: string) => void;
}

interface Props {
  onSend: (content: string, attachments?: AttachmentItem[]) => void;
  onStop?: () => void;
  disabled: boolean;
  isGenerating?: boolean;
  currentModel?: string;
  onModelChange?: (model: string) => void;
  modelList?: string[];
  pinnedModels?: string[];
  onTogglePinnedModel?: (model: string) => void;
  reasoningEffort?: ReasoningEffort;
  onReasoningEffortChange?: (effort: ReasoningEffort) => void;
  /** 联网开关：开启后本轮回复前先搜索。未传 onWebSearchChange 时不显示。 */
  webSearchEnabled?: boolean;
  onWebSearchChange?: (enabled: boolean) => void;
  /** 行为药丸：挂着的那颗，只管下一条回复。未传 onOpenPills 时不显示入口。 */
  armedPill?: BehaviorPill | null;
  onOpenPills?: () => void;
  onRemovePill?: () => void;
  /** 语音输入配置与回调：开始录音前停止当前朗读，报错透传给外层 Toast */
  voiceSettings?: VoiceSettings;
  onBeforeVoiceRecord?: () => void;
  onVoiceError?: (message: string) => void;
}

function PillIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <g transform="rotate(-45 12 12)">
        <rect x="2.5" y="7.75" width="19" height="8.5" rx="4.25" />
        <path d="M12 7.75v8.5" />
      </g>
    </svg>
  );
}

const ChatInput = forwardRef<ChatInputHandle, Props>(function ChatInput({ onSend, onStop, disabled, isGenerating, currentModel, onModelChange, modelList: externalModelList, pinnedModels = [], onTogglePinnedModel, reasoningEffort = 'default', onReasoningEffortChange, webSearchEnabled = false, onWebSearchChange, armedPill, onOpenPills, onRemovePill, voiceSettings, onBeforeVoiceRecord, onVoiceError }, ref) {
  const [text, setText] = useState('');
  const { attachments, attachError, uploading, handleFileChange, cancelUploads, removeAttachment, clearAttachments } = useComposerAttachments();
  const composingRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pillEntryRef = useRef<HTMLButtonElement>(null);
  // 触屏设备（手机/平板）上回车键当换行用，发送只走发送按钮
  const [enterInsertsNewline, setEnterInsertsNewline] = useState(false);
  const { t, lang } = useTranslation();

  const handleTranscript = useCallback((transcript: string) => {
    const cleaned = transcript.trim();
    if (!cleaned) return;
    setText(prev => {
      if (!prev.trim()) return cleaned;
      const needsSpace = !/\s$/.test(prev);
      return `${prev}${needsSpace ? ' ' : ''}${cleaned}`;
    });
    textareaRef.current?.focus();
  }, []);

  const {
    isRecording,
    isTranscribing,
    toggleRecording,
  } = useVoiceRecorder({
    voiceSettings,
    appLanguage: lang,
    onBeforeRecord: onBeforeVoiceRecord,
    onTranscript: handleTranscript,
    onError: onVoiceError,
    unsupportedMessage: t('voice.unsupported'),
    micPermissionErrorMessage: t('voice.micDenied'),
  });

  const focusEndOnNextTextRef = useRef(false);

  useImperativeHandle(ref, () => ({
    insertDraft(draft: string) {
      // 不丢已有草稿：输入框为空就填入，已有文字就用换行接在后面，焦点放到末尾。
      // 函数式更新保证连续点击两条建议时，第二次拿到的是第一次追加后的草稿。
      focusEndOnNextTextRef.current = true;
      setText(prev => (prev.trim() ? `${prev}\n${draft}` : draft));
    },
  }), []);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || !focusEndOnNextTextRef.current) return;
    focusEndOnNextTextRef.current = false;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [text]);

  useEffect(() => {
    if (!textareaRef.current) return;
    textareaRef.current.style.height = '0px';
    textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 180)}px`;
  }, [text]);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(hover: none) and (pointer: coarse)');
    const sync = () => setEnterInsertsNewline(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  const canSend = (text.trim().length > 0 || attachments.length > 0) && !disabled && !uploading;

  const handleSubmit = () => {
    const trimmed = text.trim();
    if (!canSend) return;
    // 图片 data 仅用于预览；发送时由服务端通过本地 url 读取，避免重复传输 base64。
    const payload = prepareAttachmentPayload(attachments);
    onSend(trimmed || ' ', payload);
    setText('');
    clearAttachments();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // 触屏设备保留浏览器默认行为（换行），避免软键盘回车误发送
    if (enterInsertsNewline || composingRef.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      handleSubmit();
    }
  };

  const pillLabel = armedPill ? behaviorPillLabel(armedPill) : '';
  const pillEntryLabel = armedPill ? formatTemplate(t('pill.entryArmed'), { name: pillLabel }) : t('pill.title');

  return (
    // 手机底边只让出 home indicator 本身（安全区减 1rem，无安全区保底 0.5rem）；上方与消息的间距由最后一条消息的 mb-4 提供
    <div className="px-2.5 pb-[max(0.5rem,calc(env(safe-area-inset-bottom)_-_1rem))] md:px-5 md:pb-4 md:pt-1 lg:px-6">
      <div className="mx-auto max-w-[50rem]">
        {(attachments.length > 0 || armedPill) && (
          <div className="mb-2 flex flex-wrap items-center gap-2">
            {armedPill && (
              <div className="flex min-w-0 max-w-full items-center rounded-full border border-accent/25 bg-accent/12 pl-3 text-xs text-accent-dark shadow-sm">
                <PillIcon className="mr-1.5 h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 max-w-[16rem] truncate">{pillLabel}</span>
                <button
                  type="button"
                  onClick={event => {
                    // 取下后这个按钮就没了，键盘焦点落到入口按钮上；焦点在别处（如触屏正在打字）时不抢
                    if (event.currentTarget === document.activeElement) pillEntryRef.current?.focus();
                    onRemovePill?.();
                  }}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-accent/12"
                  title={t('pill.remove')}
                  aria-label={formatTemplate(t('pill.removeLabel'), { name: pillLabel })}
                >
                  <XIcon className="h-3 w-3 stroke-2" />
                </button>
              </div>
            )}
            <AttachmentChips attachments={attachments} onRemove={removeAttachment} />
          </div>
        )}

        <InlineNotice tone="error" as="p" className="mb-2 text-xs text-red-500">
          {attachError || null}
        </InlineNotice>

        {/* 外框圆角 = 内边距 + 按钮半径（手机 0.375 + 1.125 = 1.5rem、桌面 0.5 + 1.25 = 1.75rem），转角同心；工具行控件同高并居中对齐 */}
        <div className="relative grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1 gap-y-1 rounded-[1.5rem] border border-border-light bg-surface p-1.5 shadow-[var(--shadow-soft)] focus-within:border-accent/40 md:rounded-[1.75rem] md:p-2">
          {/* 第一行：全宽输入区，左边缘与底行首枚图标视觉对齐 */}
          <div className="col-span-3 min-w-0 px-1.5 pt-0.5 md:px-2 md:pt-1">
            <textarea
              ref={textareaRef}
              aria-label={t('input.messageLabel')}
              value={text}
              onChange={e => setText(e.target.value)}
              onCompositionStart={() => { composingRef.current = true; }}
              onCompositionEnd={() => { composingRef.current = false; }}
              onKeyDown={handleKeyDown}
              rows={1}
              className="textarea-rich block min-h-[2.5rem] max-h-[min(11rem,30dvh)] resize-none border-none bg-transparent px-1 py-1.5 shadow-none focus:ring-0 md:min-h-[2.75rem] md:py-2"
              disabled={disabled}
            />
          </div>

          {/* 第二行第一列：所有快捷动作图标（附件 / 语音输入 / 联网 / 行为药丸）收在同一排，与模型选择器和发送按钮同高居中 */}
          <div className="col-start-1 row-start-2 flex items-center">
            <AttachmentButton disabled={disabled} uploading={uploading} onFileChange={handleFileChange} onCancelUpload={cancelUploads} />
            <button
              type="button"
              onClick={toggleRecording}
              disabled={disabled || isTranscribing}
              aria-pressed={isRecording}
              aria-busy={isTranscribing}
              title={isTranscribing ? t('voice.transcribing') : isRecording ? t('voice.stopRecord') : t('voice.record')}
              aria-label={isTranscribing ? t('voice.transcribing') : isRecording ? t('voice.stopRecord') : t('voice.record')}
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 md:h-10 md:w-10 ${
                isRecording
                  ? 'bg-red-500/15 text-red-600 dark:text-red-400'
                  : 'text-text-muted hover:bg-accent/8 hover:text-accent-dark'
              }`}
            >
              {isTranscribing ? (
                <span className="spinner-sm" aria-hidden="true" />
              ) : isRecording ? (
                <StopIcon className="h-4 w-4" />
              ) : (
                <MicIcon className="h-4.5 w-4.5" />
              )}
            </button>
            {onWebSearchChange && (
              <WebSearchButton enabled={webSearchEnabled} onChange={onWebSearchChange} title={t('input.webSearchTitle')} />
            )}
            {/* 生成中也可以为下一条回复挂药丸，所以不跟随 disabled。 */}
            {onOpenPills && (
              <button
                ref={pillEntryRef}
                type="button"
                onClick={onOpenPills}
                aria-haspopup="dialog"
                title={pillEntryLabel}
                aria-label={pillEntryLabel}
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors md:h-10 md:w-10 ${
                  armedPill
                    ? 'bg-accent/12 text-accent-dark'
                    : 'text-text-muted hover:bg-accent/8 hover:text-accent-dark'
                }`}
              >
                <PillIcon className="h-4.5 w-4.5" />
              </button>
            )}
          </div>

          {/* 第二行第二列：模型与思考强度选择器（模型名自适应省略，保证强度与发送按钮不被挤出） */}
          <div className="col-start-2 row-start-2 flex min-w-0 items-center gap-0.5 md:gap-1">
            <ModelPicker
              currentModel={currentModel}
              onModelChange={onModelChange}
              modelList={externalModelList}
              pinnedModels={pinnedModels}
              onTogglePinnedModel={onTogglePinnedModel}
            />

            {/* 思考强度选择：default 不发送 reasoning_effort 字段 */}
            <ReasoningEffortPicker reasoningEffort={reasoningEffort} onReasoningEffortChange={onReasoningEffortChange} />
          </div>

          {/* 第二行第三列：发送 / 停止按钮，落在右下角与外框圆角同心 */}
          {isGenerating ? (
            <>
              <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{t('status.streaming')}</span>
              <button
                onClick={onStop}
                aria-label={t('input.stop')}
                className="soft-button soft-button-secondary col-start-3 row-start-2 h-9 min-h-9 w-9 shrink-0 rounded-full border-accent/20 p-0 text-accent-dark hover:border-accent/40 hover:bg-accent/8 md:h-10 md:min-h-10 md:w-auto md:min-w-[6.6rem] md:px-4 md:text-sm"
              >
                <StopIcon className="h-3.5 w-3.5 md:h-4 md:w-4" />
                <span className="hidden md:inline">{t('input.stop')}</span>
              </button>
            </>
          ) : (
            <button
              onClick={handleSubmit}
              aria-label={t('input.send')}
              disabled={!canSend}
              className={`soft-button soft-button-primary col-start-3 row-start-2 h-9 min-h-9 w-9 shrink-0 rounded-full p-0 md:h-10 md:min-h-10 md:w-auto md:min-w-[6.6rem] md:px-4 md:text-sm ${uploading ? 'cursor-not-allowed opacity-50' : ''}`}
            >
              <SendIcon className="h-4.5 w-4.5 md:h-4 md:w-4" />
              <span className="hidden md:inline">{t('input.send')}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
});

export default ChatInput;
