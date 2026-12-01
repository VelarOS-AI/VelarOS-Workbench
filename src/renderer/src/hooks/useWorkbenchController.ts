import { useEffect, useMemo, useRef, useState } from 'react'
import type { WorkbenchLanguageServiceWorkspaceEditRequest } from '@renderer/models/editor/workbenchCodeActions'
import { getWorkbenchEditorFocusedPath } from '@renderer/models/editor/workbenchEditorGroups'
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
  readWorkbenchProjectSession,
  saveWorkbenchProjectSessionSnapshot,
} from '@renderer/models/project/workbenchProjectSessionModel'

import { isEmpty, Log } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'

import { type WorkbenchDirectoryEntry } from '@shared/contracts/workbench'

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
import { useWorkbenchSearchController } from './useWorkbenchSearchController'
import { useWorkbenchTreeController } from './useWorkbenchTreeController'

interface UseWorkbenchControllerOptions {
  project: WorkbenchProject
  /** 「预览标签」这项设置：关着时单击文件、点搜索结果都开普通标签。 */
  previewTabsEnabled?: boolean
  sessionCursorByPathRef: React.MutableRefObject<Record<string, { line: number; column: number }>>
  /** 打开着的文件（或它所在的目录）被改名 / 移动：跟着文件走的状态（如 AI 选区）换到新路径。 */
  onOpenEntryPathMoved?: (projectRoot: string, previousPath: string, nextPath: string) => void
}

export type WorkbenchSelectFileOptions = WorkbenchFileOpenOptions

const log = Log.tag('workbench-controller')

export function useWorkbenchController(options: UseWorkbenchControllerOptions) {
  const { messageLatest, tLatest } = useStableWorkbenchMessageTranslate()
  const [pendingSessionNavigation, setPendingSessionNavigation] =
    useState<Nullable<EditorNavigationRequest>>(null)
  const { project, sessionCursorByPathRef } = options
  const sessionNavigationIdRef = useRef(0)
  const [openedProjectId, setOpenedProjectId] = useState<Nullable<string>>(null)

  const tree = useWorkbenchTreeController({ activeProject: project })
  const search = useWorkbenchSearchController({ activeProject: project })
  const command = useWorkbenchCommandController({
    activeProject: project,
    rootEntries: tree.rootEntries,
  })
  const commandState = command.state
  const commandActions = command.actions
  const projectIndex = useWorkbenchProjectIndexController({
    activeProject: project,
    enabled: openedProjectId === project.id,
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
      void tree.refreshLoadedDirectories()
      void projectIndex.refreshProjectIndex()
    },
  })

  /** 打开文件并切过去；返回标签的路径（规范化后的），没打开返回 null。 */
  const selectFile = useMemoizedFn(
    (path: string, options: WorkbenchSelectFileOptions = {}): Promise<Nullable<string>> =>
      editor.selectFile(path, options)
  )

  // 文件视图只有一个当前态：编辑器 selectedFilePath 是文件选择的 owner，文件树只做投影。
  // 因此标签、搜索、面包屑等任意入口切换文件时，左侧树都会在同一轮状态提交后跟随。
  useEffect(() => {
    if (!editor.selectedFilePath) return
    void tree.revealEntryPath(editor.selectedFilePath, { quiet: true })
  }, [editor.selectedFilePath, tree.revealEntryPath])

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
  /**
   * 文件树里改名 / 移动做成之后，在后面更新引用它们的 import（只有 JS/TS 文件与目录才去问语言服务）。
   * 改名已经成了：这里不挡它，语言服务慢了、出错了也不回头动它；有文件改了才说一声改了几个。
   */
  const updateImportsAfterEntriesMoved = useMemoizedFn(
    (moves: readonly WorkbenchEntryMove[]): void => {
      const projectRoot = importUpdateStateLatest.current.projectRoot
      if (!projectRoot) return

      importUpdaterRef.current ??= createWorkbenchImportUpdater({
        getProjectRoot: () => importUpdateStateLatest.current.projectRoot,
        getOpenTabs: () => importUpdateStateLatest.current.openTabs,
        requestEdits: (request) => getWorkbenchLanguageServiceFileRenameEdits(request),
        applyEdits: (changes) => editor.applyLanguageServiceEdits(changes),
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
      void importUpdaterRef.current.entriesMoved(projectRoot, moves)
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
    onEntriesMoved: updateImportsAfterEntriesMoved,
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
  const languageServiceInsights = useWorkbenchLanguageServiceInsights({
    projectRoot: project.rootPath,
    openTabs: editor.openTabs,
    selectedFilePath: editor.selectedFilePath,
    editorContent: editor.editorContent,
    externalRevision: editor.externalRevision,
  })
  const persistActiveProjectSession = useMemoizedFn((): void => {
    if (openedProjectId !== project.id) return

    saveWorkbenchProjectSessionSnapshot(project.id, {
      expandedPaths: tree.expandedPaths,
      selectedEntryPath: tree.selectedEntryPath,
      editorLayout: editor.editorLayout,
      cursorByPath: sessionCursorByPathRef.current,
    })
  })

  const clearPendingSessionNavigation = useMemoizedFn((): void => {
    setPendingSessionNavigation(null)
  })

  const restoreProject = useMemoizedFn(async (signal: AbortSignal): Promise<void> => {
    try {
      const session = readWorkbenchProjectSession(project.id)
      const loaded = await tree.loadRootDirectory(project)
      if (signal.aborted || !loaded) return
      if (session) {
        sessionCursorByPathRef.current = { ...session.cursorByPath }

        await tree.restoreExpandedPaths(session.expandedPaths, { quiet: true })
        if (signal.aborted) return

        if (session.selectedEntryPath) {
          tree.setSelectedEntryPath(session.selectedEntryPath)
        }

        await editor.restoreEditorSession(session.editorLayout)
        if (signal.aborted) return

        // 回到当前文件上次的光标位置（读不出来的标签已经丢掉，当前文件以恢复出来的为准）。
        const cursorPath = getWorkbenchEditorFocusedPath(session.editorLayout)
        const cursor = cursorPath ? session.cursorByPath[cursorPath] : null
        if (cursorPath && cursor) {
          sessionNavigationIdRef.current += 1
          setPendingSessionNavigation({
            id: sessionNavigationIdRef.current,
            line: cursor.line,
            column: cursor.column,
          })
        }
      }

      setOpenedProjectId(project.id)
    } catch (error) {
      if (signal.aborted) return

      const appError = AppError.from(error)
      messageLatest.current.error({
        title: tLatest.current('workbench.openProjectFailed'),
        description: appError.message,
      })
    }
  })

  useEffect(() => {
    const controller = new AbortController()
    void restoreProject(controller.signal)
    return () => controller.abort()
  }, [project.id, restoreProject])

  function closeProject(): boolean {
    if (!editor.ensureNoUnsavedChanges()) return false

    persistActiveProjectSession()
    return true
  }

  const refreshRootDirectory = useMemoizedFn(async (): Promise<void> => {
    await tree.refreshRootDirectory()
    void projectIndex.refreshProjectIndex()
  })

  const refreshLoadedDirectories = useMemoizedFn(async (): Promise<void> => {
    await tree.refreshLoadedDirectories()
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
    projectSessionReady: openedProjectId === project.id,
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
    isSavingFile: editor.isSavingFile,
    autosaveFailures: editor.autosaveFailures,
    saveRevision: editor.saveRevision,
    externalRevision: editor.externalRevision,
    isMutatingTree: mutation.isMutatingTree,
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
    toggleDirectory,
    setDirectoryOpen: tree.setDirectoryOpen,
    openDirectory: tree.openDirectory,
    revealEntryPath: tree.revealEntryPath,
    openSearchEntry,
    selectFile,
    closeOpenFile: editor.closeOpenFile,
    closeOtherOpenFiles: editor.closeOtherOpenFiles,
    closeAllOpenFiles: editor.closeAllOpenFiles,
    closeUnmodifiedOpenFiles: editor.closeUnmodifiedOpenFiles,
    closeOpenFilesToRight: editor.closeOpenFilesToRight,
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
    restartRunSession: commandActions.run.restartRunSession,
    closeRunSession: commandActions.run.closeRunSession,
  }
}
