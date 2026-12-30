const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/register-ts-loader.cjs').registerTsLoader();

const { diffMemoryProfileSnapshots, PROFILE_DIFF_FIELDS } = require('../src/lib/memory-profile-diff.ts');

test('diffMemoryProfileSnapshots classifies added, removed, changed, and unchanged across all 6 profile fields', () => {
  const before = {
    relationship_state: '熟悉的朋友',
    recent_story_state: '周末刚逛完书店',
    emotional_baseline: '温和轻松',
    open_threads: ['一起看海', '还借来的书'],
    user_profile_summary: '喜欢深夜散步',
    pinned_summary: '',
  };
  const after = {
    relationship_state: '非常亲密的恋人',
    recent_story_state: '周末刚逛完书店',
    emotional_baseline: '',
    open_threads: ['一起看海', '准备生日惊喜'],
    user_profile_summary: '喜欢深夜散步',
    pinned_summary: '约好下个月一起去旅行',
  };

  const diffs = diffMemoryProfileSnapshots(before, after);
  assert.deepEqual(diffs.map(d => d.key), [...PROFILE_DIFF_FIELDS]);

  const byKey = Object.fromEntries(diffs.map(d => [d.key, d]));

  assert.equal(byKey.relationship_state.status, 'changed');
  assert.equal(byKey.relationship_state.before, '熟悉的朋友');
  assert.equal(byKey.relationship_state.after, '非常亲密的恋人');

  assert.equal(byKey.recent_story_state.status, 'unchanged');

  assert.equal(byKey.emotional_baseline.status, 'removed');
  assert.equal(byKey.emotional_baseline.before, '温和轻松');
  assert.equal(byKey.emotional_baseline.after, '');

  assert.equal(byKey.open_threads.status, 'changed');
  assert.deepEqual(byKey.open_threads.added, ['准备生日惊喜']);
  assert.deepEqual(byKey.open_threads.removed, ['还借来的书']);
  assert.deepEqual(byKey.open_threads.unchanged, ['一起看海']);

  assert.equal(byKey.user_profile_summary.status, 'unchanged');

  assert.equal(byKey.pinned_summary.status, 'added');
  assert.equal(byKey.pinned_summary.after, '约好下个月一起去旅行');
});

test('diffMemoryProfileSnapshots handles null/empty snapshots safely', () => {
  const diffs = diffMemoryProfileSnapshots(null, {
    open_threads: ['新约定'],
    relationship_state: '初识',
  });
  const byKey = Object.fromEntries(diffs.map(d => [d.key, d]));
  assert.equal(byKey.relationship_state.status, 'added');
  assert.equal(byKey.open_threads.status, 'added');
  assert.deepEqual(byKey.open_threads.added, ['新约定']);
  assert.equal(byKey.pinned_summary.status, 'unchanged');
});
