import { useCallback, useEffect, useRef, useState } from 'react'
import { workbenchHost } from '@renderer/host/WorkbenchHost'

import { AppError } from '@velaros-ai/velaros/core'
import { Result } from '@velaros-ai/velaros/core/result'

import { type SystemWorkspaceGitSummary } from '@shared/contracts/system'

/** 什么时候拉取由调用方决定（见 useWorkbenchGitState 的刷新时机）；这里只管拉取与代际守卫。 */
export interface UseWorkspaceGitSummariesOptions {
  enabled?: boolean
  refreshOnMount?: boolean
}

interface UseWorkspaceGitSummariesResult {
  summaries: readonly SystemWorkspaceGitSummary[]
  activeSummary: Nullable<SystemWorkspaceGitSummary>
  isLoading: boolean
  error: Nullable<string>
  isGitMissing: boolean
  refresh: () => Promise<Nullable<SystemWorkspaceGitSummary>>
  acceptSummary: (summary: SystemWorkspaceGitSummary) => void
}

export function useWorkspaceGitSummaries(
  workspaceRoot: Nullable<string>,
  options: UseWorkspaceGitSummariesOptions = {}
): UseWorkspaceGitSummariesResult {
  const { enabled = true, refreshOnMount = true } = options
  const [activeSummary, setActiveSummary] = useState<Nullable<SystemWorkspaceGitSummary>>(null)
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<Nullable<AppError>>(null)
  const generationRef = useRef(0)

  const acceptSummary = useCallback(
    (summary: SystemWorkspaceGitSummary): void => {
      if (summary.rootPath !== workspaceRoot) return
      generationRef.current += 1
      setActiveSummary(summary)
      setError(null)
      setIsLoading(false)
    },
    [workspaceRoot]
  )

  const refresh = useCallback(async (): Promise<Nullable<SystemWorkspaceGitSummary>> => {
    if (!enabled || !workspaceRoot) return null
    const generation = ++generationRef.current
    setIsLoading(true)
    setError(null)
    try {
      const summary = Result.unwrap(
        await workbenchHost.kernel.workspace.getWorkspaceGitSummary(workspaceRoot)
      )
      if (generation !== generationRef.current) return null
      setActiveSummary(summary)
      return summary
    } catch (loadError) {
      if (generation !== generationRef.current) return null
      setActiveSummary(null)
      setError(AppError.from(loadError))
      return null
    } finally {
      if (generation === generationRef.current) setIsLoading(false)
    }
  }, [enabled, workspaceRoot])

  useEffect(() => {
    if (!enabled || !workspaceRoot) {
      generationRef.current += 1
      setActiveSummary(null)
      setError(null)
      setIsLoading(false)
      return
    }
    if (refreshOnMount) void refresh()
  }, [enabled, refresh, refreshOnMount, workspaceRoot])

  return {
    summaries: activeSummary ? [activeSummary] : [],
    activeSummary,
    isLoading,
    error: error?.message ?? null,
    isGitMissing: error?.code === 'NOT_FOUND',
    refresh,
    acceptSummary,
  }
}
