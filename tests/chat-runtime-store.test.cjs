const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

const {
  IDLE_ACTIVE_CONTEXT,
  IDLE_CHAR_FLAGS,
  IDLE_CONV_RUNTIME,
  createChatRuntimeStore,
} = require(path.resolve(__dirname, '../src/lib/chat-runtime-store.ts'));

function createManualScheduler() {
  let nextId = 1;
  const pending = new Map();
  let cancelled = 0;
  return {
    get pendingCount() { return pending.size; },
    get cancelledCount() { return cancelled; },
    raf(cb) {
      const id = nextId++;
      pending.set(id, cb);
      return id;
    },
    cancelRaf(id) {
      if (pending.delete(id)) cancelled += 1;
    },
    flushAll() {
      const entries = [...pending.entries()];
      pending.clear();
      for (const [, cb] of entries) cb();
    },
  };
}

test('concurrent streams isolate webSearching, usage, text buffers, and AbortControllers per conversation', () => {
  const scheduler = createManualScheduler();
  const store = createChatRuntimeStore(scheduler);

  const streamA = store.beginStream('conv-a');
  const streamB = store.beginStream('conv-b', { regenerateAssistantId: 'msg-b1' });

  store.setWebSearching('conv-a', true, streamA.token);
  store.setWebSearching('conv-b', true, streamB.token);
  store.scheduleStreamingText('conv-a', 'Hello A', streamA.token);
  store.scheduleStreamingText('conv-b', 'Hello B', streamB.token);
  store.setStreamingUsage('conv-a', { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, streamA.token);
  scheduler.flushAll();

  // Finishing conv-b must NOT clear conv-a's webSearching, text, usage, or AbortController
  store.setWebSearching('conv-b', false, streamB.token);
  store.finishStream('conv-b', { clearRegenerationState: true, token: streamB.token });

  const snapA = store.getConvSnapshot('conv-a');
  const snapB = store.getConvSnapshot('conv-b');
  assert.equal(snapA.streaming, true);
  assert.equal(snapA.webSearching, true);
  assert.equal(snapA.streamingText, 'Hello A');
  assert.deepEqual(snapA.streamingUsage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });

  assert.equal(snapB, IDLE_CONV_RUNTIME);
  assert.equal(store.isStreaming('conv-a'), true);
  assert.equal(store.isStreaming('conv-b'), false);
  assert.equal(store.canBeginSend('conv-a', 'char-1'), false);
  assert.equal(store.canBeginSend('conv-b', 'char-1'), true);
  assert.equal(streamA.controller.signal.aborted, false);
});

test('finishStream cancels queued RAF so stale streaming text cannot resurrect after completion', () => {
  const scheduler = createManualScheduler();
  const store = createChatRuntimeStore(scheduler);

  const { token } = store.beginStream('conv-a');
  store.scheduleStreamingText('conv-a', 'final chunk queued in RAF', token);
  assert.equal(scheduler.pendingCount, 1);

  store.finishStream('conv-a', { token });
  assert.equal(scheduler.pendingCount, 0);
  assert.equal(scheduler.cancelledCount, 1);

  // Even if RAF were invoked late, text remains empty
  scheduler.flushAll();
  assert.equal(store.getConvSnapshot('conv-a').streamingText, '');
  assert.equal(store.getConvSnapshot('conv-a').streaming, false);
});

test('快捷回复按对话隔离，下一轮开始即清空，迟到的上一轮结果不会恢复建议', () => {
  const store = createChatRuntimeStore(createManualScheduler());
  const first = store.beginStream('conv-a');
  const replySuggestions = { messageId: 'm1', version: 0, sourceContent: '晚安', items: ['好梦', '明天见', '再聊会儿'] };
  store.finishStream('conv-a', { token: first.token, replySuggestions });
  assert.deepEqual(store.getConvSnapshot('conv-a').replySuggestions, replySuggestions);
  assert.equal(store.getConvSnapshot('conv-b').replySuggestions, null);
  const second = store.beginStream('conv-a');
  assert.equal(store.getConvSnapshot('conv-a').replySuggestions, null);
  store.finishStream('conv-a', { token: first.token, replySuggestions });
  assert.equal(store.getConvSnapshot('conv-a').replySuggestions, null);
  store.finishStream('conv-a', { token: second.token });
  assert.equal(store.getConvSnapshot('conv-a').replySuggestions, null);
});

test('suggestion refresh tracks loading/ready/error status and cancels on conversation switch or new stream', () => {
  const store = createChatRuntimeStore(createManualScheduler());
  store.setActiveContext('char-1', 'conv-a');

  // Inline parse failure records error status and reason
  const s1 = store.beginStream('conv-a');
  store.finishStream('conv-a', {
    token: s1.token,
    replySuggestionStatus: 'error',
    replySuggestionFailureReason: 'missing_marker',
    replySuggestionTargetId: 'm1',
  });
  assert.equal(store.getConvSnapshot('conv-a').replySuggestionStatus, 'error');
  assert.equal(store.getConvSnapshot('conv-a').replySuggestionFailureReason, 'missing_marker');
  assert.equal(store.getConvSnapshot('conv-a').replySuggestionTargetId, 'm1');

  // Refresh transitions to loading and resolves to ready
  const r1 = store.beginSuggestionRefresh('conv-a', 'm1');
  assert.equal(store.getConvSnapshot('conv-a').replySuggestionStatus, 'loading');
  assert.equal(r1.controller.signal.aborted, false);
  const refreshed = { messageId: 'm1', version: 0, sourceContent: '晚安', items: ['好梦', '明天见'] };
  store.finishSuggestionRefresh('conv-a', {
    token: r1.token,
    status: 'ready',
    replySuggestions: refreshed,
    targetMessageId: 'm1',
  });
  assert.equal(store.getConvSnapshot('conv-a').replySuggestionStatus, 'ready');
  assert.deepEqual(store.getConvSnapshot('conv-a').replySuggestions, refreshed);

  // Conversation switch aborts in-flight refresh so stale results never overwrite; previous suggestions stay intact
  const r2 = store.beginSuggestionRefresh('conv-a', 'm1');
  assert.equal(store.getConvSnapshot('conv-a').replySuggestionStatus, 'loading');
  assert.deepEqual(store.getConvSnapshot('conv-a').replySuggestions, refreshed, '刷新 loading 期间必须保留原三条建议');
  store.setActiveContext('char-1', 'conv-b');
  assert.equal(r2.controller.signal.aborted, true);
  assert.equal(store.getConvSnapshot('conv-a').replySuggestionStatus, 'ready');
  assert.deepEqual(store.getConvSnapshot('conv-a').replySuggestions, refreshed);
  store.finishSuggestionRefresh('conv-a', {
    token: r2.token,
    status: 'ready',
    replySuggestions: { ...refreshed, items: ['迟到替换'] },
    targetMessageId: 'm1',
  });
  assert.deepEqual(store.getConvSnapshot('conv-a').replySuggestions, refreshed, '被取消的刷新迟到结果不得覆盖');

  // Starting a new chat stream aborts in-flight refresh and ignores stale completion
  store.setActiveContext('char-1', 'conv-a');
  const r3 = store.beginSuggestionRefresh('conv-a', 'm1');
  const s2 = store.beginStream('conv-a');
  assert.equal(r3.controller.signal.aborted, true);
  assert.equal(store.getConvSnapshot('conv-a').replySuggestionStatus, 'idle', '新一轮聊天开始后旧建议按原逻辑清空');
  store.finishSuggestionRefresh('conv-a', {
    token: r3.token,
    status: 'ready',
    replySuggestions: refreshed,
    targetMessageId: 'm1',
  });
  assert.equal(store.getConvSnapshot('conv-a').replySuggestions, null);
  store.finishStream('conv-a', { token: s2.token });

  // Refresh failure keeps the original three suggestions and surfaces error reason
  const s3 = store.beginStream('conv-a');
  store.finishStream('conv-a', { token: s3.token, replySuggestions: refreshed });
  const r5 = store.beginSuggestionRefresh('conv-a', 'm1');
  store.finishSuggestionRefresh('conv-a', {
    token: r5.token,
    status: 'error',
    failureReason: 'request_failed',
    targetMessageId: 'm1',
  });
  assert.deepEqual(store.getConvSnapshot('conv-a').replySuggestions, refreshed, '刷新失败后必须保留原三条建议');
  assert.equal(store.getConvSnapshot('conv-a').replySuggestionStatus, 'error');
  assert.equal(store.getConvSnapshot('conv-a').replySuggestionFailureReason, 'request_failed');
});

test('stale token from a previous stream cannot mutate or finish a newer stream on the same conversation', () => {
  const scheduler = createManualScheduler();
  const store = createChatRuntimeStore(scheduler);

  const first = store.beginStream('conv-a');
  store.finishStream('conv-a', { token: first.token });

  const second = store.beginStream('conv-a');
  store.scheduleStreamingText('conv-a', 'new text', second.token);
  store.setWebSearching('conv-a', true, second.token);
  scheduler.flushAll();

  // Late calls from first stream are ignored
  store.scheduleStreamingText('conv-a', 'stale text', first.token);
  store.setWebSearching('conv-a', false, first.token);
  store.finishStream('conv-a', { clearRegenerationState: true, token: first.token });
  scheduler.flushAll();

  const snap = store.getConvSnapshot('conv-a');
  assert.equal(snap.streaming, true);
  assert.equal(snap.streamToken, second.token);
  assert.equal(snap.streamingText, 'new text');
  assert.equal(snap.webSearching, true);
});

test('abortStream distinguishes user stop from conversation deletion and clears runtime immediately on delete', () => {
  const scheduler = createManualScheduler();
  const store = createChatRuntimeStore(scheduler);

  // User stop: aborts controller, preserves abortReason='user' for post-abort refresh
  const userStop = store.beginStream('conv-u');
  store.scheduleStreamingText('conv-u', 'partial', userStop.token);
  scheduler.flushAll();
  assert.equal(store.abortStream('conv-u', 'user'), true);
  assert.equal(userStop.controller.signal.aborted, true);
  assert.equal(store.getAbortReason('conv-u', userStop.token), 'user');
  assert.equal(store.isStreaming('conv-u'), true);
  store.finishStream('conv-u', { token: userStop.token });
  assert.equal(store.getAbortReason('conv-u', userStop.token), null);

  // Deleted conversation: immediately clears runtime + cancels RAF + marks abortReason='deleted'
  const deleted = store.beginStream('conv-d', { regenerateAssistantId: 'a1' });
  store.scheduleStreamingText('conv-d', 'ghost text', deleted.token);
  assert.equal(store.abortStream('conv-d', 'deleted'), true);
  assert.equal(deleted.controller.signal.aborted, true);
  assert.equal(store.getAbortReason('conv-d', deleted.token), 'deleted');
  assert.equal(store.isStreaming('conv-d'), false);
  assert.equal(store.getConvSnapshot('conv-d'), IDLE_CONV_RUNTIME);
  assert.equal(scheduler.pendingCount, 0);

  // Aborting a non-streaming conversation is a safe no-op and never touches other streams
  const other = store.beginStream('conv-other');
  assert.equal(store.abortStream('conv-missing', 'user'), false);
  assert.equal(other.controller.signal.aborted, false);
});

test('snapshots maintain referential stability for useSyncExternalStore and scope flags per character/conversation', () => {
  const scheduler = createManualScheduler();
  const store = createChatRuntimeStore(scheduler);

  assert.equal(store.getActiveContext(), IDLE_ACTIVE_CONTEXT);
  assert.equal(store.getServerActiveContext(), IDLE_ACTIVE_CONTEXT);
  assert.equal(store.getConvSnapshot(null), IDLE_CONV_RUNTIME);
  assert.equal(store.getCharFlags(null), IDLE_CHAR_FLAGS);

  let activeCalls = 0;
  const unsubActive = store.subscribeActive(() => { activeCalls += 1; });
  store.setActiveContext('char-1', 'conv-1');
  const ctx1 = store.getActiveContext();
  store.setActiveContext('char-1', 'conv-1'); // no-op
  assert.equal(store.getActiveContext(), ctx1);
  assert.equal(activeCalls, 1);

  // Character creating lock only blocks sends when convId is null on that same character
  store.setCharFlag('char-1', 'creating', true);
  assert.equal(store.canBeginSend(null, 'char-1'), false);
  assert.equal(store.canBeginSend(null, 'char-2'), true);
  assert.equal(store.canBeginSend('conv-1', 'char-1'), true);

  // Per-conv loadingOlder / seedingGreeting / summarizing do not bleed across conversations
  store.setConvFlag('conv-1', 'loadingOlder', true);
  store.setConvFlag('conv-1', 'seedingGreeting', true);
  assert.equal(store.getConvSnapshot('conv-1').loadingOlder, true);
  assert.equal(store.getConvSnapshot('conv-1').seedingGreeting, true);
  assert.equal(store.getConvSnapshot('conv-2').loadingOlder, false);
  assert.equal(store.getConvSnapshot('conv-2').seedingGreeting, false);

  store.beginStream('conv-1');
  store.beginStream('conv-2');
  store.clearConversationRuntime('conv-1');
  assert.equal(store.canBeginSend('conv-1', 'char-1'), true);
  assert.equal(store.canBeginSend('conv-2', 'char-1'), false);
  unsubActive();
  store.reset();
  assert.equal(store.canBeginSend('conv-2', 'char-1'), true);
  assert.equal(store.getActiveContext(), IDLE_ACTIVE_CONTEXT);
  assert.equal(store.getConvSnapshot('conv-1'), IDLE_CONV_RUNTIME);
  assert.equal(store.getCharFlags('char-1'), IDLE_CHAR_FLAGS);
});

test('streamingText flushes notify dedicated text subscribers without waking coarse conv subscribers', () => {
  const scheduler = createManualScheduler();
  const store = createChatRuntimeStore(scheduler);

  assert.equal(store.getStreamingText(null), '');
  assert.equal(store.getStreamingText('conv-a'), '');
  assert.equal(store.getServerStreamingText(), '');

  let coarseCalls = 0;
  let textCalls = 0;
  let otherTextCalls = 0;
  const unsubConv = store.subscribeConv('conv-a', () => { coarseCalls += 1; });
  const unsubText = store.subscribeStreamingText('conv-a', () => { textCalls += 1; });
  const unsubOther = store.subscribeStreamingText('conv-b', () => { otherTextCalls += 1; });

  const { token } = store.beginStream('conv-a');
  assert.equal(coarseCalls, 1);
  assert.equal(textCalls, 0);

  for (let i = 1; i <= 30; i += 1) {
    store.scheduleStreamingText('conv-a', `chunk-${i}`, token);
    scheduler.flushAll();
  }

  assert.equal(coarseCalls, 1, 'streamingText frame flushes must not notify coarse conv subscribers');
  assert.equal(textCalls, 30, 'every changed streamingText frame must notify text subscribers');
  assert.equal(otherTextCalls, 0, 'text notifications must remain isolated per conversation');
  assert.equal(store.getStreamingText('conv-a'), 'chunk-30');
  assert.equal(store.getConvSnapshot('conv-a').streamingText, 'chunk-30');

  // Lifecycle transitions still notify coarse subscribers and do not spuriously notify text subscribers
  store.setWebSearching('conv-a', true, token);
  store.setStreamingUsage('conv-a', { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }, token);
  assert.equal(coarseCalls, 3);
  assert.equal(textCalls, 30);

  // Finishing stream notifies coarse subscribers AND notifies text subscribers as text resets to ''
  store.finishStream('conv-a', { token });
  assert.equal(coarseCalls, 4);
  assert.equal(textCalls, 31);
  assert.equal(store.getStreamingText('conv-a'), '');

  // clearConversationRuntime and reset also notify text subscribers when clearing non-empty text
  const s2 = store.beginStream('conv-a');
  store.scheduleStreamingText('conv-a', 'partial', s2.token);
  scheduler.flushAll();
  const textCallsBeforeClear = textCalls;
  store.clearConversationRuntime('conv-a');
  assert.equal(textCalls, textCallsBeforeClear + 1);
  assert.equal(store.getStreamingText('conv-a'), '');

  const s3 = store.beginStream('conv-a');
  store.scheduleStreamingText('conv-a', 'partial-2', s3.token);
  scheduler.flushAll();
  const textCallsBeforeReset = textCalls;
  store.reset();
  assert.equal(textCalls, textCallsBeforeReset + 1);
  assert.equal(store.getStreamingText('conv-a'), '');

  unsubConv();
  unsubText();
  unsubOther();
});
