'use client';

import {
  cloneElement,
  isValidElement,
  useId,
  type ReactElement,
  type ReactNode,
} from 'react';

export interface FormFieldControlProps {
  id: string;
  'aria-describedby'?: string;
}

export interface FormFieldProps {
  label: ReactNode;
  id?: string;
  hint?: ReactNode;
  className?: string;
  labelClassName?: string;
  hintClassName?: string;
  children: ReactNode | ((props: FormFieldControlProps) => ReactNode);
}

const DEFAULT_LABEL_CLASS = 'mb-1.5 block text-sm font-medium text-text-secondary';
const DEFAULT_HINT_CLASS = 'mb-2 text-xs leading-relaxed text-text-muted';

function mergeDescribedBy(existing: unknown, hintId?: string): string | undefined {
  const parts: string[] = [];
  if (typeof existing === 'string' && existing.trim()) {
    parts.push(...existing.trim().split(/\s+/));
  }
  if (hintId && !parts.includes(hintId)) {
    parts.push(hintId);
  }
  return parts.length > 0 ? parts.join(' ') : undefined;
}

/**
 * Shared accessible form field primitive.
 * Automatically binds `<label htmlFor>` and optional hint `aria-describedby`
 * to its child control via React 19 `useId()` (or an explicit caller `id`).
 */
export default function FormField({
  label,
  id,
  hint,
  className,
  labelClassName = DEFAULT_LABEL_CLASS,
  hintClassName = DEFAULT_HINT_CLASS,
  children,
}: FormFieldProps) {
  const generatedId = useId();
  const fieldId = id ?? generatedId;
  const hasHint = hint !== undefined && hint !== null && hint !== false && hint !== '';
  const hintId = hasHint ? `${fieldId}-hint` : undefined;

  const controlProps: FormFieldControlProps = hintId
    ? { id: fieldId, 'aria-describedby': hintId }
    : { id: fieldId };

  let renderedChild: ReactNode;
  if (typeof children === 'function') {
    renderedChild = children(controlProps);
  } else if (isValidElement<Record<string, unknown>>(children)) {
    const existingDescribedBy = children.props['aria-describedby'];
    const mergedDescribedBy = mergeDescribedBy(existingDescribedBy, hintId);
    const nextProps: Record<string, unknown> = { id: fieldId };
    if (mergedDescribedBy) {
      nextProps['aria-describedby'] = mergedDescribedBy;
    }
    renderedChild = cloneElement(children as ReactElement<Record<string, unknown>>, nextProps);
  } else {
    renderedChild = children;
  }

  return (
    <div className={className}>
      <label htmlFor={fieldId} className={labelClassName}>
        {label}
      </label>
      {hasHint && (
        <p id={hintId} className={hintClassName}>
          {hint}
        </p>
      )}
      {renderedChild}
    </div>
  );
}
