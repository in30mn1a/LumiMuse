const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
registerTsLoader();

const { act, cleanup, renderHook } = require('@testing-library/react');
const { API_KEY_MASK } = require('../src/lib/constants.ts');
const { fetchModelList } = require('../src/lib/model-list-client.ts');
const { useModelList } = require('../src/hooks/useModelList.ts');

const originalFetch = global.fetch;
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

/** 记录请求体；每个请求挂起，由用例决定何时返回。 */
function holdRequests() {
  const requests = [];
  global.fetch = (url, init) => new Promise(resolve => {
    requests.push({ url, body: JSON.parse(init.body), respond: response => act(async () => resolve(response)) });
  });
  return requests;
}

test.afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
});

test.after(async () => {
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('fetchModelList omits empty fields and never sends the masked key', async () => {
  const bodies = [];
  global.fetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return json({ models: ['a', '', 3, 'b'], error: null });
  };

  assert.deepEqual(await fetchModelList(), { models: ['a', 'b'], error: null });
  await fetchModelList({ refresh: true, providerId: '', apiBase: 'https://x/v1', apiKey: API_KEY_MASK, credentialSource: 'embedding' });
  await fetchModelList({ refresh: false, providerId: 'p1', apiKey: 'real-key' });
  assert.deepEqual(bodies, [
    {},
    { refresh: true, api_base: 'https://x/v1', credential_source: 'embedding' },
    { refresh: false, provider_id: 'p1', api_key: 'real-key' },
  ]);
});

test('fetchModelList surfaces the server message on failure and keeps cached models with their warning', async () => {
  global.fetch = async () => json({ models: [], error: '无法连接模型服务' }, 502);
  await assert.rejects(fetchModelList(), /^HttpResponseError: 无法连接模型服务$/);

  global.fetch = async () => json({ models: ['cached'], error: '网络错误，显示上次缓存' });
  assert.deepEqual(await fetchModelList(), { models: ['cached'], error: '网络错误，显示上次缓存' });
});

test('useModelList only applies the latest request', async () => {
  const requests = holdRequests();
  const { result } = renderHook(() => useModelList());

  act(() => { void result.current.load({ providerId: 'old' }); });
  act(() => { void result.current.load({ providerId: 'new' }); });
  await requests[0].respond(json({ error: 'old failed' }, 500));
  assert.deepEqual([result.current.loading, result.current.error], [true, null], 'the stale failure must not end the current load');

  await requests[1].respond(json({ models: ['new-model'] }));
  assert.deepEqual([result.current.models, result.current.loading], [['new-model'], false]);
});

test('useModelList reset clears the list and drops the pending response', async () => {
  const requests = holdRequests();
  const { result } = renderHook(() => useModelList());

  act(() => { void result.current.load({}); });
  act(() => result.current.reset('先填地址'));
  assert.deepEqual([result.current.models, result.current.loading, result.current.error], [[], false, '先填地址']);

  await requests[0].respond(json({ models: ['late'] }));
  assert.deepEqual(result.current.models, []);
});

test('useModelList keeps the previous list when a refresh fails', async () => {
  const requests = holdRequests();
  const { result } = renderHook(() => useModelList());

  act(() => { void result.current.load({}); });
  await requests[0].respond(json({ models: ['kept'] }));
  act(() => { void result.current.load({ refresh: true }); });
  await requests[1].respond(json({ error: '无法连接模型服务' }, 502));
  assert.deepEqual([result.current.models, result.current.error], [['kept'], '无法连接模型服务']);
});

test('only the shared client requests /api/models', () => {
  const src = path.resolve(__dirname, '../src');
  const callers = fs.readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter(file => /\.tsx?$/.test(file) && /fetch\(\s*['"`]\/api\/models['"`?]/.test(fs.readFileSync(path.join(src, file), 'utf8')))
    .map(file => file.replaceAll('\\', '/'));
  assert.deepEqual(callers, ['lib/model-list-client.ts']);
});
