import type { AgentReadTool, AgentTool, AgentWriteTool } from './types';
import { getCharacterTool, listCharactersTool } from './character-tools';
import {
  listConversationsTool,
  listGeneratedImagesTool,
  readMessagesTool,
  searchMessagesTool,
} from './conversation-tools';
import {
  getSystemStatusTool,
  listAppEventsTool,
  listFailedTasksTool,
  listRepairableCandidatesTool,
} from './diagnostic-tools';
import {
  getMemoriesTool,
  getMemoryProfileTool,
  getMemorySourcesTool,
  searchMemoriesTool,
} from './memory-tools';
import {
  createCharacterConfigProposalTool, createCharacterProposalTool, createCharacterTool,
  createConversationProposalTool, createCreativeConfigProposalTool, createMemoryProfileProposalTool,
  createMemoryProposalTool, createMessageProposalTool,
  createPresetProposalTool, createPresetTool, createTaskModelProposalTool, createWorksProposalTool,
} from './proposal-tools';
import { getPresetTool, listPresetsTool, previewPresetTool, readPresetTextTool } from './preset-tools';
import { listCachedModelsTool, listProvidersTool, readTaskModelPromptTool } from './task-model-tools';
import { getAppSettingsTool } from './settings-tools';
import { queryTableTool } from './query-table-tool';
import { rememberTool } from './document-tools';
import { loadSkillTool, prepareMemoryReviewTool, readReviewBatchTool } from './review-tools';
import { updateTaskPlanTool } from './task-plan-tool';
import { WEB_TOOLS, webToolsAvailable } from './web-tools';
import { getWorksCatalogTool } from './works-tools';
import type { Settings } from '@/types';

export { createSearchMemoriesTool, type SearchMemoriesDeps } from './memory-tools';

/** 全部只读工具。均不写库、不抛出，返回前统一做凭据脱敏。 */
export const AGENT_READ_TOOLS: AgentReadTool[] = [
  listCharactersTool,
  getCharacterTool,
  searchMemoriesTool,
  getMemoriesTool,
  getMemorySourcesTool,
  getMemoryProfileTool,
  listConversationsTool,
  readMessagesTool,
  searchMessagesTool,
  getSystemStatusTool,
  listAppEventsTool,
  listFailedTasksTool,
  listRepairableCandidatesTool,
  queryTableTool,
  loadSkillTool,
  prepareMemoryReviewTool,
  readReviewBatchTool,
  getWorksCatalogTool,
  listPresetsTool,
  getPresetTool,
  readPresetTextTool,
  listProvidersTool,
  readTaskModelPromptTool,
  listCachedModelsTool,
  getAppSettingsTool,
  previewPresetTool,
  listGeneratedImagesTool,
];

/** 角色卡/运行配置/分组、对话属性、记忆、画像、创作配置、聊天消息、作品片单、预设与任务模型/提示词均经提案批准后修改；其余工具只写 Agent 笔记与计划。 */
export const AGENT_WRITE_TOOLS: AgentWriteTool[] = [
  createMemoryProposalTool, createCharacterProposalTool, createCharacterTool, createMessageProposalTool,
  createWorksProposalTool, createPresetProposalTool, createTaskModelProposalTool,
  createPresetTool, createCharacterConfigProposalTool, createConversationProposalTool,
  createMemoryProfileProposalTool, createCreativeConfigProposalTool,
  rememberTool, updateTaskPlanTool,
];

/** 交给 Agent 循环的完整工具表（不含由主人按轮打开的联网工具，见 agentToolsFor）。 */
export const AGENT_TOOLS: AgentTool[] = [...AGENT_READ_TOOLS, ...AGENT_WRITE_TOOLS];

const AGENT_TOOLS_WITH_WEB: AgentTool[] = [...AGENT_READ_TOOLS, ...WEB_TOOLS, ...AGENT_WRITE_TOOLS];

/** 主人这一轮打开了联网、且联网搜索启用并有密钥时，多出 search_web / fetch_url；否则与 AGENT_TOOLS 相同。 */
export function agentToolsFor(settings: Settings, webSearch = false): AgentTool[] {
  return webSearch && webToolsAvailable(settings) ? AGENT_TOOLS_WITH_WEB : AGENT_TOOLS;
}
