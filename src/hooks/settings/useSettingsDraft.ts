'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import {
  DEFAULT_MEMORY_ENGINE_SETTINGS,
  DEFAULT_SETTINGS,
  type FontSize,
  type FontStyle,
  type MemoryEngineSettings,
  type Settings,
} from '@/types';
import { applyFontSize, applyFontStyle } from '@/lib/font-stacks';
import { writeThemeStorage } from '@/lib/theme-provider';
import { getErrorMessage, parseJsonResponse } from '@/lib/http';

export type SettingsWithMemoryEngine = Settings & {
  memory_engine: MemoryEngineSettings;
};

const DEFAULT_SETTINGS_WITH_MEMORY_ENGINE: SettingsWithMemoryEngine = {
  ...DEFAULT_SETTINGS,
  memory_engine: DEFAULT_MEMORY_ENGINE_SETTINGS,
};

export function mergeSettingsWithMemoryEngine(settings: Partial<SettingsWithMemoryEngine>): SettingsWithMemoryEngine {
  return {
    ...DEFAULT_SETTINGS_WITH_MEMORY_ENGINE,
    ...settings,
    image_gen: {
      ...DEFAULT_SETTINGS.image_gen,
      ...settings.image_gen,
    },
    memory_engine: {
      ...DEFAULT_MEMORY_ENGINE_SETTINGS,
      ...settings.memory_engine,
    },
  };
}

/** 让当前页面立即用上这份设置里的主题与字体。 */
export function applySettingsAppearance(settings: Settings): void {
  document.documentElement.classList.toggle('dark', settings.theme === 'dark');
  writeThemeStorage(settings.theme);
  applyFontStyle((settings.font_style || 'wenkai') as FontStyle);
  applyFontSize((settings.font_size || 'medium') as FontSize);
}

interface UseSettingsDraftOptions {
  t: (key: string) => string;
  showToast: (message: string, type: 'error') => void;
}

/** 设置页正在编辑的那份设置：载入、逐项修改、与服务端版本比对。 */
export function useSettingsDraft({ t, showToast }: UseSettingsDraftOptions) {
  const [settings, setSettings] = useState<SettingsWithMemoryEngine>(DEFAULT_SETTINGS_WITH_MEMORY_ENGINE);
  const settingsRef = useRef(settings);
  useEffect(() => { settingsRef.current = settings; }, [settings]);
  // 与服务端一致的那份设置；settings 与它不同即「有未保存的修改」
  const [savedSettings, setSavedSettings] = useState<SettingsWithMemoryEngine>(DEFAULT_SETTINGS_WITH_MEMORY_ENGINE);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const applyServerSettings: Dispatch<SetStateAction<SettingsWithMemoryEngine>> = useCallback(action => {
    setSettings(action);
    setSavedSettings(action);
  }, []);
  const hasUnsavedChanges = useMemo(
    () => JSON.stringify(settings) !== JSON.stringify(savedSettings),
    [savedSettings, settings],
  );

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const loadInitialSettingsAndAuth = useCallback(() => {
    void fetch('/api/settings')
      .then(r => parseJsonResponse<Partial<SettingsWithMemoryEngine>>(r))
      .then(s => {
        const merged = mergeSettingsWithMemoryEngine(s);
        applyServerSettings(merged);
        applySettingsAppearance(merged);
      })
      .catch(err => {
        setSettingsError(getErrorMessage(err));
        showToast(`${tRef.current('settings.loadFailed')}: ${getErrorMessage(err)}`, 'error');
      })
      .finally(() => setSettingsLoading(false));
  }, [applyServerSettings, showToast]);

  useEffect(() => {
    loadInitialSettingsAndAuth();
  }, [loadInitialSettingsAndAuth]);

  const retryLoadSettings = () => {
    setSettingsLoading(true);
    setSettingsError(null);
    loadInitialSettingsAndAuth();
  };

  const update = <K extends keyof SettingsWithMemoryEngine>(key: K, value: SettingsWithMemoryEngine[K]) => {
    if (typeof value === 'number' && !Number.isFinite(value)) return;
    setSettings(prev => ({ ...prev, [key]: value }));
  };

  const updateMemoryEngine = <K extends keyof MemoryEngineSettings>(key: K, value: MemoryEngineSettings[K]) => {
    if (typeof value === 'number' && !Number.isFinite(value)) return;
    setSettings(prev => ({
      ...prev,
      memory_engine: { ...prev.memory_engine, [key]: value },
    }));
  };

  return {
    settings,
    /** 异步保存返回时读取最新草稿用 */
    settingsRef,
    savedSettings,
    settingsLoading,
    settingsError,
    hasUnsavedChanges,
    setSettings,
    setSavedSettings,
    applyServerSettings,
    retryLoadSettings,
    update,
    updateMemoryEngine,
  };
}
