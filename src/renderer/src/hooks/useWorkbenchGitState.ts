import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  buildWorkbenchGitChangeItems,
  buildWorkbenchGitDecorationMap,
  EMPTY_WORKBENCH_GIT_DECORATIONS,
} from '@renderer/models/git/workbenchGitModel'
import {
  buildWorkbenchGitTopBarSummary,
  resolveWorkbenchCanShowGitBranchControl,
  resolveWorkbenchHasGitRepository,
} from '@renderer/models/git/workbenchGitTopBarModel'
import type { WorkbenchProject } from '@renderer/models/project/workbenchProjects'

import { subscribeWorkbenchAgentProjectWrites } from '../runtime/workbenchAgentProjectWrites'
import { type CoalescedRefresh, createCoalescedRefresh } from '../support/coalescedRefresh'
import { useLatest } from '../support/genericHooks'
import { useWorkspaceFilesChangedRefresh } from '../support/useWorkspaceFilesChangedRefresh'
import { useWorkspaceGitLineStats } from '../support/useWorkspaceGitLineStats'
import { useWorkspaceGitSummaries } from '../support/useWorkspaceGitSummaries'
import {
  buildWorkbenchGitRootOptions,
  WorkbenchGitAllRootsId,
  filterWorkbenchGitEntries,
  isWorkbenchGitContainer,
  resolveWorkbenchGitDisplayBranch,
  narrowWorkbenchGitSummary,
  resolveWorkbenchGitHistoryRootId,
  resolveWorkbenchGitSelectedRootId,
  resolveWorkbenchGitSelectedRootPath,
} from '../models/git/workbenchGitRoots'

/**
 * 工作区改动后 Git 状态合并刷新的窗口：第一次触发后这么久刷一次，一次落盘的几批文件事件、Agent 连着改的
 * 几个文件都并进这一次。
 */
export const WorkbenchGitWorkspaceChangeRefreshDelayMs = 600

/**
 * Git 界面没开时，完整快照跟工作区改动的节奏：文件树的 Git 颜色靠它，要跟上，但一次构建、一次装依赖
 * 期间不必每 600ms 跑一遍 `git status`、分支列表。
 */
export const WorkbenchGitTreeDecorationRefreshDelayMs = 2_000

interface WorkbenchGitWorkspaceChangeRefreshOptions {
  refreshLineStats: () => Promise<void>
  refreshSummary: () => Promise<void>
  /** Git 界面（Git 面板、提交面板、聊天里的改动卡）开着没有。 */
  isGitSurfaceActive: () => boolean
  /** 容器快照已有各仓库的行统计，单独拉取会重复扫描。 */
  usesSummaryForLineStats?: () => boolean
  lineStatsDelayMs?: number
  treeDecorationDelayMs?: number
}

/**
 * 工作区一有改动就排上的 Git 刷新：顶栏 +/- 总是按
 * {@link WorkbenchGitWorkspaceChangeRefreshDelayMs} 跟；完整快照在 Git 界面开着时同一节奏，
 * 没开时也跟——文件树的 Git 颜色靠它——只是放慢到 {@link WorkbenchGitTreeDecorationRefreshDelayMs}。
 */
export function createWorkbenchGitWorkspaceChangeRefresh({
  refreshLineStats,
  refreshSummary,
  isGitSurfaceActive,
  usesSummaryForLineStats = () => false,
  lineStatsDelayMs = WorkbenchGitWorkspaceChangeRefreshDelayMs,
  treeDecorationDelayMs = WorkbenchGitTreeDecorationRefreshDelayMs,
}: WorkbenchGitWorkspaceChangeRefreshOptions): CoalescedRefresh {
  const topBarAndSurfaces = createCoalescedRefresh({
    delayMs: lineStatsDelayMs,
    run: async () => {
      if (usesSummaryForLineStats()) {
        if (isGitSurfaceActive()) await refreshSummary()
        return
      }
      await Promise.all([refreshLineStats(), isGitSurfaceActive() ? refreshSummary() : undefined])
    },
  })
  const treeDecorations = createCoalescedRefresh({
    delayMs: treeDecorationDelayMs,
    run: refreshSummary,
  })

  return {
    schedule: () => {
      const surfacesActive = isGitSurfaceActive()
      if (surfacesActive || !usesSummaryForLineStats()) topBarAndSurfaces.schedule()
      if (!surfacesActive) treeDecorations.schedule()
    },
    cancel: () => {
      topBarAndSurfaces.cancel()
      treeDecorations.cancel()
    },
  }
}

interface UseWorkbenchGitStateOptions {
  activeProject: Nullable<WorkbenchProject>
  /**
   * Git 相关 UI 可见时为 true（底部 Git 面板、Agent 变更预览等）：打开那一刻补拉完整快照，之后完整快照
   * 跟顶栏同一节奏；为 false 时完整快照也跟（文件树的 Git 颜色靠它），只是放慢。
   */
  gitSurfacesActive: boolean
}

export function isWorkbenchGitSnapshotForProjectRoot(
  snapshot: Nullable<{ rootPath: Nullable<string> }>,
  activeProject: Nullable<Pick<WorkbenchProject, 'rootPath'>>
): boolean {
  return !!activeProject && snapshot?.rootPath === activeProject.rootPath
}

/**
 * Workbench Git 状态：
 * - 顶栏 +/-：`useWorkspaceGitLineStats`（轻量 IPC）
 * - Git 面板 / 变更树：完整 `useWorkspaceGitSummaries`
 *
 * 刷新时机都在这里：项目挂载、Git 界面打开、`refresh`（Git 操作之后、手动刷新、一轮 Agent
 * 结束），以及工作区一有改动就合并刷新一次（见 {@link createWorkbenchGitWorkspaceChangeRefresh}）
 * ——顶栏 +/- 与完整快照都跟，文件树的 Git 颜色靠完整快照，打开了项目就要跟上；
 * Git 界面没开时完整快照放慢节奏。
 * 工作区改动有两路：文件监听（用户在编辑器、终端里的改动，也包括 Agent 的）与 Agent 写入信号
 * （workbenchAgentProjectWrites，主 Agent 与子 Agent 的写工具一出结果就到，不等监听那一拍）。
 */
export function useWorkbenchGitState({
  activeProject,
  gitSurfacesActive,
}: UseWorkbenchGitStateOptions) {
  const workspaceRoot = activeProject?.rootPath ?? null
  const projectEnabled = !!activeProject

  const {
    activeSummary: summary,
    isLoading: isSummaryLoading,
    error: summaryError,
    isGitMissing: isSummaryGitMissing,
    refresh: refreshSummary,
    acceptSummary,
  } = useWorkspaceGitSummaries(workspaceRoot, {
    enabled: projectEnabled,
    refreshOnMount: true,
  })
  const scopedSummary = isWorkbenchGitSnapshotForProjectRoot(summary, activeProject)
    ? summary
    : null
  const isGitContainer = isWorkbenchGitContainer(scopedSummary)

  const {
    snapshot: lineStatsSnapshot,
    isLoading: isLineStatsLoading,
    error: lineStatsError,
    isGitMissing: isLineStatsGitMissing,
    refresh: refreshLineStats,
  } = useWorkspaceGitLineStats(workspaceRoot, {
    enabled: projectEnabled && !isGitContainer,
    refreshOnMount: true,
  })

  const refreshSummaryLatest = useLatest(refreshSummary)
  const refreshLineStatsLatest = useLatest(refreshLineStats)
  const gitSurfacesActiveLatest = useLatest(gitSurfacesActive)
  const isGitContainerLatest = useLatest(isGitContainer)
  // 选中的根跨刷新记住；根消失时由 resolveWorkbenchGitSelectedRootId 退回。
  const [rememberedRootId, setRememberedRootId] = useState<Nullable<string>>(null)
  // 顶栏的仓库选择和底部面板各自独立，互不影响。
  const [rememberedTopBarRootId, setRememberedTopBarRootId] = useState<Nullable<string>>(null)
  const [workspaceChangeRefresh] = useState(() =>
    createWorkbenchGitWorkspaceChangeRefresh({
      refreshLineStats: () => refreshLineStatsLatest.current(),
      refreshSummary: async () => {
        await refreshSummaryLatest.current()
      },
      isGitSurfaceActive: () => gitSurfacesActiveLatest.current,
      usesSummaryForLineStats: () => isGitContainerLatest.current,
    })
  )
  // 换项目（或卸载）时撤掉给上一个项目排着的那一次。
  useEffect(() => () => workspaceChangeRefresh.cancel(), [workspaceChangeRefresh, workspaceRoot])

  useWorkspaceFilesChangedRefresh({
    rootPath: workspaceRoot,
    enabled: projectEnabled,
    onChanged: workspaceChangeRefresh.schedule,
  })

  useEffect(() => {
    if (!workspaceRoot) return undefined
    return subscribeWorkbenchAgentProjectWrites(workspaceRoot, workspaceChangeRefresh.schedule)
  }, [workspaceChangeRefresh, workspaceRoot])

  const scopedLineStatsSnapshot =
    isGitContainer && scopedSummary
      ? {
          rootPath: scopedSummary.rootPath,
          repository: scopedSummary.repository,
          checkedAt: scopedSummary.checkedAt,
          lineStats: scopedSummary.lineStats,
          branch: null,
          detachedHead: null,
        }
      : isWorkbenchGitSnapshotForProjectRoot(lineStatsSnapshot, activeProject)
        ? lineStatsSnapshot
        : null

  const canShowGitBranchControl = resolveWorkbenchCanShowGitBranchControl(
    scopedSummary,
    scopedLineStatsSnapshot
  )
  const hasGitRepository = resolveWorkbenchHasGitRepository(scopedSummary, scopedLineStatsSnapshot)
  // 项目下可能并排好几个仓库：每个仓库是一个独立的根，变更列表按选中的根收窄。
  const rootOptions = useMemo(() => buildWorkbenchGitRootOptions(scopedSummary), [scopedSummary])
  // 换项目时清掉上一个项目记住的根，免得串到别的项目上。
  useEffect(() => {
    setRememberedRootId(null)
    setRememberedTopBarRootId(null)
  }, [workspaceRoot])
  const selectedRootId = resolveWorkbenchGitSelectedRootId(rootOptions, rememberedRootId)
  const selectRoot = useCallback((id: string): void => setRememberedRootId(id), [])
  const topBarRootId = resolveWorkbenchGitSelectedRootId(rootOptions, rememberedTopBarRootId)
  const selectTopBarRoot = useCallback((id: string): void => setRememberedTopBarRootId(id), [])

  // 文件树的颜色要覆盖所有根：这里用全量条目，不跟着选择收窄。
  const allChangeItems = useMemo(
    () =>
      scopedSummary?.repository
        ? buildWorkbenchGitChangeItems(scopedSummary.status?.entries ?? [])
        : [],
    [scopedSummary?.repository, scopedSummary?.status?.entries]
  )
  const changeItems = useMemo(() => {
    // 单根（含旧快照没有 roots 的情形）不受选择影响。
    if (!scopedSummary?.repository || (scopedSummary.roots?.length ?? 0) <= 1) return allChangeItems
    return buildWorkbenchGitChangeItems(filterWorkbenchGitEntries(scopedSummary, selectedRootId))
  }, [allChangeItems, scopedSummary, selectedRootId])
  const displayBranch = resolveWorkbenchGitDisplayBranch(scopedSummary, selectedRootId)
  const selectedRootPath = resolveWorkbenchGitSelectedRootPath(
    scopedSummary,
    selectedRootId,
    workspaceRoot ?? ''
  )
  // 顶栏、工具窗口、提交面板都只看选中的那个根；"所有根"时原样用聚合快照。
  const displaySummary = useMemo(
    () => narrowWorkbenchGitSummary(scopedSummary, selectedRootId),
    [scopedSummary, selectedRootId]
  )
  // 历史与分支工具窗口：永远落在一个具体的根上。
  const historyRootId = resolveWorkbenchGitHistoryRootId(scopedSummary, selectedRootId)
  const historySummary = useMemo(
    () => narrowWorkbenchGitSummary(scopedSummary, historyRootId),
    [scopedSummary, historyRootId]
  )
  const historyRootPath = resolveWorkbenchGitSelectedRootPath(
    scopedSummary,
    historyRootId,
    workspaceRoot ?? ''
  )
  // 停在“所有根”时，获取/拉取/同步要对每个根各做一次：这里给出各根的目录。
  const allRootsActive =
    (scopedSummary?.roots ?? []).length > 1 && selectedRootId === WorkbenchGitAllRootsId
  const rootPaths = useMemo(
    () =>
      allRootsActive
        ? (scopedSummary?.roots ?? []).map((root) => ({
            scope: root.scope.replace(/\/$/u, ''),
            path: resolveWorkbenchGitSelectedRootPath(scopedSummary, root.id, workspaceRoot ?? ''),
          }))
        : [],
    [allRootsActive, scopedSummary, workspaceRoot]
  )
  const topBarRootPath = resolveWorkbenchGitSelectedRootPath(
    scopedSummary,
    topBarRootId,
    workspaceRoot ?? ''
  )
  const topBarRepoSummary = useMemo(
    () => narrowWorkbenchGitSummary(scopedSummary, topBarRootId),
    [scopedSummary, topBarRootId]
  )
  const topBarSummary = useMemo(
    () => buildWorkbenchGitTopBarSummary(topBarRepoSummary, scopedLineStatsSnapshot),
    [scopedLineStatsSnapshot, topBarRepoSummary]
  )
  const decorations = useMemo(
    () =>
      scopedSummary?.repository
        ? buildWorkbenchGitDecorationMap(allChangeItems)
        : EMPTY_WORKBENCH_GIT_DECORATIONS,
    [allChangeItems, scopedSummary?.repository]
  )

  useEffect(() => {
    if (!activeProject || !gitSurfacesActive) return

    void refreshSummaryLatest.current()
  }, [activeProject?.id, gitSurfacesActive, refreshSummaryLatest])

  /** 顶栏 +/- 与完整快照一起重拉：Git 操作之后、手动刷新、一轮 Agent 结束都用它。 */
  const refresh = useMemo(
    () => async (): Promise<void> => {
      await Promise.all([refreshSummary(), refreshLineStats()])
    },
    [refreshLineStats, refreshSummary]
  )
  useEffect(() => {
    if (!projectEnabled) return
    return window.velarosWorkbenchGit.onEnvironmentReloaded(() => void refresh())
  }, [projectEnabled, refresh])

  return {
    acceptSummary,
    allChangeItems,
    rawSummary: scopedSummary,
    isGitContainer,
    changeItems,
    canShowGitBranchControl,
    decorations,
    error: summaryError ?? lineStatsError,
    isGitMissing: summaryError ? isSummaryGitMissing : isLineStatsGitMissing,
    hasGitRepository,
    isLineStatsLoading,
    isLoading: isSummaryLoading,
    isSummaryLoading,
    lineStatsSnapshot: scopedLineStatsSnapshot,
    refresh,
    refreshSessionSummary: refreshSummary,
    workspaceRoot,
    summary: displaySummary,
    topBarSummary,
    rootOptions,
    selectedRootId,
    selectRoot,
    topBarRootId,
    topBarRootPath,
    selectTopBarRoot,
    displayBranch,
    selectedRootPath,
    historySummary,
    historyRootPath,
    rootPaths,
  }
}
