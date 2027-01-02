'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslation } from '@/lib/i18n-context';
import { useToast } from '@/components/ui/Toast';
import { getErrorMessage, parseJsonResponse } from '@/lib/http';
import { clearCharacterContext } from '@/lib/character-context-cache';
import { getCharacterListCache, setCharacterListCache } from '@/lib/character-list-cache';
import { forgetImageBlobs } from '@/lib/image-blob-cache';
import { dismissVirtualKeyboard } from '@/lib/virtual-keyboard';
import type { CharacterDraft } from '@/hooks/characters/useCharacterDraft';
import type { CreationFlow } from '@/hooks/characters/useCreationFlow';

interface UseCharacterEditorActionsOptions {
  id: string;
  draft: CharacterDraft;
  creationFlow: CreationFlow;
  /** 模型绑定填写有误时调用，用来切到对应标签页 */
  onInvalidBindings: () => void;
}

/** 保存、放弃、离开、复制、删除：这些操作共用 operationRef，同一时间只允许一个在进行。 */
export function useCharacterEditorActions({
  id,
  draft,
  creationFlow,
  onInvalidBindings,
}: UseCharacterEditorActionsOptions) {
  const { character, characterRef, hasUnsavedChanges, clearUnsaved, restoreSaved } = draft;
  const { isCleanupEligible, endCreationFlow } = creationFlow;
  const router = useRouter();
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [confirmAction, setConfirmAction] = useState<'discard' | 'reset' | 'delete' | 'duplicate' | null>(null);
  const deleteInFlightRef = useRef(false);
  const operationRef = useRef(false);

  // 必须先收起软键盘再跳：iOS 带着键盘切回首页，键盘收起时视口/触摸区域会错位，
  // 而首页抽屉锁住了文档滚动，错位无法被纠正，角色列表就滑不动（长按拖拽触发重绘才恢复）。
  const returnToSidebar = async () => {
    await dismissVirtualKeyboard();
    sessionStorage.setItem('lumimuse_open_sidebar', '1');
    router.push('/');
  };

  // 若当前角色是刚刚新建且从未保存过的空白角色，取消离开时自动删除，避免残留孤儿角色。
  const discardAndLeave = async () => {
    if (operationRef.current || !character) return;
    operationRef.current = true;
    setLeaving(true);
    setConfirmAction(null);
    try {
      if (isCleanupEligible()) {
        const response = await fetch(`/api/characters/${id}`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json', 'X-Character-Cleanup': character.created_at },
        });
        const data = await parseJsonResponse<{ ok: boolean; deleted?: boolean; deletedUrls?: string[] }>(response);
        if (data.deleted) {
          await forgetImageBlobs(data.deletedUrls ?? []).catch(() => {});
          const cached = getCharacterListCache();
          if (cached) setCharacterListCache(cached.filter(c => c.id !== id));
          clearCharacterContext(id);
        }
      }
      endCreationFlow();
      clearUnsaved();
      await returnToSidebar();
    } catch (error) {
      showToast(`${t('editor.deleteFailed')}: ${getErrorMessage(error)}`, 'error');
    } finally {
      operationRef.current = false;
      setLeaving(false);
    }
  };

  // 取消按钮：若存在未保存修改，先弹 ConfirmModal，确认后才离开（若为未保存新建角色则自动清理）。
  const handleCancel = () => {
    if (operationRef.current) return;
    if (hasUnsavedChanges) {
      setConfirmAction('discard');
      return;
    }
    void discardAndLeave();
  };

  const requestReset = () => {
    if (!operationRef.current && hasUnsavedChanges) setConfirmAction('reset');
  };

  const resetFormChanges = () => {
    if (operationRef.current) return;
    if (restoreSaved()) setConfirmAction(null);
  };

  const handleSave = async () => {
    if (operationRef.current || !characterRef.current) return;
    // blur 可能先提交标签，读取同步快照，避免点击保存时使用旧渲染闭包。
    const snapshot = characterRef.current;
    const bindings = snapshot.model_preset_bindings ?? [];
    if (bindings.some(row => !row.model.trim())) {
      onInvalidBindings();
      showToast(t('preset.modelBindEmptyModel'), 'error');
      return;
    }
    const models = bindings.map(row => row.model.trim());
    if (new Set(models).size !== models.length) {
      onInvalidBindings();
      showToast(t('preset.modelBindDuplicate'), 'error');
      return;
    }
    operationRef.current = true;
    setSaving(true);
    try {
      const response = await fetch(`/api/characters/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...snapshot,
          model_preset_bindings: bindings.map(row => ({
            model: row.model.trim(),
            preset_id: row.preset_id || '__none__',
          })),
        }),
      });
      // 非 2xx 视为失败
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error((data as { error?: string }).error || `HTTP ${response.status}`);
      }
      if (sessionStorage.getItem('lumimuse_new_character_id') === id) {
        sessionStorage.removeItem('lumimuse_new_character_id');
      }
      endCreationFlow();
      clearUnsaved();
      showToast(t('editor.saveSuccess'), 'success');
      // await：等键盘收起期间保持 saving，避免重复点保存
      await returnToSidebar();
    } catch (err) {
      showToast(`${t('editor.saveFailed')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      operationRef.current = false;
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (deleteInFlightRef.current) return;
    if (operationRef.current) return;
    if (confirmAction !== 'delete') {
      setConfirmAction('delete');
      return;
    }
    setConfirmAction(null);
    deleteInFlightRef.current = true;
    operationRef.current = true;
    setDeleting(true);
    try {
      // 注意：proxy.ts 的 CSRF 校验要求写方法（含 DELETE）带 application/json 头
      const response = await fetch(`/api/characters/${id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await parseJsonResponse<{ ok: boolean; deletedUrls?: string[] }>(response);
      try {
        await forgetImageBlobs(data.deletedUrls ?? []);
      } catch (error) {
        console.warn('[image-cache] 角色删除已成功，但本地图片缓存失效失败：', error);
      }
      if (sessionStorage.getItem('lumimuse_new_character_id') === id) {
        sessionStorage.removeItem('lumimuse_new_character_id');
      }
      const cached = getCharacterListCache();
      if (cached) {
        setCharacterListCache(cached.filter(c => c.id !== id));
      }
      // 删除成功后清掉该角色的本地上下文缓存（内存 + IndexedDB），避免同 id 重建/导入时闪幽灵快照
      clearCharacterContext(id);
      // 删除成功后离开页面前清除 dirty，避免触发 beforeunload
      clearUnsaved();
      endCreationFlow();
      router.push('/');
    } catch (err) {
      operationRef.current = false;
      deleteInFlightRef.current = false;
      setDeleting(false);
      showToast(`${t('editor.deleteFailed')}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleDuplicate = async () => {
    if (operationRef.current) return;
    if (confirmAction !== 'duplicate') {
      setConfirmAction('duplicate');
      return;
    }
    setConfirmAction(null);
    operationRef.current = true;
    setDuplicating(true);
    try {
      // 注意：proxy.ts 的 CSRF 校验要求写方法带 application/json 头
      const response = await fetch(`/api/characters/${id}/duplicate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || t('editor.duplicateError'));
      router.push(`/characters/${data.id}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('editor.duplicateError'), 'error');
    } finally {
      operationRef.current = false;
      setDuplicating(false);
    }
  };

  const confirmPendingAction = () => {
    if (confirmAction === 'delete') {
      void handleDelete();
    } else if (confirmAction === 'duplicate') {
      void handleDuplicate();
    } else if (confirmAction === 'discard') {
      void discardAndLeave();
    } else if (confirmAction === 'reset') {
      resetFormChanges();
    }
  };

  return {
    saving,
    deleting,
    duplicating,
    busy: saving || deleting || duplicating || leaving,
    confirmAction,
    confirmPendingAction,
    dismissConfirm: () => setConfirmAction(null),
    handleCancel,
    requestReset,
    handleSave,
    handleDelete,
    handleDuplicate,
  };
}
