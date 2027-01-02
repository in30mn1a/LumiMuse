const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const React = require('react');
const ts = require('typescript');
const Database = require('better-sqlite3');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
const { act, cleanup, fireEvent, render, waitFor, within } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const originalResolve = Module._resolveFilename;
const originalLoad = Module._load;
const originalFetch = global.fetch;

// ---- next/navigation：可被 router.replace 改写的地址栏 ----
let currentSearch = '';
const searchListeners = new Set();
function setSearch(search) {
  currentSearch = search;
  for (const listener of searchListeners) listener();
}
const router = {
  replace(url) {
    const index = url.indexOf('?');
    setSearch(index >= 0 ? url.slice(index + 1) : '');
  },
  push(url) {
    router.replace(url);
  },
};
function useSearchParams() {
  const [, force] = React.useReducer(value => value + 1, 0);
  React.useEffect(() => {
    searchListeners.add(force);
    return () => searchListeners.delete(force);
  }, []);
  return new URLSearchParams(currentSearch);
}

// 用真实的中文文案渲染：带参数的文案能断言参数，漏写的键会原样露出来
let zh = {};
let i18nDict = null;
let currentLang = 'zh';
const mocks = {
  '@/components/ui/Toast': { useToast: () => ({ showToast: () => {} }) },
  '@/lib/i18n-context': { useTranslation: () => ({ t: key => (i18nDict[currentLang]?.[key] ?? zh[key] ?? key) }) },
  'next/navigation': { useRouter: () => router, useSearchParams },
  'next/link': {
    __esModule: true,
    default: ({ children, href, ...props }) => React.createElement('a', { href, ...props }, children),
  },
  'react-markdown': { __esModule: true, default: ({ children }) => React.createElement('div', { 'data-markdown': '' }, children) },
  'remark-gfm': { __esModule: true, default: () => {} },
};

Module._resolveFilename = function resolveFilename(request, parent, ...args) {
  if (request.startsWith('@/')) {
    const base = path.join(root, 'src', request.slice(2));
    for (const file of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
      if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
    }
  }
  return originalResolve.call(this, request, parent, ...args);
};
Module._load = function load(request, ...args) {
  if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
  return originalLoad.call(this, request, ...args);
};
function loadTs(module, filename) {
  module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText, filename);
}
require.extensions['.ts'] = loadTs;
require.extensions['.tsx'] = loadTs;

i18nDict = require('../src/lib/i18n.ts').default;
zh = i18nDict.zh;
const ProposalCard = require('../src/components/agent/ProposalCard.tsx').default;
const AgentProposalHistory = require('../src/components/agent/AgentProposalHistory.tsx').default;
const AgentSettingsDrawer = require('../src/components/agent/AgentSettingsDrawer.tsx').default;
const AgentPage = require('../src/app/agent/page.tsx').default;
const { buildAgentDisplayItems, hasUndecidedProposal } = require('../src/components/agent/AgentMessageList.tsx');
const { proposalItemFlags, isCheckedByDefault, LOW_CONFIDENCE_THRESHOLD } = require('../src/lib/agent/proposal-flags.ts');
const { diffText } = require('../src/lib/text-diff.ts');
const { __migrateForTests, __setDbForTests } = require('../src/lib/db.ts');
const { DEFAULT_SETTINGS } = require('../src/types/index.ts');
const { AGENT_TOOLS } = require('../src/lib/agent/tools/index.ts');
const { createAgentSession, listAgentMessages } = require('../src/lib/agent/store.ts');
const { toAgentMessageView } = require('../src/lib/agent/messages.ts');
const { runAgentTurn } = require('../src/lib/agent/loop.ts');
const { getCharacterListCache, resetCharacterListCache } = require('../src/lib/character-list-cache.ts');

// ---- 虚构数据 ----
function snapshot(content, extra = {}) {
  return {
    content, category: 'preference', confidence: 0.8, tags: [], source_msg_ids: [], memory_kind: 'preference',
    importance: 0.5, emotional_weight: 0.3, status: 'active', pinned: false, metadata: null, ...extra,
  };
}
function candidate(id, task) {
  return {
    id, status: 'repairable', task_id: task ? 20 + id : null, conversation_id: 'conv-a', error_reason: '模型响应不是 JSON',
    task, task_succeeded: Boolean(task && (task.status === 'done' || task.result_committed)),
  };
}
function item(id, op, extra = {}) {
  return {
    id, seq: id, op, reason: `第 ${id} 项的理由`, evidence: { message_ids: [] }, confidence: 0.9, before: null, after: null,
    state: 'pending', reject_reason: null, result: null, applied_at: null, ...extra,
  };
}

const PROPOSAL_ID = 7;
const PENDING_ITEMS = [
  item(1, 'update', {
    evidence: { message_ids: ['msg-1'] },
    before: { memories: [{ id: 'm-1', snapshot: snapshot('用户喜欢吃甜食') }] },
    after: { content: '用户不太喜欢吃甜食', importance: 0.7 },
  }),
  item(2, 'create', { confidence: 0.4, evidence: { message_ids: ['msg-1'] }, after: { content: '用户最近在控糖', category: 'fact' } }),
  item(3, 'retire', {
    evidence: { message_ids: [], note: '无原文依据' },
    before: { memories: [{ id: 'm-2', snapshot: snapshot('用户每天都喝奶茶') }] },
    after: { status: 'superseded' },
  }),
  item(4, 'repair_candidate', {
    evidence: { message_ids: ['msg-gone'] },
    before: { candidate: candidate(11, { status: 'done', result_committed: true, result_insert_count: 2 }) },
    after: { memories: [{ content: '用户养了一只橘猫', category: 'fact' }] },
  }),
  item(5, 'report_conflict', {
    state: 'reported',
    evidence: { message_ids: ['msg-1'] },
    before: { memories: [{ id: 'm-3', snapshot: snapshot('用户住在海边') }, { id: 'm-4', snapshot: snapshot('用户住在山里') }] },
  }),
  item(6, 'discard_candidate', { confidence: 0.8, before: { candidate: candidate(12, null) }, after: { status: 'discarded' } }),
];
function proposalView(overrides = {}) {
  return {
    id: PROPOSAL_ID,
    session_id: 'agent-session-1',
    character_id: 'char-a',
    summary: '整理和甜食有关的记忆',
    status: 'pending',
    created_at: '2026-11-03T08:00:00.000Z',
    decided_at: null,
    items: PENDING_ITEMS,
    evidence_messages: [{ id: 'msg-1', role: 'user', content: '我其实不太爱吃甜的', created_at: '2026-11-02T08:00:00.000Z' }],
    ...overrides,
  };
}
const REJECT_REASON = '这几条先别动';
function decidedView() {
  const states = { 1: 'applied', 2: 'applied', 3: 'rejected', 4: 'rejected', 6: 'applied' };
  return proposalView({
    status: 'decided',
    decided_at: '2026-11-03T08:05:00.000Z',
    items: PENDING_ITEMS.map(entry => (states[entry.id]
      ? { ...entry, state: states[entry.id], reject_reason: states[entry.id] === 'rejected' ? REJECT_REASON : null }
      : entry)),
  });
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function installFetch(handler) {
  const calls = [];
  global.fetch = async (url, init = {}) => {
    const call = { url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    return handler(call, calls);
  };
  return calls;
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

const proposalUrl = `/api/agent/proposals/${PROPOSAL_ID}`;

function itemElement(container, id) {
  return container.querySelector(`[data-proposal-item="${id}"]`);
}
function checkbox(container, id) {
  return itemElement(container, id).querySelector('input[type="checkbox"]');
}

async function renderCard(props = {}) {
  const view = render(React.createElement(ProposalCard, { proposalId: PROPOSAL_ID, ...props }));
  await view.findByText('整理和甜食有关的记忆');
  return view;
}

test.afterEach(async () => {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  cleanup();
  resetCharacterListCache();
  global.fetch = originalFetch;
});
test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
  Module._resolveFilename = originalResolve;
  Module._load = originalLoad;
});

test('flags: low confidence, no evidence and a succeeded original task leave an item unchecked', () => {
  const base = { op: 'update', evidence: { message_ids: ['msg-1'] }, confidence: 0.9, before: null };
  assert.equal(LOW_CONFIDENCE_THRESHOLD, 0.6);
  assert.equal(isCheckedByDefault(proposalItemFlags(base)), true);
  assert.equal(proposalItemFlags({ ...base, confidence: 0.59 }).lowConfidence, true);
  assert.equal(proposalItemFlags({ ...base, confidence: 0.6 }).lowConfidence, false, 'the threshold itself is not low');

  const noEvidence = proposalItemFlags({ ...base, evidence: { message_ids: [], note: '无原文依据' } });
  assert.equal(noEvidence.noEvidence, true);
  assert.equal(isCheckedByDefault(noEvidence), false);
  assert.equal(proposalItemFlags({ ...base, evidence: { message_ids: [] } }).noEvidence, false,
    'evidence that is optional and simply absent is not flagged');
  assert.equal(proposalItemFlags({ ...base, evidence: { message_ids: ['msg-1'], note: '无原文依据' } }).noEvidence, false);
  assert.equal(proposalItemFlags({ ...base, evidence: { message_ids: [], note: '无原文依据（导入时没有来源）' } }).noEvidence, true,
    'a note that starts with the phrase still declares no evidence');
  assert.equal(proposalItemFlags({ ...base, evidence: { message_ids: [], note: '无原文依据', owner_quote: '答辩是 27 号' } }).noEvidence, false,
    'what the owner said in this session is evidence');

  const repair = { op: 'repair_candidate', evidence: { message_ids: ['msg-1'] }, confidence: 0.9 };
  const succeeded = proposalItemFlags({ ...repair, before: { candidate: candidate(1, { status: 'failed', result_committed: true, result_insert_count: 3 }) } });
  assert.equal(succeeded.duplicateRiskCount, 3);
  assert.equal(isCheckedByDefault(succeeded), false);
  assert.equal(proposalItemFlags({ ...repair, before: { candidate: candidate(1, { status: 'failed', result_committed: false, result_insert_count: 0 }) } }).duplicateRiskCount, null);
  assert.equal(proposalItemFlags({ ...repair, before: { candidate: candidate(1, null) } }).duplicateRiskCount, null);
  assert.equal(proposalItemFlags({ ...repair, op: 'discard_candidate', before: { candidate: candidate(1, { status: 'done', result_committed: true, result_insert_count: 1 }) } }).duplicateRiskCount, null,
    'discarding cannot duplicate anything');
});

test('flags: rewrites that drop source quotes or add rare characters start unchecked', () => {
  const sources = { memories: [
    { id: 'm-1', snapshot: snapshot('用户睡前向我撒娇，说「晚安，明天见。」') },
    { id: 'm-2', snapshot: snapshot('用户睡前说“做个好梦”') },
  ] };
  const archive = { op: 'archive', evidence: { message_ids: ['msg-1'] }, confidence: 0.9, before: sources };
  const clean = proposalItemFlags({ ...archive, after: { content: '用户睡前向我撒娇，说「晚安，明天见」「做个好梦」' } });
  assert.deepEqual([clean.missingQuotes, clean.unfamiliarChars], [[], []]);
  assert.equal(isCheckedByDefault(clean), true);

  const lossy = proposalItemFlags({ ...archive, after: { content: '用户睡前会撒嬻，用「晚安」开头祝我好梦' } });
  assert.deepEqual(lossy.missingQuotes, ['晚安，明天见', '做个好梦']);
  assert.deepEqual(lossy.unfamiliarChars, ['嬻']);
  assert.equal(isCheckedByDefault(lossy), false);

  const tagOnly = proposalItemFlags({ ...archive, op: 'update', before: { memories: [sources.memories[0]] }, after: { tags: ['睡前'] } });
  assert.deepEqual([tagOnly.missingQuotes, tagOnly.unfamiliarChars], [[], []], 'an update that leaves the text alone is not checked');
  const create = proposalItemFlags({ ...archive, op: 'create', before: null, after: { content: '用户会撒嬻', category: 'fact' } });
  assert.deepEqual(create.unfamiliarChars, [], 'new memories have no source text to compare against');

  const longText = `【学业】三月答辩。${'【兴趣】喜欢读小说和看电影。'.repeat(6)}`;
  const cut = proposalItemFlags({ ...archive, op: 'update', before: { memories: [{ id: 'm-7', snapshot: snapshot(longText) }] }, after: { content: '【学业】四月答辩。' } });
  assert.deepEqual(cut.shrink, { before: 93, after: 9, percent: 90 });
  assert.equal(isCheckedByDefault(cut), false);
  assert.equal(lossy.shrink, null, 'archive summaries are not length-checked');
});

test('a retire that answers a conflict in the same proposal is flagged and left unchecked', async () => {
  const conflict = item(10, 'report_conflict', {
    state: 'reported',
    evidence: { message_ids: ['msg-1'] },
    before: { memories: [{ id: 'm-old-plan', snapshot: snapshot('用户打算去 A 城读书') }, { id: 'm-new-plan', snapshot: snapshot('用户最后选了 B 城') }] },
  });
  const suggested = item(11, 'retire', {
    evidence: { message_ids: ['msg-1'] },
    before: { memories: [{ id: 'm-old-plan', snapshot: snapshot('用户打算去 A 城读书') }] },
    after: { status: 'superseded' },
  });
  const unrelated = item(12, 'retire', {
    evidence: { message_ids: ['msg-1'] },
    before: { memories: [{ id: 'm-chore', snapshot: snapshot('用户周三要交房租') }] },
    after: { status: 'superseded' },
  });
  assert.equal(proposalItemFlags(suggested).conflictRetire, false, 'without the proposal context nothing is flagged');
  const flagged = proposalItemFlags(suggested, { conflictMemoryIds: new Set(['m-old-plan', 'm-new-plan']) });
  assert.equal(flagged.conflictRetire, true);
  assert.equal(isCheckedByDefault(flagged), false);

  installFetch(call => {
    if (call.url === proposalUrl && call.method === 'GET') return json(proposalView({ items: [conflict, suggested, unrelated] }));
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const { container } = await renderCard();
  assert.equal(checkbox(container, 11).checked, false);
  assert.equal(checkbox(container, 12).checked, true);
  assert.equal(itemElement(container, 11).querySelector('[data-flag="conflict-retire"]').textContent, '矛盾建议退场，需要你确认');
  assert.equal(itemElement(container, 12).querySelector('[data-flag="conflict-retire"]') === null, true);
});

test('the card shows the owner quote as evidence and keeps the item checked', async () => {
  const quoted = item(9, 'retire', {
    evidence: { message_ids: [], owner_quote: '答辩应该是 27 号' },
    before: { memories: [{ id: 'm-8', snapshot: snapshot('用户 3 月 31 日完成答辩') }] },
    after: { status: 'superseded' },
  });
  installFetch(call => {
    if (call.url === proposalUrl && call.method === 'GET') return json(proposalView({ items: [quoted] }));
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const { container } = await renderCard();
  assert.equal(checkbox(container, 9).checked, true);
  const quote = itemElement(container, 9).querySelector('[data-owner-quote]');
  assert.equal(quote.textContent, '依据：主人在本会话里说过答辩应该是 27 号');
  assert.doesNotMatch(itemElement(container, 9).textContent, /无原文依据/);
});

test('the card lists dropped quotes and rare characters and leaves the item unchecked', async () => {
  const lossy = item(8, 'archive', {
    evidence: { message_ids: ['msg-1'] },
    before: { memories: [
      { id: 'm-5', snapshot: snapshot('用户睡前向我撒娇，说「晚安，明天见。」') },
      { id: 'm-6', snapshot: snapshot('用户睡前说“做个好梦”') },
    ] },
    after: { content: '用户睡前会撒嬻，用「晚安」开头祝我好梦' },
  });
  installFetch(call => {
    if (call.url === proposalUrl && call.method === 'GET') return json(proposalView({ items: [PENDING_ITEMS[0], lossy] }));
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const { container } = await renderCard();
  assert.equal(checkbox(container, 1).checked, true);
  assert.equal(checkbox(container, 8).checked, false);
  const element = itemElement(container, 8);
  assert.equal(element.querySelector('[data-flag="missing-quotes"]').textContent, '新正文没有逐字保留来源里的原话：「晚安，明天见」「做个好梦」');
  assert.equal(element.querySelector('[data-flag="unfamiliar-chars"]').textContent, '新正文出现来源里没有的生僻字：嬻，可能是错字');
  assert.equal(element.querySelector('[data-flag="shrink"]') === null, true);
  assert.equal(itemElement(container, 1).querySelector('[data-flag]') === null, true);
});

test('repair flags use the task\'s current state while the proposal keeps its historical snapshot', async () => {
  const historical = candidate(31, { status: 'failed', result_committed: false, result_insert_count: 0 });
  const current = { status: 'done', result_committed: true, result_insert_count: 2 };
  const repair = item(31, 'repair_candidate', {
    evidence: { message_ids: ['msg-1'] },
    before: { candidate: historical },
    current_candidate_task: current,
    after: { memories: [{ content: '用户养了一只橘猫', category: 'fact' }] },
  });
  const flags = proposalItemFlags(repair);
  assert.equal(flags.duplicateRiskCount, 2);
  assert.equal(isCheckedByDefault(flags), false);

  installFetch(call => {
    if (call.url === proposalUrl && call.method === 'GET') {
      return json(proposalView({ items: [repair] }));
    }
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const view = await renderCard();
  assert.equal(checkbox(view.container, 31).checked, false);
  const text = itemElement(view.container, 31).textContent;
  assert.match(text, /原提取任务 #51：失败，已写入 0 条/);
  assert.match(text, /任务当前状态：已完成，已写入 2 条/);
  assert.match(text, /原提取任务已经成功（写入 2 条），补回可能重复/);
  assert.equal(historical.task.status, 'failed', 'the historical before snapshot is not rewritten');
});

test('the current-task line appears only when the task really changed', async () => {
  const failed = { status: 'failed', result_committed: false, result_insert_count: 0 };
  const repair = (id, task, current) => item(id, 'repair_candidate', {
    evidence: { message_ids: ['msg-1'] },
    before: { candidate: candidate(id, task) },
    current_candidate_task: current,
    after: { memories: [{ content: '用户养了一只橘猫', category: 'fact' }] },
  });
  installFetch(call => {
    if (call.url === proposalUrl && call.method === 'GET') {
      return json(proposalView({ items: [repair(41, null, null), repair(42, failed, null), repair(43, failed, { ...failed })] }));
    }
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const view = await renderCard();

  const noTask = itemElement(view.container, 41).textContent;
  assert.match(noTask, /没有关联的提取任务/);
  assert.doesNotMatch(noTask, /原提取任务当前不存在/, 'a candidate that never had a task has nothing that went missing');

  const deleted = itemElement(view.container, 42).textContent;
  assert.match(deleted, /原提取任务 #62：失败，已写入 0 条/);
  assert.match(deleted, /原提取任务当前不存在/);

  const unchanged = itemElement(view.container, 43).textContent;
  assert.match(unchanged, /原提取任务 #63：失败，已写入 0 条/);
  assert.doesNotMatch(unchanged, /任务当前状态|原提取任务当前不存在/);
});

test('text diff keeps the shared prefix and suffix and never splits a surrogate pair', () => {
  assert.deepEqual(diffText('用户喜欢吃甜食', '用户不太喜欢吃甜食'), { prefix: '用户', removed: '', added: '不太', suffix: '喜欢吃甜食' });
  assert.deepEqual(diffText('喜欢猫', '喜欢狗'), { prefix: '喜欢', removed: '猫', added: '狗', suffix: '' });
  assert.deepEqual(diffText('aaa', 'aa'), { prefix: 'aa', removed: 'a', added: '', suffix: '' });
  assert.deepEqual(diffText('喜欢😀', '喜欢😃'), { prefix: '喜欢', removed: '😀', added: '😃', suffix: '' });
  assert.deepEqual(diffText('', '新'), { prefix: '', removed: '', added: '新', suffix: '' });
});

test('来源单独修正显示完整正文、消息 ID 和粒度变化，清空及相同 ID 升级也可见', () => {
  const sourceId = '完整来源消息-abcdefghijklmnopqrstuvwxyz-0123456789';
  const sourceUpdate = item(81, 'update', {
    before: { memories: [{ id: 'source-memory', snapshot: snapshot('完整保留的记忆正文😀', {
      source_msg_ids: [sourceId, '无关的旧来源'], metadata: { sourceAttribution: { granularity: 'batch' } },
    }) }] },
    after: { source_msg_ids: [sourceId] },
  });
  const view = render(React.createElement(ProposalCard, { proposalId: 7, initialView: proposalView({ items: [sourceUpdate] }) }));
  assert.ok(view.getByText('完整保留的记忆正文😀'));
  const sourceRow = view.getByText('来源消息').parentElement;
  // 新列表完整列出；保留下来的 ID 不算新增，移除的旧来源折叠在 details 里
  assert.equal(sourceRow.querySelector('[data-sources="after"]').textContent, sourceId);
  assert.equal(sourceRow.querySelector('ins'), null);
  const removed = sourceRow.querySelector('details');
  assert.equal(removed.open, false);
  assert.equal(removed.querySelector('summary').textContent, '移除的原来源：1 条');
  assert.equal(removed.querySelector('del').textContent, '无关的旧来源');
  assert.ok(view.getByText('批次范围'));
  assert.ok(view.getByText('逐条选定'));
  view.unmount();
  const replaced = render(React.createElement(ProposalCard, { proposalId: 10, initialView: proposalView({ id: 10, items: [{ ...sourceUpdate, after: { source_msg_ids: [sourceId, '补上的来源'] } }] }) }));
  assert.equal(replaced.getByText('来源消息').parentElement.querySelector('ins').textContent, '补上的来源');
  replaced.unmount();
  const cleared = render(React.createElement(ProposalCard, { proposalId: 8, initialView: proposalView({ id: 8, items: [{ ...sourceUpdate, after: { source_msg_ids: [] } }] }) }));
  assert.ok(cleared.getByText('无来源'));
  assert.ok(cleared.getByText('移除的原来源：2 条'));
  assert.ok(cleared.getByText('未标注'));
  cleared.unmount();
  const upgraded = render(React.createElement(ProposalCard, { proposalId: 9, initialView: proposalView({ id: 9, items: [{
    ...sourceUpdate, before: { memories: [{ id: 'source-memory', snapshot: snapshot('原正文', { source_msg_ids: [sourceId] }) }] },
  }] }) }));
  assert.ok(upgraded.getByText('未标注'));
  assert.ok(upgraded.getByText('逐条选定'));
});

test('角色卡提案完整展示名称、字段差异和清空，支持批准和撤销', async () => {
  const longText = '完整保留画面要求😀\n'.repeat(900);
  const change = item(91, 'update', {
    before: { character: { id: 'char-a', snapshot: { name: '星野', personality: '安静温柔', greeting: '欢迎回来', image_prompt_other_requirements: '旧要求' } } },
    after: { personality: '活泼温柔', greeting: '', image_prompt_other_requirements: longText },
  });
  const pending = proposalView({ items: [change], summary: '修改星野设定' });
  let state = 'pending';
  const calls = installFetch(call => {
    if (call.url === '/api/characters?include=groups') return json([{ id: 'char-a', name: '星野', personality: state === 'applied' ? '活泼温柔' : '安静温柔' }]);
    state = call.body.action === 'undo' ? 'undone' : 'applied';
    return json({ ...pending, status: 'decided', items: [{ ...change, state }] });
  });
  const view = render(React.createElement(ProposalCard, { proposalId: 7, initialView: pending }));
  assert.ok(view.getByRole('checkbox', { name: '修改角色卡' }));
  assert.ok(view.getByText('角色：星野'));
  assert.equal(view.getByText('性格').parentElement.querySelector('del').textContent, '安静');
  assert.equal(view.getByText('性格').parentElement.querySelector('ins').textContent, '活泼');
  assert.equal(view.getByText('开场白').parentElement.querySelector('del').textContent, '欢迎回来');
  assert.equal(view.getByText('生图其他要求').parentElement.querySelector('ins').textContent, longText);
  fireEvent.click(view.getByRole('button', { name: '批准所选（1）' }));
  await waitFor(() => assert.ok(view.getByText('已生效')));
  await waitFor(() => assert.equal(getCharacterListCache()?.[0]?.personality, '活泼温柔'));
  assert.deepEqual(calls[0].body.approved_item_ids, [91]);
  fireEvent.click(view.getByRole('button', { name: '撤销' }));
  await waitFor(() => assert.ok(view.getByText('已撤销')));
  await waitFor(() => assert.equal(getCharacterListCache()?.[0]?.personality, '安静温柔'));
  assert.deepEqual(calls.filter(call => call.method === 'POST')[1].body, { action: 'undo', item_id: 91 });
});

test('批量角色卡提案逐项显示角色名、字段差异和依据，可以只批准一部分并单独撤销', async () => {
  const edit = (id, characterId, name, from, to, evidence) => item(id, 'update', {
    before: { character: { id: characterId, snapshot: { name, personality: from } } }, after: { personality: to }, evidence,
  });
  const items = [
    edit(96, 'char-a', '星野', '安静', '活泼', { message_ids: ['msg-1'] }),
    edit(97, 'char-b', '白砂', '冷淡', '爱笑', { message_ids: [], owner_quote: '让白砂多笑一笑' }),
  ];
  const pending = proposalView({ character_id: null, items, summary: '统一调整性格' });
  const states = { 96: 'pending', 97: 'pending' };
  const calls = installFetch(call => {
    if (call.url === '/api/characters?include=groups') return json([]);
    if (call.body.action === 'undo') states[call.body.item_id] = 'undone';
    else for (const { id } of items) states[id] = call.body.approved_item_ids.includes(id) ? 'applied' : 'rejected';
    return json({ ...pending, status: 'decided', items: items.map(entry => ({ ...entry, state: states[entry.id] })) });
  });
  const view = render(React.createElement(ProposalCard, { proposalId: 7, initialView: pending }));
  const row = id => within(view.container.querySelector(`[data-proposal-item="${id}"]`));
  assert.ok(row(96).getByText('角色：星野'));
  assert.ok(row(96).getByText('我其实不太爱吃甜的'));
  assert.equal(row(96).getByText('性格').parentElement.querySelector('ins').textContent, '活泼');
  assert.ok(row(97).getByText('角色：白砂'));
  assert.ok(row(97).getByText('让白砂多笑一笑'));
  assert.equal(row(97).getByText('性格').parentElement.querySelector('del').textContent, '冷淡');

  fireEvent.click(row(96).getByRole('checkbox'));
  fireEvent.click(view.getByRole('button', { name: '批准所选（1）' }));
  await waitFor(() => assert.ok(row(97).getByText('已生效')));
  assert.deepEqual(calls[0].body.approved_item_ids, [97]);
  assert.equal(row(96).queryByRole('button', { name: '撤销' }), null);
  fireEvent.click(row(97).getByRole('button', { name: '撤销' }));
  await waitFor(() => assert.ok(row(97).getByText('已撤销')));
  assert.deepEqual(calls.filter(call => call.method === 'POST')[1].body, { action: 'undo', item_id: 97 });
});

test('角色卡工具结果紧跟工具调用显示提案，待批状态由决定事件关闭', () => {
  const messages = [
    { id: 1, role: 'assistant', content: '', tool_calls: [{ id: 'character-call', name: 'create_character_proposal', arguments: '{}' }] },
    { id: 2, role: 'tool', content: '{"ok":true,"proposal_id":42,"pending_items":1}', tool_call_id: 'character-call', tool_name: 'create_character_proposal', tool_ok: true },
  ];
  const items = buildAgentDisplayItems(messages);
  assert.deepEqual(items.map(entry => entry.kind), ['tool', 'proposal']);
  assert.equal(items[1].proposalId, 42);
  assert.equal(hasUndecidedProposal(messages), true);
  assert.equal(hasUndecidedProposal([...messages, { id: 3, role: 'event', event: { kind: 'proposal_decision', proposal_id: 42, items: [] } }]), false);
});

test('消息修改卡片显示发言方和正文差异，批准后作废客户端消息缓存', async () => {
  const { readCachedMessages, writeCachedMessages } = require('../src/lib/chat-message-cache.ts');
  const edit = item(95, 'update', {
    before: { message: { id: 'msg-1', conversation_id: 'conv-1', role: 'assistant', content: '今天去了海边散步。' } },
    after: { content: '今天去了湖边散步。' },
    evidence: { message_ids: [], owner_quote: '把海边改成湖边' },
  });
  const pending = proposalView({ items: [edit], summary: '修正地点' });
  writeCachedMessages('conv-child', { messages: [], hasMore: false, oldestSeq: null });
  installFetch(() => json({ ...pending, status: 'decided', items: [{ ...edit, state: 'applied' }] }));
  const view = render(React.createElement(ProposalCard, { proposalId: 7, initialView: pending }));
  const checkbox = view.getByRole('checkbox', { name: '修改聊天消息' });
  assert.equal(checkbox.checked, true, '有主人原话且没有保真问题的消息修改默认勾选');
  const diff = view.getByText('角色').parentElement.lastElementChild;
  assert.equal(diff.querySelector('del').textContent, '海');
  assert.equal(diff.querySelector('ins').textContent, '湖');
  assert.equal(diff.textContent, '今天去了海湖边散步。');
  assert.ok(readCachedMessages('conv-child'), '待批准时不动缓存');
  fireEvent.click(view.getByRole('button', { name: '批准所选（1）' }));
  await waitFor(() => assert.equal(readCachedMessages('conv-child'), null));
  assert.ok(view.getByText('已生效'));
});

test('片单提案卡片显示新增、修改、恢复、移除，字段前后对照与依据记忆，依据已不成立的项默认不勾选', async () => {
  const entry = (extra = {}) => ({
    id: 'work-mirror', character_id: 'char-a', work_type: 'series', title: '黑镜', aliases: [], status: 'watching',
    rating: '', progress: '第二季第 2 集', note: '', source_memory_ids: [], source_msg_ids: [],
    first_seen_at: '2026-05-01T00:00:00.000Z', dismissed_at: null, created_at: '2026-05-01T00:00:00.000Z', updated_at: '2026-05-01T00:00:00.000Z', ...extra,
  });
  const items = [
    item(201, 'create', {
      before: { work_creation: { character_id: 'char-a' } },
      after: { work_type: 'movie', title: '沙丘', aliases: ['Dune'], status: 'watched', rating: '8.5', progress: '', note: '' },
      evidence: { message_ids: [], memory_ids: ['mem-ok'] },
    }),
    item(202, 'update', {
      before: { work: entry() },
      after: { status: 'watched', progress: '' },
      evidence: { message_ids: [], memory_ids: ['mem-replaced'] },
    }),
    item(203, 'update', {
      before: { work: entry({ id: 'work-math', work_type: 'book', title: '三体', status: 'watching', progress: '', dismissed_at: '2026-06-01T00:00:00.000Z' }) },
      after: {},
      evidence: { message_ids: ['msg-1'] },
    }),
    item(204, 'retire', {
      before: { work: entry({ id: 'work-song', work_type: 'game', title: '星露谷物语', status: 'watched', progress: '' }) },
      after: { dismissed: true },
      evidence: { message_ids: ['msg-1'] },
    }),
  ];
  const pending = proposalView({
    items,
    summary: '整理片单',
    evidence_memories: [
      { id: 'mem-ok', content: '用户看完了《沙丘》，打了 8.5 分', status: 'archived', created_at: '2026-05-03 00:00:00', no_longer_true: false },
      { id: 'mem-replaced', content: '用户还在追《黑镜》', status: 'superseded', created_at: '2026-05-04 00:00:00', no_longer_true: true },
    ],
  });
  const view = render(React.createElement(ProposalCard, { proposalId: 7, initialView: pending }));
  const text = id => itemElement(view.container, id).textContent;
  assert.equal(view.getByRole('checkbox', { name: '新增作品' }).checked, true);
  assert.equal(view.getByRole('checkbox', { name: '修改作品' }).checked, false, '依据已不成立的项默认不勾选');
  assert.equal(view.getByRole('checkbox', { name: '恢复作品' }).checked, true);
  assert.equal(view.getByRole('checkbox', { name: '移除作品' }).checked, true);

  assert.ok(text(201).includes('电影《沙丘》'));
  assert.ok(text(201).includes(zh['agent.works.new']), '新增作品的小标题是「新作品」');
  assert.equal(text(201).includes(zh['agent.proposal.new']), false, '不能沿用记忆提案的「新记忆」');
  assert.ok(text(201).includes('别名：Dune'));
  assert.ok(text(201).includes('状态：看过'));
  assert.ok(text(201).includes('评分：8.5'));
  assert.ok(text(201).includes('用户看完了《沙丘》，打了 8.5 分'), '依据记忆显示正文');

  const status = itemElement(view.container, 202).querySelector('[data-work-field="status"]');
  assert.equal(status.querySelector('del').textContent, '在看');
  assert.equal(status.querySelector('ins').textContent, '看过');
  const progress = itemElement(view.container, 202).querySelector('[data-work-field="progress"]');
  assert.equal(progress.querySelector('del').textContent, '第二季第 2 集');
  assert.equal(progress.querySelector('ins').textContent, '—', '清空显示为 —');
  assert.equal(itemElement(view.container, 202).querySelector('[data-work-field="title"]') === null, true, '没改的字段不列出');
  assert.equal(itemElement(view.container, 202).querySelector('[data-flag="invalid-evidence"]') !== null, true);
  assert.ok(text(202).includes('mem-replaced'));
  assert.ok(text(202).includes('已不成立'));

  assert.ok(text(203).includes('书《三体》'));
  assert.ok(text(203).includes('状态：在读'), '书的状态按读过、在读、想读显示');
  assert.ok(text(203).includes(zh['agent.works.restoreHint']));
  assert.ok(text(204).includes('游戏《星露谷物语》'));
  assert.ok(text(204).includes(zh['agent.works.retireHint']));
});

test('预设提案卡片逐处显示定位替换、剥离设置与脚本风险提示，脚本与关闭 marker 默认不勾选', () => {
  const filler = '中间不变的十万字占位。'.repeat(200);
  const items = [
    item(301, 'update', {
      before: {
        preset_entry: {
          preset_id: 'preset-1', preset_name: '星夜预设',
          entry: { id: 'e-1', name: '旧条目名', enabled: false, content: `开头旧词${filler}结尾旧词`, is_marker: false },
        },
      },
      after: {
        name: '新条目名',
        enabled: true,
        content: `开头新词${filler}结尾新词`,
        edits: [
          { old_text: '开头旧词', new_text: '开头新词' },
          { old_text: '结尾旧词', new_text: '结尾新词' },
        ],
      },
      evidence: { message_ids: [], owner_quote: '把预设条目的首尾改一下' },
    }),
    item(302, 'update', {
      before: {
        preset_entry: {
          preset_id: 'preset-1', preset_name: '星夜预设',
          entry: { id: 'e-marker', name: '聊天历史', enabled: true, content: '', is_marker: true },
        },
      },
      after: { enabled: false },
      evidence: { message_ids: [], owner_quote: '先关掉聊天历史占位' },
    }),
    item(303, 'update', {
      before: {
        preset_settings: { preset_id: 'preset-1', preset_name: '星夜预设', story_plot_strip: false, strip_tags: ['thought'] },
      },
      after: { story_plot_strip: true, strip_tags: ['thought', '#ooc'] },
      evidence: { message_ids: [], owner_quote: '开启剥离并过滤 ooc' },
    }),
    item(304, 'update', {
      before: {
        preset_script: {
          preset_id: 'preset-1', preset_name: '星夜预设',
          path: 'FinalRequestProcessing.script', label: '请求改写脚本', content: 'const mode = "strict";',
        },
      },
      after: {
        content: 'const mode = "loose";',
        edits: [{ old_text: '"strict"', new_text: '"loose"' }],
      },
      evidence: { message_ids: [], owner_quote: '放宽脚本里的 mode' },
    }),
  ];
  const view = render(React.createElement(ProposalCard, {
    proposalId: 7,
    initialView: proposalView({ character_id: null, items, summary: '调整星夜预设' }),
  }));

  assert.equal(checkbox(view.container, 301).checked, true, '普通预设条目带主人原话默认勾选');
  assert.equal(checkbox(view.container, 302).checked, false, '关闭 marker 默认不勾选');
  assert.equal(checkbox(view.container, 303).checked, true, '剥离设置带主人原话默认勾选');
  assert.equal(checkbox(view.container, 304).checked, false, '脚本项默认不勾选');

  const entryEl = itemElement(view.container, 301);
  assert.ok(entryEl.textContent.includes('修改预设条目'));
  assert.ok(entryEl.textContent.includes('预设：星夜预设'));
  assert.ok(entryEl.textContent.includes('条目：旧条目名'));
  assert.equal(entryEl.querySelector('[data-preset-field="name"] del').textContent, '旧条目名');
  assert.equal(entryEl.querySelector('[data-preset-field="name"] ins').textContent, '新条目名');
  assert.equal(entryEl.querySelector('[data-preset-field="enabled"] del').textContent, '关闭');
  assert.equal(entryEl.querySelector('[data-preset-field="enabled"] ins').textContent, '开启');
  assert.ok(entryEl.textContent.includes('第 1 处'));
  assert.ok(entryEl.textContent.includes('第 2 处'));
  assert.equal(entryEl.querySelector('[data-preset-edit="1"] del').textContent, '旧');
  assert.equal(entryEl.querySelector('[data-preset-edit="1"] ins').textContent, '新');
  assert.equal(entryEl.textContent.includes('十万字占位'), false, '只逐处显示 edits，不把中间整段正文渲染进卡片');

  const markerEl = itemElement(view.container, 302);
  assert.ok(markerEl.querySelector('[data-flag="disables-marker"]'));

  const settingsEl = itemElement(view.container, 303);
  assert.ok(settingsEl.textContent.includes('修改预设标签剥离'));
  assert.equal(settingsEl.querySelector('[data-preset-field="story_plot_strip"] del').textContent, '关闭');
  assert.equal(settingsEl.querySelector('[data-preset-field="story_plot_strip"] ins').textContent, '开启');
  assert.equal(settingsEl.querySelector('[data-preset-field="strip_tags"] del').textContent, 'thought');
  assert.equal(settingsEl.querySelector('[data-preset-field="strip_tags"] ins').textContent, 'thought, #ooc');

  const scriptEl = itemElement(view.container, 304);
  assert.ok(scriptEl.textContent.includes('修改预设脚本'));
  assert.ok(scriptEl.textContent.includes('脚本：请求改写脚本'));
  assert.ok(scriptEl.querySelector('[data-flag="preset-script"]'));
  assert.equal(scriptEl.querySelector('[data-preset-script-hint]').textContent, zh['agent.proposal.presetScriptHint']);

  const messages = [
    { id: 1, role: 'assistant', content: '', tool_calls: [{ id: 'preset-call', name: 'create_preset_proposal', arguments: '{}' }] },
    { id: 2, role: 'tool', content: '{"ok":true,"proposal_id":88,"pending_items":1}', tool_call_id: 'preset-call', tool_name: 'create_preset_proposal', tool_ok: true },
  ];
  assert.deepEqual(buildAgentDisplayItems(messages).map(entry => entry.kind), ['tool', 'proposal']);
  assert.equal(hasUndecidedProposal(messages), true);
  assert.equal(hasUndecidedProposal([...messages, { id: 3, role: 'event', event: { kind: 'proposal_decision', proposal_id: 88, items: [] } }]), false);
});

test('预设提案卡片支持新增条目、删除条目、结构字段变化及删除 marker 警示', () => {
  const items = [
    item(311, 'create', {
      before: { preset_entry_creation: { preset_id: 'preset-1', preset_name: '星夜预设', id: 'new-e-1' } },
      after: {
        name: '语气强化', role: 'user', content: '保持温柔。', enabled: true,
        is_marker: false, marker_key: null, injection_position: 1, injection_depth: 2, injection_order: 50, sort_order: 15,
      },
      evidence: { message_ids: [], owner_quote: '新增一个聊天中注入的语气条目' },
    }),
    item(312, 'retire', {
      before: {
        preset_entry_deletion: {
          preset_id: 'preset-1', preset_name: '星夜预设',
          entry: {
            id: 'del-e-1', name: '旧条目', role: 'system', content: '要删掉的正文。', is_marker: false, marker_key: null,
            is_system_prompt: false, injection_position: 0, injection_depth: 4, injection_order: 100,
            forbid_overrides: false, injection_trigger: [], enabled: true, sort_order: 5, created_at: '2026-11-01T00:00:00.000Z', updated_at: '2026-11-01T00:00:00.000Z',
          },
        },
      },
      after: { deleted: true },
      evidence: { message_ids: [], owner_quote: '删掉旧条目' },
    }),
    item(313, 'retire', {
      before: {
        preset_entry_deletion: {
          preset_id: 'preset-1', preset_name: '星夜预设',
          entry: {
            id: 'del-marker', name: '聊天历史', role: 'system', content: '', is_marker: true, marker_key: 'chatHistory',
            is_system_prompt: false, injection_position: 0, injection_depth: 4, injection_order: 100,
            forbid_overrides: false, injection_trigger: [], enabled: true, sort_order: 3, created_at: '2026-11-01T00:00:00.000Z', updated_at: '2026-11-01T00:00:00.000Z',
          },
        },
      },
      after: { deleted: true },
      evidence: { message_ids: [], owner_quote: '删掉聊天历史占位' },
    }),
    item(314, 'update', {
      before: {
        preset_entry: {
          preset_id: 'preset-1', preset_name: '星夜预设',
          entry: {
            id: 'struct-e-1', name: '结构条目', role: 'system', content: '原文', enabled: true,
            is_marker: false, marker_key: null, injection_position: 0, injection_depth: 4, injection_order: 100, sort_order: 10,
          },
        },
      },
      after: { role: 'user', sort_order: 30, injection_position: 1, injection_depth: 2 },
      evidence: { message_ids: [], owner_quote: '把结构条目改成聊天中深度 2' },
    }),
  ];
  const view = render(React.createElement(ProposalCard, {
    proposalId: 7,
    initialView: proposalView({ character_id: null, items, summary: '增删改预设条目结构' }),
  }));

  assert.equal(checkbox(view.container, 311).checked, true);
  assert.equal(checkbox(view.container, 312).checked, true);
  assert.equal(checkbox(view.container, 313).checked, false, '删除 marker 默认不勾选');
  assert.equal(checkbox(view.container, 314).checked, true);

  const createEl = itemElement(view.container, 311);
  assert.ok(createEl.textContent.includes('新增预设条目'));
  assert.ok(createEl.textContent.includes('条目：语气强化'));
  assert.ok(createEl.textContent.includes('保持温柔。'));
  assert.ok(createEl.textContent.includes('注入深度：2'));

  const delEl = itemElement(view.container, 312);
  assert.ok(delEl.textContent.includes('删除预设条目'));
  assert.ok(delEl.textContent.includes('要删掉的正文。'));
  assert.ok(delEl.textContent.includes(zh['agent.proposal.presetDeleteHint']));

  assert.ok(itemElement(view.container, 313).querySelector('[data-flag="disables-marker"]'));

  const structEl = itemElement(view.container, 314);
  assert.equal(structEl.querySelector('[data-preset-field="role"] del').textContent, 'system');
  assert.equal(structEl.querySelector('[data-preset-field="role"] ins').textContent, 'user');
  assert.equal(structEl.querySelector('[data-preset-field="sort_order"] del').textContent, '10');
  assert.equal(structEl.querySelector('[data-preset-field="sort_order"] ins').textContent, '30');
  assert.equal(structEl.querySelector('[data-preset-field="injection_position"] del').textContent, '相对位置');
  assert.equal(structEl.querySelector('[data-preset-field="injection_position"] ins').textContent, '聊天中注入');
  assert.equal(structEl.querySelector('[data-preset-field="injection_depth"] del').textContent, '4');
  assert.equal(structEl.querySelector('[data-preset-field="injection_depth"] ins').textContent, '2');
});

test('任务模型与全局模型系统提示词提案卡片渲染差异、共享提示与默认勾选策略', () => {
  const emptyReasoning = { background_reasoning_by_model: {}, image_prompt_reasoning_by_model: {} };
  const items = [
    item(401, 'update', {
      before: {
        character_task_models: {
          id: 'char-a',
          name: '星野',
          snapshot: {
            background_provider_id: 'prov-old-12345678',
            background_model: 'old-bg-model',
            image_prompt_model: '',
            background_reasoning_by_model: { 'old-bg-model': 'high', 'keep-model': 'low' },
            image_prompt_reasoning_by_model: { 'img-keep': 'medium' },
          },
          provider_names: { 'prov-old-12345678': '旧接口', 'prov-new-12345678': '新接口' },
        },
      },
      after: {
        background_provider_id: 'prov-new-12345678',
        background_model: '',
        image_prompt_model: 'img-pro-model',
        background_reasoning_by_model: { 'main-model': 'medium', 'old-bg-model': null },
        image_prompt_reasoning_by_model: { 'img-pro-model': 'xhigh' },
      },
      evidence: { message_ids: ['msg-1'] },
    }),
    item(402, 'update', {
      before: {
        task_model_prompt: {
          kind: 'background',
          model: 'main-model',
          existed: true,
          content: '你是严谨的提取器，只输出 JSON。',
          affected_characters: [{ id: 'char-a', name: '星野' }, { id: 'char-c', name: '白砂' }],
        },
      },
      after: {
        content: '你是温柔的提取器，只输出 JSON。',
        edits: [{ old_text: '严谨', new_text: '温柔' }],
      },
      evidence: { message_ids: [], owner_quote: '把提取器提示词改温柔一点' },
    }),
    item(403, 'update', {
      before: {
        task_model_prompt: {
          kind: 'image_prompt',
          model: 'img-pro-model',
          existed: true,
          content: '旧的生图提示词模板',
          affected_characters: [{ id: 'char-a', name: '星野' }],
        },
      },
      after: { content: '' },
      evidence: { message_ids: [], note: '无原文依据：清理过时提示词' },
    }),
    item(404, 'update', {
      before: {
        task_model_prompt: {
          kind: 'background',
          model: 'brand-new-model',
          existed: false,
          content: '',
          affected_characters: [],
        },
      },
      after: { content: '全新的后台提示词' },
      evidence: { message_ids: [], owner_quote: '把提取器提示词改温柔一点' },
    }),
  ];
  const view = render(React.createElement(ProposalCard, {
    proposalId: 7,
    initialView: proposalView({ character_id: null, items, summary: '批量调整任务模型' }),
  }));

  assert.equal(checkbox(view.container, 401).checked, true, '角色任务模型修改带消息依据默认勾选');
  assert.equal(checkbox(view.container, 402).checked, false, '全局共享系统提示词默认不勾选，需主人确认');
  assert.equal(checkbox(view.container, 403).checked, false);
  assert.equal(checkbox(view.container, 404).checked, false);

  const charEl = itemElement(view.container, 401);
  assert.ok(charEl.textContent.includes('修改角色任务模型'));
  assert.ok(charEl.textContent.includes('角色：星野'));
  assert.equal(charEl.querySelector('[data-task-model-field="background_provider_id"] del').textContent, '旧接口（prov-old-12345678）');
  assert.equal(charEl.querySelector('[data-task-model-field="background_provider_id"] ins').textContent, '新接口（prov-new-12345678）');
  assert.equal(charEl.querySelector('[data-task-model-field="background_model"] ins').textContent, '回退主聊天模型');
  assert.equal(charEl.querySelector('[data-task-model-field="image_prompt_model"] del').textContent, '跟随后台任务模型');
  assert.equal(charEl.querySelector('[data-task-model-field="image_prompt_model"] ins').textContent, 'img-pro-model');
  assert.equal(charEl.querySelector('[data-task-model-field="background_reasoning_by_model"] [data-reasoning-model="keep-model"]'), null, '未改动的模型不列');
  assert.equal(charEl.querySelector('[data-task-model-field="background_reasoning_by_model"] [data-reasoning-model="main-model"] ins').textContent, 'medium');
  assert.equal(charEl.querySelector('[data-task-model-field="background_reasoning_by_model"] [data-reasoning-model="old-bg-model"] ins').textContent, '移除（恢复默认）');

  const editPromptEl = itemElement(view.container, 402);
  assert.ok(editPromptEl.textContent.includes('修改全局模型系统提示词'));
  assert.ok(editPromptEl.textContent.includes('后台任务系统提示词'));
  assert.ok(editPromptEl.textContent.includes('模型：main-model'));
  // 「按模型全局共享」警告只由上方琥珀警告条展示一次，下方仅紧凑列出受影响角色，不套第二层琥珀框
  assert.ok(editPromptEl.querySelector('[data-flag="global-task-prompt"]').textContent.includes('按模型全局共享'));
  assert.equal(editPromptEl.querySelectorAll('[data-flag="global-task-prompt"]').length, 1);
  assert.equal(editPromptEl.querySelector('[data-task-model-global-hint]'), null);
  assert.ok(editPromptEl.querySelector('[data-task-model-affected]').textContent.includes('星野'));
  assert.ok(editPromptEl.querySelector('[data-task-model-affected]').textContent.includes('白砂'));
  assert.ok(!editPromptEl.querySelector('[data-task-model-affected]').textContent.includes('按模型全局共享'));
  assert.equal(editPromptEl.querySelector('[data-preset-edit="1"] del').textContent, '严谨');
  assert.equal(editPromptEl.querySelector('[data-preset-edit="1"] ins').textContent, '温柔');

  const clearEl = itemElement(view.container, 403);
  assert.ok(clearEl.textContent.includes('生图提示词系统提示词'));
  assert.ok(clearEl.querySelector('[data-task-model-clear-hint]').textContent.includes('img-pro-model'));

  const newEl = itemElement(view.container, 404);
  assert.ok(newEl.textContent.includes('新提示词全文（当前未配置）'));
  assert.ok(newEl.querySelector('[data-task-model-prompt] p').textContent.includes('brand-new-model'));
  assert.ok(newEl.textContent.includes('全新的后台提示词'));

  assert.ok(emptyReasoning);
});

test('全局提示词用 edits 删空全文时同样显示清空警告，只删片段时不显示', () => {
  const promptEdit = (id, oldText, nextContent) => item(id, 'update', {
    before: {
      task_model_prompt: {
        kind: 'background', model: 'main-model', existed: true, content: '只输出 JSON。', affected_characters: [],
      },
    },
    after: { content: nextContent, edits: [{ old_text: oldText, new_text: '' }] },
    evidence: { message_ids: [], owner_quote: '把提取器提示词清掉' },
  });
  const view = render(React.createElement(ProposalCard, {
    proposalId: 7,
    initialView: proposalView({
      character_id: null,
      items: [promptEdit(408, '只输出 JSON。', ''), promptEdit(409, '只', '输出 JSON。')],
    }),
  }));

  const cleared = itemElement(view.container, 408);
  assert.equal(cleared.querySelectorAll('[data-task-model-clear-hint]').length, 1);
  assert.ok(cleared.querySelector('[data-task-model-clear-hint]').textContent.includes('main-model'));
  assert.equal(cleared.querySelector('[data-preset-edit="1"] del').textContent, '只输出 JSON。', '仍显示定位替换的差异');
  assert.equal(itemElement(view.container, 409).querySelector('[data-task-model-clear-hint]'), null);
});

test('任务模型卡片对原型链同名键（toString / valueOf / constructor）只查自有属性，不崩溃也不串值', () => {
  const items = [
    item(405, 'update', {
      before: {
        character_task_models: {
          id: 'char-a',
          name: '星野',
          snapshot: {
            background_provider_id: 'toString', // 不在 provider_names 自有键里，应原样显示 ID 而不是函数
            background_model: 'old',
            image_prompt_model: '',
            background_reasoning_by_model: {}, // 不含 toString / valueOf / constructor
            image_prompt_reasoning_by_model: {},
          },
          provider_names: {}, // 不含 toString
        },
      },
      after: {
        background_provider_id: 'valueOf',
        background_reasoning_by_model: { toString: 'high', valueOf: null, constructor: 'low' },
      },
      evidence: { message_ids: ['msg-1'] },
    }),
  ];
  const view = render(React.createElement(ProposalCard, {
    proposalId: 7,
    initialView: proposalView({ character_id: 'char-a', items, summary: '测试原型链同名模型键' }),
  }));
  const el = itemElement(view.container, 405);
  assert.equal(el.querySelector('[data-task-model-field="background_provider_id"] del').textContent, 'toString');
  assert.equal(el.querySelector('[data-task-model-field="background_provider_id"] ins').textContent, 'valueOf');
  assert.equal(el.querySelector('[data-reasoning-model="toString"] del').textContent, '未设置（默认 default）');
  assert.equal(el.querySelector('[data-reasoning-model="toString"] ins').textContent, 'high');
  assert.equal(el.querySelector('[data-reasoning-model="valueOf"] del').textContent, '未设置（默认 default）');
  assert.equal(el.querySelector('[data-reasoning-model="constructor"] del').textContent, '未设置（默认 default）');
});

test('任务模型缓存刷新：角色任务模型项批准触发角色列表刷新，纯全局提示词项不触发', async () => {
  // 1. 纯 task_model_prompt_update：批准后角色行没变，不应请求 /api/characters?include=groups
  const promptOnly = item(406, 'update', {
    before: {
      task_model_prompt: {
        kind: 'background', model: 'main-model', existed: true, content: '旧', affected_characters: [],
      },
    },
    after: { content: '新' },
    evidence: { message_ids: [], owner_quote: '帮我调整提示词' },
  });
  const pendingPromptOnly = proposalView({ character_id: null, items: [promptOnly] });
  let currentItems = [promptOnly];
  const calls1 = installFetch(call => {
    if (call.url === '/api/characters?include=groups') return json([]);
    assert.equal(call.url, '/api/agent/proposals/7');
    currentItems = [{ ...promptOnly, state: 'applied' }];
    return json({ ...pendingPromptOnly, status: 'decided', items: currentItems });
  });
  const view1 = render(React.createElement(ProposalCard, { proposalId: 7, initialView: pendingPromptOnly }));
  assert.equal(checkbox(view1.container, 406).checked, false, '全局提示词项默认不勾选');
  fireEvent.click(checkbox(view1.container, 406));
  fireEvent.click(view1.getByRole('button', { name: '批准所选（1）' }));
  await waitFor(() => assert.ok(itemElement(view1.container, 406).querySelector('[data-proposal-state="applied"]')));
  assert.equal(calls1.filter(c => c.url === '/api/characters?include=groups').length, 0, '纯全局提示词修改不得触发角色列表刷新');
  cleanup();

  // 2. 同 target='task_model' 下的 character_task_models_update 会改角色行，批准必须刷新角色列表
  const charModelItem = item(407, 'update', {
    before: {
      character_task_models: {
        id: 'char-a', name: '星野',
        snapshot: {
          background_provider_id: '', background_model: 'old', image_prompt_model: '',
          background_reasoning_by_model: {}, image_prompt_reasoning_by_model: {},
        },
        provider_names: {},
      },
    },
    after: { background_model: 'new' },
    evidence: { message_ids: ['msg-1'] },
  });
  const pendingCharModel = proposalView({ character_id: 'char-a', items: [charModelItem] });
  const calls2 = installFetch(call => {
    if (call.url === '/api/characters?include=groups') return json([{ id: 'char-a', name: '星野' }]);
    assert.equal(call.url, '/api/agent/proposals/7');
    return json({ ...pendingCharModel, status: 'decided', items: [{ ...charModelItem, state: 'applied' }] });
  });
  const view2 = render(React.createElement(ProposalCard, { proposalId: 7, initialView: pendingCharModel }));
  fireEvent.click(view2.getByRole('button', { name: '批准所选（1）' }));
  await waitFor(() => assert.equal(calls2.filter(c => c.url === '/api/characters?include=groups').length, 1, '角色任务模型修改生效后应刷新角色列表'));
});

// 会话流的提案工具名单是客户端里的字面量（不能 import 服务端工具表），新增提案工具时容易漏加：
// 漏了卡片不出现在会话里，待决定的提案也拦不住「继续」和压缩。这里按真实工具表逐个核对。
test('every proposal-creating write tool gets an inline card and counts as undecided', () => {
  const NOT_PROPOSAL_TOOLS = new Set(['remember', 'update_task_plan']);
  const proposalTools = AGENT_TOOLS
    .filter(tool => tool.kind === 'write' && !NOT_PROPOSAL_TOOLS.has(tool.name))
    .map(tool => tool.name);
  assert.ok(proposalTools.includes('create_works_proposal'));
  for (const [index, name] of proposalTools.entries()) {
    const proposalId = 500 + index;
    const messages = [
      { id: 1, role: 'assistant', content: '', tool_calls: [{ id: `call-${name}`, name, arguments: '{}' }] },
      { id: 2, role: 'tool', content: JSON.stringify({ ok: true, proposal_id: proposalId, pending_items: 1 }), tool_call_id: `call-${name}`, tool_name: name, tool_ok: true },
    ];
    assert.deepEqual(buildAgentDisplayItems(messages).map(entry => entry.kind), ['tool', 'proposal'], `${name} 没有在会话里显示提案卡片`);
    assert.equal(hasUndecidedProposal(messages), true, `${name} 的待决定提案没有被识别`);
  }
});

test('从零创建角色卡完整展示所有文本，批准及撤销同步角色列表', async () => {
  const fields = {
    name: '暮星', basic_info: '观星者', personality: '温柔好奇', scenario: '夜晚的观测台',
    greeting: '来看看今夜的星星吧。', example_dialogue: '主人：那颗星叫什么？\n暮星：让我陪你一起找。',
    system_prompt: '以暮星的身份回复。', other_info: '', image_tags: 'starry sky', user_image_tags: '',
    image_prompt_other_requirements: '完整保留生图要求😀\n'.repeat(900),
  };
  const creation = item(92, 'create', {
    before: { character_creation: { id: 'new-character' } }, after: fields,
    evidence: { message_ids: [], owner_quote: '创建一个温柔的观星者角色' },
  });
  const pending = proposalView({ character_id: null, items: [creation], summary: '创建暮星角色卡' });
  let state = 'pending';
  const calls = installFetch(call => {
    if (call.url === '/api/characters?include=groups') return json(state === 'applied' ? [{ id: 'new-character', ...fields }] : []);
    assert.equal(call.url, '/api/agent/proposals/7');
    state = call.body.action === 'undo' ? 'undone' : 'applied';
    return json({ ...pending, status: 'decided', items: [{ ...creation, state }] });
  });
  const view = render(React.createElement(ProposalCard, { proposalId: 7, initialView: pending }));
  assert.ok(view.getByRole('checkbox', { name: '创建角色卡' }));
  assert.ok(view.getByText('角色：暮星'));
  for (const [field, value] of Object.entries(fields)) {
    const label = zh[`agent.proposal.field.${field}`];
    assert.equal(view.getByText(label).parentElement.lastElementChild.textContent, value || '—');
  }
  assert.equal(calls.length, 0, '待批准时不创建或刷新角色');
  fireEvent.click(view.getByRole('button', { name: '批准所选（1）' }));
  await waitFor(() => assert.deepEqual(getCharacterListCache()?.map(character => character.id), ['new-character']));
  assert.ok(view.getByText('已生效'));
  assert.deepEqual(calls.find(call => call.method === 'POST').body.approved_item_ids, [92]);
  fireEvent.click(view.getByRole('button', { name: '撤销' }));
  await waitFor(() => assert.deepEqual(getCharacterListCache(), []));
  assert.ok(view.getByText('已撤销'));
  assert.equal(calls.filter(call => call.url === '/api/characters?include=groups').length, 2);
});

test('创建角色工具结果展示提案并等待决定，失败结果不生成卡片', () => {
  const messages = [
    { id: 1, role: 'assistant', content: '', tool_calls: [{ id: 'create-call', name: 'create_character', arguments: '{}' }] },
    { id: 2, role: 'tool', content: '{"ok":true,"proposal_id":43,"pending_items":1}', tool_call_id: 'create-call', tool_name: 'create_character', tool_ok: true },
  ];
  assert.deepEqual(buildAgentDisplayItems(messages).map(entry => entry.kind), ['tool', 'proposal']);
  assert.equal(hasUndecidedProposal(messages), true);
  assert.equal(hasUndecidedProposal([...messages, { id: 3, role: 'event', event: { kind: 'proposal_decision', proposal_id: 43, items: [] } }]), false);
  assert.deepEqual(buildAgentDisplayItems([messages[0], { ...messages[1], content: '{"ok":false,"error":"缺少名称"}', tool_ok: false }]).map(entry => entry.kind), ['tool']);
});

for (const state of ['rejected', 'failed']) {
  test(`创建角色提案 ${state} 时不刷新角色列表`, async () => {
    const creation = item(93, 'create', {
      before: { character_creation: { id: 'not-created' } }, after: { name: '尚未创建' },
    });
    const pending = proposalView({ character_id: null, items: [creation] });
    const calls = installFetch(call => {
      assert.equal(call.url, '/api/agent/proposals/7');
      return json({ ...pending, status: 'decided', items: [{ ...creation, state }] });
    });
    const view = render(React.createElement(ProposalCard, { proposalId: 7, initialView: pending }));
    fireEvent.click(view.getByRole('button', { name: state === 'rejected' ? '全部拒绝' : '批准所选（1）' }));
    await waitFor(() => assert.equal(itemElement(view.container, 93).querySelector('[data-proposal-state]').dataset.proposalState, state));
    assert.equal(calls.length, 1);
    assert.equal(getCharacterListCache(), null);
  });
}

test('a create_memory_proposal result adds a card right after its tool call', () => {
  const base = { tool_calls: null, tool_call_id: null, tool_name: null, tool_ok: null, event: null, created_at: '' };
  const messages = [
    { ...base, id: 1, role: 'user', content: '整理一下' },
    { ...base, id: 2, role: 'assistant', content: '', tool_calls: [
      { id: 'c1', name: 'create_memory_proposal', arguments: '{}' },
      { id: 'c2', name: 'create_memory_proposal', arguments: '{}' },
    ] },
    { ...base, id: 3, role: 'tool', content: '{"ok":true,"proposal_id":7,"pending_items":2}', tool_call_id: 'c1', tool_name: 'create_memory_proposal', tool_ok: true },
    { ...base, id: 4, role: 'tool', content: '{"ok":false,"error":"提案未创建"}', tool_call_id: 'c2', tool_name: 'create_memory_proposal', tool_ok: false },
  ];
  const items = buildAgentDisplayItems(messages);
  assert.deepEqual(items.map(entry => entry.kind), ['user', 'tool', 'proposal', 'tool']);
  assert.equal(items[2].proposalId, 7);
});

test('proposal card parsing accepts the stored first-line JSON with a repeated-call reminder', () => {
  const messages = [
    { id: 1, role: 'assistant', content: '', tool_calls: [{ id: 'repeat-3', name: 'create_memory_proposal', arguments: '{}' }] },
    { id: 2, role: 'tool', content: '{"ok":true,"proposal_id":37}\n\n[提醒] 你已经连续 3 次用相同参数调用 create_memory_proposal，结果不会变化。', tool_call_id: 'repeat-3', tool_name: 'create_memory_proposal', tool_ok: true },
  ];
  const items = buildAgentDisplayItems(messages);
  assert.deepEqual(items.map(entry => entry.kind), ['tool', 'proposal']);
  assert.equal(items[1].proposalId, 37);
  assert.match(items[0].result, /\[提醒\]/, 'the tool result retains its reminder verbatim');
});

test('the card shows changes, flags and evidence; flagged items start unchecked and conflicts have no checkbox', async () => {
  const calls = installFetch(call => {
    if (call.url === proposalUrl && call.method === 'GET') return json(proposalView());
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const view = await renderCard();
  const { container } = view;
  assert.equal(calls.length, 1);

  assert.equal(container.querySelectorAll('input[type="checkbox"]').length, 5);
  assert.equal(checkbox(container, 1).checked, true);
  assert.equal(checkbox(container, 6).checked, true, 'optional evidence left out is not a reason to uncheck');
  assert.equal(checkbox(container, 2).checked, false, 'low confidence');
  assert.equal(checkbox(container, 3).checked, false, 'no source evidence');
  assert.equal(checkbox(container, 4).checked, false, 'the original task already succeeded');
  assert.equal(checkbox(container, 5) === null, true, 'a conflict cannot be selected');

  assert.match(itemElement(container, 2).textContent, /把握 40% · 把握较低/);
  assert.match(itemElement(container, 3).textContent, /无原文依据/);
  assert.match(itemElement(container, 4).textContent, /原提取任务已经成功（写入 2 条），补回可能重复/);
  assert.match(itemElement(container, 4).textContent, /待修复记录 #11/);
  assert.match(itemElement(container, 4).textContent, /原提取任务 #31：已完成，已写入 2 条/);
  assert.match(itemElement(container, 6).textContent, /没有关联的提取任务/);

  const update = itemElement(container, 1);
  assert.deepEqual([...update.querySelectorAll('ins')].map(element => element.textContent), ['不太', '0.7']);
  assert.deepEqual([...update.querySelectorAll('del')].map(element => element.textContent), ['0.5'],
    'the content change is an insertion only; the old importance is struck through');
  assert.match(update.textContent, /重要度0\.5→0\.7/);
  assert.match(update.textContent, /依据：1 条消息/);
  assert.match(update.textContent, /我其实不太爱吃甜的/);
  assert.match(itemElement(container, 4).textContent, /消息 msg-gone 已删除/);
  assert.match(itemElement(container, 3).textContent, /用户每天都喝奶茶/);
  assert.match(itemElement(container, 3).textContent, /退场后不再进入角色聊天/);

  const conflict = itemElement(container, 5);
  assert.match(conflict.textContent, /用户住在海边/);
  assert.match(conflict.textContent, /用户住在山里/);
  assert.match(conflict.textContent, /仅记录/);
  assert.ok(view.getByText('矛盾发现（1），只记录，不会执行'));

  assert.ok(view.getByRole('button', { name: '批准所选（2）' }));
  fireEvent.click(checkbox(container, 2));
  assert.ok(view.getByRole('button', { name: '批准所选（3）' }));
});

test('approving the selection sends checked items and the reason for the rest, then shows each state', async () => {
  const decisions = [];
  const calls = installFetch(call => {
    if (call.url === proposalUrl && call.method === 'GET') return json(proposalView());
    if (call.url === proposalUrl && call.method === 'POST') return json(decidedView());
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const view = await renderCard({ onDecided: continueNext => decisions.push(continueNext) });
  const { container } = view;
  fireEvent.click(checkbox(container, 2));
  fireEvent.change(view.getByLabelText(zh['agent.proposal.rejectReason']), { target: { value: `  ${REJECT_REASON} ` } });
  fireEvent.click(view.getByRole('button', { name: '批准所选（3）' }));

  await view.findByText('已处理');
  assert.deepEqual(calls.find(call => call.method === 'POST').body, {
    action: 'apply',
    approved_item_ids: [1, 2, 6],
    rejected_items: [{ id: 3, reason: REJECT_REASON }, { id: 4, reason: REJECT_REASON }],
  });
  assert.deepEqual(decisions, [false]);
  assert.equal(container.querySelectorAll('input[type="checkbox"]').length, 0, 'decided items cannot be selected again');
  assert.equal(view.queryByRole('button', { name: '全部拒绝' }), null);
  assert.equal(itemElement(container, 1).querySelector('[data-proposal-state]').textContent, '已生效');
  assert.match(itemElement(container, 3).textContent, /已拒绝/);
  assert.match(itemElement(container, 3).textContent, new RegExp(`拒绝原因：${REJECT_REASON}`));
  assert.equal(view.getAllByRole('button', { name: '撤销' }).length, 3, 'only applied items can be undone');
});

test('approve and continue asks for the next turn; reject all approves nothing', async () => {
  const decisions = [];
  const calls = installFetch(call => {
    if (call.url === proposalUrl && call.method === 'GET') return json(proposalView());
    if (call.url === proposalUrl && call.method === 'POST') return json(decidedView());
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const first = await renderCard({ onDecided: continueNext => decisions.push(continueNext) });
  fireEvent.click(first.getByRole('button', { name: '批准并继续' }));
  await first.findByText('已处理');
  assert.deepEqual(calls.filter(call => call.method === 'POST')[0].body, { action: 'apply', approved_item_ids: [1, 6], rejected_items: [] });
  assert.deepEqual(decisions, [true]);
  cleanup();

  const second = await renderCard({ onDecided: continueNext => decisions.push(continueNext) });
  fireEvent.click(second.getByRole('button', { name: '全部拒绝' }));
  await second.findByText('已处理');
  assert.deepEqual(calls.filter(call => call.method === 'POST')[1].body, { action: 'apply', approved_item_ids: [], rejected_items: [] });
  assert.deepEqual(decisions, [true, false]);
});

test('while the agent runs the card can be reviewed but not decided', async () => {
  installFetch(call => {
    if (call.url === proposalUrl && call.method === 'GET') return json(proposalView());
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const view = await renderCard({ busy: true });
  assert.ok(view.getByText('Agent 正在运行，结束后才能批准。'));
  for (const name of ['批准所选（2）', '批准并继续', '全部拒绝']) {
    assert.equal(view.getByRole('button', { name }).disabled, true, name);
  }
  assert.equal(checkbox(view.container, 2).disabled, false, 'selection still works');
});

test('a proposal decided elsewhere reloads to show its real state; a busy session does not', async () => {
  let decided = false;
  const calls = installFetch(call => {
    if (call.url === proposalUrl && call.method === 'GET') return json(decided ? decidedView() : proposalView());
    if (call.url === proposalUrl && call.method === 'POST') {
      if (calls.filter(entry => entry.method === 'POST').length === 1) {
        return json({ error: '这个会话正在运行，请先停止', code: 'agent_busy' }, 409);
      }
      decided = true;
      return json({ error: '这份提案已经处理过' }, 409);
    }
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const view = await renderCard();
  fireEvent.click(view.getByRole('button', { name: '批准所选（2）' }));
  await view.findByText('提交失败：这个会话正在运行，请先停止');
  assert.equal(calls.filter(call => call.method === 'GET').length, 1, 'busy is not a reason to reload');
  assert.ok(view.getByRole('button', { name: '批准所选（2）' }), 'the selection is kept for a retry');

  fireEvent.click(view.getByRole('button', { name: '批准所选（2）' }));
  await view.findByText('提交失败：这份提案已经处理过');
  await view.findByText('已处理');
  assert.equal(calls.filter(call => call.method === 'GET').length, 2);
  assert.equal(view.queryByRole('button', { name: '全部拒绝' }), null);
});

test('undo shows why it was refused, and succeeds once allowed', async () => {
  let refuse = true;
  const calls = installFetch(call => {
    if (call.url === proposalUrl && call.method === 'GET') return json(decidedView());
    if (call.url === proposalUrl && call.method === 'POST') {
      if (refuse) return json({ error: '记忆 m-1 在批准后又被改动，不能撤销' }, 409);
      const next = decidedView();
      next.items = next.items.map(entry => (entry.id === 1 ? { ...entry, state: 'undone', result: { undone_at: '2026-11-03T09:00:00.000Z' } } : entry));
      return json(next);
    }
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const view = await renderCard();
  const target = () => itemElement(view.container, 1);
  fireEvent.click(within(target()).getByRole('button', { name: '撤销' }));
  const alert = await within(target()).findByRole('alert');
  assert.equal(alert.textContent, '无法撤销：记忆 m-1 在批准后又被改动，不能撤销');
  assert.deepEqual(calls.find(call => call.method === 'POST').body, { action: 'undo', item_id: 1 });
  assert.equal(target().querySelector('[data-proposal-state]').textContent, '已生效', 'a refused undo changes nothing');

  refuse = false;
  fireEvent.click(within(target()).getByRole('button', { name: '撤销' }));
  await waitFor(() => assert.equal(target().querySelector('[data-proposal-state]').textContent, '已撤销'));
  assert.equal(within(target()).queryByRole('alert'), null);
  assert.equal(within(target()).queryByRole('button', { name: '撤销' }), null);
  assert.equal(view.getAllByRole('button', { name: '撤销' }).length, 2, 'other applied items stay undoable');
});

test('after a reload the card shows decided states from the server', async () => {
  installFetch(call => {
    if (call.url === proposalUrl && call.method === 'GET') return json(decidedView());
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const view = await renderCard();
  const { container } = view;
  assert.equal(container.querySelectorAll('input[type="checkbox"]').length, 0);
  const states = [...container.querySelectorAll('[data-proposal-state]')].map(element => element.textContent);
  assert.deepEqual(states, ['已生效', '已生效', '已拒绝', '已拒绝', '已生效', '仅记录']);
  assert.equal(view.queryByLabelText(zh['agent.proposal.rejectReason']), null);
});

test('a failed load can be retried', async () => {
  let fail = true;
  installFetch(call => {
    if (call.url === proposalUrl && call.method === 'GET') return fail ? json({ error: '数据库忙' }, 500) : json(proposalView());
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const view = render(React.createElement(ProposalCard, { proposalId: PROPOSAL_ID }));
  await view.findByText('提案加载失败：数据库忙');
  fail = false;
  fireEvent.click(view.getByRole('button', { name: zh['common.retry'] }));
  await view.findByText('整理和甜食有关的记忆');
  assert.equal(checkbox(view.container, 1).checked, true);
});

test('history lists proposals per character, including deleted sessions, without deciding there', async () => {
  const deletedSession = { ...decidedView(), id: 9, session_id: null, summary: '已删除会话里的提案' };
  const pendingElsewhere = proposalView({ id: 8, summary: '还在等批准的提案' });
  const calls = installFetch(call => {
    if (call.url === '/api/characters') return json([{ id: 'char-a', name: '小雪' }, { id: 'char-b', name: '阿岚' }]);
    if (call.url === '/api/agent/proposals?character_id=char-b&limit=20&offset=0') return json({ proposals: [deletedSession], has_more: true });
    if (call.url === '/api/agent/proposals?character_id=char-b&limit=20&offset=1') return json({ proposals: [deletedSession, pendingElsewhere], has_more: false });
    if (call.url === '/api/agent/proposals?character_id=char-a&limit=20&offset=0') return json({ proposals: [], has_more: false });
    if (call.url === '/api/agent/proposals?limit=20&offset=0') return json({ proposals: [deletedSession, pendingElsewhere], has_more: false });
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const view = render(React.createElement(AgentProposalHistory, { defaultCharacterId: 'char-b' }));
  await view.findByText('已删除会话里的提案');
  assert.equal(view.getByLabelText('角色').value, 'char-b');
  assert.ok(view.getByText('来自已删除的会话'));
  assert.equal(view.getAllByRole('button', { name: '撤销' }).length, 3, 'applied items of a deleted session stay undoable');

  fireEvent.click(view.getByRole('button', { name: '加载更多' }));
  await view.findByText('还在等批准的提案');
  assert.equal(view.getAllByText('已删除会话里的提案').length, 1, 'a proposal shifted by paging is not listed twice');
  assert.equal(view.queryByRole('button', { name: '加载更多' }), null);
  assert.equal(view.container.querySelectorAll('input[type="checkbox"]').length, 0, 'history does not decide');
  assert.ok(view.getByText('待批准的项请回到对应会话里处理。'));

  fireEvent.change(view.getByLabelText('角色'), { target: { value: 'char-a' } });
  await view.findByText('这个角色还没有修改历史');
  fireEvent.change(view.getByLabelText('角色'), { target: { value: '' } });
  await view.findByText('已删除会话里的提案');
  assert.ok(view.getByText('还在等批准的提案'));
  assert.equal(calls.filter(call => call.url.startsWith('/api/agent/proposals/')).length, 0, 'cards reuse the listed views');
});

test('history falls back to all characters and handles having none', async () => {
  installFetch(call => {
    if (call.url === '/api/characters') return json([{ id: 'char-a', name: '小雪' }]);
    if (call.url === '/api/agent/proposals?limit=20&offset=0') return json({ proposals: [], has_more: false });
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const first = render(React.createElement(AgentProposalHistory, { defaultCharacterId: 'char-gone' }));
  await first.findByText('还没有修改历史');
  assert.equal(first.getByLabelText('角色').value, '');
  assert.ok(first.getByRole('option', { name: '全部角色' }));
  cleanup();

  installFetch(call => {
    if (call.url === '/api/characters') return json([]);
    if (call.url === '/api/agent/proposals?limit=20&offset=0') return json({ proposals: [], has_more: false });
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const second = render(React.createElement(AgentProposalHistory, { defaultCharacterId: null }));
  await second.findByText('还没有修改历史');
  assert.equal(second.getByRole('option', { name: '全部角色' }).value, '');
});

test('零角色时仍显示已删除会话的新建角色历史', async () => {
  const creation = item(94, 'create', {
    before: { character_creation: { id: 'deleted-character' } }, after: { name: '旧创作' }, state: 'undone',
  });
  const saved = proposalView({ session_id: null, character_id: null, items: [creation], status: 'decided', summary: '已删除会话的新建角色' });
  installFetch(call => {
    if (call.url === '/api/characters') return json([]);
    if (call.url === '/api/agent/proposals?limit=20&offset=0') return json({ proposals: [saved], has_more: false });
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const view = render(React.createElement(AgentProposalHistory, { defaultCharacterId: null }));
  await view.findByText('已删除会话的新建角色');
  assert.ok(view.getByText('创建角色卡'));
  assert.ok(view.getByText('已撤销'));
  assert.equal(view.queryByRole('button', { name: '撤销' }), null);
});

test('已删除会话的新建角色可从全部历史撤销并同步角色列表', async () => {
  const creation = item(94, 'create', {
    before: { character_creation: { id: 'created-character' } }, after: { name: '旧创作' }, state: 'applied',
  });
  const saved = proposalView({ session_id: null, character_id: null, items: [creation], status: 'decided', summary: '已删除会话的新建角色' });
  let undone = false;
  const calls = installFetch(call => {
    if (call.url.split('?')[0] === '/api/characters') return json(undone ? [] : [{ id: 'created-character', name: '旧创作' }]);
    if (call.url === '/api/agent/proposals?limit=20&offset=0') return json({ proposals: [saved], has_more: false });
    if (call.url === '/api/agent/proposals/7' && call.method === 'POST') {
      undone = true;
      return json({ ...saved, items: [{ ...creation, state: 'undone' }] });
    }
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const view = render(React.createElement(AgentProposalHistory, { defaultCharacterId: null }));
  await view.findByText('已删除会话的新建角色');
  assert.ok(view.getByText('创建角色卡'));
  fireEvent.click(view.getByRole('button', { name: '撤销' }));
  await view.findByText('已撤销');
  await waitFor(() => assert.deepEqual(getCharacterListCache(), []));
  assert.equal(calls.filter(call => call.url.split('?')[0] === '/api/characters').length, 2);
});

test('the settings drawer opens change history for the current character', async () => {
  installFetch(call => {
    if (call.url === '/api/characters') return json([{ id: 'char-a', name: '小雪' }, { id: 'char-b', name: '阿岚' }]);
    if (call.url === '/api/agent/proposals?character_id=char-b&limit=20&offset=0') return json({ proposals: [decidedView()], has_more: false });
    // 默认打开的模型页会读设置和接口列表，空对象就够它渲染
    return json({});
  });
  const view = render(React.createElement(AgentSettingsDrawer, { open: true, onClose: () => {}, onModelSaved: () => {}, characterId: 'char-b' }));
  fireEvent.click(await view.findByRole('tab', { name: '修改历史' }));
  await view.findByText('整理和甜食有关的记忆');
  assert.equal(view.getByLabelText('角色').value, 'char-b');
});

test('approve and continue does not follow the user into another session while history reloads', async () => {
  const sessionA = {
    id: 'agent-session-a', title: '会话 A', character_id: 'char-a', conversation_id: null,
    created_at: '2026-11-03T08:00:00.000Z', updated_at: '2026-11-03T08:01:00.000Z',
  };
  const sessionB = {
    id: 'agent-session-b', title: '会话 B', character_id: 'char-a', conversation_id: null,
    created_at: '2026-11-03T08:02:00.000Z', updated_at: '2026-11-03T08:03:00.000Z',
  };
  const base = { tool_calls: null, tool_call_id: null, tool_name: null, tool_ok: null, event: null, created_at: '' };
  const historyA = [
    { ...base, id: 1, role: 'user', content: '整理会话 A' },
    { ...base, id: 2, role: 'assistant', content: '', tool_calls: [{ id: 'c1', name: 'create_memory_proposal', arguments: '{}' }] },
    { ...base, id: 3, role: 'tool', content: `{"ok":true,"proposal_id":${PROPOSAL_ID}}`, tool_call_id: 'c1', tool_name: 'create_memory_proposal', tool_ok: true },
  ];
  const historyB = [{ ...base, id: 4, role: 'assistant', content: '这里是会话 B 的历史回复' }];
  const delayedReload = deferred();
  const reloadStarted = deferred();
  let posted = false;
  let aReads = 0;
  const calls = installFetch(call => {
    if (call.url.startsWith('/api/agent/sessions?')) return json({ sessions: [sessionA, sessionB], has_more: false });
    if (call.url === `/api/agent/sessions/${sessionA.id}`) {
      aReads += 1;
      if (posted && aReads === 2) {
        reloadStarted.resolve();
        return delayedReload.promise;
      }
      return json({ session: sessionA, messages: historyA, running: false });
    }
    if (call.url === `/api/agent/sessions/${sessionB.id}`) return json({ session: sessionB, messages: historyB, running: false });
    if (call.url === '/api/agent/status') return json({ failed_tasks: { extraction: 0, profile: 0, embedding: 0 }, repairable_candidates: 0, recent_errors: 0, recent_error_window_hours: 24, agent: { configured: true, provider_name: '虚构接口', model: 'fake-model' } });
    if (call.url === proposalUrl && call.method === 'GET') return json(proposalView());
    if (call.url === proposalUrl && call.method === 'POST') {
      posted = true;
      return json(decidedView());
    }
    if (call.url === '/api/agent/chat') throw new Error('continued into another session');
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  setSearch(`session=${sessionA.id}`);
  const view = render(React.createElement(AgentPage));
  await view.findByText('整理和甜食有关的记忆');

  await act(async () => {
    fireEvent.click(view.getByRole('button', { name: '批准并继续' }));
    await reloadStarted.promise;
  });
  const sessionBButton = view.getAllByRole('button').find(button => button.textContent.includes('会话 B'));
  assert.ok(sessionBButton);
  fireEvent.click(sessionBButton);
  await view.findByText('这里是会话 B 的历史回复');

  await act(async () => {
    delayedReload.resolve(json({ session: sessionA, messages: historyA, running: false }));
    await new Promise(resolve => setTimeout(resolve, 30));
  });
  assert.equal(calls.some(call => call.url === '/api/agent/chat'), false);
  assert.equal(currentSearch, `session=${sessionB.id}`);
});

test('approve and continue stays cancelled after A to B to A navigation', async () => {
  const sessionA = {
    id: 'agent-session-a', title: '会话 A', character_id: 'char-a', conversation_id: null,
    created_at: '2026-11-03T08:00:00.000Z', updated_at: '2026-11-03T08:01:00.000Z',
  };
  const sessionB = {
    id: 'agent-session-b', title: '会话 B', character_id: 'char-a', conversation_id: null,
    created_at: '2026-11-03T08:02:00.000Z', updated_at: '2026-11-03T08:03:00.000Z',
  };
  const base = { tool_calls: null, tool_call_id: null, tool_name: null, tool_ok: null, event: null, created_at: '' };
  const historyA = [
    { ...base, id: 1, role: 'user', content: '整理会话 A' },
    { ...base, id: 2, role: 'assistant', content: '', tool_calls: [{ id: 'c1', name: 'create_memory_proposal', arguments: '{}' }] },
    { ...base, id: 3, role: 'tool', content: `{"ok":true,"proposal_id":${PROPOSAL_ID}}`, tool_call_id: 'c1', tool_name: 'create_memory_proposal', tool_ok: true },
  ];
  const historyB = [{ ...base, id: 4, role: 'assistant', content: '这里是会话 B 的历史回复' }];
  const delayedReload = deferred();
  const reloadStarted = deferred();
  let posted = false;
  let aReads = 0;
  const calls = installFetch(call => {
    if (call.url.startsWith('/api/agent/sessions?')) return json({ sessions: [sessionA, sessionB], has_more: false });
    if (call.url === `/api/agent/sessions/${sessionA.id}`) {
      aReads += 1;
      if (posted && aReads === 2) {
        reloadStarted.resolve();
        return delayedReload.promise;
      }
      return json({ session: sessionA, messages: historyA, running: false });
    }
    if (call.url === `/api/agent/sessions/${sessionB.id}`) return json({ session: sessionB, messages: historyB, running: false });
    if (call.url === '/api/agent/status') return json({ failed_tasks: { extraction: 0, profile: 0, embedding: 0 }, repairable_candidates: 0, recent_errors: 0, recent_error_window_hours: 24, agent: { configured: true, provider_name: '虚构接口', model: 'fake-model' } });
    if (call.url === proposalUrl && call.method === 'GET') return json(proposalView());
    if (call.url === proposalUrl && call.method === 'POST') {
      posted = true;
      return json(decidedView());
    }
    if (call.url === '/api/agent/chat') throw new Error('continued after returning to the same session');
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  setSearch(`session=${sessionA.id}`);
  const view = render(React.createElement(AgentPage));
  await view.findByText('整理和甜食有关的记忆');

  await act(async () => {
    fireEvent.click(view.getByRole('button', { name: '批准并继续' }));
    await reloadStarted.promise;
  });
  const sessionBButton = view.getAllByRole('button').find(button => button.textContent.includes('会话 B'));
  assert.ok(sessionBButton);
  fireEvent.click(sessionBButton);
  await view.findByText('这里是会话 B 的历史回复');
  const sessionAButton = view.getAllByRole('button').find(button => button.textContent.includes('会话 A'));
  assert.ok(sessionAButton);
  fireEvent.click(sessionAButton);
  await waitFor(() => assert.ok(aReads >= 3));

  await act(async () => {
    delayedReload.resolve(json({ session: sessionA, messages: historyA, running: false }));
    await new Promise(resolve => setTimeout(resolve, 30));
  });
  assert.equal(calls.some(call => call.url === '/api/agent/chat'), false);
  assert.equal(currentSearch, `session=${sessionA.id}`);
});

test('three repeated conflict calls keep all proposal cards and the third reminder', async t => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  __migrateForTests(db);
  __setDbForTests(db);
  t.after(() => {
    __setDbForTests(null);
    db.close();
  });
  const createdAt = '2026-11-03T08:00:00.000Z';
  const insert = (table, row) => {
    const columns = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
      .run(...columns.map(column => row[column]));
  };
  insert('characters', { id: 'char-a', name: '星野' });
  insert('conversations', { id: 'conv-a', character_id: 'char-a', title: '午后' });
  insert('messages', { id: 'msg-a1', conversation_id: 'conv-a', role: 'user', content: '我住在海边', created_at: createdAt });
  for (const [id, content] of [['m-sea', '用户住在海边'], ['m-hill', '用户住在山里']]) {
    insert('memories', {
      id, character_id: 'char-a', category: '基础信息', content, confidence: 0.8, tags: '[]',
      source_msg_ids: '["msg-a1"]', importance: 0.5, status: 'active', pinned: 0,
      metadata: '{}', created_at: createdAt, updated_at: createdAt,
    });
  }
  const session = createAgentSession(db, { character_id: 'char-a', conversation_id: 'conv-a' }, createdAt);
  const proposalArgs = {
    character_id: 'char-a',
    summary: '发现居住地矛盾',
    items: [{
      op: 'report_conflict',
      memory_ids: ['m-sea', 'm-hill'],
      reason: '两条记忆对居住地给出不同事实',
      evidence: { message_ids: ['msg-a1'] },
      confidence: 0.9,
    }],
  };
  let calls = 0;
  const complete = async () => {
    calls += 1;
    if (calls <= 3) {
      return {
        text: '',
        toolCalls: [{ id: `conflict-${calls}`, name: 'create_memory_proposal', arguments: JSON.stringify(proposalArgs) }],
      };
    }
    return { text: '三份矛盾发现都已记录。', toolCalls: [] };
  };
  const settings = {
    ...DEFAULT_SETTINGS,
    api_base: 'http://upstream.test/v1',
    api_key: 'proposal-ui-loop-test-key',
    model: 'proposal-ui-loop-model',
    streaming: false,
  };
  const result = await runAgentTurn({
    db, sessionId: session.id, userContent: '检查矛盾', tools: AGENT_TOOLS, settings, complete,
    now: () => createdAt,
  });
  assert.deepEqual(result, { status: 'done', rounds: 4 });
  const proposalRows = db.prepare('SELECT id, summary FROM agent_proposals ORDER BY id').all();
  const rawMessages = listAgentMessages(db, session.id);
  assert.equal(proposalRows.length, 3, JSON.stringify({
    proposals: proposalRows,
    tools: rawMessages.filter(row => row.role === 'tool').map(row => row.content),
  }));

  const views = listAgentMessages(db, session.id).map(toAgentMessageView);
  const display = buildAgentDisplayItems(views);
  const cards = display.filter(entry => entry.kind === 'proposal');
  assert.equal(cards.length, 3);
  assert.equal(new Set(cards.map(card => card.proposalId)).size, 3);
  const tools = display.filter(entry => entry.kind === 'tool' && entry.name === 'create_memory_proposal');
  assert.equal(tools.length, 3);
  assert.doesNotMatch(tools[0].result, /\[提醒\]/);
  assert.doesNotMatch(tools[1].result, /\[提醒\]/);
  assert.match(tools[2].result, /\[提醒\]/);
});

test('approve and continue on the page reloads the session and starts the next turn', async () => {
  const SESSION = {
    id: 'agent-session-1', title: '整理甜食记忆', character_id: 'char-a', conversation_id: null,
    created_at: '2026-11-03T08:00:00.000Z', updated_at: '2026-11-03T08:01:00.000Z',
  };
  const base = { tool_calls: null, tool_call_id: null, tool_name: null, tool_ok: null, event: null, created_at: '' };
  const history = [
    { ...base, id: 1, role: 'user', content: '帮我整理甜食相关的记忆' },
    { ...base, id: 2, role: 'assistant', content: '', tool_calls: [{ id: 'c1', name: 'create_memory_proposal', arguments: '{}' }] },
    { ...base, id: 3, role: 'tool', content: `{"ok":true,"proposal_id":${PROPOSAL_ID}}`, tool_call_id: 'c1', tool_name: 'create_memory_proposal', tool_ok: true },
  ];
  const decisionEvent = { ...base, id: 4, role: 'event', content: '', event: { kind: 'proposal_decision', proposal_id: PROPOSAL_ID, items: [{ id: 1, state: 'applied' }, { id: 6, state: 'applied' }] } };
  let decided = false;
  const encoder = new TextEncoder();
  const calls = installFetch(call => {
    if (call.url.startsWith('/api/agent/sessions?')) return json({ sessions: [SESSION], has_more: false });
    if (call.url === `/api/agent/sessions/${SESSION.id}`) return json({ session: SESSION, messages: decided ? [...history, decisionEvent] : history, running: false });
    if (call.url === '/api/agent/status') return json({ failed_tasks: { extraction: 0, profile: 0, embedding: 0 }, repairable_candidates: 0, recent_errors: 0, recent_error_window_hours: 24, agent: { configured: true, provider_name: '虚构接口', model: 'fake-model' } });
    if (call.url === proposalUrl && call.method === 'GET') return json(decided ? decidedView() : proposalView());
    if (call.url === proposalUrl && call.method === 'POST') {
      decided = true;
      return json(decidedView());
    }
    if (call.url === '/api/agent/chat') {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: text\ndata: {"text":"好的，接着整理。"}\n\nevent: done\ndata: {"status":"done","rounds":1}\n\n'));
          controller.close();
        },
      }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  setSearch(`session=${SESSION.id}`);
  const view = render(React.createElement(AgentPage));
  await view.findByText('整理和甜食有关的记忆');

  fireEvent.click(view.getByRole('button', { name: '批准并继续' }));
  await waitFor(() => assert.ok(calls.some(call => call.url === '/api/agent/chat')));
  const post = calls.findIndex(call => call.url === proposalUrl && call.method === 'POST');
  const reload = calls.findIndex((call, index) => index > post && call.url === `/api/agent/sessions/${SESSION.id}`);
  const chat = calls.findIndex(call => call.url === '/api/agent/chat');
  assert.ok(post >= 0 && reload > post && chat > reload, 'decide, then reload the session, then start the next turn');
  assert.deepEqual(calls[chat].body, { session_id: SESSION.id, content: '继续' });
  await view.findByText('已处理提案：生效 2 项，拒绝 0 项，跳过 0 项。');
  assert.equal(calls.filter(call => call.url === proposalUrl && call.method === 'GET').length, 1, 'the card keeps its own state across reloads');
});

test('修改已归档或已总结记忆的提案卡片显示原状态标签，活跃记忆不重复显示', async () => {
  const archivedProposal = proposalView({
    items: [
      item(1, 'update', {
        evidence: { message_ids: ['msg-1'] },
        before: { memories: [{ id: 'm-active', snapshot: snapshot('用户喜欢乌龙茶') }] },
        after: { content: '你喜欢乌龙茶' },
      }),
      item(2, 'update', {
        evidence: { message_ids: ['msg-1'] },
        before: { memories: [{ id: 'm-arch', snapshot: snapshot('用户在公园散步', { status: 'archived' }) }] },
        after: { content: '你在公园散步' },
      }),
      item(3, 'update', {
        evidence: { message_ids: ['msg-1'] },
        before: { memories: [{ id: 'm-summ', snapshot: snapshot('用户约定去海边', { status: 'summarized', pinned: true }) }] },
        after: { content: '你约定去海边' },
      }),
    ],
  });
  installFetch(call => {
    if (call.url === proposalUrl && call.method === 'GET') return json(archivedProposal);
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  });
  const view = await renderCard();

  assert.equal(itemElement(view.container, 1).querySelector('[data-memory-status]'), null);
  const archBadge = itemElement(view.container, 2).querySelector('[data-memory-status="archived"]');
  assert.ok(archBadge);
  assert.equal(archBadge.textContent, zh['memory.status.archived']);
  const summBadge = itemElement(view.container, 3).querySelector('[data-memory-status="summarized"]');
  assert.ok(summBadge);
  assert.equal(summBadge.textContent, zh['memory.status.summarized']);
});

test('备用开场白修改与新建角色卡片逐条编号展示差异，空列表显示无', () => {
  const updateItem = item(501, 'update', {
    before: { character: { id: 'char-a', name: '星野', snapshot: { name: '星野', greeting: '主开场', alternate_greetings: ['旧开场A', '保留B'] } } },
    after: { alternate_greetings: ['新开场A', '保留B', '新增C'] },
    evidence: { message_ids: ['msg-1'] },
  });
  const emptyItem = item(502, 'update', {
    before: { character: { id: 'char-b', snapshot: { name: '白砂', alternate_greetings: ['会被清空'] } } },
    after: { alternate_greetings: [] },
  });
  const createItem = item(503, 'create', {
    before: { character_creation: { id: 'ch-new-123' } },
    after: { name: '新角色', alternate_greetings: ['新角备用一'] },
    evidence: { message_ids: [], owner_quote: '创建新角色备用开场' },
  });
  const createEmptyItem = item(504, 'create', {
    before: { character_creation: { id: 'ch-new-456' } },
    after: { name: '空备用角色', alternate_greetings: [] },
  });
  const view = render(React.createElement(ProposalCard, {
    proposalId: 7,
    initialView: proposalView({ items: [updateItem, emptyItem, createItem, createEmptyItem] }),
  }));
  const r501 = within(itemElement(view.container, 501));
  const box501 = r501.getByText('备用开场白').parentElement;
  assert.ok(box501.querySelector('[data-alternate-greetings]'));
  assert.equal(box501.querySelector('[data-alt-greeting="1"] del').textContent, '旧开场A');
  assert.equal(box501.querySelector('[data-alt-greeting="1"] ins').textContent, '新开场A');
  assert.equal(box501.querySelector('[data-alt-greeting="2"] del'), null, '未变化的条目不高亮前后对比');
  assert.match(box501.querySelector('[data-alt-greeting="2"]').textContent, /保留B/);
  assert.match(box501.querySelector('[data-alt-greeting="3"] ins').textContent, /新增C/);

  const r502 = within(itemElement(view.container, 502));
  const box502 = r502.getByText('备用开场白').parentElement;
  assert.equal(box502.querySelector('[data-alt-greeting="1"] del').textContent, '会被清空');
  assert.equal(box502.querySelector('[data-alt-greeting="1"] ins').textContent, '无');

  const r503 = within(itemElement(view.container, 503));
  assert.match(r503.getByText('备用开场白').parentElement.querySelector('[data-alt-greeting="1"]').textContent, /新角备用一/);

  const r504 = within(itemElement(view.container, 504));
  assert.equal(r504.getByText('备用开场白').parentElement.textContent.replace(/\s+/g, ''), '备用开场白无');
});

test('预设基本信息与从零新建预设卡片完整展示字段与条目', () => {
  const info = item(510, 'update', {
    before: { preset_info: { preset_id: 'p-1', preset_name: '旧预设名', name: '旧预设名', description: '旧说明' } },
    after: { name: '新预设名', description: '' },
    evidence: { message_ids: [], owner_quote: '帮我把预设改名并清空说明' },
  });
  const infoEmpty = item(511, 'update', {
    before: { preset_info: { preset_id: 'p-2', preset_name: 'P2', name: 'P2', description: '' } },
    after: { description: '新写的说明' },
  });
  const create = item(512, 'create', {
    before: { preset_creation: { id: 'p-new-1' } },
    after: {
      name: '深夜陪伴预设', description: '夜间专用', story_plot_strip: true, strip_tags: ['thought', '#ooc'],
      entries: [
        { name: '基础规则', role: 'system', content: '保持温柔。', enabled: true, is_marker: false, marker_key: null, injection_position: 0, injection_depth: 4, injection_order: 100, sort_order: 10 },
        { name: '历史占位', role: 'system', content: '', enabled: false, is_marker: true, marker_key: 'chatHistory', injection_position: 0, injection_depth: 4, injection_order: 100, sort_order: 20 },
      ],
    },
    evidence: { message_ids: [], owner_quote: '从零帮我做一个深夜预设' },
  });
  const view = render(React.createElement(ProposalCard, {
    proposalId: 7, initialView: proposalView({ items: [info, infoEmpty, create] }),
  }));

  const r510 = within(itemElement(view.container, 510));
  assert.ok(r510.getByRole('checkbox', { name: '修改预设基本信息' }));
  assert.equal(itemElement(view.container, 510).querySelector('[data-preset-field]') === null, true);
  assert.equal(r510.getByText('新预设名').tagName, 'INS');
  assert.match(r510.getByText('预设说明').parentElement.textContent, /旧说明→无/);

  const r511 = within(itemElement(view.container, 511));
  assert.match(r511.getByText('预设说明').parentElement.textContent, /无→新写的说明/);

  const r512 = within(itemElement(view.container, 512));
  assert.ok(r512.getByRole('checkbox', { name: '创建新预设' }));
  assert.ok(r512.getByText('预设：深夜陪伴预设'));
  assert.ok(r512.getByText('初始条目（2 条）'));
  assert.ok(r512.getByText('1. 基础规则', { exact: false }));
  assert.ok(r512.getByText('chatHistory', { exact: false }));
});

test('角色运行配置、分组重命名与布局、对话属性卡片渲染完整且默认勾选/警示合理', () => {
  const cfg = item(520, 'update', {
    before: {
      character_config: {
        id: 'char-a', name: '星野',
        snapshot: {
          active_preset_id: '__none__', model_preset_bindings: [{ model: 'gpt-old', preset_id: '__none__' }],
          memory_chat_injection_mode: 'full', reply_suggestions_enabled: false,
        },
        preset_names: { 'preset-12345678': '夜间预设' },
      },
    },
    after: {
      active_preset_id: 'preset-12345678',
      model_preset_bindings: [{ model: 'gpt-old', preset_id: 'preset-12345678' }, { model: 'claude-x', preset_id: '__none__' }],
      memory_chat_injection_mode: 'hybrid', reply_suggestions_enabled: true,
    },
    evidence: { message_ids: ['msg-1'] },
  });
  const rename = item(521, 'update', {
    before: { character_group_rename: { id: 'grp-1', name: '旧分组' } },
    after: { name: '新分组' },
    evidence: { message_ids: [], note: '无原文依据：整理分组命名' },
  });
  const layout = item(522, 'update', {
    before: {
      character_group_layout: {
        layout: [{ type: 'group', id: 'grp-old', name: '被解散组', members: ['char-a'] }, { type: 'character', id: 'char-b' }],
        character_names: { 'char-a': '星野', 'char-b': '白砂' },
        summary_action: '新建分组「伙伴」并放入 2 个角色',
      },
    },
    after: {
      layout: [{ type: 'group', id: 'grp-new', name: '伙伴', members: ['char-a', 'char-b'] }],
    },
    evidence: { message_ids: [], owner_quote: '把星野和白砂放进一个分组' },
  });
  const conv = item(523, 'update', {
    before: { conversation: { id: 'cv-1', character_id: 'char-a', character_name: '星野', title: '旧对话名', ignore_memory: false } },
    after: { title: '新对话名', ignore_memory: true },
    evidence: { message_ids: ['msg-1'] },
  });

  const view = render(React.createElement(ProposalCard, {
    proposalId: 7, initialView: proposalView({ items: [cfg, rename, layout, conv] }),
  }));

  const r520 = within(itemElement(view.container, 520));
  assert.ok(r520.getByRole('checkbox', { name: '修改角色运行配置' }));
  assert.match(itemElement(view.container, 520).querySelector('[data-workspace-field="active_preset_id"]').textContent, /不使用预设→夜间预设/);
  assert.match(itemElement(view.container, 520).querySelector('[data-workspace-field="model_preset_bindings"]').textContent, /claude-x → 不使用预设/);
  assert.match(itemElement(view.container, 520).querySelector('[data-workspace-field="memory_chat_injection_mode"]').textContent, /全量（Full）→混合召回（Hybrid）/);
  assert.match(itemElement(view.container, 520).querySelector('[data-workspace-field="reply_suggestions_enabled"]').textContent, /关闭→开启/);

  const r521 = within(itemElement(view.container, 521));
  assert.ok(r521.getByRole('checkbox', { name: '重命名角色分组' }));
  assert.equal(r521.getByRole('checkbox').checked, false, '无原文依据的项默认不勾选');
  assert.ok(r521.getByText('分组：旧分组'));

  const r522 = within(itemElement(view.container, 522));
  assert.ok(r522.getByRole('checkbox', { name: '调整角色分组' }));
  assert.ok(r522.getByText('新建分组「伙伴」并放入 2 个角色'));
  assert.ok(itemElement(view.container, 522).querySelector('[data-layout-view="before"] [data-layout-group="grp-old"]'));
  assert.ok(itemElement(view.container, 522).querySelector('[data-layout-view="after"] [data-layout-group="grp-new"]'));

  const r523 = within(itemElement(view.container, 523));
  assert.ok(r523.getByRole('checkbox', { name: '修改对话属性' }));
  assert.match(itemElement(view.container, 523).querySelector('[data-workspace-field="title"]').textContent, /旧对话名→新对话名/);
  assert.match(itemElement(view.container, 523).querySelector('[data-workspace-field="ignore_memory"]').textContent, /关闭→开启/);
});

test('批次 2 缓存刷新：character_config / 分组重命名 / 分组布局生效与撤销刷新角色列表，对话属性与预设新建不触发', async () => {
  const refreshKinds = ['character_config_update', 'character_group_rename', 'character_group_layout'];
  const noRefreshKinds = ['conversation_update', 'preset_info_update', 'preset_create'];

  const beforeByKind = {
    character_config_update: { character_config: { id: 'char-a', name: '星野', snapshot: { active_preset_id: '__none__', model_preset_bindings: [], memory_chat_injection_mode: 'full', reply_suggestions_enabled: false }, preset_names: {} } },
    character_group_rename: { character_group_rename: { id: 'g-1', name: 'A' } },
    character_group_layout: { character_group_layout: { layout: [{ type: 'character', id: 'char-a' }], character_names: { 'char-a': '星野' }, summary_action: '移动' } },
    conversation_update: { conversation: { id: 'cv-1', character_id: 'char-a', character_name: '星野', title: 'T', ignore_memory: false } },
    preset_info_update: { preset_info: { preset_id: 'p-1', preset_name: 'P', name: 'P', description: '' } },
    preset_create: { preset_creation: { id: 'p-new' } },
  };
  const afterByKind = {
    character_config_update: { reply_suggestions_enabled: true },
    character_group_rename: { name: 'B' },
    character_group_layout: { layout: [{ type: 'group', id: 'g-1', name: 'G', members: ['char-a'] }] },
    conversation_update: { title: 'T2' },
    preset_info_update: { name: 'P2' },
    preset_create: { name: 'NewP', description: '', story_plot_strip: false, strip_tags: [], entries: [] },
  };
  const opByKind = { preset_create: 'create' };

  for (const [index, kind] of [...refreshKinds, ...noRefreshKinds].entries()) {
    const shouldRefresh = refreshKinds.includes(kind);
    const entry = item(600 + index, opByKind[kind] ?? 'update', {
      before: beforeByKind[kind], after: afterByKind[kind],
      evidence: { message_ids: [], owner_quote: '请帮我修改这项设置' },
    });
    let state = 'pending';
    const calls = installFetch(call => {
      if (call.url === '/api/characters?include=groups') return json([]);
      state = call.body.action === 'undo' ? 'undone' : 'applied';
      return json({ ...proposalView({ items: [{ ...entry, state }] }), status: 'decided', items: [{ ...entry, state }] });
    });
    const view = render(React.createElement(ProposalCard, {
      proposalId: 7, initialView: proposalView({ items: [entry] }),
    }));
    fireEvent.click(view.getByRole('button', { name: '批准所选（1）' }));
    await waitFor(() => assert.ok(view.container.querySelector('[data-proposal-state="applied"]')));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
    const afterApplyFetches = calls.filter(c => c.url === '/api/characters?include=groups').length;
    assert.equal(afterApplyFetches > 0, shouldRefresh, `${kind} 批准后的列表刷新行为不符合预期`);

    fireEvent.click(view.getByRole('button', { name: '撤销' }));
    await waitFor(() => assert.ok(view.container.querySelector('[data-proposal-state="undone"]')));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
    const afterUndoFetches = calls.filter(c => c.url === '/api/characters?include=groups').length;
    assert.equal(afterUndoFetches > afterApplyFetches, shouldRefresh, `${kind} 撤销后的列表刷新行为不符合预期`);
    cleanup();
    resetCharacterListCache();
  }
});

test('i18n：中英文 key 集合完全一致且新增卡片 key 无缺失', () => {
  const i18n = require('../src/lib/i18n.ts').default;
  const zhKeys = Object.keys(i18n.zh).sort();
  const enKeys = Object.keys(i18n.en).sort();
  assert.deepEqual(zhKeys, enKeys);
  for (const key of [
    'agent.proposal.field.alternate_greetings', 'agent.proposal.none', 'agent.proposal.presetDescription',
    'agent.proposal.op.presetInfoUpdate', 'agent.proposal.op.presetCreate', 'agent.proposal.op.characterConfigUpdate',
    'agent.proposal.op.characterGroupRename', 'agent.proposal.op.characterGroupLayout', 'agent.proposal.op.conversationUpdate',
    'agent.proposal.config.activePreset', 'agent.proposal.config.layoutBefore', 'agent.proposal.conversationIgnoreMemory',
    'agent.proposal.op.memoryProfileUpdate', 'agent.proposal.op.memoryProfileRollback',
    'agent.proposal.op.behaviorPillCreate', 'agent.proposal.op.behaviorPillUpdate', 'agent.proposal.op.behaviorPillDelete',
    'agent.proposal.op.artistStringCreate', 'agent.proposal.op.artistStringUpdate', 'agent.proposal.op.artistStringDelete',
    'agent.proposal.profile.rollbackTarget', 'agent.proposal.creative.createHint',
    'agent.proposal.profile.threadsReordered', 'agent.proposal.profile.threadsBeforeOrder',
    'agent.proposal.profile.threadsAfterOrder', 'agent.proposal.creative.kindTitle',
  ]) {
    assert.ok(i18n.zh[key] && i18n.en[key], `缺少翻译：${key}`);
  }
});

test('记忆画像编辑、回滚与行为药丸/画师串提案卡片渲染清晰差异且默认勾选合理', () => {
  const snapA = { profile_name: '小星', relationship_state: '朋友', recent_story_state: '刚认识', emotional_baseline: '平静', open_threads: ['周末爬山', '旧话题'], user_profile_summary: '爱茶', pinned_summary: '置顶A' };
  const profEdit = item(701, 'update', {
    before: { memory_profile: { character_id: 'char-a', character_name: '星野', existed: true, snapshot: snapA } },
    after: { relationship_state: '恋人', open_threads: ['周末爬山', '看烟花'] },
    evidence: { message_ids: ['msg-1'] },
  });
  const profInit = item(702, 'update', {
    before: { memory_profile: { character_id: 'char-b', character_name: '白砂', existed: false, snapshot: null } },
    after: { relationship_state: '初识', open_threads: ['第一次见面'] },
    evidence: { message_ids: [], note: '无原文依据' },
  });
  const profRollback = item(703, 'update', {
    before: {
      memory_profile_rollback: {
        character_id: 'char-a', character_name: '星野', current: { ...snapA, relationship_state: '恋人' },
        target_version: { id: 9, version_number: 4, reason: '调整前', created_at: '2026-11-01T08:00:00.000Z', snapshot: snapA },
      },
    },
    after: { version_id: 9 },
    evidence: { message_ids: [], owner_quote: '回滚画像到第四版' },
  });
  const pillCreate = item(704, 'create', {
    before: { creative_item_creation: { kind: 'behavior_pill', id: 'pill-new-1234' } },
    after: { name: '温柔倾听', content: '今晚只听我说' },
    evidence: { message_ids: [], owner_quote: '加一个温柔倾听药丸' },
  });
  const pillUpdate = item(705, 'update', {
    before: { creative_item: { kind: 'behavior_pill', item: { id: 'pill-1', name: '旧药丸', content: '旧内容' } } },
    after: { name: '新药丸', content: '新内容' },
  });
  const pillDelete = item(706, 'retire', {
    before: { creative_item_deletion: { kind: 'behavior_pill', item: { id: 'pill-2', name: '删除药丸', content: '将被删掉' } } },
    after: { deleted: true },
  });
  const artistUpdate = item(707, 'update', {
    before: { creative_item: { kind: 'artist_string', item: { id: 'art-1', name: '厚涂', tags: 'oil painting' } } },
    after: { tags: 'watercolor' },
    evidence: { message_ids: [], owner_quote: '改一下画师串' },
  });
  const artistDelete = item(708, 'retire', {
    before: { creative_item_deletion: { kind: 'artist_string', item: { id: 'art-2', name: '赛璐璐', tags: 'cel shading' } } },
    after: { deleted: true },
  });

  const view = render(React.createElement(ProposalCard, {
    proposalId: 7,
    initialView: proposalView({ items: [profEdit, profInit, profRollback, pillCreate, pillUpdate, pillDelete, artistUpdate, artistDelete] }),
  }));

  const r701 = within(itemElement(view.container, 701));
  assert.ok(r701.getByRole('checkbox', { name: '修改记忆画像' }));
  assert.equal(r701.getByRole('checkbox').checked, true);
  assert.match(itemElement(view.container, 701).querySelector('[data-profile-field="relationship_state"]').textContent, /朋友.*恋人/s);
  const threads701 = itemElement(view.container, 701).querySelector('[data-open-threads]');
  assert.ok(threads701.querySelector('[data-thread-state="removed"]').textContent.includes('旧话题'));
  assert.ok(threads701.querySelector('[data-thread-state="added"]').textContent.includes('看烟花'));

  const r702 = within(itemElement(view.container, 702));
  assert.ok(r702.getByRole('checkbox', { name: '修改记忆画像' }));
  assert.equal(r702.getByRole('checkbox').checked, false, '无原文依据默认不勾选');
  assert.ok(itemElement(view.container, 702).querySelector('[data-profile-init]'));

  const r703 = within(itemElement(view.container, 703));
  assert.ok(r703.getByRole('checkbox', { name: '回滚记忆画像' }));
  assert.ok(r703.getByText('回滚到目标版本 v4（#9）', { exact: false }));
  assert.match(itemElement(view.container, 703).querySelector('[data-profile-field="relationship_state"]').textContent, /恋人.*朋友/s);

  const r704 = within(itemElement(view.container, 704));
  assert.ok(r704.getByRole('checkbox', { name: '新增行为药丸' }));
  assert.match(r704.getByText('行为药丸：温柔倾听').textContent, /温柔倾听/);

  const r705 = within(itemElement(view.container, 705));
  assert.ok(r705.getByRole('checkbox', { name: '修改行为药丸' }));
  assert.match(itemElement(view.container, 705).querySelector('[data-creative-name]').textContent, /旧药丸→新药丸/);

  const r706 = within(itemElement(view.container, 706));
  assert.ok(r706.getByRole('checkbox', { name: '删除行为药丸' }));
  assert.ok(r706.getByText('行为药丸：删除药丸'));

  const r707 = within(itemElement(view.container, 707));
  assert.ok(r707.getByRole('checkbox', { name: '修改画师串' }));

  const r708 = within(itemElement(view.container, 708));
  assert.ok(r708.getByRole('checkbox', { name: '删除画师串' }));
  assert.ok(r708.getByText('画师串预设：赛璐璐'));
});

test('记忆画像/创作配置新项不触发侧边栏角色列表刷新', async () => {
  const samples = [
    item(711, 'update', {
      before: { memory_profile: { character_id: 'char-a', character_name: '星野', existed: true, snapshot: { profile_name: '', relationship_state: '朋友', recent_story_state: '', emotional_baseline: '', open_threads: [], user_profile_summary: '', pinned_summary: '' } } },
      after: { relationship_state: '恋人' },
      evidence: { message_ids: [], owner_quote: '把关系改成恋人' },
    }),
    item(712, 'create', {
      before: { creative_item_creation: { kind: 'behavior_pill', id: 'pill-new-5678' } },
      after: { name: '新丸', content: '新内容' },
      evidence: { message_ids: [], owner_quote: '加一个新药丸' },
    }),
  ];
  for (const entry of samples) {
    let state = 'pending';
    const calls = installFetch(call => {
      if (call.url === '/api/characters?include=groups') return json([]);
      state = call.body.action === 'undo' ? 'undone' : 'applied';
      return json({ ...proposalView({ items: [{ ...entry, state }] }), status: 'decided', items: [{ ...entry, state }] });
    });
    const view = render(React.createElement(ProposalCard, {
      proposalId: 7, initialView: proposalView({ items: [entry] }),
    }));
    fireEvent.click(view.getByRole('button', { name: '批准所选（1）' }));
    await waitFor(() => assert.ok(view.container.querySelector('[data-proposal-state="applied"]')));
    fireEvent.click(view.getByRole('button', { name: '撤销' }));
    await waitFor(() => assert.ok(view.container.querySelector('[data-proposal-state="undone"]')));
    assert.equal(calls.filter(c => c.url === '/api/characters?include=groups').length, 0);
    cleanup();
    resetCharacterListCache();
  }
});

test('R4：新建预设卡片展示注入位置，聊天中注入时额外展示深度与顺序，非默认参数渲染明显不同', () => {
  const makeItem = (id, depth, order, pos = 1) => item(id, 'create', {
    before: { preset_creation: { id: `p-${id}` } },
    after: {
      name: `预设${id}`, description: '', story_plot_strip: false, strip_tags: [],
      entries: [
        { name: '默认注入条目', role: 'system', content: '正文A', enabled: true, is_marker: false, marker_key: null, injection_position: 0, injection_depth: 4, injection_order: 100, sort_order: 10 },
        { name: '聊天注入条目', role: 'user', content: '正文B', enabled: true, is_marker: false, marker_key: null, injection_position: pos, injection_depth: depth, injection_order: order, sort_order: 20 },
      ],
    },
    evidence: { message_ids: [], owner_quote: '帮我建预设' },
  });
  const defaultItem = makeItem(701, 4, 100);
  const customItem = makeItem(702, 0, 321);
  const view = render(React.createElement(ProposalCard, {
    proposalId: 7, initialView: proposalView({ items: [defaultItem, customItem] }),
  }));

  const r701 = itemElement(view.container, 701);
  const r702 = itemElement(view.container, 702);
  const e1Default = r701.querySelector('[data-preset-initial-entry="1"] [data-preset-entry-meta="1"]').textContent;
  const e2Default = r701.querySelector('[data-preset-initial-entry="2"] [data-preset-entry-meta="2"]').textContent;
  const e2Custom = r702.querySelector('[data-preset-initial-entry="2"] [data-preset-entry-meta="2"]').textContent;

  assert.ok(e1Default.includes('注入位置：相对位置'), `相对位置条目必须展示注入位置：${e1Default}`);
  assert.ok(!e1Default.includes('注入深度'), '非聊天中注入的条目不应展示深度');
  assert.ok(!e1Default.includes('注入顺序'), '非聊天中注入的条目不应展示顺序');

  assert.ok(e2Default.includes('注入位置：聊天中注入'));
  assert.ok(e2Default.includes('注入深度：4'));
  assert.ok(e2Default.includes('注入顺序：100'));

  assert.ok(e2Custom.includes('注入位置：聊天中注入'));
  assert.ok(e2Custom.includes('注入深度：0'));
  assert.ok(e2Custom.includes('注入顺序：321'));
  assert.notEqual(e2Custom, e2Default, '非默认注入参数渲染结果必须与默认注入参数明显不同');

  // 仅改位置为相对位置时，同样隐藏深度与顺序
  const pos0Item = makeItem(703, 9, 321, 0);
  const view2 = render(React.createElement(ProposalCard, {
    proposalId: 8, initialView: proposalView({ id: 8, items: [pos0Item] }),
  }));
  const e2Pos0 = itemElement(view2.container, 703).querySelector('[data-preset-initial-entry="2"] [data-preset-entry-meta="2"]').textContent;
  assert.ok(e2Pos0.includes('注入位置：相对位置'));
  assert.ok(!e2Pos0.includes('注入深度'));
});

test('对话属性批准与撤销定向同步 character-context-cache（不刷新角色列表、不清空消息缓存）', async () => {
  const {
    writeCharacterContext, readCharacterContext, characterContextStore,
  } = require('../src/lib/character-context-cache.ts');
  const { writeCachedMessages, readCachedMessages, chatMessageStore } = require('../src/lib/chat-message-cache.ts');
  chatMessageStore.clear();
  writeCachedMessages('cv-cache-1', { messages: [{ id: 'm-cache-1', conversation_id: 'cv-cache-1', role: 'user', content: '缓存消息', created_at: '2027-01-01' }], hasMore: false, oldestSeq: 1 });

  const convCacheKey = 'char-cache-a';
  writeCharacterContext(convCacheKey, {
    conversations: [
      { id: 'cv-cache-1', character_id: convCacheKey, title: '缓存原标题', ignore_memory: 0, sort_order: 0, created_at: '2027-01-01', updated_at: '2027-01-01' },
      { id: 'cv-cache-other', character_id: convCacheKey, title: '别动我', ignore_memory: 1, sort_order: 1, created_at: '2027-01-01', updated_at: '2027-01-01' },
    ],
    memories: [],
  });

  const editItem = item(710, 'update', {
    before: { conversation: { id: 'cv-cache-1', character_id: convCacheKey, character_name: '缓存角色', title: '缓存原标题', ignore_memory: false } },
    after: { title: '批准后的新标题', ignore_memory: true },
    evidence: { message_ids: ['msg-1'] },
  });
  const pending = proposalView({ character_id: convCacheKey, items: [editItem] });
  let state = 'pending';
  const calls = installFetch(call => {
    if (call.url === '/api/characters?include=groups') return json([]);
    state = call.body.action === 'undo' ? 'undone' : 'applied';
    return json({ ...pending, status: 'decided', items: [{ ...editItem, state }] });
  });

  const view = render(React.createElement(ProposalCard, { proposalId: 7, initialView: pending }));
  fireEvent.click(view.getByRole('button', { name: '批准所选（1）' }));
  await waitFor(() => assert.ok(view.container.querySelector('[data-proposal-state="applied"]')));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });

  let snap = readCharacterContext(convCacheKey);
  assert.equal(snap.conversations.find(c => c.id === 'cv-cache-1').title, '批准后的新标题', '批准后缓存 title 已同步');
  assert.equal(snap.conversations.find(c => c.id === 'cv-cache-1').ignore_memory, 1, '批准后缓存 ignore_memory 已同步为 1');
  assert.ok(readCachedMessages('cv-cache-1'), '批准后消息缓存未被清空');
  assert.equal(snap.conversations.find(c => c.id === 'cv-cache-other').title, '别动我', '同角色其他对话不受影响');
  assert.equal(calls.filter(c => c.url === '/api/characters?include=groups').length, 0, '对话属性变更不触发角色列表请求');

  fireEvent.click(view.getByRole('button', { name: '撤销' }));
  await waitFor(() => assert.ok(view.container.querySelector('[data-proposal-state="undone"]')));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });

  snap = readCharacterContext(convCacheKey);
  assert.equal(snap.conversations.find(c => c.id === 'cv-cache-1').title, '缓存原标题', '撤销后缓存 title 还原');
  assert.equal(snap.conversations.find(c => c.id === 'cv-cache-1').ignore_memory, 0, '撤销后缓存 ignore_memory 还原为 0');
  assert.ok(readCachedMessages('cv-cache-1'), '撤销后消息缓存未被清空');
  assert.equal(calls.filter(c => c.url === '/api/characters?include=groups').length, 0, '撤销对话属性同样不触发角色列表请求');
  characterContextStore.clear();
  chatMessageStore.clear();
});

test('分组布局摘要优先按 action 用当前语言渲染（英文界面不输出中文摘要），前后布局显示全部友好角色名', () => {
  const layoutItem = item(720, 'update', {
    before: {
      character_group_layout: {
        layout: [
          { type: 'group', id: 'g1', name: 'Daily', members: ['char-alpha', 'char-beta'] },
          { type: 'character', id: 'char-gamma' },
        ],
        character_names: { 'char-alpha': 'Aster', 'char-beta': 'Briar', 'char-gamma': 'Cyan' },
        moved_character_ids: ['char-alpha'],
        action: { kind: 'move_to_group', count: 1, group_name: 'Night Owls' },
        // 故意放一条中文 summary_action：前端有 action 时必须优先用 i18n 而不是这条中文
        summary_action: '将 1 个角色移入分组「夜间组」（追加到组末尾）',
      },
    },
    after: { layout: [{ type: 'group', id: 'g1', name: 'Daily', members: ['char-beta', 'char-alpha'] }] },
    evidence: { message_ids: [], owner_quote: 'Move Aster into Night Owls' },
  });

  try {
    // 1) 英文界面真实渲染组件：摘要必须为英文模板渲染结果，绝不输出中文 summary_action
    currentLang = 'en';
    const viewEn = render(React.createElement(ProposalCard, {
      proposalId: 7, initialView: proposalView({ character_id: null, items: [layoutItem] }),
    }));
    const summaryEn = itemElement(viewEn.container, 720).querySelector('[data-layout-summary-action]').textContent;
    assert.equal(summaryEn, 'Move 1 character(s) into group "Night Owls" (appended at the end)');
    assert.ok(!/[\u4e00-\u9fff]/.test(summaryEn), `英文界面摘要不得含中文：${summaryEn}`);
    cleanup();

    // 2) 中文界面渲染：action 生效且布局预览中所有角色（含未移动的 char-beta/char-gamma）显示友好名
    currentLang = 'zh';
    const view = render(React.createElement(ProposalCard, {
      proposalId: 7, initialView: proposalView({ character_id: null, items: [layoutItem] }),
    }));
    const row = itemElement(view.container, 720);
    const summaryEl = row.querySelector('[data-layout-summary-action]');
    assert.equal(summaryEl.textContent, '将 1 个角色移入分组「Night Owls」（追加到组末尾）', 'action 优先于旧中文 summary_action');
    const beforeView = row.querySelector('[data-layout-view="before"]').textContent;
    assert.ok(beforeView.includes('Aster') && beforeView.includes('Briar') && beforeView.includes('Cyan'), `所有角色都应显示友好名：${beforeView}`);
    assert.ok(!beforeView.includes('char-beta'), '未移动角色也不显示原始 ID');
    assert.ok(row.textContent.includes('涉及角色（1）：Aster'), '受影响角色行只列 moved_character_ids');

    // 3) 旧数据只有 summary_action（无 action 字段）时向后兼容回退显示
    const legacyBefore = { ...layoutItem.before.character_group_layout };
    delete legacyBefore.action;
    const legacyItem = item(721, 'update', {
      before: { character_group_layout: legacyBefore },
      after: layoutItem.after,
      evidence: { message_ids: [], owner_quote: 'Move Aster into Night Owls' },
    });
    cleanup();
    const viewLegacy = render(React.createElement(ProposalCard, {
      proposalId: 9, initialView: proposalView({ id: 9, character_id: null, items: [legacyItem] }),
    }));
    assert.ok(itemElement(viewLegacy.container, 721).querySelector('[data-layout-summary-action]').textContent.includes('将 1 个角色移入分组'));
  } finally {
    currentLang = 'zh';
  }
});

test('R7/O4：open_threads 重排同时展示调整前后真实顺序，SQLite UTC 时间正确解析，中英冒号符合语言', () => {
  const baseSnap = {
    profile_name: '小星', relationship_state: '朋友', recent_story_state: '', emotional_baseline: '',
    open_threads: ['话题A', '话题B'], user_profile_summary: '', pinned_summary: '',
  };
  const updateReorder = item(731, 'update', {
    before: { memory_profile: { character_id: 'char-a', character_name: '星野', existed: true, snapshot: baseSnap } },
    after: { open_threads: ['话题B', '话题A'] },
  });
  const rollbackReorder = item(732, 'update', {
    before: {
      memory_profile_rollback: {
        character_id: 'char-a', character_name: '星野',
        current: { ...baseSnap, open_threads: ['话题A', '话题B'] },
        target_version: {
          id: 31, version_number: 3, reason: '回到三版', created_at: '2026-11-01 08:00:00',
          snapshot: { ...baseSnap, open_threads: ['话题B', '话题A'] },
        },
      },
    },
    after: { version_id: 31 },
  });
  const reorderWithAddRemove = item(733, 'update', {
    before: { memory_profile: { character_id: 'char-a', character_name: '星野', existed: true, snapshot: { ...baseSnap, open_threads: ['话题X', '话题A', '话题Y'] } } },
    after: { open_threads: ['话题A', '话题Z'] },
  });

  try {
    const view = render(React.createElement(ProposalCard, {
      proposalId: 7,
      initialView: proposalView({ items: [updateReorder, rollbackReorder, reorderWithAddRemove] }),
    }));

    for (const id of [731, 732]) {
      const row = itemElement(view.container, id);
      const box = row.querySelector('[data-open-threads]');
      assert.ok(box, `项 ${id} 应有 open_threads 区域`);
      assert.equal(box.getAttribute('data-threads-reordered'), 'true', `[A,B]->[B,A] 必须识别为重排（项 ${id}）`);
      assert.ok(box.querySelector('[data-threads-reorder-note]').textContent.includes('顺序已调整'));
      const beforeItems = [...box.querySelectorAll('[data-threads-order="before"] li')].map(li => li.textContent.trim());
      const afterItems = [...box.querySelectorAll('[data-threads-order="after"] li')].map(li => li.textContent.trim());
      assert.deepEqual(beforeItems, ['话题A', '话题B'], `调整前顺序必须是 [A, B]（项 ${id}）：${beforeItems}`);
      assert.deepEqual(afterItems, ['话题B', '话题A'], `调整后顺序必须是 [B, A]（项 ${id}）：${afterItems}`);
    }

    // SQLite UTC 时间字符串必须按 UTC 解析（而非本地时区）
    const rbTimeP = itemElement(view.container, 732).querySelector('[data-profile-target-version]').parentElement.parentElement.querySelectorAll('p')[1];
    const expectedUtc = new Date('2026-11-01T08:00:00Z').toLocaleString();
    assert.ok(rbTimeP.textContent.includes(expectedUtc), `版本时间应为 ${expectedUtc}，实际为 ${rbTimeP.textContent}`);

    // 普通增删也在调整后顺序中显示，删除项标 removed、新增项标 added
    const mixBox = itemElement(view.container, 733).querySelector('[data-open-threads]');
    const mixStates = [...mixBox.querySelectorAll('[data-threads-order="after"] li')].map(li => [li.getAttribute('data-thread-state'), li.textContent.replace(/^[+−]\s*/, '').trim()]);
    assert.deepEqual(mixStates, [['kept', '话题A'], ['added', '话题Z'], ['removed', '话题X'], ['removed', '话题Y']]);

    // 英文界面冒号用半角 ": "，中文用全角 "："，且无硬编码全角残留
    currentLang = 'en';
    cleanup();
    const enPillCreate = item(734, 'create', {
      before: { creative_item_creation: { kind: 'behavior_pill', id: 'pill-en-1' } },
      after: { name: 'Gentle', content: 'Listen' },
    });
    const enPillUpdate = item(735, 'update', {
      before: { creative_item: { kind: 'behavior_pill', item: { id: 'pill-en-2', name: 'Calm', content: 'Stay calm' } } },
      after: { content: 'Stay very calm' },
    });
    const enArtistDelete = item(736, 'retire', {
      before: { creative_item_deletion: { kind: 'artist_string', item: { id: 'art-en-1', name: 'Impasto', tags: 'oil' } } },
      after: { deleted: true },
    });
    const viewEn = render(React.createElement(ProposalCard, {
      proposalId: 8,
      initialView: proposalView({ id: 8, items: [enPillCreate, enPillUpdate, enArtistDelete] }),
    }));
    assert.equal(itemElement(viewEn.container, 734).querySelector('[data-creative-title]').textContent, 'Behavior pill: Gentle');
    assert.equal(itemElement(viewEn.container, 735).querySelector('[data-creative-title]').textContent, 'Behavior pill: Calm');
    assert.equal(itemElement(viewEn.container, 736).querySelector('[data-creative-title]').textContent, 'Artist string preset: Impasto');

    currentLang = 'zh';
    cleanup();
    const viewZh = render(React.createElement(ProposalCard, {
      proposalId: 9, initialView: proposalView({ id: 9, items: [enPillCreate, enArtistDelete] }),
    }));
    assert.equal(itemElement(viewZh.container, 734).querySelector('[data-creative-title]').textContent, '行为药丸：Gentle');
    assert.equal(itemElement(viewZh.container, 736).querySelector('[data-creative-title]').textContent, '画师串预设：Impasto');
  } finally {
    currentLang = 'zh';
    cleanup();
  }
});
