import { useCallback, useEffect, useState } from 'react'

import { readWorkbenchPythonToolchains, type WorkbenchToolchain } from '@shared/workbenchToolchains'
import type { WorkbenchRunCommand } from '../models/commands/workbenchCommandLines'
import {
  PROJECT_RUN_SETTINGS_STORAGE_KEY,
  readWorkbenchProjectRunSettings,
  saveWorkbenchProjectRunSettings,
  WORKBENCH_PROJECT_RUN_SETTINGS_CHANGED_EVENT,
  type WorkbenchProjectRunSettings,
} from '../models/workbenchPreferences'
import { useStableWorkbenchMessageTranslate } from '../runtime/useStableWorkbenchMessaging'

export function useWorkbenchPythonToolchainRevision(projectRoot: string): number {
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const key = () =>
      JSON.stringify(
        readWorkbenchPythonToolchains(readWorkbenchProjectRunSettings(projectRoot).toolchains)
      )
    let previous = key()
    const refresh = () => {
      const next = key()
      if (next === previous) return
      previous = next
      setRevision((current) => current + 1)
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === PROJECT_RUN_SETTINGS_STORAGE_KEY || event.key === null) refresh()
    }
    window.addEventListener(WORKBENCH_PROJECT_RUN_SETTINGS_CHANGED_EVENT, refresh)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(WORKBENCH_PROJECT_RUN_SETTINGS_CHANGED_EVENT, refresh)
      window.removeEventListener('storage', onStorage)
    }
  }, [projectRoot])
  return revision
}

export interface WorkbenchProjectRunSettingsController {
  settings: WorkbenchProjectRunSettings
  /** 保存启动命令（▶ 不再指着运行配置）；传入空串（或纯空白）即清除，回退到自动探测。 */
  setCommand: (command: string) => boolean
  setRunCommand: (command: WorkbenchRunCommand) => boolean
  /** 把 ▶ 指到用户建的一份运行配置上。 */
  setConfigurationId: (configurationId: string) => boolean
  saveToolchains: (toolchains: WorkbenchToolchain[]) => boolean
}

export function useWorkbenchProjectRunSettings(
  projectRoot: LooseOptional<string>
): WorkbenchProjectRunSettingsController {
  const { messageLatest, tLatest } = useStableWorkbenchMessageTranslate()
  const [snapshot, setSnapshot] = useState(() => ({
    projectRoot,
    settings: readWorkbenchProjectRunSettings(projectRoot),
  }))
  const settings =
    snapshot.projectRoot === projectRoot
      ? snapshot.settings
      : readWorkbenchProjectRunSettings(projectRoot)

  useEffect(() => {
    const refresh = (): void => {
      setSnapshot({ projectRoot, settings: readWorkbenchProjectRunSettings(projectRoot) })
    }
    refresh()

    const handleStorageChanged = (event: StorageEvent): void => {
      if (event.key === PROJECT_RUN_SETTINGS_STORAGE_KEY) {
        refresh()
      }
    }

    window.addEventListener(WORKBENCH_PROJECT_RUN_SETTINGS_CHANGED_EVENT, refresh)
    window.addEventListener('storage', handleStorageChanged)

    return () => {
      window.removeEventListener(WORKBENCH_PROJECT_RUN_SETTINGS_CHANGED_EVENT, refresh)
      window.removeEventListener('storage', handleStorageChanged)
    }
  }, [projectRoot])

  const save = useCallback(
    (nextSettings: WorkbenchProjectRunSettings, changeToolchains = false): boolean => {
      if (!projectRoot) return false

      const current = readWorkbenchProjectRunSettings(projectRoot)
      const saved = saveWorkbenchProjectRunSettings(
        projectRoot,
        changeToolchains
          ? { ...current, toolchains: nextSettings.toolchains }
          : { ...nextSettings, toolchains: current.toolchains }
      )
      if (saved.ok) return true

      messageLatest.current.error({
        title: tLatest.current('workbench.runConfigureCommand'),
        description: saved.error.message,
      })
      return false
    },
    [messageLatest, projectRoot, tLatest]
  )

  const setCommand = useCallback(
    (command: string): boolean => save({ command: command.trim(), configurationId: '' }),
    [save]
  )

  const setConfigurationId = useCallback(
    (configurationId: string): boolean =>
      save({ command: '', configurationId: configurationId.trim() }),
    [save]
  )

  const setRunCommand = useCallback(
    (run: WorkbenchRunCommand): boolean => {
      const settings: WorkbenchProjectRunSettings = {
        command: run.command.trim(),
        configurationId: '',
      }
      if (run.launch) settings.launch = structuredClone(run.launch)
      return save(settings)
    },
    [save]
  )
  const saveToolchains = useCallback(
    (toolchains: WorkbenchToolchain[]): boolean =>
      save({ command: '', configurationId: '', toolchains }, true),
    [save]
  )

  return {
    settings,
    setCommand,
    setRunCommand,
    setConfigurationId,
    saveToolchains,
  }
}
