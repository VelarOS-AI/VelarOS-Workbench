import type { AppLocale } from '@velaros-ai/ui/conversation/contracts'

import type { WorkbenchExecutionMode } from '../../shared/workbenchConversation'

/**
 * 交给 Codex 的开发者说明：只说它跑在哪、
 * 这一轮开了哪些模式。引擎自己的工具、规则文件（AGENTS.md）与记忆都由它自己管。
 */
export function engineInstructions(
  executionModes: readonly WorkbenchExecutionMode[],
  locale: AppLocale
): string {
  return [
    'You are running inside VelarOS ADE, a desktop code editor. The user reads your replies, tool calls and file changes in its chat panel and reviews your edits in its editor.',
    locale === 'en-US'
      ? 'Reply in English unless the user writes in another language.'
      : 'Reply in Simplified Chinese unless the user writes in another language.',
    ...(executionModes.includes('goal')
      ? [
          "Goal mode is on: treat the user's message as a goal. Keep working until it is achieved or you are blocked, and end by saying clearly which one it is.",
        ]
      : []),
  ].join('\n')
}
