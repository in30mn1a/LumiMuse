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

interface Props {
  group: CharacterGroupEntry | null;
  layout: CharacterLayoutEntry[];
  characterById: ReadonlyMap<string, CharacterSummary>;
  onSave: (groupId: string, result: CharacterGroupEditResult) => void;
  onDissolve: (groupId: string) => void;
  onClose: () => void;
}

/**
 * 分组编辑弹窗：改名、移出 / 加入成员、解散。
 * 改动先暂存在弹窗里，点「保存」才一次性提交；外层按分组 id 重挂载以重置暂存状态。
 */
export default function CharacterGroupEditor({ group, ...rest }: Props) {
  if (!group) return null;
  return <CharacterGroupEditorDialog key={group.id} group={group} {...rest} />;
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

function CharacterGroupEditorDialog({ group, layout, characterById, onSave, onDissolve, onClose }: Props & { group: CharacterGroupEntry }) {
  const { t } = useTranslation();
  const [name, setName] = useState(group.name);
  const [memberIds, setMemberIds] = useState<string[]>(() => group.members.filter(id => characterById.has(id)));
  const normalizedName = normalizeCharacterGroupName(name);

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
      const otherGroup = entry.type === 'group' && entry.id !== group.id ? entry.name : null;
      for (const id of ids) {
        const character = characterById.get(id);
        if (character && !memberIds.includes(id)) result.push({ character, otherGroup });
      }
    }
    return result;
  }, [layout, characterById, memberIds, group.id]);

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!normalizedName) return;
    onSave(group.id, { name: normalizedName, memberIds });
  };

  return (
    <Modal
      open
      onClose={onClose}
      padded={false}
      scrollable={false}
      title={t('sidebar.groupEdit')}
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
              <p className="rounded-xl bg-surface-2 px-3 py-2.5 text-xs text-text-muted">{t('sidebar.groupMembersEmpty')}</p>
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
        </div>

        <div className="flex justify-end gap-2 border-t border-border-light px-5 py-3">
          <button type="button" onClick={onClose} className="soft-button soft-button-secondary px-4 py-2 text-xs">
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            disabled={!normalizedName}
            className="soft-button soft-button-primary px-4 py-2 text-xs disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('common.save')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
