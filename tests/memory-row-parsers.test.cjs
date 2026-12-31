const test = require('node:test');
const assert = require('node:assert/strict');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const { MEMORY_STATUSES } = require('../src/types/index.ts');
const {
  isMemoryStatus,
  parseJsonStringArray,
  parseJsonObject,
  toSourceMemory,
} = require('../src/lib/memory-row-parsers.ts');

test('isMemoryStatus accepts all MEMORY_STATUSES and rejects invalid values', () => {
  for (const status of MEMORY_STATUSES) {
    assert.equal(isMemoryStatus(status), true, `expected ${status} to be valid`);
  }

  for (const invalid of ['', 'unknown', 'ACTIVE', 'deleted', null, undefined, 0, 1, {}, []]) {
    assert.equal(isMemoryStatus(invalid), false, `expected ${JSON.stringify(invalid)} to be invalid`);
  }
});

test('parseJsonStringArray parses JSON strings and arrays while filtering non-strings', () => {
  assert.deepEqual(parseJsonStringArray('["a","b"]'), ['a', 'b']);
  assert.deepEqual(parseJsonStringArray('["a", 1, null, true, {}, ["nested"], "b"]'), ['a', 'b']);
  assert.deepEqual(parseJsonStringArray(['x', 42, null, undefined, 'y']), ['x', 'y']);
  assert.deepEqual(parseJsonStringArray('[]'), []);
  assert.deepEqual(parseJsonStringArray([]), []);
});

test('parseJsonStringArray returns empty array on malformed JSON and non-array values', () => {
  for (const input of ['{bad json', '', 'null', '{}', '123', '"hello"', null, undefined, 123, { a: 1 }, true]) {
    assert.deepEqual(parseJsonStringArray(input), [], `expected [] for ${JSON.stringify(input)}`);
  }
});

test('parseJsonObject parses JSON objects and accepts plain objects', () => {
  assert.deepEqual(parseJsonObject('{"a":1,"nested":{"b":true}}'), { a: 1, nested: { b: true } });
  const existing = { archiveRole: 'summary', count: 2 };
  assert.deepEqual(parseJsonObject(existing), existing);
});

test('parseJsonObject rejects arrays, null, primitives, and malformed JSON', () => {
  for (const input of ['[]', '[1,2]', 'null', '123', '"text"', 'true', '{bad json', '', [], [1], null, undefined, 42, false]) {
    assert.deepEqual(parseJsonObject(input), {}, `expected {} for ${JSON.stringify(input)}`);
  }
});

test('toSourceMemory maps SQLite row fields and falls back safely on malformed JSON', () => {
  const valid = toSourceMemory({
    id: 'mem-1',
    category: '偏好',
    content: '喜欢拿铁',
    confidence: 0.95,
    tags: '["coffee", 123, "drink"]',
    source_msg_ids: '["msg-1", null, "msg-2"]',
    memory_kind: 'preference',
    importance: 0.8,
    emotional_weight: 0.2,
    status: 'active',
    pinned: 1,
    metadata: '{"source":"chat","rank":3}',
  });

  assert.deepEqual(valid, {
    id: 'mem-1',
    category: '偏好',
    content: '喜欢拿铁',
    confidence: 0.95,
    tags: ['coffee', 'drink'],
    source_msg_ids: ['msg-1', 'msg-2'],
    memory_kind: 'preference',
    importance: 0.8,
    emotional_weight: 0.2,
    status: 'active',
    pinned: true,
    metadata: { source: 'chat', rank: 3 },
  });

  const malformed = toSourceMemory({
    id: 'mem-2',
    category: '基础信息',
    content: 'corrupt json row',
    confidence: 0.5,
    tags: '{corrupt',
    source_msg_ids: '{"not":"array"}',
    memory_kind: 'general',
    importance: 0.5,
    emotional_weight: 0,
    status: 'archived',
    pinned: 0,
    metadata: '["array-not-object"]',
  });

  assert.equal(malformed.pinned, false);
  assert.deepEqual(malformed.tags, []);
  assert.deepEqual(malformed.source_msg_ids, []);
  assert.deepEqual(malformed.metadata, {});
});
