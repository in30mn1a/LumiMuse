'use client';

import { formatTemplate } from '@/lib/i18n';
import { useTranslation } from '@/lib/i18n-context';
import { ChevronDownIcon } from '@/components/ui/icons';

interface Props {
  page: number;
  totalPages: number;
  status: string;
  onChange: (page: number) => void;
}

export default function PagePicker({ page, totalPages, status, onChange }: Props) {
  const { t } = useTranslation();
  if (totalPages <= 1) return <span>{status}</span>;

  return (
    <span className="relative inline-flex min-h-11 items-center justify-center gap-1 rounded-xl px-1 text-center text-accent hover:bg-accent/10 focus-within:outline-2 focus-within:outline-accent">
      <span aria-hidden="true">{status}</span>
      <ChevronDownIcon className="h-4 w-4 shrink-0" />
      <select
        aria-label={status}
        className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
        value={page}
        onChange={event => onChange(Number(event.target.value))}
      >
        {Array.from({ length: totalPages }, (_, index) => (
          <option key={index + 1} value={index + 1}>
            {t('common.pageNumber').replace('{page}', String(index + 1))}
          </option>
        ))}
      </select>
    </span>
  );
}

export function ModalPagination({ page, totalPages, onChange }: Omit<Props, 'status'>) {
  const { t } = useTranslation();
  if (totalPages <= 1) return null;

  const buttonClass = 'soft-button soft-button-secondary px-2 sm:px-3 py-1.5 text-sm disabled:opacity-40';
  return (
    <div className="flex items-center justify-between text-sm">
      <button type="button" onClick={() => onChange(page - 1)} disabled={page <= 1} className={buttonClass}>
        {t('common.prevPage')}
      </button>
      <PagePicker
        page={page}
        totalPages={totalPages}
        status={formatTemplate(t('common.pageStatus'), { current: page, total: totalPages })}
        onChange={onChange}
      />
      <button type="button" onClick={() => onChange(page + 1)} disabled={page >= totalPages} className={buttonClass}>
        {t('common.nextPage')}
      </button>
    </div>
  );
}
