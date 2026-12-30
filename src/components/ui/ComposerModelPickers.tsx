'use client';

import { useId, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { parseJsonResponse } from '@/lib/http';
import { PinIcon } from '@/components/ui/icons';
import { usePopupList } from '@/components/ui/usePopupList';
import { sortModelsByPinned } from '@/lib/pinned-models';
import type { ReasoningEffort } from '@/types';

const REASONING_EFFORT_OPTIONS: ReasoningEffort[] = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * 模型 / 思考强度触发按钮：与输入框里的图标按钮同高（手机 36px、桌面 40px），共用一条中线；
 * 全圆角与输入框外框同心。英文（模型名、强度值）用 Quicksand，中文跟随正文字体设置。
 */
const PICKER_TRIGGER = 'flex h-9 max-w-full cursor-pointer items-center gap-1 rounded-full px-2 font-[family-name:Quicksand,var(--font-sans)] text-[0.8125rem] font-medium text-text-secondary transition-colors hover:bg-accent/8 hover:text-accent-dark md:h-10 md:gap-1.5 md:px-3';

function ChevronDownIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

/** 默认读取当前主接口的模型列表 */
async function fetchMainModels(): Promise<string[]> {
  const data = await parseJsonResponse<{ models?: string[] }>(await fetch('/api/models'));
  return data.models ?? [];
}

interface ModelPickerProps {
  currentModel?: string;
  onModelChange?: (model: string) => void;
  /** 调用方已有的列表；为空时第一次打开下拉再去拉取 */
  modelList?: string[];
  /** 拉取模型列表，默认读取当前主接口 */
  loadModels?: () => Promise<string[]>;
  pinnedModels?: string[];
  onTogglePinnedModel?: (model: string) => void;
}

/** 输入框里的模型下拉（聊天页与 Agent 页共用）。 */
export function ModelPicker({
  currentModel,
  onModelChange,
  modelList: externalModelList,
  loadModels = fetchMainModels,
  pinnedModels = [],
  onTogglePinnedModel,
}: ModelPickerProps) {
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [modelLoading, setModelLoading] = useState(false);
  const [modelError, setModelError] = useState('');
  // 触屏没有悬停：第一次点星标位置只把它显示出来，再点一次才切换置顶，避免点模型名时误触
  const [revealedPinModel, setRevealedPinModel] = useState<string | null>(null);
  const pinPointerTypeRef = useRef('');
  const pinRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const headerId = useId();
  const popupId = useId();
  const listboxId = useId();
  const { t } = useTranslation();

  const hasPinAction = Boolean(onTogglePinnedModel);
  const modelList = externalModelList && externalModelList.length > 0 ? externalModelList : fetchedModels;
  const displayModels = sortModelsByPinned(modelList, pinnedModels);
  const selectedIndex = currentModel ? displayModels.indexOf(currentModel) : -1;

  const {
    open: modelPickerOpen,
    setOpen: setModelPickerOpen,
    close: closeModelPicker,
    activeIndex,
    setActiveIndex,
    containerRef: modelPickerRef,
    triggerRef: modelTriggerRef,
    popupRef,
    itemRefs,
    handlePopupKeyDown,
    handleListNavigationKeyDown,
  } = usePopupList<HTMLElement>({
    itemCount: displayModels.length,
    selectedIndex,
    focusResetKey: currentModel ?? null,
  });

  const handleOpenModelPicker = async () => {
    if (modelPickerOpen) {
      setModelPickerOpen(false);
      return;
    }
    setModelPickerOpen(true);
    setRevealedPinModel(null);
    setModelError('');
    if (fetchedModels.length === 0 && !modelLoading && (!externalModelList || externalModelList.length === 0)) {
      setModelLoading(true);
      try {
        const models = await loadModels();
        if (models.length > 0) {
          setFetchedModels(models);
        }
      } catch {
        setModelError(t('input.modelLoadFail'));
      } finally {
        setModelLoading(false);
      }
    }
  };

  const handleSelectModel = (model: string) => {
    onModelChange?.(model);
    closeModelPicker(true);
  };

  const handlePinClick = (e: MouseEvent<HTMLButtonElement>, model: string, pinned: boolean) => {
    e.stopPropagation();
    const pointerType = pinPointerTypeRef.current;
    pinPointerTypeRef.current = '';
    if (!pinned && pointerType === 'touch' && revealedPinModel !== model) {
      setRevealedPinModel(model);
      return;
    }
    setRevealedPinModel(null);
    onTogglePinnedModel?.(model);
    // 置顶会重排选项，被移动的节点可能丢焦点；键盘用户继续停在这颗星标上
    if (e.currentTarget === document.activeElement) {
      const star = e.currentTarget;
      requestAnimationFrame(() => star.focus());
    }
  };

  // 无置顶按钮时走严格 listbox/option 键盘导航：方向键、Home/End、Enter/Space 选中
  const handleListboxOptionKeyDown = (e: KeyboardEvent<HTMLDivElement>, index: number, model: string) => {
    if (handleListNavigationKeyDown(e, index)) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleSelectModel(model);
    }
  };

  // 带置顶按钮时走 dialog + 兄弟按钮列表键盘导航：上下/Home/End 切行，ArrowRight 移到同行星标
  const handleDialogModelButtonKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (handleListNavigationKeyDown(e, index)) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      pinRefs.current[index]?.focus();
    }
  };

  const handlePinButtonKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (handleListNavigationKeyDown(e, index)) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setActiveIndex(index);
      itemRefs.current[index]?.focus();
    }
  };

  const controlledId = hasPinAction
    ? popupId
    : displayModels.length > 0
      ? listboxId
      : undefined;

  return (
    <div className="min-w-0 md:relative" ref={modelPickerRef}>
      <button
        type="button"
        ref={modelTriggerRef}
        onClick={handleOpenModelPicker}
        className={PICKER_TRIGGER}
        aria-haspopup={hasPinAction ? 'dialog' : 'listbox'}
        aria-expanded={modelPickerOpen}
        aria-controls={modelPickerOpen ? controlledId : undefined}
      >
        <span className="min-w-0 max-w-[12rem] truncate">{currentModel || t('settings.modelPlaceholder')}</span>
        <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 opacity-70" />
      </button>

      {modelPickerOpen && (
        <div
          id={popupId}
          ref={popupRef}
          role={hasPinAction ? 'dialog' : undefined}
          aria-modal={hasPinAction ? 'false' : undefined}
          aria-labelledby={hasPinAction ? headerId : undefined}
          tabIndex={-1}
          onKeyDown={handlePopupKeyDown}
          className="absolute bottom-full left-0 z-50 mb-1.5 w-72 max-w-full md:max-w-none max-h-[40dvh] overflow-y-auto rounded-xl border border-border-light bg-surface/95 py-1 shadow-lg backdrop-blur-xl outline-none md:mb-1 md:max-h-60 dark:bg-[rgba(25,20,37,0.95)]"
        >
          <div
            id={headerId}
            className="border-b border-border-light px-3 py-1.5 text-xs font-medium uppercase tracking-wider text-text-muted"
          >
            {t('input.modelSelect')}
          </div>
          {modelLoading && (
            <div role="status" className="px-3 py-2 text-xs text-text-muted">
              {t('common.loading')}
            </div>
          )}
          {modelList.length === 0 && !modelLoading && (
            <div role="status" className="px-3 py-2 text-xs text-text-muted">
              {modelError || t('input.noModels')}
            </div>
          )}
          {displayModels.length > 0 && hasPinAction && (
            <ul aria-labelledby={headerId}>
              {displayModels.map((model, index) => {
                const isSelected = model === currentModel;
                const isPinned = pinnedModels.includes(model);
                const pinLabel = formatTemplate(t(isPinned ? 'input.unpinModel' : 'input.pinModel'), { model });
                return (
                  <li
                    key={model}
                    className={`group flex w-full items-center gap-1 px-3 py-1.5 text-left text-xs transition-colors focus-within:bg-accent/10 ${
                      isSelected
                        ? 'bg-accent/10 text-accent-dark font-medium'
                        : 'text-text-secondary hover:bg-accent/5'
                    }`}
                  >
                    <button
                      type="button"
                      ref={(el) => {
                        itemRefs.current[index] = el;
                      }}
                      aria-pressed={isSelected}
                      tabIndex={index === activeIndex ? 0 : -1}
                      onClick={() => handleSelectModel(model)}
                      onFocus={() => setActiveIndex(index)}
                      onKeyDown={(e) => handleDialogModelButtonKeyDown(e, index)}
                      className="min-w-0 flex-1 cursor-pointer truncate text-left outline-none"
                    >
                      {model}
                    </button>
                    <button
                      type="button"
                      ref={(el) => {
                        pinRefs.current[index] = el;
                      }}
                      onPointerDown={(e) => { pinPointerTypeRef.current = e.pointerType; }}
                      onClick={(e) => handlePinClick(e, model, isPinned)}
                      onKeyDown={(e) => handlePinButtonKeyDown(e, index)}
                      aria-pressed={isPinned}
                      aria-label={pinLabel}
                      title={pinLabel}
                      className={`-my-1.5 -mr-2 flex h-7 w-8 shrink-0 items-center justify-center rounded-md outline-none transition-opacity focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-accent/50 ${
                        isPinned
                          ? 'text-accent-dark'
                          : `text-text-muted hover:text-accent-dark ${revealedPinModel === model ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`
                      }`}
                    >
                      <PinIcon className={`h-3.5 w-3.5 ${isPinned ? 'fill-current' : ''}`} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {displayModels.length > 0 && !hasPinAction && (
            <div id={listboxId} role="listbox" aria-labelledby={headerId}>
              {displayModels.map((model, index) => {
                const isSelected = model === currentModel;
                return (
                  <div
                    key={model}
                    ref={(el) => {
                      itemRefs.current[index] = el;
                    }}
                    role="option"
                    aria-selected={isSelected}
                    tabIndex={index === activeIndex ? 0 : -1}
                    onClick={() => handleSelectModel(model)}
                    onFocus={() => setActiveIndex(index)}
                    onKeyDown={(e) => handleListboxOptionKeyDown(e, index, model)}
                    className={`flex w-full cursor-pointer items-center gap-1 px-3 py-1.5 text-left text-xs transition-colors outline-none focus:bg-accent/10 ${
                      isSelected
                        ? 'bg-accent/10 text-accent-dark font-medium'
                        : 'text-text-secondary hover:bg-accent/5'
                    }`}
                  >
                    <span className="min-w-0 flex-1 truncate">{model}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface ReasoningEffortPickerProps {
  reasoningEffort?: ReasoningEffort;
  onReasoningEffortChange?: (effort: ReasoningEffort) => void;
}

/** 输入框里的思考强度下拉（聊天页与 Agent 页共用）。default 表示不发送 reasoning_effort 字段。 */
export function ReasoningEffortPicker({ reasoningEffort = 'default', onReasoningEffortChange }: ReasoningEffortPickerProps) {
  const headerId = useId();
  const listboxId = useId();
  const { t } = useTranslation();
  const effortLabel = reasoningEffort === 'default' ? t('input.reasoningEffortDefault') : reasoningEffort;
  const selectedIndex = REASONING_EFFORT_OPTIONS.indexOf(reasoningEffort);

  const {
    open: effortPickerOpen,
    setOpen: setEffortPickerOpen,
    close: closeEffortPicker,
    activeIndex,
    setActiveIndex,
    containerRef: effortPickerRef,
    triggerRef: effortTriggerRef,
    popupRef,
    itemRefs: effortOptionRefs,
    handlePopupKeyDown,
    handleListNavigationKeyDown,
  } = usePopupList<HTMLDivElement>({
    itemCount: REASONING_EFFORT_OPTIONS.length,
    selectedIndex,
    focusResetKey: reasoningEffort,
  });

  const handleSelectEffort = (effort: ReasoningEffort) => {
    onReasoningEffortChange?.(effort);
    closeEffortPicker(true);
  };

  // 思考强度选项键盘导航：方向键、Home/End 移动焦点、Enter/Space 选中、Esc 由外层容器处理
  const handleEffortOptionKeyDown = (e: KeyboardEvent<HTMLDivElement>, index: number, effort: ReasoningEffort) => {
    if (handleListNavigationKeyDown(e, index)) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleSelectEffort(effort);
    }
  };

  return (
    <div className="shrink-0 md:relative" ref={effortPickerRef}>
      <button
        type="button"
        ref={effortTriggerRef}
        onClick={() => setEffortPickerOpen(open => !open)}
        className={PICKER_TRIGGER}
        title={t('input.reasoningEffortHint')}
        // 按钮上只显示强度值；读屏仍朗读完整的「思考强度: 值」
        aria-label={`${t('input.reasoningEffort')}: ${effortLabel}`}
        aria-haspopup="listbox"
        aria-expanded={effortPickerOpen}
        aria-controls={effortPickerOpen ? listboxId : undefined}
      >
        <span className="truncate">{effortLabel}</span>
        <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 opacity-70" />
      </button>

      {effortPickerOpen && (
        <div
          ref={popupRef}
          tabIndex={-1}
          onKeyDown={handlePopupKeyDown}
          className="absolute bottom-full right-0 z-50 mb-1.5 w-44 max-w-full md:max-w-none max-h-[40dvh] overflow-y-auto rounded-xl border border-border-light bg-surface/95 py-1 shadow-lg backdrop-blur-xl outline-none md:left-0 md:right-auto md:mb-1 dark:bg-[rgba(25,20,37,0.95)]"
        >
          <div
            id={headerId}
            className="border-b border-border-light px-3 py-1.5 text-xs font-medium uppercase tracking-wider text-text-muted"
          >
            {t('input.reasoningEffort')}
          </div>
          <div id={listboxId} role="listbox" aria-labelledby={headerId}>
            {REASONING_EFFORT_OPTIONS.map((effort, index) => {
              const isSelected = effort === reasoningEffort;
              return (
                <div
                  key={effort}
                  ref={(el) => {
                    effortOptionRefs.current[index] = el;
                  }}
                  role="option"
                  aria-selected={isSelected}
                  tabIndex={index === activeIndex ? 0 : -1}
                  onClick={() => handleSelectEffort(effort)}
                  onFocus={() => setActiveIndex(index)}
                  onKeyDown={(e) => handleEffortOptionKeyDown(e, index, effort)}
                  className={`w-full cursor-pointer px-3 py-1.5 text-left text-xs transition-colors outline-none focus:bg-accent/10 ${
                    isSelected
                      ? 'bg-accent/10 text-accent-dark font-medium'
                      : 'text-text-secondary hover:bg-accent/5'
                  }`}
                >
                  {effort === 'default' ? t('input.reasoningEffortDefault') : effort}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
