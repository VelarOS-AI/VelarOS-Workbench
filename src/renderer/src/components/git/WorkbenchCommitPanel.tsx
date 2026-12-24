import { useWorkbenchConfirmation } from '@renderer/composition/WorkbenchConfirmationProvider'
import { type KeyboardEvent, type ReactElement, useEffect, useMemo, useState } from 'react'
import {
  ArrowUpRightIcon,
  CaretDownIcon,
  CaretRightIcon,
  CheckCircleIcon,
  CheckIcon,
  ClockCounterClockwiseIcon,
  CrosshairIcon,
  MinusIcon,
  PlusIcon,
  SparkleIcon,
  SpinnerGapIcon,
  TrayArrowDownIcon,
} from '@phosphor-icons/react'
import { useWorkbenchChatProjectRuntime } from '@renderer/composition/WorkbenchChatProvider'
import { useWorkbenchGitOperation } from '@renderer/hooks/useWorkbenchGitOperation'
import {
  describeWorkbenchGitRemoteActionCancel,
  reportWorkbenchGitRemoteActionFailure,
  reportWorkbenchGitRemoteActionSuccess,
  useWorkbenchGitRemoteAction,
} from '@renderer/hooks/useWorkbenchGitRemoteAction'
import { workbenchHost } from '@renderer/host/WorkbenchHost'
import {
  deriveCommitPanelGitPaths,
  deriveRollbackTargetItems,
  getCommittableWorkbenchGitItems,
  getCommitPanelItemKey,
  isCommitPanelRollbackDeletion,
  resolveCommitPanelCommitMode,
  summarizeCommitPanelCommitAll,
} from '@renderer/models/git/commitPanel.model'
import {
  findWorkbenchGitRootForPath,
  narrowWorkbenchGitSummary,
  resolveWorkbenchGitSelectedRootPath,
} from '@renderer/models/git/workbenchGitRoots'
import {
  buildWorkbenchGitCommitDraft,
  getWorkbenchGitChangeDisplayPath,
  getWorkbenchGitChangeItemTone,
  type WorkbenchGitChangeItem,
} from '@renderer/models/git/workbenchGitModel'
import { useStableWorkbenchMessageTranslate } from '@renderer/runtime/useStableWorkbenchMessaging'

import { Button } from '@velaros-ai/ui/primitives/buttons/Button'
import { Textarea } from '@velaros-ai/ui/primitives/forms/Textarea'
import { ScrollArea } from '@velaros-ai/ui/primitives/layout/ScrollArea'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@velaros-ai/ui/primitives/overlays/Dialog'
import { BubbleTooltip } from '@velaros-ai/ui/primitives/overlays/Tooltip'
import { AppError } from '@velaros-ai/velaros/core/error'
import { Result } from '@velaros-ai/velaros/core/result'

import { type WorkspaceGitFileAction } from '@shared/contracts/system'
import { type WorkspaceGitStashOptions } from '@shared/contracts/workspaceGit'

import styles from '../../styles/workbenchPageStyles'
import { WorkbenchTreeEntryIcon } from '../files/WorkbenchTreeEntryIcon'

import { WorkbenchCommitFileList } from './WorkbenchCommitFileList'
import { WorkbenchGitOperationBanner } from './WorkbenchGitOperationBanner'
import type { WorkbenchGitPanelSessionProps } from './workbenchGitPanelProps'
import { WorkbenchGitReloadLink } from './WorkbenchGitReloadLink'
import { WorkbenchGitStashDialog } from './WorkbenchGitStashDialog'

export interface WorkbenchCommitPanelProps {
  git: WorkbenchGitPanelSessionProps
  activeDiffItem?: LooseOptional<WorkbenchGitChangeItem>
  onOpenDiff: (item: WorkbenchGitChangeItem) => void
  onOpenFile: (path: string) => Promise<void> | void
  /** 打开底部的 Git 工具窗（贮藏列在那里）。 */
  onOpenGitTool: () => void
}

/** 报冲突时点名的文件：最多列 3 个，其余说个数。 */
const ConflictNamesShown = 3

const NoCommitPaths: ReadonlySet<string> = new Set()

/**
 * 拆分前 Workbench 左上角“提交”工具：只负责本次提交，不承载 Git 历史。
 *
 * 暂存区里有改动时提交按钮提交暂存区（同 VS Code，没暂存的留在工作区），这时不显示勾选框；暂存区是空的
 * 时照勾选的文件提交它们在工作区里的样子（`git commit --only`），一个都没勾时先问要不要提交全部。
 */
export function WorkbenchCommitPanel({
  git: {
    workspaceRoot,
    gitSshKeyPath,
    summary,
    changeItems,
    hasUnsavedOpenTabs,
    isLoading,
    error,
    isGitMissing,
    selectedFilePath,
    pushRootId,
    onRefresh,
  },
  activeDiffItem,
  onOpenDiff,
  onOpenFile,
  onOpenGitTool,
}: WorkbenchCommitPanelProps): ReactElement {
  const confirm = useWorkbenchConfirmation()
  const { t, locale, messageLatest, tLatest } = useStableWorkbenchMessageTranslate()
  const { modelSelection: chatModel } = useWorkbenchChatProjectRuntime(workspaceRoot)
  const [commitMessage, setCommitMessage] = useState('')
  const [busyAction, setBusyAction] = useState<Nullable<'commit' | 'generate' | 'stash'>>(null)
  const [stashDialogOpen, setStashDialogOpen] = useState(false)
  const roots = summary?.roots ?? []
  const onlyRoot = roots.length === 1 ? roots[0] : undefined
  const pushRoot = roots.find((root) => root.id === pushRootId) ?? onlyRoot
  const repositoryPath = resolveWorkbenchGitSelectedRootPath(
    summary,
    onlyRoot?.id ?? null,
    workspaceRoot
  )
  const pushRootPath = resolveWorkbenchGitSelectedRootPath(
    summary,
    pushRoot?.id ?? null,
    workspaceRoot
  )
  const pushStatus = pushRoot?.status ?? (roots.length <= 1 ? summary?.status : null)
  const remoteAction = useWorkbenchGitRemoteAction(pushRootPath)
  /** 拉取、同步正在改工作区里的文件：等它跑完再提交。 */
  const pulling = remoteAction.running?.action === 'pull' || remoteAction.running?.action === 'sync'
  const [pendingFileAction, setPendingFileAction] = useState<Nullable<string>>(null)
  const [rollbackRequest, setRollbackRequest] = useState<Nullable<WorkbenchGitChangeItem[]>>(null)
  const [commitAllRequest, setCommitAllRequest] = useState<Nullable<WorkbenchGitChangeItem[]>>(null)
  /** 在列表里点中的那一行（分组 + 路径：暂存了一部分的文件两侧各一行）。 */
  const [selectedChangeKey, setSelectedChangeKey] = useState<Nullable<string>>(null)
  const [selectedCommitPaths, setSelectedCommitPaths] = useState<ReadonlySet<string>>(
    () => new Set()
  )
  // 分组可以按根再拆一层，键因此是字符串（单根时就是分组 id 本身）。
  // 记的是“用户折叠掉的组”：分组键随根变化时，没动过的组照样展开。
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(
    () => new Set<string>()
  )

  const status = summary?.status ?? null
  /** 分离的 HEAD：没有当前分支可推送，推送按钮禁用并写明原因。提交照常能做。 */
  const detachedHead = pushStatus?.detachedHead ?? null
  /**
   * 列表分组：项目下有多个仓库时按仓库分节（一节一个仓库目录名），节内再分“已暂存 / 更改 /
   * 未跟踪 / 合并冲突”——和 JetBrains 的变更列表一样，先看到是哪个仓库的改动。
   * 只有一个仓库时就是普通分组，不多套一层。
   */
  const groups = useMemo(() => {
    const roots = summary?.roots ?? []
    const groupOrder = (group: WorkbenchGitChangeItem['group']): number =>
      group === 'conflicted' ? 0 : group === 'staged' ? 1 : group === 'unstaged' ? 2 : 3
    const sortItems = (items: WorkbenchGitChangeItem[]): WorkbenchGitChangeItem[] =>
      [...items].sort((left, right) => groupOrder(left.group) - groupOrder(right.group))
    const fallbackName =
      workspaceRoot
        .replace(/[\\/]+$/u, '')
        .split(/[\\/]/u)
        .pop() || t('workbench.gitRootProjectRoot')
    const rootLabel = (scope: string): string => scope.replace(/\/$/u, '') || fallbackName
    if (roots.length <= 1) {
      return [
        {
          key: roots[0]?.id ?? '__root__',
          label: rootLabel(roots[0]?.scope ?? ''),
          items: sortItems(changeItems),
        },
      ].filter((group) => group.items.length > 0)
    }
    // 没有改动的仓库不占一行，免得空节点刷屏。
    return roots
      .map((root) => ({
        key: root.id,
        label: rootLabel(root.scope),
        items: sortItems(changeItems.filter((item) => item.path.startsWith(root.scope))),
      }))
      .filter((group) => group.items.length > 0)
  }, [changeItems, summary, t, workspaceRoot])
  const conflictItems = useMemo(
    () => changeItems.filter((item) => item.group === 'conflicted'),
    [changeItems]
  )
  const stagedItems = useMemo(
    () => changeItems.filter((item) => item.group === 'staged'),
    [changeItems]
  )
  const clickedItem = useMemo(
    () => changeItems.find((item) => getCommitPanelItemKey(item) === selectedChangeKey) ?? null,
    [changeItems, selectedChangeKey]
  )
  const activePath = (activeDiffItem ?? clickedItem)?.path ?? selectedFilePath
  const activeRoot = activePath ? findWorkbenchGitRootForPath(roots, activePath) : undefined
  // 优先显示正在查看的仓库的操作，否则显示第一个停在半路的操作。
  const operationRoot = activeRoot?.operation ? activeRoot : roots.find((root) => root.operation)
  const operationSummary = narrowWorkbenchGitSummary(
    summary,
    operationRoot?.id ?? onlyRoot?.id ?? null
  )
  const operation = operationRoot?.operation ?? summary?.operation ?? null
  const gitOperation = useWorkbenchGitOperation({
    workspaceRoot: resolveWorkbenchGitSelectedRootPath(
      summary,
      operationRoot?.id ?? onlyRoot?.id ?? null,
      workspaceRoot
    ),
    summary: operationSummary,
    hasUnsavedOpenTabs,
    onRefresh,
  })
  const busyScope =
    gitOperation.pending || (!operationRoot && operation?.kind === 'rebase')
      ? (operationRoot?.scope ?? onlyRoot?.scope ?? '')
      : undefined
  const committableItems = useMemo(
    () => getCommittableWorkbenchGitItems(changeItems, roots, busyScope),
    [busyScope, changeItems, roots]
  )
  const rebasing = !committableItems.length && operation?.kind === 'rebase'
  const commitMode = resolveCommitPanelCommitMode(committableItems)
  const selectable = commitMode === 'selection'
  const selectedItem =
    activeDiffItem ??
    clickedItem ??
    changeItems.find((item) => item.path === selectedFilePath) ??
    changeItems[0] ??
    null
  const selectedItems = useMemo(
    () => (selectable ? changeItems.filter((item) => selectedCommitPaths.has(item.path)) : []),
    [changeItems, selectable, selectedCommitPaths]
  )
  const hasBlockedSelection = selectedItems.some((item) => !committableItems.includes(item))
  const commitItems = useMemo(
    () =>
      commitMode === 'staged'
        ? committableItems.filter((item) => item.group === 'staged')
        : selectedItems.length
          ? selectedItems
          : committableItems,
    [commitMode, committableItems, selectedItems]
  )
  // 回滚只对用户明确选的文件：勾选的，或者点中的那一行；默认高亮的那一行不算。
  const rollbackTargets = useMemo(
    () =>
      deriveRollbackTargetItems(
        changeItems,
        selectable ? selectedCommitPaths : NoCommitPaths,
        activeDiffItem ?? clickedItem
      ),
    [activeDiffItem, changeItems, clickedItem, selectable, selectedCommitPaths]
  )
  // 输入框里的提交说明草稿，按这次会提交的文件拟：暂存区；或勾选的；一个都没勾时是全部。
  const commitDraft = useMemo(() => buildWorkbenchGitCommitDraft(commitItems, t), [commitItems, t])
  // 贮藏对话框要知道有没有未跟踪的文件可带、不带它们还有没有别的可贮藏（按文件算，暂存了一部分的算一个）。
  const stashCounts = useMemo(() => {
    const untracked = changeItems.filter((item) => item.group === 'untracked').length
    const tracked = new Set(
      changeItems.filter((item) => item.group !== 'untracked').map((item) => item.path)
    ).size
    return { tracked, untracked }
  }, [changeItems])
  const conflictNames = describeConflictNames(conflictItems)
  const rollbackDeletions = rollbackRequest?.filter(isCommitPanelRollbackDeletion) ?? []
  const rollbackKeepsStaged = !!rollbackRequest?.some((item) =>
    stagedItems.some((staged) => staged.path === item.path)
  )
  const commitAllSummary = commitAllRequest ? summarizeCommitPanelCommitAll(commitAllRequest) : null

  useEffect(() => {
    const availablePaths = new Set(changeItems.map((item) => item.path))
    setSelectedCommitPaths((current) => {
      const next = new Set([...current].filter((path) => availablePaths.has(path)))
      return next.size === current.size ? current : next
    })
  }, [changeItems])

  // 暂存区里一有改动，提交的就是暂存区：之前勾选的不再作数，清掉，免得以为勾选的会被提交。
  useEffect(() => {
    if (!selectable) setSelectedCommitPaths((current) => (current.size ? new Set() : current))
  }, [selectable])

  function warnUnsavedOpenTabs(): boolean {
    if (!hasUnsavedOpenTabs) return false
    messageLatest.current.warning({
      title: tLatest.current('workbench.gitUnsavedBlockedTitle'),
      description: tLatest.current('workbench.gitUnsavedBlockedDescription'),
    })
    return true
  }

  function toggleGroup(groupKey: string): void {
    setCollapsedGroups((current) => {
      const next = new Set(current)
      if (next.has(groupKey)) next.delete(groupKey)
      else next.add(groupKey)
      return next
    })
  }

  function toggleItem(item: WorkbenchGitChangeItem): void {
    setSelectedChangeKey(getCommitPanelItemKey(item))
    setSelectedCommitPaths((current) => {
      const next = new Set(current)
      if (next.has(item.path)) next.delete(item.path)
      else next.add(item.path)
      return next
    })
  }

  function toggleGroupItems(items: WorkbenchGitChangeItem[]): void {
    const shouldDeselect = items.every((item) => selectedCommitPaths.has(item.path))
    setSelectedCommitPaths((current) => {
      const next = new Set(current)
      for (const item of items) {
        if (shouldDeselect) next.delete(item.path)
        else next.add(item.path)
      }
      return next
    })
    if (!shouldDeselect && items[0]) setSelectedChangeKey(getCommitPanelItemKey(items[0]))
  }

  /** 一批文件做同一个 Git 操作：一次请求，失败时照原话提示；成功与否都刷新列表。 */
  async function runFileAction(
    items: readonly WorkbenchGitChangeItem[],
    action: WorkspaceGitFileAction,
    pendingKey: string
  ): Promise<boolean> {
    if (!items.length || pendingFileAction) return false
    try {
      setPendingFileAction(pendingKey)
      // 项目下并排多个仓库且停在“所有根”：按根分组各执行一次，路径先去掉根前缀。
      const roots = summary?.roots ?? []
      if (roots.some((root) => root.scope)) {
        const failures: string[] = []
        for (const root of roots) {
          const paths = items
            .filter((item) => item.path.startsWith(root.scope))
            .map((item) => item.path.slice(root.scope.length))
          if (paths.length === 0) continue
          const rootPath = resolveWorkbenchGitSelectedRootPath(summary, root.id, workspaceRoot)
          try {
            Result.unwrap(
              await workbenchHost.kernel.workspace.performWorkspaceGitFileAction(
                rootPath,
                [...new Set(paths)],
                action
              )
            )
          } catch (rootError) {
            failures.push(`${root.scope.replace(/\/$/u, '')}: ${AppError.getMessage(rootError)}`)
          }
        }
        await onRefresh()
        if (failures.length > 0) {
          showActionError(
            new Error(failures.join('; ')),
            tLatest.current('workbench.gitFileActionFailedTitle'),
            tLatest.current('workbench.gitFileActionFailedFallback')
          )
          return false
        }
        return true
      }
      Result.unwrap(
        await workbenchHost.kernel.workspace.performWorkspaceGitFileAction(
          workspaceRoot,
          [...new Set(items.map((item) => item.path))],
          action
        )
      )
      await onRefresh()
      return true
    } catch (actionError) {
      showActionError(
        actionError,
        tLatest.current('workbench.gitFileActionFailedTitle'),
        tLatest.current('workbench.gitFileActionFailedFallback')
      )
      await onRefresh()
      return false
    } finally {
      setPendingFileAction(null)
    }
  }

  /** 暂存读的是磁盘上的文件：编辑器里还有没保存的内容时先提醒保存，免得暂存了旧的。 */
  function stageItems(items: readonly WorkbenchGitChangeItem[], pendingKey: string): void {
    if (!items.length || pendingFileAction || warnUnsavedOpenTabs()) return
    void runFileAction(items, 'stage', pendingKey)
  }

  /** 取消暂存只动暂存区，不碰工作区里的文件。 */
  function unstageItems(items: readonly WorkbenchGitChangeItem[], pendingKey: string): void {
    void runFileAction(items, 'unstage', pendingKey)
  }

  async function rollbackItems(items: WorkbenchGitChangeItem[]): Promise<void> {
    if (!items.length || pendingFileAction || warnUnsavedOpenTabs()) return
    setRollbackRequest(null)
    const done = await runFileAction(
      items,
      'discard',
      items.length === 1 ? `discard:${getCommitPanelItemKey(items[0])}` : 'discard:selected'
    )
    if (!done) return
    setSelectedCommitPaths((current) => {
      const next = new Set(current)
      for (const item of items) next.delete(item.path)
      return next
    })
    messageLatest.current.success({
      title: tLatest.current('workbench.gitDiscardSuccessTitle'),
      description:
        items.length === 1
          ? items[0].path
          : tLatest.current('workbench.commitGroupFileCount', { count: items.length }),
    })
  }

  function requestRollback(items: WorkbenchGitChangeItem[]): void {
    if (!items.length || pendingFileAction || warnUnsavedOpenTabs()) return
    setRollbackRequest([...items])
  }

  async function resolveConflict(item: WorkbenchGitChangeItem): Promise<void> {
    if (pendingFileAction || warnUnsavedOpenTabs()) return
    const done = await runFileAction([item], 'resolve', `resolve:${getCommitPanelItemKey(item)}`)
    if (!done) return
    messageLatest.current.success({
      title: tLatest.current('workbench.gitMarkResolvedSuccessTitle'),
      description: item.path,
    })
  }

  async function generateCommitMessage(): Promise<void> {
    if (!summary?.repository || !commitItems.length || hasBlockedSelection || busyAction) return
    // 暂存模式按暂存区里的文件生成；勾选模式按勾选的，一个都没勾时按全部。
    const paths = deriveCommitPanelGitPaths(commitItems)
    try {
      setBusyAction('generate')
      const result = Result.unwrap(
        await workbenchHost.kernel.workspace.generateWorkspaceGitCommitMessage(
          workspaceRoot,
          locale,
          paths,
          { staged: commitMode === 'staged', chatModel }
        )
      )
      if (!result.message) {
        messageLatest.current.error({
          title: tLatest.current('workbench.gitGenerateCommitMessageFailedTitle'),
          description: tLatest.current('workbench.gitGenerateCommitMessageFailedFallback'),
        })
        return
      }
      setCommitMessage(result.message.trim())
    } catch (actionError) {
      showActionError(
        actionError,
        tLatest.current('workbench.gitGenerateCommitMessageFailedTitle'),
        tLatest.current('workbench.gitGenerateCommitMessageFailedFallback')
      )
    } finally {
      setBusyAction(null)
    }
  }

  /**
   * 暂存区里有改动时提交暂存区；否则勾了文件就只提交它们，一个都没勾时先问要不要提交全部，
   * 不默默全提交。
   */
  function commitChanges(): void {
    if (!summary?.repository || !commitItems.length || busyAction || pulling) return
    if (warnUnsavedOpenTabs()) return
    if (hasBlockedSelection) {
      messageLatest.current.warning({
        title: tLatest.current('workbench.gitCommitConflictsTitle'),
        description: tLatest.current('workbench.gitCommitConflictsBlocked', {
          files: conflictNames,
        }),
      })
      return
    }
    if (commitMode === 'staged') {
      void submitCommit(null)
      return
    }
    if (!selectedItems.length) {
      setCommitAllRequest([...commitItems])
      return
    }
    void submitCommit(selectedItems)
  }

  /** `items` 为 null：提交暂存区。 */
  async function submitCommit(items: Nullable<WorkbenchGitChangeItem[]>): Promise<void> {
    const targets = items ?? commitItems
    if (!targets.length || busyAction || pulling || hasUnsavedOpenTabs) return
    const allowedPaths = new Set(committableItems.map((item) => item.path))
    if (targets.some((item) => !allowedPaths.has(item.path))) {
      setCommitAllRequest(null)
      return
    }
    try {
      setCommitAllRequest(null)
      setBusyAction('commit')
      const message = commitMessage.trim() || undefined
      // 项目下并排多个仓库且停在“所有根”：每个根各提交一次（JetBrains 同款），
      // 路径先去掉根前缀再按根交给 git。
      const roots = summary?.roots ?? []
      if (roots.some((root) => root.scope)) {
        const committed: { sha: string; files: number }[] = []
        const failed: string[] = []
        for (const root of roots) {
          const rootItems = targets.filter((item) => item.path.startsWith(root.scope))
          if (rootItems.length === 0) continue
          const rootPath = resolveWorkbenchGitSelectedRootPath(summary, root.id, workspaceRoot)
          try {
            const result = Result.unwrap(
              items
                ? await workbenchHost.kernel.workspace.commitWorkspaceGitChanges(
                    rootPath,
                    locale,
                    message,
                    deriveCommitPanelGitPaths(rootItems).map((path) =>
                      path.slice(root.scope.length)
                    )
                  )
                : await workbenchHost.kernel.workspace.commitWorkspaceGitStagedChanges(
                    rootPath,
                    locale,
                    message
                  )
            )
            committed.push({
              sha: result.commit.commitSha,
              files: result.commit.changedFiles,
            })
          } catch (rootError) {
            failed.push(`${root.scope.replace(/\/$/u, '')}: ${AppError.getMessage(rootError)}`)
          }
        }
        setCommitMessage('')
        setSelectedCommitPaths(new Set())
        await onRefresh()
        if (committed.length > 0) {
          messageLatest.current.success({
            title: tLatest.current('workbench.gitCommitSuccessTitle'),
            description: committed
              .map((entry) =>
                tLatest.current('workbench.gitCommitSuccessDescription', {
                  sha: entry.sha.slice(0, 7),
                  files: entry.files,
                })
              )
              .join(' / '),
          })
        }
        if (failed.length > 0) {
          showActionError(
            new Error(failed.join('; ')),
            tLatest.current('workbench.gitCommitFailedTitle'),
            tLatest.current('workbench.gitCommitFailedFallback')
          )
        }
        return
      }
      const result = Result.unwrap(
        items
          ? await workbenchHost.kernel.workspace.commitWorkspaceGitChanges(
              workspaceRoot,
              locale,
              message,
              deriveCommitPanelGitPaths(items)
            )
          : await workbenchHost.kernel.workspace.commitWorkspaceGitStagedChanges(
              workspaceRoot,
              locale,
              message
            )
      )
      setCommitMessage('')
      setSelectedCommitPaths(new Set())
      await onRefresh()
      messageLatest.current.success({
        title: tLatest.current('workbench.gitCommitSuccessTitle'),
        description: tLatest.current('workbench.gitCommitSuccessDescription', {
          sha: result.commit.commitSha.slice(0, 7),
          files: result.commit.changedFiles,
        }),
      })
    } catch (actionError) {
      showActionError(
        actionError,
        tLatest.current('workbench.gitCommitFailedTitle'),
        tLatest.current('workbench.gitCommitFailedFallback')
      )
      await onRefresh()
    } finally {
      setBusyAction(null)
    }
  }

  async function pushChanges(): Promise<void> {
    const branch = pushStatus?.branch
    if (!summary?.repository || !branch || busyAction || remoteAction.running) return
    if (warnUnsavedOpenTabs()) return
    const prompt = tLatest.current('workbench.gitPushBranchConfirm', { branch })
    if (!(await confirm(pushRoot?.scope ? `${pushRoot.scope.slice(0, -1)}\n\n${prompt}` : prompt)))
      return
    try {
      const result = await remoteAction.run('upload', { branch, privateKeyPath: gitSshKeyPath })
      await onRefresh()
      reportWorkbenchGitRemoteActionSuccess(result.action, { messageLatest, tLatest })
    } catch (actionError) {
      reportWorkbenchGitRemoteActionFailure(actionError, 'upload', { messageLatest, tLatest })
    }
  }

  /** 贮藏读的是磁盘上的文件：编辑器里还有没保存的内容时先提醒保存。冲突没解决完时贮藏不了。 */
  function requestStash(): void {
    if (!summary?.repository || !changeItems.length || busyAction || pulling) return
    if (warnUnsavedOpenTabs()) return
    setStashDialogOpen(true)
  }

  async function stashChanges(options: WorkspaceGitStashOptions): Promise<void> {
    if (busyAction) return
    try {
      setBusyAction('stash')
      const roots = summary?.roots ?? []
      if (roots.length > 1) {
        const failures: string[] = []
        for (const root of roots) {
          if (root.status.changedFiles === 0) continue
          const rootPath = resolveWorkbenchGitSelectedRootPath(summary, root.id, workspaceRoot)
          try {
            Result.unwrap(
              await workbenchHost.kernel.workspace.stashWorkspaceGitChanges(rootPath, options)
            )
          } catch (rootError) {
            failures.push(`${root.scope.replace(/\/$/u, '')}: ${AppError.getMessage(rootError)}`)
          }
        }
        if (failures.length > 0) throw new Error(failures.join('; '))
      } else {
        Result.unwrap(
          await workbenchHost.kernel.workspace.stashWorkspaceGitChanges(repositoryPath, options)
        )
      }
      setStashDialogOpen(false)
      setSelectedCommitPaths(new Set())
      await onRefresh()
      messageLatest.current.success({
        title: tLatest.current('workbench.gitStashSuccessTitle'),
        description: tLatest.current('workbench.gitStashSuccessDescription'),
        action: { label: tLatest.current('workbench.gitStashView'), onClick: onOpenGitTool },
      })
    } catch (actionError) {
      showActionError(
        actionError,
        tLatest.current('workbench.gitStashFailedTitle'),
        tLatest.current('workbench.gitStashFailedFallback')
      )
      await onRefresh()
    } finally {
      setBusyAction(null)
    }
  }

  function showActionError(actionError: unknown, title: string, fallback: string): void {
    const appError = AppError.from(actionError)
    messageLatest.current.open({
      title,
      description: appError.message.trim() || fallback,
      tone: appError.code === 'VALIDATION' ? 'warning' : 'error',
      showClose: true,
    })
  }

  function describeConflictNames(items: readonly WorkbenchGitChangeItem[]): string {
    const names = items
      .slice(0, ConflictNamesShown)
      .map((item) => item.path)
      .join(locale === 'zh-CN' ? '、' : ', ')
    return items.length > ConflictNamesShown
      ? t('workbench.gitConflictMoreFiles', { files: names, count: items.length })
      : names
  }

  function handleKeyDown(event: KeyboardEvent<HTMLElement>): void {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      commitChanges()
      return
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') {
      if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement)
        return
      if (!selectable) return
      event.preventDefault()
      setSelectedCommitPaths(new Set(changeItems.map((item) => item.path)))
    }
  }

  /** 文件夹节点右边的操作：有没暂存的就全部暂存，只有已暂存就全部取消暂存；只剩冲突时没有操作。 */
  function renderGroupAction(group: {
    key: string
    items: WorkbenchGitChangeItem[]
  }): ReactElement {
    const actionable = group.items.filter((item) => item.group !== 'conflicted')
    if (!actionable.length) return <span aria-hidden="true" />
    const stagedOnly = actionable.every((item) => item.group === 'staged')
    const targets = stagedOnly ? actionable : actionable.filter((item) => item.group !== 'staged')
    const pendingKey = `${stagedOnly ? 'unstage' : 'stage'}:folder:${group.key}`
    const label = t(stagedOnly ? 'workbench.gitUnstageAll' : 'workbench.gitStageAll')
    return (
      <button
        type="button"
        className={styles.commitGroupActionButton}
        title={label}
        aria-label={label}
        disabled={!!pendingFileAction || (!stagedOnly && hasUnsavedOpenTabs)}
        onClick={() =>
          stagedOnly ? unstageItems(targets, pendingKey) : stageItems(targets, pendingKey)
        }
      >
        {pendingFileAction === pendingKey ? (
          <SpinnerGapIcon size={12} className={styles.spinIcon} />
        ) : stagedOnly ? (
          <MinusIcon size={12} />
        ) : (
          <PlusIcon size={12} />
        )}
      </button>
    )
  }

  /** 行上第一个操作：冲突是标记为已解决，已暂存的是取消暂存，其余是暂存。 */
  function renderStageAction(item: WorkbenchGitChangeItem, itemKey: string): ReactElement {
    if (item.group === 'conflicted') {
      const pendingKey = `resolve:${itemKey}`
      return (
        <button
          type="button"
          className={styles.commitFileRollbackButton}
          title={t('workbench.gitMarkResolved')}
          aria-label={t('workbench.gitMarkResolved')}
          disabled={!!pendingFileAction || hasUnsavedOpenTabs}
          onClick={() => void resolveConflict(item)}
        >
          {pendingFileAction === pendingKey ? (
            <SpinnerGapIcon size={12} className={styles.spinIcon} />
          ) : (
            <CheckCircleIcon size={12} />
          )}
        </button>
      )
    }
    const staged = item.group === 'staged'
    const pendingKey = `${staged ? 'unstage' : 'stage'}:${itemKey}`
    const label = t(staged ? 'workbench.gitUnstageFile' : 'workbench.gitStageFile')
    return (
      <button
        type="button"
        className={styles.commitFileRollbackButton}
        title={label}
        aria-label={label}
        disabled={!!pendingFileAction || (!staged && hasUnsavedOpenTabs)}
        onClick={() => (staged ? unstageItems([item], pendingKey) : stageItems([item], pendingKey))}
      >
        {pendingFileAction === pendingKey ? (
          <SpinnerGapIcon size={12} className={styles.spinIcon} />
        ) : staged ? (
          <MinusIcon size={12} />
        ) : (
          <PlusIcon size={12} />
        )}
      </button>
    )
  }

  return (
    <>
      <section
        className={styles.commitToolPanel}
        aria-label={t('workbench.commitToolWindow')}
        onKeyDown={handleKeyDown}
      >
        {!summary?.repository ? (
          <p className={styles.panelEmpty}>
            {isLoading ? t('workbench.gitLoading') : error || t('workbench.gitNoRepository')}
            {!isLoading && isGitMissing && <WorkbenchGitReloadLink />}
          </p>
        ) : (
          <>
            {!!operation && (
              <WorkbenchGitOperationBanner
                operation={operation}
                repositoryLabel={
                  roots.length > 1 ? operationRoot?.scope.replace(/\/$/u, '') : undefined
                }
                conflictCount={operationRoot?.status.conflictedFiles ?? conflictItems.length}
                pending={gitOperation.pending}
                hasUnsavedOpenTabs={hasUnsavedOpenTabs}
                onAction={(action) => void gitOperation.run({ action })}
              />
            )}
            <div className={styles.commitListPane} tabIndex={0}>
              {status?.isClean ? (
                <div className={styles.panelEmptyState}>
                  <CheckCircleIcon size={20} weight="duotone" aria-hidden="true" />
                  <p>{t('workbench.gitClean')}</p>
                </div>
              ) : (
                <ScrollArea className={styles.commitChangeScroll}>
                  <div className={styles.commitChangeContent}>
                    <div className={styles.commitGroupList}>
                      {groups.map((group, groupIndex) => {
                        const isExpanded = !collapsedGroups.has(group.key)
                        const selectedCount = group.items.filter((item) =>
                          selectedCommitPaths.has(item.path)
                        ).length
                        const allSelected = selectedCount === group.items.length
                        return (
                          <section key={group.key} className={styles.commitGroup}>
                            <div className={styles.commitGroupRow} data-selectable={selectable}>
                              <button
                                type="button"
                                className={styles.commitDisclosureButton}
                                onClick={() => toggleGroup(group.key)}
                              >
                                {isExpanded ? (
                                  <CaretDownIcon size={11} />
                                ) : (
                                  <CaretRightIcon size={11} />
                                )}
                              </button>
                              {selectable && (
                                <button
                                  type="button"
                                  className={styles.commitGroupCheckbox}
                                  data-checked={allSelected}
                                  data-partial={selectedCount > 0 && !allSelected}
                                  onClick={() => toggleGroupItems(group.items)}
                                >
                                  {allSelected && <CheckIcon size={9} weight="bold" />}
                                </button>
                              )}
                              <button
                                type="button"
                                className={styles.commitGroupMain}
                                onClick={() => toggleGroup(group.key)}
                              >
                                <span className={styles.commitGroupTitle}>{group.label}</span>
                                <span className={styles.commitGroupCount}>
                                  {t('workbench.commitGroupFileCount', {
                                    count: group.items.length,
                                  })}
                                </span>
                              </button>
                              {renderGroupAction(group)}
                            </div>
                            {isExpanded && (
                              <WorkbenchCommitFileList items={group.items}>
                                {(item) => {
                                  const itemKey = getCommitPanelItemKey(item)
                                  const checked = selectable && selectedCommitPaths.has(item.path)
                                  const displayPath = getWorkbenchGitChangeDisplayPath(item)
                                  const conflicted = item.group === 'conflicted'
                                  const rollbackable =
                                    item.group === 'unstaged' || item.group === 'untracked'
                                  const statusTitle = conflicted
                                    ? t('workbench.gitConflictStatus', {
                                        kind: t(
                                          `workbench.gitConflictKinds.${item.indexStatus}${item.workTreeStatus}`
                                        ),
                                      })
                                    : item.statusCode === 'R'
                                      ? t('workbench.gitMovedFile')
                                      : undefined
                                  return (
                                    <div
                                      key={`${itemKey}:${item.statusCode}`}
                                      className={styles.commitFileRow}
                                      data-selectable={selectable}
                                      data-git-tone={getWorkbenchGitChangeItemTone(item)}
                                      data-git-status={item.statusCode}
                                      data-active={
                                        !!selectedItem &&
                                        getCommitPanelItemKey(selectedItem) === itemKey
                                      }
                                      data-selected={checked}
                                    >
                                      {selectable && (
                                        <button
                                          type="button"
                                          className={styles.commitFileCheckbox}
                                          data-checked={checked}
                                          aria-label={displayPath}
                                          onClick={() => toggleItem(item)}
                                        >
                                          {checked && <CheckIcon size={9} weight="bold" />}
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        className={styles.commitFileMain}
                                        onClick={() => {
                                          setSelectedChangeKey(itemKey)
                                          onOpenDiff(item)
                                        }}
                                      >
                                        <WorkbenchTreeEntryIcon
                                          path={item.path}
                                          fileName={item.fileName}
                                        />
                                        <span className={styles.commitFileName}>
                                          {item.fileName}
                                        </span>
                                        <span className={styles.commitFilePath}>{displayPath}</span>
                                      </button>
                                      <span
                                        className={styles.commitFileStatus}
                                        title={statusTitle}
                                        aria-label={statusTitle}
                                      >
                                        {conflicted ? '!' : item.statusCode}
                                      </span>
                                      {renderStageAction(item, itemKey)}
                                      {rollbackable ? (
                                        <button
                                          type="button"
                                          className={styles.commitFileRollbackButton}
                                          title={t('workbench.gitRollback')}
                                          aria-label={t('workbench.gitRollback')}
                                          disabled={!!pendingFileAction || hasUnsavedOpenTabs}
                                          onClick={() => requestRollback([item])}
                                        >
                                          {pendingFileAction === `discard:${itemKey}` ? (
                                            <SpinnerGapIcon size={12} className={styles.spinIcon} />
                                          ) : (
                                            <ClockCounterClockwiseIcon size={12} />
                                          )}
                                        </button>
                                      ) : (
                                        <span aria-hidden="true" />
                                      )}
                                      <button
                                        type="button"
                                        className={styles.commitFileLocateButton}
                                        title={t('workbench.openChangedFile')}
                                        onClick={() => void onOpenFile(item.path)}
                                      >
                                        <CrosshairIcon size={12} />
                                      </button>
                                    </div>
                                  )
                                }}
                              </WorkbenchCommitFileList>
                            )}
                            {groupIndex < groups.length - 1 && (
                              <span className={styles.commitGroupSpacer} aria-hidden="true" />
                            )}
                          </section>
                        )
                      })}
                    </div>
                  </div>
                </ScrollArea>
              )}
            </div>
            <form className={styles.commitForm} onSubmit={(event) => event.preventDefault()}>
              <Textarea
                className={styles.gitCommitInput}
                variant="ghost"
                size="sm"
                rows={6}
                value={commitMessage}
                placeholder={commitDraft || t('workbench.gitCommitPlaceholder')}
                disabled={!!busyAction}
                onChange={(event) => setCommitMessage(event.target.value)}
              />
              {commitMode === 'staged' && (
                <p className={styles.gitCommitHint}>
                  {t('workbench.gitCommitStagedHint', { count: commitItems.length })}
                </p>
              )}
              {hasUnsavedOpenTabs && (
                <p className={styles.gitCommitWarning}>
                  {t('workbench.gitUnsavedBlockedDescription')}
                </p>
              )}
              {!!conflictItems.length && (!commitItems.length || hasBlockedSelection) && (
                <p className={styles.gitCommitWarning}>
                  {t('workbench.gitCommitConflictsBlocked', { files: conflictNames })}
                </p>
              )}
              <div className={styles.gitCommitFooter}>
                <div className={styles.commitFooterLeft}>
                  <CommitIconButton
                    label={t('workbench.gitGenerateCommitMessage')}
                    disabled={!!busyAction || !commitItems.length || hasBlockedSelection}
                    onClick={() => void generateCommitMessage()}
                  >
                    {busyAction === 'generate' ? (
                      <SpinnerGapIcon size={14} className={styles.spinIcon} />
                    ) : (
                      <SparkleIcon size={15} />
                    )}
                  </CommitIconButton>
                  <CommitIconButton
                    label={t('workbench.gitStashChanges')}
                    disabled={
                      !!busyAction ||
                      pulling ||
                      !changeItems.length ||
                      !!conflictItems.length ||
                      hasUnsavedOpenTabs
                    }
                    onClick={requestStash}
                  >
                    {busyAction === 'stash' ? (
                      <SpinnerGapIcon size={14} className={styles.spinIcon} />
                    ) : (
                      <TrayArrowDownIcon size={15} />
                    )}
                  </CommitIconButton>
                </div>
                <div className={styles.commitButtonRow}>
                  <CommitIconButton
                    label={t('workbench.gitRollback')}
                    disabled={!rollbackTargets.length || !!pendingFileAction || hasUnsavedOpenTabs}
                    onClick={() => requestRollback(rollbackTargets)}
                  >
                    {pendingFileAction === 'discard:selected' ? (
                      <SpinnerGapIcon size={14} className={styles.spinIcon} />
                    ) : (
                      <ClockCounterClockwiseIcon size={15} />
                    )}
                  </CommitIconButton>
                  <CommitIconButton
                    label={t(
                      rebasing
                        ? 'workbench.gitCommitBlockedByRebase'
                        : commitMode === 'staged'
                          ? 'workbench.gitCommitStagedAction'
                          : 'workbench.gitCommitAction'
                    )}
                    disabled={
                      !!busyAction ||
                      pulling ||
                      rebasing ||
                      !commitItems.length ||
                      hasBlockedSelection ||
                      hasUnsavedOpenTabs
                    }
                    onClick={commitChanges}
                  >
                    {busyAction === 'commit' ? (
                      <SpinnerGapIcon size={14} className={styles.spinIcon} />
                    ) : (
                      <CheckIcon size={15} />
                    )}
                  </CommitIconButton>
                  {remoteAction.running ? (
                    <CommitIconButton
                      label={describeWorkbenchGitRemoteActionCancel(remoteAction.running, t)}
                      disabled={remoteAction.running.cancelling}
                      onClick={() => remoteAction.cancel()}
                    >
                      <SpinnerGapIcon size={15} className={styles.spinIcon} />
                    </CommitIconButton>
                  ) : (
                    <CommitIconButton
                      label={
                        detachedHead
                          ? t('workbench.gitDetachedHeadReason', { sha: detachedHead.shortSha })
                          : t('workbench.gitUpload')
                      }
                      disabled={!!busyAction || hasUnsavedOpenTabs || !pushStatus?.branch}
                      onClick={() => void pushChanges()}
                    >
                      <ArrowUpRightIcon size={15} />
                    </CommitIconButton>
                  )}
                </div>
              </div>
            </form>
          </>
        )}
      </section>
      <Dialog open={!!rollbackRequest} onOpenChange={(open) => !open && setRollbackRequest(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('workbench.gitRollbackConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {rollbackRequest?.length === 1
                ? t('workbench.gitDiscardConfirm', { path: rollbackRequest[0].path })
                : t('workbench.gitDiscardSelectedConfirm', {
                    count: rollbackRequest?.length ?? 0,
                  })}
            </DialogDescription>
          </DialogHeader>
          {!!rollbackRequest && rollbackRequest.length > 1 && (
            <ul className={styles.commitConfirmFileList}>
              {rollbackRequest.map((item) => (
                <li key={item.path} className={styles.commitConfirmFileRow}>
                  <span className={styles.commitConfirmFilePath}>
                    {getWorkbenchGitChangeDisplayPath(item)}
                  </span>
                  {isCommitPanelRollbackDeletion(item) && (
                    <span className={styles.commitConfirmDeletedTag}>
                      {t('workbench.gitDiscardDeletedTag')}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {rollbackKeepsStaged && (
            <p className={styles.commitConfirmNote}>{t('workbench.gitDiscardKeepsStaged')}</p>
          )}
          {!!rollbackDeletions.length && (
            <p className={styles.commitConfirmWarning}>
              {rollbackRequest?.length === 1
                ? t('workbench.gitDiscardDeletesUntrackedFile')
                : t('workbench.gitDiscardDeletesUntrackedFiles', {
                    count: rollbackDeletions.length,
                  })}
            </p>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRollbackRequest(null)}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="destructiveOutline"
              disabled={!rollbackRequest?.length || !!pendingFileAction}
              onClick={() => rollbackRequest && void rollbackItems(rollbackRequest)}
            >
              {t('workbench.gitRollbackConfirmAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={!!commitAllRequest} onOpenChange={(open) => !open && setCommitAllRequest(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('workbench.gitCommitAllConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {commitAllSummary?.untracked
                ? t('workbench.gitCommitAllConfirm', {
                    count: commitAllSummary.count,
                    untracked: commitAllSummary.untracked,
                  })
                : t('workbench.gitCommitAllTrackedConfirm', {
                    count: commitAllSummary?.count ?? 0,
                  })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setCommitAllRequest(null)}>
              {t('common.cancel')}
            </Button>
            <Button
              disabled={!commitAllRequest?.length || !!busyAction}
              onClick={() => commitAllRequest && void submitCommit(commitAllRequest)}
            >
              {t('workbench.gitCommitAll')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <WorkbenchGitStashDialog
        open={stashDialogOpen}
        trackedCount={stashCounts.tracked}
        untrackedCount={stashCounts.untracked}
        pending={busyAction === 'stash'}
        onOpenChange={setStashDialogOpen}
        onSubmit={(options) => void stashChanges(options)}
      />
    </>
  )
}

function CommitIconButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string
  disabled: boolean
  onClick: () => void
  children: ReactElement
}): ReactElement {
  return (
    <BubbleTooltip content={label} ariaLabel={label} delayDuration={80} sideOffset={6}>
      <span className={styles.commitTooltipTrigger}>
        <button
          type="button"
          className={styles.commitIconButton}
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
        >
          {children}
        </button>
      </span>
    </BubbleTooltip>
  )
}
