'use client';

import type { ChangeEvent } from 'react';
import { useTranslation } from '@/lib/i18n-context';
import { useToast } from '@/components/ui/Toast';
import { getErrorMessage, parseJsonResponse } from '@/lib/http';
import type { CharacterDraft } from '@/hooks/characters/useCharacterDraft';

/** 上传头像并写回草稿；上传期间表单被放弃或重新载入时，丢弃迟到的结果。 */
export function useCharacterAvatarUpload({ character, draftRevisionRef, update }: CharacterDraft) {
  const { t } = useTranslation();
  const { showToast } = useToast();

  return async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.target;
    const file = input.files?.[0];
    // 清空 value：否则上传失败后重选同一个文件不会触发 change
    input.value = '';
    if (!file || !character) return;
    const draftRevision = draftRevisionRef.current;
    const formData = new FormData();
    formData.append('avatar', file);
    try {
      const { url } = await parseJsonResponse<{ url: string }>(
        await fetch('/api/upload', { method: 'POST', body: formData }),
      );
      if (draftRevisionRef.current !== draftRevision) return;
      update('avatar_url', url);
    } catch (error) {
      showToast(`${t('common.operationFailed')}: ${getErrorMessage(error)}`, 'error');
    }
  };
}
