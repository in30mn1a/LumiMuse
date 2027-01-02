/**
 * 提案目标 · 提示词预设（条目改/增/删 + 标签剥离设置 + SPreset 脚本）：
 * 集中管理创建校验、批准写入、旧快照兼容与冲突撤销。
 */
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { MAX_LARGE_TEXT, MAX_NAME, presetMarkerKeySchema, stripTagRulesSchema } from '@/lib/schemas';
import {
  applyTextEdits,
  createPresetEntry,
  deletePresetEntry,
  getPresetScript,
  insertPresetRecord,
  isWhitelistedScriptPath,
  loadPresetEntryRecord,
  loadPresetRecord,
  maxPresetEntrySortOrder,
  resolvePresetEntryId,
  resolvePresetId,
  restoreDeletedPresetEntry,
  setPresetScript,
  toPresetEntryFullSnapshot,
  toPresetEntrySnapshot,
  updatePresetEntryFields,
  updatePresetExtensions,
  updatePresetInfo,
  updatePresetSettings,
  listPresetEntries,
  type PresetEntryFieldPatch,
} from '../preset-edit';
import {
  MAX_PROPOSAL_ITEMS,
  type CreateProposalOutcome,
  type PresetEntryAfter,
  type PresetEntryCreateAfter,
  type PresetEntryFullSnapshot,
  type PresetEntryRecord,
  type PresetEntrySnapshot,
  type PresetInfoAfter,
  type PresetScriptAfter,
  type PresetSettingsAfter,
  type ProposalBefore,
  type ProposalItemDescriptor,
  type ProposalItemOp,
  type ProposalRow,
} from '../proposal-descriptor';
import {
  MAX_REASON,
  MAX_SUMMARY,
  ProposalUndoConflict,
  checkEvidence,
  emptyApplyResult,
  evidenceSchema,
  checkUnscopedEvidence,
  savePreparedProposal,
  type ItemOutcome,
  type PreparedItem,
  type ProposalApplyResult,
  type ProposalCreateContext,
} from '../proposal-shared';

const MAX_PRESET_PROPOSAL_ITEMS = MAX_PROPOSAL_ITEMS;
const MAX_PRESET_TEXT_EDITS = 20;

const presetTextEditSchema = z.strictObject({
  old_text: z.string().min(1).describe('原文中要替换的片段，逐字复制，须在当前文本中恰好出现一次（含重叠计数）'),
  new_text: z.string().describe('替换后的文本；空字符串表示删除'),
});

const presetDescriptionSchema = z.string().max(512);

const presetProposalItemSchema = z.strictObject({
  target: z.enum(['entry', 'create_entry', 'delete_entry', 'settings', 'script', 'info'])
    .describe('entry 修改条目；create_entry 新建条目；delete_entry 删除条目；settings 改标签剥离；script 改 SPreset 脚本；info 改预设名称与说明'),
  entry_id: z.string().min(1).optional().describe('target=entry 或 delete_entry 必填，条目 ID（支持至少 8 位唯一前缀）'),
  script: z.string().min(1).optional().describe('target=script 必填，SPreset 脚本白名单路径'),
  edits: z.array(presetTextEditSchema).min(1).max(MAX_PRESET_TEXT_EDITS).optional()
    .describe(`定位替换列表（1..${MAX_PRESET_TEXT_EDITS} 处），按顺序生效；用于 entry 正文或 script`),
  content: z.string().optional()
    .describe(`条目正文：用于 create_entry，或给原正文为空的 entry 填入正文（已有正文的条目请用 edits）；最多 ${MAX_LARGE_TEXT} 字`),
  enabled: z.boolean().optional().describe('用于 entry / create_entry：启用开关（create_entry 默认 true）'),
  name: z.string().optional().describe(`用于 info / entry / create_entry：名称，trim 后非空，最多 ${MAX_NAME} 字（info 必填时至少改 name 或 description 一项）`),
  description: presetDescriptionSchema.optional().describe(`仅用于 info：预设说明（可留空字符串清空），最多 512 字`),
  role: z.enum(['system', 'user', 'assistant']).optional()
    .describe('用于 entry / create_entry：消息角色（create_entry 默认 system）'),
  sort_order: z.number().int().optional()
    .describe('用于 entry / create_entry：排序号（create_entry 省略时取当前最大值 + 10）'),
  injection_position: z.union([z.literal(0), z.literal(1)]).optional()
    .describe('用于 entry / create_entry：注入位置（0 相对位置，1 聊天中注入；create_entry 默认 0）'),
  injection_depth: z.number().int().min(0).optional()
    .describe('用于 entry / create_entry：聊天中注入深度（非负整数；create_entry 默认 4）'),
  injection_order: z.number().int().optional()
    .describe('用于 entry / create_entry：聊天中注入顺序（整数；create_entry 默认 100）'),
  is_marker: z.boolean().optional()
    .describe('用于 entry / create_entry：是否为占位标记（create_entry 默认 false）'),
  marker_key: presetMarkerKeySchema.nullable().optional()
    .describe('用于 entry / create_entry：占位标记类型（is_marker=true 必填，普通条目须为 null 或省略）'),
  story_plot_strip: z.boolean().optional().describe('仅用于 settings：是否开启剧情标签剥离'),
  strip_tags: z.array(z.string()).optional().describe('仅用于 settings：剥离标签规则完整列表，整表替换'),
  reason: z.string().max(MAX_REASON).describe('为什么这样改，写给主人看'),
  evidence: evidenceSchema.optional(),
  confidence: z.number().min(0).max(1).describe('对这项建议的把握（0–1）'),
});

export const createPresetProposalSchema = z.strictObject({
  preset_id: z.string().min(1).describe('目标预设 ID（支持至少 8 位唯一前缀）；一份提案只改一个预设'),
  summary: z.string().max(MAX_SUMMARY).describe('一句话概括这份预设修改提案'),
  items: z.array(presetProposalItemSchema).min(1).max(MAX_PRESET_PROPOSAL_ITEMS)
    .describe(`修改项列表，1..${MAX_PRESET_PROPOSAL_ITEMS} 项`),
});
export type CreatePresetProposalInput = z.infer<typeof createPresetProposalSchema>;

type PresetProposalTarget = CreatePresetProposalInput['items'][number]['target'];
type PresetDescriptor = Extract<ProposalItemDescriptor, { target: 'preset' }>;

const PRESET_TARGET_ALLOWED_FIELDS: Record<PresetProposalTarget, ReadonlySet<string>> = {
  entry: new Set([
    'entry_id', 'edits', 'content', 'enabled', 'name', 'role',
    'sort_order', 'injection_position', 'injection_depth', 'injection_order', 'is_marker', 'marker_key',
  ]),
  create_entry: new Set([
    'name', 'role', 'content', 'enabled', 'sort_order',
    'injection_position', 'injection_depth', 'injection_order', 'is_marker', 'marker_key',
  ]),
  delete_entry: new Set(['entry_id']),
  settings: new Set(['story_plot_strip', 'strip_tags']),
  script: new Set(['script', 'edits']),
  info: new Set(['name', 'description']),
};
const PRESET_OPTIONAL_TARGET_FIELDS = [
  'entry_id', 'script', 'edits', 'content', 'enabled', 'name', 'description', 'role',
  'sort_order', 'injection_position', 'injection_depth', 'injection_order', 'is_marker', 'marker_key',
  'story_plot_strip', 'strip_tags',
] as const;

/**
 * 创建预设提示词修改提案，沿用提案批准流程，创建时不写 prompt_presets / prompt_preset_entries。
 * 提案不绑定角色（character_id = NULL），依据只能是 owner_quote 或「无原文依据」note。
 */
export function createPresetProposal(
  db: Database.Database,
  input: CreatePresetProposalInput,
  context: ProposalCreateContext,
): CreateProposalOutcome {
  const resolvedPreset = resolvePresetId(db, input.preset_id);
  if (!resolvedPreset.ok) return { ok: false, errors: [resolvedPreset.error] };
  const preset = loadPresetRecord(db, resolvedPreset.id);
  if (!preset) return { ok: false, errors: [`预设不存在：${resolvedPreset.id}`] };

  const errors: string[] = [];
  const summary = input.summary.trim();
  if (!summary) errors.push('缺少提案概述（summary）');

  const claimedTargets = new Map<string, number>();
  const prepared: PreparedItem[] = [];
  // 同一份提案里连续新建多条且省略 sort_order 时，依次 +10 顺延，与手动新建接口一致
  let nextAutoSortOrder = maxPresetEntrySortOrder(db, preset.id) + 10;

  input.items.forEach((item, index) => {
    const seq = index + 1;
    const itemErrors: string[] = [];
    const reason = item.reason.trim();
    if (!reason) itemErrors.push('缺少理由');

    const allowed = PRESET_TARGET_ALLOWED_FIELDS[item.target];
    const extraFields = PRESET_OPTIONAL_TARGET_FIELDS.filter(field => item[field] !== undefined && !allowed.has(field));
    if (extraFields.length > 0) {
      itemErrors.push(`${item.target} 项不能包含字段：${extraFields.join('、')}`);
    }

    const evidence = checkEvidence(db, null, item.evidence, true, context.sessionId, itemErrors);

    let op: ProposalItemOp = 'update';
    let before: ProposalBefore = null;
    let after: PresetEntryAfter | PresetEntryCreateAfter | { deleted: true } | PresetSettingsAfter | PresetScriptAfter | PresetInfoAfter | null = null;

    if (item.target === 'info') {
      const claimedBy = claimedTargets.get('info');
      if (claimedBy !== undefined) {
        itemErrors.push(`预设基本信息已在第 ${claimedBy} 项中修改，同一份提案里 info 只能出现一次`);
      } else {
        claimedTargets.set('info', seq);
      }
      const changes: PresetInfoAfter = {};
      let fieldError = false;
      if (item.name !== undefined) {
        const trimmedName = item.name.trim();
        if (!trimmedName) {
          itemErrors.push('预设名称不能为空');
          fieldError = true;
        } else if (trimmedName.length > MAX_NAME) {
          itemErrors.push(`预设名称不能超过 ${MAX_NAME} 字`);
          fieldError = true;
        } else if (trimmedName !== preset.name) {
          changes.name = trimmedName;
        }
      }
      if (item.description !== undefined) {
        if (item.description.length > 512) {
          itemErrors.push('预设说明不能超过 512 字');
          fieldError = true;
        } else if (item.description !== preset.description) {
          changes.description = item.description;
        }
      }
      if (!fieldError && Object.keys(changes).length === 0) {
        itemErrors.push(`对预设「${preset.name}」的基本信息没有实际改动`);
      }
      before = {
        preset_info: {
          preset_id: preset.id,
          preset_name: preset.name,
          name: preset.name,
          description: preset.description,
        },
      };
      after = changes;
    } else if (item.target === 'create_entry') {
      op = 'create';
      const trimmedName = item.name?.trim() ?? '';
      if (!trimmedName) {
        itemErrors.push('create_entry 项需要非空的 name');
      } else if (trimmedName.length > MAX_NAME) {
        itemErrors.push(`条目名称不能超过 ${MAX_NAME} 字`);
      }

      const isMarker = item.is_marker ?? false;
      const markerKey = item.marker_key ?? null;
      const content = item.content ?? '';
      if (isMarker) {
        if (!markerKey) itemErrors.push('占位标记（is_marker: true）必须提供有效的 marker_key');
        if (content.length > 0) itemErrors.push('占位标记（marker）条目不能设置正文 content');
      } else {
        if (markerKey !== null) itemErrors.push('普通条目不能设置 marker_key（若要创建占位标记，请同时设 is_marker: true）');
        if (content.length > MAX_LARGE_TEXT) {
          itemErrors.push(`条目正文长度（${content.length}）超过上限（${MAX_LARGE_TEXT}）`);
        }
      }

      const sortOrder = item.sort_order !== undefined ? item.sort_order : nextAutoSortOrder;
      if (item.sort_order === undefined) nextAutoSortOrder += 10;

      before = {
        preset_entry_creation: {
          preset_id: preset.id,
          preset_name: preset.name,
          id: randomUUID(),
        },
      };
      after = {
        name: trimmedName,
        role: item.role ?? 'system',
        content: isMarker ? '' : content,
        enabled: item.enabled ?? true,
        is_marker: isMarker,
        marker_key: isMarker ? markerKey : null,
        injection_position: item.injection_position ?? 0,
        injection_depth: item.injection_depth ?? 4,
        injection_order: item.injection_order ?? 100,
        sort_order: sortOrder,
      };
    } else if (item.target === 'delete_entry') {
      op = 'retire';
      if (item.entry_id === undefined) {
        itemErrors.push('delete_entry 项需要 entry_id');
      } else {
        const resolvedEntry = resolvePresetEntryId(db, preset.id, item.entry_id);
        if (!resolvedEntry.ok) {
          itemErrors.push(resolvedEntry.error);
        } else {
          const entry = loadPresetEntryRecord(db, preset.id, resolvedEntry.id);
          if (!entry) {
            itemErrors.push(`条目 ${resolvedEntry.id} 不存在或不属于预设 ${preset.id}`);
          } else {
            const claimKey = `entry:${entry.id}`;
            const claimedBy = claimedTargets.get(claimKey);
            if (claimedBy !== undefined) {
              itemErrors.push(`条目 ${entry.id} 已在第 ${claimedBy} 项中处理，同一条目在一份提案里只能出现一次`);
            } else {
              claimedTargets.set(claimKey, seq);
            }
            before = {
              preset_entry_deletion: {
                preset_id: preset.id,
                preset_name: preset.name,
                entry: toPresetEntryFullSnapshot(entry),
              },
            };
            after = { deleted: true };
          }
        }
      }
    } else if (item.target === 'entry') {
      if (item.entry_id === undefined) {
        itemErrors.push('entry 项需要 entry_id');
      } else {
        const resolvedEntry = resolvePresetEntryId(db, preset.id, item.entry_id);
        if (!resolvedEntry.ok) {
          itemErrors.push(resolvedEntry.error);
        } else {
          const entry = loadPresetEntryRecord(db, preset.id, resolvedEntry.id);
          if (!entry) {
            itemErrors.push(`条目 ${resolvedEntry.id} 不存在或不属于预设 ${preset.id}`);
          } else {
            const claimKey = `entry:${entry.id}`;
            const claimedBy = claimedTargets.get(claimKey);
            if (claimedBy !== undefined) {
              itemErrors.push(`条目 ${entry.id} 已在第 ${claimedBy} 项中处理，同一条目在一份提案里只能出现一次`);
            } else {
              claimedTargets.set(claimKey, seq);
            }

            const changes: PresetEntryAfter = {};
            let fieldError = false;
            if (item.name !== undefined) {
              const trimmedName = item.name.trim();
              if (!trimmedName) {
                itemErrors.push('条目名称不能为空');
                fieldError = true;
              } else if (trimmedName.length > MAX_NAME) {
                itemErrors.push(`条目名称不能超过 ${MAX_NAME} 字`);
                fieldError = true;
              } else if (trimmedName !== entry.name) {
                changes.name = trimmedName;
              }
            }
            if (item.enabled !== undefined && item.enabled !== entry.enabled) {
              changes.enabled = item.enabled;
            }
            if (item.role !== undefined && item.role !== entry.role) {
              changes.role = item.role;
            }
            if (item.sort_order !== undefined && item.sort_order !== entry.sort_order) {
              changes.sort_order = item.sort_order;
            }
            if (item.injection_position !== undefined && item.injection_position !== entry.injection_position) {
              changes.injection_position = item.injection_position;
            }
            if (item.injection_depth !== undefined && item.injection_depth !== entry.injection_depth) {
              changes.injection_depth = item.injection_depth;
            }
            if (item.injection_order !== undefined && item.injection_order !== entry.injection_order) {
              changes.injection_order = item.injection_order;
            }

            const nextIsMarker = item.is_marker ?? entry.is_marker;
            // 把 marker 改为普通条目且未显式给 marker_key 时，自动清空 marker_key 避免脏状态
            const nextMarkerKey = item.marker_key !== undefined
              ? item.marker_key
              : (item.is_marker === false ? null : entry.marker_key);
            if (nextIsMarker && !nextMarkerKey) {
              itemErrors.push('占位标记（is_marker: true）必须提供有效的 marker_key');
              fieldError = true;
            } else if (!nextIsMarker && nextMarkerKey !== null) {
              itemErrors.push('普通条目不能设置 marker_key（若要改为占位标记，请同时设 is_marker: true）');
              fieldError = true;
            } else {
              if (nextIsMarker !== entry.is_marker) changes.is_marker = nextIsMarker;
              if (nextMarkerKey !== entry.marker_key) changes.marker_key = nextMarkerKey;
            }

            if (item.edits !== undefined && item.content !== undefined) {
              itemErrors.push('edits 和 content 不能同时提供');
              fieldError = true;
            } else if (item.edits !== undefined) {
              if (nextIsMarker) {
                itemErrors.push(`条目「${entry.name}」（${entry.id}）是占位标记（marker），没有正文，不能修改正文`);
                fieldError = true;
              } else {
                const edited = applyTextEdits(entry.content, item.edits);
                if (!edited.ok) {
                  itemErrors.push(edited.error);
                  fieldError = true;
                } else {
                  // 普通条目沿用 promptPresetEntryUpsertSchema 的 MAX_LARGE_TEXT 上限；
                  // 导入的超大条目（如酒馆十几万字条目）已超过该值，允许在其基础上小幅增改而不截断。
                  const maxContentLength = entry.content.length <= MAX_LARGE_TEXT
                    ? MAX_LARGE_TEXT
                    : entry.content.length + MAX_LARGE_TEXT;
                  if (edited.text.length > maxContentLength) {
                    itemErrors.push(`条目正文长度（${edited.text.length}）超过上限（${maxContentLength}）`);
                    fieldError = true;
                  } else {
                    changes.content = edited.text;
                    changes.edits = item.edits;
                  }
                }
              }
            } else if (item.content !== undefined) {
              if (nextIsMarker) {
                itemErrors.push(`条目「${entry.name}」（${entry.id}）是占位标记（marker），没有正文，不能修改正文`);
                fieldError = true;
              } else if (entry.content.length > 0) {
                itemErrors.push('已有正文的条目请用 edits 定位替换，不要用 content 整段覆盖');
                fieldError = true;
              } else if (item.content.length > MAX_LARGE_TEXT) {
                itemErrors.push(`条目正文长度（${item.content.length}）超过上限（${MAX_LARGE_TEXT}）`);
                fieldError = true;
              } else if (item.content !== entry.content) {
                changes.content = item.content;
              }
            }

            if (!fieldError && Object.keys(changes).length === 0) {
              itemErrors.push(`对条目「${entry.name}」（${entry.id}）没有实际改动`);
            }
            before = {
              preset_entry: {
                preset_id: preset.id,
                preset_name: preset.name,
                entry: toPresetEntrySnapshot(entry),
              },
            };
            after = changes;
          }
        }
      }
    } else if (item.target === 'settings') {
      const claimedBy = claimedTargets.get('settings');
      if (claimedBy !== undefined) {
        itemErrors.push(`预设剥离设置已在第 ${claimedBy} 项中修改，同一份提案里只能出现一次`);
      } else {
        claimedTargets.set('settings', seq);
      }

      const changes: PresetSettingsAfter = {};
      let fieldError = false;
      if (item.story_plot_strip !== undefined && item.story_plot_strip !== preset.story_plot_strip) {
        changes.story_plot_strip = item.story_plot_strip;
      }
      if (item.strip_tags !== undefined) {
        const parsedTags = stripTagRulesSchema.safeParse(item.strip_tags);
        if (!parsedTags.success) {
          const detail = parsedTags.error.issues
            .map(issue => (issue.path.length > 0 ? `strip_tags[${issue.path.join('.')}]: ${issue.message}` : issue.message))
            .join('；');
          itemErrors.push(`strip_tags 不合法：${detail}`);
          fieldError = true;
        } else if (JSON.stringify(parsedTags.data) !== JSON.stringify(preset.strip_tags)) {
          changes.strip_tags = parsedTags.data;
        }
      }
      if (!fieldError && Object.keys(changes).length === 0) {
        itemErrors.push(`对预设「${preset.name}」的剥离设置没有实际改动`);
      }
      before = {
        preset_settings: {
          preset_id: preset.id,
          preset_name: preset.name,
          story_plot_strip: preset.story_plot_strip,
          strip_tags: preset.strip_tags,
        },
      };
      after = changes;
    } else {
      if (item.script === undefined) itemErrors.push('script 项需要 script');
      if (item.edits === undefined) itemErrors.push('script 项需要 edits');
      if (item.script !== undefined) {
        if (!isWhitelistedScriptPath(item.script)) {
          itemErrors.push(`脚本路径不在白名单内：${item.script}`);
        } else {
          const scriptInfo = getPresetScript(preset.extensions, item.script);
          if (!scriptInfo) {
            itemErrors.push(`预设「${preset.name}」不存在脚本路径：${item.script}`);
          } else {
            const claimKey = `script:${scriptInfo.path}`;
            const claimedBy = claimedTargets.get(claimKey);
            if (claimedBy !== undefined) {
              itemErrors.push(`脚本 ${scriptInfo.path} 已在第 ${claimedBy} 项中修改，同一脚本在一份提案里只能出现一次`);
            } else {
              claimedTargets.set(claimKey, seq);
            }
            if (item.edits !== undefined) {
              const edited = applyTextEdits(scriptInfo.content, item.edits);
              if (!edited.ok) {
                itemErrors.push(edited.error);
              } else {
                before = {
                  preset_script: {
                    preset_id: preset.id,
                    preset_name: preset.name,
                    path: scriptInfo.path,
                    label: scriptInfo.label,
                    content: scriptInfo.content,
                  },
                };
                after = { content: edited.text, edits: item.edits };
              }
            }
          }
        }
      }
    }

    if (itemErrors.length === 0) {
      prepared.push({
        op,
        reason,
        evidence,
        confidence: item.confidence,
        before,
        after,
        state: 'pending',
        memoryTargets: [],
        candidateTarget: null,
        warning: null,
      });
    }
    for (const message of itemErrors) errors.push(`第 ${seq} 项：${message}`);
  });

  if (errors.length > 0) return { ok: false, errors };
  return savePreparedProposal(db, null, summary, prepared, context);
}

const presetInitialEntrySchema = z.strictObject({
  name: z.string().optional().describe(`条目名称，必填且 trim 后非空，最多 ${MAX_NAME} 字`),
  role: z.enum(['system', 'user', 'assistant']).optional().describe('消息角色，默认 system'),
  content: z.string().optional().describe(`条目正文（普通条目，最多 ${MAX_LARGE_TEXT} 字；占位标记不能设正文）`),
  enabled: z.boolean().optional().describe('启用开关，默认 true'),
  sort_order: z.number().int().optional().describe('排序号，省略时按顺序依次取 10, 20, 30…'),
  injection_position: z.union([z.literal(0), z.literal(1)]).optional().describe('注入位置：0 相对位置（默认），1 聊天中注入'),
  injection_depth: z.number().int().min(0).optional().describe('聊天中注入深度，默认 4'),
  injection_order: z.number().int().optional().describe('聊天中注入顺序，默认 100'),
  is_marker: z.boolean().optional().describe('是否为占位标记，默认 false'),
  marker_key: presetMarkerKeySchema.nullable().optional().describe('占位标记类型（is_marker=true 必填，普通条目省略或 null）'),
});

export const createPresetSchema = z.strictObject({
  summary: z.string().max(MAX_SUMMARY).describe('一句话概括这份新建预设提案'),
  name: z.string().describe(`预设名称，trim 后 1..${MAX_NAME} 字`),
  description: presetDescriptionSchema.optional().describe('预设说明，最多 512 字，默认空字符串'),
  story_plot_strip: z.boolean().optional().describe('是否开启剧情标签剥离，默认 false'),
  strip_tags: stripTagRulesSchema.optional().describe('剥离标签规则列表，默认 []'),
  entries: z.array(presetInitialEntrySchema).max(100).optional()
    .describe('初始条目列表（0..100 条）；省略 sort_order 时依次 10, 20, 30…'),
  reason: z.string().max(MAX_REASON).describe('为什么新建这个预设，写给主人看'),
  evidence: evidenceSchema.optional(),
  confidence: z.number().min(0).max(1).describe('对这项建议的把握（0–1）'),
});
export type CreatePresetInput = z.infer<typeof createPresetSchema>;

/** 从零新建提示词预设提案：创建时不写 prompt_presets / prompt_preset_entries，也不绑定角色外键。 */
export function createPreset(
  db: Database.Database,
  input: CreatePresetInput,
  context: ProposalCreateContext,
): CreateProposalOutcome {
  const errors: string[] = [];
  const summary = input.summary.trim();
  const reason = input.reason.trim();
  if (!summary) errors.push('缺少提案概述（summary）');
  if (!reason) errors.push('缺少理由');

  const name = input.name.trim();
  if (!name) errors.push('预设名称不能为空');
  else if (name.length > MAX_NAME) errors.push(`预设名称不能超过 ${MAX_NAME} 字`);

  const description = input.description ?? '';
  if (description.length > 512) errors.push('预设说明不能超过 512 字');

  const parsedTags = stripTagRulesSchema.safeParse(input.strip_tags ?? []);
  if (!parsedTags.success) {
    errors.push(`strip_tags 不合法：${parsedTags.error.issues.map(issue => issue.message).join('；')}`);
  }

  const entries: PresetEntryCreateAfter[] = [];
  (input.entries ?? []).forEach((entry, index) => {
    const label = `第 ${index + 1} 条初始条目`;
    const trimmedName = entry.name?.trim() ?? '';
    if (!trimmedName) errors.push(`${label}需要非空的 name`);
    else if (trimmedName.length > MAX_NAME) errors.push(`${label}名称不能超过 ${MAX_NAME} 字`);

    const isMarker = entry.is_marker ?? false;
    const markerKey = entry.marker_key ?? null;
    const content = entry.content ?? '';
    if (isMarker) {
      if (!markerKey) errors.push(`${label}：占位标记（is_marker: true）必须提供有效的 marker_key`);
      if (content.length > 0) errors.push(`${label}：占位标记（marker）条目不能设置正文 content`);
    } else {
      if (markerKey !== null) errors.push(`${label}：普通条目不能设置 marker_key（若要创建占位标记，请同时设 is_marker: true）`);
      if (content.length > MAX_LARGE_TEXT) errors.push(`${label}：正文长度（${content.length}）超过上限（${MAX_LARGE_TEXT}）`);
    }

    entries.push({
      name: trimmedName,
      role: entry.role ?? 'system',
      content: isMarker ? '' : content,
      enabled: entry.enabled ?? true,
      is_marker: isMarker,
      marker_key: isMarker ? markerKey : null,
      injection_position: entry.injection_position ?? 0,
      injection_depth: entry.injection_depth ?? 4,
      injection_order: entry.injection_order ?? 100,
      sort_order: entry.sort_order !== undefined ? entry.sort_order : (index + 1) * 10,
    });
  });

  const evidence = checkUnscopedEvidence(db, input.evidence, context.sessionId, errors);
  if (errors.length > 0) return { ok: false, errors };

  return savePreparedProposal(db, null, summary, [{
    op: 'create',
    reason,
    evidence,
    confidence: input.confidence,
    before: { preset_creation: { id: randomUUID() } },
    after: {
      name,
      description,
      story_plot_strip: input.story_plot_strip ?? false,
      strip_tags: parsedTags.success ? parsedTags.data : [],
      entries,
    },
    state: 'pending',
    memoryTargets: [],
    candidateTarget: null,
    warning: null,
  }], context);
}

// ─── 批准与撤销 ─────────────────────────────────────────────

/** 比对条目当前值与快照；可选结构字段只在快照中存在时比对，以兼容旧版已落库提案。 */
function matchesPresetEntrySnapshot(current: PresetEntryRecord, snapshot: PresetEntrySnapshot): boolean {
  if (current.name !== snapshot.name || current.enabled !== snapshot.enabled || current.content !== snapshot.content) {
    return false;
  }
  if (snapshot.is_marker !== undefined && current.is_marker !== snapshot.is_marker) return false;
  if (snapshot.role !== undefined && current.role !== snapshot.role) return false;
  if (snapshot.marker_key !== undefined && current.marker_key !== snapshot.marker_key) return false;
  if (snapshot.injection_position !== undefined && current.injection_position !== snapshot.injection_position) return false;
  if (snapshot.injection_depth !== undefined && current.injection_depth !== snapshot.injection_depth) return false;
  if (snapshot.injection_order !== undefined && current.injection_order !== snapshot.injection_order) return false;
  if (snapshot.sort_order !== undefined && current.sort_order !== snapshot.sort_order) return false;
  return true;
}

/** 删除前核对整行全部业务列，避免把待批期间主人编辑过的条目删掉。 */
function matchesFullPresetEntry(current: PresetEntryRecord, snapshot: PresetEntryFullSnapshot): boolean {
  return matchesPresetEntrySnapshot(current, snapshot)
    && current.is_system_prompt === snapshot.is_system_prompt
    && current.forbid_overrides === snapshot.forbid_overrides
    && JSON.stringify(current.injection_trigger) === JSON.stringify(snapshot.injection_trigger);
}

function buildPresetEntryPatch(after: PresetEntryAfter): PresetEntryFieldPatch {
  const patch: PresetEntryFieldPatch = {};
  if (after.name !== undefined) patch.name = after.name;
  if (after.enabled !== undefined) patch.enabled = after.enabled;
  if (after.content !== undefined) patch.content = after.content;
  if (after.role !== undefined) patch.role = after.role;
  if (after.is_marker !== undefined) patch.is_marker = after.is_marker;
  if (after.marker_key !== undefined) patch.marker_key = after.marker_key;
  if (after.injection_position !== undefined) patch.injection_position = after.injection_position;
  if (after.injection_depth !== undefined) patch.injection_depth = after.injection_depth;
  if (after.injection_order !== undefined) patch.injection_order = after.injection_order;
  if (after.sort_order !== undefined) patch.sort_order = after.sort_order;
  return patch;
}

function buildPresetEntryRestorePatch(after: PresetEntryAfter, original: PresetEntrySnapshot): PresetEntryFieldPatch {
  const restore: PresetEntryFieldPatch = {};
  if ('name' in after) restore.name = original.name;
  if ('enabled' in after) restore.enabled = original.enabled;
  if ('content' in after) restore.content = original.content;
  if ('role' in after && original.role !== undefined) restore.role = original.role;
  if ('is_marker' in after) restore.is_marker = original.is_marker;
  if ('marker_key' in after && original.marker_key !== undefined) restore.marker_key = original.marker_key;
  if ('injection_position' in after && original.injection_position !== undefined) {
    restore.injection_position = original.injection_position;
  }
  if ('injection_depth' in after && original.injection_depth !== undefined) {
    restore.injection_depth = original.injection_depth;
  }
  if ('injection_order' in after && original.injection_order !== undefined) {
    restore.injection_order = original.injection_order;
  }
  if ('sort_order' in after && original.sort_order !== undefined) {
    restore.sort_order = original.sort_order;
  }
  return restore;
}

export function applyPresetItem(
  db: Database.Database,
  proposal: ProposalRow,
  descriptor: PresetDescriptor,
  now: string,
): ItemOutcome {
  switch (descriptor.kind) {
    case 'preset_create': {
      const id = descriptor.id;
      if (proposal.character_id !== null) {
        return { state: 'stale', detail: '新建预设提案不应绑定角色，没有创建' };
      }
      if (db.prepare('SELECT 1 FROM prompt_presets WHERE id = ?').get(id)) {
        return { state: 'stale', detail: `预设 ID ${id} 已被使用，没有创建` };
      }
      insertPresetRecord(db, { id, ...descriptor.after }, now);
      for (const entry of descriptor.after.entries) {
        createPresetEntry(db, id, randomUUID(), entry, now);
      }
      const preset = loadPresetRecord(db, id)!;
      const createdEntries = listPresetEntries(db, id);
      return {
        state: 'applied',
        indexIds: [],
        result: emptyApplyResult({
          preset_creation: {
            id: preset.id,
            name: preset.name,
            description: preset.description,
            story_plot_strip: preset.story_plot_strip,
            strip_tags: preset.strip_tags,
            updated_at: preset.updated_at,
            entries: createdEntries,
          },
        }),
      };
    }

    case 'preset_info_update': {
      const target = descriptor.before;
      const preset = loadPresetRecord(db, target.preset_id);
      if (!preset || preset.name !== target.name || preset.description !== target.description) {
        return {
          state: 'stale',
          detail: `预设「${target.preset_name}」的基本信息在提案生成后已被改动或删除，没有修改`,
        };
      }
      const patch: { name?: string; description?: string } = {};
      if (descriptor.after.name !== undefined) patch.name = descriptor.after.name;
      if (descriptor.after.description !== undefined) patch.description = descriptor.after.description;
      updatePresetInfo(db, target.preset_id, patch, now);
      return {
        state: 'applied',
        indexIds: [],
        result: emptyApplyResult({
          preset_info: {
            preset_id: target.preset_id,
            name: patch.name ?? preset.name,
            description: patch.description ?? preset.description,
          },
        }),
      };
    }

    case 'preset_entry_create': {
      const target = descriptor.before;
      const preset = loadPresetRecord(db, target.preset_id);
      if (!preset) {
        return { state: 'stale', detail: `预设「${target.preset_name}」（${target.preset_id}）已删除，没有新增条目` };
      }
      if (db.prepare('SELECT 1 FROM prompt_preset_entries WHERE id = ?').get(target.id)) {
        return { state: 'stale', detail: `预设条目 ID ${target.id} 已被使用，没有新增` };
      }
      createPresetEntry(db, target.preset_id, target.id, descriptor.after, now);
      return {
        state: 'applied',
        indexIds: [],
        result: emptyApplyResult({
          preset_entry_creation: { preset_id: target.preset_id, id: target.id, ...descriptor.after },
        }),
      };
    }

    case 'preset_entry_delete': {
      const target = descriptor.before;
      const preset = loadPresetRecord(db, target.preset_id);
      const current = preset ? loadPresetEntryRecord(db, target.preset_id, target.entry.id) : null;
      if (!preset || !current || !matchesFullPresetEntry(current, target.entry)) {
        return {
          state: 'stale',
          detail: `预设「${target.preset_name}」的条目「${target.entry.name}」（${target.entry.id}）在提案生成后已被改动或删除，没有删除`,
        };
      }
      deletePresetEntry(db, target.preset_id, target.entry.id, now);
      return {
        state: 'applied',
        indexIds: [],
        result: emptyApplyResult({
          preset_entry_deletion: { preset_id: target.preset_id, id: target.entry.id },
        }),
      };
    }

    case 'preset_entry_update': {
      const target = descriptor.before;
      const preset = loadPresetRecord(db, target.preset_id);
      const current = preset ? loadPresetEntryRecord(db, target.preset_id, target.entry.id) : null;
      if (!preset || !current || !matchesPresetEntrySnapshot(current, target.entry)) {
        return {
          state: 'stale',
          detail: `预设「${target.preset_name}」的条目「${target.entry.name}」（${target.entry.id}）在提案生成后已被改动或删除，没有修改`,
        };
      }
      const nextIsMarker = descriptor.after.is_marker ?? current.is_marker;
      if (nextIsMarker && descriptor.after.content !== undefined) {
        throw new Error(`占位标记条目「${current.name}」不能修改正文`);
      }
      const patch = buildPresetEntryPatch(descriptor.after);
      updatePresetEntryFields(db, target.preset_id, target.entry.id, patch, now);
      return {
        state: 'applied',
        indexIds: [],
        result: emptyApplyResult({
          preset_entry: {
            preset_id: target.preset_id,
            id: target.entry.id,
            name: patch.name ?? current.name,
            enabled: patch.enabled ?? current.enabled,
            content: patch.content ?? current.content,
            is_marker: patch.is_marker ?? current.is_marker,
            role: patch.role ?? current.role,
            marker_key: patch.marker_key !== undefined ? patch.marker_key : current.marker_key,
            injection_position: patch.injection_position ?? current.injection_position,
            injection_depth: patch.injection_depth ?? current.injection_depth,
            injection_order: patch.injection_order ?? current.injection_order,
            sort_order: patch.sort_order ?? current.sort_order,
          },
        }),
      };
    }

    case 'preset_settings_update': {
      const target = descriptor.before;
      const preset = loadPresetRecord(db, target.preset_id);
      if (
        !preset
        || preset.story_plot_strip !== target.story_plot_strip
        || JSON.stringify(preset.strip_tags) !== JSON.stringify(target.strip_tags)
      ) {
        return {
          state: 'stale',
          detail: `预设「${target.preset_name}」的标签剥离设置在提案生成后已被改动或删除，没有修改`,
        };
      }
      const patch: { story_plot_strip?: boolean; strip_tags?: string[] } = {};
      if (descriptor.after.story_plot_strip !== undefined) patch.story_plot_strip = descriptor.after.story_plot_strip;
      if (descriptor.after.strip_tags !== undefined) {
        const validated = stripTagRulesSchema.safeParse(descriptor.after.strip_tags);
        if (!validated.success) {
          throw new Error(`strip_tags 不合法：${validated.error.issues.map(issue => issue.message).join('；')}`);
        }
        patch.strip_tags = validated.data;
      }
      updatePresetSettings(db, target.preset_id, patch, now);
      return {
        state: 'applied',
        indexIds: [],
        result: emptyApplyResult({
          preset_settings: {
            preset_id: target.preset_id,
            story_plot_strip: patch.story_plot_strip ?? preset.story_plot_strip,
            strip_tags: patch.strip_tags ?? preset.strip_tags,
          },
        }),
      };
    }

    case 'preset_script_update': {
      const target = descriptor.before;
      const preset = loadPresetRecord(db, target.preset_id);
      const currentScript = preset ? getPresetScript(preset.extensions, target.path) : null;
      if (!preset || !currentScript || currentScript.content !== target.content) {
        return {
          state: 'stale',
          detail: `预设「${target.preset_name}」的脚本「${target.label}」（${target.path}）在提案生成后已被改动或删除，没有修改`,
        };
      }
      const nextExtensions = setPresetScript(preset.extensions, target.path, descriptor.after.content);
      updatePresetExtensions(db, target.preset_id, nextExtensions, now);
      return {
        state: 'applied',
        indexIds: [],
        result: emptyApplyResult({
          preset_script: {
            preset_id: target.preset_id,
            path: target.path,
            content: descriptor.after.content,
          },
        }),
      };
    }
  }
}

export function undoPresetItem(
  db: Database.Database,
  proposal: ProposalRow,
  descriptor: PresetDescriptor,
  result: ProposalApplyResult,
  now: string,
): void {
  switch (descriptor.kind) {
    case 'preset_create': {
      const id = descriptor.id;
      const applied = result.preset_creation;
      const preset = loadPresetRecord(db, id);
      if (
        proposal.character_id !== null || !applied || applied.id !== id || !preset
        || preset.name !== applied.name
        || preset.description !== applied.description
        || preset.story_plot_strip !== applied.story_plot_strip
        || JSON.stringify(preset.strip_tags) !== JSON.stringify(applied.strip_tags)
        || JSON.stringify(listPresetEntries(db, id)) !== JSON.stringify(applied.entries)
      ) {
        throw new ProposalUndoConflict(`预设「${applied?.name ?? id}」（${id}）在创建后已被改动或删除，不能撤销`);
      }
      const boundDefault = db.prepare('SELECT 1 FROM characters WHERE active_preset_id = ? LIMIT 1').get(id);
      const boundModel = db.prepare('SELECT 1 FROM character_model_preset_bindings WHERE preset_id = ? LIMIT 1').get(id);
      if (boundDefault || boundModel) {
        throw new ProposalUndoConflict(`预设「${preset.name}」已被角色绑定（默认或按模型绑定），请先解绑后再撤销创建`);
      }
      db.prepare('DELETE FROM prompt_preset_entries WHERE preset_id = ?').run(id);
      db.prepare('DELETE FROM prompt_presets WHERE id = ?').run(id);
      return;
    }

    case 'preset_info_update': {
      const target = descriptor.before;
      const applied = result.preset_info;
      const preset = loadPresetRecord(db, target.preset_id);
      if (
        !applied || applied.preset_id !== target.preset_id || !preset
        || preset.name !== applied.name || preset.description !== applied.description
      ) {
        throw new ProposalUndoConflict(`预设「${target.preset_name}」的基本信息在批准后又被改动或删除，不能撤销`);
      }
      const restore: { name?: string; description?: string } = {};
      if ('name' in descriptor.after) restore.name = target.name;
      if ('description' in descriptor.after) restore.description = target.description;
      updatePresetInfo(db, target.preset_id, restore, now);
      return;
    }

    case 'preset_entry_create': {
      const target = descriptor.before;
      const applied = result.preset_entry_creation;
      const preset = loadPresetRecord(db, target.preset_id);
      const current = preset ? loadPresetEntryRecord(db, target.preset_id, target.id) : null;
      if (
        !applied || applied.preset_id !== target.preset_id || applied.id !== target.id
        || !preset || !current
        || !matchesPresetEntrySnapshot(current, applied)
      ) {
        throw new ProposalUndoConflict(
          `预设「${target.preset_name}」新建的条目「${applied?.name ?? ''}」（${target.id}）在批准后又被改动或删除，不能撤销`,
        );
      }
      deletePresetEntry(db, target.preset_id, target.id, now);
      return;
    }

    case 'preset_entry_delete': {
      const target = descriptor.before;
      const applied = result.preset_entry_deletion;
      const preset = loadPresetRecord(db, target.preset_id);
      if (!applied || applied.preset_id !== target.preset_id || applied.id !== target.entry.id || !preset) {
        throw new ProposalUndoConflict(
          `预设「${target.preset_name}」已删除或状态不匹配，无法还原条目「${target.entry.name}」`,
        );
      }
      if (db.prepare('SELECT 1 FROM prompt_preset_entries WHERE id = ?').get(target.entry.id)) {
        throw new ProposalUndoConflict(
          `预设条目 ID ${target.entry.id} 已被重新占用，不能撤销删除`,
        );
      }
      restoreDeletedPresetEntry(db, target.preset_id, target.entry, now);
      return;
    }

    case 'preset_entry_update': {
      const target = descriptor.before;
      const applied = result.preset_entry;
      const preset = loadPresetRecord(db, target.preset_id);
      const current = preset ? loadPresetEntryRecord(db, target.preset_id, target.entry.id) : null;
      if (
        !applied || applied.preset_id !== target.preset_id || applied.id !== target.entry.id
        || !preset || !current
        || !matchesPresetEntrySnapshot(current, applied)
      ) {
        throw new ProposalUndoConflict(
          `预设「${target.preset_name}」的条目「${target.entry.name}」（${target.entry.id}）在批准后又被改动或删除，不能撤销`,
        );
      }
      const restore = buildPresetEntryRestorePatch(descriptor.after, target.entry);
      updatePresetEntryFields(db, target.preset_id, target.entry.id, restore, now);
      return;
    }

    case 'preset_settings_update': {
      const target = descriptor.before;
      const applied = result.preset_settings;
      const preset = loadPresetRecord(db, target.preset_id);
      if (
        !applied || applied.preset_id !== target.preset_id
        || !preset
        || preset.story_plot_strip !== applied.story_plot_strip
        || JSON.stringify(preset.strip_tags) !== JSON.stringify(applied.strip_tags)
      ) {
        throw new ProposalUndoConflict(
          `预设「${target.preset_name}」的标签剥离设置在批准后又被改动或删除，不能撤销`,
        );
      }
      const restore: { story_plot_strip?: boolean; strip_tags?: string[] } = {};
      if ('story_plot_strip' in descriptor.after) restore.story_plot_strip = target.story_plot_strip;
      if ('strip_tags' in descriptor.after) restore.strip_tags = target.strip_tags;
      updatePresetSettings(db, target.preset_id, restore, now);
      return;
    }

    case 'preset_script_update': {
      const target = descriptor.before;
      const applied = result.preset_script;
      const preset = loadPresetRecord(db, target.preset_id);
      const currentScript = preset ? getPresetScript(preset.extensions, target.path) : null;
      if (
        !applied || applied.preset_id !== target.preset_id || applied.path !== target.path
        || !preset || !currentScript || currentScript.content !== applied.content
      ) {
        throw new ProposalUndoConflict(
          `预设「${target.preset_name}」的脚本「${target.label}」（${target.path}）在批准后又被改动或删除，不能撤销`,
        );
      }
      const nextExtensions = setPresetScript(preset.extensions, target.path, target.content);
      updatePresetExtensions(db, target.preset_id, nextExtensions, now);
      return;
    }
  }
}
