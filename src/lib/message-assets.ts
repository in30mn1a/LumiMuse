import type { getDb } from '@/lib/db';
import { parseMessageMetadata } from '@/lib/messages';
import {
  collectLocalAssetUrlsFromContent,
  collectLocalAssetUrlsFromMetadata,
  deleteLocalAssetUrls,
  filterUnreferencedLocalAssetUrls,
} from '@/lib/character-file-utils';

type MessageRecord = Record<string, unknown>;

/**
 * 收集单条消息所有版本（含当前 content 和 metadata）涉及的本地资源 URL。
 * 包含来源：
 *  - 当前 content 内嵌 URL
 *  - metadata.attachments / metadata.generatedImages
 *  - metadata.versions[i].content 内嵌 URL（非激活版本独占的 URL）
 *  - metadata.versions[i].attachments（兼容历史/扩展数据，类型层未声明但运行时可能存在）
 */
export function collectMessageLocalAssetUrls(message: MessageRecord): Set<string> {
  const urls = collectLocalAssetUrlsFromMetadata(message.metadata);
  const contentUrls = collectLocalAssetUrlsFromContent(
    typeof message.content === 'string' ? message.content : null,
  );
  for (const url of contentUrls) {
    urls.add(url);
  }

  // 历史版本内嵌的 URL 也要算进来，否则多版本场景下会漏判
  const meta = parseMessageMetadata(message.metadata);
  const versions = meta.versions as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(versions)) {
    for (const version of versions) {
      if (!version || typeof version !== 'object') continue;
      const versionContent = typeof version.content === 'string' ? version.content : null;
      for (const url of collectLocalAssetUrlsFromContent(versionContent)) {
        urls.add(url);
      }
      // 兼容历史/扩展数据：版本内自带 attachments
      for (const url of collectLocalAssetUrlsFromMetadata({ attachments: version.attachments })) {
        urls.add(url);
      }
    }
  }

  return urls;
}

/**
 * 删除修改/删除前出现过、现在已无任何引用的本地资源文件，返回被删掉的 URL。
 * 涉及文件 IO，必须在数据库事务外调用。
 */
export async function deleteUnreferencedLocalAssets(
  db: ReturnType<typeof getDb>,
  previousFileUrls: Set<string>,
): Promise<string[]> {
  if (previousFileUrls.size === 0) return [];

  // 只对修改前出现过的 URL 做"是否仍被引用"检查，避免全表扫描所有资源。
  const orphanUrls = filterUnreferencedLocalAssetUrls(db, previousFileUrls);
  return deleteLocalAssetUrls(orphanUrls);
}
