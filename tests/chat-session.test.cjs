const test = require('node:test');
const assert = require('node:assert/strict');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader({ jsx: true });
require.extensions['.tsx'] = require.extensions['.ts'];
const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
const { act, cleanup, renderHook, waitFor } = require('@testing-library/react');
const { useChatSession } = require('../src/hooks/chat/useChatSession.ts');
const { chatRuntimeStore, cachedMessages, resetChat } = require('./helpers/chat-session-fixture.cjs');

test.afterEach(() => {
  cleanup();
  resetChat();
});
test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
});

// 只模拟网络和 DOM 定位，使用真实的分页、滚动控制器和运行时订阅。
const character = { id: 'char', name: 'Alice' };
function mockConversationPages(t, messages) {
  t.mock.method(global, 'fetch', async input => {
    const { pathname, searchParams } = new URL(input, document.baseURI);
    if (pathname === '/api/memories') return Response.json({ count: 0, tokenEstimate: 0 });
    if (pathname === '/api/conversations') {
      return Response.json(['a', 'b'].map(id => ({ id, character_id: character.id, title: id })));
    }
    assert.equal(pathname, '/api/messages');
    return messages(searchParams.get('conversation_id'), searchParams);
  });
}

test('搜索页加载后定位到图片，手动切换对话时清除定位和正文高亮', async t => {
  const target = document.createElement('div');
  target.id = 'msg-hit';
  const image = document.createElement('div');
  image.id = 'msg-hit-img-photo';
  image.scrollIntoView = t.mock.fn();
  target.append(image);
  document.body.append(target);
  t.after(() => target.remove());

  mockConversationPages(t, (id, params) => Response.json(
    id === 'a' && params.get('around_message_id') === 'hit'
      ? [{ id: 'hit', seq: 5, content: 'match' }]
      : [{ id: 'other', seq: 1 }],
  ));
  const ranges = [{ start: 0, end: 5, text: 'match' }];
  const consumed = [];
  const { result } = renderHook(() => useChatSession({
    character, conversationId: 'a', targetRequestId: 7, targetMessageId: 'hit',
    targetImageId: 'photo', searchHighlightRanges: ranges,
    onSearchTargetConsumed: id => consumed.push(id),
  }));
  await waitFor(() => assert.ok(image.scrollIntoView.mock.callCount()));
  assert.deepEqual(image.scrollIntoView.mock.calls[0].arguments, [{ behavior: 'instant', block: 'center' }]);
  assert.equal(result.current.messageList.scroll.highlightedId, 'hit');
  assert.deepEqual(result.current.messageList.scroll.searchHighlight, { messageId: 'hit', ranges });

  await act(async () => result.current.navigation.onSelect('b'));
  assert.deepEqual(consumed, [7]);
  assert.equal(result.current.messageList.visibleMessages[0].id, 'other');
  assert.equal(result.current.messageList.scroll.searchHighlight, null);
  assert.equal(result.current.messageList.scroll.highlightedId, null);
  assert.equal(result.current.messageList.scroll.activeScrollTargetId, null);
});

test('旧页和后台回复只更新原会话，切换后按当前对话和角色显示忙碌状态', async t => {
  let finishPage;
  let requests = 0;
  mockConversationPages(t, (id, params) => {
    if (params.get('before_seq') === '2') {
      requests++;
      return new Promise(resolve => { finishPage = resolve; });
    }
    return Response.json({ messages: [{ id, seq: 2 }], oldestSeq: 2, hasMore: true });
  });
  const { result } = renderHook(() => useChatSession({ character, conversationId: 'a' }));
  await waitFor(() => assert.equal(result.current.activeConversation?.id, 'a'));
  assert.equal(result.current.messageList.history.loadingThread, false);
  act(() => {
    chatRuntimeStore.setCharFlag('char', 'duplicating', true);
    chatRuntimeStore.setConvFlag('a', 'summarizing', true);
    result.current.messageList.history.onLoadOlder();
    result.current.messageList.history.onLoadOlder();
  });
  assert.equal(requests, 1);
  assert.equal(result.current.messageList.history.loadingOlderMessages, true);
  assert.equal(result.current.status.summarizing, true);

  await act(async () => result.current.navigation.onSelect('b'));
  assert.equal(result.current.messageList.history.loadingOlderMessages, false);
  assert.equal(result.current.status.summarizing, false);
  assert.equal(result.current.status.duplicating, true);
  const current = result.current;
  act(() => { chatRuntimeStore.beginStream('a'); });
  assert.equal(result.current, current, '其他对话开始回复时无需重绘当前会话');
  await act(async () => {
    finishPage(Response.json({ messages: [{ id: 'old', seq: 1 }], oldestSeq: 1, hasMore: false }));
  });
  assert.deepEqual(cachedMessages('a').map(m => m.id), ['old', 'a']);
  assert.deepEqual(result.current.messageList.visibleMessages.map(m => m.id), ['b']);
  assert.equal(result.current.messageList.streaming.isStreamingHere, false);
  await act(async () => result.current.navigation.onSelect('a'));
  assert.equal(result.current.messageList.streaming.isStreamingHere, true);
  assert.equal(result.current.messageList.history.loadingOlderMessages, false);
  assert.equal(result.current.status.summarizing, true);
});
