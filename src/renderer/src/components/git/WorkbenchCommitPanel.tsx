import { useWorkbenchConfirmation } from '@renderer/composition/WorkbenchConfirmationProvider'
import {
  type KeyboardEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react'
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
  buildCommitPanelGroups,
  type CommitPanelGroupId,
  deriveCommitPanelGitPaths,
  deriveRollbackTargetItems,
  getCommitPanelItemKey,
  isCommitPanelRollbackDeletion,
  resolveCommitPanelCommitMode,
  summarizeCommitPanelCommitAll,
} from '@renderer/models/git/commitPanel.model'
import {
  resolveWorkbenchGitSelectedRootPath,
  WorkbenchGitAllRootsId,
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
import { WorkbenchGitRootTabs } from './WorkbenchGitRootTabs'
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

const NoopSelectRoot = (_id: string): void => {}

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
    // 这三个只有多仓库界面才用得到：老调用方不传也不能崩。
    rootOptions = [],
    selectedRootId = null,
    onSelectRoot = NoopSelectRoot,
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
  /** 多仓库时各根自己的提交说明；没填的根用上面那条。 */
  const [rootMessages, setRootMessages] = useState<Record<string, string>>({})
  const [busyAction, setBusyAction] = useState<Nullable<'commit' | 'generate' | 'stash'>>(null)
  const [stashDialogOpen, setStashDialogOpen] = useState(false)
  // 这个项目正在跑的远端操作（这里的推送，或顶栏发起的拉取、同步）：跑着的时候推送按钮换成取消。
  const remoteAction = useWorkbenchGitRemoteAction(workspaceRoot)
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
  const detachedHead = status?.detachedHead ?? null
  /** 进行到一半的合并、变基、拣选或撤销：列表上方的提示条给出继续、跳过、放弃。 */
  const operation = summary?.operation ?? null
  const gitOperation = useWorkbenchGitOperation({
    workspaceRoot,
    summary,
    hasUnsavedOpenTabs,
    onRefresh,
  })
  /** 变基停在半路时提交会打乱它（主进程也会拒绝）：提交按钮禁用并写明原因，用提示条上的「继续」。 */
  const rebasing = operation?.kind === 'rebase'
  const commitMode = resolveCommitPanelCommitMode(changeItems)
  const selectable = commitMode === 'selection'
  const groupLabel = useCallback(
    (id: CommitPanelGroupId): string =>
      id === 'conflicted'
        ? t('workbench.commitGroupConflicted')
        : id === 'staged'
          ? t('workbench.gitGroupStaged')
          : id === 'changed'
            ? t('workbench.commitGroupChanged')
            : t('workbench.commitGroupUnversioned'),
    [t]
  )
  /**
   * 列表分组。“所有根”且项目下有多个仓库时先按根拆开（JetBrains 的变更列表就是这么排的），
   * 每组标题带上根目录名；选定了某个根或只有一个根时就是原来的分组。
   */
  /**
   * 列表分组：项目下有多个仓库时按仓库分节（一节一个仓库目录名），节内再分“已暂存 / 更改 /
   * 未跟踪 / 合并冲突”——和 JetBrains 的变更列表一样，先看到是哪个仓库的改动。
   * 只有一个仓库时就是普通分组，不多套一层。
   */
  const groups = useMemo(() => {
    const roots = summary?.roots ?? []
    const build = (items: WorkbenchGitChangeItem[], keyPrefix: string, labelPrefix: string) =>
      buildCommitPanelGroups(items).map((group) => ({
        key: `${keyPrefix}${group.id}`,
        id: group.id,
        label: labelPrefix ? `${labelPrefix} · ${groupLabel(group.id)}` : groupLabel(group.id),
        items: group.items,
      }))
    if (roots.length <= 1) return build(changeItems, '', '')
    // 空仓库也留一节：没有改动本身就是有用的信息。
    return roots.flatMap((root) => {
      const scoped = changeItems.filter((item) => item.path.startsWith(root.scope))
      const name = root.scope.replace(/\/$/u, '') || t('workbench.gitRootProjectRoot')
      return build(scoped, `${root.id}:`, name)
    })
  }, [changeItems, groupLabel, summary, t])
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
  const commitDraft = useMemo(
    () =>
      buildWorkbenchGitCommitDraft(
        commitMode === 'staged'
          ? stagedItems
          : selectedItems.length > 0
            ? selectedItems
            : changeItems,
        t
      ),
    [changeItems, commitMode, selectedItems, stagedItems, t]
  )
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
      if (roots.length > 1 && selectedRootId === WorkbenchGitAllRootsId) {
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
    if (!summary?.repository || !changeItems.length || busyAction) return
    // 暂存模式按暂存区里的文件生成；勾选模式按勾选的，一个都没勾时按全部。
    const paths = deriveCommitPanelGitPaths(selectedItems)
    try {
      setBusyAction('generate')
      const result = Result.unwrap(
        await workbenchHost.kernel.workspace.generateWorkspaceGitCommitMessage(
          workspaceRoot,
          locale,
          paths.length ? paths : undefined,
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
    if (!summary?.repository || !changeItems.length || busyAction || pulling) return
    if (rebasing || gitOperation.pending) return
    if (warnUnsavedOpenTabs()) return
    if (conflictItems.length) {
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
      setCommitAllRequest([...changeItems])
      return
    }
    void submitCommit(selectedItems)
  }

  /** `items` 为 null：提交暂存区。 */
  async function submitCommit(items: Nullable<WorkbenchGitChangeItem[]>): Promise<void> {
    if ((items && !items.length) || busyAction) return
    try {
      setCommitAllRequest(null)
      setBusyAction('commit')
      const message = commitMessage.trim() || undefined
      // 项目下并排多个仓库且停在“所有根”：每个根各提交一次（JetBrains 同款），
      // 路径先去掉根前缀再按根交给 git。
      const roots = summary?.roots ?? []
      if (items && roots.length > 1 && selectedRootId === WorkbenchGitAllRootsId) {
        const committed: { sha: string; files: number }[] = []
        const failed: string[] = []
        for (const root of roots) {
          const rootItems = items.filter((item) => item.path.startsWith(root.scope))
          if (rootItems.length === 0) continue
          // 每个根可以有自己的提交说明，没填的沿用共用那条。
          const rootMessage = rootMessages[root.id]?.trim() || message
          const rootPath = resolveWorkbenchGitSelectedRootPath(summary, root.id, workspaceRoot)
          const paths = rootItems.map((item) => item.path.slice(root.scope.length))
          try {
            const result = Result.unwrap(
              await workbenchHost.kernel.workspace.commitWorkspaceGitChanges(
                rootPath,
                locale,
                rootMessage,
                paths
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
        setRootMessages({})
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
    if (!summary?.repository || busyAction || remoteAction.running) return
    if (warnUnsavedOpenTabs()) return
    if (!(await confirm(tLatest.current('workbench.gitPushConfirm')))) return
    try {
      // 停在“所有根”且并排多个仓库：每个根各推一次，失败逐个报回来。
      const roots = summary?.roots ?? []
      if (roots.length > 1 && selectedRootId === WorkbenchGitAllRootsId) {
        const failures: string[] = []
        let pushed = 0
        for (const root of roots) {
          const rootPath = resolveWorkbenchGitSelectedRootPath(summary, root.id, workspaceRoot)
          try {
            await remoteAction.runAt(rootPath, 'upload', { privateKeyPath: gitSshKeyPath })
            pushed += 1
          } catch (rootError) {
            failures.push(`${root.scope.replace(/\/$/u, '')}: ${AppError.getMessage(rootError)}`)
          }
        }
        await onRefresh()
        if (failures.length > 0)
          reportWorkbenchGitRemoteActionFailure(new Error(failures.join('; ')), 'upload', {
            messageLatest,
            tLatest,
          })
        else if (pushed > 0)
          reportWorkbenchGitRemoteActionSuccess(
            { action: 'upload', branch: null },
            { messageLatest, tLatest }
          )
        return
      }
      const result = await remoteAction.run('upload', { privateKeyPath: gitSshKeyPath })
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
      if (roots.length > 1 && selectedRootId === WorkbenchGitAllRootsId) {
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
          await workbenchHost.kernel.workspace.stashWorkspaceGitChanges(workspaceRoot, options)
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

  /** 分组标题右边的操作：已暂存的全部取消暂存，更改、未跟踪的全部暂存；冲突逐个标记，没有。 */
  function renderGroupAction(
    groupId: CommitPanelGroupId,
    items: WorkbenchGitChangeItem[]
  ): ReactElement {
    if (groupId === 'conflicted') return <span aria-hidden="true" />
    const pendingKey = `${groupId === 'staged' ? 'unstage' : 'stage'}:group:${groupId}`
    const label = t(groupId === 'staged' ? 'workbench.gitUnstageAll' : 'workbench.gitStageAll')
    return (
      <button
        type="button"
        className={styles.commitGroupActionButton}
        title={label}
        aria-label={label}
        disabled={!!pendingFileAction || (groupId !== 'staged' && hasUnsavedOpenTabs)}
        onClick={() =>
          groupId === 'staged' ? unstageItems(items, pendingKey) : stageItems(items, pendingKey)
        }
      >
        {pendingFileAction === pendingKey ? (
          <SpinnerGapIcon size={12} className={styles.spinIcon} />
        ) : groupId === 'staged' ? (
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
                conflictCount={conflictItems.length}
                pending={gitOperation.pending}
                hasUnsavedOpenTabs={hasUnsavedOpenTabs}
                onAction={(action) => void gitOperation.run({ action })}
              />
            )}
            <WorkbenchGitRootTabs
              options={rootOptions}
              selectedId={selectedRootId}
              onSelect={onSelectRoot}
              rootLabel={t('workbench.gitRootProjectRoot')}
            />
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
                            <div
                              className={styles.commitGroupRow}
                              data-selectable={selectable}
                              data-group={group.id}
                            >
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
                              {renderGroupAction(group.id, group.items)}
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
            {(summary?.roots ?? []).length > 1 && selectedRootId === WorkbenchGitAllRootsId && (
              <div className={styles.gitRootMessages}>
                <p className={styles.gitRootMessagesHint}>{t('workbench.git.perRootMessages')}</p>
                {(summary?.roots ?? []).map((root) => (
                  <label key={root.id} className={styles.gitRootMessagesRow}>
                    <span className={styles.gitRootMessagesName}>
                      {root.scope.replace(/\/$/u, '') || t('workbench.git.multipleRoots')}
                    </span>
                    <input
                      className={styles.gitRootMessagesInput}
                      value={rootMessages[root.id] ?? ''}
                      placeholder={commitMessage}
                      disabled={!!busyAction}
                      onChange={(event) =>
                        setRootMessages((current) => ({
                          ...current,
                          [root.id]: event.target.value,
                        }))
                      }
                    />
                  </label>
                ))}
              </div>
            )}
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
                  {t('workbench.gitCommitStagedHint', { count: stagedItems.length })}
                </p>
              )}
              {hasUnsavedOpenTabs && (
                <p className={styles.gitCommitWarning}>
                  {t('workbench.gitUnsavedBlockedDescription')}
                </p>
              )}
              {!!conflictItems.length && (
                <p className={styles.gitCommitWarning}>
                  {t('workbench.gitCommitConflictsBlocked', { files: conflictNames })}
                </p>
              )}
              <div className={styles.gitCommitFooter}>
                <div className={styles.commitFooterLeft}>
                  <CommitIconButton
                    label={t('workbench.gitGenerateCommitMessage')}
                    disabled={!!busyAction || !changeItems.length}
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
                      !!gitOperation.pending ||
                      !changeItems.length ||
                      !!conflictItems.length ||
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
                      disabled={!!busyAction || hasUnsavedOpenTabs || !!detachedHead}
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
