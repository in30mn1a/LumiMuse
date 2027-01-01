'use client';

import { useEffect, useRef, useState, type SubmitEvent, type KeyboardEvent } from 'react';
import type { BehaviorPill, Settings } from '@/types';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { getErrorMessage, parseJsonResponse } from '@/lib/http';
import { invalidateSettingsCache } from '@/lib/client-fetch-cache';
import { behaviorPillLabel, syncEditedPill } from '@/hooks/chat/useBehaviorPill';
import Modal from '@/components/ui/Modal';
import ConfirmModal from '@/components/ui/ConfirmModal';
import ContentState from '@/components/ui/ContentState';
import { CheckIcon, PencilIcon, PlusIcon, TrashIcon, XIcon } from '@/components/ui/icons';
import { useToast } from '@/components/ui/Toast';

interface Props {
  armed: BehaviorPill | null;
  lastUsed: BehaviorPill | null;
  /** 挂上一颗；传 null 取下 */
  onArm: (pill: BehaviorPill | null) => void;
  onClose: () => void;
}

/** 正在填写的表单；id 为 null 表示新建 */
interface PillForm {
  id: string | null;
  name: string;
  content: string;
}

// 药盒整份写回，所以写入必须排队；队列放在模块级，离开页面再回来也接着排
let writeChain: Promise<unknown> = Promise.resolve();

function enqueueWrite(task: () => Promise<void>): Promise<void> {
  const run = writeChain.then(task);
  writeChain = run.catch(() => undefined);
  return run;
}

// 不用 crypto.randomUUID：HTTP 自托管不是安全上下文，浏览器里没有它
function newPillId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function pillFromForm(form: PillForm): BehaviorPill {
  return { id: form.id ?? newPillId(), name: form.name.trim(), content: form.content.trim() };
}

const ICON_BUTTON = 'flex min-h-11 min-w-10 shrink-0 items-center justify-center rounded-full text-text-muted transition-colors';

/** 行为药丸面板。由调用方条件挂载，每次打开都重新读取药盒。 */
export default function BehaviorPillModal({ armed, lastUsed, onArm, onClose }: Props) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [load, setLoad] = useState<'loading' | 'failed' | 'ready'>('loading');
  const [loadAttempt, setLoadAttempt] = useState(0);
  // 界面只显示服务端确认过的列表，写入失败时自然停在原样
  const [pills, setPills] = useState<BehaviorPill[]>([]);
  const confirmedRef = useRef<BehaviorPill[]>([]);
  const [form, setForm] = useState<PillForm | null>(null);
  const [pendingDelete, setPendingDelete] = useState<BehaviorPill | null>(null);
  const [writing, setWriting] = useState(false);
  const writingRef = useRef(false);
  const newButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        // 之前的写入可能还在路上，等它落库再读，否则会拿旧列表把它盖掉
        await writeChain;
        const settings = await parseJsonResponse<Partial<Settings>>(await fetch('/api/settings'));
        if (cancelled) return;
        // 读不到列表一律按失败处理，不能当成空药盒再写回去
        if (!Array.isArray(settings.behavior_pills)) throw new Error('Invalid behavior_pills');
        confirmedRef.current = settings.behavior_pills;
        setPills(settings.behavior_pills);
        setLoad('ready');
      } catch {
        if (!cancelled) setLoad('failed');
      }
    })();
    return () => { cancelled = true; };
  }, [loadAttempt]);

  // 离开表单、删掉一行后，原来聚焦的元素已经不在：焦点接到「新建」上，免得掉出弹窗
  const listActive = form === null && pendingDelete === null;
  useEffect(() => {
    if (listActive && document.activeElement === document.body) newButtonRef.current?.focus();
  }, [listActive]);

  const retryLoad = () => {
    setLoad('loading');
    setLoadAttempt(attempt => attempt + 1);
  };

  /** 在服务端最后确认的列表上改一处并写回；失败时提示。返回是否成功。 */
  const writePills = async (apply: (current: BehaviorPill[]) => BehaviorPill[]): Promise<boolean> => {
    if (writingRef.current) return false;
    writingRef.current = true;
    setWriting(true);
    let saved = false;
    try {
      await enqueueWrite(async () => {
        const next = apply(confirmedRef.current);
        await parseJsonResponse<unknown>(await fetch('/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ behavior_pills: next }),
        }));
        invalidateSettingsCache();
        confirmedRef.current = next;
        setPills(next);
      });
      saved = true;
    } catch (error) {
      showToast(`${t('settings.saveFailed')}: ${getErrorMessage(error)}`, 'error');
    } finally {
      writingRef.current = false;
      setWriting(false);
    }
    return saved;
  };

  const handleClose = () => {
    // 正在保存时不关：万一失败，填好的内容还要留给主人
    if (!writingRef.current && !writing) onClose();
  };

  const togglePill = (pill: BehaviorPill) => {
    if (armed?.id === pill.id) {
      onArm(null);
      return;
    }
    onArm(pill);
    onClose();
  };

  const armOnce = (current: PillForm) => {
    onArm(pillFromForm(current));
    onClose();
  };

  const handleSave = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!form || !form.content.trim() || load !== 'ready' || writingRef.current || writing) return;
    const isNew = form.id === null;
    const pill = pillFromForm(form);
    const saved = await writePills(current => (
      isNew ? [...current, pill] : current.map(item => (item.id === pill.id ? pill : item))
    ));
    if (!saved) return;
    if (!isNew) syncEditedPill(pill);
    setForm(null);
  };

  // 输入法组字时的 Esc 只是取消候选词，冒泡到 Modal 会关掉面板、丢掉草稿
  const handleFormKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
    if (event.key === 'Escape' && composing) event.stopPropagation();
  };

  const confirmDelete = async () => {
    if (!pendingDelete || writingRef.current || writing) return;
    await writePills(current => current.filter(item => item.id !== pendingDelete.id));
    setPendingDelete(null);
  };

  const renderPill = (pill: BehaviorPill, editable: boolean) => {
    const label = behaviorPillLabel(pill);
    const isArmed = armed?.id === pill.id;
    return (
      <div
        className={`flex min-w-0 items-center rounded-2xl border pr-1 transition-colors ${
          isArmed ? 'border-accent/40 bg-accent/12' : 'border-border-light hover:bg-accent/5'
        }`}
      >
        <button
          type="button"
          onClick={() => togglePill(pill)}
          aria-pressed={isArmed}
          className="flex min-h-12 min-w-0 flex-1 items-center gap-2 rounded-2xl px-3.5 py-2 text-left"
        >
          <span className="min-w-0 flex-1">
            <span className={`block truncate text-sm font-medium ${isArmed ? 'text-accent-dark' : 'text-text-primary'}`}>{label}</span>
            {pill.name.trim() && (
              <span className="mt-0.5 block truncate text-xs text-text-muted">{pill.content}</span>
            )}
          </span>
          {isArmed && <CheckIcon className="h-4 w-4 shrink-0 text-accent-dark" />}
        </button>
        {editable && (
          <>
            <button
              type="button"
              onClick={() => setForm({ ...pill })}
              className={`${ICON_BUTTON} hover:bg-accent/8 hover:text-accent-dark`}
              title={t('common.edit')}
              aria-label={formatTemplate(t('pill.editLabel'), { name: label })}
            >
              <PencilIcon className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => setPendingDelete(pill)}
              className={`${ICON_BUTTON} hover:bg-surface-2 hover:text-danger`}
              title={t('common.delete')}
              aria-label={formatTemplate(t('pill.deleteLabel'), { name: label })}
            >
              <TrashIcon className="h-4 w-4" />
            </button>
          </>
        )}
      </div>
    );
  };

  const retryButton = (
    <button type="button" onClick={retryLoad} className="soft-button soft-button-secondary">
      {t('common.retry')}
    </button>
  );

  return (
    <>
      <Modal
        open
        onClose={handleClose}
        ariaLabel={t('pill.title')}
        suspended={pendingDelete !== null}
        // 填到一半时误触背景不该丢内容
        closeOnBackdrop={form === null}
        padded={false}
        scrollable={false}
        dialogClassName="surface-panel flex max-h-[85dvh] w-full max-w-md flex-col overflow-hidden outline-none"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 px-5 pt-4">
          <div className="min-w-0">
            <h3 className="section-title text-lg">{t('pill.title')}</h3>
            <p className="mt-1.5 text-xs leading-relaxed text-text-muted">{t('pill.hint')}</p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            disabled={writing}
            className="-mr-2 -mt-2 flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-xl text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
            aria-label={t('common.close')}
          >
            <XIcon className="h-4 w-4" />
          </button>
        </div>

        {form ? (
          <form
            onSubmit={event => void handleSave(event)}
            onKeyDown={handleFormKeyDown}
            className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 pb-5 pt-4"
          >
            <label className="block text-xs text-text-muted">
              <span className="mb-1 block">{t('pill.content')}</span>
              <textarea
                autoFocus
                value={form.content}
                onChange={event => setForm({ ...form, content: event.target.value })}
                rows={4}
                placeholder={t('pill.contentPlaceholder')}
                readOnly={writing}
                className="textarea-rich block min-h-[7rem]"
              />
            </label>
            <label className="block text-xs text-text-muted">
              <span className="mb-1 block">{t('pill.name')}</span>
              <input
                value={form.name}
                onChange={event => setForm({ ...form, name: event.target.value })}
                placeholder={t('pill.namePlaceholder')}
                readOnly={writing}
                className="input-rich"
              />
            </label>

            {load === 'failed' && (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-danger">{t('pill.saveUnavailable')}</p>
                {retryButton}
              </div>
            )}

            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setForm(null)}
                disabled={writing}
                className="soft-button soft-button-ghost disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t('common.cancel')}
              </button>
              {form.id === null && (
                <button
                  type="button"
                  onClick={() => armOnce(form)}
                  disabled={writing || !form.content.trim()}
                  className="soft-button soft-button-secondary disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t('pill.useOnce')}
                </button>
              )}
              <button
                type="submit"
                disabled={writing || load !== 'ready' || !form.content.trim()}
                aria-busy={writing}
                className="soft-button soft-button-primary disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t('common.save')}
              </button>
            </div>
          </form>
        ) : (
          <>
            <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-4">
              {lastUsed && (
                <section className="mb-4">
                  <h4 className="mb-1.5 text-xs text-text-muted">{t('pill.lastUsed')}</h4>
                  {renderPill(lastUsed, false)}
                </section>
              )}
              <h4 className="mb-1.5 text-xs text-text-muted">{t('pill.saved')}</h4>
              {load === 'loading' ? (
                <ContentState mode="loading" title={t('common.loading')} />
              ) : load === 'failed' ? (
                <ContentState mode="error" title={t('pill.loadFailed')} action={retryButton} />
              ) : pills.length === 0 ? (
                <ContentState mode="empty" title={t('pill.empty')} description={t('pill.emptyHint')} />
              ) : (
                <ul className="space-y-2">
                  {pills.map(pill => <li key={pill.id}>{renderPill(pill, true)}</li>)}
                </ul>
              )}
            </div>
            <div className="shrink-0 px-5 pb-5 pt-3">
              <button
                ref={newButtonRef}
                type="button"
                onClick={() => setForm({ id: null, name: '', content: '' })}
                className="soft-button soft-button-secondary w-full"
              >
                <PlusIcon className="h-4 w-4" />
                {t('pill.new')}
              </button>
            </div>
          </>
        )}
      </Modal>

      <ConfirmModal
        open={pendingDelete !== null}
        title={t('pill.deleteTitle')}
        message={pendingDelete ? formatTemplate(t('pill.deleteConfirm'), { name: behaviorPillLabel(pendingDelete) }) : ''}
        danger
        busy={writing}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setPendingDelete(null)}
      />
    </>
  );
}
