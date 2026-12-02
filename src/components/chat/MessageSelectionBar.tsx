'use client';

import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { TrashIcon } from '@/components/ui/icons';

interface Props {
  selectedCount: number;
  /** 当前已加载、可选的消息数；为 0 时禁用全选 */
  selectableCount: number;
  deleting: boolean;
  onToggleAll: () => void;
  onCancel: () => void;
  onDelete: () => void;
}

/**
 * 多选消息时替换输入框的底部操作栏：已选数量、全选/取消全选、退出、删除选中。
 * 外层留白与 ChatInput 一致，切换时消息列表底部不跳动。
 */
export default function MessageSelectionBar({
  selectedCount,
  selectableCount,
  deleting,
  onToggleAll,
  onCancel,
  onDelete,
}: Props) {
  const { t } = useTranslation();
  const allSelected = selectableCount > 0 && selectedCount >= selectableCount;

  return (
    <div className="px-2.5 pb-[max(0.5rem,calc(env(safe-area-inset-bottom)_-_1rem))] md:px-5 md:pb-4 md:pt-1 lg:px-6">
      <div
        role="toolbar"
        aria-label={t('message.selectToolbar')}
        className="mx-auto flex max-w-[50rem] items-center gap-2 rounded-2xl border border-border-light bg-surface px-2 py-2 shadow-sm"
      >
        <span className="min-w-0 flex-1 truncate px-2 text-sm text-text-secondary" role="status" aria-live="polite">
          {selectedCount > 0
            ? formatTemplate(t('message.selectedCount'), { count: selectedCount })
            : t('message.selectHint')}
        </span>
        <button
          type="button"
          onClick={onToggleAll}
          disabled={selectableCount === 0 || deleting}
          className="soft-button soft-button-secondary min-h-11 whitespace-nowrap px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50"
        >
          {allSelected ? t('message.deselectAll') : t('message.selectAll')}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={deleting}
          className="soft-button soft-button-secondary min-h-11 whitespace-nowrap px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t('common.cancel')}
        </button>
        <button
          type="button"
          onClick={onDelete}
          disabled={selectedCount === 0 || deleting}
          aria-busy={deleting}
          className="soft-button soft-button-danger min-h-11 whitespace-nowrap px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50"
        >
          {deleting ? <span className="spinner-sm" aria-hidden="true" /> : <TrashIcon className="h-4 w-4" />}
          <span>{t('common.delete')}</span>
        </button>
      </div>
    </div>
  );
}
