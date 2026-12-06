import { useCallback, useEffect, useMemo, useState } from 'react'
import { AppError } from '@velaros-ai/velaros/core/error'

import { useWorkbenchHostRuntime } from '../host/WorkbenchHostProvider'
import type { WorkbenchRunCommand } from '../models/commands/workbenchCommandLines'
import {
  MaxWorkbenchRunConfigurationsPerScope,
  readWorkbenchNamedRunConfigurations,
  rememberWorkbenchTemporaryRun,
  RUN_CONFIGURATIONS_STORAGE_KEY,
  saveWorkbenchNamedRunConfigurations,
  WORKBENCH_RUN_CONFIGURATIONS_CHANGED_EVENT,
  type WorkbenchNamedRunConfiguration,
} from '../models/commands/workbenchNamedRunConfigurations'
import {
  mergeWorkbenchRunConfigurationScopes,
  readWorkbenchSharedRunConfigurations,
  serializeWorkbenchSharedRunConfigurations,
  writeWorkbenchSharedRunConfigurations,
} from '../models/commands/workbenchSharedRunConfigurations'
import { useStableWorkbenchMessageTranslate } from '../runtime/useStableWorkbenchMessaging'

export interface WorkbenchNamedRunConfigurationsController {
  configurations: WorkbenchNamedRunConfiguration[]
  saveConfigurations: (configurations: readonly WorkbenchNamedRunConfiguration[]) => boolean
  saveDialogConfigurations: (
    configurations: readonly WorkbenchNamedRunConfiguration[],
    baseline: readonly WorkbenchNamedRunConfiguration[]
  ) => Promise<boolean>
}

export function useWorkbenchNamedRunConfigurations(
  projectId: LooseOptional<string>,
  projectRoot: LooseOptional<string>,
  externalRevision: number,
  lastRun: Nullable<WorkbenchRunCommand>
): WorkbenchNamedRunConfigurationsController {
  const { messageLatest, tLatest } = useStableWorkbenchMessageTranslate()
  const fs = useWorkbenchHostRuntime().kernel.project
  const [local, setLocal] = useState(() => ({
    projectId,
    configurations: readWorkbenchNamedRunConfigurations(projectId),
  }))
  const [shared, setShared] = useState<{
    root: string
    configurations: WorkbenchNamedRunConfiguration[]
  } | null>(null)
  const [temporary, setTemporary] = useState<{
    projectId: string
    configurations: WorkbenchNamedRunConfiguration[]
  } | null>(null)
  const configurations = useMemo(
    () =>
      mergeWorkbenchRunConfigurationScopes(
        local.projectId === projectId ? local.configurations : [],
        shared && shared.root === projectRoot ? shared.configurations : [],
        temporary && temporary.projectId === projectId ? temporary.configurations : []
      ),
    [local, projectId, projectRoot, shared, temporary]
  )

  useEffect(() => {
    const refresh = (): void =>
      setLocal({ projectId, configurations: readWorkbenchNamedRunConfigurations(projectId) })
    refresh()
    const handleStorageChanged = (event: StorageEvent): void => {
      if (event.key === RUN_CONFIGURATIONS_STORAGE_KEY) refresh()
    }
    window.addEventListener(WORKBENCH_RUN_CONFIGURATIONS_CHANGED_EVENT, refresh)
    window.addEventListener('storage', handleStorageChanged)
    return () => {
      window.removeEventListener(WORKBENCH_RUN_CONFIGURATIONS_CHANGED_EVENT, refresh)
      window.removeEventListener('storage', handleStorageChanged)
    }
  }, [projectId])

  useEffect(() => {
    if (!projectRoot) return
    let active = true
    void readWorkbenchSharedRunConfigurations(fs, projectRoot).then(
      (result) => {
        if (active) setShared({ root: projectRoot, configurations: result.configurations })
      },
      () => {
        if (active) setShared({ root: projectRoot, configurations: [] })
      }
    )
    return () => {
      active = false
    }
  }, [externalRevision, fs, projectRoot])

  useEffect(() => {
    if (!lastRun || !projectId) return
    setTemporary((current) => {
      const existing = current?.projectId === projectId ? current.configurations : []
      const configurations = rememberWorkbenchTemporaryRun(existing, lastRun)
      return current?.projectId === projectId && configurations === existing
        ? current
        : { projectId, configurations }
    })
  }, [lastRun, projectId])

  const reportError = useCallback(
    (error: { message: string }) => {
      messageLatest.current.error({
        title: tLatest.current('workbench.runConfigurationsDialogTitle'),
        description: error.message,
      })
      return false
    },
    [messageLatest, tLatest]
  )

  const saveConfigurations = useCallback(
    (next: readonly WorkbenchNamedRunConfiguration[]): boolean => {
      if (!projectId) return false
      const saved = saveWorkbenchNamedRunConfigurations(projectId, next)
      return saved.ok || reportError(saved.error)
    },
    [projectId, reportError]
  )

  const saveDialogConfigurations = useCallback(
    async (
      next: readonly WorkbenchNamedRunConfiguration[],
      baseline: readonly WorkbenchNamedRunConfiguration[]
    ): Promise<boolean> => {
      if (!projectId || !projectRoot) return false
      const previousLocal = readWorkbenchNamedRunConfigurations(projectId)
      const oldShared = baseline.filter(({ storage }) => storage === 'project')
      const nextShared = next.filter(({ storage }) => storage === 'project')
      const previousSharedContent = serializeWorkbenchSharedRunConfigurations(oldShared)
      const changeShared =
        previousSharedContent !== serializeWorkbenchSharedRunConfigurations(nextShared)
      const namedIds = new Set([...baseline, ...next].map(({ id }) => id))
      const savedLocally = next.filter(
        ({ storage, env }) => !storage || (storage === 'project' && Object.keys(env).length > 0)
      )
      const nextLocal = [
        ...savedLocally,
        ...previousLocal.filter(({ storage, id }) => storage === 'project' && !namedIds.has(id)),
      ]
      const nextTemporary = next.filter(({ storage }) => storage === 'temporary')
      if (
        nextShared.length > MaxWorkbenchRunConfigurationsPerScope ||
        nextLocal.length > MaxWorkbenchRunConfigurationsPerScope
      )
        return reportError(
          new AppError('VALIDATION', tLatest.current('workbench.runConfigurationLimit'))
        )

      const conflict = () =>
        reportError(new AppError('CONFLICT', tLatest.current('workbench.runConfigurationConflict')))
      const localChanges = mergeWorkbenchRunConfigurationScopes(previousLocal, oldShared, [])
      if (
        JSON.stringify(localChanges) !==
        JSON.stringify(baseline.filter(({ storage }) => storage !== 'temporary'))
      )
        return conflict()
      const previousLocalContent = JSON.stringify(previousLocal)
      const nextLocalContent = JSON.stringify(nextLocal)
      let staged = false
      try {
        const disk = changeShared
          ? await readWorkbenchSharedRunConfigurations(fs, projectRoot)
          : null
        if (
          disk &&
          serializeWorkbenchSharedRunConfigurations(disk.configurations) !== previousSharedContent
        )
          return conflict()
        if (JSON.stringify(readWorkbenchNamedRunConfigurations(projectId)) !== previousLocalContent)
          return conflict()
        if (nextLocalContent !== previousLocalContent) {
          const saved = saveWorkbenchNamedRunConfigurations(projectId, nextLocal, undefined, null)
          if (!saved.ok) return reportError(saved.error)
          staged = true
        }
        if (disk) {
          const written = await writeWorkbenchSharedRunConfigurations(
            fs,
            projectRoot,
            disk,
            nextShared
          )
          setShared({ root: projectRoot, configurations: written.configurations })
        }
        if (staged)
          window.dispatchEvent(
            new CustomEvent(WORKBENCH_RUN_CONFIGURATIONS_CHANGED_EVENT, { detail: { projectId } })
          )
        const editedTemporaryIds = new Set(baseline.map(({ id }) => id))
        setTemporary((current) =>
          current?.projectId === projectId
            ? {
                projectId,
                configurations: [
                  ...current.configurations.filter(({ id }) => !editedTemporaryIds.has(id)),
                  ...nextTemporary,
                ].slice(0, 5),
              }
            : current
        )
        return true
      } catch (error) {
        if (
          staged &&
          JSON.stringify(readWorkbenchNamedRunConfigurations(projectId)) === nextLocalContent
        )
          saveWorkbenchNamedRunConfigurations(projectId, previousLocal, undefined, null)
        return reportError(AppError.from(error))
      }
    },
    [fs, projectId, projectRoot, reportError, tLatest]
  )

  return { configurations, saveConfigurations, saveDialogConfigurations }
}
