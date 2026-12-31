'use client';

import type { ComponentPropsWithRef } from 'react';

export interface IconButtonProps extends Omit<ComponentPropsWithRef<'button'>, 'aria-label'> {
  'aria-label': string;
  /** 紧凑模式：用受控负外边距补偿 24×24px 命中区，避免撑高密集 chip 行。 */
  compact?: boolean;
}

/** 共享图标按钮：默认 type="button"、强制 aria-label，并保证至少 24×24 CSS px 的可点击命中区。 */
export default function IconButton({
  type = 'button',
  compact = false,
  className = '',
  children,
  ...rest
}: IconButtonProps) {
  const classes = [
    'hit-target-min inline-flex shrink-0 items-center justify-center',
    compact ? '-my-1 -mr-1' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <button type={type} className={classes} {...rest}>
      {children}
    </button>
  );
}
