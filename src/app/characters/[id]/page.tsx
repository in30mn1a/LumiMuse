'use client';

import { useState, useEffect, use, useRef, type ChangeEvent } from 'react';
import { Character } from '@/types';
import { useRouter } from 'next/navigation';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import { useDocumentTitle } from '@/lib/use-document-title';
import { useToast } from '@/components/ui/Toast';
import { ArrowLeftIcon, CameraIcon } from '@/components/ui/icons';
import FormField from '@/components/ui/FormField';
import Modal from '@/components/ui/Modal';
import ConfirmModal from '@/components/ui/ConfirmModal';
import DropdownMenu from '@/components/ui/DropdownMenu';
import InlineNotice from '@/components/ui/InlineNotice';
import TagChipInput from '@/components/ui/TagChipInput';
import PresetSelectField from '@/components/ui/PresetSelectField';
import ModelPresetBindingsField from '@/components/ui/ModelPresetBindingsField';
import CharacterTaskModelsField from '@/components/ui/CharacterTaskModelsField';
import { CharacterExportDialog } from '@/components/characters/CharacterExportDialog';
import { normalizeAlternateGreetings } from '@/lib/alternate-greetings';
import { getErrorMessage, parseJsonResponse } from '@/lib/http';
import { clearCharacterContext } from '@/lib/character-context-cache';
import { getCharacterListCache, setCharacterListCache } from '@/lib/character-list-cache';
import { forgetImageBlobs } from '@/lib/image-blob-cache';
import { dismissVirtualKeyboard } from '@/lib/virtual-keyboard';
import {
  disableProactiveNotifications,
  enableProactiveNotifications,
  readNotificationStatus,
  type NotificationStatus,
} from '@/lib/notifications-client';

interface Props {
  params: Promise<{ id: string }>;
}

type EditorTab = 'identity' | 'world' | 'prompt' | 'models' | 'image' | 'proactive';

const EDITOR_TABS: Array<{ id: EditorTab; label: string }> = [
  { id: 'identity', label: 'editor.tabIdentity' },
  { id: 'world', label: 'editor.tabWorld' },
  { id: 'prompt', label: 'editor.tabPrompt' },
  { id: 'models', label: 'editor.tabModels' },
  { id: 'image', label: 'editor.tabImage' },
  { id: 'proactive', label: 'editor.tabProactive' },
];

const ICON_BUTTON = 'flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-xl text-text-secondary transition-colors hover:bg-surface-2 hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50';
const MENU_ITEM = 'flex min-h-11 w-full items-center px-4 text-left text-sm text-text-primary transition-colors hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50';
const FIELD_LABEL = 'mb-2 block text-sm font-medium text-text-secondary';
const PANEL = 'surface-panel space-y-5 p-4 sm:p-5';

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

function ImportDialog({
  fileName,
  busy,
  onCancel,
  onConfirm,
}: {
  fileName: string;
  /** 导入请求进行中：锁住选项与按钮，防止重复提交把同一份数据导入两次 */
  busy: boolean;
  onCancel: () => void;
  onConfirm: (options: {
    includeCharacter: boolean;
    includeMemories: boolean;
    includeConversations: boolean;
    includeProfiles: boolean;
    includeEmbeddings: boolean;
  }) => void;
}) {
  const { t } = useTranslation();
  const [includeCharacter, setIncludeCharacter] = useState(true);
  const [includeMemories, setIncludeMemories] = useState(true);
  const [includeConversations, setIncludeConversations] = useState(true);
  const [includeProfiles, setIncludeProfiles] = useState(true);
  // embedding 默认关闭，与 ExportDialog 对称
  const [includeEmbeddings, setIncludeEmbeddings] = useState(false);
  const nothingSelected = !includeCharacter && !includeMemories && !includeConversations && !includeProfiles;

  return (
    <Modal open onClose={() => { if (!busy) onCancel(); }} title={t('import.characterTitle')} maxWidth="max-w-sm">
      <p className="mb-3 text-sm text-text-muted">{t('import.characterHint')}</p>
      <p className="mb-3 rounded-2xl border border-amber-200/70 bg-amber-50/70 px-4 py-3 text-xs leading-relaxed text-amber-800 dark:border-amber-400/20 dark:bg-amber-400/10 dark:text-amber-200">
        {t('import.characterMemoryRisk')}
      </p>
      <p className="mb-5 truncate rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-xs text-text-muted">{fileName}</p>
      <fieldset disabled={busy} className="space-y-2 disabled:opacity-60">
        <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
          <input type="checkbox" checked={includeCharacter} onChange={e => setIncludeCharacter(e.target.checked)} />
          {t('export.includeCharacters')}
        </label>
        <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
          <input
            type="checkbox"
            checked={includeMemories}
            onChange={e => {
              setIncludeMemories(e.target.checked);
              if (!e.target.checked) setIncludeEmbeddings(false);
            }}
          />
          {t('export.includeMemories')}
        </label>
        <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
          <input type="checkbox" checked={includeConversations} onChange={e => setIncludeConversations(e.target.checked)} />
          {t('export.includeConversations')}
        </label>
        <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm text-text-secondary">
          <input type="checkbox" checked={includeProfiles} onChange={e => setIncludeProfiles(e.target.checked)} />
          {t('export.includeProfiles')}
        </label>
        <label className={`flex items-center gap-3 rounded-2xl border border-border-light bg-surface/70 px-4 py-3 text-sm ${includeMemories ? 'cursor-pointer text-text-secondary' : 'cursor-not-allowed opacity-50'}`}>
          <input
            type="checkbox"
            checked={includeMemories && includeEmbeddings}
            disabled={!includeMemories}
            onChange={e => setIncludeEmbeddings(e.target.checked)}
          />
          {t('export.includeEmbeddings')}
        </label>
      </fieldset>
      <div className="mt-5 flex justify-end gap-2">
        <button onClick={onCancel} disabled={busy} className="soft-button soft-button-secondary px-4 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-50">{t('common.cancel')}</button>
        <button
          onClick={() => onConfirm({ includeCharacter, includeMemories, includeConversations, includeProfiles, includeEmbeddings })}
          disabled={nothingSelected || busy}
          aria-busy={busy}
          className="soft-button soft-button-primary px-4 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? t('import.applying') : t('import.apply')}
        </button>
      </div>
    </Modal>
  );
}


export default function CharacterEditor({ params }: Props) {
  const { id } = use(params);
  const router = useRouter();
  const [character, setCharacter] = useState<Character | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [importMsg, setImportMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [importDroppedWarning, setImportDroppedWarning] = useState<string | null>(null);
  const [pendingImport, setPendingImport] = useState<{ fileName: string; file: File } | null>(null);
  const [importing, setImporting] = useState(false);
  // 同步守卫：state 要等下一次渲染才生效，连点时第二次 click 仍会进来
  const importingRef = useRef(false);
  const [presetRefreshKey, setPresetRefreshKey] = useState(0);
  const characterImportRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const deleteInFlightRef = useRef(false);
  const operationRef = useRef(false);
  const [leaving, setLeaving] = useState(false);
  const [notifStatus, setNotifStatus] = useState<NotificationStatus | null>(null);
  const [notifBusy, setNotifBusy] = useState(false);
  const [creationMarker] = useState(() => typeof window !== 'undefined'
    ? window.sessionStorage.getItem('lumimuse_new_character_id') : null);
  const cleanupEligibleRef = useRef<string | null>(null);
  const creationFlowEndedRef = useRef(false);
  const characterRef = useRef<Character | null>(null);
  const savedCharacterRef = useRef<Character | null>(null);
  const draftRevisionRef = useRef(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [tagResetRevision, setTagResetRevision] = useState(0);
  const [tagDrafts, setTagDrafts] = useState({ image_tags: '', user_image_tags: '' });
  const { t, lang } = useTranslation();
  const { showToast } = useToast();
  useDocumentTitle('title.characterEdit', character?.name);
  // dirty 标记：表单是否存在未保存的修改。
  // - update() 会置为 true
  // - handleSave() 成功后置为 false
  // 用于：取消按钮二次确认 + beforeunload 浏览器关闭/刷新拦截
  const [dirty, setDirty] = useState(false);
  const [confirmAction, setConfirmAction] = useState<'discard' | 'reset' | 'delete' | 'duplicate' | null>(null);
  const [tab, setTab] = useState<EditorTab>('identity');
  const hasUnsavedChanges = dirty || Boolean(tagDrafts.image_tags || tagDrafts.user_image_tags);

  useEffect(() => {
    characterRef.current = character;
  }, [character]);

  useEffect(() => {
    // 将一次性创建标记转移到本次编辑流程；离开后再进入不能复用资格。
    if (creationMarker !== id) creationFlowEndedRef.current = true;
    cleanupEligibleRef.current = !creationFlowEndedRef.current && creationMarker === id ? id : null;
    if (window.sessionStorage.getItem('lumimuse_new_character_id') === id) {
      window.sessionStorage.removeItem('lumimuse_new_character_id');
    }
    return () => { cleanupEligibleRef.current = null; };
  }, [creationMarker, id]);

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

  useEffect(() => {
    if (tab !== 'proactive') return;
    let cancelled = false;
    void readNotificationStatus().then((status) => {
      if (!cancelled) setNotifStatus(status);
    });
    return () => {
      cancelled = true;
    };
  }, [tab]);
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
      if (cleanupEligibleRef.current === id) {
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
      cleanupEligibleRef.current = null;
      creationFlowEndedRef.current = true;
      setDirty(false);
      setTagDrafts({ image_tags: '', user_image_tags: '' });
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

  const resetFormChanges = () => {
    const savedCharacter = savedCharacterRef.current;
    if (operationRef.current || savedCharacter?.id !== id) return;
    // 放弃只恢复表单，不撤销导入数据或删除已上传文件；迟到响应不能再覆盖快照。
    draftRevisionRef.current += 1;
    characterRef.current = savedCharacter;
    setCharacter(savedCharacter);
    setDirty(false);
    setTagDrafts({ image_tags: '', user_image_tags: '' });
    setTagResetRevision(value => value + 1);
    setConfirmAction(null);
  };

  const handleSave = async () => {
    if (operationRef.current || !characterRef.current) return;
    // blur 可能先提交标签，读取同步快照，避免点击保存时使用旧渲染闭包。
    const snapshot = characterRef.current;
    const bindings = snapshot.model_preset_bindings ?? [];
    if (bindings.some(row => !row.model.trim())) {
      setTab('prompt');
      showToast(t('preset.modelBindEmptyModel'), 'error');
      return;
    }
    const models = bindings.map(row => row.model.trim());
    if (new Set(models).size !== models.length) {
      setTab('prompt');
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
      setDirty(false);
      cleanupEligibleRef.current = null;
      creationFlowEndedRef.current = true;
      setTagDrafts({ image_tags: '', user_image_tags: '' });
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
      setDirty(false);
      setTagDrafts({ image_tags: '', user_image_tags: '' });
      cleanupEligibleRef.current = null;
      creationFlowEndedRef.current = true;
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

  const handleAvatarUpload = async (event: ChangeEvent<HTMLInputElement>) => {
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

  const handleImportCharacterCard = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file || !character) return;

    setImportMsg(null);
    setImportDroppedWarning(null);
    setPendingImport({ fileName: file.name, file });
    if (characterImportRef.current) characterImportRef.current.value = '';
  };

  const applyPendingImport = async (options: {
    includeCharacter: boolean;
    includeMemories: boolean;
    includeConversations: boolean;
    includeProfiles: boolean;
    includeEmbeddings: boolean;
  }) => {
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

      const applyCharacterDraft = options.includeCharacter && data.characterDraft && draftRevisionRef.current === draftRevision;
      if (applyCharacterDraft) {
        setDirty(true);
        // 以最新表单为底：请求期间的编辑不能被发起导入时的旧快照盖掉
        const next = { ...(characterRef.current ?? character), ...data.characterDraft };
        characterRef.current = next;
        setCharacter(next);
      }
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
      setImportMsg({ type: 'ok', text: `${t('import.successPrefix')}${summary}。${applyCharacterDraft ? t('import.characterFormHint') : ''}${nonDroppedWarnings.length ? ` ${nonDroppedWarnings.join(' ')}` : ''}` });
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
  const update = <K extends keyof Character,>(field: K, value: Character[K]) => {
    if (!character) return;
    // 任意字段被修改即标记为 dirty，触发未保存提示
    setDirty(true);
    const next = { ...(characterRef.current ?? character), [field]: value };
    characterRef.current = next;
    setCharacter(next);
  };

  if (!character) {
    if (loadError) {
      return (
        <main id="main-content" tabIndex={-1} className="px-6 py-10 text-text-muted" role="alert">
          <p>{t('common.loadFailed')}: {loadError}</p>
          <button
            type="button"
            className="soft-button soft-button-secondary mt-4 px-3 py-1.5 text-sm"
            onClick={() => {
              setLoadError(null);
              setLoadAttempt(value => value + 1);
            }}
          >
            {t('common.retry')}
          </button>
        </main>
      );
    }
    return <main id="main-content" tabIndex={-1} className="px-6 py-10 text-text-muted">{t('editor.loading')}</main>;
  }

  const alternateGreetings = normalizeAlternateGreetings(character.alternate_greetings);
  const memoryChatInjectionMode = character.memory_chat_injection_mode ?? 'full';
  const memoryChatInjectionModeHint = {
    full: t('editor.memoryChatInjectionModeFullHint'),
    local: t('editor.memoryChatInjectionModeLocalHint'),
    hybrid: t('editor.memoryChatInjectionModeHybridHint'),
    vector: t('editor.memoryChatInjectionModeVectorHint'),
  }[memoryChatInjectionMode];

  return (
    <div className="app-shell flex min-h-dvh flex-col">
      {exportOpen && (
        <CharacterExportDialog
          characterId={id}
          avatarUrl={character.avatar_url}
          onClose={() => setExportOpen(false)}
        />
      )}
      {pendingImport && (
        <ImportDialog
          fileName={pendingImport.fileName}
          busy={importing}
          onCancel={() => setPendingImport(null)}
          onConfirm={applyPendingImport}
        />
      )}
      <ConfirmModal
        open={confirmAction !== null}
        title={
          confirmAction === 'delete'
            ? t('editor.delete')
            : confirmAction === 'duplicate'
            ? t('editor.duplicate')
            : confirmAction === 'reset'
            ? t('common.discardChanges')
            : t('editor.cancel')
        }
        message={
          confirmAction === 'delete'
            ? t('editor.deleteConfirm')
            : confirmAction === 'duplicate'
            ? t('editor.duplicateConfirm')
            : confirmAction === 'reset'
            ? t('common.discardChangesConfirm')
            : t('editor.confirmDiscard')
        }
        danger={confirmAction === 'delete' || confirmAction === 'discard' || confirmAction === 'reset'}
        busy={saving || deleting || duplicating || leaving}
        confirmLabel={
          confirmAction === 'delete'
            ? t('editor.delete')
            : confirmAction === 'duplicate'
            ? t('editor.duplicate')
            : t('common.confirm')
        }
        onConfirm={() => {
          if (confirmAction === 'delete') {
            void handleDelete();
          } else if (confirmAction === 'duplicate') {
            void handleDuplicate();
          } else if (confirmAction === 'discard') {
            void discardAndLeave();
          } else if (confirmAction === 'reset') {
            resetFormChanges();
          }
        }}
        onCancel={() => setConfirmAction(null)}
      />
      <header className="sticky top-0 z-20 border-b border-border-light bg-surface">
        <div className="mx-auto flex h-14 max-w-3xl items-center gap-1 px-1 sm:px-3">
          <button
            onClick={handleCancel}
            disabled={saving || deleting || duplicating || leaving}
            className={`${ICON_BUTTON} gap-1.5 sm:px-2.5`}
          >
            <ArrowLeftIcon className="h-5 w-5 sm:h-4 sm:w-4" />
            <span className="sr-only text-sm sm:not-sr-only">{t('editor.cancel')}</span>
          </button>
          <div className="min-w-0 flex-1 px-1">
            <h1 className="truncate text-base font-semibold leading-tight text-text-primary">{t('editor.title')}</h1>
            <p className="truncate text-xs text-text-muted">{character.name}</p>
          </div>
          <input ref={characterImportRef} type="file" accept=".png,image/png,.json,application/json" onChange={handleImportCharacterCard} className="hidden" />
          <DropdownMenu
            wrapperDataRole="headerActions"
            triggerClassName={ICON_BUTTON}
            triggerTitle={t('common.more')}
            triggerLabel={t('common.more')}
            triggerContent={<span aria-hidden="true" className="text-xl leading-none">⋯</span>}
          >
            <button type="button" role="menuitem" onClick={handleDuplicate} disabled={duplicating} className={MENU_ITEM}>
              {duplicating ? t('editor.duplicating') : t('editor.duplicate')}
            </button>
            <button type="button" role="menuitem" onClick={() => characterImportRef.current?.click()} className={MENU_ITEM}>
              {t('editor.importTitle')}
            </button>
            <button type="button" role="menuitem" onClick={() => setExportOpen(true)} className={MENU_ITEM}>
              {t('editor.export')}
            </button>
            <div role="separator" className="my-1 border-t border-border-light" />
            <button type="button" role="menuitem" onClick={handleDelete} disabled={deleting} className={`${MENU_ITEM} !text-danger`}>
              {deleting ? t('editor.deleting') : t('editor.delete')}
            </button>
          </DropdownMenu>
        </div>
        <div role="tablist" className="mx-auto flex max-w-3xl gap-1 overflow-x-auto px-2 sm:px-4">
          {EDITOR_TABS.map(item => (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`editor-tab-${item.id}`}
              aria-selected={tab === item.id}
              aria-controls={`editor-panel-${item.id}`}
              onClick={() => setTab(item.id)}
              className={`min-h-11 shrink-0 border-b-2 px-3 text-sm transition-colors ${
                tab === item.id
                  ? 'border-accent font-medium text-accent-dark'
                  : 'border-transparent text-text-secondary hover:text-text-primary'
              }`}
            >
              {t(item.label)}
            </button>
          ))}
        </div>
      </header>

      <main id="main-content" tabIndex={-1} className="mx-auto w-full max-w-3xl flex-1 px-3 py-4 sm:px-4 sm:py-5">
        <InlineNotice
          tone={importMsg?.type === 'ok' ? 'success' : 'error'}
          as="div"
          className={`mb-4 rounded-2xl px-4 py-3 text-sm ${importMsg?.type === 'ok' ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-700'}`}
        >
          {importMsg?.text || null}
        </InlineNotice>
        {importDroppedWarning && (
          <div role="status" data-testid="import-dropped-fields-warning" className="mb-4 flex items-start justify-between gap-3 rounded-2xl border border-amber-200/80 bg-amber-50/90 px-4 py-3 text-sm text-amber-800 dark:border-amber-400/20 dark:bg-amber-400/10 dark:text-amber-200">
            <span>{importDroppedWarning}</span>
            <button
              type="button"
              onClick={() => setImportDroppedWarning(null)}
              className="shrink-0 text-xs underline underline-offset-2"
            >
              {t('common.close')}
            </button>
          </div>
        )}
        {/* 非当前页签只隐藏不卸载：标签输入框的草稿、预设下拉的加载状态都留在原处 */}
        <section role="tabpanel" id="editor-panel-identity" aria-labelledby="editor-tab-identity" hidden={tab !== 'identity'} className={PANEL}>
          <div className="flex items-center gap-4">
            <div className="relative h-20 w-20 shrink-0 overflow-hidden rounded-3xl bg-accent/12">
              {character.avatar_url ? (
                <img src={character.avatar_url} alt={character.name} className="h-full w-full object-cover" />
              ) : (
                <div className="flex h-full w-full items-center justify-center text-3xl font-semibold text-accent-dark">
                  {character.name[0]}
                </div>
              )}
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="absolute inset-0 flex items-center justify-center bg-black/20 text-white opacity-0 transition hover:opacity-100 focus-visible:opacity-100"
                title={t('editor.changeAvatar')}
                aria-label={t('editor.changeAvatar')}
              >
                <CameraIcon className="h-6 w-6" />
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                onChange={handleAvatarUpload}
                className="hidden"
              />
            </div>

            <FormField label={t('editor.name')} className="min-w-0 flex-1" labelClassName={FIELD_LABEL}>
              <input
                value={character.name}
                onChange={e => update('name', e.target.value)}
                className="input-rich"
                placeholder={t('editor.namePlaceholder')}
              />
            </FormField>
          </div>
          <FormField label={t('editor.basicInfo')} labelClassName={FIELD_LABEL}>
            <textarea
              value={character.basic_info || ''}
              onChange={e => update('basic_info', e.target.value)}
              rows={6}
              placeholder={t('editor.basicInfoPlaceholder')}
              className="textarea-rich"
            />
          </FormField>
          <FormField label={t('editor.personality')} labelClassName={FIELD_LABEL}>
            <textarea
              value={character.personality}
              onChange={e => update('personality', e.target.value)}
              rows={6}
              placeholder={t('editor.personalityPlaceholder')}
              className="textarea-rich"
            />
          </FormField>
        </section>

        <section role="tabpanel" id="editor-panel-world" aria-labelledby="editor-tab-world" hidden={tab !== 'world'} className={PANEL}>
          <FormField label={t('editor.scenario')} labelClassName={FIELD_LABEL}>
            <textarea
              value={character.scenario}
              onChange={e => update('scenario', e.target.value)}
              rows={6}
              placeholder={t('editor.scenarioPlaceholder')}
              className="textarea-rich"
            />
          </FormField>
          <FormField label={t('editor.greeting')} labelClassName={FIELD_LABEL}>
            <textarea
              value={character.greeting}
              onChange={e => update('greeting', e.target.value)}
              rows={5}
              placeholder={t('editor.greetingPlaceholder')}
              className="textarea-rich"
            />
          </FormField>
          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <div>
                <div className="block text-sm font-medium text-text-secondary">{t('editor.alternateGreetings')}</div>
                <p className="mt-0.5 text-xs text-text-muted">{t('editor.alternateGreetingsHint')}</p>
              </div>
              <button
                type="button"
                onClick={() => update('alternate_greetings', [...alternateGreetings, ''])}
                className="soft-button soft-button-secondary shrink-0 px-3 py-1.5 text-xs"
              >
                + {t('editor.addAlternateGreeting')}
              </button>
            </div>
            {alternateGreetings.length > 0 && (
              <div className="space-y-3">
                {alternateGreetings.map((altGreeting, index, list) => (
                  <div key={index} className="rounded-2xl border border-border-light bg-surface/60 p-3">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <label htmlFor={`alternate-greeting-${index}`} className="text-xs font-medium text-text-muted">
                        {t('editor.alternateGreetingLabel').replace('{index}', String(index + 1))}
                      </label>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={index === 0}
                          onClick={() => {
                            const next = [...list];
                            [next[index - 1], next[index]] = [next[index], next[index - 1]];
                            update('alternate_greetings', next);
                          }}
                          className="soft-button soft-button-secondary px-2 py-1 text-xs disabled:opacity-40"
                          aria-label={t('editor.moveUp')}
                          title={t('editor.moveUp')}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          disabled={index === list.length - 1}
                          onClick={() => {
                            const next = [...list];
                            [next[index], next[index + 1]] = [next[index + 1], next[index]];
                            update('alternate_greetings', next);
                          }}
                          className="soft-button soft-button-secondary px-2 py-1 text-xs disabled:opacity-40"
                          aria-label={t('editor.moveDown')}
                          title={t('editor.moveDown')}
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const next = list.filter((_, i) => i !== index);
                            update('alternate_greetings', next);
                          }}
                          className="soft-button soft-button-secondary px-2 py-1 text-xs text-danger"
                          aria-label={t('editor.removeAlternateGreeting')}
                          title={t('editor.removeAlternateGreeting')}
                        >
                          ×
                        </button>
                      </div>
                    </div>
                    <textarea
                      id={`alternate-greeting-${index}`}
                      value={altGreeting}
                      onChange={e => {
                        const next = [...list];
                        next[index] = e.target.value;
                        update('alternate_greetings', next);
                      }}
                      rows={3}
                      placeholder={t('editor.alternateGreetingPlaceholder')}
                      className="textarea-rich"
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
          <FormField label={t('editor.other')} labelClassName={FIELD_LABEL}>
            <textarea
              value={character.other_info || ''}
              onChange={e => update('other_info', e.target.value)}
              rows={6}
              placeholder={t('editor.otherPlaceholder')}
              className="textarea-rich"
            />
          </FormField>
          <FormField label={t('editor.exampleDialogue')} labelClassName={FIELD_LABEL}>
            <textarea
              value={character.example_dialogue}
              onChange={e => update('example_dialogue', e.target.value)}
              rows={8}
              placeholder={t('editor.dialoguePlaceholder')}
              className="textarea-rich font-mono"
            />
          </FormField>
        </section>

        <section role="tabpanel" id="editor-panel-prompt" aria-labelledby="editor-tab-prompt" hidden={tab !== 'prompt'} className={PANEL}>
          <FormField label={t('editor.systemPrompt')} labelClassName={FIELD_LABEL}>
            <textarea
              value={character.system_prompt}
              onChange={e => update('system_prompt', e.target.value)}
              rows={8}
              placeholder={t('editor.systemPromptPlaceholder')}
              className="textarea-rich font-mono"
            />
          </FormField>
          <label className="flex cursor-pointer items-center justify-between gap-4 rounded-2xl border border-border-light bg-surface/70 px-4 py-3">
            <span>
              <span id="editor-reply-suggestions" className="block text-sm font-medium text-text-secondary">{t('editor.replySuggestions')}</span>
              <span id="editor-reply-suggestions-hint" className="mt-1 block text-xs leading-relaxed text-text-muted">{t('editor.replySuggestionsHint')}</span>
            </span>
            <input
              type="checkbox"
              role="switch"
              aria-labelledby="editor-reply-suggestions"
              aria-describedby="editor-reply-suggestions-hint"
              checked={character.reply_suggestions_enabled ?? false}
              onChange={event => update('reply_suggestions_enabled', event.target.checked)}
              className="peer sr-only"
            />
            <span aria-hidden="true" className="h-6 w-11 shrink-0 rounded-full bg-text-muted/50 p-1 transition-colors after:block after:size-4 after:rounded-full after:bg-white after:shadow-sm after:transition-transform peer-checked:bg-accent-solid peer-checked:after:translate-x-5 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent" />
          </label>
          <div className="grid gap-5 sm:grid-cols-2 sm:items-start">
            <PresetSelectField
              value={character.active_preset_id ?? null}
              refreshKey={presetRefreshKey}
              onChange={(v) => {
                if (!character) return;
                setDirty(true);
                setCharacter({ ...character, active_preset_id: v });
              }}
            />
            <div>
              <label htmlFor="character-memory-chat-injection-mode" className={FIELD_LABEL}>
                {t('editor.memoryChatInjectionMode')}
              </label>
              <p className="mb-2 text-xs leading-relaxed text-text-muted">
                {t('editor.memoryChatInjectionModeHint')}
              </p>
              <select
                id="character-memory-chat-injection-mode"
                className="select-rich w-full"
                value={memoryChatInjectionMode}
                onChange={(event) => {
                  setDirty(true);
                  setCharacter({
                    ...character,
                    memory_chat_injection_mode: event.target.value as Character['memory_chat_injection_mode'],
                  });
                }}
              >
                <option value="full">{t('editor.memoryChatInjectionModeFull')}</option>
                <option value="local">{t('editor.memoryChatInjectionModeLocal')}</option>
                <option value="hybrid">{t('editor.memoryChatInjectionModeHybrid')}</option>
                <option value="vector">{t('editor.memoryChatInjectionModeVector')}</option>
              </select>
              <p className="mt-1.5 text-xs leading-relaxed text-text-muted">
                {memoryChatInjectionModeHint}
              </p>
            </div>
          </div>
          <ModelPresetBindingsField
            value={character.model_preset_bindings ?? []}
            refreshKey={presetRefreshKey}
            onChange={(bindings) => {
              if (!character) return;
              setDirty(true);
              setCharacter({ ...character, model_preset_bindings: bindings });
            }}
          />
        </section>

        <section role="tabpanel" id="editor-panel-models" aria-labelledby="editor-tab-models" hidden={tab !== 'models'} className={PANEL}>
          <CharacterTaskModelsField
            value={{
              background_provider_id: character.background_provider_id ?? '',
              background_model: character.background_model ?? '',
              image_prompt_model: character.image_prompt_model ?? '',
              background_reasoning_by_model: character.background_reasoning_by_model ?? {},
              image_prompt_reasoning_by_model: character.image_prompt_reasoning_by_model ?? {},
            }}
            refreshKey={presetRefreshKey}
            onChange={(next) => {
              setDirty(true);
              setCharacter({ ...character, ...next });
            }}
          />
        </section>

        <section role="tabpanel" id="editor-panel-image" aria-labelledby="editor-tab-image" hidden={tab !== 'image'} className={PANEL}>
          <FormField
            label={t('editor.imageTags')}
            hint={t('editor.imageTagsHint')}
            labelClassName={FIELD_LABEL}
          >
            <TagChipInput
              key={`image-tags-${tagResetRevision}`}
              rawLabel={formatTemplate(t('editor.rawTagInputFor'), { label: t('editor.imageTags') })}
              value={character.image_tags || ''}
              onChange={val => update('image_tags', val)}
              onDraftChange={value => setTagDrafts(prev => ({ ...prev, image_tags: value }))}
              placeholder="1girl, silver hair, short hair, orange eyes, slender..."
            />
          </FormField>
          <FormField
            label={t('editor.userImageTags')}
            hint={t('editor.userImageTagsHint')}
            labelClassName={FIELD_LABEL}
          >
            <TagChipInput
              key={`user-image-tags-${tagResetRevision}`}
              rawLabel={formatTemplate(t('editor.rawTagInputFor'), { label: t('editor.userImageTags') })}
              value={character.user_image_tags || ''}
              onChange={val => update('user_image_tags', val)}
              onDraftChange={value => setTagDrafts(prev => ({ ...prev, user_image_tags: value }))}
              placeholder="1boy, black hair, brown eyes, glasses..."
            />
          </FormField>
          <div>
            <label htmlFor="editor-image-prompt-other-requirements" className={FIELD_LABEL}>{t('editor.imagePromptOtherRequirements')}</label>
            <p id="editor-image-prompt-other-requirements-hint" className="mb-2 text-xs leading-relaxed text-text-muted">{t('editor.imagePromptOtherRequirementsHint')}</p>
            <textarea
              id="editor-image-prompt-other-requirements"
              aria-describedby="editor-image-prompt-other-requirements-hint"
              value={character.image_prompt_other_requirements ?? ''}
              onChange={e => update('image_prompt_other_requirements', e.target.value)}
              rows={4}
              placeholder={t('editor.imagePromptOtherRequirementsPlaceholder')}
              className="textarea-rich"
            />
          </div>
        </section>

        <section role="tabpanel" id="editor-panel-proactive" aria-labelledby="editor-tab-proactive" hidden={tab !== 'proactive'} className={PANEL}>
          <label className="flex cursor-pointer items-center justify-between gap-4 rounded-2xl border border-border-light bg-surface/70 px-4 py-3">
            <span>
              <span id="editor-proactive-enable" className="block text-sm font-medium text-text-secondary">{t('editor.proactiveEnable')}</span>
              <span id="editor-proactive-enable-hint" className="mt-1 block text-xs leading-relaxed text-text-muted">{t('editor.proactiveEnableHint')}</span>
            </span>
            <input
              type="checkbox"
              role="switch"
              aria-labelledby="editor-proactive-enable"
              aria-describedby="editor-proactive-enable-hint"
              checked={character.proactive_enabled ?? false}
              onChange={event => update('proactive_enabled', event.target.checked)}
              className="peer sr-only"
            />
            <span aria-hidden="true" className="h-6 w-11 shrink-0 rounded-full bg-text-muted/50 p-1 transition-colors after:block after:size-4 after:rounded-full after:bg-white after:shadow-sm after:transition-transform peer-checked:bg-accent-solid peer-checked:after:translate-x-5 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent" />
          </label>

          <div className="grid gap-5 sm:grid-cols-2">
            <div>
              <label htmlFor="editor-proactive-idle-minutes" className={FIELD_LABEL}>
                {t('editor.proactiveIdleMinutes')}
              </label>
              <p id="editor-proactive-idle-minutes-hint" className="mb-2 text-xs leading-relaxed text-text-muted">
                {t('editor.proactiveIdleMinutesHint')}
              </p>
              <input
                id="editor-proactive-idle-minutes"
                type="number"
                min={1}
                max={10080}
                aria-describedby="editor-proactive-idle-minutes-hint"
                value={character.proactive_idle_minutes ?? 240}
                onChange={(event) => {
                  const parsed = Number.parseInt(event.target.value, 10);
                  update('proactive_idle_minutes', Number.isFinite(parsed) ? Math.max(1, Math.min(10080, parsed)) : 240);
                }}
                className="input-rich w-full"
              />
            </div>

            <div>
              <label htmlFor="editor-proactive-daily-cap" className={FIELD_LABEL}>
                {t('editor.proactiveDailyCap')}
              </label>
              <p id="editor-proactive-daily-cap-hint" className="mb-2 text-xs leading-relaxed text-text-muted">
                {t('editor.proactiveDailyCapHint')}
              </p>
              <input
                id="editor-proactive-daily-cap"
                type="number"
                min={1}
                max={20}
                aria-describedby="editor-proactive-daily-cap-hint"
                value={character.proactive_daily_cap ?? 2}
                onChange={(event) => {
                  const parsed = Number.parseInt(event.target.value, 10);
                  update('proactive_daily_cap', Number.isFinite(parsed) ? Math.max(1, Math.min(20, parsed)) : 2);
                }}
                className="input-rich w-full"
              />
            </div>
          </div>

          <div className="rounded-2xl border border-border-light bg-surface/70 p-4">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-sm font-medium text-text-secondary">{t('editor.proactiveQuietHours')}</span>
              {(character.proactive_quiet_start || character.proactive_quiet_end) && (
                <button
                  type="button"
                  onClick={() => {
                    update('proactive_quiet_start', '');
                    update('proactive_quiet_end', '');
                  }}
                  className="text-xs font-medium text-accent-dark hover:underline"
                >
                  {t('editor.proactiveQuietClear')}
                </button>
              )}
            </div>
            <p className="mb-3 text-xs leading-relaxed text-text-muted">{t('editor.proactiveQuietHoursHint')}</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="editor-proactive-quiet-start" className="mb-1 block text-xs font-medium text-text-muted">
                  {t('editor.proactiveQuietStart')}
                </label>
                <input
                  id="editor-proactive-quiet-start"
                  type="time"
                  value={character.proactive_quiet_start ?? ''}
                  onChange={event => update('proactive_quiet_start', event.target.value)}
                  className="input-rich w-full"
                />
              </div>
              <div>
                <label htmlFor="editor-proactive-quiet-end" className="mb-1 block text-xs font-medium text-text-muted">
                  {t('editor.proactiveQuietEnd')}
                </label>
                <input
                  id="editor-proactive-quiet-end"
                  type="time"
                  value={character.proactive_quiet_end ?? ''}
                  onChange={event => update('proactive_quiet_end', event.target.value)}
                  className="input-rich w-full"
                />
              </div>
            </div>
          </div>

          <div className="space-y-2.5">
            <div>
              <span className="block text-sm font-medium text-text-secondary">{t('editor.proactiveTriggers')}</span>
              <p className="mt-0.5 text-xs leading-relaxed text-text-muted">{t('editor.proactiveTriggersHint')}</p>
            </div>
            <label className="flex cursor-pointer items-center justify-between gap-4 rounded-2xl border border-border-light bg-surface/70 px-4 py-3">
              <span>
                <span className="block text-sm font-medium text-text-secondary">{t('editor.proactiveTriggerIdle')}</span>
                <span className="mt-0.5 block text-xs leading-relaxed text-text-muted">{t('editor.proactiveTriggerIdleHint')}</span>
              </span>
              <input
                type="checkbox"
                checked={character.proactive_trigger_idle ?? true}
                onChange={event => update('proactive_trigger_idle', event.target.checked)}
                className="h-4 w-4 accent-accent-solid"
              />
            </label>
            <label className="flex cursor-pointer items-center justify-between gap-4 rounded-2xl border border-border-light bg-surface/70 px-4 py-3">
              <span>
                <span className="block text-sm font-medium text-text-secondary">{t('editor.proactiveTriggerOpenThreads')}</span>
                <span className="mt-0.5 block text-xs leading-relaxed text-text-muted">{t('editor.proactiveTriggerOpenThreadsHint')}</span>
              </span>
              <input
                type="checkbox"
                checked={character.proactive_trigger_open_threads ?? true}
                onChange={event => update('proactive_trigger_open_threads', event.target.checked)}
                className="h-4 w-4 accent-accent-solid"
              />
            </label>
          </div>

          <div className="rounded-2xl border border-border-light bg-surface/70 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-text-secondary">{t('editor.proactiveNotificationsTitle')}</span>
                <p className="mt-0.5 text-xs leading-relaxed text-text-muted">{t('editor.proactiveNotificationsHint')}</p>
                <p className="mt-1.5 text-xs font-medium text-text-secondary">
                  {!notifStatus || !notifStatus.supported
                    ? t('editor.proactiveNotificationsStatusUnsupported')
                    : notifStatus.permission === 'denied'
                      ? t('editor.proactiveNotificationsStatusDenied')
                      : notifStatus.enabled
                        ? (notifStatus.pushSubscribed
                          ? t('editor.proactiveNotificationsStatusPush')
                          : t('editor.proactiveNotificationsStatusEnabled'))
                        : t('editor.proactiveNotificationsStatusOff')}
                </p>
              </div>
              <button
                type="button"
                disabled={notifBusy || !notifStatus?.supported || notifStatus?.permission === 'denied'}
                onClick={async () => {
                  if (notifBusy) return;
                  setNotifBusy(true);
                  try {
                    const next = notifStatus?.enabled
                      ? await disableProactiveNotifications()
                      : await enableProactiveNotifications();
                    setNotifStatus(next);
                  } finally {
                    setNotifBusy(false);
                  }
                }}
                className="soft-button soft-button-secondary shrink-0 px-3.5 py-2 text-xs disabled:cursor-not-allowed disabled:opacity-50"
              >
                {notifStatus?.enabled ? t('editor.proactiveNotificationsDisable') : t('editor.proactiveNotificationsEnable')}
              </button>
            </div>
          </div>
        </section>
      </main>

      <footer className="sticky bottom-0 z-20 border-t border-border-light bg-surface">
        <div className="mx-auto flex max-w-3xl items-center gap-3 px-4 pb-[max(0.625rem,env(safe-area-inset-bottom))] pt-2.5">
          <p className="flex min-w-0 flex-1 items-center gap-2 text-sm text-text-secondary" aria-live="polite">
            {hasUnsavedChanges && <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-accent" />}
            <span className={`truncate ${hasUnsavedChanges ? '' : 'text-text-muted'}`}>
              {hasUnsavedChanges ? t('common.unsavedChanges') : t('common.noUnsavedChanges')}
            </span>
          </p>
          <button
            type="button"
            onClick={() => { if (!operationRef.current && hasUnsavedChanges) setConfirmAction('reset'); }}
            disabled={!hasUnsavedChanges || saving || deleting || duplicating || leaving}
            className="soft-button soft-button-ghost shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('common.discardChanges')}
          </button>
          <button onClick={handleSave} disabled={saving || deleting || duplicating || leaving} className="soft-button soft-button-primary shrink-0 disabled:cursor-not-allowed disabled:opacity-50">
            {saving ? t('editor.saving') : t('editor.save')}
          </button>
        </div>
      </footer>
    </div>
  );
}
