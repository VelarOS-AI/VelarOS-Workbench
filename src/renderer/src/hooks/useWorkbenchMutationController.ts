import { useLayoutEffect, useRef, useState } from 'react'
import { workbenchHost } from '@renderer/host/WorkbenchHost'
import type { WorkbenchEntryMove } from '@renderer/models/editor/workbenchImportUpdates'
import {
  createWorkbenchLanguageServiceFiles,
  type WorkbenchLanguageServiceFileCreationResult,
} from '@renderer/models/editor/workbenchLanguageServiceFileChanges'
import {
  describeTreeMutationFailures,
  partitionDeleteResultsByUndo,
  resolveTreeActionBasePath,
  resolveTreeActionBasePathForEntry,
  resolveTreeCreateParentPath,
  runTreeMutationConcurrent,
  runTreeMutationPerEntry,
  selectDeleteUndoResultsToKeep,
  selectMovableTreeEntries,
  selectTreeEntriesToMove,
  type WorkbenchTreeMutationFailure,
  type WorkbenchUndoableDeleteResult,
} from '@renderer/models/files/workbenchTreeMutation'
import type { WorkbenchProject } from '@renderer/models/project/workbenchProjects'
import { getParentPath, ROOT_PATH } from '@renderer/models/shared/workbenchUtils'
import { useWorkbenchCommentStore } from '@renderer/models/workbenchCommentStore'
import type { PendingTreeAction } from '@renderer/types/workbenchTypes'

import { isEmpty, toNullable } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { Result } from '@velaros-ai/velaros/core/result'

import {
  type WorkbenchDeleteEntryResult,
  type WorkbenchDirectoryEntry,
  type WorkbenchLanguageServiceFileEdit,
  type WorkbenchLanguageServiceNewFile,
} from '@shared/contracts/workbench'

import { useStableWorkbenchMessageTranslate } from '../runtime/useStableWorkbenchMessaging'
import { useLatest } from '../support/genericHooks'

interface UseWorkbenchMutationControllerOptions {
  activeProject: Nullable<WorkbenchProject>
  selectedEntry: Nullable<WorkbenchDirectoryEntry>
  selectedEntryPath: Nullable<string>
  ensureNoUnsavedFilesInPath: (path: string) => boolean
  selectFile: (path: string) => Promise<void>
  moveOpenEntryPath: (
    previousPath: string,
    nextPath: string,
    modifiedAt?: LooseOptional<number>
  ) => void
  handleDeletedEntryPath: (path: string) => void
  setSelectedEntryPath: (path: Nullable<string>) => void
  refreshMutationParent: (parentPath: string) => Promise<void>
  pruneTreeCache: (path: string, removeEntry?: boolean) => void
  resetSearch: () => void
  onTreeChanged: () => void
  prepareReferenceUpdates: (
    projectRoot: string,
    moves: readonly WorkbenchEntryMove[],
    deletions: string[]
  ) => Promise<WorkbenchLanguageServiceFileEdit[]>
  onEntriesMoved: (
    projectRoot: string,
    moves: readonly WorkbenchEntryMove[],
    prepared: readonly WorkbenchLanguageServiceFileEdit[]
  ) => Promise<void> | void
  onEntriesDeleted: (
    projectRoot: string,
    paths: readonly string[],
    prepared: readonly WorkbenchLanguageServiceFileEdit[]
  ) => Promise<void>
}

interface WorkbenchDeleteUndoBatch {
  projectId: string
  projectRoot: string
  results: WorkbenchUndoableDeleteResult[]
}

interface WorkbenchDeleteConfirmation {
  projectId: string
  message: string
  resolve: (confirmed: boolean) => void
}

export interface WorkbenchTreeMutationProgress {
  kind: 'move' | 'delete'
  phase: 'preparing' | 'inspecting' | 'executing' | 'cancelling' | 'rolling-back'
  completed: number
  total: number
}

const NO_PENDING_DELETES: readonly string[] = []

export function useWorkbenchMutationController({
  activeProject,
  selectedEntry,
  selectedEntryPath,
  ensureNoUnsavedFilesInPath,
  selectFile,
  moveOpenEntryPath,
  handleDeletedEntryPath,
  setSelectedEntryPath,
  refreshMutationParent,
  pruneTreeCache,
  resetSearch,
  onTreeChanged,
  prepareReferenceUpdates,
  onEntriesMoved,
  onEntriesDeleted,
}: UseWorkbenchMutationControllerOptions) {
  const commentStore = useWorkbenchCommentStore()
  const { messageLatest, tLatest } = useStableWorkbenchMessageTranslate()
  const activeProjectRef = useLatest(activeProject)
  const handleDeletedEntryPathLatest = useLatest(handleDeletedEntryPath)
  const moveOpenEntryPathLatest = useLatest(moveOpenEntryPath)
  const onTreeChangedLatest = useLatest(onTreeChanged)
  const onEntriesMovedLatest = useLatest(onEntriesMoved)
  const onEntriesDeletedLatest = useLatest(onEntriesDeleted)
  const prepareReferenceUpdatesLatest = useLatest(prepareReferenceUpdates)
  const pruneTreeCacheLatest = useLatest(pruneTreeCache)
  const refreshMutationParentLatest = useLatest(refreshMutationParent)
  const resetSearchLatest = useLatest(resetSearch)
  const selectFileLatest = useLatest(selectFile)
  const setSelectedEntryPathLatest = useLatest(setSelectedEntryPath)
  const deleteUndoStackRef = useRef<WorkbenchDeleteUndoBatch[]>([])
  const treeMutationRef = useRef<{ projectId: string; cancelled: boolean } | null>(null)
  const deleteProjectScope = useRef<AbortController>(null)
  const deleteConfirmationRef = useRef<Nullable<WorkbenchDeleteConfirmation>>(null)
  const activeProjectId = activeProject?.id

  const [pendingTreeAction, setPendingTreeAction] = useState<Nullable<PendingTreeAction>>(null)
  const [treeActionName, setTreeActionName] = useState('')
  const [isMutatingTree, setIsMutatingTree] = useState(false)
  const [treeMutationProgress, setTreeMutationProgress] =
    useState<Nullable<WorkbenchTreeMutationProgress>>(null)
  const [pendingDelete, setPendingDelete] = useState<{
    projectId: string
    paths: readonly string[]
  } | null>(null)
  const [deleteConfirmation, setDeleteConfirmation] =
    useState<Nullable<WorkbenchDeleteConfirmation>>(null)

  useLayoutEffect(() => {
    const scope = new AbortController()
    deleteProjectScope.current = scope
    return () => {
      scope.abort()
      deleteProjectScope.current = null
      const pending = deleteConfirmationRef.current
      deleteConfirmationRef.current = null
      pending?.resolve(false)
    }
  }, [activeProjectId])

  function resolveDeleteConfirmation(confirmed: boolean): void {
    const pending = deleteConfirmationRef.current
    if (!pending) return

    deleteConfirmationRef.current = null
    pending.resolve(confirmed && activeProjectRef.current?.id === pending.projectId)
  }

  function cancelPendingDelete(): boolean {
    const operation = treeMutationRef.current
    if (!operation || operation.projectId !== activeProjectRef.current?.id) return false
    operation.cancelled = true
    const pending = pendingDelete
    if (pending && pending.projectId === operation.projectId)
      setTreeMutationProgress({
        kind: 'delete',
        phase: 'cancelling',
        completed: 0,
        total: pending.paths.length,
      })
    resolveDeleteConfirmation(false)
    return true
  }

  const cancelTreeMutation = cancelPendingDelete

  function resetTreeAction(): void {
    setPendingTreeAction(null)
    setTreeActionName('')
  }

  function pathInDirectory(parent: string, name: string): string {
    return parent === ROOT_PATH ? name : `${parent}/${name}`
  }

  /** 统一的树变更失败提示：被多处 IPC catch 复用。 */
  function notifyTreeMutationError(error: unknown): void {
    messageLatest.current.error({
      title: tLatest.current('workbench.treeMutationFailed'),
      description: AppError.from(error).message,
    })
  }

  function getTreeActionBasePathForEntry(entry: Nullable<WorkbenchDirectoryEntry>): string {
    return resolveTreeActionBasePathForEntry(
      entry,
      resolveTreeActionBasePath(selectedEntry, selectedEntryPath)
    )
  }

  function beginCreateEntry(
    type: WorkbenchDirectoryEntry['type'],
    baseEntry: Nullable<WorkbenchDirectoryEntry> = null
  ): void {
    setPendingTreeAction({
      kind: type === 'file' ? 'create-file' : 'create-directory',
      basePath: getTreeActionBasePathForEntry(baseEntry),
    })
    setTreeActionName(type === 'file' ? 'untitled.txt' : 'new-folder')
  }

  function beginRenameEntry(entry: Nullable<WorkbenchDirectoryEntry> = selectedEntry): void {
    if (!entry) return

    setPendingTreeAction({
      kind: 'rename',
      basePath: getParentPath(entry.path),
      entryPath: entry.path,
      entryType: entry.type,
    })
    setTreeActionName(entry.name)
  }

  function rememberDeletedEntries(
    project: WorkbenchProject,
    results: WorkbenchUndoableDeleteResult[]
  ): void {
    if (isEmpty(results)) return

    deleteUndoStackRef.current = [
      ...deleteUndoStackRef.current,
      {
        projectId: project.id,
        projectRoot: project.rootPath,
        results,
      },
    ].slice(-20)
  }

  /**
   * 多项操作里有没成的：只做了一项时照旧报那一项的原因；多项时报没成几项，
   * 并列出前几项的路径与原因。
   * 做成了的那些已经各自更新过了。
   */
  function notifyTreeMutationFailures(
    titleKey: string,
    failures: readonly WorkbenchTreeMutationFailure[],
    attemptedCount: number
  ): void {
    const first = failures[0]
    if (!first) return

    if (attemptedCount === 1) {
      messageLatest.current.error({
        title: tLatest.current('workbench.treeMutationFailed'),
        description: first.message,
      })
      return
    }

    messageLatest.current.error({
      title: tLatest.current(titleKey, { count: failures.length }),
      description: describeTreeMutationFailures(failures, tLatest.current),
    })
  }

  /** 没留私有副本的删除（太大）：不能在这里撤销，告诉用户到系统废纸篓里找回。 */
  function notifyTrashOnlyDeletes(results: readonly WorkbenchDeleteEntryResult[]): void {
    const first = results[0]
    if (!first) return

    messageLatest.current.info({
      title: tLatest.current('workbench.deleteMovedToTrashTitle'),
      description:
        results.length === 1
          ? tLatest.current('workbench.deleteMovedToTrashDescription', {
              name: first.deletedPath.split('/').at(-1) ?? first.deletedPath,
            })
          : tLatest.current('workbench.deleteManyMovedToTrashDescription', {
              count: results.length,
            }),
    })
  }

  function takeLatestDeleteUndoBatch(
    project: WorkbenchProject
  ): Nullable<WorkbenchDeleteUndoBatch> {
    const stack = deleteUndoStackRef.current
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      const batch = stack[index]
      if (!batch || batch.projectId !== project.id) continue

      deleteUndoStackRef.current = [...stack.slice(0, index), ...stack.slice(index + 1)]
      return batch
    }

    return null
  }

  /** 在指明的位置新建：`parentEntry` 为 null 就是工程根目录，不跟当前选中项走。 */
  async function createTreeEntry(
    type: WorkbenchDirectoryEntry['type'],
    parentEntry: Nullable<WorkbenchDirectoryEntry>,
    name: string
  ): Promise<Nullable<WorkbenchDirectoryEntry>> {
    if (!activeProject || isMutatingTree) return null

    const owningProject = activeProject
    const owningProjectId = owningProject.id

    const normalizedName = name.trim()
    if (!normalizedName) {
      messageLatest.current.warning({
        title: tLatest.current('workbench.entryNameRequired'),
      })
      return null
    }

    try {
      setIsMutatingTree(true)
      const result = Result.unwrap(
        await workbenchHost.kernel.project.createWorkbenchEntry({
          projectRoot: owningProject.rootPath,
          parentPath: resolveTreeCreateParentPath(parentEntry),
          name: normalizedName,
          type,
        })
      )

      if (activeProjectRef.current?.id !== owningProjectId) return null

      onTreeChangedLatest.current()
      await refreshMutationParentLatest.current(result.parentPath)
      setSelectedEntryPathLatest.current(result.entry.path)
      resetTreeAction()
      resetSearchLatest.current()
      messageLatest.current.success({
        title: tLatest.current('workbench.createSucceeded'),
      })
      return result.entry
    } catch (error) {
      if (activeProjectRef.current?.id !== owningProjectId) return null

      notifyTreeMutationError(error)
      return null
    } finally {
      setIsMutatingTree(false)
    }
  }

  /**
   * 语言服务要新建的文件（重构「移到新文件」）：经 createWorkbenchLanguageServiceFiles 建好，再刷新所在目录，
   * 它就和手动新建的一样出现在树里。不改树的选中项、不弹「创建成功」，由发起的动作统一报告。
   */
  async function createFilesWithContent(
    files: readonly WorkbenchLanguageServiceNewFile[]
  ): Promise<Pick<WorkbenchLanguageServiceFileCreationResult, 'createdPaths' | 'failures'>> {
    const owningProject = activeProjectRef.current
    if (!owningProject || isEmpty(files)) return { createdPaths: [], failures: [] }

    const projectRoot = owningProject.rootPath
    const { createdPaths, parentPaths, failures } = await createWorkbenchLanguageServiceFiles(
      files,
      {
        createEntry: (request) =>
          workbenchHost.kernel.project.createWorkbenchEntry({ projectRoot, ...request }),
        saveFile: (request) =>
          workbenchHost.kernel.project.saveWorkbenchFile({ projectRoot, ...request }),
      }
    )
    if (activeProjectRef.current?.id === owningProject.id && !isEmpty(parentPaths)) {
      onTreeChangedLatest.current()
      await Promise.all(
        parentPaths.map((parentPath) => refreshMutationParentLatest.current(parentPath))
      )
    }
    return { createdPaths, failures }
  }

  async function renameTreeEntry(
    entry: WorkbenchDirectoryEntry,
    name: string
  ): Promise<Nullable<WorkbenchDirectoryEntry>> {
    if (!activeProject || isMutatingTree || entry.path === ROOT_PATH) return null

    const owningProject = activeProject
    const owningProjectId = owningProject.id

    const normalizedName = name.trim()
    if (!normalizedName) {
      messageLatest.current.warning({
        title: tLatest.current('workbench.entryNameRequired'),
      })
      return null
    }

    if (normalizedName === entry.name) return entry

    if (!ensureNoUnsavedFilesInPath(entry.path)) return null

    try {
      setIsMutatingTree(true)
      const prepared = await prepareReferenceUpdatesLatest.current(
        owningProject.rootPath,
        entry.symlink
          ? []
          : [
              {
                previousPath: entry.path,
                path: pathInDirectory(getParentPath(entry.path), normalizedName),
                type: entry.type,
              },
            ],
        []
      )
      if (
        activeProjectRef.current?.id !== owningProjectId ||
        !ensureNoUnsavedFilesInPath(entry.path)
      )
        return null
      const result = Result.unwrap(
        await workbenchHost.kernel.project.renameWorkbenchEntry({
          projectRoot: owningProject.rootPath,
          path: entry.path,
          newName: normalizedName,
        })
      )

      if (activeProjectRef.current?.id !== owningProjectId) return null

      onTreeChangedLatest.current()
      await refreshMutationParentLatest.current(result.parentPath)
      setSelectedEntryPathLatest.current(result.entry.path)
      resetTreeAction()
      resetSearchLatest.current()

      if (entry.type === 'directory') {
        pruneTreeCacheLatest.current(entry.path)
      }

      moveOpenEntryPathLatest.current(entry.path, result.entry.path, result.entry.modifiedAt)
      commentStore.renamePath(owningProject.rootPath, entry.path, result.entry.path)
      messageLatest.current.success({
        title: tLatest.current('workbench.renameSucceeded'),
      })
      if (!entry.symlink)
        await onEntriesMovedLatest.current(
          owningProject.rootPath,
          [{ previousPath: entry.path, path: result.entry.path, type: result.entry.type }],
          prepared
        )
      return result.entry
    } catch (error) {
      if (activeProjectRef.current?.id !== owningProjectId) return null

      notifyTreeMutationError(error)
      return null
    } finally {
      setIsMutatingTree(false)
    }
  }

  /**
   * 把这些项复制到 `parentEntry` 里（null 是项目根）；复制到原来的目录就是「创建副本」，重名时主进程自动取
   * 「名字 copy」。一项一项地复制，某一项没成不挡住其余的。复制的是磁盘上的内容。
   */
  async function copyTreeEntries(
    entries: WorkbenchDirectoryEntry[],
    parentEntry: Nullable<WorkbenchDirectoryEntry>
  ): Promise<void> {
    if (!activeProject || isMutatingTree || isEmpty(entries)) return

    const owningProject = activeProject
    const owningProjectId = owningProject.id
    const targetParentPath = parentEntry?.path ?? ROOT_PATH

    try {
      setIsMutatingTree(true)
      const { succeeded, failed } = await runTreeMutationPerEntry(
        entries,
        (entry) => entry.path,
        async (entry) =>
          Result.unwrap(
            await workbenchHost.kernel.project.copyWorkbenchEntry({
              projectRoot: owningProject.rootPath,
              path: entry.path,
              parentPath: targetParentPath,
            })
          )
      )

      if (activeProjectRef.current?.id !== owningProjectId) return

      if (!isEmpty(succeeded)) {
        onTreeChangedLatest.current()
        await refreshMutationParentLatest.current(
          succeeded.at(-1)?.result.parentPath ?? targetParentPath
        )
        setSelectedEntryPathLatest.current(toNullable(succeeded.at(-1)?.result.entry.path))
        resetTreeAction()
        resetSearchLatest.current()
      }

      if (isEmpty(failed)) {
        messageLatest.current.success({
          title: tLatest.current('workbench.copySucceeded'),
        })
        return
      }
      notifyTreeMutationFailures(
        'workbench.copyFailedEntries',
        failed.map(({ failure }) => failure),
        entries.length
      )
    } catch (error) {
      if (activeProjectRef.current?.id !== owningProjectId) return

      notifyTreeMutationError(error)
    } finally {
      setIsMutatingTree(false)
    }
  }

  async function moveTreeEntries(
    entries: WorkbenchDirectoryEntry[],
    parentEntry: Nullable<WorkbenchDirectoryEntry>
  ): Promise<void> {
    if (!activeProject || isMutatingTree) return

    const owningProject = activeProject
    const owningProjectId = owningProject.id

    const targetParentPath = parentEntry?.path ?? ROOT_PATH
    const movableEntries = selectTreeEntriesToMove(entries, targetParentPath)
    if (isEmpty(movableEntries)) return

    for (const entry of movableEntries) {
      if (!ensureNoUnsavedFilesInPath(entry.path)) return
    }

    const operation = { projectId: owningProjectId, cancelled: false }
    treeMutationRef.current = operation
    try {
      setIsMutatingTree(true)
      setTreeMutationProgress({
        kind: 'move',
        phase: 'preparing',
        completed: 0,
        total: movableEntries.length,
      })
      const prepared = await prepareReferenceUpdatesLatest.current(
        owningProject.rootPath,
        movableEntries
          .filter((entry) => !entry.symlink)
          .map((entry) => ({
            previousPath: entry.path,
            path: pathInDirectory(targetParentPath, entry.name),
            type: entry.type,
          })),
        []
      )
      if (
        operation.cancelled ||
        activeProjectRef.current?.id !== owningProjectId ||
        !movableEntries.every((entry) => ensureNoUnsavedFilesInPath(entry.path))
      )
        return
      // 一项一项地挪：某一项没成（重名之类）不挡住其余的，挪成了的都要跟着换标签与评论的路径。
      const { succeeded, failed } = await runTreeMutationPerEntry(
        movableEntries,
        (entry) => entry.path,
        async (entry) =>
          Result.unwrap(
            await workbenchHost.kernel.project.moveWorkbenchEntry({
              projectRoot: owningProject.rootPath,
              path: entry.path,
              parentPath: targetParentPath,
              name: entry.name,
            })
          ),
        {
          shouldStop: () => operation.cancelled,
          onProgress: (completed, total) =>
            setTreeMutationProgress({
              kind: 'move',
              phase: 'executing',
              completed,
              total,
            }),
        }
      )

      if (activeProjectRef.current?.id !== owningProjectId) return

      if (!isEmpty(succeeded)) {
        onTreeChangedLatest.current()
        const parentsToRefresh = new Set<string>()
        for (const { item: source, result } of succeeded) {
          parentsToRefresh.add(result.previousParentPath)
          parentsToRefresh.add(result.parentPath)
          if (source.type === 'directory') {
            pruneTreeCacheLatest.current(result.previousPath)
          }
          moveOpenEntryPathLatest.current(
            result.previousPath,
            result.entry.path,
            result.entry.modifiedAt
          )
          commentStore.renamePath(owningProject.rootPath, result.previousPath, result.entry.path)
        }
        await Promise.all(
          [...parentsToRefresh].map((parentPath) => refreshMutationParentLatest.current(parentPath))
        )
        setSelectedEntryPathLatest.current(toNullable(succeeded.at(-1)?.result.entry.path))
        resetTreeAction()
        resetSearchLatest.current()
        if (activeProjectRef.current?.id !== owningProjectId) return
        if (!operation.cancelled)
          await onEntriesMovedLatest.current(
            owningProject.rootPath,
            succeeded
              .filter(({ item }) => !item.symlink)
              .map(({ result }) => ({
                previousPath: result.previousPath,
                path: result.entry.path,
                type: result.entry.type,
              })),
            isEmpty(failed) ? prepared : []
          )
      }

      if (operation.cancelled) return
      if (isEmpty(failed)) {
        messageLatest.current.success({
          title: tLatest.current('workbench.moveSucceeded'),
        })
        return
      }
      notifyTreeMutationFailures(
        'workbench.moveFailedEntries',
        failed.map(({ failure }) => failure),
        movableEntries.length
      )
    } catch (error) {
      if (activeProjectRef.current?.id !== owningProjectId) return

      notifyTreeMutationError(error)
    } finally {
      setTreeMutationProgress(null)
      treeMutationRef.current = null
      setIsMutatingTree(false)
    }
  }

  async function deleteTreeEntries(entries: WorkbenchDirectoryEntry[]): Promise<void> {
    const signal = deleteProjectScope.current?.signal
    if (!activeProject || !signal || isMutatingTree || treeMutationRef.current) return

    const owningProject = activeProject
    const owningProjectId = owningProject.id

    const deletableEntries = selectMovableTreeEntries(entries)
    if (isEmpty(deletableEntries)) return

    for (const entry of deletableEntries) {
      if (!ensureNoUnsavedFilesInPath(entry.path)) return
    }

    const operation = { projectId: owningProjectId, cancelled: false }
    treeMutationRef.current = operation
    try {
      setIsMutatingTree(true)
      setTreeMutationProgress({
        kind: 'delete',
        phase: 'inspecting',
        completed: 0,
        total: deletableEntries.length,
      })
      setPendingDelete({
        projectId: owningProjectId,
        paths: deletableEntries.map(({ path }) => path),
      })
      // 先逐项看一眼要不要确认：看不了的（已经被别处删掉之类）记下来最后报，不挡住其余的。
      const inspected = await runTreeMutationConcurrent(
        deletableEntries,
        (entry) => entry.path,
        async (entry) =>
          Result.unwrap(
            await workbenchHost.kernel.project.inspectWorkbenchDeleteEntry({
              projectRoot: owningProject.rootPath,
              path: entry.path,
            })
          ),
        {
          concurrency: 6,
          shouldStop: () => operation.cancelled,
          onProgress: (completed, total) =>
            setTreeMutationProgress({
              kind: 'delete',
              phase: operation.cancelled ? 'cancelling' : 'inspecting',
              completed,
              total,
            }),
        }
      )
      if (operation.cancelled || signal.aborted || activeProjectRef.current?.id !== owningProjectId)
        return

      const failures = inspected.failed.map(({ failure }) => failure)
      const deletePreviews = inspected.succeeded.map(({ item, result }) => ({
        entry: item,
        preview: result,
      }))
      if (inspected.failed.length > 0)
        setPendingDelete({
          projectId: owningProjectId,
          paths: deletePreviews.map(({ entry }) => entry.path),
        })
      if (isEmpty(deletePreviews)) {
        notifyTreeMutationFailures(
          'workbench.deleteFailedEntries',
          failures,
          deletableEntries.length
        )
        return
      }

      const confirmationEntries = deletePreviews.filter(
        ({ preview }) => preview.requiresConfirmation
      )
      if (!isEmpty(confirmationEntries)) {
        const confirmationMessage =
          deletePreviews.length === 1
            ? tLatest.current(
                confirmationEntries[0]!.preview.type === 'directory'
                  ? 'workbench.deleteDirectoryConfirm'
                  : 'workbench.deleteConfirm',
                { name: confirmationEntries[0]!.entry.name }
              )
            : tLatest.current('workbench.deleteManyConfirm', {
                count: deletePreviews.length,
              })
        const { promise, resolve } = Promise.withResolvers<boolean>()
        const confirmation = { projectId: owningProjectId, message: confirmationMessage, resolve }
        deleteConfirmationRef.current = confirmation
        setDeleteConfirmation(confirmation)
        const confirmed = await promise
        setDeleteConfirmation((current) => (current === confirmation ? null : current))
        if (
          !confirmed ||
          !deletePreviews.every(({ entry }) => ensureNoUnsavedFilesInPath(entry.path))
        )
          return
      }

      if (operation.cancelled || signal.aborted || activeProjectRef.current?.id !== owningProjectId)
        return

      const prepared = await prepareReferenceUpdatesLatest.current(
        owningProject.rootPath,
        [],
        deletePreviews
          .filter(({ entry, preview }) => !entry.symlink && preview.requiresConfirmation)
          .map(({ entry }) => entry.path)
      )
      if (
        operation.cancelled ||
        signal.aborted ||
        !deletePreviews.every(({ entry }) => ensureNoUnsavedFilesInPath(entry.path))
      )
        return
      setTreeMutationProgress({
        kind: 'delete',
        phase: 'executing',
        completed: 0,
        total: deletePreviews.length,
      })
      // 受控并发地移到废纸篓：某一项没成不挡住其余的；移走了的进撤销栈，标签按回执时的草稿处理。
      const deleted = await runTreeMutationConcurrent(
        deletePreviews,
        ({ entry }) => entry.path,
        async ({ entry, preview }) => {
          if (operation.cancelled || signal.aborted) return null
          const result = Result.unwrap(
            await workbenchHost.kernel.project.deleteWorkbenchEntry({
              projectRoot: owningProject.rootPath,
              path: entry.path,
              recursive: preview.type === 'directory' && preview.requiresConfirmation,
            })
          )
          if (
            activeProjectRef.current?.id === owningProjectId &&
            !(operation.cancelled && result.restoreId)
          ) {
            pruneTreeCacheLatest.current(result.deletedPath, true)
            handleDeletedEntryPathLatest.current(result.deletedPath)
            commentStore.removeUnderPath(owningProject.rootPath, result.deletedPath)
          }
          return result
        },
        {
          concurrency: 4,
          shouldStop: () => operation.cancelled,
          onProgress: (completed, total) =>
            setTreeMutationProgress({
              kind: 'delete',
              phase: operation.cancelled ? 'cancelling' : 'executing',
              completed,
              total,
            }),
        }
      )
      failures.push(...deleted.failed.map(({ failure }) => failure))
      const deletedResults = deleted.succeeded.flatMap(({ result }) => (result ? [result] : []))
      // 移走了的都记进撤销栈：不管有没有别的没成、项目有没有切走（撤销栈按项目记）。
      const { undoable, trashOnly } = partitionDeleteResultsByUndo(deletedResults)
      if (
        operation.cancelled &&
        undoable.length > 0 &&
        activeProjectRef.current?.id === owningProjectId
      ) {
        setTreeMutationProgress({
          kind: 'delete',
          phase: 'rolling-back',
          completed: 0,
          total: undoable.length,
        })
        await restoreDeletedBatch(
          owningProject,
          {
            projectId: owningProjectId,
            projectRoot: owningProject.rootPath,
            results: undoable,
          },
          operation
        )
      } else {
        rememberDeletedEntries(owningProject, undoable)
      }

      if (activeProjectRef.current?.id !== owningProjectId) return

      if (!isEmpty(deletedResults)) {
        onTreeChangedLatest.current()
        setSelectedEntryPathLatest.current(null)
        resetTreeAction()
        resetSearchLatest.current()
        const parentsToRefresh = new Set(deletedResults.map(({ parentPath }) => parentPath))
        void Promise.all(
          [...parentsToRefresh].map((parentPath) => refreshMutationParentLatest.current(parentPath))
        )
      }
      notifyTrashOnlyDeletes(trashOnly)
      notifyTreeMutationFailures('workbench.deleteFailedEntries', failures, deletableEntries.length)
      if (!operation.cancelled && !signal.aborted && isEmpty(deleted.failed) && !isEmpty(prepared))
        await onEntriesDeletedLatest.current(
          owningProject.rootPath,
          deletedResults.map(({ deletedPath }) => deletedPath),
          prepared
        )
    } catch (error) {
      if (activeProjectRef.current?.id !== owningProjectId) return

      notifyTreeMutationError(error)
    } finally {
      setPendingDelete(null)
      treeMutationRef.current = null
      setTreeMutationProgress(null)
      setIsMutatingTree(false)
    }
  }

  async function submitTreeAction(): Promise<void> {
    if (!activeProject || !pendingTreeAction || isMutatingTree) return

    const name = treeActionName.trim()
    if (!name) {
      messageLatest.current.warning({
        title: tLatest.current('workbench.entryNameRequired'),
      })
      return
    }

    if (
      pendingTreeAction.kind === 'rename' &&
      pendingTreeAction.entryPath &&
      !ensureNoUnsavedFilesInPath(pendingTreeAction.entryPath)
    )
      return

    const owningProject = activeProject
    const owningProjectId = owningProject.id
    const actionSnapshot = pendingTreeAction

    try {
      setIsMutatingTree(true)
      const previousPath = actionSnapshot.kind === 'rename' ? actionSnapshot.entryPath : undefined
      const prepared =
        previousPath && actionSnapshot.entryType
          ? await prepareReferenceUpdatesLatest.current(
              owningProject.rootPath,
              [
                {
                  previousPath,
                  path: pathInDirectory(actionSnapshot.basePath, name),
                  type: actionSnapshot.entryType,
                },
              ],
              []
            )
          : []
      if (
        activeProjectRef.current?.id !== owningProjectId ||
        (previousPath && !ensureNoUnsavedFilesInPath(previousPath))
      )
        return
      const result =
        actionSnapshot.kind === 'rename'
          ? Result.unwrap(
              await workbenchHost.kernel.project.renameWorkbenchEntry({
                projectRoot: owningProject.rootPath,
                path: actionSnapshot.entryPath ?? '',
                newName: name,
              })
            )
          : Result.unwrap(
              await workbenchHost.kernel.project.createWorkbenchEntry({
                projectRoot: owningProject.rootPath,
                parentPath: actionSnapshot.basePath,
                name,
                type: actionSnapshot.kind === 'create-file' ? 'file' : 'directory',
              })
            )

      if (activeProjectRef.current?.id !== owningProjectId) return

      onTreeChangedLatest.current()
      await refreshMutationParentLatest.current(result.parentPath)
      setSelectedEntryPathLatest.current(result.entry.path)
      resetTreeAction()
      resetSearchLatest.current()

      if (actionSnapshot.kind === 'create-file') {
        await selectFileLatest.current(result.entry.path)
      } else if (actionSnapshot.kind === 'rename') {
        const previousPath = actionSnapshot.entryPath
        if (previousPath && actionSnapshot.entryType === 'directory') {
          pruneTreeCacheLatest.current(previousPath)
        }

        if (previousPath) {
          moveOpenEntryPathLatest.current(previousPath, result.entry.path, result.entry.modifiedAt)
          commentStore.renamePath(owningProject.rootPath, previousPath, result.entry.path)
          await onEntriesMovedLatest.current(
            owningProject.rootPath,
            [{ previousPath, path: result.entry.path, type: result.entry.type }],
            prepared
          )
        }
      }

      messageLatest.current.success({
        title:
          actionSnapshot.kind === 'rename'
            ? tLatest.current('workbench.renameSucceeded')
            : tLatest.current('workbench.createSucceeded'),
      })
    } catch (error) {
      if (activeProjectRef.current?.id !== owningProjectId) return

      notifyTreeMutationError(error)
    } finally {
      setIsMutatingTree(false)
    }
  }

  async function deleteSelectedEntry(
    entry: Nullable<WorkbenchDirectoryEntry> = selectedEntry
  ): Promise<void> {
    if (!entry) return

    await deleteTreeEntries([entry])
  }

  async function undoLastDeletedEntries(): Promise<void> {
    if (cancelPendingDelete()) return
    const owningProject = activeProjectRef.current
    if (!owningProject || isMutatingTree) return

    const batch = takeLatestDeleteUndoBatch(owningProject)
    if (!batch) return

    await restoreDeletedBatch(owningProject, batch)
  }

  async function restoreDeletedBatch(
    owningProject: WorkbenchProject,
    batch: WorkbenchDeleteUndoBatch,
    mutationOperation?: { projectId: string; cancelled: boolean }
  ): Promise<void> {
    const ownsMutationState = !mutationOperation
    const operation = mutationOperation ?? { projectId: owningProject.id, cancelled: false }
    if (ownsMutationState) treeMutationRef.current = operation
    try {
      setIsMutatingTree(true)
      if (mutationOperation)
        setTreeMutationProgress({
          kind: 'delete',
          phase: 'rolling-back',
          completed: 0,
          total: batch.results.length,
        })
      // 倒着一项一项放回：某一项放不回（原处又有了同名的东西之类）不挡住其余的。放不回而记录还在的
      // 重新放回撤销栈，挪开冲突之后还能再撤销。
      const { succeeded, failed } = await runTreeMutationConcurrent(
        [...batch.results].reverse(),
        (result) => result.deletedPath,
        async (result) =>
          Result.unwrap(
            await workbenchHost.kernel.project.restoreDeletedWorkbenchEntry({
              projectRoot: batch.projectRoot,
              restoreId: result.restoreId,
            })
          ),
        {
          concurrency: 4,
          onProgress: mutationOperation
            ? (completed, total) =>
                setTreeMutationProgress({
                  kind: 'delete',
                  phase: 'rolling-back',
                  completed,
                  total,
                })
            : undefined,
        }
      )
      rememberDeletedEntries(owningProject, selectDeleteUndoResultsToKeep(batch.results, failed))

      if (activeProjectRef.current?.id !== owningProject.id) return

      if (!isEmpty(succeeded)) {
        onTreeChangedLatest.current()
        const parentsToRefresh = new Set(succeeded.map(({ result }) => result.parentPath))
        await Promise.all(
          [...parentsToRefresh].map((parentPath) => refreshMutationParentLatest.current(parentPath))
        )
        setSelectedEntryPathLatest.current(toNullable(succeeded.at(-1)?.result.entry.path))
        resetTreeAction()
        resetSearchLatest.current()
      }
      notifyTreeMutationFailures(
        'workbench.undoDeleteFailedEntries',
        failed.map(({ failure }) => failure),
        batch.results.length
      )
    } catch (error) {
      if (activeProjectRef.current?.id !== owningProject.id) return

      notifyTreeMutationError(error)
    } finally {
      if (ownsMutationState) {
        treeMutationRef.current = null
        setTreeMutationProgress(null)
      }
      setIsMutatingTree(false)
    }
  }

  return {
    pendingTreeAction,
    treeActionName,
    isMutatingTree,
    treeMutationProgress,
    setTreeActionName,
    beginCreateEntry,
    beginRenameEntry,
    createTreeEntry,
    createFilesWithContent,
    renameTreeEntry,
    moveTreeEntries,
    copyTreeEntries,
    deleteTreeEntries,
    cancelPendingDelete,
    cancelTreeMutation,
    pendingDeletePaths:
      pendingDelete?.projectId === activeProjectId
        ? (pendingDelete?.paths ?? NO_PENDING_DELETES)
        : NO_PENDING_DELETES,
    deleteConfirmationMessage:
      deleteConfirmation && deleteConfirmation.projectId === activeProjectId
        ? deleteConfirmation.message
        : null,
    resolveDeleteConfirmation,
    resetTreeAction,
    submitTreeAction,
    deleteSelectedEntry,
    undoLastDeletedEntries,
  }
}
