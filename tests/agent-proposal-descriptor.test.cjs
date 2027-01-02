const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');
registerTsLoader();

const {
  CHARACTER_CARD_FIELDS,
  PROPOSAL_TOOL_NAMES,
  classifyProposalItem,
  parseProposalItem,
  proposalItemTarget,
  proposalOpLabelKey,
} = require('../src/lib/agent/proposal-descriptor.ts');
const { AGENT_WRITE_TOOLS } = require('../src/lib/agent/tools/index.ts');
const { proposalItemFlags } = require('../src/lib/agent/proposal-flags.ts');

test('proposal-descriptor.ts stays strictly client-safe with zero runtime imports', () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'src/lib/agent/proposal-descriptor.ts'), 'utf8');
  const runtimeImports = source
    .split('\n')
    .filter(line => /^\s*import\s+/.test(line) && !/^\s*import\s+type\s+/.test(line));
  assert.deepEqual(runtimeImports, []);
});

test('PROPOSAL_TOOL_NAMES matches every proposal write tool in AGENT_WRITE_TOOLS', () => {
  const nonProposalWriteTools = new Set(['remember', 'update_task_plan']);
  const actual = new Set(AGENT_WRITE_TOOLS.map(tool => tool.name).filter(name => !nonProposalWriteTools.has(name)));
  assert.deepEqual([...PROPOSAL_TOOL_NAMES].sort(), [...actual].sort());
});

test('classifyProposalItem decodes all target variants, preserves sparse keys, and handles malformed inputs safely', () => {
  const memoryTarget = { id: 'm-1', snapshot: { content: '旧', category: '基础信息', tags: [], memory_kind: 'fact', importance: 0.5, emotional_weight: 0.5, pinned: false, source_msg_ids: [], status: 'active' } };
  const candidateTarget = { id: 1, status: 'repairable', task_id: 2, conversation_id: 'c-1', error_reason: null, task: null, task_succeeded: false };
  const workActive = { id: 'w-1', character_id: 'ch-1', work_type: 'movie', title: '星际穿越', aliases: [], status: 'watched', rating: '', progress: '', note: '', first_seen_at: '2026-01-01', last_seen_at: '2026-01-01', source_memory_ids: [], source_message_ids: [], dismissed_at: null, created_at: '2026-01-01', updated_at: '2026-01-01' };
  const workDismissed = { ...workActive, dismissed_at: '2026-02-01' };
  const presetEntryBefore = { preset_id: 'p-1', preset_name: '默认', entry: { id: 'e-1', name: '规则', enabled: true, content: 'abc', is_marker: false } };
  const presetFullEntry = { id: 'e-1', name: '规则', role: 'system', content: 'abc', is_marker: false, marker_key: null, is_system_prompt: false, injection_position: 0, injection_depth: 4, injection_order: 100, forbid_overrides: false, injection_trigger: [], enabled: true, sort_order: 10, created_at: '2026-01-01', updated_at: '2026-01-01' };

  const cases = [
    [{ op: 'create', before: null, after: { content: '新' } }, 'memory_create', 'memory', 'agent.proposal.op.create'],
    [{ op: 'update', before: { memories: [memoryTarget] }, after: { content: '改' } }, 'memory_update', 'memory', 'agent.proposal.op.update'],
    [{ op: 'retire', before: { memories: [memoryTarget] } }, 'memory_retire', 'memory', 'agent.proposal.op.retire'],
    [{ op: 'merge', before: { memories: [memoryTarget, memoryTarget] }, after: { content: '合' } }, 'memory_merge', 'memory', 'agent.proposal.op.merge'],
    [{ op: 'archive', before: { memories: [memoryTarget] }, after: { content: '摘' } }, 'memory_archive', 'memory', 'agent.proposal.op.archive'],
    [{ op: 'report_conflict', before: { memories: [memoryTarget, memoryTarget] } }, 'memory_conflict', 'memory', 'agent.proposal.op.report_conflict'],
    [{ op: 'repair_candidate', before: { candidate: candidateTarget }, after: { memories: [{ content: '补' }] } }, 'candidate_repair', 'memory', 'agent.proposal.op.repair_candidate'],
    [{ op: 'discard_candidate', before: { candidate: candidateTarget } }, 'candidate_discard', 'memory', 'agent.proposal.op.discard_candidate'],
    [{ op: 'create', before: { character_creation: { id: 'ch-new' } }, after: { name: '新角色' } }, 'character_create', 'character', 'agent.proposal.op.characterCreate'],
    [{ op: 'update', before: { character: { id: 'ch-1', snapshot: Object.fromEntries(CHARACTER_CARD_FIELDS.map(f => [f, ''])) } }, after: { personality: '温柔' } }, 'character_update', 'character', 'agent.proposal.op.characterUpdate'],
    [{ op: 'update', before: { message: { id: 'msg-1', conversation_id: 'c-1', role: 'assistant', content: '旧' } }, after: { content: '新' } }, 'message_update', 'message', 'agent.proposal.op.messageUpdate'],
    [{ op: 'create', before: { work_creation: { character_id: 'ch-1' } }, after: { work_type: 'movie', title: 'A', status: 'watched' } }, 'work_create', 'works', 'agent.works.op.create'],
    [{ op: 'update', before: { work: workActive }, after: { rating: '9.5' } }, 'work_update', 'works', 'agent.works.op.update'],
    [{ op: 'update', before: { work: workDismissed }, after: {} }, 'work_update', 'works', 'agent.works.op.restore'],
    [{ op: 'retire', before: { work: workActive } }, 'work_retire', 'works', 'agent.works.op.retire'],
    [{ op: 'create', before: { preset_entry_creation: { preset_id: 'p-1', preset_name: '默认', id: 'e-new' } }, after: { name: '新条目' } }, 'preset_entry_create', 'preset', 'agent.proposal.op.presetEntryCreate'],
    [{ op: 'update', before: { preset_entry: presetEntryBefore }, after: { enabled: false } }, 'preset_entry_update', 'preset', 'agent.proposal.op.presetEntryUpdate'],
    [{ op: 'retire', before: { preset_entry_deletion: { preset_id: 'p-1', preset_name: '默认', entry: presetFullEntry } } }, 'preset_entry_delete', 'preset', 'agent.proposal.op.presetEntryDelete'],
    [{ op: 'update', before: { preset_settings: { preset_id: 'p-1', preset_name: '默认', story_plot_strip: false, strip_tags: [] } }, after: { story_plot_strip: true } }, 'preset_settings_update', 'preset', 'agent.proposal.op.presetSettingsUpdate'],
    [{ op: 'update', before: { preset_script: { preset_id: 'p-1', preset_name: '默认', path: 'x', label: '脚本', content: 'old' } }, after: { content: 'new', edits: [] } }, 'preset_script_update', 'preset', 'agent.proposal.op.presetScriptUpdate'],
    [{ op: 'update', before: { character_task_models: { id: 'ch-1', name: 'A', snapshot: { background_provider_id: '', background_model: '', image_prompt_model: '', background_reasoning_by_model: {}, image_prompt_reasoning_by_model: {} }, provider_names: {} } }, after: { background_model: 'm2' } }, 'character_task_models_update', 'task_model', 'agent.proposal.op.taskModelCharacterUpdate'],
    [{ op: 'update', before: { task_model_prompt: { kind: 'background', model: 'm1', existed: true, content: 'old', affected_characters: [] } }, after: { content: 'new' } }, 'task_model_prompt_update', 'task_model', 'agent.proposal.op.taskModelPromptUpdate'],
    [{ op: 'update', before: { preset_info: { preset_id: 'p-1', preset_name: '默认', name: '默认', description: '旧说明' } }, after: { name: '新名称' } }, 'preset_info_update', 'preset', 'agent.proposal.op.presetInfoUpdate'],
    [{ op: 'create', before: { preset_creation: { id: 'p-new' } }, after: { name: '新预设', description: '', story_plot_strip: false, strip_tags: [], entries: [] } }, 'preset_create', 'preset', 'agent.proposal.op.presetCreate'],
    [{ op: 'update', before: { character_config: { id: 'ch-1', name: 'A', snapshot: { active_preset_id: '__none__', model_preset_bindings: [], memory_chat_injection_mode: 'full', reply_suggestions_enabled: false }, preset_names: {} } }, after: { reply_suggestions_enabled: true } }, 'character_config_update', 'character_config', 'agent.proposal.op.characterConfigUpdate'],
    [{ op: 'update', before: { character_group_rename: { id: 'g-1', name: '旧分组' } }, after: { name: '新分组' } }, 'character_group_rename', 'character_config', 'agent.proposal.op.characterGroupRename'],
    [{ op: 'update', before: { character_group_layout: { layout: [{ type: 'character', id: 'ch-1' }], character_names: { 'ch-1': 'A' }, summary_action: '移动' } }, after: { layout: [{ type: 'character', id: 'ch-1' }] } }, 'character_group_layout', 'character_config', 'agent.proposal.op.characterGroupLayout'],
    [{ op: 'update', before: { conversation: { id: 'cv-1', character_id: 'ch-1', character_name: 'A', title: '旧标题', ignore_memory: false } }, after: { title: '新标题' } }, 'conversation_update', 'conversation', 'agent.proposal.op.conversationUpdate'],
    [{ op: 'update', before: { memory_profile: { character_id: 'ch-1', character_name: 'A', existed: true, snapshot: { profile_name: '', relationship_state: '朋友', recent_story_state: '', emotional_baseline: '', open_threads: [], user_profile_summary: '', pinned_summary: '' } } }, after: { relationship_state: '恋人' } }, 'memory_profile_update', 'memory_profile', 'agent.proposal.op.memoryProfileUpdate'],
    [{ op: 'update', before: { memory_profile_rollback: { character_id: 'ch-1', character_name: 'A', current: { profile_name: '', relationship_state: '恋人', recent_story_state: '', emotional_baseline: '', open_threads: [], user_profile_summary: '', pinned_summary: '' }, target_version: { id: 3, version_number: 2, reason: 'r', created_at: '2026-01-01', snapshot: { profile_name: '', relationship_state: '朋友', recent_story_state: '', emotional_baseline: '', open_threads: [], user_profile_summary: '', pinned_summary: '' } } } }, after: { version_id: 3 } }, 'memory_profile_rollback', 'memory_profile', 'agent.proposal.op.memoryProfileRollback'],
    [{ op: 'create', before: { creative_item_creation: { kind: 'behavior_pill', id: 'pill-new-1' } }, after: { name: '安静', content: '只听我说' } }, 'creative_item_create', 'creative_config', 'agent.proposal.op.behaviorPillCreate'],
    [{ op: 'update', before: { creative_item: { kind: 'behavior_pill', item: { id: 'pill-1', name: '安静', content: '旧内容' } } }, after: { content: '新内容' } }, 'creative_item_update', 'creative_config', 'agent.proposal.op.behaviorPillUpdate'],
    [{ op: 'retire', before: { creative_item_deletion: { kind: 'artist_string', item: { id: 'art-1', name: '厚涂', tags: 'oil painting' } } } }, 'creative_item_delete', 'creative_config', 'agent.proposal.op.artistStringDelete'],
  ];

  for (const [input, expectedKind, expectedTarget, expectedOpKey] of cases) {
    const desc = classifyProposalItem(input);
    assert.equal(desc.kind, expectedKind);
    assert.equal(desc.target, expectedTarget);
    assert.equal(proposalItemTarget(input), expectedTarget);
    assert.equal(proposalOpLabelKey(desc), expectedOpKey);
  }

  // Sparse patch key-presence is preserved (no undefined keys injected)
  const sparse = classifyProposalItem({ op: 'update', before: { preset_entry: presetEntryBefore }, after: { enabled: false } });
  assert.equal(sparse.kind, 'preset_entry_update');
  assert.equal('marker_key' in sparse.after, false);
  assert.equal('enabled' in sparse.after, true);

  // Invalid combinations degrade gracefully without throwing
  const bad = classifyProposalItem({ op: 'update', before: null });
  assert.equal(bad.kind, 'invalid');
  assert.equal(proposalOpLabelKey(bad), 'agent.proposal.op.update');

  // Non-object / malformed nested `before` and malformed script `after` never throw
  for (const malformed of [
    { op: 'update', before: undefined },
    { op: 'update', before: 'corrupted' },
    { op: 'update', before: [] },
    { op: 'create', before: { character_creation: null } },
    { op: 'create', before: { work_creation: null } },
    { op: 'update', before: { work: null } },
    { op: 'update', before: { memories: 'not-array' } },
    { op: 'update', before: { preset_script: { preset_id: 'p-1', preset_name: '默认', path: 'x', label: '脚本', content: 'old' } }, after: {} },
    { op: 'update', before: { character_task_models: null } },
    { op: 'update', before: { character_task_models: { id: 'ch-1', snapshot: 'bad' } } },
    { op: 'retire', before: { task_model_prompt: { kind: 'background', model: 'm1', existed: true, content: 'x', affected_characters: [] } } },
    { op: 'update', before: { task_model_prompt: { kind: 'background', model: 'm1', existed: true, content: 'x', affected_characters: [] } }, after: {} },
    { op: 'update', before: { preset_info: null } },
    { op: 'update', before: { preset_info: 'bad' } },
    { op: 'create', before: { preset_creation: null } },
    { op: 'create', before: { preset_creation: {} } },
    { op: 'update', before: { preset_creation: { id: 'p-new' } } },
    { op: 'update', before: { character_config: null } },
    { op: 'update', before: { character_config: { id: 'ch-1', snapshot: 'bad' } } },
    { op: 'retire', before: { character_config: { id: 'ch-1', snapshot: {} } } },
    { op: 'create', before: { character_group_rename: { id: 'g-1', name: 'A' } } },
    { op: 'update', before: { character_group_layout: { layout: 'bad' } } },
    { op: 'retire', before: { conversation: { id: 'cv-1' } } },
    { op: 'update', before: { memory_profile: null } },
    { op: 'create', before: { memory_profile: { character_id: 'c-1' } } },
    { op: 'update', before: { memory_profile_rollback: null } },
    { op: 'retire', before: { memory_profile_rollback: { character_id: 'c-1' } } },
    { op: 'update', before: { creative_item_creation: { kind: 'behavior_pill', id: 'x' } } },
    { op: 'create', before: { creative_item_creation: null } },
    { op: 'update', before: { creative_item: null } },
    { op: 'retire', before: { creative_item: { kind: 'behavior_pill', item: {} } } },
    { op: 'update', before: { creative_item_deletion: { kind: 'behavior_pill', item: {} } } },
  ]) {
    assert.equal(classifyProposalItem(malformed).kind, 'invalid');
  }

  // parseProposalItem parses raw SQLite JSON columns cleanly
  const parsed = parseProposalItem({
    op: 'update',
    before_json: JSON.stringify({ message: { id: 'msg-1', conversation_id: 'c-1', role: 'user', content: '旧' } }),
    after_json: JSON.stringify({ content: '新' }),
    evidence_json: JSON.stringify({ message_ids: ['msg-1'] }),
  });
  assert.equal(parsed.descriptor.kind, 'message_update');
  assert.equal(parsed.descriptor.after.content, '新');
  assert.deepEqual(parsed.evidence.message_ids, ['msg-1']);
});

test('task_model_prompt：省略 after 调用 classifyProposalItem / proposalItemFlags 仍识别为合法项，edits 保持稀疏', () => {
  const before = {
    task_model_prompt: {
      kind: 'background', model: 'main-model', existed: true, content: '旧提示词',
      affected_characters: [{ id: 'ch-1', name: '星野' }],
    },
  };
  const itemShape = {
    id: 1, seq: 1, op: 'update', reason: '调整提示词', evidence: { message_ids: [] },
    confidence: 0.9, before, state: 'pending', reject_reason: null, result: null, applied_at: null,
  };

  // proposalItemFlags / proposalItemTarget 的合法调用签名允许省略 after
  const noAfter = classifyProposalItem({ op: 'update', before });
  assert.equal(noAfter.kind, 'task_model_prompt_update');
  assert.equal(noAfter.target, 'task_model');
  assert.equal(proposalItemTarget({ op: 'update', before }), 'task_model');
  assert.equal(proposalOpLabelKey(noAfter), 'agent.proposal.op.taskModelPromptUpdate');
  assert.deepEqual(noAfter.after, { content: '' });
  assert.equal(proposalItemFlags(itemShape).globalTaskPrompt, true);

  // content-only after 不强行补 edits: []
  const contentOnly = classifyProposalItem({ op: 'update', before, after: { content: '新提示词' } });
  assert.equal(contentOnly.kind, 'task_model_prompt_update');
  assert.deepEqual(contentOnly.after, { content: '新提示词' });
  assert.equal('edits' in contentOnly.after, false);
  assert.equal(proposalItemFlags({ ...itemShape, after: { content: '新提示词' } }).globalTaskPrompt, true);

  // 带 edits 时保留
  const withEdits = classifyProposalItem({
    op: 'update',
    before,
    after: { content: '新提示词', edits: [{ old_text: '旧', new_text: '新' }] },
  });
  assert.equal(withEdits.kind, 'task_model_prompt_update');
  assert.equal(withEdits.after.edits.length, 1);

  // 非对象或缺 content 字符串仍判 invalid
  for (const badAfter of [null, 'str', [], { content: 123 }]) {
    assert.equal(classifyProposalItem({ op: 'update', before, after: badAfter }).kind, 'invalid');
  }
});

test('批次 2 新 descriptor：省略 after 的轻量分类均安全返回合法 kind 与目标域', () => {
  const shapes = [
    [{ op: 'update', before: { preset_info: { preset_id: 'p-1', preset_name: 'P', name: 'P', description: '' } } }, 'preset_info_update', 'preset', 'agent.proposal.op.presetInfoUpdate'],
    [{ op: 'create', before: { preset_creation: { id: 'p-new' } } }, 'preset_create', 'preset', 'agent.proposal.op.presetCreate'],
    [{ op: 'update', before: { character_config: { id: 'c-1', name: 'A', snapshot: { active_preset_id: '__none__', model_preset_bindings: [], memory_chat_injection_mode: 'full', reply_suggestions_enabled: false }, preset_names: {} } } }, 'character_config_update', 'character_config', 'agent.proposal.op.characterConfigUpdate'],
    [{ op: 'update', before: { character_group_rename: { id: 'g-1', name: 'G' } } }, 'character_group_rename', 'character_config', 'agent.proposal.op.characterGroupRename'],
    [{ op: 'update', before: { character_group_layout: { layout: [{ type: 'character', id: 'c-1' }], character_names: {}, summary_action: '' } } }, 'character_group_layout', 'character_config', 'agent.proposal.op.characterGroupLayout'],
    [{ op: 'update', before: { conversation: { id: 'cv-1', character_id: 'c-1', character_name: 'A', title: 'T', ignore_memory: false } } }, 'conversation_update', 'conversation', 'agent.proposal.op.conversationUpdate'],
  ];
  for (const [input, kind, target, opKey] of shapes) {
    const desc = classifyProposalItem(input);
    assert.equal(desc.kind, kind);
    assert.equal(desc.target, target);
    assert.equal(proposalItemTarget(input), target);
    assert.equal(proposalOpLabelKey(desc), opKey);
    // 卡片用 proposalItemFlags(item)（不带 after）做默认勾选判断，不得抛错
    const flags = proposalItemFlags({
      id: 1, seq: 1, op: input.op, reason: 'r', evidence: { message_ids: [], note: '无原文依据' },
      confidence: 0.9, before: input.before, state: 'pending', reject_reason: null, result: null, applied_at: null,
    });
    assert.equal(typeof flags.noEvidence, 'boolean');
  }
});

test('批次 3 新 descriptor：省略 after 的轻量分类均安全返回合法 kind 与目标域，op 标签 key 在 i18n 中存在', () => {
  const i18n = require('../src/lib/i18n.ts').default;
  const profileSnap = { profile_name: '', relationship_state: '朋友', recent_story_state: '', emotional_baseline: '', open_threads: [], user_profile_summary: '', pinned_summary: '' };
  const shapes = [
    [{ op: 'update', before: { memory_profile: { character_id: 'c-1', character_name: 'A', existed: true, snapshot: profileSnap } } }, 'memory_profile_update', 'memory_profile', 'agent.proposal.op.memoryProfileUpdate'],
    [{ op: 'update', before: { memory_profile_rollback: { character_id: 'c-1', character_name: 'A', current: profileSnap, target_version: { id: 3, version_number: 2, reason: 'r', created_at: '2026-01-01', snapshot: profileSnap } } } }, 'memory_profile_rollback', 'memory_profile', 'agent.proposal.op.memoryProfileRollback'],
    [{ op: 'create', before: { creative_item_creation: { kind: 'behavior_pill', id: 'p-new' } } }, 'creative_item_create', 'creative_config', 'agent.proposal.op.behaviorPillCreate'],
    [{ op: 'create', before: { creative_item_creation: { kind: 'artist_string', id: 'a-new' } } }, 'creative_item_create', 'creative_config', 'agent.proposal.op.artistStringCreate'],
    [{ op: 'update', before: { creative_item: { kind: 'behavior_pill', item: { id: 'p-1', name: 'P', content: 'c' } } } }, 'creative_item_update', 'creative_config', 'agent.proposal.op.behaviorPillUpdate'],
    [{ op: 'update', before: { creative_item: { kind: 'artist_string', item: { id: 'a-1', name: 'A', tags: 't' } } } }, 'creative_item_update', 'creative_config', 'agent.proposal.op.artistStringUpdate'],
    [{ op: 'retire', before: { creative_item_deletion: { kind: 'behavior_pill', item: { id: 'p-1', name: 'P', content: 'c' } } } }, 'creative_item_delete', 'creative_config', 'agent.proposal.op.behaviorPillDelete'],
    [{ op: 'retire', before: { creative_item_deletion: { kind: 'artist_string', item: { id: 'a-1', name: 'A', tags: 't' } } } }, 'creative_item_delete', 'creative_config', 'agent.proposal.op.artistStringDelete'],
  ];
  for (const [input, kind, target, opKey] of shapes) {
    const desc = classifyProposalItem(input);
    assert.equal(desc.kind, kind);
    assert.equal(desc.target, target);
    assert.equal(proposalItemTarget(input), target);
    assert.equal(proposalOpLabelKey(desc), opKey);
    assert.ok(i18n.zh[opKey] && i18n.en[opKey], `i18n 缺少 ${opKey}`);
    const flags = proposalItemFlags({
      id: 1, seq: 1, op: input.op, reason: 'r', evidence: { message_ids: [] },
      confidence: 0.9, before: input.before, state: 'pending', reject_reason: null, result: null, applied_at: null,
    });
    assert.equal(typeof flags.noEvidence, 'boolean');
    assert.equal(flags.noEvidence, false);
  }
});
