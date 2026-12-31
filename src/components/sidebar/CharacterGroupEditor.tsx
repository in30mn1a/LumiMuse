'use client';

import { useEffect, useMemo, useState, type SubmitEvent } from 'react';
import type { CharacterSummary } from '@/types';
import Modal from '@/components/ui/Modal';
import { useTranslation } from '@/lib/i18n-context';
import { formatTemplate } from '@/lib/i18n';
import {
  CHARACTER_GROUP_NAME_MAX_LENGTH,
  normalizeCharacterGroupName,
  type CharacterGroupEntry,
  type CharacterLayoutEntry,
} from '@/lib/character-groups';
import { PlusIcon, XIcon } from '@/components/ui/icons';

export interface CharacterGroupEditResult {
  name: string;
  memberIds: string[];
}

export interface CharacterGroupCreateSeed {
  characterId: string;
  defaultName: string;
}

interface Props {
  group: CharacterGroupEntry | null;
  createSeed?: CharacterGroupCreateSeed | null;
  layout: CharacterLayoutEntry[];
  characterById: ReadonlyMap<string, CharacterSummary>;
  onSave: (groupId: string, result: CharacterGroupEditResult) => void;
  onCreate?: (result: CharacterGroupEditResult) => void;
  onDissolve: (groupId: string) => void;
  onClose: () => void;
}

/**
 * 分组编辑 / 创建弹窗：改名、移出 / 加入成员、解散（仅编辑模式）。
 * 改动先暂存在弹窗里，点「保存」或「创建分组」才一次性提交；外层按 key 重挂载以重置暂存状态。
 */
export default function CharacterGroupEditor({ group, createSeed = null, ...rest }: Props) {
  if (group) {
    return <CharacterGroupEditorDialog key={group.id} mode="edit" group={group} createSeed={null} {...rest} />;
  }
  if (createSeed) {
    return (
      <CharacterGroupEditorDialog
        key={`create:${createSeed.characterId}`}
        mode="create"
        group={null}
        createSeed={createSeed}
        {...rest}
      />
    );
  }
  return null;
}

function MiniAvatar({ character }: { character: CharacterSummary }) {
  return (
    <div className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-surface-2 text-xs font-semibold text-text-secondary">
      {character.avatar_url ? (
        <img src={character.avatar_url} alt="" className="h-full w-full object-cover" loading="lazy" draggable={false} />
      ) : (
        <span aria-hidden="true">{character.name[0]}</span>
      )}
    </div>
  );
}

const ROW = 'flex min-h-11 items-center gap-3 rounded-xl px-2';
const ROW_BUTTON = 'flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full text-text-muted transition-colors';

type DialogProps =
  | (Omit<Props, 'group' | 'createSeed'> & { mode: 'edit'; group: CharacterGroupEntry; createSeed: null })
  | (Omit<Props, 'group' | 'createSeed'> & { mode: 'create'; group: null; createSeed: CharacterGroupCreateSeed });

function CharacterGroupEditorDialog({ mode, group, createSeed, layout, characterById, onSave, onCreate, onDissolve, onClose }: DialogProps) {
  const { t } = useTranslation();
  const isCreate = mode === 'create';
  const [name, setName] = useState(() => (isCreate ? createSeed.defaultName : group.name));
  const [memberIds, setMemberIds] = useState<string[]>(() => (
    isCreate
      ? (characterById.has(createSeed.characterId) ? [createSeed.characterId] : [])
      : group.members.filter(id => characterById.has(id))
  ));
  const normalizedName = normalizeCharacterGroupName(name);
  const canSubmit = Boolean(normalizedName) && (!isCreate || memberIds.length > 0);
  const currentGroupId = group?.id ?? null;

  // 移动端侧栏本身就在一个抽屉 Modal 里：两层都在 document 上监听 ESC，先注册的抽屉会先收到
  // 并把整个侧栏关掉。这里在捕获阶段先拦下 ESC，只关分组弹窗。
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [onClose]);

  // 可加入的角色：按侧栏顺序列出不在本组暂存成员里的角色，标出它目前在哪个别的分组
  const candidates = useMemo(() => {
    const result: Array<{ character: CharacterSummary; otherGroup: string | null }> = [];
    for (const entry of layout) {
      const ids = entry.type === 'group' ? entry.members : [entry.id];
      const otherGroup = entry.type === 'group' && entry.id !== currentGroupId ? entry.name : null;
      for (const id of ids) {
        const character = characterById.get(id);
        if (character && !memberIds.includes(id)) result.push({ character, otherGroup });
      }
    }
    return result;
  }, [layout, characterById, memberIds, currentGroupId]);

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!normalizedName) return;
    if (isCreate) {
      if (memberIds.length === 0) return;
      onCreate?.({ name: normalizedName, memberIds });
      return;
    }
    onSave(group.id, { name: normalizedName, memberIds });
  };

  return (
    <Modal
      open
      onClose={onClose}
      padded={false}
      scrollable={false}
      title={isCreate ? t('sidebar.groupCreate') : t('sidebar.groupEdit')}
      dialogClassName="surface-panel flex max-h-[85dvh] w-full max-w-md flex-col overflow-hidden rounded-2xl shadow-xl outline-none"
    >
      <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-5 py-4">
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-text-muted">{t('sidebar.groupName')}</span>
            <input
              type="text"
              value={name}
              onChange={event => setName(event.target.value)}
              maxLength={CHARACTER_GROUP_NAME_MAX_LENGTH}
              className="input-rich w-full"
              autoFocus
            />
          </label>

          <section>
            <h3 className="mb-1.5 text-xs font-medium text-text-muted">
              {formatTemplate(t('sidebar.groupMembers'), { count: memberIds.length })}
            </h3>
            {memberIds.length === 0 ? (
              <p className="rounded-xl bg-surface-2 px-3 py-2.5 text-xs text-text-muted">
                {isCreate ? t('sidebar.groupCreateMembersEmpty') : t('sidebar.groupMembersEmpty')}
              </p>
            ) : (
              <ul className="space-y-0.5">
                {memberIds.map(id => {
                  const character = characterById.get(id);
                  if (!character) return null;
                  return (
                    <li key={id} className={ROW}>
                      <MiniAvatar character={character} />
                      <span className="min-w-0 flex-1 truncate text-sm text-text-primary">{character.name}</span>
                      <button
                        type="button"
                        onClick={() => setMemberIds(current => current.filter(memberId => memberId !== id))}
                        className={`${ROW_BUTTON} hover:bg-surface-2 hover:text-danger`}
                        aria-label={`${t('sidebar.groupRemoveMember')}：${character.name}`}
                        title={t('sidebar.groupRemoveMember')}
                      >
                        <XIcon className="h-4 w-4" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {candidates.length > 0 && (
            <section>
              <h3 className="mb-1.5 text-xs font-medium text-text-muted">{t('sidebar.groupAddMembers')}</h3>
              <ul className="space-y-0.5">
                {candidates.map(({ character, otherGroup }) => (
                  <li key={character.id} className={ROW}>
                    <MiniAvatar character={character} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-text-secondary">{character.name}</span>
                      {otherGroup && (
                        <span className="block truncate text-xs text-text-muted">
                          {formatTemplate(t('sidebar.groupInOther'), { name: otherGroup })}
                        </span>
                      )}
                    </span>
                    <button
                      type="button"
                      onClick={() => setMemberIds(current => [...current, character.id])}
                      className={`${ROW_BUTTON} hover:bg-accent/10 hover:text-accent-dark`}
                      aria-label={`${t('sidebar.groupAddMember')}：${character.name}`}
                      title={t('sidebar.groupAddMember')}
                    >
                      <PlusIcon className="h-4 w-4" />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {!isCreate && (
            <section className="border-t border-border-light pt-4">
              <button
                type="button"
                onClick={() => onDissolve(group.id)}
                className="soft-button soft-button-danger px-4 py-2 text-xs"
              >
                {t('sidebar.groupDissolve')}
              </button>
              <p className="mt-1.5 text-xs text-text-muted">{t('sidebar.groupDissolveHint')}</p>
            </section>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-border-light px-5 py-3">
          <button type="button" onClick={onClose} className="soft-button soft-button-secondary px-4 py-2 text-xs">
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            className="soft-button soft-button-primary px-4 py-2 text-xs disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isCreate ? t('sidebar.groupCreate') : t('common.save')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
