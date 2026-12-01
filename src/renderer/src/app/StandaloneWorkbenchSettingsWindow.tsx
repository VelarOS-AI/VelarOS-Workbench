import { type ReactElement, useEffect, useState } from 'react'
import { useStandaloneWorkbenchLocalization } from '@renderer/i18n/useStandaloneWorkbenchLocalization'
import {
  useWorkbenchI18n,
  WorkbenchLocalizationProvider,
} from '@renderer/i18n/WorkbenchLocalizationProvider'

import { agentError, WorkbenchAgentFailure } from '@shared/workbenchAgent'
import { WorkbenchSettingsTargetQuery } from '@shared/workbenchSettingsWindow'

import { WorkbenchSettingsDialog } from '../components/settings/WorkbenchSettingsDialog'
import { useProjectHubState } from '../hooks/useProjectHubState'
import { useWorkbenchAgentBridge, workbenchAgentPaint } from '../hooks/useWorkbenchAgentBridge'
import { useWorkbenchKeymapController } from '../hooks/useWorkbenchKeymapController'
import { useWorkbenchPreferences } from '../hooks/useWorkbenchPreferences'
import { WorkbenchMessageHost } from '../runtime/workbenchMessageHost'

function SettingsSurface(): ReactElement {
  const preferences = useWorkbenchPreferences()
  const keymap = useWorkbenchKeymapController()
  const projectHub = useProjectHubState()
  const localization = useWorkbenchI18n()
  const project = projectHub.kind === 'ready' ? projectHub.state.currentProject : null
  const [modelNavigationCount, setModelNavigationCount] = useState(() =>
    new URLSearchParams(window.location.search).get(WorkbenchSettingsTargetQuery) === 'model'
      ? 1
      : 0
  )
  const [agentTarget, setAgentTarget] = useState<{ key: string; token: string }>()
  useWorkbenchAgentBridge(
    project?.path,
    async (request, signal) => {
      if (request.kind !== 'settings')
        throw new WorkbenchAgentFailure(
          agentError('INVALID_ARGUMENT', 'Expected a settings action.')
        )
      const { key } = request
      setAgentTarget({ key, token: request.token })
      await workbenchAgentPaint(signal)
      const row = document.querySelector<HTMLElement>(`[data-workbench-agent-setting="${key}"]`)
      if (!row)
        throw new WorkbenchAgentFailure(
          agentError('UNAVAILABLE', 'The settings control did not open.')
        )
      row.scrollIntoView({ block: 'center' })
      row.focus({ preventScroll: true })
      await workbenchAgentPaint(signal)
      signal.throwIfAborted()
      return { value: { key }, effects: [{ kind: 'window', target: key }] }
    },
    true,
    () => setAgentTarget(undefined)
  )

  useEffect(
    () =>
      window.velarosWorkbenchSettingsWindow.onNavigate((target) => {
        if (target === 'model') setModelNavigationCount((count) => count + 1)
      }),
    []
  )

  useEffect(() => {
    let firstPaint = requestAnimationFrame(() => {
      firstPaint = requestAnimationFrame(() => {
        void window.velarosWorkbenchSettingsWindow.ready()
      })
    })
    return () => cancelAnimationFrame(firstPaint)
  }, [])

  useEffect(() => {
    window.velarosWorkbenchProjectHub.setLocale(localization.locale)
    document.title = localization.t('workbench.settingsTitle')
  }, [localization])

  return (
    <>
      <WorkbenchSettingsDialog
        open
        agentTarget={agentTarget}
        modelNavigationRequest={modelNavigationCount ? String(modelNavigationCount) : undefined}
        preferences={preferences.preferences}
        locale={localization.locale}
        keymap={keymap.keymap}
        keymapPreset={keymap.preset}
        presetShortcuts={keymap.presetShortcuts}
        conflicts={keymap.conflicts}
        project={project ? { name: project.name, rootPath: project.path } : null}
        onOpenChange={(open) => {
          if (!open) void window.velarosWorkbenchSettingsWindow.close()
        }}
        onExitProject={async () => {
          await window.velarosWorkbenchSettingsWindow.exitProject()
          return true
        }}
        onPreferencesChange={preferences.updatePreferences}
        onResetPreferences={preferences.resetPreferences}
        onKeymapPresetChange={keymap.setPreset}
        onSetShortcut={keymap.setShortcut}
        onResetShortcut={keymap.resetShortcut}
        onResetAllShortcuts={keymap.resetAllShortcuts}
        onLocaleChange={localization.setLocale}
      />
      <WorkbenchMessageHost />
    </>
  )
}

export function StandaloneWorkbenchSettingsWindow(): ReactElement {
  const localization = useStandaloneWorkbenchLocalization()
  return (
    <WorkbenchLocalizationProvider value={localization}>
      <SettingsSurface />
    </WorkbenchLocalizationProvider>
  )
}
