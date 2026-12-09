import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { Character, Message, Settings } from '@/types';
import { sanitizeGeneratedImages, type GeneratedImage } from '@/lib/generated-image-assets';
import { expectOkResponse, getErrorMessage, parseJsonResponse } from '@/lib/http';
import { forgetImageBlobs } from '@/lib/image-blob-cache';
import { getCachedMessagesSnapshot } from '@/lib/chat-message-cache';
import { chatRuntimeStore } from '@/lib/chat-runtime-store';

type UpdateMessagesForConversation = (
  conversationIdToUpdate: string,
  updater: (messages: Message[]) => Message[],
) => void;

type UseChatImageGenerationOptions = {
  activeConvId: string | null;
  /** 兼容测试注入；未传时直接读取 chatRuntimeStore.getActiveContext() */
  activeConvIdRef?: MutableRefObject<string | null>;
  characterRef?: MutableRefObject<Character | null>;
  /** 兼容测试注入；未传时直接从 chatMessageStore 按对话读取最新消息 */
  messagesRef?: MutableRefObject<Message[]>;
  updateMessagesForConversation: UpdateMessagesForConversation;
  markSkipNextScroll: (conversationId?: string) => void;
  showToast: (message: string, type?: 'info' | 'error') => void;
  t: (key: string) => string;
};

type ImageEntry = GeneratedImage;

type ImageMetadataWrite =
  | { metadata: { generatedImages: ImageEntry[] }; imageUpdateIds: [string] }
  | { imageDeletion: { imageId: string; versionId?: string } };

type GenerateImageFn = (
  messageId: string,
  existingPrompt?: string,
  replaceImageId?: string,
  conversationIdOverride?: string,
  /** 流刚结束后本地快照可能尚未同步；自动出图传入服务端快照避免找不到消息 */
  messageSnapshot?: Message,
  /** 自动出图与流所属会话同时捕获角色，避免异步回调读取到切换后的角色 */
  characterIdSnapshot?: string | null,
) => Promise<boolean>;

const isAbortError = (error: unknown) => error instanceof DOMException && error.name === 'AbortError';
const newImageSlotKey = (messageId: string) => `${messageId}\0__new__`;
const imageSlotKey = (messageId: string, imageId: string) => `${messageId}\0${imageId}`;

export function useChatImageGeneration({
  activeConvId,
  activeConvIdRef,
  characterRef,
  messagesRef,
  updateMessagesForConversation,
  markSkipNextScroll,
  showToast,
  t,
}: UseChatImageGenerationOptions) {
  const generateImageRef = useRef<GenerateImageFn | null>(null);
  const autoImagedMsgIdsRef = useRef<Set<string>>(new Set());
  const imageRequestSeqRef = useRef(0);
  const activeImageRequestsRef = useRef<Map<number, {
    controller: AbortController;
    conversationId: string;
    characterId: string | null;
  }>>(new Map());
  const latestImageRequestRef = useRef<Map<string, number>>(new Map());
  const inFlightSlotKeysRef = useRef<Set<string>>(new Set());
  const messageWriteQueuesRef = useRef<Map<string, Promise<void>>>(new Map());
  // 按对话记录替换失败后的 5 秒旧图恢复定时器：
  // 切换对话或离开聊天页卸载时不得取消（让受 requestToken 校验的服务端恢复写入继续完成），
  // 仅在对话被确认删除时按对话取消，避免向已删除对话发无效 PUT。
  const restoreTimersByConvRef = useRef<Map<string, Set<ReturnType<typeof setTimeout>>>>(new Map());
  // 仅追踪「新建图片」中的消息（用于禁用气泡右上角新增生图按钮）；已有图片重绘不阻塞新增生图。
  const [generatingImageMessageIds, setGeneratingImageMessageIds] = useState<Set<string>>(() => new Set());
  // 按消息追踪正在生图/重绘的具体图片 ID（用于精确禁用对应图片卡片，同消息其余卡片仍可并发重绘）。
  const [generatingImageIdsByMessage, setGeneratingImageIdsByMessage] = useState<Map<string, ReadonlySet<string>>>(() => new Map());

  /** 同一条消息的元数据写回按序排队，避免同消息多图并发 PUT 读到彼此尚未落库的旧快照。 */
  const enqueueMessageWrite = useCallback(<T,>(messageId: string, task: () => Promise<T>): Promise<T> => {
    const previous = messageWriteQueuesRef.current.get(messageId);
    const run = previous
      ? previous.catch(() => undefined).then(task)
      : (() => {
          try {
            return task();
          } catch (error) {
            return Promise.reject(error);
          }
        })();
    const tail = run.then(() => undefined, () => undefined);
    messageWriteQueuesRef.current.set(messageId, tail);
    void tail.finally(() => {
      if (messageWriteQueuesRef.current.get(messageId) === tail) {
        messageWriteQueuesRef.current.delete(messageId);
      }
    });
    return run;
  }, []);

  const getCurrentActiveConvId = useCallback(
    () => (activeConvIdRef ? activeConvIdRef.current : chatRuntimeStore.getActiveContext().convId),
    [activeConvIdRef],
  );
  const getCurrentCharacterId = useCallback(
    () => (characterRef ? (characterRef.current?.id ?? null) : chatRuntimeStore.getActiveContext().characterId),
    [characterRef],
  );
  const getMessagesForConv = useCallback((conversationId: string | null): Message[] => {
    if (messagesRef) return messagesRef.current;
    if (!conversationId) return [];
    return getCachedMessagesSnapshot(conversationId)?.messages ?? [];
  }, [messagesRef]);

  /** 严格按指定对话 ID 中止在途生图请求，绝不因空值误杀其他对话。 */
  const abortImageRequestsForConversation = useCallback((
    conversationId: string,
    options?: { cancelRestoreTimers?: boolean },
  ) => {
    if (!conversationId) return;
    for (const [requestId, request] of activeImageRequestsRef.current.entries()) {
      if (request.conversationId !== conversationId) continue;
      if (!request.controller.signal.aborted) request.controller.abort();
      activeImageRequestsRef.current.delete(requestId);
    }
    if (options?.cancelRestoreTimers) {
      const timers = restoreTimersByConvRef.current.get(conversationId);
      if (timers) {
        for (const timer of timers) clearTimeout(timer);
        restoreTimersByConvRef.current.delete(conversationId);
      }
    }
  }, []);

  /** 仅用于组件卸载时中止全部在途生图请求（不取消已排队的旧图恢复定时器，防止服务器永久保留 failed 状态）。 */
  const abortAllImageRequests = useCallback(() => {
    for (const [requestId, request] of activeImageRequestsRef.current.entries()) {
      if (!request.controller.signal.aborted) request.controller.abort();
      activeImageRequestsRef.current.delete(requestId);
    }
  }, []);

  useEffect(() => {
    const convIdToAbort = activeConvId;
    return () => {
      if (convIdToAbort) {
        abortImageRequestsForConversation(convIdToAbort);
      }
    };
  }, [abortImageRequestsForConversation, activeConvId]);

  useEffect(() => {
    return () => {
      abortAllImageRequests();
    };
  }, [abortAllImageRequests]);

  const isCurrentImageRequest = useCallback((
    requestId: number,
    conversationId: string,
    controller: AbortController,
  ) => {
    const request = activeImageRequestsRef.current.get(requestId);
    return request?.controller === controller
      && request.conversationId === conversationId
      && getCurrentActiveConvId() === conversationId
      && request.characterId === getCurrentCharacterId()
      && !controller.signal.aborted;
  }, [getCurrentActiveConvId, getCurrentCharacterId]);

  const handleGenerateImage = useCallback<GenerateImageFn>(async (
    messageId,
    existingPrompt,
    replaceImageId,
    conversationIdOverride,
    messageSnapshot,
    characterIdSnapshot,
  ) => {
    const targetConversationId = conversationIdOverride || getCurrentActiveConvId();
    if (!targetConversationId) return false;
    const targetCharacterId = characterIdSnapshot === undefined
      ? getCurrentCharacterId()
      : characterIdSnapshot;

    const currentMessages = getMessagesForConv(targetConversationId);
    const targetFromList = currentMessages.find(m => m.id === messageId);
    const targetMsg = targetFromList
      ?? (messageSnapshot?.id === messageId ? messageSnapshot : undefined);
    if (!targetMsg) return false;

    const isNewImage = !replaceImageId;
    const slotKey = replaceImageId ? imageSlotKey(messageId, replaceImageId) : newImageSlotKey(messageId);
    if (inFlightSlotKeysRef.current.has(slotKey)) return false;
    let requestToken: string;
    try {
      // getRandomValues 在普通 HTTP 中也可用；初始化失败时尚未占用生图状态。
      requestToken = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    } catch (error) {
      showToast(`${t('chat.imageGenGeneric')}: ${getErrorMessage(error)}`, 'error');
      return false;
    }
    const placeholderId = replaceImageId || `${Date.now().toString(36)}${requestToken.slice(0, 6)}`;
    const imageRequestKey = imageSlotKey(messageId, placeholderId);
    inFlightSlotKeysRef.current.add(slotKey);
    if (isNewImage) {
      setGeneratingImageMessageIds(current => {
        const next = new Set(current);
        next.add(messageId);
        return next;
      });
    }
    setGeneratingImageIdsByMessage(current => {
      const next = new Map(current);
      const nextIds = new Set(current.get(messageId));
      nextIds.add(placeholderId);
      next.set(messageId, nextIds);
      return next;
    });
    showToast(t('chat.imageGenStart'), 'info');

    let workingMeta = { ...(targetMsg.metadata as Record<string, unknown> || {}) };
    const requestId = ++imageRequestSeqRef.current;
    const controller = new AbortController();
    latestImageRequestRef.current.set(imageRequestKey, requestId);
    activeImageRequestsRef.current.set(requestId, {
      controller,
      conversationId: targetConversationId,
      characterId: targetCharacterId,
    });

    const canWriteImageRequest = () => isCurrentImageRequest(requestId, targetConversationId, controller);

    const persistImages = async (
      updater: (images: ImageEntry[]) => ImageEntry[],
      options?: { clearInlinePrompt?: boolean },
    ) => {
      if (!canWriteImageRequest()) return workingMeta;
      return enqueueMessageWrite(messageId, async () => {
        if (!canWriteImageRequest()) return workingMeta;
        // 请求只提交本任务改动的图片。数据库与本地缓存分别在最新列表上合并。
        const workingImages = sanitizeGeneratedImages(workingMeta.generatedImages);
        const workingById = new Map(workingImages.map(image => [image.id, JSON.stringify(image)]));
        const changedImages = updater(workingImages).filter(image => workingById.get(image.id) !== JSON.stringify(image));
        if (changedImages.length === 0) return workingMeta;
        const changedById = new Map(changedImages.map(image => [image.id, image]));
        const overlayChangedImages = (baseImages: ImageEntry[]) => {
          const baseIds = new Set(baseImages.map(image => image.id));
          return [
            ...baseImages.map(image => changedById.get(image.id) ?? image),
            ...changedImages.filter(image => !baseIds.has(image.id)),
          ];
        };
        const patch: Pick<Message['metadata'], 'generatedImages' | 'inlineImagePrompt'> = {
          generatedImages: changedImages,
        };
        // 随对话生成的提示词只免费复用一次：成功出图后清掉，避免删图再点仍用旧词。
        if (options?.clearInlinePrompt) {
          patch.inlineImagePrompt = '';
        }

        await expectOkResponse(await fetch(`/api/messages/${messageId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            metadata: patch,
            imageUpdateIds: changedImages.map(image => image.id),
          }),
        }));
        workingMeta = { ...workingMeta, ...patch, generatedImages: overlayChangedImages(workingImages) };
        if (!canWriteImageRequest()) return workingMeta;
        markSkipNextScroll(targetConversationId);
        updateMessagesForConversation(targetConversationId, messages => {
          let found = false;
          const next = messages.map(m => {
            if (m.id !== messageId) return m;
            found = true;
            return {
              ...m,
              metadata: {
                ...m.metadata,
                ...patch,
                generatedImages: overlayChangedImages(sanitizeGeneratedImages(m.metadata?.generatedImages)),
              },
            };
          });
          // 本地快照尚未同步新消息时，用快照补一条，否则 pending 气泡永远不出现
          if (!found && messageSnapshot?.id === messageId) {
            return [...next, { ...messageSnapshot, metadata: workingMeta }];
          }
          return next;
        });
        return workingMeta;
      });
    };

    const persistTerminalImage = (restoreFailed = false) => enqueueMessageWrite(messageId, async () => {
      const updated = await parseJsonResponse<Message>(await fetch(`/api/messages/${messageId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageCancellation: { imageId: placeholderId, requestToken, error: t('chat.imageGenCancelled'), restoreFailed } }),
      }));
      const serverImage = sanitizeGeneratedImages(updated.metadata.generatedImages).find(image => image.id === placeholderId);
      updateMessagesForConversation(targetConversationId, messages => messages.map(message => {
        if (message.id !== messageId || !serverImage) return message;
        const images = sanitizeGeneratedImages(message.metadata.generatedImages);
        const image = images.find(image => image.id === placeholderId);
        if (image?.requestToken !== requestToken || (restoreFailed
          ? image.status !== 'failed'
          : image.status !== 'pending_prompt' && image.status !== 'pending_image')) return message;
        return { ...message, metadata: { ...message.metadata, generatedImages: images.map(image => image.id === placeholderId ? serverImage : image) } };
      }));
    });

    const upsertPlaceholder = async (patch: Partial<ImageEntry>) => {
      await persistImages(images => {
        const existingIndex = images.findIndex(img => img.id === placeholderId);
        if (existingIndex >= 0) {
          return images.map(img => img.id === placeholderId ? { ...img, ...patch, id: placeholderId } : img);
        }
        return [...images, { id: placeholderId, prompt: '', ...patch }];
      });
    };

    const inlineImagePrompt = typeof (targetMsg.metadata as Record<string, unknown> | undefined)?.inlineImagePrompt === 'string'
      ? ((targetMsg.metadata as Record<string, unknown>).inlineImagePrompt as string).trim()
      : '';
    let generatedPrompt = (existingPrompt || inlineImagePrompt || '').trim();

    try {
      await upsertPlaceholder({
        prompt: generatedPrompt,
        status: generatedPrompt ? 'pending_image' : 'pending_prompt',
        requestToken,
        error: undefined,
      });

      if (!generatedPrompt) {
        const promptRes = await fetch('/api/image-gen/prompt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversation_id: targetConversationId, message_id: messageId }),
          signal: controller.signal,
        });
        const promptData = await parseJsonResponse<{ prompt?: string; error?: string }>(promptRes);
        if (!isCurrentImageRequest(requestId, targetConversationId, controller)) return true;
        if (promptData.error) throw new Error(promptData.error);
        generatedPrompt = promptData.prompt || '';
        if (!generatedPrompt) throw new Error(t('chat.imageGenPromptFail'));

        await upsertPlaceholder({
          prompt: generatedPrompt,
          status: 'pending_image',
          error: undefined,
        });
      }

      if (!isCurrentImageRequest(requestId, targetConversationId, controller)) return true;
      const imgRes = await fetch('/api/image-gen', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: generatedPrompt,
          ...(targetCharacterId ? { character_id: targetCharacterId } : {}),
        }),
        signal: controller.signal,
      });
      const imgData = await parseJsonResponse<{ url?: string; error?: string }>(imgRes);
      if (!isCurrentImageRequest(requestId, targetConversationId, controller)) return true;
      if (imgData.error) throw new Error(imgData.error);
      if (!imgData.url) throw new Error(t('chat.imageGenNoUrl'));

      const newImage = { url: imgData.url, prompt: generatedPrompt, id: placeholderId, status: 'ready' as const };
      await persistImages(images => {
        if (replaceImageId && images.some(img => img.id === replaceImageId && img.url)) {
          return images.map(img => {
            if (img.id !== replaceImageId) return img;
            const existingVersions = img.versions && img.versions.length > 0 ? img.versions : img.url ? [{ id: img.id, url: img.url, prompt: img.prompt }] : [];
            return {
              ...img,
              url: newImage.url,
              prompt: newImage.prompt,
              status: 'ready',
              error: undefined,
              versions: [...existingVersions, { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), url: newImage.url, prompt: newImage.prompt }],
              activeVersion: existingVersions.length,
            };
          });
        }

        return images.map(img => img.id === placeholderId ? newImage : img);
      }, { clearInlinePrompt: true });
      return true;
    } catch (err) {
      // 已占坑：无论成败都返回 true，避免 auto 路径反复重试同一条消息
      if (isAbortError(err) || !isCurrentImageRequest(requestId, targetConversationId, controller)) return true;
      const message = err instanceof Error ? err.message : t('chat.imageGenGeneric');
      try {
        await upsertPlaceholder({
          prompt: generatedPrompt,
          status: 'failed',
          error: message,
        });
      } catch (persistErr) {
        console.warn('[image-gen] 写入失败状态失败：', persistErr);
        showToast(`${t('chat.autoImageGenFailed')}: ${message}`, 'error');
      }
      showToast(message, 'error');

      if (replaceImageId) {
        const timer = setTimeout(async () => {
          const convTimers = restoreTimersByConvRef.current.get(targetConversationId);
          if (convTimers) {
            convTimers.delete(timer);
            if (convTimers.size === 0) restoreTimersByConvRef.current.delete(targetConversationId);
          }
          try {
            if (latestImageRequestRef.current.get(imageRequestKey) !== requestId) return;
            const currentMsg = getMessagesForConv(targetConversationId).find(m => m.id === messageId);
            const currentMeta = currentMsg
              ? { ...(currentMsg.metadata as Record<string, unknown> || {}) }
              : { ...workingMeta };
            const currentImages = sanitizeGeneratedImages(currentMeta.generatedImages);
            const targetImg = currentImages.find((img: ImageEntry) => img.id === replaceImageId);
            if (targetImg && targetImg.status === 'failed' && targetImg.error === message) {
              await persistTerminalImage(true);
            }
          } catch (restoreErr) {
            console.warn('[image-gen] 恢复旧图片状态失败：', restoreErr);
          }
        }, 5000);
        let convTimers = restoreTimersByConvRef.current.get(targetConversationId);
        if (!convTimers) {
          convTimers = new Set();
          restoreTimersByConvRef.current.set(targetConversationId, convTimers);
        }
        convTimers.add(timer);
      }
      return true;
    } finally {
      // 占位写入不随上游取消中断；确认写入完成后，再把本任务的占位收束到终态。
      const pendingImage = sanitizeGeneratedImages(workingMeta.generatedImages)
        .find(image => image.id === placeholderId && (image.status === 'pending_prompt' || image.status === 'pending_image'));
      if (pendingImage && !isCurrentImageRequest(requestId, targetConversationId, controller)
        && latestImageRequestRef.current.get(imageRequestKey) === requestId) {
        try {
          await persistTerminalImage();
        } catch (error) {
          console.warn('[image-gen] 写入取消状态失败：', error);
        }
      }
      const request = activeImageRequestsRef.current.get(requestId);
      if (request?.controller === controller) {
        activeImageRequestsRef.current.delete(requestId);
      }
      inFlightSlotKeysRef.current.delete(slotKey);
      if (isNewImage) {
        setGeneratingImageMessageIds(current => {
          if (!current.has(messageId)) return current;
          const next = new Set(current);
          next.delete(messageId);
          return next;
        });
      }
      setGeneratingImageIdsByMessage(current => {
        const existing = current.get(messageId);
        if (!existing?.has(placeholderId)) return current;
        const next = new Map(current);
        const nextIds = new Set(existing);
        nextIds.delete(placeholderId);
        if (nextIds.size === 0) next.delete(messageId);
        else next.set(messageId, nextIds);
        return next;
      });
    }
  }, [
    enqueueMessageWrite,
    getCurrentActiveConvId,
    getCurrentCharacterId,
    getMessagesForConv,
    isCurrentImageRequest,
    markSkipNextScroll,
    showToast,
    t,
    updateMessagesForConversation,
  ]);

  useEffect(() => {
    generateImageRef.current = handleGenerateImage;
  }, [handleGenerateImage]);

  const maybeAutoGenerateImageFromMessages = useCallback(async (
    cid: string,
    freshMessages: Message[],
    options?: { assistantMessageId?: string; retry?: boolean },
  ) => {
    try {
      if (getCurrentActiveConvId() !== cid) return;
      const targetCharacterId = getCurrentCharacterId();
      const settingsRes = await fetch('/api/settings');
      const s = await parseJsonResponse<Partial<Settings>>(settingsRes);
      const imgCfg = s.image_gen;
      if (!imgCfg?.enabled) return;
      if (
        getCurrentActiveConvId() !== cid
        || getCurrentCharacterId() !== targetCharacterId
      ) return;

      // 发送链路统一传入显式 assistantMessageId；无目标时不猜末尾气泡，避免 mid-insert 误打
      if (!options?.assistantMessageId) return;
      const targetAssistant = freshMessages.find(
        m => m.id === options.assistantMessageId && m.role === 'assistant',
      );
      if (!targetAssistant) return;

      if (options?.retry) {
        autoImagedMsgIdsRef.current.delete(targetAssistant.id);
      }
      if (autoImagedMsgIdsRef.current.has(targetAssistant.id)) return;
      if (inFlightSlotKeysRef.current.has(newImageSlotKey(targetAssistant.id))) return;
      const existingImgs = sanitizeGeneratedImages((targetAssistant.metadata as Record<string, unknown> | undefined)?.generatedImages);
      // 重新生成（retry）时保留旧图，仍可为新版本追加 pending/新图
      if (!options?.retry && existingImgs.length > 0) return;

      const inlinePrompt = (targetAssistant.metadata as Record<string, unknown> | undefined)?.inlineImagePrompt;
      let triggerPrompt: string | undefined;
      if (imgCfg.inline_prompt && typeof inlinePrompt === 'string' && inlinePrompt.trim()) {
        triggerPrompt = inlinePrompt.trim();
      } else if (imgCfg.auto_generate) {
        const targetIdx = freshMessages.findIndex(m => m.id === targetAssistant.id);
        const context = targetIdx >= 0 ? freshMessages.slice(0, targetIdx + 1) : freshMessages;
        const lastUser = [...context].reverse().find(m => m.role === 'user');
        const keywords = (imgCfg.auto_generate_keywords || '').split(',').map((k: string) => k.trim()).filter(Boolean);
        if (!lastUser || keywords.length === 0 || !keywords.some((kw: string) => lastUser.content.includes(kw))) return;
        triggerPrompt = undefined;
      } else {
        return;
      }

      const started = await generateImageRef.current?.(
        targetAssistant.id,
        triggerPrompt,
        undefined,
        cid,
        targetAssistant,
        targetCharacterId,
      );
      if (started) {
        autoImagedMsgIdsRef.current.add(targetAssistant.id);
      }
    } catch (err) {
      showToast(`${t('chat.autoImageGenFailed')}: ${getErrorMessage(err)}`, 'error');
    }
  }, [getCurrentActiveConvId, getCurrentCharacterId, showToast, t]);

  // 本地只合并服务端确认的图片字段，保留请求期间的其他消息改动。
  const saveImageMetadata = useCallback(async (
    targetMsg: Message,
    body: ImageMetadataWrite,
  ) => {
    const updated = await parseJsonResponse<Message & { deletedUrls?: string[] }>(await fetch(`/api/messages/${targetMsg.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }));
    const applyToState = () => {
      markSkipNextScroll(targetMsg.conversation_id);
      updateMessagesForConversation(targetMsg.conversation_id, messages => messages.map(m => {
        if (m.id !== targetMsg.id) return m;
        const metadata = { ...m.metadata, generatedImages: updated.metadata.generatedImages };
        if ('imageDeletion' in body) metadata.inlineImagePrompt = updated.metadata.inlineImagePrompt;
        return { ...m, metadata };
      }));
    };
    return { updated, applyToState };
  }, [markSkipNextScroll, updateMessagesForConversation]);

  const handleDeleteImage = useCallback(async (messageId: string, imgId: string, versionId?: string) => {
    const targetConvId = getCurrentActiveConvId();
    try {
      await enqueueMessageWrite(messageId, async () => {
        const targetMsg = getMessagesForConv(targetConvId).find(m => m.id === messageId);
        if (!targetMsg) return;
        const { updated, applyToState } = await saveImageMetadata(
          targetMsg,
          { imageDeletion: { imageId: imgId, versionId } },
        );
        try {
          await forgetImageBlobs(updated.deletedUrls ?? []);
        } catch (error) {
          console.warn('[image-cache] 图片删除已成功，但本地图片缓存失效失败：', error);
        }

        applyToState();
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('message.deleteFailed'), 'error');
    }
  }, [enqueueMessageWrite, getCurrentActiveConvId, getMessagesForConv, saveImageMetadata, showToast, t]);

  const handleEditImagePrompt = useCallback(async (messageId: string, imgId: string, newPrompt: string) => {
    const targetConvId = getCurrentActiveConvId();
    try {
      await enqueueMessageWrite(messageId, async () => {
        const targetMsg = getMessagesForConv(targetConvId).find(m => m.id === messageId);
        if (!targetMsg) return;
        const image = sanitizeGeneratedImages(targetMsg.metadata?.generatedImages).find(img => img.id === imgId);
        if (!image) return;
        const versions = image.versions ? [...image.versions] : image.url ? [{ id: image.id, url: image.url, prompt: image.prompt }] : [];
        const updatedImage = { ...image, prompt: newPrompt };
        if (versions.length > 0) {
          const activeVersion = image.activeVersion !== undefined && image.activeVersion < versions.length
            ? image.activeVersion
            : Math.max(versions.findIndex(version => version.url === image.url && version.prompt === image.prompt), 0);
          versions[activeVersion] = { ...versions[activeVersion], prompt: newPrompt };
          updatedImage.versions = versions;
          updatedImage.activeVersion = activeVersion;
        }
        (await saveImageMetadata(targetMsg, {
          metadata: { generatedImages: [updatedImage] },
          imageUpdateIds: [imgId],
        })).applyToState();
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('common.operationFailed'), 'error');
    }
  }, [enqueueMessageWrite, getCurrentActiveConvId, getMessagesForConv, saveImageMetadata, showToast, t]);

  const handleSetPrimaryImage = useCallback(async (messageId: string, imgId: string, versionId: string) => {
    const targetConvId = getCurrentActiveConvId();
    try {
      await enqueueMessageWrite(messageId, async () => {
        const targetMsg = getMessagesForConv(targetConvId).find(m => m.id === messageId);
        if (!targetMsg) return;
        const image = sanitizeGeneratedImages(targetMsg.metadata?.generatedImages).find(img => img.id === imgId);
        if (!image) return;
        const versions = image.versions ?? (image.url ? [{ id: image.id, url: image.url, prompt: image.prompt }] : []);
        const activeVersion = versions.findIndex(version => version.id === versionId);
        if (activeVersion < 0) return;
        const { url, prompt } = versions[activeVersion];
        (await saveImageMetadata(targetMsg, {
          metadata: { generatedImages: [{ ...image, url, prompt, versions, activeVersion }] },
          imageUpdateIds: [imgId],
        })).applyToState();
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('common.operationFailed'), 'error');
    }
  }, [enqueueMessageWrite, getCurrentActiveConvId, getMessagesForConv, saveImageMetadata, showToast, t]);

  return {
    handleGenerateImage,
    generatingImageMessageIds,
    generatingImageIdsByMessage,
    maybeAutoGenerateImageFromMessages,
    handleDeleteImage,
    handleEditImagePrompt,
    handleSetPrimaryImage,
    abortImageRequestsForConversation,
  };
}

export type UseChatImageGenerationResult = ReturnType<typeof useChatImageGeneration>;
