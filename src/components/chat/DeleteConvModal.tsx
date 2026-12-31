'use client';

import { useId } from 'react';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { GitBranchIcon } from '@/components/ui/icons';
import Modal from '@/components/ui/Modal';

export interface LinkedChildSummary {
  id: string;
  title: string;
}

export type DeleteConvStrategy = 'block' | 'cascade' | 'reparent';

interface Props {
  open: boolean;
  onClose: () => void;
  onConfirm: (strategy?: DeleteConvStrategy) => void | Promise<void>;
  /** 服务端返回 409 HAS_LINKED_CHILDREN 时展示阻塞删除的子分支列表 */
  blockedChildren?: readonly LinkedChildSummary[] | null;
  /** 正在执行删除请求时禁用操作按钮 */
  busy?: boolean;
  /** 点击子分支条目跳转到对应分支对话 */
  onJumpToChild?: (childId: string) => void;
}

/**
 * 删除对话确认弹窗
 * 视觉外壳统一使用通用 <Modal> 组件，复用焦点陷阱 / ESC / Portal / aria-modal / 焦点恢复，
 * 同时通过 padded=false + dialogClassName 保留原有外观（surface-panel + p-5）。
 */
export default function DeleteConvModal({
  open,
  onClose,
  onConfirm,
  blockedChildren = null,
  busy = false,
  onJumpToChild,
}: Props) {
  const { t } = useTranslation();
  const titleId = useId();
  const hasBlockedChildren = Boolean(blockedChildren && blockedChildren.length > 0);

  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onClose}
      ariaLabelledBy={titleId}
      padded={false}
      closeOnBackdrop={false}
      dialogClassName="surface-panel w-full max-w-md p-5"
    >
      {hasBlockedChildren && blockedChildren ? (
        <>
          <h3 id={titleId} className="section-title text-xl">{t('chat.deleteBlockedTitle')}</h3>
          <p className="mt-2.5 section-copy">
            {formatTemplate(t('chat.deleteBlockedDesc'), { count: blockedChildren.length })}
          </p>

          <ul className="mt-3 max-h-40 space-y-1.5 overflow-y-auto rounded-2xl border border-border-light bg-surface/60 p-2">
            {blockedChildren.map(child => (
              <li
                key={child.id}
                className="flex items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-sm text-text-primary hover:bg-warm-100/70"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <GitBranchIcon className="h-3.5 w-3.5 shrink-0 text-accent-dark" />
                  <span className="truncate font-medium">{child.title || child.id}</span>
                </span>
                {onJumpToChild && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onJumpToChild(child.id)}
                    className="shrink-0 rounded-lg px-2 py-1 text-xs font-medium text-accent-dark transition-colors hover:bg-accent/12 disabled:opacity-50"
                  >
                    {t('chat.deleteJumpToBranch')}
                  </button>
                )}
              </li>
            ))}
          </ul>

          <div className="mt-4 space-y-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void onConfirm('reparent')}
              className="w-full rounded-2xl border border-accent/35 bg-accent/10 px-3.5 py-2.5 text-left transition-colors hover:bg-accent/15 disabled:cursor-wait disabled:opacity-50"
            >
              <div className="text-sm font-semibold text-accent-dark">{t('chat.deleteReparentAction')}</div>
              <div className="mt-0.5 text-xs text-text-secondary">{t('chat.deleteReparentHint')}</div>
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={() => void onConfirm('cascade')}
              className="w-full rounded-2xl border border-red-300/70 bg-red-50/70 px-3.5 py-2.5 text-left transition-colors hover:bg-red-100/70 disabled:cursor-wait disabled:opacity-50 dark:border-red-900/60 dark:bg-red-950/30 dark:hover:bg-red-950/50"
            >
              <div className="text-sm font-semibold text-red-700 dark:text-red-300">{t('chat.deleteCascadeAction')}</div>
              <div className="mt-0.5 text-xs text-red-700/80 dark:text-red-300/80">{t('chat.deleteCascadeHint')}</div>
            </button>
          </div>

          <div className="mt-4 flex justify-end">
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="soft-button soft-button-secondary disabled:opacity-50"
            >
              {t('chat.cancel')}
            </button>
          </div>
        </>
      ) : (
        <>
          <h3 id={titleId} className="section-title text-xl">{t('chat.deleteTitle')}</h3>
          <p className="mt-3 section-copy">{t('chat.deleteConfirm')}</p>
          <div className="mt-5 flex justify-end gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="soft-button soft-button-secondary disabled:opacity-50"
            >
              {t('chat.cancel')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void onConfirm('block')}
              className="soft-button soft-button-danger disabled:cursor-wait disabled:opacity-50"
            >
              {t('chat.deleteAction')}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
