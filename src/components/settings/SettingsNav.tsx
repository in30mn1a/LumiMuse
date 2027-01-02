import { ArrowLeftIcon, ChevronDownIcon } from '@/components/ui/icons';
import { MEMORY_PAGES, SETTINGS_TABS, type useSettingsNavigation } from '@/hooks/settings/useSettingsNavigation';

/**
 * 与导航的 lg 断点一致。宽屏左栏常驻：点「记忆」直接进入引擎参数并展开子分类；
 * 窄屏导航是一页分类列表：点「记忆」只在原地展开子分类，免得先进引擎参数再退回来挑。
 */
function isWideSettingsLayout(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(min-width: 1024px)').matches;
}

interface SettingsNavProps {
  navigation: ReturnType<typeof useSettingsNavigation>;
  t: (key: string) => string;
}

/** 同一份导航：手机分类列表/详情，桌面左栏。 */
export function SettingsNav({ navigation, t }: SettingsNavProps) {
  const { activeTab, memoryPage, memoryNavOpen, mobileDetail, selectSection, toggleMemoryNav } = navigation;
  return (
    <nav
      className={`${mobileDetail ? 'hidden' : 'flex'} flex-col gap-2 bg-surface p-3 lg:sticky lg:top-20 lg:flex lg:w-48 lg:shrink-0 lg:self-start lg:bg-transparent lg:p-0`}
      aria-label={t('settings.title')}
    >
      {SETTINGS_TABS.map(tab => (
        <div key={tab.key}>
          <button
            type="button"
            onClick={() => (tab.key === 'memory' && !isWideSettingsLayout()
              ? toggleMemoryNav()
              : selectSection(tab.key, 'engine'))}
            className={`flex min-h-11 w-full items-center justify-between rounded-xl border px-3 py-3 text-left text-sm transition-colors lg:py-2 ${
              activeTab === tab.key
                ? 'border-accent/30 bg-accent/12 font-medium text-accent-dark'
                : 'border-border-light text-text-secondary hover:bg-surface-2 hover:text-text-primary lg:border-transparent'
            }`}
            aria-pressed={activeTab === tab.key}
            aria-expanded={tab.key === 'memory' ? memoryNavOpen : undefined}
          >
            <span>{t(tab.label)}</span>
            {tab.key === 'memory'
              ? <ChevronDownIcon className={`h-4 w-4 transition-transform duration-200 lg:hidden ${memoryNavOpen ? 'rotate-180' : ''}`} />
              : <ArrowLeftIcon className="h-4 w-4 rotate-180 lg:hidden" />}
          </button>
          {tab.key === 'memory' && memoryNavOpen && <div className="mt-1 space-y-1 pl-4">
            {MEMORY_PAGES.map(panel => <button key={panel.key} type="button" onClick={() => selectSection('memory', panel.key)} aria-pressed={activeTab === 'memory' && memoryPage === panel.key} className={`min-h-11 w-full rounded-xl px-3 text-left text-sm transition-colors ${activeTab === 'memory' && memoryPage === panel.key ? 'bg-accent/10 font-medium text-accent-dark' : 'text-text-secondary hover:bg-surface-2'}`}>{t(panel.label)}</button>)}
          </div>}
        </div>
      ))}
    </nav>
  );
}
