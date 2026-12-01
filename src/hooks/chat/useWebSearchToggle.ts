import { useSyncExternalStore } from 'react';

// 输入框「联网」开关，默认关。只是这台设备上的偏好，存 localStorage；
// 存储不可用（隐私模式等）时退回内存值，开关在本次会话内仍然可用。
function createToggle(storageKey: string) {
  const listeners = new Set<() => void>();
  let memoryValue = false;

  const get = (): boolean => {
    try {
      return localStorage.getItem(storageKey) === '1';
    } catch {
      return memoryValue;
    }
  };
  const set = (enabled: boolean): void => {
    memoryValue = enabled;
    try {
      localStorage.setItem(storageKey, enabled ? '1' : '0');
    } catch {
      // 写不进去就只保留内存值
    }
    listeners.forEach(listener => listener());
  };
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return { get, set, subscribe };
}

const chatToggle = createToggle('lumimuse_web_search');
const agentToggle = createToggle('lumimuse_agent_web_search');

export const isWebSearchEnabled = chatToggle.get;
export const setWebSearchEnabled = chatToggle.set;

function useToggle(toggle: ReturnType<typeof createToggle>): [boolean, (enabled: boolean) => void] {
  const enabled = useSyncExternalStore(toggle.subscribe, toggle.get, () => false);
  return [enabled, toggle.set];
}

/** 聊天页的联网开关。 */
export function useWebSearchToggle(): [boolean, (enabled: boolean) => void] {
  return useToggle(chatToggle);
}

/** Agent 页的联网开关，与聊天页互不影响。 */
export function useAgentWebSearchToggle(): [boolean, (enabled: boolean) => void] {
  return useToggle(agentToggle);
}
