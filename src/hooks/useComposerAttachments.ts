'use client';

import { useRef, useState } from 'react';
import type { MessageAttachment as AttachmentItem } from '@/types';
import { formatTemplate } from '@/lib/i18n';
import { useTranslation } from '@/lib/i18n-context';

const ACCEPTED_IMAGE_TYPES = ['image/jpeg', 'image/png'];
const ACCEPTED_TEXT_TYPES = ['text/plain', 'text/markdown', 'text/csv', 'application/json', 'application/xml', 'text/xml', 'text/html'];
const ACCEPTED_TEXT_EXTS = new Set(['txt', 'md', 'markdown', 'csv', 'json', 'xml', 'html', 'htm', 'log', 'yaml', 'yml', 'toml', 'ini', 'env']);
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const MAX_TEXT_SIZE = 200 * 1024;

// 带稳定 id 的附件项：只在输入框内部使用，避免渲染列表用数组下标当 key。
// 提交时由 prepareAttachmentPayload 剥掉 id，保持对外 AttachmentItem 接口不变。
export type ComposerAttachment = AttachmentItem & { id: string };

function genAttachmentId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 输入框的附件：选择、校验、上传和移除（聊天页与 Agent 页共用）。 */
export function useComposerAttachments() {
  const { t } = useTranslation();
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [attachError, setAttachError] = useState('');
  const [pendingBatches, setPendingBatches] = useState(0);
  const uploadsRef = useRef(new Set<AbortController>());

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    e.target.value = '';

    setAttachError('');
    setPendingBatches(count => count + 1);
    const controller = new AbortController();
    uploadsRef.current.add(controller);
    const newAttachments: ComposerAttachment[] = [];

    for (const file of files) {
      if (controller.signal.aborted) break;
      if (file.size > MAX_FILE_SIZE) {
        setAttachError(formatTemplate(t('input.attachExceedSize'), { name: file.name }));
        continue;
      }

      const ext = (file.name.split('.').pop() || '').toLowerCase();
      const isImage = ACCEPTED_IMAGE_TYPES.includes(file.type);
      const isText = ACCEPTED_TEXT_TYPES.some(t => file.type.startsWith(t)) || ACCEPTED_TEXT_EXTS.has(ext);

      // 读取 / 上传 / 解析响应都可能抛错（断网、响应不是 JSON 等）：按文件兜住，
      // 只提示这一个文件失败，之前已处理好的附件照常加入
      try {
        if (isImage) {
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as string);
            reader.onerror = reject;
            reader.readAsDataURL(file);
          });
          const formData = new FormData();
          formData.append('avatar', file);
          formData.append('purpose', 'attachment');
          const uploadResponse = await fetch('/api/upload', { method: 'POST', body: formData, signal: controller.signal });
          const data = await uploadResponse.json() as { url?: string; error?: string };
          if (!uploadResponse.ok || !data.url) {
            setAttachError(data.error || formatTemplate(t('input.attachUploadFail'), { name: file.name }));
            continue;
          }
          newAttachments.push({ id: genAttachmentId(), type: 'image', name: file.name, data: dataUrl, url: data.url, mimeType: file.type });
        } else if (isText) {
          if (file.size > MAX_TEXT_SIZE) {
            setAttachError(formatTemplate(t('input.attachTextWarn'), { name: file.name }));
          }
          const text = await file.text();
          newAttachments.push({ id: genAttachmentId(), type: 'text', name: file.name, data: text, mimeType: file.type || 'text/plain' });
        } else {
          setAttachError(formatTemplate(t('input.attachUnsupported'), { name: file.name }));
        }
      } catch {
        if (controller.signal.aborted) break;
        setAttachError(formatTemplate(t('input.attachUploadFail'), { name: file.name }));
      }
    }

    if (newAttachments.length > 0) {
      setAttachments(prev => [...prev, ...newAttachments]);
    }
    uploadsRef.current.delete(controller);
    setPendingBatches(count => count - 1);
  };

  /** 放弃还没传完的文件，已经传好的照常留下。 */
  const cancelUploads = () => {
    for (const controller of uploadsRef.current) controller.abort();
  };

  const removeAttachment = (id: string) => {
    setAttachments(prev => prev.filter(att => att.id !== id));
  };

  const clearAttachments = () => {
    setAttachments([]);
    setAttachError('');
  };

  /** 发送失败时放回去；期间新加的排在后面。 */
  const restoreAttachments = (restored: ComposerAttachment[]) => {
    setAttachments(prev => [...restored, ...prev]);
  };

  return {
    attachments,
    attachError,
    /** 还有选中的文件没处理完。此时不能发送：这一条会不带它发出去，传完后文件又留在输入框里 */
    uploading: pendingBatches > 0,
    handleFileChange,
    cancelUploads,
    removeAttachment,
    clearAttachments,
    restoreAttachments,
  };
}
