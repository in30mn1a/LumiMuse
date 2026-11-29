import { useSyncExternalStore } from 'react';
import type { BehaviorPill } from '@/types';

// 行为药丸的挂载状态：按对话隔离，只存内存——离开聊天页再回来还在，刷新页面后清空。
export interface BehaviorPillState {
  /** 挂着、等下一条回复用的药丸 */
  armed: BehaviorPill | null;
  /** 上一颗用掉的药丸，供面板一键再挂 */
  lastUsed: BehaviorPill | null;
}

// useSyncExternalStore 要求快照引用稳定：空状态共用这一个对象，其余状态只在变化时换新对象
const EMPTY_STATE: BehaviorPillState = { armed: null, lastUsed: null };
const states = new Map<string, BehaviorPillState>();
const listeners = new Set<() => void>();

function setState(key: string, patch: Partial<BehaviorPillState>): void {
  states.set(key, { ...getBehaviorPillState(key), ...patch });
  listeners.forEach(listener => listener());
}

/** 还没有对话时先挂在角色的草稿位，建好对话后由 moveArmedPill 搬过去。 */
export function behaviorPillKey(conversationId: string | null, characterId: string | undefined): string {
  return conversationId ?? `draft:${characterId ?? ''}`;
}

export function getBehaviorPillState(key: string): BehaviorPillState {
  return states.get(key) ?? EMPTY_STATE;
}

/** 挂上一颗（替换原来挂着的）；传 null 取下。 */
export function armPill(key: string, pill: BehaviorPill | null): void {
  setState(key, { armed: pill });
}

/** 发请求前取走：立即取下，并记为「上次用的」。 */
export function takeArmedPill(key: string): BehaviorPill | null {
  const { armed } = getBehaviorPillState(key);
  if (armed) setState(key, { armed: null, lastUsed: armed });
  return armed;
}

/** 请求失败时挂回去；期间已挂了另一颗则以新挂的为准。 */
export function restoreArmedPill(key: string, pill: BehaviorPill): void {
  if (!getBehaviorPillState(key).armed) setState(key, { armed: pill });
}

export function moveArmedPill(fromKey: string, toKey: string): void {
  const { armed } = getBehaviorPillState(fromKey);
  if (!armed) return;
  setState(fromKey, { armed: null });
  setState(toKey, { armed });
}

/** 药盒里的药丸改过后，同步各对话挂着的和上次用的那份，免得发出去的还是旧内容。 */
export function syncEditedPill(pill: BehaviorPill): void {
  for (const [key, { armed, lastUsed }] of states) {
    if (armed?.id !== pill.id && lastUsed?.id !== pill.id) continue;
    setState(key, {
      armed: armed?.id === pill.id ? pill : armed,
      lastUsed: lastUsed?.id === pill.id ? pill : lastUsed,
    });
  }
}

const LABEL_LENGTH = 24;

/** 界面上的名字：没起名就用内容开头。 */
export function behaviorPillLabel({ name, content }: BehaviorPill): string {
  if (name.trim()) return name.trim();
  const chars = Array.from(content.trim().replace(/\s+/g, ' '));
  return chars.length > LABEL_LENGTH ? `${chars.slice(0, LABEL_LENGTH).join('')}…` : chars.join('');
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useBehaviorPill(key: string): BehaviorPillState {
  return useSyncExternalStore(subscribe, () => getBehaviorPillState(key), () => EMPTY_STATE);
}
