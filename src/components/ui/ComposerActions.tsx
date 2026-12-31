'use client';

import { useRef } from 'react';
import IconButton from '@/components/ui/IconButton';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import type { ComposerAttachment } from '@/hooks/useComposerAttachments';

function PaperclipIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48" />
    </svg>
  );
}

function GlobeIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3a14 14 0 010 18M12 3a14 14 0 000 18" />
    </svg>
  );
}

/** 转圈的外环加中间的叉：正在上传，点一下取消。 */
function UploadingIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="10" className="opacity-25" />
      <path d="M22 12A10 10 0 0012 2" className="origin-center motion-safe:animate-spin" />
      <path d="M14.5 9.5l-5 5M9.5 9.5l5 5" />
    </svg>
  );
}

interface AttachmentButtonProps {
  disabled?: boolean;
  /** 正在上传：按钮原地变成取消，不改变输入框高度（高度一变，聊天列表底部会被盖住一截） */
  uploading: boolean;
  onFileChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
  onCancelUpload: () => void;
}

/** 输入框里的附件按钮（聊天页与 Agent 页共用）。 */
export function AttachmentButton({ disabled, uploading, onFileChange, onCancelUpload }: AttachmentButtonProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { t } = useTranslation();
  return (
    <>
      <button
        type="button"
        onClick={uploading ? onCancelUpload : () => fileInputRef.current?.click()}
        disabled={disabled && !uploading}
        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-accent/8 hover:text-accent-dark disabled:cursor-not-allowed disabled:opacity-40 md:h-10 md:w-10 ${uploading ? 'text-accent-dark' : 'text-text-muted'}`}
        title={t(uploading ? 'input.attachCancelUpload' : 'input.attachFileTitle')}
        aria-label={t(uploading ? 'input.attachCancelUpload' : 'input.attachFileLabel')}
      >
        {uploading ? <UploadingIcon className="h-5 w-5" /> : <PaperclipIcon className="h-4.5 w-4.5" />}
      </button>
      {uploading && <span className="sr-only" role="status">{t('input.attachUploading')}</span>}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".jpg,.jpeg,.png,.txt,.md,.markdown,.csv,.json,.xml,.html,.htm,.log,.yaml,.yml,.toml,.ini,.env"
        onChange={onFileChange}
        className="hidden"
      />
    </>
  );
}

interface WebSearchButtonProps {
  enabled: boolean;
  onChange: (enabled: boolean) => void;
  title: string;
}

/** 输入框里的联网开关（聊天页与 Agent 页共用，两边的开关状态各自独立）。 */
export function WebSearchButton({ enabled, onChange, title }: WebSearchButtonProps) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={() => onChange(!enabled)}
      aria-pressed={enabled}
      title={title}
      aria-label={t('input.webSearch')}
      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors md:h-10 md:w-10 ${
        enabled
          ? 'bg-accent/12 text-accent-dark'
          : 'text-text-muted hover:bg-accent/8 hover:text-accent-dark'
      }`}
    >
      <GlobeIcon className="h-4.5 w-4.5" />
    </button>
  );
}

interface AttachmentChipsProps {
  attachments: ComposerAttachment[];
  onRemove: (id: string) => void;
}

/** 输入框上方待发送的附件，外层容器由调用方提供。 */
export function AttachmentChips({ attachments, onRemove }: AttachmentChipsProps) {
  const { t } = useTranslation();
  return attachments.map(att => (
    <div
      key={att.id}
      className="group relative flex items-center gap-2 rounded-xl border border-border-light bg-surface/80 px-3 py-1.5 text-xs text-text-secondary shadow-sm dark:bg-white/10"
    >
      {att.type === 'image' ? (
        <img src={att.url || att.data} alt={att.name} className="h-8 w-8 rounded-lg object-cover" loading="lazy" />
      ) : (
        <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent/10 text-accent-dark text-xs font-medium">
          {att.name.split('.').pop()?.toUpperCase().slice(0, 4)}
        </span>
      )}
      <span className="max-w-[8rem] truncate">{att.name}</span>
      <IconButton
        compact
        onClick={() => onRemove(att.id)}
        className="ml-1 rounded-full text-text-muted transition-colors hover:bg-red-50 hover:text-red-500"
        aria-label={formatTemplate(t('message.removeAttachmentShort'), { name: att.name })}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="h-3 w-3" aria-hidden="true">
          <path d="M18 6L6 18M6 6l12 12" />
        </svg>
      </IconButton>
    </div>
  ));
}
