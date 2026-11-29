import {
  agentError,
  type AgentRendererReceipt,
  type AgentSettingKey,
  type WorkbenchAgentActions,
  WorkbenchAgentFailure,
} from '@shared/workbenchAgent'
import { isWorkbenchTheme } from '@shared/workbenchAppearance'

import {
  readWorkbenchPreferences,
  updateWorkbenchPreferences,
  WORKBENCH_EDITOR_FONT_SIZE_MAX,
  WORKBENCH_EDITOR_FONT_SIZE_MIN,
  WORKBENCH_EDITOR_FONT_SIZE_STEP,
} from '../models/workbenchPreferences'

type SettingInput = ReturnType<(typeof WorkbenchAgentActions)['settings.update']['input']['parse']>

export function readAgentSetting(key: AgentSettingKey) {
  const value = readWorkbenchPreferences()[key]
  return { key, value, revision: JSON.stringify(value) }
}

export function updateAgentSetting(input: SettingInput, apply: boolean): AgentRendererReceipt {
  const { key, value } = input
  const before = readAgentSetting(key)
  if (input.expectedRevision !== undefined && input.expectedRevision !== before.revision)
    throw new WorkbenchAgentFailure(
      agentError('CONFLICT', 'The setting was changed. Read it again.', 'refresh')
    )
  const valid =
    key === 'theme'
      ? isWorkbenchTheme(value)
      : key === 'density'
        ? value === 'compact' || value === 'balanced' || value === 'comfortable'
        : key === 'editorFontSize'
          ? typeof value === 'number' &&
            value >= WORKBENCH_EDITOR_FONT_SIZE_MIN &&
            value <= WORKBENCH_EDITOR_FONT_SIZE_MAX &&
            Number.isInteger(
              (value - WORKBENCH_EDITOR_FONT_SIZE_MIN) / WORKBENCH_EDITOR_FONT_SIZE_STEP
            )
          : typeof value === 'boolean'
  if (!valid)
    throw new WorkbenchAgentFailure(
      agentError('INVALID_ARGUMENT', 'Invalid value for this setting.')
    )
  const changed = value !== before.value
  if (apply && changed) {
    const result = updateWorkbenchPreferences({ [key]: value })
    if (!result.ok)
      throw new WorkbenchAgentFailure(
        agentError('INTERNAL', 'Workbench could not save the setting.')
      )
  }
  const revision = apply ? JSON.stringify(value) : before.revision
  return {
    value: { key, before: before.value, value, revision, changed },
    effects: apply && changed ? [{ kind: 'setting', target: key, revision }] : [],
  }
}
