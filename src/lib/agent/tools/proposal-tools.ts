import type { z } from 'zod';
import {
  NO_EVIDENCE_NOTE,
  createCharacter,
  createCharacterConfigProposal,
  createCharacterConfigProposalSchema,
  createCharacterSchema,
  createCharacterProposal,
  createCharacterProposalSchema,
  createConversationProposal,
  createConversationProposalSchema,
  createCreativeConfigProposal,
  createCreativeConfigProposalSchema,
  createMemoryProfileProposal,
  createMemoryProfileProposalSchema,
  createMemoryProposal,
  createMemoryProposalSchema,
  createMessageProposal,
  createMessageProposalSchema,
  createPreset,
  createPresetProposal,
  createPresetProposalSchema,
  createPresetSchema,
  createTaskModelProposal,
  createTaskModelProposalSchema,
  createWorksProposal,
  createWorksProposalSchema,
  type CreateProposalOutcome,
} from '@/lib/agent/proposals';
import { defineWriteTool, type AgentToolContext } from './types';

function defineProposalTool<S extends z.ZodObject>(spec: {
  name: string;
  description: string;
  schema: S;
  create: (
    db: AgentToolContext['db'],
    args: z.infer<S>,
    context: { sessionId: string | null; now: string },
  ) => CreateProposalOutcome;
  pendingNote: string;
  reportOnlyNote?: string;
}) {
  return defineWriteTool({
    name: spec.name,
    description: spec.description,
    schema: spec.schema,
    execute(args, ctx) {
      const outcome = spec.create(ctx.db, args, { sessionId: ctx.sessionId, now: new Date().toISOString() });
      if (!outcome.ok) {
        return { result: { ok: false, error: `提案未创建：\n${outcome.errors.join('\n')}` } };
      }
      const pending = outcome.items.filter(item => item.state === 'pending').length;
      const warnings = outcome.items.filter(item => item.warning).map(item => `第 ${item.seq} 项：${item.warning}`);
      return {
        result: {
          ok: true,
          proposal_id: outcome.proposalId,
          pending_items: pending,
          ...(spec.reportOnlyNote !== undefined ? { reported_conflicts: outcome.items.length - pending } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
          note: pending > 0 ? spec.pendingNote : (spec.reportOnlyNote ?? spec.pendingNote),
        },
        terminate: pending > 0,
      };
    },
  });
}

/**
 * 唯一与记忆修改有关的工具：只生成待批准的提案，不修改 memories。
 * 含可执行项时结束本轮，避免模型在主人批准前声称已经完成。
 */
export const createMemoryProposalTool = defineProposalTool({
  name: 'create_memory_proposal',
  description: `生成待主人批准的记忆修改提案。提案本身不改记忆，主人在卡片上逐项批准后才生效。
每项的 op：
- create：新增记忆。fields 必填 content、category，可选 tags、memory_kind、importance、emotional_weight、pinned。
- update：修改 memory_id 指向的记忆（默认仅改 active；主人明确要求时也可改 archived、summarized），fields 只写要改的字段。修正来源时显式写 source_msg_ids，表示完整替换列表（只保留真正支撑正文的消息），[] 清空；未写则不修改来源。非空列表批准后标为逐条选定，清空后为未标注。
- retire：让 memory_id 指向的过时记忆退场（变为 superseded，不再进入聊天）。处理前后矛盾时用它，不要合并矛盾的记忆。
- merge：把 memory_ids 中描述同一件事的重复记忆（至少 2 条）合并成一条。fields 必填 content，可选 category、tags、memory_kind、importance。
- archive：把 memory_ids 归档成一条摘要，fields 只填 content（摘要正文）。
- repair_candidate：把 candidate_id 指向的待修复提取记录补回成记忆。memories 列出要补回的每条记忆（各自必填 content、category），批准时整体生效。来源默认取原提取任务的消息，evidence.message_ids 只能在其中收窄。原任务已成功时补回可能重复，先用 list_repairable_candidates 看任务状态，再用 search_memories 查是否已有。
- discard_candidate：丢弃 candidate_id 指向的待修复提取记录。
- report_conflict：报告 memory_ids（至少 2 条）之间无法合并的矛盾。只记录发现，不会执行，也不结束本轮。时间先后清楚时，可以在同一份提案里附上对旧记忆的 retire，卡片会标成「矛盾建议退场」并默认不勾选，由主人确认。
依据：新增、修改正文或来源、退场、合并、归档和矛盾报告必须有依据；来源新列表非空且没有另给消息依据时，系统会复用新列表作为 evidence.message_ids。evidence 只记录修改依据，不会隐式替换已有来源，来源修改必须显式写 fields.source_msg_ids。依据是主人在本会话里的指示（例如确认了日期、要求删掉某句话）时，把主人的原话逐字写进 evidence.owner_quote；补回只在原任务没有可用的来源消息时才需要自己给出。确实没有原文依据时 message_ids 留空，note 以「${NO_EVIDENCE_NOTE}」开头，后面可以写原因。
记忆 ID 和消息 ID 可以写至少 8 位的唯一前缀，系统会补全；对应多条时会列出候选，按完整 ID 重试。
「修改前」由系统从数据库读取，无需提供。任何一项不合法时整份提案不会创建，按返回的原因修正后重试。
含可执行项时，提案生成后本轮立即结束，等主人决定；不要声称已经修改。`,
  schema: createMemoryProposalSchema,
  create: createMemoryProposal,
  pendingNote: '提案已生成，等待主人批准。本轮到此结束，批准前不要声称已经修改。',
  reportOnlyNote: '矛盾发现已记录，可以继续工作。',
});

export const createCharacterProposalTool = defineProposalTool({
  name: 'create_character_proposal',
  description: `生成待主人批准的角色卡修改提案。先用 get_character 读取当前设定，再在 fields 里只写要修改的文本字段。
只改一个角色时，直接写 character_id、fields、reason、evidence、confidence。要改多个角色时用 items 一次提交，每项写一个角色的这几个字段，主人可以逐项批准；不要分成多次调用，也不要和顶层的单角色字段混用。每份最多 50 项，同一个角色只能出现一次，它的全部改动写进同一项。
支持 name（名称）、basic_info（基础信息）、personality（性格）、scenario（场景）、greeting（开场白）、alternate_greetings（备用开场白完整 string[] 列表，整表替换，最多 100 条）、example_dialogue（示例对话）、system_prompt（角色系统提示）、other_info（其他信息）、image_tags（角色生图标签）、user_image_tags（用户生图标签）、image_prompt_other_requirements（生图其他要求）。空字符串清空文本，未写的字段保持原值。头像用角色设置入口；预设绑定、记忆注入模式与回复建议开关用 create_character_config_proposal；后台任务接口、后台任务模型、生图提示词模型、各自思考强度与按模型全局共享的任务系统提示词请改用 create_task_model_proposal（不要塞进 fields.system_prompt）。
reason 说明修改理由，evidence 提供该角色的对话消息 ID 或逐字摘录本会话里主人的指示到 owner_quote；确实没有原文依据的创作建议，note 以「${NO_EVIDENCE_NOTE}」开头并解释。不要把依据说明写进角色设定。
系统读取完整修改前快照，一项包含该角色这次列出的全部字段，主人在卡片上批准后才一起生效，支持逐项撤销。期间角色卡已被编辑时该项会过期，不影响其他角色。任何一项不合法时整份提案不会创建，按返回的原因修正后重试。
生成成功后本轮立即结束，等待主人批准；不要声称已经修改。`,
  schema: createCharacterProposalSchema,
  create: createCharacterProposal,
  pendingNote: '角色卡提案已生成，等待主人批准。本轮到此结束，批准前不要声称已经修改。',
});

export const createMessageProposalTool = defineProposalTool({
  name: 'create_message_proposal',
  description: `生成待主人批准的聊天消息修改提案，用于修改角色对话里已有消息的正文（用户或角色的发言）。提案本身不改消息，主人在卡片上逐项批准后才生效，支持撤销。
先读到消息的完整原文：用 read_messages，或给 search_messages 传 content: "full"（默认只给长消息的片段）。items 每项修改一条消息：message_id 是目标消息，content 是修改后的完整正文（不是片段或差异），没有改动的部分逐字保留，包括换行、标点和 [IMG] 等标记。一份提案里的消息须属于同一个角色。
只能改正文，不能新增、删除消息，也不能改附件或切换版本，这些由主人在聊天界面操作。修改消息不会自动更新由它提取出的记忆，需要时另用 create_memory_proposal。
每项都要有 reason 和依据：主人在本会话里的指示逐字写进 evidence.owner_quote，或在 evidence.message_ids 给出支撑修改的角色对话消息 ID；确实没有原文依据时，note 以「${NO_EVIDENCE_NOTE}」开头并解释。
消息 ID 可以写至少 8 位的唯一前缀。「修改前」由系统从数据库读取；期间消息已被编辑时该项会过期。任何一项不合法时整份提案不会创建，按返回的原因修正后重试。
生成成功后本轮立即结束，等待主人批准；不要声称已经修改。`,
  schema: createMessageProposalSchema,
  create: createMessageProposal,
  pendingNote: '消息修改提案已生成，等待主人批准。本轮到此结束，批准前不要声称已经修改。',
});

/** 片单唯一的写入入口：只生成待批准的提案，不修改 character_works。 */
export const createWorksProposalTool = defineProposalTool({
  name: 'create_works_proposal',
  description: `生成待主人批准的作品片单修改提案。片单只收电影、剧集/动画、书、游戏，每部作品一个条目。提案本身不改片单，主人在卡片上逐项批准后才生效，支持撤销。
先用 get_works_catalog 读取当前片单。items 每项处理一部作品：
- create：新增条目。type、title、status 必填，可选 aliases、rating、progress、note、first_seen_at（不填时取依据里最早的时间）。片单里已有同一部作品（规范名或别名相同）时不能 create，要对它 update；主人移除过的条目也一样，对它 update 就是恢复。
- update：修改 work_id 指向的条目，只写要改的字段；rating、progress、note 写空字符串表示清空；aliases 是完整列表，会整个替换，改名时把旧名也放进 aliases。first_seen_at 不会推算，要更正时显式写上。对已移除的条目 update 会同时恢复它。
- retire：移除 work_id 指向的条目（收进「已移除」，主人可以恢复）。合并重复条目时，update 保留的一条并合并别名，同一份提案里 retire 另一条。
同一个条目、同一部作品在一份提案里只能出现一次。每份最多 50 项，作品更多时分成几份提案。
每项都要有 reason 和依据：evidence.memory_ids 写支持它的记忆 ID（已归档、已总结、被合并的原始记忆都可以），evidence.message_ids 写对话消息 ID；被新说法取代或已退场的记忆不能当依据。主人在本会话里的指示逐字写进 evidence.owner_quote；确实没有原文依据时，note 以「${NO_EVIDENCE_NOTE}」开头并解释。批准时依据会并入条目的来源。
条目 ID、记忆 ID 和消息 ID 可以写至少 8 位的唯一前缀。「修改前」由系统读取；期间条目被改动时该项会过期。任何一项不合法时整份提案不会创建，按返回的原因修正后重试。
生成成功后本轮立即结束，等待主人批准；不要声称已经修改。`,
  schema: createWorksProposalSchema,
  create: createWorksProposal,
  pendingNote: '片单提案已生成，等待主人批准。本轮到此结束，批准前不要声称已经修改。',
});

export const createPresetProposalTool = defineProposalTool({
  name: 'create_preset_proposal',
  description: `生成待主人批准的提示词预设修改提案。提案本身不改预设，主人在卡片上逐项批准后才生效，支持撤销。
先用 get_preset 和 read_preset_text 读到目标原文与结构再修改；只改需要改的地方，不要无故改动其他内容。一份提案只改一个预设（preset_id、entry_id 均支持至少 8 位的唯一前缀）。从零新建整个预设请改用 create_preset。
items 每项指定 target：
- entry：修改 entry_id 指向的条目，支持正文（已有正文用 edits 定位替换；原正文为空时可用 content 填入）、名称（name）、启用开关（enabled）及结构属性（role、sort_order、injection_position[0 相对/1 聊天中]、injection_depth、injection_order、is_marker、marker_key）；占位标记（marker）条目不能改正文。
- create_entry：新建条目，name 必填，可选 role（默认 system）、content（普通条目）、enabled（默认 true）、sort_order（省略取当前最大 +10）、injection_position（默认 0）、injection_depth（默认 4）、injection_order（默认 100）、is_marker（默认 false）、marker_key（is_marker=true 时必填）。
- delete_entry：删除 entry_id 指向的条目，批准后移除，支持无损撤销。
- settings：修改标签剥离设置（story_plot_strip、strip_tags 整表替换）。
- script：修改 SPreset 运行时白名单脚本（script 路径 + edits）；脚本会在每次用这个预设聊天时执行，修改脚本要格外谨慎。
- info：修改预设基本信息（name、description，至少一项有变化；同一份提案最多出现一次）。
定位替换 edits 按顺序依次作用在文本上：old_text 必须逐字复制原文且在当时的文本中恰好出现一次（重叠出现也算多次），不唯一时多带前后上下文；new_text 为空字符串表示删除。同一条目（修改或删除）、同一脚本路径、settings、info 在一份提案里各自只能出现一次。
每项都要有 reason 和依据：预设不绑定角色，不接受 evidence.message_ids，只能把主人在本会话里的原话逐字写进 evidence.owner_quote；确实没有原文依据时，note 以「${NO_EVIDENCE_NOTE}」开头并解释。
「修改前」由系统从数据库读取；期间目标已被改动时该项会过期。任何一项不合法时整份提案不会创建，按返回的原因修正后重试。
生成成功后本轮立即结束，等待主人批准；不要声称已经修改。`,
  schema: createPresetProposalSchema,
  create: createPresetProposal,
  pendingNote: '预设修改提案已生成，等待主人批准。本轮到此结束，批准前不要声称已经修改。',
});

export const createCharacterTool = defineProposalTool({
  name: 'create_character',
  description: `从零生成待主人批准的新角色卡提案，无需已有角色 ID。这里只创建提案，批准后才创建角色。
fields.name 必填且不能为空，其余可选角色卡文本字段（含 alternate_greetings 备用开场白数组）与 create_character_proposal 相同；未写的文本为空、备用开场白为空数组，完整保留设定。不要传头像、模型、供应商或预设绑定，新角色使用正常新建默认配置（预设绑定可在批准后另用 create_character_config_proposal）。
reason 说明创作理由，evidence.owner_quote 逐字摘录本会话里主人的要求；确实没有原文依据时，note 以「${NO_EVIDENCE_NOTE}」开头并解释。新角色尚无对话，不接受 evidence.message_ids。
生成成功后本轮立即结束，等待主人批准；批准前不要声称角色已经创建，也不要先创建空白角色。未修改、未产生关联数据的新角色可以撤销创建。`,
  schema: createCharacterSchema,
  create: createCharacter,
  pendingNote: '新角色卡提案已生成，等待主人批准。本轮到此结束，批准前不要声称角色已经创建。',
});

export const createTaskModelProposalTool = defineProposalTool({
  name: 'create_task_model_proposal',
  description: `生成待主人批准的任务模型与全局模型系统提示词修改提案。提案本身不改配置，主人在卡片上逐项批准后才生效，支持撤销。
先用 get_character 查看角色当前任务模型配置（提示词只有字数摘要），必要时用 list_providers 查可用供应商 ID（绝不含密钥）、用 read_task_model_prompt 读全局系统提示词原文。
items 每项用 target 区分两类操作，可在同一张卡片里组合多个角色和多个全局模型提示词，一次提交不要分多次调用：
- target: "character"：改单个角色的任务模型配置。必填 character_id、reason、confidence，可选 evidence。只写要改的字段（至少一项有实际变化）：
  · background_provider_id：任务接口 ID（精确或 ≥8 位唯一前缀），"" 回退主聊天接口；
  · background_model：后台任务模型（记忆提取、画像、总结、归档、刷新回复建议等），"" 回退主聊天模型；
  · image_prompt_model：生图提示词模型，"" 跟随后台任务模型（连同它的思考强度和后台提示词）；
  · background_reasoning_by_model / image_prompt_reasoning_by_model：{ 模型名: 思考强度 | null }，按模型局部合并，未提及的模型保持不变，null 删除该模型键。合法强度：default/low/medium/high/xhigh/max。注意思考强度绑在「实际生效的模型名」上：background_model 留空时用主聊天模型的名字作键；image_prompt_model 留空时运行时不看 image_prompt_reasoning_by_model，而看后台模型的 background_reasoning_by_model。
  同一角色在一份提案里只能出现一次。
- target: "system_prompt"：改按模型全局共享的系统提示词（所有用这个模型的角色都会受影响，请先确认影响范围）。必填 kind（background 后台任务 / image_prompt 生图提示词）、model、reason、confidence；content 与 edits 必须且只能给一个：
  · edits：1..20 处 { old_text, new_text } 定位替换，old_text 逐字复制原文且在原文恰好出现一次（顺序生效），当前提示词为空或未配置时不能用；
  · content：整段设置或覆盖，"" 表示清空并删除该模型键，最长 32768 字。
  同一 (kind, model) 在一份提案里只能出现一次。
依据：角色的 character 项可给 evidence.message_ids（支持前缀补全）、evidence.owner_quote 或「${NO_EVIDENCE_NOTE}」开头的 note；全局 system_prompt 项不绑定角色，不能给 message_ids，只接受本会话主人的 owner_quote 或「${NO_EVIDENCE_NOTE}」开头的 note。
「修改前」由系统从数据库读取；期间目标被改动时该项会过期，不影响其他项。任何一项不合法时整份提案不会创建，按返回的原因修正后重试。
生成成功后本轮立即结束，等待主人批准；不要声称已经修改。`,
  schema: createTaskModelProposalSchema,
  create: createTaskModelProposal,
  pendingNote: '任务模型修改提案已生成，等待主人批准。本轮到此结束，批准前不要声称已经修改。',
});

export const createPresetTool = defineProposalTool({
  name: 'create_preset',
  description: `从零生成待主人批准的新提示词预设提案，无需已有预设 ID。这里只创建提案，批准后才真正创建预设（不会自动绑定给任何角色，绑定请再用 create_character_config_proposal）。
name 必填（trim 后 1..100 字），可选 description（≤512 字）、story_plot_strip（默认 false）、strip_tags（规则如 "tag" 保留内容 / "#tag" 删整块，最多 64 条不重复）、entries（0..100 条初始条目）。初始条目字段与 create_preset_proposal 的 create_entry 相同（name、role、content、enabled、sort_order、injection_position、injection_depth、injection_order、is_marker、marker_key）；省略 sort_order 时按顺序依次取 10、20、30…，省略其余项时与 create_entry 默认值一致。
reason 说明创建理由，evidence.owner_quote 逐字摘录本会话里主人的要求；确实没有原文依据时 note 以「${NO_EVIDENCE_NOTE}」开头并解释。新预设不接受 evidence.message_ids。
批准前不会创建预设，生成成功后本轮立即结束。未改动、未绑定角色的新建预设可以撤销创建（连同初始条目一并删除）。`,
  schema: createPresetSchema,
  create: createPreset,
  pendingNote: '新预设提案已生成，等待主人批准。本轮到此结束，批准前不要声称预设已经创建。',
});

export const createCharacterConfigProposalTool = defineProposalTool({
  name: 'create_character_config_proposal',
  description: `生成待主人批准的角色运行配置、预设绑定与侧边栏分组修改提案。提案本身不改配置或分组，主人在卡片上逐项批准后才生效，支持撤销。
先用 get_character（看 active_preset_id、model_preset_bindings、memory_chat_injection_mode、reply_suggestions_enabled）、list_characters（看 groups 分组与成员）和 list_presets 读取当前值与预设 ID。items 每项用 target 区分三种操作：
- target: "character_config"：改单个角色运行配置。必填 character_id、reason、confidence；至少改一项（未改字段保持原值，禁止混入分组字段）：
  · active_preset_id：默认预设 ID（支持 ≥8 位前缀），null / "" / "${'__none__'}" 表示不使用预设；
  · model_preset_bindings：按模型预设绑定整表替换（最多 64 条 { model, preset_id }，model trim 非空且不重复，preset_id 可为预设 ID 或 "__none__"，传 [] 清空）；
  · memory_chat_injection_mode：记忆注入模式 full / local / hybrid / vector；
  · reply_suggestions_enabled：是否开启回复建议。
  同一 character_id 在一份提案里只能出现一次。evidence 可给该角色的 message_ids（支持前缀补全）、owner_quote 或「${NO_EVIDENCE_NOTE}」开头的 note。
- target: "rename_group"：重命名已有非空分组，必填 group_id、name（trim 后 1..40 字，与原名不同）、reason、confidence；同一 group_id 只能出现一次。不绑定单角色，evidence 只接受 owner_quote 或「${NO_EVIDENCE_NOTE}」开头的 note。
- target: "group_layout"：调整角色分组归属，必填 character_ids（1..50 个不重复角色 ID）、reason、confidence，目标分组三选一：group_id 字符串（放入已有非空分组并追加到末尾，不传 group_name）、group_name（新建分组并放入，≤40 字，不传 group_id）、group_id: null（移出原分组放回顶层，不传 group_name）。同一份提案里 group_layout 最多 1 项，且不得与同一分组的 rename_group 同提案。角色全部移出导致分组变空时该分组会自动解散（撤销可无损恢复）。不绑定单角色。
若整份提案都是同一角色的 character_config 项会归属该角色，否则不绑定角色外键。「修改前」由系统读取，批准前若被外部改动会标为过期。任何一项不合法整份不创建，按原因修正后重试。
生成成功后本轮立即结束，等待主人批准；不要声称已经修改。`,
  schema: createCharacterConfigProposalSchema,
  create: createCharacterConfigProposal,
  pendingNote: '角色配置/分组提案已生成，等待主人批准。本轮到此结束，批准前不要声称已经修改。',
});

export const createConversationProposalTool = defineProposalTool({
  name: 'create_conversation_proposal',
  description: `生成待主人批准的对话属性修改提案（标题 title 与忽略记忆开关 ignore_memory）。提案本身不改对话，主人在卡片上逐项批准后才生效，支持撤销。
先用 list_conversations 查看对话 ID 与当前标题。items 每项填 conversation_id（支持 ≥8 位唯一前缀）、reason、confidence，并至少改一项：
- title：新标题（trim 后 1..200 字，不允许空白标题）；
- ignore_memory：true 表示该对话跳过记忆提取与作品片单更新，false 恢复提取。
同一对话在一份提案里只能出现一次。若整份提案对话都属于同一个角色会绑定该角色外键。
每项 evidence 可给该对话所属角色的 message_ids（支持前缀补全）、owner_quote（本会话主人原话），或「${NO_EVIDENCE_NOTE}」开头的 note。期间对话属性被外部改动时该项会过期。任何一项不合法整份不创建。
生成成功后本轮立即结束，等待主人批准；不要声称已经修改。`,
  schema: createConversationProposalSchema,
  create: createConversationProposal,
  pendingNote: '对话属性提案已生成，等待主人批准。本轮到此结束，批准前不要声称已经修改。',
});

export const createMemoryProfileProposalTool = defineProposalTool({
  name: 'create_memory_profile_proposal',
  description: `生成待主人批准的角色记忆画像（memory profile）编辑或版本回滚提案。提案本身不改画像，主人逐项批准后才生效，支持撤销。
先用 get_memory_profile 读取当前画像；要回滚时先传 include_versions: true 读取 versions 列表，按 id 选择目标版本。items 每项处理一个角色（同一角色在一份提案里只能出现一次），用 op 区分：
- update：编辑或初始化画像。必填 character_id、fields（只写要改的字段，至少一项有实际变化）、reason、confidence。可改 profile_name、relationship_state、recent_story_state、emotional_baseline、open_threads（完整数组，去空去重最多 100 项，传 [] 清空）、user_profile_summary、pinned_summary；文本 trim、传 "" 清空。不能传 version_id。
- rollback：回滚到历史版本。必填 character_id、version_id（versions[].id）、reason、confidence；禁止传 fields。目标版本内容须非空且与当前画像不同。
每项 evidence 可给该角色的 message_ids（支持 ≥8 位前缀补全）、owner_quote，或「${NO_EVIDENCE_NOTE}」开头的 note。批准前画像被改动时该项过期，不影响其他项。任何一项不合法整份不创建。
生成成功后本轮立即结束，等待主人批准；不要声称已经修改。`,
  schema: createMemoryProfileProposalSchema,
  create: createMemoryProfileProposal,
  pendingNote: '记忆画像提案已生成，等待主人批准。本轮到此结束，批准前不要声称已经修改。',
});

export const createCreativeConfigProposalTool = defineProposalTool({
  name: 'create_creative_config_proposal',
  description: `生成待主人批准的行为药丸（behavior_pill）或画师串预设（artist_string）修改提案。提案本身不改配置，主人在卡片上逐项批准后才生效，支持撤销。只改这两类文本预设，不涉及任何其他设置。
先用 get_app_settings 读取当前 behavior_pills（字段 id、name、content）与 artist_strings（字段 id、name、tags）。items 每项填 kind、op、reason、confidence：
- create：新建条目。必填 name（trim 后 1..100 字），behavior_pill 必填 content（trim 非空、≤100KB），artist_string 必填 tags（trim 非空、≤16KB）。禁止传 id，系统自动分配。
- update：修改条目。必填 id（精确或 ≥8 位唯一前缀），可选 name 与 content（药丸）/ tags（画师串），至少一项与当前值有实际变化。
- delete：删除条目。必填 id（精确或 ≥8 位唯一前缀）；不要传 name、content、tags。
同一 (kind, id) 在一份提案里只能出现一次；药丸只能改 content，画师串只能改 tags，不能混传。同一提案里对列表的多项增删改互不影响。
这类配置不绑定角色：evidence 只接受 owner_quote（本会话主人原话）或「${NO_EVIDENCE_NOTE}」开头的 note，不能传 message_ids。期间目标条目被改动或删除时该项过期。任何一项不合法整份不创建。
生成成功后本轮立即结束，等待主人批准；不要声称已经修改。`,
  schema: createCreativeConfigProposalSchema,
  create: createCreativeConfigProposal,
  pendingNote: '行为药丸/画师串提案已生成，等待主人批准。本轮到此结束，批准前不要声称已经修改。',
});
