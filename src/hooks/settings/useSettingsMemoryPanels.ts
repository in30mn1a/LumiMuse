'use client';

import { useCallback, useEffect, useState } from 'react';
import { useMemoryArchivePanel } from '@/hooks/settings/useMemoryArchivePanel';
import { useMemoryIndexPanel } from '@/hooks/settings/useMemoryIndexPanel';
import { useMemoryManagementCharacters } from '@/hooks/settings/useMemoryManagementCharacters';
import { useMemoryProfilePanel } from '@/hooks/settings/useMemoryProfilePanel';

interface UseSettingsMemoryPanelsOptions {
  /** 正在看「记忆」分类；进入时才加载面板数据 */
  active: boolean;
  t: (key: string) => string;
  showToast: Parameters<typeof useMemoryIndexPanel>[0]['showToast'];
}

/** 记忆分类下的索引、画像、归档面板，以及它们共用的角色选择。 */
export function useSettingsMemoryPanels({ active, t, showToast }: UseSettingsMemoryPanelsOptions) {
  const [pendingCharacterId, setPendingCharacterId] = useState<string | null>(null);
  const memoryManagementPanel = useMemoryManagementCharacters();
  const memoryIndexPanel = useMemoryIndexPanel({ active, t, showToast });
  const { loadMemoryIndexStatus } = memoryIndexPanel;
  const memoryProfilePanel = useMemoryProfilePanel({
    characterId: memoryManagementPanel.memoryManagementCharacterId,
    memoryManagementCharacterIdRef: memoryManagementPanel.memoryManagementCharacterIdRef,
    t,
    showToast,
  });
  const memoryArchivePanel = useMemoryArchivePanel({
    characterId: memoryManagementPanel.memoryManagementCharacterId,
    memoryManagementCharacterIdRef: memoryManagementPanel.memoryManagementCharacterIdRef,
    loadMemoryIndexStatus,
    t,
    showToast,
  });
  const { loadMemoryManagementCharacters } = memoryManagementPanel;

  const applyCharacterChange = (characterId: string) => {
    memoryManagementPanel.handleMemoryManagementCharacterChange(characterId, {
      resetProfile: memoryProfilePanel.resetProfile,
      resetArchiveForCharacterChange: memoryArchivePanel.resetArchiveForCharacterChange,
      loadMemoryProfile: memoryProfilePanel.loadMemoryProfile,
      loadMemoryArchiveMemories: memoryArchivePanel.loadMemoryArchiveMemories,
      loadMemoryArchiveBatches: memoryArchivePanel.loadMemoryArchiveBatches,
    });
  };

  /** 画像有未保存的修改时先等主人确认，否则直接切换。 */
  const requestCharacterChange = (characterId: string) => {
    if (
      characterId !== memoryManagementPanel.memoryManagementCharacterId
      && memoryProfilePanel.isProfileDraftDirty
    ) {
      setPendingCharacterId(characterId);
      return;
    }
    applyCharacterChange(characterId);
  };
  const confirmCharacterChange = () => {
    const nextId = pendingCharacterId;
    setPendingCharacterId(null);
    if (nextId !== null) applyCharacterChange(nextId);
  };
  const cancelCharacterChange = () => setPendingCharacterId(null);

  const loadMemoryPanelState = useCallback(async () => {
    void loadMemoryIndexStatus();
    await loadMemoryManagementCharacters({
      loadMemoryProfile: memoryProfilePanel.loadMemoryProfile,
      loadMemoryArchiveMemories: memoryArchivePanel.loadMemoryArchiveMemories,
      loadMemoryArchiveBatches: memoryArchivePanel.loadMemoryArchiveBatches,
    });
  }, [
    loadMemoryIndexStatus,
    loadMemoryManagementCharacters,
    memoryArchivePanel.loadMemoryArchiveBatches,
    memoryArchivePanel.loadMemoryArchiveMemories,
    memoryProfilePanel.loadMemoryProfile,
  ]);

  useEffect(() => {
    if (!active) return;
    void loadMemoryPanelState();
  }, [active, loadMemoryPanelState]);

  return {
    memoryManagementPanel,
    memoryIndexPanel,
    memoryProfilePanel,
    memoryArchivePanel,
    characterChangePending: pendingCharacterId !== null,
    requestCharacterChange,
    confirmCharacterChange,
    cancelCharacterChange,
  };
}
