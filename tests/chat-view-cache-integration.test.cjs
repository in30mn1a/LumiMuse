const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 结构契约测试：这里固定 ChatView 与拆分 hook 的职责边界。
// stale guard / abort / error 可见性等关键行为由 frontend-state-p1.test.cjs 等行为测试覆盖。
const root = path.resolve(__dirname, '..');

function readChatView() {
  return fs.readFileSync(path.join(root, 'src/components/chat/ChatView.tsx'), 'utf8');
}

function readProjectFile(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

test('ChatView delegates fetched message responses to the cache-aware state helper', () => {
  const source = readChatView();
  const hook = readProjectFile('src/hooks/chat/useMessagePaging.ts');
  const applyStart = hook.indexOf('const applyMessagesResponse = useCallback');
  assert.notEqual(applyStart, -1, 'missing applyMessagesResponse helper');

  const helperCall = hook.indexOf('applyMessagesResponseToState(conversationIdToApply, response', applyStart);
  const activeReader = hook.indexOf('getActiveConversationId: () => activeConvIdRef.current', applyStart);

  assert.match(source, /useMessagePaging\(/);
  assert.ok(helperCall !== -1, 'applyMessagesResponse should delegate fetched responses to the cache helper');
  assert.ok(activeReader !== -1, 'applyMessagesResponse should give the helper the active conversation reader');
  assert.ok(!hook.includes('activeConvIdRef.current !== conversationIdToApply'));
});

test('ChatView routes local message mutations through the cache-aware updater', () => {
  const source = readChatView();
  const hook = readProjectFile('src/hooks/chat/useMessagePaging.ts');

  assert.match(source, /updateMessagesForConversation/);
  assert.match(hook, /updateMessagesForConversationState/);
  assert.ok(!source.includes('setMessages(prev => prev.map(m => m.id === id ? data.message! : m));'));
  assert.ok(!source.includes('setMessages(prev => prev.filter(m => m.id !== id));'));
  assert.ok(!source.includes('setMessages(prev => prev.map(m => m.id === messageId ? { ...m, metadata: nextMeta } : m));'));
  assert.ok(!source.includes('setMessages(prev => prev.map(m => m.id === messageId ? { ...m, metadata: meta } : m));'));
  assert.ok(!source.includes('setMessages(prev => prev.map(updateMeta));'));
});

test('ChatView delegates streaming state, frame throttling, and abort maps to useChatStreaming', () => {
  const source = readChatView();
  const hook = readProjectFile('src/hooks/chat/useChatStreaming.ts');

  assert.match(source, /useChatStreaming\(/);
  assert.ok(!source.includes("const [streamingText, setStreamingText] = useState('');"));
  assert.ok(!source.includes('const abortControllersRef = useRef<Map<string, AbortController>>(new Map());'));

  assert.match(hook, /requestAnimationFrame/);
  assert.match(hook, /activeStreamConvRef/);
  assert.match(hook, /abortControllersRef/);
  assert.match(hook, /activeStreamsRef/);
  assert.match(hook, /beginStream/);
  assert.match(hook, /finishStream/);
  assert.match(hook, /handleStop/);
});

test('ChatView keeps stream chunks scoped to the active conversation and refreshes final messages', () => {
  const source = readChatView();
  const messageActionsHook = readProjectFile('src/hooks/chat/useChatMessageActions.ts');

  const sendStreamStart = messageActionsHook.indexOf('const sendChatStream = useCallback');
  const regenerateStart = messageActionsHook.indexOf('const handleRegenerate = useCallback', sendStreamStart);
  const sendStart = source.indexOf('const handleSend = async');
  const noCharacterStart = source.indexOf('if (!hasCharacter)', sendStart);

  assert.notEqual(sendStreamStart, -1, 'missing sendChatStream');
  assert.notEqual(regenerateStart, -1, 'missing sendChatStream end marker');
  assert.notEqual(sendStart, -1, 'missing handleSend');
  assert.notEqual(noCharacterStart, -1, 'missing handleSend end marker');

  const sendStreamBlock = messageActionsHook.slice(sendStreamStart, regenerateStart);
  const sendBlock = source.slice(sendStart, noCharacterStart);
  const streamingHook = readProjectFile('src/hooks/chat/useChatStreaming.ts');
  assert.ok(sendStreamBlock.includes('scheduleStreamingText(streamConversationId, fullText)'), 'stream chunks should be tagged with their conversation');
  assert.match(streamingHook, /if \(currentActiveConvIdRef\.current !== convId\) return;/, 'the streaming hook should guard old callbacks with the current active conversation ref');
  assert.ok(sendStreamBlock.includes('void pollMemoryTask(streamConversationId);'), 'stream should still poll memory extraction tasks');
  assert.ok(sendStreamBlock.includes('await refreshMessagesForConversation(streamConversationId);'), 'stream should refresh its owning conversation when finished');
  assert.ok(sendStreamBlock.includes('touchConversation(streamConversationId)'), 'stream should only touch the current conversation summary');
  assert.ok(!sendStreamBlock.includes('refreshConversationState'), 'stream should not full-refresh conversations/memories');
  // handleSend 只做 UI 前奏，流本体委托给 sendChatStream
  assert.ok(sendBlock.includes("mode: 'new'"), 'handleSend should call sendChatStream in new mode');
  assert.ok(sendBlock.includes('sendChatStream('), 'handleSend should delegate the stream protocol');
  assert.ok(!sendBlock.includes('readChatSseStream'), 'handleSend must not re-implement the SSE protocol');
  assert.ok(!sendBlock.includes('refreshConversationState'), 'send path should not full-refresh conversations/memories');
});

test('architecture contract: useChatStreaming only clears visible streaming state for the finished display owner', () => {
  const hook = readProjectFile('src/hooks/chat/useChatStreaming.ts');

  const finishStart = hook.indexOf('const finishStream = useCallback');
  const returnStart = hook.indexOf('return {', finishStart);
  assert.notEqual(finishStart, -1, 'missing finishStream');
  assert.notEqual(returnStart, -1, 'missing finishStream end marker');

  const finishBlock = hook.slice(finishStart, returnStart);
  assert.match(
    finishBlock,
    /if \(currentActiveConvIdRef\.current === convId\) \{\s*activeStreamConvRef\.current = null;\s*setIsLoading\(false\);\s*setStreamingText\(''\);\s*setStreamingConvId\(null\);\s*\}/,
    'a completed background stream must not clear another conversation stream that currently owns the visible streaming state',
  );
});

test('useChatStreaming mirrors active streams into the ref during begin and finish updates', () => {
  const hook = readProjectFile('src/hooks/chat/useChatStreaming.ts');

  const beginStart = hook.indexOf('const beginStream = useCallback');
  const finishStart = hook.indexOf('const finishStream = useCallback', beginStart);
  const returnStart = hook.indexOf('return {', finishStart);
  assert.notEqual(beginStart, -1, 'missing beginStream');
  assert.notEqual(finishStart, -1, 'missing finishStream');
  assert.notEqual(returnStart, -1, 'missing finishStream end marker');

  const beginBlock = hook.slice(beginStart, finishStart);
  const finishBlock = hook.slice(finishStart, returnStart);

  assert.match(
    beginBlock,
    /activeStreamsRef\.current = next;/,
    'beginStream should synchronously mirror the new active stream set into activeStreamsRef',
  );
  assert.match(
    finishBlock,
    /activeStreamsRef\.current = next;/,
    'finishStream should synchronously mirror removals into activeStreamsRef',
  );
});

test('architecture contract: ChatView delegates synchronous new-conversation send guarding', () => {
  const source = readChatView();
  const sendStart = source.indexOf('const handleSend = async');
  const noCharacterStart = source.indexOf('if (!hasCharacter)', sendStart);
  assert.notEqual(sendStart, -1, 'missing handleSend');
  assert.notEqual(noCharacterStart, -1, 'missing handleSend end marker');

  const sendBlock = source.slice(sendStart, noCharacterStart);
  assert.match(source, /const creatingConversationRef = useRef\(false\);/);
  assert.match(sendBlock, /canBeginChatSend\(activeConvId, creatingConversationRef\.current, activeStreamsRef\.current\)/);
  assert.match(sendBlock, /creatingConversationRef\.current = true;/);
  assert.match(sendBlock, /creatingConversationRef\.current = false;/);
});

test('architecture contract: ChatView delegates existing-conversation guard to the synchronous stream ref', () => {
  const source = readChatView();
  const sendStart = source.indexOf('const handleSend = async');
  const noCharacterStart = source.indexOf('if (!hasCharacter)', sendStart);
  assert.notEqual(sendStart, -1, 'missing handleSend');
  assert.notEqual(noCharacterStart, -1, 'missing handleSend end marker');

  const sendBlock = source.slice(sendStart, noCharacterStart);
  assert.match(sendBlock, /canBeginChatSend\(activeConvId, creatingConversationRef\.current, activeStreamsRef\.current\)/);
  assert.doesNotMatch(
    sendBlock,
    /if \(activeConvId && activeStreams\.has\(activeConvId\)\) return;/,
    'handleSend must not use React state as the duplicate-submit guard because it lags behind beginStream',
  );
});

test('ChatView delegates message actions and the hook owns a dependency-aware stream callback', () => {
  const source = readChatView();
  const hook = readProjectFile('src/hooks/chat/useChatMessageActions.ts');
  const sendStreamStart = hook.indexOf('const sendChatStream = useCallback');
  const regenerateStart = hook.indexOf('const handleRegenerate = useCallback', sendStreamStart);
  assert.notEqual(sendStreamStart, -1, 'missing sendChatStream');
  assert.notEqual(regenerateStart, -1, 'missing sendChatStream end marker');

  const sendStreamBlock = hook.slice(sendStreamStart, regenerateStart);
  assert.match(source, /useChatMessageActions\(/);
  assert.ok(!source.includes('const handleRegenerate = useCallback'));
  assert.ok(!hook.includes('ref-only helper'));
  assert.ok(!hook.includes('eslint-disable-next-line react-hooks/exhaustive-deps'));
  assert.match(
    sendStreamBlock,
    /beginStream\(convId, \{\s*regenerateAssistantId,\s*insertAfterUserMessageId,/,
  );
  assert.match(sendStreamBlock, /showToast,/);
  assert.match(sendStreamBlock, /t,/);
  assert.match(sendStreamBlock, /mode === 'new'/);
  assert.match(sendStreamBlock, /mode === 'regenerate'/);
  assert.match(sendStreamBlock, /mode === 'insert'/);
});

test('useChatStreaming scopes regeneration hidden targets by conversation', () => {
  const hook = readProjectFile('src/hooks/chat/useChatStreaming.ts');

  assert.match(
    hook,
    /const streamingTargetId = activeConvId\s*\?\s*regenerationTargetIdsByConv\[activeConvId\] \?\? null\s*:\s*null;/,
    'the active conversation should derive its visible regeneration target from a per-conversation map',
  );
  assert.match(
    hook,
    /const hiddenMessageId = streamingTargetId;/,
    'ChatMessageList should only receive the active conversation regeneration target',
  );

  const beginStart = hook.indexOf('const beginStream = useCallback');
  const finishStart = hook.indexOf('const finishStream = useCallback', beginStart);
  const returnStart = hook.indexOf('return {', finishStart);
  assert.notEqual(beginStart, -1, 'missing beginStream');
  assert.notEqual(finishStart, -1, 'missing finishStream');
  assert.notEqual(returnStart, -1, 'missing finishStream end marker');

  const beginBlock = hook.slice(beginStart, finishStart);
  const finishBlock = hook.slice(finishStart, returnStart);

  assert.ok(
    beginBlock.includes('const targetId = options?.regenerateAssistantId;') && beginBlock.includes('if (targetId)'),
    'beginStream should narrow the requested regeneration target before storing it',
  );
  assert.ok(
    beginBlock.includes('[convId]: targetId'),
    'starting a regeneration stream should record the target for that conversation',
  );
  assert.ok(
    beginBlock.includes('delete next[convId];'),
    'starting a normal stream should clear only stale regeneration state for the same conversation',
  );
  assert.ok(
    !beginBlock.includes('setHiddenMessageId(null)') && !beginBlock.includes('setStreamingTargetId(null)'),
    'starting a normal stream in another conversation must not globally unhide an active regeneration target',
  );
  assert.ok(
    finishBlock.includes('if (options?.clearRegenerationState)') && finishBlock.includes('delete next[convId];'),
    'finishing a regeneration stream should clear its own hidden target even if it no longer owns visible streaming state',
  );
});

test('ChatView rechecks the active conversation before applying memory task count refreshes', () => {
  const source = readProjectFile('src/hooks/chat/useMemoryTaskPolling.ts');

  const refreshStart = source.indexOf('const refreshCounts = useCallback');
  const pollStart = source.indexOf('const pollMemoryTask = useCallback', refreshStart);
  assert.notEqual(refreshStart, -1, 'missing refreshCounts');
  assert.notEqual(pollStart, -1, 'missing pollMemoryTask');

  const refreshBlock = source.slice(refreshStart, pollStart);
  assert.match(refreshBlock, /fetchMessagesPage\(convId, \{ limit: 1 \}\)/);
  assert.match(refreshBlock, /if \(activeConvIdRef\.current !== convId\) return;/);

  const pollBlock = source.slice(pollStart);
  assert.match(pollBlock, /refreshCounts\(convId\);/);
  assert.match(pollBlock, /scheduleStatusReset\(convId\);/);
});

test('ChatView delegates message paging and cache-aware updates to useMessagePaging', () => {
  const source = readChatView();
  const hook = readProjectFile('src/hooks/chat/useMessagePaging.ts');
  const pagingStart = source.indexOf('useMessagePaging({');
  const pagingEnd = source.indexOf('const { creating, handleNewChat }', pagingStart);
  const pagingCall = source.slice(pagingStart, pagingEnd);

  assert.match(source, /useMessagePaging\(/);
  assert.ok(!source.includes('const [messages, setMessages] = useState<Message[]>([]);'));
  assert.ok(!source.includes('const [hasOlderMessages, setHasOlderMessages] = useState(false);'));
  assert.ok(!source.includes('const messagesRef = useRef<Message[]>(messages);'));

  assert.match(hook, /applyMessagesResponseToState/);
  assert.match(hook, /updateMessagesForConversationState/);
  assert.match(hook, /readCachedMessages/);
  assert.match(hook, /fetchMessagesPage/);
  assert.match(hook, /loadOlderMessages/);
  assert.match(hook, /serverUnextractedCountRef/);
  assert.match(pagingCall, /targetConversationId: conversationId/);
  assert.match(pagingCall, /targetRequestId/);
});

test('ChatView consumes a search target for every real user-driven internal conversation switch', () => {
  const source = readChatView();
  const wrapperStart = source.indexOf('const selectUserConversation = useCallback');
  const wrapperEnd = source.indexOf('const {', wrapperStart);
  const wrapper = source.slice(wrapperStart, wrapperEnd);
  const drawerStart = source.indexOf('<ConversationDrawer');
  const drawerEnd = source.indexOf('/>', drawerStart);
  const drawer = source.slice(drawerStart, drawerEnd);

  assert.match(wrapper, /if \(id === activeConvIdRef\.current\) return;/);
  assert.match(wrapper, /selectActiveConvId\(id\)/);
  assert.match(wrapper, /onSearchTargetConsumed\?\.\(targetRequestId\)/);
  // 新建对话多一步「草稿药丸跟过去」，再交给同一个 wrapper
  const newChatSelect = source.slice(source.indexOf('const selectNewConversation = useCallback'), source.indexOf('= useNewChat('));
  assert.match(source, /selectActiveConvId: selectNewConversation/);
  assert.match(newChatSelect, /selectUserConversation\(id\)/);
  assert.match(source, /selectUserConversation\(next\?\.id \|\| null\)/);
  assert.match(source, /selectUserConversation\(previousActiveConvId\)/);
  assert.match(source, /selectUserConversation\(conversation\.id\)/);
  assert.match(drawer, /onSelect=\{selectUserConversation\}/);
  assert.equal((source.match(/selectActiveConvId\(/g) ?? []).length, 1, 'raw selection is reserved for the wrapper');
  assert.match(source, /activeConvId === conversationId && targetMessageId/);
});

test('ChatView delegates conversation loading and stale request guards to useConversationLoader', () => {
  const source = readChatView();
  const hook = readProjectFile('src/hooks/chat/useConversationLoader.ts');

  assert.match(source, /useConversationLoader\(/);
  assert.ok(!source.includes('const [conversations, setConversations] = useState<Conversation[]>([]);'));
  assert.ok(!source.includes('const [memories, setMemories] = useState<Memory[]>([]);'));
  assert.ok(!source.includes('const loadCharacterStateSeqRef = useRef(0);'));
  assert.ok(!source.includes('const refreshConversationStateSeqRef = useRef(0);'));

  assert.match(hook, /loadCharacterStateSeqRef/);
  assert.match(hook, /refreshConversationStateSeqRef/);
  assert.match(hook, /characterRef/);
  assert.match(hook, /selectActiveConvId/);
  assert.match(hook, /refreshConversationState/);
});
