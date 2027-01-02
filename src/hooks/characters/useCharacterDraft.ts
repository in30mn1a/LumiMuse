'use client';

import { useEffect, useRef, useState } from 'react';
import type { Character } from '@/types';
import { useTranslation } from '@/lib/i18n-context';
import { useToast } from '@/components/ui/Toast';
import { getErrorMessage, parseJsonResponse } from '@/lib/http';

export type UpdateCharacter = <K extends keyof Character>(field: K, value: Character[K]) => void;
export type PatchCharacter = (changes: Partial<Character>) => void;
export type TagDraftField = 'image_tags' | 'user_image_tags';

/** 角色表单的载入与草稿：最新表单、已保存快照、未保存标记和关闭页面前的拦截。 */
export function useCharacterDraft(id: string) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [character, setCharacter] = useState<Character | null>(null);
  const characterRef = useRef<Character | null>(null);
  const savedCharacterRef = useRef<Character | null>(null);
  const draftRevisionRef = useRef(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [tagResetRevision, setTagResetRevision] = useState(0);
  const [tagDrafts, setTagDrafts] = useState({ image_tags: '', user_image_tags: '' });
  // dirty 标记：表单是否存在未保存的修改。
  // - update() / patch() / mergeIntoLatest() 会置为 true
  // - 保存成功后由 clearUnsaved() 置为 false
  // 用于：取消按钮二次确认 + beforeunload 浏览器关闭/刷新拦截
  const [dirty, setDirty] = useState(false);
  const hasUnsavedChanges = dirty || Boolean(tagDrafts.image_tags || tagDrafts.user_image_tags);

  useEffect(() => {
    characterRef.current = character;
  }, [character]);

  useEffect(() => {
    draftRevisionRef.current += 1;
    let cancelled = false;
    void (async () => {
      try {
        const loadedCharacter = await parseJsonResponse<Character>(await fetch(`/api/characters/${id}`));
        if (!cancelled) {
          savedCharacterRef.current = loadedCharacter;
          characterRef.current = loadedCharacter;
          setCharacter(loadedCharacter);
          setDirty(false);
          setTagDrafts({ image_tags: '', user_image_tags: '' });
          setTagResetRevision(value => value + 1);
        }
      } catch (error) {
        if (!cancelled) {
          setLoadError(getErrorMessage(error));
          showToast(`${t('common.loadFailed')}: ${getErrorMessage(error)}`, 'error');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, loadAttempt, showToast, t]);

  // beforeunload：dirty 时拦截浏览器关闭/刷新/前进后退，避免误丢修改。
  // 注意：现代浏览器会忽略我们设置的提示文案，统一显示其原生提示，但仍需调用以触发拦截。
  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [hasUnsavedChanges]);

  const retryLoad = () => {
    setLoadError(null);
    setLoadAttempt(value => value + 1);
  };

  const clearUnsaved = () => {
    setDirty(false);
    setTagDrafts({ image_tags: '', user_image_tags: '' });
  };

  /** 恢复到上次保存的表单；当前角色还没有可用快照时返回 false。 */
  const restoreSaved = () => {
    const savedCharacter = savedCharacterRef.current;
    if (savedCharacter?.id !== id) return false;
    // 放弃只恢复表单，不撤销导入数据或删除已上传文件；迟到响应不能再覆盖快照。
    draftRevisionRef.current += 1;
    characterRef.current = savedCharacter;
    setCharacter(savedCharacter);
    clearUnsaved();
    setTagResetRevision(value => value + 1);
    return true;
  };

  /** 以最新表单为底合并：请求期间的编辑不能被发起请求时的旧快照盖掉。 */
  const mergeIntoLatest: PatchCharacter = (changes) => {
    if (!character) return;
    // 任意字段被修改即标记为 dirty，触发未保存提示
    setDirty(true);
    const next = { ...(characterRef.current ?? character), ...changes };
    characterRef.current = next;
    setCharacter(next);
  };

  const update: UpdateCharacter = (field, value) => mergeIntoLatest({ [field]: value });

  /** 以当前渲染的表单为底合并，供下拉框这类一次改完的控件使用；characterRef 由上面的 effect 同步。 */
  const patch: PatchCharacter = (changes) => {
    if (!character) return;
    setDirty(true);
    setCharacter({ ...character, ...changes });
  };

  const setTagDraft = (field: TagDraftField, value: string) => {
    setTagDrafts(prev => ({ ...prev, [field]: value }));
  };

  return {
    character,
    characterRef,
    draftRevisionRef,
    loadError,
    retryLoad,
    hasUnsavedChanges,
    tagResetRevision,
    setTagDraft,
    clearUnsaved,
    restoreSaved,
    mergeIntoLatest,
    update,
    patch,
  };
}

export type CharacterDraft = ReturnType<typeof useCharacterDraft>;
