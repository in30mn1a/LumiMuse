import type { MessageAttachment as AttachmentItem } from '@/types';

/** 读取 `agent_messages.attachments_json`；无法解析时当作没有附件。 */
export function parseStoredAttachments(json: string | null): AttachmentItem[] {
  if (!json) return [];
  try {
    const value = JSON.parse(json) as unknown;
    return Array.isArray(value)
      ? value.filter((item): item is AttachmentItem => typeof item === 'object' && item !== null)
      : [];
  } catch {
    return [];
  }
}

type LocalAttachmentItem = AttachmentItem & { id?: string };

export function prepareAttachmentPayload(attachments: ReadonlyArray<LocalAttachmentItem>): AttachmentItem[] | undefined {
  if (attachments.length === 0) return undefined;

  return attachments.map(({ id: _id, ...attachment }) => {
    if (attachment.type !== 'image') {
      return { ...attachment };
    }

    const { data: _data, ...imageAttachment } = attachment;
    return imageAttachment;
  });
}
