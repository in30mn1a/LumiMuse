'use client';

import { useEffect, useState } from 'react';

export type SettingsTab = 'api' | 'generation' | 'memory' | 'appearance' | 'advanced';

export const SETTINGS_TABS: Array<{ key: SettingsTab; label: string }> = [
  { key: 'api', label: 'settings.tabApi' },
  { key: 'generation', label: 'settings.tabGeneration' },
  { key: 'memory', label: 'settings.tabMemory' },
  { key: 'appearance', label: 'settings.tabAppearance' },
  { key: 'advanced', label: 'settings.tabAdvanced' },
];

export const MEMORY_PAGES = [
  { key: 'engine', label: 'settings.memoryEngineParameters' },
  { key: 'profile', label: 'settings.memoryProfileTitle' },
  { key: 'archive', label: 'settings.memoryArchiveTitle' },
  { key: 'index', label: 'settings.memoryIndexTitle' },
] as const;
export type MemoryPage = typeof MEMORY_PAGES[number]['key'];

/** 设置页当前在哪个分类，并与地址栏的 section / panel 参数同步。 */
export function useSettingsNavigation() {
  const [activeTab, setActiveTab] = useState<SettingsTab>('api');
  const [memoryPage, setMemoryPage] = useState<MemoryPage>('engine');
  // 记忆的子分类默认收起，进入记忆（或窄屏点开）才展开
  const [memoryNavOpen, setMemoryNavOpen] = useState(false);
  const [mobileDetail, setMobileDetail] = useState(false);

  const selectSection = (tab: SettingsTab, panel: MemoryPage = memoryPage) => {
    setActiveTab(tab);
    setMemoryPage(panel);
    setMemoryNavOpen(tab === 'memory');
    setMobileDetail(true);
    const url = new URL(window.location.href);
    url.searchParams.set('section', tab);
    if (tab === 'memory') url.searchParams.set('panel', panel);
    else url.searchParams.delete('panel');
    window.history.replaceState(window.history.state, '', url);
  };
  const backToList = () => {
    setMobileDetail(false);
    const url = new URL(window.location.href);
    url.searchParams.delete('section');
    url.searchParams.delete('panel');
    window.history.replaceState(window.history.state, '', url);
  };
  const toggleMemoryNav = () => setMemoryNavOpen(open => !open);

  useEffect(() => {
    const readSection = () => {
      const params = new URLSearchParams(window.location.search);
      const tab = params.get('section');
      if (!SETTINGS_TABS.some(item => item.key === tab)) {
        setMobileDetail(false);
        return;
      }
      setActiveTab(tab as SettingsTab);
      const panel = params.get('panel');
      setMemoryPage(MEMORY_PAGES.some(item => item.key === panel) ? panel as MemoryPage : 'engine');
      setMemoryNavOpen(tab === 'memory');
      setMobileDetail(true);
    };
    readSection();
    window.addEventListener('popstate', readSection);
    return () => window.removeEventListener('popstate', readSection);
  }, []);

  return { activeTab, memoryPage, memoryNavOpen, mobileDetail, selectSection, backToList, toggleMemoryNav };
}
