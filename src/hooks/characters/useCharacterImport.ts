'use client';

import { useRef, useState, type ChangeEvent } from 'react';
import type { Character } from '@/types';
import type { BackupParts } from '@/lib/character-portability/format';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import type { CharacterDraft } from '@/hooks/characters/useCharacterDraft';

interface ImportResponse {
  ok?: boolean;
  error?: string;
  memoriesImported?: number;
  conversationsImported?: number;
  profilesImported?: number;
  profileVersionsImported?: number;
  embeddingsImported?: number;
  characterDraft?: Partial<Character>;
  droppedCardFields?: string[];
  warnings?: Array<{ message?: string; droppedFields?: string[] }>;
}

/** 把角色卡或备份导入当前角色：选文件、确认范围、提交和结果提示。 */
export function useCharacterImport({ character, draftRevisionRef, mergeIntoLatest }: CharacterDraft) {
  const { t, lang } = useTranslation();
  const [importMsg, setImportMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [importDroppedWarning, setImportDroppedWarning] = useState<string | null>(null);
  const [pendingImport, setPendingImport] = useState<{ fileName: string; file: File } | null>(null);
  const [importing, setImporting] = useState(false);
  // 同步守卫：state 要等下一次渲染才生效，连点时第二次 click 仍会进来
  const importingRef = useRef(false);
  const [presetRefreshKey, setPresetRefreshKey] = useState(0);
  const characterImportRef = useRef<HTMLInputElement>(null);

  const handleImportCharacterCard = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file || !character) return;

    setImportMsg(null);
    setImportDroppedWarning(null);
    setPendingImport({ fileName: file.name, file });
    if (characterImportRef.current) characterImportRef.current.value = '';
  };

  const applyPendingImport = async (options: BackupParts) => {
    if (!pendingImport || !character || importingRef.current) return;
    importingRef.current = true;
    setImporting(true);
    const draftRevision = draftRevisionRef.current;

    try {
      const params = new URLSearchParams({
        target_character_id: character.id,
        include_character: options.includeCharacter ? '1' : '0',
        include_memories: options.includeMemories ? '1' : '0',
        include_conversations: options.includeConversations ? '1' : '0',
        include_profiles: options.includeProfiles ? '1' : '0',
        // embedding 默认关闭，仅在勾选时传 1，不传 0（与导出端语义对称：默认关）
        ...(options.includeEmbeddings ? { include_embeddings: '1' } : {}),
      });
      const isPngFile = pendingImport.file.type === 'image/png'
        || pendingImport.file.name.toLowerCase().endsWith('.png');
      const response = await fetch('/api/import?' + params.toString(), {
        method: 'POST',
        headers: { 'Content-Type': isPngFile ? 'image/png' : 'application/json' },
        body: pendingImport.file,
      });
      const data = await response.json() as ImportResponse;
      if (!response.ok || !data.ok) throw new Error(data.error || t('editor.importError'));

      const characterDraft = options.includeCharacter && draftRevisionRef.current === draftRevision
        ? data.characterDraft
        : undefined;
      if (characterDraft) mergeIntoLatest(characterDraft);
      setPresetRefreshKey(value => value + 1);

      // 拼接导入成功提示，包含记忆/对话/画像/向量索引的数量
      const parts: string[] = [];
      if (data.memoriesImported) parts.push(`${data.memoriesImported} ${t('import.memoriesUnit')}`);
      if (data.conversationsImported) parts.push(`${data.conversationsImported} ${t('import.conversationsUnit')}`);
      if (data.profilesImported) parts.push(`${data.profilesImported} ${t('import.profilesUnit')}`);
      if (data.profileVersionsImported) parts.push(`${data.profileVersionsImported} ${t('import.profileVersionsUnit')}`);
      if (data.embeddingsImported) parts.push(`${data.embeddingsImported} ${t('import.embeddingsUnit')}`);
      const summary = parts.length > 0 ? parts.join('，') : t('import.nothingImported');
      // 被丢弃的世界书 / 昵称 / 群开场白等单独做成常驻琥珀色提示条，按当前界面语言展示，避免 5 秒后消失被漏看
      const droppedKeys = new Set<string>();
      for (const warning of data.warnings ?? []) {
        for (const field of warning.droppedFields ?? []) droppedKeys.add(field);
      }
      for (const field of data.droppedCardFields ?? []) droppedKeys.add(field);
      if (droppedKeys.size > 0) {
        const labels = Array.from(droppedKeys).map(field => {
          const key = `import.droppedField.${field}`;
          const label = t(key);
          return label === key ? field : label;
        });
        const sep = lang === 'zh' ? '、' : ', ';
        setImportDroppedWarning(formatTemplate(t('import.droppedCardFieldsWarning'), { fields: labels.join(sep) }));
      } else {
        setImportDroppedWarning(null);
      }
      // 普通成功摘要里不再重复拼接服务端按请求语言生成的丢弃警告（上面已用当前界面语言常驻展示）
      const nonDroppedWarnings = (data.warnings ?? [])
        .filter(warning => !warning.droppedFields)
        .flatMap(warning => warning.message ? [warning.message] : []);
      setImportMsg({ type: 'ok', text: `${t('import.successPrefix')}${summary}。${characterDraft ? t('import.characterFormHint') : ''}${nonDroppedWarnings.length ? ` ${nonDroppedWarnings.join(' ')}` : ''}` });
    } catch (err) {
      setImportMsg({ type: 'err', text: err instanceof Error ? err.message : t('editor.importError') });
    } finally {
      importingRef.current = false;
      setImporting(false);
      setPendingImport(null);
      if (characterImportRef.current) characterImportRef.current.value = '';
      setTimeout(() => setImportMsg(null), 5000);
    }
  };

  return {
    characterImportRef,
    importMsg,
    importDroppedWarning,
    dismissDroppedWarning: () => setImportDroppedWarning(null),
    pendingImport,
    cancelPendingImport: () => setPendingImport(null),
    importing,
    presetRefreshKey,
    handleImportCharacterCard,
    applyPendingImport,
  };
}
