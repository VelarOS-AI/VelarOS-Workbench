import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { WorkbenchLanguageServiceWorkspaceEditRequest } from '@renderer/models/editor/workbenchCodeActions'
import {
  findWorkbenchEditorGroupIndex,
  getWorkbenchEditorFocusedPath,
} from '@renderer/models/editor/workbenchEditorGroups'
import {
  createWorkbenchImportUpdater,
  type WorkbenchEntryMove,
  type WorkbenchImportUpdater,
} from '@renderer/models/editor/workbenchImportUpdates'
import { buildWorkbenchLanguageServiceEditReport } from '@renderer/models/editor/workbenchLanguageServiceEditReport'
import { getWorkbenchLanguageServiceFileRenameEdits } from '@renderer/models/editor/workbenchLanguageServiceIpc'
import {
  buildWorkbenchProjectContextFiles,
  buildWorkbenchProjectContextIndex,
} from '@renderer/models/project/workbenchProjectContextIndex'
import type { WorkbenchProject } from '@renderer/models/project/workbenchProjects'
import {
  moveWorkbenchProjectSession,
  readWorkbenchProjectSession,
  restoreWorkbenchProjectSession,
  saveWorkbenchProjectSessionSnapshot,
  type WorkbenchProjectSessionSnapshot,
} from '@renderer/models/project/workbenchProjectSessionModel'
import {
  readWorkbenchPreferences,
  updateWorkbenchPreferences,
} from '@renderer/models/workbenchPreferences'

import { isEmpty, Log } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'

import {
  type WorkbenchDirectoryEntry,
  type WorkbenchLanguageServiceFileEdit,
} from '@shared/contracts/workbench'

import type { EditorNavigationRequest } from '../components/editor/CodeInsightPanel'
import { useStableWorkbenchMessageTranslate } from '../runtime/useStableWorkbenchMessaging'
import { useLatest, useMemoizedFn } from '../support/genericHooks'

import { useWorkbenchCommandController } from './useWorkbenchCommandController'
import {
  useWorkbenchEditorController,
  type WorkbenchFileOpenOptions,
} from './useWorkbenchEditorController'
import { useWorkbenchLanguageServiceInsights } from './useWorkbenchLanguageServiceInsights'
import { useWorkbenchMutationController } from './useWorkbenchMutationController'
import { useWorkbenchProjectIndexController } from './useWorkbenchProjectIndexController'
import { useWorkbenchPythonToolchainRevision } from './useWorkbenchProjectRunSettings'
import { useWorkbenchSearchController } from './useWorkbenchSearchController'
import { useWorkbenchTreeController } from './useWorkbenchTreeController'

interface UseWorkbenchControllerOptions {
  project: WorkbenchProject
  sessionKey: Nullable<string>
  legacyContainerSessionKey?: Nullable<string>
  /** 是否允许跳转到定义、问题等导航操作使用预览标签。 */
  previewTabsEnabled?: boolean
  sessionCursorByPathRef: React.MutableRefObject<Record<string, { line: number; column: number }>>
  /** 打开着的文件（或它所在的目录）被改名 / 移动：跟着文件走的状态（如 AI 选区）换到新路径。 */
  onOpenEntryPathMoved?: (projectRoot: string, previousPath: string, nextPath: string) => void
}

export type WorkbenchSelectFileOptions = WorkbenchFileOpenOptions

const log = Log.tag('workbench-controller')

const referenceUpdatePreference = {
  move: 'editorUpdateReferencesOnMove',
  delete: 'editorUpdateReferencesOnDelete',
} as const

interface ReferenceConfirmation {
  count: number
  operation: keyof typeof referenceUpdatePreference
  resolve: (apply: boolean) => void
}

export function useWorkbenchController(options: UseWorkbenchControllerOptions) {
  const { messageLatest, tLatest } = useStableWorkbenchMessageTranslate()
  const [pendingSessionNavigation, setPendingSessionNavigation] =
    useState<Nullable<EditorNavigationRequest>>(null)
  const { project, sessionKey, legacyContainerSessionKey, sessionCursorByPathRef } = options
  const sessionNavigationIdRef = useRef(0)
  const [openedSessionKey, setOpenedSessionKey] = useState<Nullable<string>>(null)
  const openedSessionKeyRef = useRef<Nullable<string>>(null)
  const didStartSessionRestore = useRef(false)
  const initialDirectoryLoad = useRef<Promise<boolean> | null>(null)
  const [initialDirectoryFinished, setInitialDirectoryFinished] = useState(false)
  const [sessionRestore, setSessionRestore] = useState<
    | 'restoring'
    | {
        completed: number
        total: number
      }
    | null
  >(null)
  const checkoutSnapshot =
    useRef<Nullable<{ key: string; snapshot: WorkbenchProjectSessionSnapshot }>>(null)

  const tree = useWorkbenchTreeController({ activeProject: project })
  const loadRootDirectory = tree.loadRootDirectory
  useEffect(() => {
    const controller = new AbortController()
    const load = loadRootDirectory(project, controller.signal).catch((error: unknown) => {
      log.debug('读取工程根目录失败', { error })
      return false
    })
    initialDirectoryLoad.current = load
    void load.finally(() => {
      if (!controller.signal.aborted) setInitialDirectoryFinished(true)
    })
    return () => controller.abort()
  }, [loadRootDirectory, project])

  const search = useWorkbenchSearchController({ activeProject: project })
  const command = useWorkbenchCommandController({
    activeProject: project,
    rootEntries: tree.rootEntries,
    directories: tree.childrenByPath,
  })
  const commandState = command.state
  const commandActions = command.actions
  const projectIndex = useWorkbenchProjectIndexController({
    activeProject: project,
    enabled: openedSessionKey !== null,
  })
  const editor = useWorkbenchEditorController({
    activeProject: project,
    previewTabsEnabled: options.previewTabsEnabled,
    onFileMetadataSaved: tree.refreshTreeFileMetadata,
    onFileSaved: () => {
      commandActions.command.markValidationStale()
      void projectIndex.refreshProjectIndex()
    },
    onExternalFilesChanged: () => {
      commandActions.command.markValidationStale()
      if (openedSessionKeyRef.current && !checkoutSnapshot.current) {
        void tree.refreshLoadedDirectories()
        void projectIndex.refreshProjectIndex()
      }
    },
  })

  /** 打开文件并切过去；返回标签的路径（规范化后的），没打开返回 null。 */
  const selectFile = useMemoizedFn(
    (path: string, options: WorkbenchSelectFileOptions = {}): Promise<Nullable<string>> =>
      editor.selectFile(path, options)
  )

  // 会话恢复分别还原编辑器和树的选择。关闭标签后沿用的已打开文件也不改变树的位置。
  const editorLayout = editor.editorLayout
  const previousEditorRef = useRef({ openedSessionKey, editorLayout })
  useEffect(() => {
    const previous = previousEditorRef.current
    previousEditorRef.current = { openedSessionKey, editorLayout }
    if (!openedSessionKey || previous.openedSessionKey !== openedSessionKey) return

    const path = getWorkbenchEditorFocusedPath(editorLayout)
    const previousPath = getWorkbenchEditorFocusedPath(previous.editorLayout)
    if (!path || path === previousPath) return
    if (
      previousPath &&
      findWorkbenchEditorGroupIndex(editorLayout, previousPath) < 0 &&
      findWorkbenchEditorGroupIndex(previous.editorLayout, path) >= 0
    )
      return

    void tree.revealEntryPath(path, { quiet: true })
  }, [editorLayout, openedSessionKey, tree.revealEntryPath])

  const moveOpenEntryPath = useMemoizedFn(
    (previousPath: string, nextPath: string, modifiedAt?: LooseOptional<number>): void => {
      // 先把跟着文件走的状态挪到新路径，再换标签：换完标签的那次提交里，旧路径已经不算「被关掉」。
      options.onOpenEntryPathMoved?.(project.rootPath, previousPath, nextPath)
      editor.moveOpenEntryPath(previousPath, nextPath, modifiedAt)
    }
  )

  const importUpdateStateLatest = useLatest({
    projectRoot: project.rootPath,
    openTabs: editor.openTabs,
  })
  const importUpdaterRef = useRef<Nullable<WorkbenchImportUpdater>>(null)
  const referenceConfirmationRef = useRef<Nullable<ReferenceConfirmation>>(null)
  const [referenceConfirmation, setReferenceConfirmation] =
    useState<Nullable<ReferenceConfirmation>>(null)
  const referenceProjectScope = useRef<AbortController>(null)
  useLayoutEffect(() => {
    const scope = new AbortController()
    referenceProjectScope.current = scope
    setReferenceConfirmation(null)
    return () => {
      scope.abort()
      referenceProjectScope.current = null
      referenceConfirmationRef.current?.resolve(false)
      referenceConfirmationRef.current = null
    }
  }, [project.rootPath])

  const resolveReferenceConfirmation = useMemoizedFn((apply: boolean, remember = false) => {
    const confirmation = referenceConfirmationRef.current
    if (!confirmation) return
    referenceConfirmationRef.current = null
    setReferenceConfirmation(null)
    if (remember) {
      const result = updateWorkbenchPreferences({
        [referenceUpdatePreference[confirmation.operation]]: apply ? 'always' : 'never',
      })
      if (!result.ok)
        messageLatest.current.error({
          title: tLatest.current('workbench.settingsTitle'),
          description: result.error.message,
        })
    }
    confirmation.resolve(apply)
  })

  const importUpdater = useMemoizedFn(() => {
    importUpdaterRef.current ??= createWorkbenchImportUpdater({
      getProjectRoot: () => importUpdateStateLatest.current.projectRoot,
      getOpenTabs: () => importUpdateStateLatest.current.openTabs,
      requestEdits: (request) => getWorkbenchLanguageServiceFileRenameEdits(request),
      applyEdits: (changes) => editor.applyLanguageServiceEdits(changes),
      confirm: (count, operation) => {
        if (!referenceProjectScope.current) return Promise.resolve(false)
        const mode = readWorkbenchPreferences()[referenceUpdatePreference[operation]]
        if (mode !== 'ask') return Promise.resolve(mode === 'always')
        const { promise, resolve } = Promise.withResolvers<boolean>()
        const confirmation = { count, operation, resolve }
        referenceConfirmationRef.current = confirmation
        setReferenceConfirmation(confirmation)
        return promise
      },
      report: (outcome) => {
        if (outcome.kind === 'failed') {
          messageLatest.current.warning({
            title: tLatest.current('workbench.languageServiceImportsFailed'),
            description: outcome.message,
          })
          return
        }
        const report = buildWorkbenchLanguageServiceEditReport(outcome, {
          kind: 'import-update',
          translate: tLatest.current,
        })
        if (report) messageLatest.current[report.tone](report)
      },
    })
    return importUpdaterRef.current
  })

  const prepareReferenceUpdates = useMemoizedFn(
    async (
      projectRoot: string,
      moves: readonly WorkbenchEntryMove[],
      deletions: string[]
    ): Promise<WorkbenchLanguageServiceFileEdit[]> => {
      const operation = deletions.length > 0 ? 'delete' : 'move'
      if (readWorkbenchPreferences()[referenceUpdatePreference[operation]] === 'never') return []
      if (moves.length === 0 && deletions.length === 0) return []
      try {
        const result = await getWorkbenchLanguageServiceFileRenameEdits({
          projectRoot,
          before: true,
          renames: moves.map(({ previousPath, path }) => ({ previousPath, path })),
          deletions,
          openFiles: importUpdateStateLatest.current.openTabs.map(({ path, content }) => ({
            path,
            content,
          })),
        })
        if (result.ok) return result.data.changes.filter(({ edits }) => edits.length > 0)
        log.debug('File operation reference lookup failed', { error: result.error })
      } catch (error) {
        log.debug('File operation reference lookup failed', { error })
      }
      return []
    }
  )

  const mutation = useWorkbenchMutationController({
    activeProject: project,
    selectedEntry: tree.selectedEntry,
    selectedEntryPath: tree.selectedEntryPath,
    ensureNoUnsavedFilesInPath: editor.ensureNoUnsavedFilesInPath,
    selectFile: async (path) => {
      await selectFile(path)
    },
    moveOpenEntryPath,
    handleDeletedEntryPath: editor.handleDeletedEntryPath,
    setSelectedEntryPath: tree.setSelectedEntryPath,
    refreshMutationParent: tree.refreshMutationParent,
    pruneTreeCache: tree.pruneTreeCache,
    resetSearch: search.resetSearch,
    onTreeChanged: () => {
      commandActions.command.markValidationStale()
      void projectIndex.refreshProjectIndex()
    },
    prepareReferenceUpdates,
    onEntriesMoved: (projectRoot, moves, prepared) => {
      if (readWorkbenchPreferences().editorUpdateReferencesOnMove === 'never') return
      return importUpdater().entriesMoved(projectRoot, moves, prepared)
    },
    onEntriesDeleted: (projectRoot, paths, prepared) =>
      importUpdater().entriesDeleted(
        projectRoot,
        prepared.filter(
          ({ path }) => !paths.some((deleted) => path === deleted || path.startsWith(`${deleted}/`))
        )
      ),
  })
  /**
   * 语言服务的一份动到编辑器之外的改动（快速修复、重构）：先建要新建的文件，建成了让编辑器套上当前文件的那部分，
   * 再改别的文件，最后报告一共改了几个文件。新文件没建成就整份作废，原处的代码不动。
   */
  const applyLanguageServiceWorkspaceEdit = useMemoizedFn(
    (request: WorkbenchLanguageServiceWorkspaceEditRequest): void => {
      void (async () => {
        const created = await mutation.createFilesWithContent(request.createFiles)
        const { failures } = created
        const editedInEditor = isEmpty(failures) ? request.applyToEditor() : null
        const outcome =
          editedInEditor === null
            ? { changedFiles: 0, failures: [] }
            : await editor.applyLanguageServiceEdits(request.changes)
        if (editedInEditor === null && isEmpty(failures)) {
          messageLatest.current.warning({
            title: tLatest.current('workbench.languageServiceActionStale'),
          })
          return
        }

        const report = buildWorkbenchLanguageServiceEditReport(
          {
            changedFiles: outcome.changedFiles,
            createdPaths: created.createdPaths,
            failures: [...failures, ...outcome.failures],
          },
          { kind: 'code-action', editedInEditor: editedInEditor ?? 0, translate: tLatest.current }
        )
        if (report) messageLatest.current[report.tone](report)
      })().catch((error: unknown) => {
        log.error('套用语言服务的跨文件改动失败', { error })
      })
    }
  )
  const projectContextFiles = useMemo(
    () => buildWorkbenchProjectContextFiles(tree.childrenByPath, projectIndex.indexedFileSnapshots),
    [tree.childrenByPath, projectIndex.indexedFileSnapshots]
  )
  const projectContextIndex = useMemo(
    () =>
      buildWorkbenchProjectContextIndex({
        childrenByPath: tree.childrenByPath,
        openFiles: editor.openedFileSnapshots,
        indexedFiles: projectIndex.indexedFileSnapshots,
        files: projectContextFiles,
      }),
    [
      tree.childrenByPath,
      editor.openedFileSnapshots,
      projectIndex.indexedFileSnapshots,
      projectContextFiles,
    ]
  )
  const pythonToolchainRevision = useWorkbenchPythonToolchainRevision(project.rootPath)
  const externalRevision = editor.externalRevision + pythonToolchainRevision
  const languageServiceInsights = useWorkbenchLanguageServiceInsights({
    projectRoot: project.rootPath,
    openTabs: editor.openTabs,
    selectedFilePath: editor.selectedFilePath,
    editorContent: editor.editorContent,
    externalRevision,
  })
  const readSessionSnapshot = useMemoizedFn(
    (): WorkbenchProjectSessionSnapshot => ({
      expandedPaths: tree.expandedPaths,
      selectedEntryPath: tree.selectedEntryPath,
      editorLayout: editor.editorLayout,
      cursorByPath: { ...sessionCursorByPathRef.current },
    })
  )
  const persistActiveProjectSession = useMemoizedFn((): void => {
    const key = openedSessionKeyRef.current
    if (!key) return
    const captured = checkoutSnapshot.current
    saveWorkbenchProjectSessionSnapshot(
      key,
      captured?.key === key ? captured.snapshot : readSessionSnapshot()
    )
  })
  const captureSessionBeforeCheckout = useMemoizedFn((): (() => void) => {
    const key = openedSessionKeyRef.current
    if (!key || checkoutSnapshot.current?.key === key) return () => undefined
    const capture = { key, snapshot: readSessionSnapshot() }
    checkoutSnapshot.current = capture
    persistActiveProjectSession()
    return () => {
      if (checkoutSnapshot.current === capture) checkoutSnapshot.current = null
    }
  })
  const renameSession = useMemoizedFn((from: string, to: string): void => {
    if (openedSessionKeyRef.current === from) {
      persistActiveProjectSession()
      if (checkoutSnapshot.current?.key === from) checkoutSnapshot.current = null
      openedSessionKeyRef.current = to
      setOpenedSessionKey(to)
    }
    moveWorkbenchProjectSession(from, to)
  })

  const clearPendingSessionNavigation = useMemoizedFn((id: number): void => {
    setPendingSessionNavigation((current) => (current?.id === id ? null : current))
  })

  const restoreProject = useMemoizedFn(async (key: string, signal: AbortSignal): Promise<void> => {
    if (openedSessionKeyRef.current === key) return
    if (openedSessionKeyRef.current && (editor.hasUnsavedOpenTabs || editor.isSavingFile)) return

    persistActiveProjectSession()
    checkoutSnapshot.current = null
    openedSessionKeyRef.current = null
    setOpenedSessionKey(null)
    setPendingSessionNavigation(null)
    setSessionRestore('restoring')
    try {
      if (!didStartSessionRestore.current) {
        if (!(await initialDirectoryLoad.current) || signal.aborted) return
      } else {
        editor.resetSelectedFile()
        tree.resetTree()
        if (!(await tree.loadRootDirectory(project, signal)) || signal.aborted) return
      }
      didStartSessionRestore.current = true
      const session =
        restoreWorkbenchProjectSession(project.id, key) ??
        (key === project.id && legacyContainerSessionKey && legacyContainerSessionKey !== key
          ? readWorkbenchProjectSession(legacyContainerSessionKey)
          : null)
      sessionCursorByPathRef.current = { ...session?.cursorByPath }
      if (session) {
        await Promise.all([
          tree.restoreExpandedPaths(session.expandedPaths, { quiet: true, signal }),
          editor.restoreEditorSession(session.editorLayout, signal, setSessionRestore),
        ])
        if (signal.aborted) return

        tree.setSelectedEntryPath(session.selectedEntryPath)
        const cursorPath = getWorkbenchEditorFocusedPath(session.editorLayout)
        const cursor = cursorPath ? session.cursorByPath[cursorPath] : null
        if (cursorPath && cursor) {
          sessionNavigationIdRef.current += 1
          setPendingSessionNavigation({
            id: sessionNavigationIdRef.current,
            path: cursorPath,
            line: cursor.line,
            column: cursor.column,
          })
        }
      }
      openedSessionKeyRef.current = key
      setOpenedSessionKey(key)
    } catch (error) {
      if (signal.aborted) return

      const appError = AppError.from(error)
      messageLatest.current.error({
        title: tLatest.current('workbench.openProjectFailed'),
        description: appError.message,
      })
    } finally {
      if (!signal.aborted) setSessionRestore(null)
    }
  })

  const restoreKey =
    openedSessionKey && (editor.hasUnsavedOpenTabs || editor.isSavingFile)
      ? openedSessionKey
      : sessionKey
  useEffect(() => {
    if (!restoreKey) return
    const controller = new AbortController()
    void restoreProject(restoreKey, controller.signal)
    return () => controller.abort()
  }, [restoreKey, restoreProject])

  function closeProject(): boolean {
    if (!editor.ensureNoUnsavedChanges()) return false

    persistActiveProjectSession()
    return true
  }

  const refreshRootDirectory = useMemoizedFn(async (): Promise<void> => {
    await tree.refreshRootDirectory()
    void projectIndex.refreshProjectIndex()
  })

  const restartRunSession = useMemoizedFn(
    async (sessionId: string, failedOnly?: boolean): Promise<void> => {
      if (await editor.saveAllOpenFiles())
        await commandActions.run.restartRunSession(sessionId, failedOnly)
    }
  )

  const refreshLoadedDirectories = useMemoizedFn(async (): Promise<void> => {
    await tree.refreshLoadedDirectories()
  })

  const reloadProjectFromDisk = useMemoizedFn(async (): Promise<void> => {
    editor.refreshOpenFilesFromDisk()
    await tree.refreshLoadedDirectories()
    commandActions.command.refreshSuggestions()
    void projectIndex.refreshProjectIndex()
  })

  const toggleDirectory = useMemoizedFn(async (path: string): Promise<void> => {
    await tree.toggleDirectory(path)
  })

  const openSearchEntry = useMemoizedFn(
    async (entry: WorkbenchDirectoryEntry, options?: WorkbenchSelectFileOptions): Promise<void> => {
      if (entry.type === 'file') {
        await selectFile(entry.path, options)
        return
      }

      await tree.openDirectory(entry.path)
    }
  )

  return {
    activeProject: project,
    projectSessionKey: openedSessionKey,
    captureSessionBeforeCheckout,
    renameSession,
    rootEntries: tree.rootEntries,
    selectedEntry: tree.selectedEntry,
    selectedEntryPath: tree.selectedEntryPath,
    revealRevision: tree.revealRevision,
    selectedFilePath: editor.selectedFilePath,
    selectedFile: editor.selectedFile,
    editorContent: editor.editorContent,
    openTabs: editor.openTabs,
    editorLayout: editor.editorLayout,
    editorGroups: editor.editorGroups,
    expandedPaths: tree.expandedPaths,
    childrenByPath: tree.childrenByPath,
    pendingDeletePaths: mutation.pendingDeletePaths,
    cancelPendingDelete: mutation.cancelPendingDelete,
    pendingTreeAction: mutation.pendingTreeAction,
    treeActionName: mutation.treeActionName,
    searchQuery: search.searchQuery,
    normalizedSearchQuery: search.normalizedSearchQuery,
    searchResult: search.searchResult,
    searchActive: search.searchActive,
    hasUnsavedChanges: editor.hasUnsavedChanges,
    hasUnsavedOpenTabs: editor.hasUnsavedOpenTabs,
    ensureNoUnsavedChanges: editor.ensureNoUnsavedChanges,
    canEditSelectedFile: editor.canEditSelectedFile,
    selectedFileEditMode: editor.selectedFileEditMode,
    isLoadingTree: tree.isLoadingTree,
    isLoadingProjectDirectory: !initialDirectoryFinished || tree.isLoadingTree,
    isResolvingProjectSession: !sessionKey && !openedSessionKey,
    sessionRestore,
    isSavingFile: editor.isSavingFile,
    autosaveFailures: editor.autosaveFailures,
    saveRevision: editor.saveRevision,
    externalRevision,
    isMutatingTree: mutation.isMutatingTree,
    treeMutationProgress: mutation.treeMutationProgress,
    cancelTreeMutation: mutation.cancelTreeMutation,
    isSearchingEntries: search.isSearchingEntries,
    isIndexingProject: projectIndex.isIndexingProject,
    projectIndexProgress: projectIndex.projectIndexProgress,
    isRunningCommand: commandState.command.isRunningCommand,
    hasActiveRunCommand: commandState.command.hasActiveRunCommand,
    isValidationStale: commandState.command.isValidationStale,
    commandInput: commandState.command.commandInput,
    commandResult: commandState.command.commandResult,
    commandHistory: commandState.command.commandHistory,
    commandSuggestions: commandState.command.commandSuggestions,
    runConfigurations: commandState.command.runConfigurations,
    runOutputLines: commandState.command.runOutputLines,
    terminalSessions: commandState.terminal.terminalSessions,
    activeTerminalSessionId: commandState.terminal.activeTerminalSessionId,
    runSessions: commandState.run.runSessions,
    activeRunSessionId: commandState.run.activeRunSessionId,
    lastLaunchedRun: commandState.command.lastLaunchedRun,
    projectIndexResult: projectIndex.projectIndexResult,
    projectContextIndex,
    languageServiceInsights,
    pendingSessionNavigation,
    clearPendingSessionNavigation,
    applyLanguageServiceFileChanges: editor.applyLanguageServiceFileChanges,
    applyLanguageServiceRename: editor.applyLanguageServiceRename,
    applyLanguageServiceWorkspaceEdit,
    /** 项目搜索的替换落到开着的文件上（在标签正文上换，能撤销，不写盘）。 */
    replaceOpenTabContents: editor.replaceOpenTabContents,
    setEditorContent: editor.setEditorContent,
    readEditorContent: editor.readEditorContent,
    getOpenTab: editor.getOpenTab,
    openFileHistory: editor.openFileHistory,
    openDirectoryHistory: editor.openDirectoryHistory,
    captureHistoryDraft: editor.captureHistoryDraft,
    saveOpenTabForAgent: editor.saveOpenTabForAgent,
    setTreeActionName: mutation.setTreeActionName,
    setSearchQuery: search.setSearchQuery,
    setCommandInput: commandActions.command.setCommandInput,
    setActiveTerminalSessionId: commandActions.terminal.setActiveTerminalSessionId,
    clearCommandResult: commandActions.command.clearCommandResult,
    selectEntryPath: tree.setSelectedEntryPath,
    closeProject,
    refreshRootDirectory,
    refreshLoadedDirectories,
    reloadProjectFromDisk,
    toggleDirectory,
    setDirectoryOpen: tree.setDirectoryOpen,
    setDirectoryBranchOpen: tree.setDirectoryBranchOpen,
    openDirectory: tree.openDirectory,
    revealEntryPath: tree.revealEntryPath,
    openSearchEntry,
    selectFile,
    closeOpenFile: editor.closeOpenFile,
    closeAllOpenFiles: editor.closeAllOpenFiles,
    closeUnmodifiedOpenFiles: editor.closeUnmodifiedOpenFiles,
    /** 取出最近关掉、此刻没打开着的标签路径，供「重新打开关闭的标签」用。 */
    takeRecentlyClosedTabPath: editor.takeRecentlyClosedTabPath,
    closeRequest: editor.closeRequest,
    isResolvingCloseRequest: editor.isResolvingCloseRequest,
    resolveCloseRequest: editor.resolveCloseRequest,
    /** 主进程要关窗 / 退出：先存能存的，存不下的问用户；true 表示可以关。 */
    confirmWindowClose: editor.confirmWindowClose,
    reorderOpenTabs: editor.reorderOpenTabs,
    /** 把预览标签留下，变成普通标签。 */
    keepOpenFile: editor.keepOpenFile,
    pinOpenFile: editor.pinOpenFile,
    unpinOpenFile: editor.unpinOpenFile,
    focusEditorGroup: editor.focusEditorGroup,
    /** 把标签挪到另一组并切过去；右边那组还不存在就新开出来。 */
    moveOpenFileToGroup: editor.moveOpenFileToGroup,
    setEditorSplitRatio: editor.setEditorSplitRatio,
    revertOpenFiles: editor.revertOpenFiles,
    beginCreateEntry: mutation.beginCreateEntry,
    beginRenameEntry: mutation.beginRenameEntry,
    createTreeEntry: mutation.createTreeEntry,
    renameTreeEntry: mutation.renameTreeEntry,
    moveTreeEntries: mutation.moveTreeEntries,
    copyTreeEntries: mutation.copyTreeEntries,
    deleteTreeEntries: mutation.deleteTreeEntries,
    deleteConfirmationMessage: mutation.deleteConfirmationMessage,
    referenceConfirmation,
    resolveReferenceConfirmation,
    resolveDeleteConfirmation: mutation.resolveDeleteConfirmation,
    undoLastDeletedEntries: mutation.undoLastDeletedEntries,
    resetTreeAction: mutation.resetTreeAction,
    resetSearch: search.resetSearch,
    submitTreeAction: mutation.submitTreeAction,
    deleteSelectedEntry: mutation.deleteSelectedEntry,
    saveSelectedFile: editor.saveSelectedFile,
    toggleSelectedFileEditMode: editor.toggleSelectedFileEditMode,
    saveAllOpenFiles: editor.saveAllOpenFiles,
    convertSelectedFileTextFormat: editor.convertSelectedFileTextFormat,
    resolveSelectedExternalFileConflict: editor.resolveSelectedExternalFileConflict,
    runCommand: commandActions.command.runCommand,
    rerunLastCommand: commandActions.command.rerunLastCommand,
    createTerminalSession: commandActions.terminal.createTerminalSession,
    writeTerminalData: commandActions.terminal.writeTerminalData,
    resizeTerminalSession: commandActions.terminal.resizeTerminalSession,
    stopTerminalSession: commandActions.terminal.stopTerminalSession,
    closeTerminalSessions: commandActions.terminal.closeTerminalSessions,
    setActiveRunSessionId: commandActions.run.setActiveRunSessionId,
    launchRunSession: commandActions.run.launchRunSession,
    stopRunSession: commandActions.run.stopRunSession,
    restartRunSession,
    closeRunSession: commandActions.run.closeRunSession,
  }
}
