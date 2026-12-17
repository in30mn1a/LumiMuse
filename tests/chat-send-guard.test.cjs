const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();
const { createChatRuntimeStore } = require(path.resolve(__dirname, '../src/lib/chat-runtime-store.ts'));

test('chat send guard synchronously blocks duplicate new and existing conversation sends', () => {
  const store = createChatRuntimeStore();
  assert.equal(store.canBeginSend(null, 'char'), true);
  store.setCharFlag('char', 'creating', true);
  assert.equal(store.canBeginSend(null, 'char'), false);
  store.beginStream('conv-b');
  assert.equal(store.canBeginSend('conv-a', 'char'), true);
  store.setCharFlag('char', 'creating', false);
  assert.equal(store.canBeginSend('conv-a', 'char'), true);
  const { token } = store.beginStream('conv-a');
  assert.equal(store.canBeginSend('conv-a', 'char'), false);
  store.finishStream('conv-a', { token });
  assert.equal(store.canBeginSend('conv-a', 'char'), true);
  assert.equal(store.canBeginSend('conv-b', 'char'), false);
});
