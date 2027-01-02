const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const React = require('react');
const ts = require('typescript');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

// 行为药丸前端（规格 .claude/specs/behavior-pill）：store、请求收尾、输入框、面板、ChatView 接线。
// DOM 断言一律比较布尔值或字符串：assert.equal 直接比较节点失败时会吃掉几十 GB 内存。
const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 1 });
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 1 });

const { act, cleanup, fireEvent, render, renderHook, waitFor, within } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;
const originalFetch = global.fetch;
const originalConsoleError = console.error;

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

function loadTypeScript(module, filename) {
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
}

require.extensions['.ts'] = loadTypeScript;
require.extensions['.tsx'] = loadTypeScript;

const noop = () => {};
const zh = require(path.join(root, 'src/lib/i18n.ts')).default.zh;
// t / showToast 必须是稳定引用：ChatView 的设置加载 effect 依赖它们
const translate = key => zh[key] ?? key;
const translation = { t: translate, setLang: noop };
const toasts = [];
const showToast = (text, type) => toasts.push([text, type]);
let latestInput = null;
let latestPanel = null;
let latestHeader = null;
let latestModals = null;

const nullComponent = { __esModule: true, default: () => null };
// 滚动控制器替身：nearBottom 由用例设置，scrolls 记录滚到底部的调用
const scrollState = { nearBottom: () => true, scrolls: [] };
const scrollController = {
  highlightedId: null,
  activeScrollTargetId: null,
  messagesEndRef: { current: null },
  topSentinelRef: { current: null },
  scrollContainerRef: { current: null },
  markSkipNextScroll: noop,
  requestScrollToBottom: noop,
  markTargetForScroll: noop,
  markScrollToBottomOnLoad: noop,
  isMessageListNearBottom: () => scrollState.nearBottom(),
  scrollToBottom: behavior => scrollState.scrolls.push([behavior, latestInput?.armedPill?.id ?? null]),
};

const mocks = {
  '@/lib/i18n-context': { useTranslation: () => translation },
  '@/components/ui/icons': new Proxy({}, { get: () => () => React.createElement('span', { 'aria-hidden': 'true' }) }),
  '@/components/ui/Toast': { useToast: () => ({ showToast }) },
  '@/lib/token-counter-client': { estimateClientTokens: () => 1 },
  '@/lib/character-image-list-cache': { loadCharacterImageList: async () => [] },
  '@/lib/image-blob-cache': { forgetImageBlobs: async () => {} },
  '@/hooks/chat/useChatScrollController': { useChatScrollController: () => scrollController },
  '@/hooks/chat/useChatImageGeneration': {
    useChatImageGeneration: () => ({
      handleGenerateImage: noop,
      generatingImageMessageIds: new Set(),
      maybeAutoGenerateImageFromMessages: noop,
      handleDeleteImage: noop,
      handleEditImagePrompt: noop,
      handleSetPrimaryImage: noop,
      abortImageRequestsForConversation: noop,
    }),
  },
  'next/dynamic': {
    __esModule: true,
    default: loader => (String(loader).includes('BehaviorPillModal')
      ? props => { latestPanel = props; return null; }
      : () => null),
  },
  './ImageManagerModal': nullComponent,
  './MessageBubble': nullComponent,
  './ChatToolbar': nullComponent,
  './ConversationListPanels': { ConversationDrawer: () => null },
  './ChatHeader': { __esModule: true, default: props => { latestHeader = props; return null; } },
  './ChatInput': { __esModule: true, default: props => { latestInput = props; return null; } },
  './ChatMessageList': nullComponent,
  './ChatModals': {
    __esModule: true,
    default: props => { latestModals = props; return React.createElement(React.Fragment, null, props.children); },
  },
};

// ChatView 运行期还会懒加载，替身在整个文件期间保持安装；被测组件都按绝对路径 require，不会命中相对路径替身
Module._load = function loadWithMocks(request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
  return originalLoad.call(this, request, parent, isMain);
};

const store = require(path.join(root, 'src/hooks/chat/useBehaviorPill.ts'));
const { useChatMessageActions } = require(path.join(root, 'src/hooks/chat/useChatMessageActions.ts'));
const ChatInput = require(path.join(root, 'src/components/chat/ChatInput.tsx')).default;
const ChatView = require(path.join(root, 'src/components/chat/ChatView.tsx')).default;

/** 面板模块带模块级写队列，每个用例重新加载，互不影响。 */
function loadPanel() {
  const file = path.join(root, 'src/components/chat/BehaviorPillModal.tsx');
  delete require.cache[require.resolve(file)];
  return require(file).default;
}

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { 'Content-Type': 'application/json' },
});
const sse = text => new Response(new TextEncoder().encode(text), { status: 200 });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const settle = () => act(async () => { await pause(10); });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const pill = (id, name = `药丸${id}`, content = `${id} 的内容`) => ({ id, name, content });
let keySeq = 0;
/** 每个用例用新的 key，store 是模块级的。 */
const freshKey = () => `conv-${++keySeq}`;
const armedId = key => store.getBehaviorPillState(key).armed?.id ?? null;
const lastUsedId = key => store.getBehaviorPillState(key).lastUsed?.id ?? null;

test.beforeEach(() => {
  toasts.length = 0;
  latestInput = null;
  latestPanel = null;
  latestHeader = null;
  latestModals = null;
  scrollState.nearBottom = () => true;
  scrollState.scrolls = [];
  scrollController.activeScrollTargetId = null;
});
test.afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
  console.error = originalConsoleError;
  require(path.join(root, 'src/lib/chat-runtime-store.ts')).chatRuntimeStore.reset();
});
test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
});

// ── store ────────────────────────────────────────────────────────────────

test('store：按对话隔离，一次只挂一颗，切走再切回还在（AC-ARM-01/02/05）', () => {
  const [a, b] = [freshKey(), freshKey()];
  store.armPill(a, pill('1'));
  const { result, rerender } = renderHook(({ key }) => store.useBehaviorPill(key), { initialProps: { key: a } });
  assert.equal(result.current.armed.id, '1');

  rerender({ key: b });
  assert.equal(result.current.armed === null, true, '另一段对话不受影响');
  rerender({ key: a });
  assert.equal(result.current.armed.id, '1', '切回来还在');

  act(() => store.armPill(a, pill('2')));
  assert.equal(result.current.armed.id, '2', '再挂一颗是替换');
  act(() => store.armPill(a, null));
  assert.equal(result.current.armed === null, true);
  assert.equal(lastUsedId(a), null, '主动取下不算用过');
});

test('store：草稿位的药丸搬到新对话；没挂时搬运不产生任何变化（AC-ARM-02）', () => {
  const draft = store.behaviorPillKey(null, `char-${freshKey()}`);
  const [created, other] = [freshKey(), freshKey()];
  assert.equal(draft.startsWith('draft:'), true);
  assert.equal(store.behaviorPillKey('conv-x', 'char'), 'conv-x');

  store.armPill(other, pill('keep'));
  store.moveArmedPill(draft, other);
  assert.equal(armedId(other), 'keep', '空草稿不能把对方挂着的冲掉');

  store.armPill(draft, pill('1'));
  store.moveArmedPill(draft, created);
  assert.equal(armedId(draft), null);
  assert.equal(armedId(created), '1');
});

test('store：取用后清空并记为上次用的；没挂时取用不动上次用的（AC-ARM-03/04）', () => {
  const key = freshKey();
  assert.equal(store.takeArmedPill(key), null);
  store.armPill(key, pill('1'));
  assert.equal(store.takeArmedPill(key).id, '1');
  assert.equal(armedId(key), null);
  assert.equal(lastUsedId(key), '1');
  assert.equal(store.takeArmedPill(key), null, '同一颗不能取两次');
  assert.equal(lastUsedId(key), '1');
});

test('store：挂回不覆盖期间新挂的那颗（AC-ARM-03）', () => {
  const key = freshKey();
  store.armPill(key, pill('1'));
  const taken = store.takeArmedPill(key);
  store.armPill(key, pill('2'));
  store.restoreArmedPill(key, taken);
  assert.equal(armedId(key), '2');
  store.armPill(key, null);
  store.restoreArmedPill(key, taken);
  assert.equal(armedId(key), '1');
});

test('store：没有变化时快照引用稳定，别的对话变化也不触发重渲染', () => {
  const [key, other] = [freshKey(), freshKey()];
  assert.equal(store.getBehaviorPillState(key) === store.getBehaviorPillState(key), true, '空状态也要同一引用');
  let renders = 0;
  renderHook(() => { renders += 1; return store.useBehaviorPill(key); });
  const before = renders;
  act(() => store.armPill(other, pill('x')));
  assert.equal(renders, before);

  act(() => store.armPill(key, pill('1')));
  assert.equal(renders, before + 1);
  assert.equal(store.getBehaviorPillState(key) === store.getBehaviorPillState(key), true);
});

test('store：名称留空时用内容开头代替（AC-BOX-01）', () => {
  assert.equal(store.behaviorPillLabel(pill('1', ' 名字 ', '内容')), '名字');
  assert.equal(store.behaviorPillLabel(pill('1', '  ', '  只听我说\n别给建议 ')), '只听我说 别给建议');
  const long = store.behaviorPillLabel(pill('1', '', '喵'.repeat(100)));
  assert.equal(long, `${'喵'.repeat(24)}…`);
});

// ── sendChatStream ───────────────────────────────────────────────────────

const OK_STREAM = 'event: chunk\ndata: {"text":"hi"}\n\n';

function renderActions(convId, overrides = {}) {
  const { result } = renderHook(() => useChatMessageActions({
    activeConvIdRef: { current: convId },
    activeStreamsRef: { current: new Set() },
    messagesRef: { current: [] },
    beginStream: () => new AbortController(),
    finishStream: noop,
    scheduleStreamingText: noop,
    setStreamingUsage: noop,
    setWebSearchingConvId: noop,
    pollMemoryTask: async () => {},
    refreshMessagesForConversation: async () => ({ messages: [], hasMore: false, oldestSeq: null }),
    refreshMessageCountsForConversation: async () => {},
    touchConversation: noop,
    updateMessagesForConversation: noop,
    markSkipNextScroll: noop,
    showToast,
    t: translate,
    maybeAutoGenerateImageFromMessages: noop,
    ...overrides,
  }));
  return result;
}

const MODES = [
  { mode: 'new' },
  { mode: 'regenerate', regenerateAssistantId: 'a1' },
  { mode: 'insert', insertAfterUserMessageId: 'u1' },
];
const send = (result, convId, opts = MODES[0]) => act(async () => {
  await result.current.sendChatStream({ convId, content: '你好', ...opts });
});

for (const opts of MODES) {
  test(`请求（${opts.mode}）：带上药丸内容，发出时就已取下；下一条没挂就没有这个字段（AC-REQUEST-01、AC-ARM-03、AC-TRACE-02）`, async () => {
    const key = freshKey();
    const bodies = [];
    const armedDuringRequest = [];
    global.fetch = async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      armedDuringRequest.push(armedId(key));
      return sse(OK_STREAM);
    };
    const result = renderActions(key);
    store.armPill(key, pill('1', '名字不外发', '只听我说'));
    await send(result, key, opts);
    await send(result, key, opts);

    assert.equal(bodies[0].behavior_pill, '只听我说');
    assert.equal(JSON.stringify(bodies[0]).includes('名字不外发'), false, '只传内容');
    assert.equal(Object.hasOwn(bodies[1], 'behavior_pill'), false);
    assert.deepEqual(armedDuringRequest, [null, null]);
    assert.equal(armedId(key), null);
    assert.equal(lastUsedId(key), '1');
  });
}

test('请求：别的对话挂着的药丸不会被带上（AC-ARM-02）', async () => {
  const [key, other] = [freshKey(), freshKey()];
  const bodies = [];
  global.fetch = async (_url, init) => { bodies.push(JSON.parse(init.body)); return sse(OK_STREAM); };
  store.armPill(other, pill('1'));
  await send(renderActions(key), key);
  assert.equal(Object.hasOwn(bodies[0], 'behavior_pill'), false);
  assert.equal(armedId(other), '1');
});

const FAILURES = {
  'HTTP 失败': async () => json({ error: 'boom' }, 500),
  '网络失败': async () => { throw new TypeError('network down'); },
  '流中途报错': async () => sse(`${OK_STREAM}event: error\ndata: {"message":"upstream"}\n\n`),
};

for (const [name, respond] of Object.entries(FAILURES)) {
  test(`失败收尾（${name}）：药丸挂回去（AC-ARM-03）`, async () => {
    const key = freshKey();
    global.fetch = respond;
    store.armPill(key, pill('1'));
    await send(renderActions(key), key);
    assert.equal(armedId(key), '1');
    assert.equal(toasts.length, 1);
  });

  test(`失败收尾（${name}）：期间挂了另一颗就不覆盖（AC-ARM-03）`, async () => {
    const key = freshKey();
    global.fetch = async () => {
      store.armPill(key, pill('2'));
      return respond();
    };
    store.armPill(key, pill('1'));
    await send(renderActions(key), key);
    assert.equal(armedId(key), '2');
    assert.equal(lastUsedId(key), '1', '没覆盖的那颗仍能从「上次用的」找回');
  });
}

test('失败收尾：在重拉消息列表之前就挂回，重拉本身失败也不影响（AC-ARM-03）', async () => {
  const key = freshKey();
  let armedAtRefresh;
  global.fetch = FAILURES['网络失败'];
  store.armPill(key, pill('1'));
  await send(renderActions(key, {
    refreshMessagesForConversation: async () => { armedAtRefresh = armedId(key); throw new Error('refresh failed'); },
  }), key);
  assert.equal(armedAtRefresh, '1');
  assert.equal(armedId(key), '1');
});

test('主动停止：视为已用完，不挂回（AC-ARM-03）', async () => {
  for (const abortAt of ['fetch', 'stream']) {
    const key = freshKey();
    const controller = new AbortController();
    global.fetch = async () => {
      if (abortAt === 'fetch') throw new DOMException('aborted', 'AbortError');
      return new Response(new ReadableStream({
        start(stream) {
          stream.enqueue(new TextEncoder().encode(OK_STREAM));
          stream.error(new DOMException('aborted', 'AbortError'));
        },
      }), { status: 200 });
    };
    store.armPill(key, pill('1'));
    await send(renderActions(key, { beginStream: () => controller }), key);
    assert.equal(armedId(key), null, abortAt);
    assert.equal(lastUsedId(key), '1', abortAt);
  }
  assert.deepEqual(toasts, []);
});

test('回复已生成、只是刷新列表失败：药丸算用掉，不挂回（AC-ARM-03）', async () => {
  const key = freshKey();
  global.fetch = async () => sse(OK_STREAM);
  store.armPill(key, pill('1'));
  await send(renderActions(key, {
    refreshMessagesForConversation: async () => { throw new Error('refresh failed'); },
  }), key);
  assert.equal(toasts.length, 1, '刷新失败照常提示');
  assert.equal(armedId(key), null);
  assert.equal(lastUsedId(key), '1');
});

test('生成中为下一条挂的药丸，不影响这一条，也不被这一条的收尾清掉（AC-ARM-06）', async () => {
  const key = freshKey();
  const bodies = [];
  const gate = deferred();
  global.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    await gate.promise;
    return sse(OK_STREAM);
  };
  const result = renderActions(key);
  let sending;
  await act(async () => {
    sending = result.current.sendChatStream({ mode: 'new', convId: key, content: '你好' });
    await pause(0);
  });
  store.armPill(key, pill('next', '', '下一条用'));
  await act(async () => { gate.resolve(); await sending; });

  assert.equal(Object.hasOwn(bodies[0], 'behavior_pill'), false);
  assert.equal(armedId(key), 'next');
  await send(result, key);
  assert.equal(bodies[1].behavior_pill, '下一条用');
});

// ── ChatInput ────────────────────────────────────────────────────────────

function renderInput(props = {}) {
  const calls = { open: 0, remove: 0 };
  const view = render(React.createElement(ChatInput, {
    onSend: noop,
    onStop: noop,
    disabled: false,
    currentModel: 'model-a',
    onModelChange: noop,
    modelList: ['model-a'],
    ...props,
  }));
  return { view, calls };
}

const pillProps = calls => ({
  onOpenPills: () => { calls.open += 1; },
  onRemovePill: () => { calls.remove += 1; },
});

test('ChatInput：不传药丸 props 就没有入口和小胶囊', () => {
  const { view } = renderInput();
  assert.equal(view.queryAllByRole('button', { name: /行为药丸|取下/ }).length, 0);
});

test('ChatInput：入口与附件 / 联网收在底行左侧同一排，打字区独立全宽，发送键落右下角（AC-UI-01/02）', () => {
  const calls = { open: 0, remove: 0 };
  const { view } = renderInput({ ...pillProps(calls), armedPill: null, onWebSearchChange: noop });
  const attach = view.getByRole('button', { name: zh['input.attachFileLabel'] });
  const web = view.getByRole('button', { name: zh['input.webSearch'] });
  const entry = view.getByRole('button', { name: '行为药丸' });
  const modelButton = view.getByRole('button', { name: 'model-a' });
  const send = view.getByRole('button', { name: zh['input.send'] });
  const textbox = view.getByRole('textbox');

  const actionGroup = entry.parentElement;
  const composer = actionGroup.parentElement;
  const modelGroup = modelButton.parentElement.parentElement;

  // 第一行是独立全宽打字区；第二行左列收纳附件 / 联网 / 药丸三枚图标
  assert.equal(textbox.parentElement.classList.contains('col-span-3'), true);
  assert.equal(actionGroup.classList.contains('row-start-2'), true);
  assert.equal(actionGroup.classList.contains('col-start-1'), true);
  assert.equal(attach.parentElement === actionGroup, true);
  assert.equal(web.parentElement === actionGroup, true);
  assert.equal(actionGroup.contains(textbox), false);
  // 中列承载模型与思考强度（允许截断收缩），右列放置发送键且同处底行
  assert.equal(modelGroup.classList.contains('row-start-2'), true);
  assert.equal(modelGroup.classList.contains('min-w-0'), true);
  assert.equal(modelButton.parentElement.classList.contains('min-w-0'), true);
  assert.equal(modelButton.parentElement.classList.contains('md:relative'), true);
  assert.equal(composer.classList.contains('relative'), true);
  assert.equal(send.classList.contains('row-start-2'), true);
  assert.equal(send.classList.contains('col-start-3'), true);
  assert.equal(entry.getAttribute('aria-haspopup'), 'dialog');

  // 底行图标与发送圆钮同高（手机 36px、桌面 40px），不会挤出或拉成椭圆
  for (const btn of [attach, web, entry]) {
    for (const name of ['h-9', 'w-9', 'md:h-10', 'md:w-10', 'shrink-0']) {
      assert.equal(btn.classList.contains(name), true, name);
    }
  }
  for (const name of ['h-9', 'min-h-9', 'w-9', 'md:h-10', 'md:min-h-10', 'shrink-0']) {
    assert.equal(send.classList.contains(name), true, name);
  }
  assert.equal(view.queryAllByRole('button', { name: /取下/ }).length, 0, '没挂就没有小胶囊');
  fireEvent.click(entry);
  assert.deepEqual(calls, { open: 1, remove: 0 });
});

test('ChatInput：无论是否启用联网，附件与药丸入口始终同排同尺寸（AC-UI-01）', () => {
  for (const web of [noop, undefined]) {
    const { view } = renderInput({ ...pillProps({}), onWebSearchChange: web });
    const attach = view.getByRole('button', { name: zh['input.attachFileLabel'] });
    const entry = view.getByRole('button', { name: '行为药丸' });
    assert.equal(attach.parentElement === entry.parentElement, true);
    for (const name of ['h-9', 'w-9', 'md:h-10', 'md:w-10']) {
      assert.equal(attach.classList.contains(name), true, name);
      assert.equal(entry.classList.contains(name), true, name);
    }
    view.unmount();
  }
});

for (const generating of [false, true]) {
  test(`ChatInput：挂上后显示名称、入口变激活色，可打开面板也可取下（${generating ? '生成中' : '空闲'}）（AC-ARM-01/06、AC-UI-02）`, () => {
    const calls = { open: 0, remove: 0 };
    const { view } = renderInput({
      ...pillProps(calls),
      armedPill: pill('1', '只听', '别给建议'),
      onWebSearchChange: noop,
      webSearchEnabled: true,
      disabled: generating,
      isGenerating: generating,
    });
    assert.equal(Boolean(view.getByText('只听')), true);
    const entry = view.getByRole('button', { name: '行为药丸：已挂上「只听」' });
    const web = view.getByRole('button', { name: zh['input.webSearch'] });
    for (const name of ['bg-accent/12', 'text-accent-dark']) {
      assert.equal(entry.classList.contains(name), true, name);
      assert.equal(web.classList.contains(name), true, '与联网按钮同一套激活色');
    }
    const remove = view.getByRole('button', { name: '取下「只听」' });
    assert.equal(entry.disabled, false);
    assert.equal(remove.disabled, false);
    fireEvent.click(entry);
    fireEvent.click(remove);
    assert.deepEqual(calls, { open: 1, remove: 1 });
  });
}

test('ChatInput：没起名的药丸用内容开头显示；键盘取下后焦点落到入口按钮（AC-BOX-01、AC-UI-02）', () => {
  const calls = { open: 0, remove: 0 };
  const { view } = renderInput({ ...pillProps(calls), armedPill: pill('1', '', '今晚只听我说') });
  assert.equal(Boolean(view.getByText('今晚只听我说')), true);
  const entry = view.getByRole('button', { name: /^行为药丸/ });
  const remove = view.getByRole('button', { name: '取下「今晚只听我说」' });
  const textbox = view.getByRole('textbox');
  textbox.focus();
  fireEvent.click(remove);
  assert.equal(document.activeElement === textbox, true, '正在打字时不抢焦点');
  remove.focus();
  fireEvent.click(remove);
  assert.equal(document.activeElement === entry, true);
});

// ── 面板 ─────────────────────────────────────────────────────────────────

/** 假后端：GET 返回 server.pills，PUT 成功才写入。两者都可由用例改写。 */
function installSettings(initial) {
  const server = {
    pills: initial,
    gets: 0,
    puts: [],
    onGet: async () => json({ model: 'm', behavior_pills: server.pills }),
    onPut: async () => json({ ok: true }),
  };
  global.fetch = async (url, init = {}) => {
    assert.equal(url, '/api/settings');
    if (init.method !== 'PUT') {
      server.gets += 1;
      return server.onGet();
    }
    const body = JSON.parse(init.body);
    server.puts.push(body);
    const response = await server.onPut(body);
    if (response.ok) server.pills = body.behavior_pills;
    return response;
  };
  return server;
}

function renderPanel(Panel = loadPanel(), props = {}) {
  const calls = { armed: [], closed: 0 };
  const element = extra => React.createElement(Panel, {
    armed: null,
    lastUsed: null,
    onArm: value => calls.armed.push(value),
    onClose: () => { calls.closed += 1; },
    ...props,
    ...extra,
  });
  const view = render(element());
  return { view, calls, rerender: extra => view.rerender(element(extra)) };
}

const PILLS = [pill('a', '只听', '别给建议'), pill('b', '', '凶一点')];
const savedLabels = view => view.queryAllByRole('button', { name: /^编辑「/ })
  .map(button => button.getAttribute('aria-label').slice(3, -1));
const button = (view, name) => view.getByRole('button', { name });
const click = (view, name) => act(async () => { fireEvent.click(button(view, name)); await pause(5); });
const contentBox = view => view.getByLabelText(zh['pill.content']);
const nameBox = view => view.getByLabelText(zh['pill.name']);
const fill = (view, content, name) => {
  fireEvent.change(contentBox(view), { target: { value: content } });
  if (name !== undefined) fireEvent.change(nameBox(view), { target: { value: name } });
};

test('面板：读取中只显示加载态，读到后才显示列表（AC-BOX-03）', async () => {
  const server = installSettings(PILLS);
  const gate = deferred();
  server.onGet = () => gate.promise;
  const { view } = renderPanel();
  await settle();
  assert.equal(Boolean(view.getByRole('status', { name: zh['common.loading'] })), true);
  assert.equal(view.queryByText(zh['pill.empty']) === null, true);
  await act(async () => { gate.resolve(json({ behavior_pills: PILLS })); await pause(5); });
  assert.deepEqual(savedLabels(view), ['只听', '凶一点']);
  assert.equal(view.queryByRole('status') === null, true);
  assert.equal(Boolean(view.getByText(zh['pill.hint'])), true);
  assert.match(zh['pill.hint'], /下一条回复（含重新生成）.*不会写进聊天记录.*\{\{char\}\} \/ \{\{user\}\}/);
});

test('面板：真的没有药丸才显示空态（AC-BOX-03）', async () => {
  installSettings([]);
  const { view } = renderPanel();
  await settle();
  assert.equal(Boolean(view.getByText(zh['pill.empty'])), true);
  assert.equal(view.queryByRole('alert') === null, true);
});

const LOAD_FAILURES = {
  'HTTP 失败': async () => json({ error: 'down' }, 503),
  '网络失败': async () => { throw new TypeError('offline'); },
  '响应不是 JSON': async () => new Response('<html>', { status: 200 }),
  '响应里没有药丸列表': async () => json({ model: 'm' }),
};

for (const [name, respond] of Object.entries(LOAD_FAILURES)) {
  test(`面板：读取失败（${name}）不显示空态、不发任何写请求，重试后恢复（AC-BOX-03）`, async () => {
    const server = installSettings(PILLS);
    const onGet = server.onGet;
    server.onGet = respond;
    const { view } = renderPanel();
    await settle();
    assert.equal(Boolean(view.getByRole('alert')), true);
    assert.equal(view.getByRole('alert').textContent.includes(zh['pill.loadFailed']), true);
    assert.equal(view.queryByText(zh['pill.empty']) === null, true);

    // 表单还能填，但保存不可用；绕过按钮直接提交也不能写
    await click(view, zh['pill.new']);
    fill(view, '新的内容');
    assert.equal(button(view, zh['common.save']).disabled, true);
    await act(async () => { fireEvent.submit(contentBox(view).form); await pause(5); });
    assert.deepEqual(server.puts, []);

    server.onGet = onGet;
    await click(view, zh['common.retry']);
    assert.equal(contentBox(view).value, '新的内容', '重试不清掉正在填的内容');
    await click(view, zh['common.save']);
    assert.deepEqual(server.puts.map(body => body.behavior_pills.map(item => item.content)), [['别给建议', '凶一点', '新的内容']]);
  });
}

test('面板：读取期间也不能写（AC-BOX-03）', async () => {
  const server = installSettings(PILLS);
  server.onGet = () => new Promise(() => {});
  const { view } = renderPanel();
  await click(view, zh['pill.new']);
  fill(view, '新的内容');
  assert.equal(button(view, zh['common.save']).disabled, true);
  await act(async () => { fireEvent.submit(contentBox(view).form); await pause(5); });
  assert.deepEqual(server.puts, []);
});

test('面板：点一下挂上并关闭；再点已挂的等于取下（AC-ARM-01）', async () => {
  const server = installSettings(PILLS);
  const { view, calls, rerender } = renderPanel();
  await settle();
  await click(view, /^只听/);
  assert.deepEqual(calls.armed, [PILLS[0]]);
  assert.equal(calls.closed, 1);

  rerender({ armed: PILLS[0] });
  const row = button(view, /^只听/);
  assert.equal(row.getAttribute('aria-pressed'), 'true');
  assert.equal(button(view, /^凶一点/).getAttribute('aria-pressed'), 'false');
  await click(view, /^只听/);
  assert.deepEqual(calls.armed, [PILLS[0], null]);
  assert.deepEqual(server.puts, []);
});

test('面板：「上次用的」有才显示，可一键再挂，读取失败也能用（AC-ARM-04）', async () => {
  const server = installSettings([]);
  server.onGet = LOAD_FAILURES['HTTP 失败'];
  const { view, calls, rerender } = renderPanel();
  await settle();
  assert.equal(view.queryByText(zh['pill.lastUsed']) === null, true);
  const once = pill('once', '', '只用一次的');
  rerender({ lastUsed: once });
  assert.equal(Boolean(view.getByText(zh['pill.lastUsed'])), true);
  assert.equal(view.queryAllByRole('button', { name: /^(编辑|删除)「/ }).length, 0, '没存进药盒的不能编辑删除');
  await click(view, '只用一次的');
  assert.deepEqual(calls.armed, [once]);
  assert.equal(calls.closed, 1);
});

test('面板：新建保存时带上原有条目，成功后回到列表，不自动挂上（AC-BOX-01）', async () => {
  const server = installSettings(PILLS);
  // 非安全上下文（HTTP 自托管）没有 randomUUID
  const randomUUID = Object.getOwnPropertyDescriptor(global.crypto, 'randomUUID');
  Object.defineProperty(global.crypto, 'randomUUID', { configurable: true, value: undefined });
  try {
    const { view, calls } = renderPanel();
    await settle();
    await click(view, zh['pill.new']);
    assert.equal(document.activeElement === contentBox(view), true, '焦点直接到内容框');
    fill(view, '  多撒娇 ', ' 撒娇 ');
    await click(view, zh['common.save']);

    assert.equal(server.puts.length, 1);
    assert.deepEqual(Object.keys(server.puts[0]), ['behavior_pills']);
    const [first, second, added] = server.puts[0].behavior_pills;
    assert.deepEqual([first, second], PILLS);
    assert.equal(added.name, '撒娇');
    assert.equal(added.content, '多撒娇');
    assert.equal(added.id.length > 0 && added.id.length <= 64, true);
    assert.deepEqual(savedLabels(view), ['只听', '凶一点', '撒娇']);
    assert.deepEqual(calls, { armed: [], closed: 0 });
    assert.equal(document.activeElement === button(view, zh['pill.new']), true, '焦点留在弹窗里');
  } finally {
    if (randomUUID) Object.defineProperty(global.crypto, 'randomUUID', randomUUID);
    else delete global.crypto.randomUUID;
  }
});

test('面板：内容为空白时不能保存也不能只用一次（AC-BOX-01/02）', async () => {
  const server = installSettings(PILLS);
  const { view, calls } = renderPanel();
  await settle();
  await click(view, zh['pill.new']);
  for (const content of ['', '  \n ']) {
    fill(view, content, '只有名字');
    assert.equal(button(view, zh['common.save']).disabled, true);
    assert.equal(button(view, zh['pill.useOnce']).disabled, true);
    await act(async () => { fireEvent.submit(contentBox(view).form); await pause(5); });
  }
  assert.deepEqual(server.puts, []);
  assert.deepEqual(calls.armed, []);
});

test('面板：「只用这一次」直接挂上并关闭，不发 PUT（AC-BOX-02）', async () => {
  const server = installSettings(PILLS);
  const { view, calls } = renderPanel();
  await settle();
  await click(view, zh['pill.new']);
  fill(view, ' 今晚只听我说 ');
  await click(view, zh['pill.useOnce']);
  assert.equal(calls.armed.length, 1);
  assert.equal(calls.armed[0].content, '今晚只听我说');
  assert.equal(PILLS.some(item => item.id === calls.armed[0].id), false);
  assert.equal(calls.closed, 1);
  assert.deepEqual(server.puts, []);
});

test('面板：保存失败有提示、草稿保留、列表停在服务端确认过的；重试成功不丢不重（AC-BOX-04）', async () => {
  const server = installSettings(PILLS);
  const onPut = server.onPut;
  server.onPut = async () => json({ error: 'disk full' }, 500);
  const { view, calls } = renderPanel();
  await settle();
  await click(view, zh['pill.new']);
  fill(view, '多撒娇', '撒娇');
  await click(view, zh['common.save']);

  assert.equal(toasts.length, 1);
  assert.equal(toasts[0][0].includes('disk full'), true);
  assert.equal(toasts[0][1], 'error');
  assert.equal(contentBox(view).value, '多撒娇');
  assert.equal(nameBox(view).value, '撒娇');
  assert.equal(calls.closed, 0);

  await click(view, zh['common.cancel']);
  assert.deepEqual(savedLabels(view), ['只听', '凶一点']);

  server.onPut = onPut;
  await click(view, zh['pill.new']);
  fill(view, '多撒娇', '撒娇');
  await click(view, zh['common.save']);
  assert.deepEqual(server.puts.at(-1).behavior_pills.map(item => item.content), ['别给建议', '凶一点', '多撒娇']);
  assert.deepEqual(savedLabels(view), ['只听', '凶一点', '撒娇']);
});

test('面板：保存中不重复提交、不能关闭，失败后还能继续填（AC-BOX-04）', async () => {
  const server = installSettings(PILLS);
  const gate = deferred();
  server.onPut = () => gate.promise;
  const { view, calls } = renderPanel();
  await settle();
  await click(view, zh['pill.new']);
  fill(view, '多撒娇');
  // 同一拍内连续两次提交（React 尚未将 disabled 同步到 DOM）：同步 ref 锁也必须拦住第二次
  await act(async () => {
    fireEvent.submit(contentBox(view).form);
    fireEvent.submit(contentBox(view).form);
    await pause(5);
  });
  await click(view, zh['common.close']);
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(server.puts.length, 1);
  assert.equal(calls.closed, 0);
  await act(async () => { gate.resolve(json({ error: 'x' }, 500)); await pause(5); });
  await act(() => pause(20));
  assert.equal(server.puts.length, 1);
  assert.equal(contentBox(view).value, '多撒娇');
  assert.equal(button(view, zh['common.save']).disabled, false);
  await click(view, zh['common.close']);
  assert.equal(calls.closed, 1);
});

test('面板：填表时点背景不关，列表里点背景才关', async () => {
  installSettings(PILLS);
  const { view, calls } = renderPanel();
  await settle();
  const backdrop = () => view.getByRole('dialog').parentElement;
  await click(view, zh['pill.new']);
  fireEvent.click(backdrop());
  assert.equal(calls.closed, 0);
  await click(view, zh['common.cancel']);
  fireEvent.click(backdrop());
  assert.equal(calls.closed, 1);
});

for (const [label, init, closes] of [
  ['组字中（isComposing）', { isComposing: true }, false],
  ['组字中（keyCode 229）', { keyCode: 229 }, false],
  ['普通', {}, true],
]) {
  test(`面板：${label}的 Esc ${closes ? '照常关闭' : '不关面板、不丢草稿'}（AC-BOX-04）`, async () => {
    installSettings(PILLS);
    const { view, calls } = renderPanel();
    await settle();
    await click(view, zh['pill.new']);
    fill(view, '写到一半', '名字');
    for (const box of [contentBox, nameBox]) {
      calls.closed = 0;
      fireEvent.keyDown(box(view), { key: 'Escape', ...init });
      assert.equal(calls.closed, closes ? 1 : 0);
      assert.equal(contentBox(view).value, '写到一半');
    }
    // 只拦 Esc：组字中的其它按键照常传播
    let bubbled = 0;
    const listener = () => { bubbled += 1; };
    document.addEventListener('keydown', listener);
    fireEvent.keyDown(contentBox(view), { key: 'a', ...init });
    document.removeEventListener('keydown', listener);
    assert.equal(bubbled, 1);
  });
}

test('面板：编辑带出原值、没有「只用这一次」，只改这一条；挂着的和上次用的同步成新内容（AC-BOX-01）', async () => {
  const [armedKey, usedKey, otherKey] = [freshKey(), freshKey(), freshKey()];
  store.armPill(armedKey, PILLS[0]);
  store.armPill(usedKey, PILLS[0]);
  store.takeArmedPill(usedKey);
  store.armPill(otherKey, PILLS[1]);
  const server = installSettings(PILLS);
  const { view } = renderPanel();
  await settle();
  await click(view, '编辑「只听」');
  assert.equal(contentBox(view).value, '别给建议');
  assert.equal(nameBox(view).value, '只听');
  assert.equal(view.queryByRole('button', { name: zh['pill.useOnce'] }) === null, true);
  fill(view, '一句建议都别给');
  await click(view, zh['common.save']);

  const edited = pill('a', '只听', '一句建议都别给');
  assert.deepEqual(server.puts, [{ behavior_pills: [edited, PILLS[1]] }]);
  assert.deepEqual(savedLabels(view), ['只听', '凶一点']);
  assert.deepEqual(store.getBehaviorPillState(armedKey).armed, edited);
  assert.deepEqual(store.getBehaviorPillState(usedKey), { armed: null, lastUsed: edited });
  assert.deepEqual(store.getBehaviorPillState(otherKey).armed, PILLS[1]);
});

test('面板：编辑保存失败时草稿保留，挂着的内容不变（AC-BOX-04）', async () => {
  const key = freshKey();
  store.armPill(key, PILLS[0]);
  const server = installSettings(PILLS);
  server.onPut = async () => { throw new TypeError('offline'); };
  const { view } = renderPanel();
  await settle();
  await click(view, '编辑「只听」');
  fill(view, '改过的');
  await click(view, zh['common.save']);
  assert.equal(toasts.length, 1);
  assert.equal(contentBox(view).value, '改过的');
  assert.deepEqual(store.getBehaviorPillState(key).armed, PILLS[0]);
  await click(view, zh['common.cancel']);
  await click(view, '编辑「只听」');
  assert.equal(contentBox(view).value, '别给建议', '列表仍是服务端确认过的内容');
});

test('面板：删除要二次确认，取消不写，确认才写（AC-BOX-05）', async () => {
  const server = installSettings(PILLS);
  const { view, calls } = renderPanel();
  await settle();
  const dialogs = () => [...document.querySelectorAll('[role="dialog"]')];
  const confirmDialog = () => within(dialogs().find(dialog => dialog.textContent.includes('确定从药盒里删除')));

  await click(view, '删除「凶一点」');
  assert.deepEqual(server.puts, []);
  assert.equal(dialogs().length, 2);
  assert.equal(dialogs().some(dialog => dialog.hasAttribute('inert')), true, '底层面板在确认框打开时挂起');
  fireEvent.keyDown(document, { key: 'Escape' });
  assert.equal(calls.closed, 0, 'Esc 只关确认框，不连带关面板');
  await settle();
  assert.equal(dialogs().length, 1);
  assert.deepEqual(server.puts, []);

  await click(view, '删除「凶一点」');
  await act(async () => { fireEvent.click(confirmDialog().getByRole('button', { name: zh['common.cancel'] })); await pause(5); });
  assert.deepEqual(server.puts, []);
  assert.deepEqual(savedLabels(view), ['只听', '凶一点']);

  // fireEvent.click 不会移动焦点，真实点击会：先聚焦，才测得到「被删的行带走焦点」
  button(view, '删除「凶一点」').focus();
  await click(view, '删除「凶一点」');
  await act(async () => { fireEvent.click(confirmDialog().getByRole('button', { name: zh['common.delete'] })); await pause(5); });
  assert.deepEqual(server.puts, [{ behavior_pills: [PILLS[0]] }]);
  assert.deepEqual(savedLabels(view), ['只听']);
  assert.equal(document.activeElement === button(view, zh['pill.new']), true, '被删的行没了，焦点留在弹窗里');
});

test('面板：删除失败有提示，列表不变（AC-BOX-04/05）', async () => {
  const server = installSettings(PILLS);
  server.onPut = async () => json({ error: 'locked' }, 500);
  const { view } = renderPanel();
  await settle();
  await click(view, '删除「只听」');
  await act(async () => { fireEvent.click(button(view, zh['common.delete'])); await pause(5); });
  assert.equal(server.puts.length, 1);
  assert.equal(toasts.length, 1);
  assert.deepEqual(savedLabels(view), ['只听', '凶一点']);
});

test('面板：前一次写入还没落库就重开，先等它写完再读，不会用旧列表盖掉它（AC-BOX-03/04）', async () => {
  const server = installSettings(PILLS);
  const gate = deferred();
  server.onPut = async () => { await gate.promise; return json({ ok: true }); };
  const Panel = loadPanel();
  const first = renderPanel(Panel);
  await settle();
  await click(first.view, zh['pill.new']);
  fill(first.view, '多撒娇');
  await click(first.view, zh['common.save']);
  first.view.unmount();

  const second = renderPanel(Panel);
  await settle();
  assert.equal(server.gets, 1, '写入未落库前不读');
  await act(async () => { gate.resolve(); await pause(10); });
  assert.equal(server.gets, 2);
  assert.deepEqual(savedLabels(second.view), ['只听', '凶一点', '多撒娇']);
});

test('面板：关闭后才回来的读取、写入结果都不动状态，写入失败照样提示（AC-BOX-04）', async () => {
  const errors = [];
  console.error = (...args) => errors.push(args.map(String).join(' '));
  const server = installSettings(PILLS);
  const getGate = deferred();
  server.onGet = () => getGate.promise;
  const reading = renderPanel();
  await settle();
  reading.view.unmount();
  await act(async () => { getGate.resolve(json({ behavior_pills: [] })); await pause(10); });
  assert.deepEqual(reading.calls, { armed: [], closed: 0 });

  server.onGet = async () => json({ behavior_pills: PILLS });
  const putGate = deferred();
  server.onPut = () => putGate.promise;
  const writing = renderPanel();
  await settle();
  await click(writing.view, zh['pill.new']);
  fill(writing.view, '多撒娇');
  await click(writing.view, zh['common.save']);
  writing.view.unmount();
  await act(async () => { putGate.resolve(json({ error: 'late' }, 500)); await pause(10); });
  assert.deepEqual(writing.calls, { armed: [], closed: 0 });
  assert.equal(toasts.length, 1);
  assert.deepEqual(errors, []);
});

test('面板：条目再多也全部列出、整份写回（AC-BOX-05）', async () => {
  const many = Array.from({ length: 300 }, (_, index) => pill(`p${index}`));
  const server = installSettings(many);
  const { view } = renderPanel();
  await settle();
  // 300 行的可访问名称查询很慢，这里按属性数
  assert.equal(document.querySelectorAll('button[aria-label^="编辑「"]').length, 300);
  fireEvent.click([...document.querySelectorAll('button')].find(item => item.textContent === zh['pill.new']));
  fill(view, '第 301 颗');
  await act(async () => { fireEvent.submit(contentBox(view).form); await pause(10); });
  assert.equal(server.puts[0].behavior_pills.length, 301);
});

// ── 设置页 ───────────────────────────────────────────────────────────────

/** 只替换与保存无关的外围 hook 和记忆子面板；供应商 hook 用真的，顺带核对它的写请求。 */
function loadSettingsPage() {
  const pageMocks = {
    'next/navigation': { useRouter: () => ({ push: noop, replace: noop }) },
    'next/link': { __esModule: true, default: ({ children, href }) => React.createElement('a', { href }, children) },
    '@/lib/font-stacks': { applyFontStyle: noop, applyFontSize: noop },
    '@/lib/theme-provider': { writeThemeStorage: noop },
    '@/hooks/settings/useSettingsAuth': { useSettingsAuth: () => ({ authEnabled: false, handleLogout: noop }) },
    '@/hooks/settings/useMemoryIndexPanel': { useMemoryIndexPanel: () => memoryIndex },
    '@/hooks/settings/useMemoryManagementCharacters': { useMemoryManagementCharacters: () => memoryManagement },
    '@/hooks/settings/useMemoryProfilePanel': { useMemoryProfilePanel: () => ({ resetProfile: noop, loadMemoryProfile: noop }) },
    '@/hooks/settings/useMemoryArchivePanel': { useMemoryArchivePanel: () => ({}) },
  };
  const memoryIndex = { activeTasks: [], loadMemoryIndexStatus: async () => {} };
  const memoryManagement = {
    memoryManagementCharacterId: '',
    memoryManagementCharacterIdRef: { current: '' },
    handleMemoryManagementCharacterChange: noop,
    loadMemoryManagementCharacters: async () => {},
  };
  const outerLoad = Module._load;
  Module._load = function loadSettingsMocks(request, parent, isMain) {
    if (Object.hasOwn(pageMocks, request)) return pageMocks[request];
    if (request.startsWith('@/components/settings/memory/')) return { [path.basename(request)]: () => null };
    return outerLoad.call(this, request, parent, isMain);
  };
  try {
    return require(path.join(root, 'src/app/settings/page.tsx')).default;
  } finally {
    Module._load = outerLoad;
  }
}

test('设置页：保存不带药盒，别处刚存的药丸不会被打开页面时的旧快照盖掉，也不误报未保存（AC-BOX-01/03）', async () => {
  const { DEFAULT_SETTINGS } = require(path.join(root, 'src/types/index.ts'));
  const SettingsPage = loadSettingsPage();
  // 与真实接口一致：PUT 只写收到的键，返回完整设置
  let stored = { ...DEFAULT_SETTINGS, model: 'model-a', behavior_pills: [PILLS[0]] };
  const writes = [];
  global.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (init.method && init.method !== 'GET') writes.push({ url, body });
    if (url === '/api/settings') {
      if (init.method === 'PUT') stored = { ...stored, ...body };
      return json(stored);
    }
    if (url === '/api/providers') {
      return json(init.method ? { ok: true } : { providers: [{ id: 'p1', name: 'P1', model: 'model-a' }], active_provider_id: 'p1' });
    }
    throw new Error(`Unexpected request: ${init.method || 'GET'} ${url}`);
  };
  const view = render(React.createElement(SettingsPage));
  const saveButton = () => view.getByRole('button', { name: zh['settings.save'] });
  const modelBox = () => view.container.querySelector('#settings-model');
  await waitFor(() => assert.equal(saveButton().disabled, false));

  // 设置页开着的时候，另一台设备存了一颗新药丸、又改了第一颗
  const newer = [pill('a', '只听', '一句建议都别给'), pill('c', '撒娇', '多撒娇')];
  for (const [model, boxes] of [['model-b', newer], ['model-c', [newer[1]]]]) {
    stored = { ...stored, behavior_pills: boxes };
    fireEvent.change(modelBox(), { target: { value: model } });
    assert.equal(Boolean(view.queryByText(zh['common.unsavedChanges'])), true);
    await act(async () => { fireEvent.click(saveButton()); await pause(10); });
    await waitFor(() => assert.equal(Boolean(view.queryByText(zh['common.noUnsavedChanges'])), true));
    assert.deepEqual(stored.behavior_pills, boxes);
    assert.equal(stored.model, model);
    assert.equal(modelBox().value, model);
  }

  const settingsPuts = writes.filter(write => write.url === '/api/settings');
  assert.equal(settingsPuts.length, 2);
  for (const { body } of settingsPuts) {
    assert.equal(Object.hasOwn(body, 'behavior_pills'), false);
    // 只少这一个键，其余照旧整份保存
    assert.deepEqual(Object.keys(DEFAULT_SETTINGS).filter(key => !Object.hasOwn(body, key)), ['behavior_pills']);
  }
  const others = writes.filter(write => write.url !== '/api/settings');
  assert.equal(others.some(write => JSON.stringify(write.body).includes('behavior_pills')), false);
  assert.equal(toasts.some(([, type]) => type === 'error'), false);
});

// ── ChatView 接线 ────────────────────────────────────────────────────────

const conversationRow = (characterId, id) => ({
  id, character_id: characterId, title: id, ignore_memory: 0, created_at: '', updated_at: '',
});

/** 假后端：character 已有 existing 段对话；POST 新建返回 created，可由用例改写。 */
function installChatBackend(characterId, { existing = [], create, remove } = {}) {
  const server = { chats: [], conversations: existing.map(id => conversationRow(characterId, id)), created: 0, listed: 0 };
  global.fetch = async (url, init = {}) => {
    if (url === '/api/settings') return json({ model: 'm', behavior_pills: [] });
    const { pathname, searchParams } = new URL(url, 'http://localhost');
    if (init.method === 'DELETE' && remove) return remove();
    if (pathname === '/api/conversations' && init.method === 'POST') {
      server.created += 1;
      if (create) {
        const response = await create();
        if (response) return response;
      }
      const row = conversationRow(characterId, `${characterId}-new${server.created}`);
      server.conversations = [row, ...server.conversations];
      return json(row);
    }
    if (pathname === '/api/conversations') {
      server.listed += 1;
      return json(server.conversations.filter(row => row.character_id === searchParams.get('character_id')));
    }
    if (pathname === '/api/memories') return json({ count: 0, tokenEstimate: 0 });
    if (pathname === '/api/messages') {
      return json({ messages: [], hasMore: false, oldestSeq: null, unextractedCount: 0, totalTokens: 0 });
    }
    if (pathname === '/api/chat') {
      server.chats.push(JSON.parse(init.body));
      return sse(OK_STREAM);
    }
    throw new Error(`Unexpected request: ${init.method || 'GET'} ${url}`);
  };
  return server;
}

async function renderChat(server, characterId, conversationId = null) {
  const sidebar = { current: null };
  const onSidebarChatChange = chat => { sidebar.current = chat; };
  const element = id => React.createElement(ChatView, {
    character: { id, name: id, avatar_url: null }, conversationId, onSidebarChatChange,
  });
  const listedBefore = server.listed;
  const view = render(element(characterId));
  await waitFor(() => assert.equal(server.listed > listedBefore, true));
  await waitFor(() => assert.deepEqual(
    [sidebar.current?.activeConversationId ?? null, sidebar.current?.conversations.length],
    [conversationId, server.conversations.length],
  ));
  await settle();
  return {
    sidebar,
    active: () => sidebar.current.activeConversationId,
    switchCharacter: async id => {
      view.rerender(element(id));
      await waitFor(() => assert.equal(sidebar.current.characterId, id));
      await settle();
    },
    select: async id => {
      act(() => sidebar.current.onSelectConversation(id));
      await settle();
    },
    /** 走真实路径：打开面板 → 挂上 */
    arm: async value => {
      act(() => latestInput.onOpenPills());
      await settle();
      act(() => { latestPanel.onArm(value); latestPanel.onClose(); });
    },
    /** 发一条并等它收尾；done 判断这次发送的结果已经出来 */
    send: async (done = () => server.chats.length === 1) => {
      act(() => { void latestInput.onSend('你好'); });
      await waitFor(() => assert.equal(done() && !latestInput.isGenerating, true));
      await settle();
    },
    newChat: async expectedId => {
      act(() => { void latestHeader.onNewChat(); });
      await waitFor(() => assert.equal(sidebar.current.activeConversationId, expectedId));
      await settle();
    },
  };
}

const shown = () => latestInput.armedPill?.id ?? null;

test('ChatView：没有对话时挂的药丸随首次发送进入新对话并用掉（AC-ARM-02、AC-REQUEST-01）', async () => {
  const id = 'pill-draft';
  const server = installChatBackend(id);
  const chat = await renderChat(server, id);
  assert.equal(chat.active(), null);
  await chat.arm(pill('1', '', '只听我说'));
  assert.equal(shown(), '1');
  await chat.send();

  assert.equal(server.chats.length, 1);
  assert.equal(server.chats[0].conversation_id, `${id}-new1`);
  assert.equal(server.chats[0].behavior_pill, '只听我说');
  assert.equal(armedId(`draft:${id}`), null, '草稿位不能残留，否则以后会冒出来');
  assert.equal(chat.active(), `${id}-new1`);
  assert.equal(shown(), null);
  act(() => latestInput.onOpenPills());
  assert.equal(latestPanel.lastUsed.id, '1', '面板里可以再挂');
});

test('ChatView：自动建对话失败，药丸留在草稿位，再发一次照样带上（AC-ARM-02）', async () => {
  const id = 'pill-create-fail';
  let failing = true;
  const server = installChatBackend(id, {
    create: async () => (failing ? json({ error: 'create failed' }, 500) : null),
  });
  const chat = await renderChat(server, id);
  await chat.arm(pill('1', '', '只听我说'));
  await chat.send(() => toasts.length === 1);
  assert.deepEqual(server.chats, []);
  assert.equal(shown(), '1');

  failing = false;
  await chat.send();
  assert.equal(server.chats[0].behavior_pill, '只听我说');
  assert.equal(shown(), null);
});

test('ChatView：没有对话时挂的药丸，点「新对话」后还在；从已有对话新建则不带过去（AC-ARM-02）', async () => {
  const id = 'pill-new-chat';
  const server = installChatBackend(id);
  const chat = await renderChat(server, id);
  await chat.arm(pill('1', '', '只听我说'));
  await chat.newChat(`${id}-new1`);
  assert.equal(shown(), '1');
  assert.equal(armedId(`draft:${id}`), null);

  await chat.newChat(`${id}-new2`);
  assert.equal(shown(), null);
  await chat.select(`${id}-new1`);
  assert.equal(shown(), '1');
  await chat.send();
  assert.equal(server.chats[0].behavior_pill, '只听我说');
});

test('ChatView：自动建对话期间切走角色，消息没发出，药丸跟到建好的对话里，不留在草稿位（AC-ARM-02）', async () => {
  const id = 'pill-abandoned';
  const gate = deferred();
  const server = installChatBackend(id, { create: async () => { await gate.promise; return null; } });
  const chat = await renderChat(server, id);
  await chat.arm(pill('1', '', '只听我说'));
  act(() => { void latestInput.onSend('你好'); });
  await chat.switchCharacter('pill-abandoned-other');
  await act(async () => { gate.resolve(); await pause(10); });
  await waitFor(() => assert.equal(armedId(`${id}-new1`), '1'));
  assert.equal(armedId(`draft:${id}`), null);
  assert.equal(shown(), null);
  assert.deepEqual(server.chats, []);
});

test('ChatView：删除失败回滚到原对话，不带走草稿药丸、也不覆盖那段对话自己挂着的（AC-ARM-02）', async () => {
  const id = 'pill-rollback';
  const gate = deferred();
  const server = installChatBackend(id, { existing: [`${id}-1`], remove: () => gate.promise });
  const chat = await renderChat(server, id, `${id}-1`);
  await chat.arm(pill('own'));
  act(() => { void latestModals.onConfirmDelete(); });
  await waitFor(() => assert.equal(chat.active(), null));
  await chat.arm(pill('draft'));
  assert.equal(shown(), 'draft');

  await act(async () => { gate.resolve(json({ error: 'delete unavailable' }, 503)); await pause(10); });
  await waitFor(() => assert.equal(chat.active(), `${id}-1`));
  assert.equal(shown(), 'own');
  assert.equal(armedId(`draft:${id}`), 'draft');

  // 从已有对话新建，也不该冒出之前留在草稿位的那颗
  await chat.newChat(`${id}-new1`);
  assert.equal(shown(), null);
});

test('ChatView：没有选中对话时挂了药丸，再从侧栏选一段已有对话，不带过去（AC-ARM-02）', async () => {
  const id = 'pill-sidebar';
  const server = installChatBackend(id, { existing: [`${id}-1`], remove: () => new Promise(() => {}) });
  const chat = await renderChat(server, id, `${id}-1`);
  act(() => { void latestModals.onConfirmDelete(); });
  await waitFor(() => assert.equal(chat.active(), null));
  await chat.arm(pill('draft'));
  await chat.select(`${id}-1`);
  assert.equal(chat.active(), `${id}-1`);
  assert.equal(shown(), null);
  assert.equal(armedId(`draft:${id}`), 'draft');
});

test('ChatView：切换对话不带过去、切回来还在，离开聊天页再回来也还在，可一键取下（AC-ARM-01/02/05）', async () => {
  const id = 'pill-switch';
  const server = installChatBackend(id, { existing: [`${id}-1`, `${id}-2`] });
  const chat = await renderChat(server, id, `${id}-1`);
  await chat.arm(pill('1'));
  assert.equal(shown(), '1');
  await chat.select(`${id}-2`);
  assert.equal(shown(), null);
  await chat.select(`${id}-1`);
  assert.equal(shown(), '1');

  cleanup();
  await renderChat(server, id, `${id}-1`);
  assert.equal(shown(), '1');
  act(() => latestInput.onRemovePill());
  assert.equal(shown(), null);
});

test('ChatView：列表在底部时，挂上药丸后等布局更新再瞬移回底部（AC-ARM-01）', async () => {
  const id = 'pill-scroll-bottom';
  const server = installChatBackend(id, { existing: [`${id}-1`] });
  const chat = await renderChat(server, id, `${id}-1`);
  // 是否在底部要在挂上之前判断：挂上后列表已被顶矮
  scrollState.nearBottom = () => armedId(`${id}-1`) === null;
  act(() => latestInput.onOpenPills());
  await settle();
  act(() => { latestPanel.onArm(pill('1')); latestPanel.onClose(); });
  assert.deepEqual(scrollState.scrolls, [], '同一拍里布局还没更新，不能滚');
  await settle();
  assert.deepEqual(scrollState.scrolls, [['instant', '1']], '滚的时候小胶囊已经显示出来');
});

test('ChatView：列表不在底部、搜索跳转定位中、换一颗、取下，都不动滚动位置（AC-ARM-01）', async () => {
  const id = 'pill-scroll-keep';
  const server = installChatBackend(id, { existing: [`${id}-1`] });
  const chat = await renderChat(server, id, `${id}-1`);

  // 挂上后才「在底部」的不算
  scrollState.nearBottom = () => armedId(`${id}-1`) !== null;
  await chat.arm(pill('1'));
  await settle();
  assert.deepEqual(scrollState.scrolls, [], '不在底部');
  act(() => latestInput.onRemovePill());
  await settle();

  scrollState.nearBottom = () => true;
  scrollController.activeScrollTargetId = 'm1';
  await chat.arm(pill('2'));
  await settle();
  assert.deepEqual(scrollState.scrolls, [], '定位期间');
  scrollController.activeScrollTargetId = null;

  await chat.arm(pill('3'));
  await chat.arm(null);
  await settle();
  assert.deepEqual(scrollState.scrolls, [], '换一颗和取下不会把列表顶矮');
});

test('刷新页面后清空：挂载状态不落 localStorage / sessionStorage（AC-ARM-05）', () => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  const key = freshKey();
  store.armPill(key, pill('1'));
  store.takeArmedPill(key);
  assert.equal(window.localStorage.length + window.sessionStorage.length, 0);
});

test('面板按需加载，不进聊天页首屏', () => {
  const source = fs.readFileSync(path.join(root, 'src/components/chat/ChatView.tsx'), 'utf8');
  assert.match(source, /dynamic\(\(\) => import\('\.\/BehaviorPillModal'\)\)/);
  assert.match(source, /\{pillsOpen && \(\s*<BehaviorPillModal/);
});

test('面板真实挂在 ChatView 的 props 上：与 store 的当前对话一致（AC-ARM-04）', async () => {
  const id = 'pill-panel-props';
  const server = installChatBackend(id, { existing: [`${id}-1`] });
  const chat = await renderChat(server, id, `${id}-1`);
  await chat.arm(pill('1'));
  act(() => latestInput.onOpenPills());
  await waitFor(() => assert.equal(latestPanel.armed?.id ?? null, '1'));
  await chat.send();
  await waitFor(() => assert.deepEqual(
    [latestPanel.armed?.id ?? null, latestPanel.lastUsed?.id ?? null],
    [null, '1'],
  ));
});
