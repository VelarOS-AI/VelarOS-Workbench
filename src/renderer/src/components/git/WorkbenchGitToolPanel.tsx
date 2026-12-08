import { useWorkbenchConfirmation } from '@renderer/composition/WorkbenchConfirmationProvider'
import { type MouseEvent, type ReactElement, useEffect, useMemo, useState } from 'react'
import {
  ArrowLineUpIcon,
  ArrowUUpLeftIcon,
  ClockCounterClockwiseIcon,
  GitBranchIcon,
  GitCommitIcon,
  GitForkIcon,
  GitMergeIcon,
  ListDashesIcon,
  SpinnerGapIcon,
  WarningIcon,
} from '@phosphor-icons/react'
import { useWorkbenchGitLog } from '@renderer/hooks/useWorkbenchGitLog'
import { useWorkbenchGitOperation } from '@renderer/hooks/useWorkbenchGitOperation'
import { useWorkbenchGitStashes } from '@renderer/hooks/useWorkbenchGitStashes'
import { workbenchHost } from '@renderer/host/WorkbenchHost'
import {
  filterWorkbenchGitLogCommits,
  isWorkbenchGitHeadCommit,
} from '@renderer/models/git/changesPanel.model'
import {
  layoutWorkbenchGitGraph,
  measureWorkbenchGitGraphLanes,
} from '@renderer/models/git/workbenchGitGraph'
import {
  resolveWorkbenchGitBranchSwitch,
  type WorkbenchGitCheckoutBranch,
} from '@renderer/models/git/workbenchGitBranchMenuModel'
import {
  resolveWorkbenchGitListedBranch,
  resolveWorkbenchGitRefBranch,
  type WorkbenchGitOperationBranch,
} from '@renderer/models/git/workbenchGitOperationModel'
import { getWorkbenchGitStashTitle } from '@renderer/models/git/workbenchGitStashModel'
import { useStableWorkbenchMessageTranslate } from '@renderer/runtime/useStableWorkbenchMessaging'

import { Button } from '@velaros-ai/ui/primitives/buttons/Button'
import { Paragraph } from '@velaros-ai/ui/primitives/display/Paragraph'
import { SearchField } from '@velaros-ai/ui/primitives/forms/SearchField'
import { AppError } from '@velaros-ai/velaros/core'
import { Result } from '@velaros-ai/velaros/core/result'

import { type SystemWorkspaceGitSummary, type WorkspaceGitLogEntry } from '@shared/contracts/system'
import {
  type WorkspaceGitResetMode,
  type WorkspaceGitStash,
  type WorkspaceGitStashAction,
} from '@shared/contracts/workspaceGit'

import type { WorkbenchGitBranchLogRequest } from '../../models/git/workbenchGitBranchMenuModel'
import styles from '../../styles/workbenchPageStyles'
import { useMemoizedFn } from '../../support/genericHooks'
import { WorkbenchContextMenu, type WorkbenchContextMenuItem } from '../chrome/WorkbenchContextMenu'

import { WorkbenchGitColumnResizeHandle } from './WorkbenchGitColumnResizeHandle'
import { WorkbenchGitDetailsPane, type WorkbenchGitDetailsTarget } from './WorkbenchGitDetailsPane'
import { WorkbenchGitLogList } from './WorkbenchGitLogList'
import { WorkbenchGitOperationBanner } from './WorkbenchGitOperationBanner'
import { WorkbenchGitRefsPane } from './WorkbenchGitRefsPane'
import { WorkbenchGitReloadLink } from './WorkbenchGitReloadLink'

interface WorkbenchGitToolPanelProps {
  workspaceRoot: string
  branchLogRequest?: Nullable<WorkbenchGitBranchLogRequest>
  summary: Nullable<SystemWorkspaceGitSummary>
  isLoading: boolean
  error: Nullable<string>
  isGitMissing: boolean
  /** 编辑器里有没保存的内容：取回贮藏、合并、变基会改写磁盘上的文件，先提醒保存。 */
  hasUnsavedOpenTabs: boolean
  onInitialize: () => Promise<void>
  /** 动过工作区之后（取回贮藏、合并、变基、拣选、撤销）刷新文件树与 Git 状态。 */
  onRefresh: () => Promise<void>
  onCheckoutBranch: WorkbenchGitCheckoutBranch
  /** 出了冲突（取回贮藏、合并、变基……）：打开提交面板，冲突文件列在「合并冲突」里。 */
  onOpenCommitTool: () => void
}

interface GitContextMenuState {
  x: number
  y: number
  ariaLabel: string
  items: WorkbenchContextMenuItem[]
}

/** 冲突提示挂得久一点：要照着它去解决。 */
const ConflictNoticeDurationMs = 12_000
const ResetModes = [
  {
    mode: 'soft',
    label: 'gitResetSoft',
    branchLabel: 'gitResetBranchSoft',
    confirm: 'gitResetSoftConfirm',
    Icon: GitBranchIcon,
  },
  {
    mode: 'mixed',
    label: 'gitResetMixed',
    branchLabel: 'gitResetBranchMixed',
    confirm: 'gitResetMixedConfirm',
    Icon: ListDashesIcon,
  },
  {
    mode: 'hard',
    label: 'gitResetHard',
    branchLabel: 'gitResetBranchHard',
    confirm: 'gitResetHardConfirm',
    Icon: WarningIcon,
  },
] as const

const StashActions = ['apply', 'pop', 'drop'] as const satisfies readonly WorkspaceGitStashAction[]

const StashActionLabelKeys: Record<WorkspaceGitStashAction, string> = {
  apply: 'workbench.gitStashApply',
  pop: 'workbench.gitStashPop',
  drop: 'workbench.gitStashDrop',
}

const StashActionHintKeys: Record<WorkspaceGitStashAction, string> = {
  apply: 'workbench.gitStashApplyHint',
  pop: 'workbench.gitStashPopHint',
  drop: 'workbench.gitStashDropHint',
}

const StashActionSuccessTitleKeys: Record<WorkspaceGitStashAction, string> = {
  apply: 'workbench.gitStashApplySuccessTitle',
  pop: 'workbench.gitStashPopSuccessTitle',
  drop: 'workbench.gitStashDropSuccessTitle',
}

/**
 * 拆分前 Workbench 底部 Git 工具：查看分支与提交历史，不承担提交操作。中间是提交图（默认查看当前分支，
 * 左侧点一个分支就只看它），右侧是选中提交的改动。贮藏也列在这里（左侧分支下面）：点一条看它
 * 里面的改动，应用、弹出或删除。
 *
 * 右键菜单：在分支上（左侧的分支、提交行上的分支标签）把它合并到当前分支、把当前分支变基到它上面；
 * 在提交上拣选、撤销。停在半路时上方的提示条给出继续、跳过、放弃。
 */
export function WorkbenchGitToolPanel({
  workspaceRoot,
  branchLogRequest = null,
  summary,
  isLoading,
  error,
  isGitMissing,
  hasUnsavedOpenTabs,
  onInitialize,
  onRefresh,
  onCheckoutBranch,
  onOpenCommitTool,
}: WorkbenchGitToolPanelProps): ReactElement {
  const confirm = useWorkbenchConfirmation()
  const { t, messageLatest, tLatest } = useStableWorkbenchMessageTranslate()
  /** null 跟随当前分支；显式选中的空串表示全部分支。 */
  const [logSelection, setLogSelection] =
    useState<Nullable<Omit<WorkbenchGitBranchLogRequest, 'compare'> & { compare?: boolean }>>(
      branchLogRequest
    )
  const [lastLogRequest, setLastLogRequest] = useState(branchLogRequest)
  const [logSearch, setLogSearch] = useState('')
  const [selectedCommitSha, setSelectedCommitSha] = useState<Nullable<string>>(
    branchLogRequest?.commit?.sha ?? null
  )
  /** 选中的贮藏：选着它时右侧看的是它，不是日志里选中的提交。 */
  const [selectedStashSha, setSelectedStashSha] = useState<Nullable<string>>(null)
  const [pendingStashAction, setPendingStashAction] =
    useState<Nullable<WorkspaceGitStashAction>>(null)
  const isRepository = !!summary?.repository
  const revision = summary?.checkedAt ?? null
  const branches = useMemo(() => summary?.branches ?? [], [summary?.branches])
  const currentBranch = branches.find((branch) => branch.current)?.name ?? null
  const selectedBranch = logSelection?.workspaceRoot === workspaceRoot ? logSelection.branch : null
  const selectedRef = branches.find((branch) => branch.name === selectedBranch)
  const isSelectionAvailable = selectedBranch === '' || !!selectedRef
  const logBranch = (isSelectionAvailable ? selectedBranch : currentBranch) ?? ''
  const comparing = !!selectedRef && !!logSelection?.compare
  const requestedCommit = logSelection?.workspaceRoot === workspaceRoot ? logSelection.commit : null
  const logRevision = requestedCommit?.sha ?? selectedRef?.ref ?? logBranch
  const log = useWorkbenchGitLog({
    workspaceRoot,
    branch: comparing ? `HEAD..${logRevision}` : logRevision,
    enabled: isRepository,
    revision,
  })
  const stashList = useWorkbenchGitStashes({ workspaceRoot, enabled: isRepository, revision })
  const [contextMenu, setContextMenu] = useState<Nullable<GitContextMenuState>>(null)
  const [resetPending, setResetPending] = useState(false)
  if (branchLogRequest !== lastLogRequest) {
    setLastLogRequest(branchLogRequest)
    setLogSelection(branchLogRequest)
    setSelectedCommitSha(branchLogRequest?.commit?.sha ?? null)
    setSelectedStashSha(null)
    setLogSearch('')
  }
  /** 进行到一半的合并、变基、拣选或撤销。 */
  const operation = summary?.operation ?? null
  const conflictCount = summary?.status?.conflictedFiles ?? 0
  const gitOperation = useWorkbenchGitOperation({
    workspaceRoot,
    summary,
    hasUnsavedOpenTabs,
    onRefresh,
    onOpenCommitTool,
  })
  // 已经有一个操作停在半路、还有没解决的冲突、或者正有一步在跑：不再开始新的（原因在上方的提示条、
  // 提交面板的「合并冲突」里）。
  const operationBlocked =
    !!operation || conflictCount > 0 || !!gitOperation.pending || resetPending

  const { commits } = log
  const searching = !!logSearch.trim()
  const filteredCommits = useMemo(
    () => filterWorkbenchGitLogCommits(commits, logSearch),
    [commits, logSearch]
  )
  // 提交图按读到的全部提交排；搜索时列表里只剩匹配的提交，线接不上，不画图。
  const graph = useMemo(() => layoutWorkbenchGitGraph(commits).rows, [commits])
  const graphLanes = useMemo(() => measureWorkbenchGitGraphLanes(graph), [graph])
  const selectedStash = useMemo(
    () => stashList.stashes.find((stash) => stash.sha === selectedStashSha) ?? null,
    [selectedStashSha, stashList.stashes]
  )
  const detailsTarget = useMemo<Nullable<WorkbenchGitDetailsTarget>>(() => {
    if (selectedStash) return { kind: 'stash', stash: selectedStash }
    const commit = commits.find((candidate) => candidate.sha === selectedCommitSha)
    return commit ? { kind: 'commit', commit } : null
  }, [commits, selectedCommitSha, selectedStash])

  // 主动选中的分支没了，或换了项目时，重新跟随当前分支。
  useEffect(() => {
    if (
      logSelection &&
      (logSelection.workspaceRoot !== workspaceRoot || (isRepository && !isSelectionAvailable))
    )
      setLogSelection(null)
  }, [isRepository, isSelectionAvailable, logSelection, workspaceRoot])

  // 选中的提交还在日志里就留着（日志原地刷新、往后翻页都不动它），不在了选最新的那个。
  useEffect(() => {
    if (log.isLoading) return
    setSelectedCommitSha((current) =>
      current && commits.some((commit) => commit.sha === current)
        ? current
        : (commits[0]?.sha ?? null)
    )
  }, [commits, log.isLoading])

  /**
   * 应用、弹出会改写工作区里的文件（编辑器里有没保存的内容时先提醒保存）；删除之后里面的改动取不回来，
   * 先问。取回时冲突了不算失败：冲突文件交给提交面板的「合并冲突」，贮藏留着。
   */
  async function runStashAction(
    stash: WorkspaceGitStash,
    action: WorkspaceGitStashAction
  ): Promise<void> {
    if (pendingStashAction) return
    if (action !== 'drop' && hasUnsavedOpenTabs) {
      messageLatest.current.warning({
        title: tLatest.current('workbench.gitUnsavedBlockedTitle'),
        description: tLatest.current('workbench.gitUnsavedBlockedDescription'),
      })
      return
    }
    const name = getWorkbenchGitStashTitle(stash, tLatest.current)
    if (
      action === 'drop' &&
      !(await confirm(
        tLatest.current(
          stash.includesUntracked
            ? 'workbench.gitStashDropUntrackedConfirm'
            : 'workbench.gitStashDropConfirm',
          { name }
        )
      ))
    )
      return

    try {
      setPendingStashAction(action)
      const result = Result.unwrap(
        await workbenchHost.kernel.workspace.performWorkspaceGitStashAction(
          workspaceRoot,
          stash.sha,
          action
        )
      )
      stashList.replace(result.stashes)
      await onRefresh()
      if (result.stashAction.conflicts.length > 0) {
        messageLatest.current.warning({
          title: tLatest.current('workbench.gitStashConflictsTitle'),
          description: tLatest.current('workbench.gitStashConflictsDescription', {
            count: result.stashAction.conflicts.length,
          }),
          duration: ConflictNoticeDurationMs,
        })
        onOpenCommitTool()
        return
      }
      messageLatest.current.success({
        title: tLatest.current(StashActionSuccessTitleKeys[action]),
        description: name,
      })
    } catch (actionError) {
      const appError = AppError.from(actionError)
      messageLatest.current.open({
        title: tLatest.current('workbench.gitStashActionFailedTitle'),
        description: appError.message.trim() || tLatest.current('workbench.gitStashFailedFallback'),
        tone: appError.code === 'VALIDATION' ? 'warning' : 'error',
        showClose: true,
      })
      await onRefresh()
    } finally {
      setPendingStashAction(null)
    }
  }

  const runReset = useMemoizedFn(
    async (target: string, displayTarget: string, mode: WorkspaceGitResetMode): Promise<void> => {
      if (operationBlocked) return
      if (hasUnsavedOpenTabs) {
        messageLatest.current.warning({
          title: tLatest.current('workbench.gitUnsavedBlockedTitle'),
          description: tLatest.current('workbench.gitUnsavedBlockedDescription'),
        })
        return
      }
      const options = ResetModes.find((option) => option.mode === mode)
      if (
        !options ||
        !(await confirm(tLatest.current(`workbench.${options.confirm}`, { target: displayTarget })))
      )
        return

      setResetPending(true)
      try {
        Result.unwrap(
          await workbenchHost.kernel.workspace.resetWorkspaceGit(workspaceRoot, target, mode)
        )
        await onRefresh()
        messageLatest.current.success({
          title: tLatest.current('workbench.gitResetSuccessTitle'),
          description: tLatest.current('workbench.gitResetSuccessDescription', {
            mode: tLatest.current(`workbench.${options.label}`),
            target: displayTarget,
          }),
        })
      } catch (error) {
        const appError = AppError.from(error)
        messageLatest.current.open({
          title: tLatest.current('workbench.gitResetFailedTitle'),
          description:
            appError.message.trim() || tLatest.current('workbench.gitResetFailedFallback'),
          tone: 'error',
          showClose: true,
        })
        await onRefresh()
      } finally {
        setResetPending(false)
      }
    }
  )

  function resetMenuItems(
    target: string,
    displayTarget: string,
    disabled: boolean,
    branchTarget: boolean
  ) {
    return ResetModes.map(({ mode, label, branchLabel, Icon }) => ({
      id: `reset-${branchTarget ? 'branch-' : ''}${mode}`,
      label: t(`workbench.${branchTarget ? branchLabel : label}`),
      icon: <Icon size={14} />,
      separatorBefore: branchTarget && mode === 'soft',
      disabled,
      onSelect: () => runReset(target, displayTarget, mode),
    }))
  }

  /** 在分支上点右键：把它合并到当前分支，或者把当前分支变基到它上面。对当前分支自己两样都没有意义。 */
  function openBranchMenu(
    branch: WorkbenchGitOperationBranch,
    current: boolean,
    event: MouseEvent
  ): void {
    const disabled = operationBlocked || current
    setContextMenu({
      x: event.clientX,
      y: event.clientY,
      ariaLabel: branch.name,
      items: [
        {
          id: 'checkout',
          label: t('workbench.gitBranchCheckoutCreated'),
          icon: <GitBranchIcon size={14} />,
          disabled: operationBlocked || current,
          onSelect: () => {
            if (current || operationBlocked) return
            const listed = branches.find((candidate) => candidate.name === branch.name)
            if (!listed) return
            const target = resolveWorkbenchGitBranchSwitch(listed, branches)
            void onCheckoutBranch(target.branch, target.options).catch((error: unknown) => {
              const appError = AppError.from(error)
              messageLatest.current.open({
                title: tLatest.current('workbench.gitBranchActionFailedTitle'),
                description:
                  appError.message.trim() ||
                  tLatest.current('workbench.gitBranchActionFailedFallback'),
                tone: 'error',
                showClose: true,
              })
              void onRefresh()
            })
          },
        },
        {
          id: 'merge',
          label: t('workbench.gitMergeIntoCurrent'),
          icon: <GitMergeIcon size={14} />,
          separatorBefore: true,
          disabled,
          onSelect: () => gitOperation.run({ action: 'merge', branch }),
        },
        {
          id: 'rebase',
          label: t('workbench.gitRebaseCurrentOnto'),
          icon: <ArrowLineUpIcon size={14} />,
          disabled,
          onSelect: () => gitOperation.run({ action: 'rebase', branch }),
        },
        ...resetMenuItems(
          branch.revision,
          branch.name,
          operationBlocked || current || !currentBranch,
          true
        ),
      ],
    })
  }

  /** 在提交上点右键：把它的改动拣选到当前分支，或者新做一个提交撤销它。HEAD 所在的提交没有可拣选的。 */
  function openCommitMenu(commit: WorkspaceGitLogEntry, event: MouseEvent): void {
    setContextMenu({
      x: event.clientX,
      y: event.clientY,
      ariaLabel: commit.subject,
      items: [
        {
          id: 'cherry-pick',
          label: t('workbench.gitCherryPickCommit'),
          icon: <GitCommitIcon size={14} />,
          disabled: operationBlocked || isWorkbenchGitHeadCommit(commit),
          onSelect: () => gitOperation.run({ action: 'cherry-pick', commit }),
        },
        {
          id: 'revert',
          label: t('workbench.gitRevertCommit'),
          icon: <ArrowUUpLeftIcon size={14} />,
          disabled: operationBlocked,
          onSelect: () => gitOperation.run({ action: 'revert', commit }),
        },
        {
          id: 'reset',
          label: t('workbench.gitResetCommit'),
          icon: <ClockCounterClockwiseIcon size={14} />,
          disabled: operationBlocked || isWorkbenchGitHeadCommit(commit),
          submenu: resetMenuItems(commit.sha, commit.shortSha, false, false),
        },
      ],
    })
  }

  if (!summary?.repository)
    return (
      <section className={styles.gitToolEmpty}>
        <span>
          {isLoading ? t('workbench.gitLoading') : error || t('workbench.gitNoRepository')}
          {!isLoading && isGitMissing && <WorkbenchGitReloadLink />}
        </span>
        {!isLoading && !error && summary?.repository === false && (
          <Button size="sm" onClick={() => void onInitialize()}>
            {t('workbench.gitInitializeRepository')}
          </Button>
        )}
      </section>
    )

  // 范围标签点一下：在「全部分支」与当前分支之间切换（在看别的分支时先回到全部）。
  const scopeToggleLabel = logBranch
    ? t('workbench.gitLogShowAllBranches')
    : currentBranch
      ? t('workbench.gitLogShowCurrentBranch', { branch: currentBranch })
      : t('workbench.gitLogAllBranches')

  return (
    <section className={styles.toolWindowPanel}>
      {!!operation && (
        <WorkbenchGitOperationBanner
          operation={operation}
          conflictCount={conflictCount}
          pending={gitOperation.pending}
          hasUnsavedOpenTabs={hasUnsavedOpenTabs}
          onAction={(action) => void gitOperation.run({ action })}
        />
      )}
      <div className={styles.gitIdeShell}>
        <div className={styles.gitIdeContent}>
          <div
            className={styles.gitLogView}
            data-stash-selected={selectedStash ? 'true' : undefined}
          >
            <WorkbenchGitRefsPane
              branches={branches}
              logBranch={logBranch}
              onSelectBranch={(branch) => {
                setSelectedStashSha(null)
                setLogSelection({ workspaceRoot, branch })
              }}
              onBranchContextMenu={(branch, event) =>
                openBranchMenu(resolveWorkbenchGitListedBranch(branch), branch.current, event)
              }
              stashes={stashList.stashes}
              stashesError={stashList.error}
              selectedStashSha={selectedStash?.sha ?? null}
              onSelectStash={(stash) => setSelectedStashSha(stash.sha)}
            />
            <WorkbenchGitColumnResizeHandle label={t('workbench.gitResizeBranches')} />
            {!selectedStash && (
              <section className={styles.gitLogListPane}>
                <div className={styles.gitSearchBar}>
                  <div className={styles.gitSearchField}>
                    <SearchField
                      size="sm"
                      value={logSearch}
                      placeholder={t('workbench.gitLogSearchPlaceholder')}
                      onChange={(event) => setLogSearch(event.target.value)}
                    />
                  </div>
                  <button
                    type="button"
                    className={styles.gitLogScope}
                    title={scopeToggleLabel}
                    aria-label={scopeToggleLabel}
                    disabled={!logBranch && !currentBranch}
                    onClick={() =>
                      setLogSelection(logBranch ? { workspaceRoot, branch: '' } : null)
                    }
                  >
                    {logBranch ? <GitBranchIcon size={12} /> : <GitForkIcon size={12} />}
                    <span>
                      {comparing
                        ? t('workbench.gitBranchCompareScope', { branch: logBranch })
                        : logBranch || t('workbench.gitLogAllBranches')}
                    </span>
                  </button>
                  <span className={styles.gitLogCount}>
                    {log.isLoadingMore && <SpinnerGapIcon size={11} className={styles.spinIcon} />}
                    {t(
                      log.hasMore
                        ? 'workbench.gitLogResultCountMore'
                        : 'workbench.gitLogResultCount',
                      {
                        count: filteredCommits.length,
                      }
                    )}
                  </span>
                </div>
                {log.isLoading ? (
                  <Paragraph spacing="none" tone="muted" className={styles.gitDiffEmpty}>
                    {t('workbench.gitLogLoading')}
                  </Paragraph>
                ) : log.error ? (
                  <Paragraph spacing="none" tone="muted" className={styles.gitDiffEmpty}>
                    {log.error}
                  </Paragraph>
                ) : filteredCommits.length || log.hasMore ? (
                  <WorkbenchGitLogList
                    commits={filteredCommits}
                    graph={searching ? null : graph}
                    graphLanes={graphLanes}
                    selectedSha={selectedStash ? null : selectedCommitSha}
                    onSelect={(sha) => {
                      setSelectedStashSha(null)
                      setSelectedCommitSha(sha)
                    }}
                    hasMore={log.hasMore}
                    autoLoadMore={!searching}
                    loadMoreLabel={t('workbench.gitLogLoadOlder', { count: commits.length })}
                    onLoadMore={log.loadMore}
                    onCommitContextMenu={openCommitMenu}
                    onRefContextMenu={(ref, commit, event) => {
                      // 标签、分离的 HEAD 不是分支：在它们上面点右键按提交算。
                      const branch = resolveWorkbenchGitRefBranch(ref)
                      if (branch) openBranchMenu(branch, !!ref.current, event)
                      else openCommitMenu(commit, event)
                    }}
                    ariaLabel={t('workbench.gitLog')}
                  />
                ) : (
                  <Paragraph spacing="none" tone="muted" className={styles.gitDiffEmpty}>
                    {t('workbench.gitLogEmpty')}
                  </Paragraph>
                )}
              </section>
            )}
            {!selectedStash && (
              <WorkbenchGitColumnResizeHandle label={t('workbench.gitResizeLog')} />
            )}
            <WorkbenchGitDetailsPane
              workspaceRoot={workspaceRoot}
              target={detailsTarget}
              revealPath={
                requestedCommit?.sha === selectedCommitSha ? requestedCommit?.diffPath : undefined
              }
              actions={
                selectedStash && (
                  <div className={styles.gitDetailActions}>
                    {StashActions.map((action) => (
                      <Button
                        key={action}
                        size="sm"
                        className={styles.gitDetailActionButton}
                        variant={action === 'drop' ? 'destructiveOutline' : 'outline'}
                        disabled={!!pendingStashAction || (action !== 'drop' && hasUnsavedOpenTabs)}
                        title={t(StashActionHintKeys[action])}
                        onClick={() => void runStashAction(selectedStash, action)}
                      >
                        {pendingStashAction === action && (
                          <SpinnerGapIcon size={12} className={styles.spinIcon} />
                        )}
                        {t(StashActionLabelKeys[action])}
                      </Button>
                    ))}
                  </div>
                )
              }
            />
          </div>
        </div>
      </div>
      {!!contextMenu && (
        <WorkbenchContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          ariaLabel={contextMenu.ariaLabel}
          items={contextMenu.items}
          compact
          fitContent
          onDismiss={() => setContextMenu(null)}
        />
      )}
    </section>
  )
}
