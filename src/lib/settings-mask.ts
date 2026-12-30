import { API_KEY_MASK } from '@/lib/constants';
import type { Settings, WebSearchSettings } from '@/types';

export function maskSettings(settings: Settings): Settings {
  return {
    ...settings,
    api_key: settings.api_key ? API_KEY_MASK : '',
    image_gen: settings.image_gen ? {
      ...settings.image_gen,
      nai_api_key: settings.image_gen.nai_api_key ? API_KEY_MASK : '',
      nai_custom_api_key: settings.image_gen.nai_custom_api_key ? API_KEY_MASK : '',
      custom_api_key: settings.image_gen.custom_api_key ? API_KEY_MASK : '',
    } : settings.image_gen,
    memory_engine: settings.memory_engine ? {
      ...settings.memory_engine,
      embedding_api_key: settings.memory_engine.embedding_api_key ? API_KEY_MASK : '',
      reranker_api_key: settings.memory_engine.reranker_api_key ? API_KEY_MASK : '',
    } : settings.memory_engine,
    web_search: settings.web_search ? {
      ...settings.web_search,
      api_keys: Object.fromEntries(
        Object.entries(settings.web_search.api_keys).map(([id, key]) => [id, key ? API_KEY_MASK : '']),
      ) as WebSearchSettings['api_keys'],
    } : settings.web_search,
  };
}
