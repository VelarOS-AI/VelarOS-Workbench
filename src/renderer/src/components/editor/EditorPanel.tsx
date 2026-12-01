import {
  lazy,
  type MouseEvent,
  type MutableRefObject,
  type ReactElement,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { WarningCircleIcon } from '@phosphor-icons/react'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'
import type { WorkbenchRunSessionLaunchOptions } from '@renderer/models/commands/workbenchCommandLines'
import type { PackageManagerCommand } from '@renderer/models/commands/workbenchPackageScriptCommand'
import { inferWorkbenchPackageManagerForPackageJsonPath } from '@renderer/models/commands/workbenchPackageScriptCommand'
import type { WorkbenchLanguageServiceWorkspaceEditRequest } from '@renderer/models/editor/workbenchCodeActions'
import {
  buildWorkbenchDiagnosticProblemId,
  findWorkbenchDiagnosticIndexAtPosition,
  resolveWorkbenchDiagnosticNavigationIndex,
  sortWorkbenchFileDiagnostics,
} from '@renderer/models/editor/workbenchCodeInsightModel'
import type { WorkbenchEditorCommandRequest } from '@renderer/models/editor/workbenchEditorCommands'
import type { WorkbenchEditorFileStates } from '@renderer/models/editor/workbenchEditorFileStates'
import {
  DefaultWorkbenchEditorFindOptions,
  EmptyWorkbenchEditorFindStatus,
  type WorkbenchEditorFindOptions,
  type WorkbenchEditorFindRequest,
} from '@renderer/models/editor/workbenchEditorFindState'
import {
  getWorkbenchEditorLineCount,
  parseWorkbenchGoToLineInput,
} from '@renderer/models/editor/workbenchEditorModel'
import { isDirtyTab } from '@renderer/models/editor/workbenchEditorTabs'
import type { WorkbenchEditorVimHostCommand } from '@renderer/models/editor/workbenchEditorVim'
import {
  isWorkbenchGitBlameVisible,
  subscribeWorkbenchGitBlameVisible,
  toggleWorkbenchGitBlameVisible,
} from '@renderer/models/editor/workbenchGitBlameVisibility'
import type {
  WorkbenchIndentation,
  WorkbenchIndentationRequest,
} from '@renderer/models/editor/workbenchIndentation'
import { isWorkbenchMarkdownPreviewPath } from '@renderer/models/editor/workbenchMarkdownPreview'
import {
  type WorkbenchGitChangeItem,
  type WorkbenchGitDecorationMap,
} from '@renderer/models/git/workbenchGitModel'
import {
  DEFAULT_WORKBENCH_KEYBOARD_SHORTCUT_MAP,
  formatWorkbenchShortcutHint,
  type WorkbenchKeyboardShortcutMap,
} from '@renderer/models/layout/workbenchKeyboardShortcuts'
import { fileLanguage } from '@renderer/models/shared/workbenchUtils'
import type { WorkbenchThemeId } from '@renderer/models/workbenchPreferences'
import type { WorkbenchLightEditorTab } from '@renderer/types/workbenchTypes'

import { Button } from '@velaros-ai/ui/primitives/buttons/Button'
import { Text } from '@velaros-ai/ui/primitives/display/Text'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@velaros-ai/ui/primitives/overlays/Dialog'
import { isPresent, Log, toNullable } from '@velaros-ai/velaros/core'
import type { TimerLease } from '@velaros-ai/velaros/core/utils/TimerScope'

import {
  type WorkbenchLanguageServiceDiagnostic,
  type WorkbenchLanguageServiceFileEdit,
  type WorkbenchLanguageServiceLocation,
} from '@shared/contracts/workbench'
import { resolveWorkbenchTextOffset } from '@shared/workbenchSearchText'
import { type WorkbenchTextFormat } from '@shared/workbenchTextFormat'
import { DefaultWorkbenchTextFormat } from '@shared/workbenchTextFormat'

import { useWorkbenchGitBlame } from '../../hooks/useWorkbenchGitBlame'
import { useWorkbenchGitHeadContent } from '../../hooks/useWorkbenchGitHeadContent'
import { useStableWorkbenchMessageTranslate } from '../../runtime/useStableWorkbenchMessaging'
import styles from '../../styles/workbenchPageStyles'
import { useLatest, useTimerScope } from '../../support/genericHooks'
import { useDismissOnWindowInteract } from '../../support/useDismissOnWindowInteract'
import type {
  WorkbenchEditorProjectBundle,
  WorkbenchEditorSurfaceBundle,
} from '../../types/workbenchSurfaceBundles'
import { type TopToolbarProps } from '../chrome/TopToolbar'
import { GitDiffEditorPanel } from '../git/GitDiffEditorPanel'

import type { EditorNavigationRequest } from './CodeInsightPanel'
import type {
  CodeMirrorEditor as CodeMirrorEditorComponent,
  CodeMirrorEditorHandle,
} from './CodeMirrorEditor'
import { EditorFileDiagnosticSummary } from './EditorFileDiagnosticSummary'
import { EditorFindBar } from './EditorFindBar'
import { EditorGoToLineBar } from './EditorGoToLineBar'
import {
  EditorTabBar,
  IsolatedWorkbenchEditorTabGroups,
  type WorkbenchEditorAuxiliaryTabGroup,
  type WorkbenchEditorAuxiliaryTabItem,
} from './EditorTabBar'
import { EditorTextFormatNotice } from './EditorTextFormatNotice'
import type { EditorSymbolLocations } from './useEditorSymbolLocations'
import { WorkbenchImagePreview } from './WorkbenchImagePreview'
import { WorkbenchLightFilePanel } from './WorkbenchLightFilePanel'

interface CodeMirrorEditorModule {
  CodeMirrorEditor: typeof CodeMirrorEditorComponent
}

interface WorkbenchMarkdownPreviewModule {
  WorkbenchMarkdownPreview: typeof import('./WorkbenchMarkdownPreview').WorkbenchMarkdownPreview
}

let codeMirrorEditorModulePromise: Nullable<Promise<CodeMirrorEditorModule>> = null

function loadCodeMirrorEditorModule(): Promise<CodeMirrorEditorModule> {
  codeMirrorEditorModulePromise ??= import('./CodeMirrorEditor').catch((error) => {
    codeMirrorEditorModulePromise = null
    throw error
  })
  return codeMirrorEditorModulePromise
}

const LazyCodeMirrorEditor = lazy(async () => {
  const module = await loadCodeMirrorEditorModule()

  return { default: module.CodeMirrorEditor }
})

const LazyWorkbenchMarkdownPreview = lazy(async () => {
  const module: WorkbenchMarkdownPreviewModule = await import('./WorkbenchMarkdownPreview')
  return { default: module.WorkbenchMarkdownPreview }
})

export interface WorkbenchEditorPanelTabsProps {
  onSelectOpenFile: (path: string) => void
  /** 双击标签：预览标签留下，变成普通标签。 */
  onKeepOpenFile?: (path: string) => void
  /** 标签右键「固定」/「取消固定」（点固定标签上的图钉也是取消固定）。 */
  onPinOpenFile?: (path: string) => void
  onUnpinOpenFile?: (path: string) => void
  /** 关标签；有未保存改动的先问「保存 / 不保存 / 取消」。 */
  onCloseOpenFile: (path: string) => void
  onCloseOtherOpenFiles: (path: string) => void
  onCloseAllOpenFiles: () => void
  onCloseUnmodifiedOpenFiles: () => void
  /** 关掉这个标签右边的所有标签。 */
  onCloseOpenFilesToRight: (path: string) => void
  /** 放弃这个标签里没保存的改动，回到磁盘上的版本。 */
  onRevertOpenFile: (path: string) => void
  onReorderOpenTabs: (fromPath: string, toPath: string) => void
  /** ⌘W / Ctrl+W 的请求序号：变了就关掉编辑区当前在前台的标签（没有标签就什么也不做）。 */
  closeActiveTabRequestId?: number
}

export interface WorkbenchEditorPanelAuxiliaryTab extends WorkbenchEditorAuxiliaryTabItem {
  content: ReactNode
}

/**
 * 激活着的独占标签组（结构图、AI 改动）：有的话整个编辑区只显示这一组，普通文件标签（并排时的两组）都
 * 让出来；没有为 null。
 */
export function resolveIsolatedWorkbenchEditorTabGroup(
  auxiliaryTabs: readonly WorkbenchEditorAuxiliaryTabItem[]
): Nullable<WorkbenchEditorAuxiliaryTabGroup> {
  const group = auxiliaryTabs.find((tab) => tab.active)?.group
  return group && IsolatedWorkbenchEditorTabGroups.has(group) ? group : null
}

/** 这个面板是编辑区里的哪一组，以及并排的两组共用的东西（由 EditorGroupsPanel 给）。 */
export interface WorkbenchEditorPanelGroupProps {
  /** 0 是左边那组，1 是右边那组。 */
  index: number
  /** 编辑区里一共几组。 */
  count: number
  /** 全局动作（保存、查找、跳行、⌘W……）此刻作用在这一组上。 */
  focused: boolean
  /** 两组的编辑器共用的、按文件记的编辑器状态：标签从一组挪到另一组，撤销历史、光标、折叠跟着走。 */
  fileStates: WorkbenchEditorFileStates
  /** 已经执行过的定位请求：两组共用，文件的标签后来挪到另一组时不会再执行一遍。 */
  appliedNavigationRequestIdRef: MutableRefObject<Nullable<number>>
  /** 要求把键盘焦点放进某一组的编辑器（⌘1 / ⌘2、拆分之后）；已经照办过的记在 `handledFocusRequestIdRef`。 */
  focusRequest: { id: number; groupIndex: number }
  handledFocusRequestIdRef: MutableRefObject<number>
  /** 把标签挪到另一组；`beforePath` 是拖放时落在哪个标签前面。 */
  onMoveTabToGroup: (path: string, groupIndex: number, beforePath?: Nullable<string>) => void
  /** 定义 / 引用列表面板：两组共用一份，哪一组正显示着眼下那一处所在的文件就画在哪一组。 */
  symbolLocations: EditorSymbolLocations
}

export interface WorkbenchEditorPanelDiffProps {
  diffWorkspaceRoot: string
  activeDiffItem?: LooseOptional<WorkbenchGitChangeItem>
  focusFirstChangeRequestId?: number
  auxiliaryTabs?: WorkbenchEditorPanelAuxiliaryTab[]
  /**
   * 调试 webview 常驻层：所有打开的调试选项卡的 webview 一直挂载在编辑区里，
   * 由该层内部按激活态切换可见性，从而切走再切回不丢页面状态。
   */
  debugTabsLayer?: ReactNode
  lightTab?: LooseOptional<{
    item: WorkbenchLightEditorTab
    onClose: () => void
    onSelect: () => void
    onContentChange: (content: string) => void
    /** 保存；能报结果的话返回存下了没有（`:wq` 据此决定关不关）。 */
    onSave: () => void | Promise<boolean>
    readOnly?: boolean
  }>
  onCloseDiffTab?: () => void
  /** 在差异里按块暂存、回滚之后：刷新 Git 状态。 */
  onGitStateChanged?: () => Promise<void> | void
}

export interface WorkbenchEditorPanelWorkspaceProps {
  /** 保存当前文件；`content` 是编辑器这一刻的正文（⌘S 时可能刚格式化过）。 */
  onSaveSelectedFile: (content?: string) => void
  /** 当前文件在只读与编辑之间切换（只挡用户在编辑器里输入，AI 经内核写盘不受影响）。 */
  onToggleSelectedFileEditMode: () => void
  onSaveAllOpenFiles: () => void
  /** 用户明确选的格式转换（转换为 UTF-8、换换行符）：记为未保存并立即保存。 */
  onConvertSelectedFileTextFormat?: (format: WorkbenchTextFormat) => void
  onResolveExternalFileConflict: (resolution: 'external' | 'local') => void
  onEditorContentChange: (content: string, defer?: boolean) => void
  readEditorContent?: (path: Nullable<string>) => string | undefined
  onOpenDirectory: (path: string) => void
  onRevealSelectedFile: () => void
  onGoToDefinition: (path: string, line: number, column?: number) => void
  onApplyLanguageServiceRename?: (
    changes: WorkbenchLanguageServiceFileEdit[],
    options?: { editedInEditor?: number }
  ) => void
  /** 快速修复动到了别的文件、要新建文件：交给页面去落。 */
  onApplyLanguageServiceEdit?: (request: WorkbenchLanguageServiceWorkspaceEditRequest) => void
  /** 命令面板交给编辑器去做的代码动作（快速修复……）：每个请求只做一次。 */
  editorCommandRequest?: Nullable<WorkbenchEditorCommandRequest>
  packageManager: PackageManagerCommand
  onRunPackageScript: (command: string, launch?: WorkbenchRunSessionLaunchOptions) => void
  /** 右键「添加到聊天」（编辑器与标签页）：把文件作为引用挂到聊天输入框，只挂路径。 */
  onAddFilesToChat?: (paths: readonly string[]) => void
  onOpenQuickOpen: () => void
  onToggleGitTool: () => void
  onToggleProblems: () => void
  /** 当前快捷键设置：空编辑区里的快捷键提示按它现算。 */
  keymap?: WorkbenchKeyboardShortcutMap
  /** 编辑区的后退 / 前进（Windows / Linux 上编辑器里的 Alt+← / Alt+→ 也走这里）。 */
  onNavigateBack?: () => void
  onNavigateForward?: () => void
  /** 要在当前文件里跳到别处（跳到行）：先把当前位置记进后退历史。 */
  onNavigationPoint?: () => void
  /** 当前文件实际用的缩进（给状态栏）；状态栏缩进菜单的操作经 `indentationRequest` 交回编辑器。 */
  onIndentationChange?: (indentation: Nullable<WorkbenchIndentation>) => void
  indentationRequest?: Nullable<WorkbenchIndentationRequest>
  onCursorPositionChange?: (position: {
    line: number
    column: number
    selection?: {
      startLine: number
      endLine: number
      startColumn: number
      endColumn: number
    }
  }) => void
  onActiveProblemIdChange?: (problemId: Nullable<string>) => void
  navigationRequest?: LooseOptional<EditorNavigationRequest>
}

interface EditorPanelProps {
  chrome: TopToolbarProps
  showTopBar?: boolean
  group: WorkbenchEditorPanelGroupProps
  workbenchTheme: WorkbenchThemeId
  workbenchProject: WorkbenchEditorProjectBundle
  workbenchEditor: WorkbenchEditorSurfaceBundle
  gitDecorations: WorkbenchGitDecorationMap
  /**
   * 版本库状态的刷新序号（工作区改动、提交、切分支之后都会变），编辑区据此重读当前文件在 HEAD 里的
   * 全文来标 Git 改动；null 表示项目不是 Git 仓库。
   */
  gitStateRevision?: Nullable<number>
  selectedFileDiagnostics?: readonly WorkbenchLanguageServiceDiagnostic[]
  isSelectedFileDiagnosticsPending?: boolean
  tabs: WorkbenchEditorPanelTabsProps
  diff: WorkbenchEditorPanelDiffProps
  workspace: WorkbenchEditorPanelWorkspaceProps
}

type PendingEditorNavigation =
  | { owner: object; kind: 'request'; request: EditorNavigationRequest }
  | {
      owner: object
      kind: 'go-to-line'
      line: number
      column: number
      navigationRequestId: Nullable<number>
    }

/**
 * 编辑区里的一组：自己的标签栏、查找栏、跳行栏、外部改动提示与编辑器。编辑区并排两组时左右各一个；
 * Git 对比、只读预览、网页调试与 Agent 浏览器这些盖在编辑器上的标签只在左边那组里（`diff`）。
 */
export function EditorPanel({
  chrome,
  showTopBar = true,
  group,
  workbenchTheme,
  workbenchProject,
  workbenchEditor,
  gitDecorations,
  gitStateRevision = null,
  selectedFileDiagnostics = [],
  tabs: {
    onSelectOpenFile,
    onKeepOpenFile,
    onPinOpenFile,
    onUnpinOpenFile,
    onCloseOpenFile,
    onCloseOtherOpenFiles,
    onCloseAllOpenFiles,
    onCloseUnmodifiedOpenFiles,
    onCloseOpenFilesToRight,
    onRevertOpenFile,
    onReorderOpenTabs,
    closeActiveTabRequestId = 0,
  },
  diff: {
    activeDiffItem = null,
    focusFirstChangeRequestId = 0,
    auxiliaryTabs = [],
    debugTabsLayer = null,
    lightTab = null,
    onCloseDiffTab,
    onGitStateChanged,
  },
  workspace: {
    onSaveSelectedFile,
    onToggleSelectedFileEditMode,
    onSaveAllOpenFiles,
    onConvertSelectedFileTextFormat,
    onResolveExternalFileConflict,
    onEditorContentChange,
    readEditorContent,
    onGoToDefinition,
    onApplyLanguageServiceRename,
    onApplyLanguageServiceEdit,
    editorCommandRequest = null,
    packageManager,
    onRunPackageScript,
    onAddFilesToChat,
    onToggleProblems,
    keymap = DEFAULT_WORKBENCH_KEYBOARD_SHORTCUT_MAP,
    onNavigateBack,
    onNavigateForward,
    onNavigationPoint,
    onIndentationChange,
    indentationRequest = null,
    onCursorPositionChange,
    onActiveProblemIdChange,
    navigationRequest = null,
  },
}: EditorPanelProps): ReactElement {
  const { rootPath: projectRoot } = workbenchProject
  const {
    selectedFilePath,
    selectedFile,
    editorContent,
    // 所有组里开着的标签：语言服务要看它们没保存的正文，「保存全部」也按它们算。
    openTabs: allOpenTabs,
    // 这一组标签栏上的标签。
    groupTabs: openTabs = allOpenTabs,
    previewTabPath = null,
    pinnedTabCount = 0,
    hasUnsavedChanges,
    canEditSelectedFile,
    selectedFileEditMode,
    projectContextIndex,
    isSavingFile,
    autosaveFailures,
    externalRevision,
  } = workbenchEditor
  const { t } = useWorkbenchI18n()
  const { messageLatest } = useStableWorkbenchMessageTranslate()
  const onCursorPositionLatest = useLatest(onCursorPositionChange)
  const editorContentLatest = useLatest(editorContent)
  const editorRef = useRef<CodeMirrorEditorHandle>(null)
  const { appliedNavigationRequestIdRef, handledFocusRequestIdRef } = group
  const [isFindOpen, setIsFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findReplace, setFindReplace] = useState('')
  const [isFindReplaceOpen, setIsFindReplaceOpen] = useState(false)
  const [findOptions, setFindOptions] = useState(DefaultWorkbenchEditorFindOptions)
  const [findStatus, setFindStatus] = useState(EmptyWorkbenchEditorFindStatus)
  /** 每次要求查找框拿焦点并全选就加一。 */
  const [findFocusRequest, setFindFocusRequest] = useState(0)
  const [isGoToLineOpen, setIsGoToLineOpen] = useState(false)
  const [markdownPreviewPaths, setMarkdownPreviewPaths] = useState<ReadonlySet<string>>(
    () => new Set()
  )
  const timers = useTimerScope('EditorPanel')
  const navigationOwnerRef = useRef<Nullable<object>>(null)
  const pendingNavigationRef = useRef<Nullable<PendingEditorNavigation>>(null)
  const navigationFrameRef = useRef<Nullable<TimerLease>>(null)
  const navigationRequestLatest = useLatest(navigationRequest)
  const cancelNavigationFrame = useCallback((): void => {
    navigationFrameRef.current?.cancel()
    navigationFrameRef.current = null
  }, [])
  const [goToLineInput, setGoToLineInput] = useState('')
  const [externalConflictDialogOpen, setExternalConflictDialogOpen] = useState(false)
  const [dismissedExternalConflictKey, setDismissedExternalConflictKey] =
    useState<Nullable<string>>(null)
  const [tabContextMenu, setTabContextMenu] =
    useState<
      Nullable<{
        path: string
        x: number
        y: number
      }>
    >(null)
  const cursorPosition = useRef({ line: 1, column: 1 })
  const { symbolLocations } = group
  const activeDiagnosticIndex = useRef(-1)
  const onActiveProblemIdChangeLatest = useLatest(onActiveProblemIdChange)
  const lastSyncedProblemIdRef = useRef<Nullable<string>>(null)

  // 编辑器 chunk 较大：让空闲期预热承担解析成本；若用户立刻点文件，lazy 仍会立即复用同一请求。
  useEffect(() => {
    if (selectedFile || !window.requestIdleCallback) return undefined

    const handle = window.requestIdleCallback(() => {
      void loadCodeMirrorEditorModule().catch((error) => {
        Log.tag('workbench-editor-panel').debug('空闲期预热编辑器失败', { error })
      })
    })
    return () => window.cancelIdleCallback(handle)
  }, [selectedFile])

  const selectedLanguage = selectedFile ? fileLanguage(selectedFile.path) : ''
  const selectedImagePreview = selectedFile?.imagePreview
  // 截断打开的文件只有前一部分正文，跟 HEAD 全文比会把后面整段算成删除：不标。
  const gitHeadContent = useWorkbenchGitHeadContent({
    projectRoot,
    path:
      selectedFile && !selectedFile.truncated && !selectedImagePreview ? selectedFile.path : null,
    revision: gitStateRevision,
  })
  const selectedPackageManager = useMemo(
    () =>
      selectedFilePath
        ? inferWorkbenchPackageManagerForPackageJsonPath(
            selectedFilePath,
            projectContextIndex.files,
            packageManager
          )
        : packageManager,
    [packageManager, projectContextIndex.files, selectedFilePath]
  )
  const editorLineCount = useMemo(() => getWorkbenchEditorLineCount(editorContent), [editorContent])
  // 查找栏开着才交给编辑器；同一组值保持同一个对象，编辑器据此判断查找词或开关项有没有变。
  const findRequest = useMemo<Nullable<WorkbenchEditorFindRequest>>(
    () => (isFindOpen ? { query: findQuery, replace: findReplace, ...findOptions } : null),
    [findOptions, findQuery, findReplace, isFindOpen]
  )
  const sortedFileDiagnostics = useMemo(
    () => sortWorkbenchFileDiagnostics(selectedFileDiagnostics),
    [selectedFileDiagnostics]
  )
  const applyDiagnosticSelection = useCallback(
    (index: number, problemId: Nullable<string>) => {
      activeDiagnosticIndex.current = index
      if (lastSyncedProblemIdRef.current === problemId) return

      lastSyncedProblemIdRef.current = problemId
      onActiveProblemIdChangeLatest.current?.(problemId)
    },
    [onActiveProblemIdChangeLatest]
  )
  const clearDiagnosticSelection = useCallback(() => {
    applyDiagnosticSelection(-1, null)
  }, [applyDiagnosticSelection])
  const syncDiagnosticSelectionFromCursor = useCallback(
    (line: number, column: number) => {
      if (!sortedFileDiagnostics.length) {
        clearDiagnosticSelection()
        return
      }

      const indexAtCursor = findWorkbenchDiagnosticIndexAtPosition(
        sortedFileDiagnostics,
        line,
        column
      )
      if (indexAtCursor < 0) return

      const problemId = selectedFilePath
        ? buildWorkbenchDiagnosticProblemId(selectedFilePath, sortedFileDiagnostics[indexAtCursor])
        : null
      applyDiagnosticSelection(indexAtCursor, problemId)
    },
    [applyDiagnosticSelection, clearDiagnosticSelection, selectedFilePath, sortedFileDiagnostics]
  )
  useEffect(() => {
    lastSyncedProblemIdRef.current = null
    activeDiagnosticIndex.current = -1
    onActiveProblemIdChangeLatest.current?.(null)
  }, [onActiveProblemIdChangeLatest, selectedFilePath])
  const handleCursorPositionChange = useCallback<
    NonNullable<WorkbenchEditorPanelWorkspaceProps['onCursorPositionChange']>
  >(
    (position) => {
      cursorPosition.current = position
      if (sortedFileDiagnostics.length)
        syncDiagnosticSelectionFromCursor(position.line, position.column)
      onCursorPositionChange?.(position)
    },
    [onCursorPositionChange, sortedFileDiagnostics.length, syncDiagnosticSelectionFromCursor]
  )
  const navigateSymbolLocation = useCallback(
    (location: WorkbenchLanguageServiceLocation) => {
      if (symbolLocations.navigate(location))
        onGoToDefinition(location.path, location.line, location.column)
    },
    [onGoToDefinition, symbolLocations]
  )
  useEffect(() => {
    syncDiagnosticSelectionFromCursor(cursorPosition.current.line, cursorPosition.current.column)
  }, [syncDiagnosticSelectionFromCursor])
  const navigateToDiagnostic = useCallback(
    (direction: 'next' | 'previous') => {
      if (!sortedFileDiagnostics.length) return

      const nextIndex = resolveWorkbenchDiagnosticNavigationIndex({
        diagnostics: sortedFileDiagnostics,
        activeIndex: activeDiagnosticIndex.current,
        line: cursorPosition.current.line,
        column: cursorPosition.current.column,
        direction,
      })
      if (nextIndex < 0) return

      const diagnostic = sortedFileDiagnostics[nextIndex]
      const problemId = selectedFilePath
        ? buildWorkbenchDiagnosticProblemId(selectedFilePath, diagnostic)
        : null
      applyDiagnosticSelection(nextIndex, problemId)
      editorRef.current?.moveToLine(diagnostic.range.startLine, diagnostic.range.startColumn)
      onCursorPositionLatest.current?.({
        line: diagnostic.range.startLine,
        column: diagnostic.range.startColumn,
      })
    },
    [applyDiagnosticSelection, onCursorPositionLatest, selectedFilePath, sortedFileDiagnostics]
  )
  const goToLineTarget = useMemo(
    () => parseWorkbenchGoToLineInput(goToLineInput, editorLineCount),
    [editorLineCount, goToLineInput]
  )
  const dirtyTabCount = useMemo(() => allOpenTabs.filter(isDirtyTab).length, [allOpenTabs])
  const selectedTab = useMemo(
    () => toNullable(openTabs.find((tab) => tab.path === selectedFilePath)),
    [openTabs, selectedFilePath]
  )
  const selectedExternalChange = toNullable(selectedTab?.externalChange)
  const selectedTabPinned = !!selectedTab && openTabs.indexOf(selectedTab) < pinnedTabCount
  // Git 追溯栏：开着就一直开着，换文件时查新文件的（截断打开的文件行号对不上，不查）。
  const gitBlameVisible = useSyncExternalStore(
    subscribeWorkbenchGitBlameVisible,
    isWorkbenchGitBlameVisible
  )
  const gitBlame = useWorkbenchGitBlame({
    projectRoot,
    path:
      gitBlameVisible && selectedFile && !selectedFile.truncated && !selectedImagePreview
        ? selectedFile.path
        : null,
    revision: gitStateRevision,
    savedAt: toNullable(selectedFile?.modifiedAt),
    // 按磁盘上的编码与换行符（Git 比的是提交里的字节），不按还没存下去的转换。
    format: selectedFile
      ? { encoding: selectedFile.encoding, eol: selectedFile.eol }
      : DefaultWorkbenchTextFormat,
    readContent: () => editorContentLatest.current,
  })
  const activeAuxiliaryTab = useMemo(
    () => toNullable(auxiliaryTabs.find((tab) => tab.active)),
    [auxiliaryTabs]
  )
  // 独占组（结构图、AI 改动）激活时标签栏只显示这一组；否则独占组的标签都不在普通标签栏里。
  const isolatedTabGroup = resolveIsolatedWorkbenchEditorTabGroup(auxiliaryTabs)
  const visibleAuxiliaryTabs = useMemo(
    () =>
      auxiliaryTabs.filter((tab) =>
        isolatedTabGroup
          ? tab.group === isolatedTabGroup
          : !tab.group || !IsolatedWorkbenchEditorTabGroups.has(tab.group)
      ),
    [auxiliaryTabs, isolatedTabGroup]
  )
  const hasEditorOverlayTab = !!(activeDiffItem || lightTab || activeAuxiliaryTab)
  const markdownPreviewAvailable =
    !hasEditorOverlayTab && isWorkbenchMarkdownPreviewPath(selectedFilePath)
  const markdownPreviewActive =
    markdownPreviewAvailable && !!selectedFilePath && markdownPreviewPaths.has(selectedFilePath)
  const appliedSourceRevealId = useRef<number | undefined>(undefined)
  useLayoutEffect(() => {
    if (
      !navigationRequest?.revealSource ||
      !selectedFilePath ||
      navigationRequest.path !== selectedFilePath ||
      appliedSourceRevealId.current === navigationRequest.id
    )
      return
    appliedSourceRevealId.current = navigationRequest.id
    if (!markdownPreviewActive) return
    setMarkdownPreviewPaths((current) => {
      const next = new Set(current)
      next.delete(selectedFilePath)
      return next
    })
  }, [markdownPreviewActive, navigationRequest, selectedFilePath])
  const codeEditorVisible =
    !!selectedFile && !selectedImagePreview && !hasEditorOverlayTab && !markdownPreviewActive
  const codeEditorPath = selectedFile?.path ?? null
  useLayoutEffect(() => {
    if (!codeEditorVisible) return
    const owner = {}
    navigationOwnerRef.current = owner
    return () => {
      if (navigationOwnerRef.current === owner) navigationOwnerRef.current = null
      if (pendingNavigationRef.current?.owner === owner) pendingNavigationRef.current = null
      cancelNavigationFrame()
    }
  }, [cancelNavigationFrame, codeEditorPath, codeEditorVisible, group.index, projectRoot])

  const schedulePendingNavigation = useCallback((): void => {
    const pending = pendingNavigationRef.current
    if (!pending || navigationOwnerRef.current !== pending.owner || !editorRef.current) return
    cancelNavigationFrame()
    const frame = timers.nextFrame(
      () => {
        if (navigationFrameRef.current === frame) navigationFrameRef.current = null
        if (
          pendingNavigationRef.current !== pending ||
          navigationOwnerRef.current !== pending.owner
        )
          return
        const editor = editorRef.current
        if (!editor) return
        let applied: boolean
        if (pending.kind === 'request') {
          const request = pending.request
          if (
            navigationRequestLatest.current?.id !== request.id ||
            appliedNavigationRequestIdRef.current === request.id
          )
            return
          const options = { focus: request.focus }
          if (request.endColumn) {
            const content = editorContentLatest.current
            const endLine = request.endLine ?? request.line
            applied = editor.selectRange(
              resolveWorkbenchTextOffset(content, request.line, request.column ?? 1),
              resolveWorkbenchTextOffset(content, endLine, request.endColumn),
              options
            )
          } else if (request.endLine)
            applied = editor.selectLines(request.line, request.endLine, options)
          else applied = editor.moveToLine(request.line, request.column, options)
          if (applied) appliedNavigationRequestIdRef.current = request.id
        } else {
          if ((navigationRequestLatest.current?.id ?? null) !== pending.navigationRequestId) return
          applied = editor.moveToLine(pending.line, pending.column)
          if (applied) {
            setIsGoToLineOpen(false)
            setGoToLineInput('')
          }
        }
        // 未ready不消费：真实view装入状态后的onReady会再次尝试，不按帧轮询。
        if (applied && pendingNavigationRef.current === pending) pendingNavigationRef.current = null
      },
      { label: 'workbench.editor.navigation' }
    )
    navigationFrameRef.current = frame
  }, [
    appliedNavigationRequestIdRef,
    cancelNavigationFrame,
    editorContentLatest,
    navigationRequestLatest,
    timers,
  ])

  const queueNavigationRequest = useCallback((): void => {
    cancelNavigationFrame()
    pendingNavigationRef.current = null
    const owner = navigationOwnerRef.current
    if (!owner || !navigationRequest || !codeEditorPath) return
    // 请求按实际文件交给一组；共享id只在handle确认已经执行后提交。
    if (navigationRequest.path && navigationRequest.path !== codeEditorPath) return
    if (appliedNavigationRequestIdRef.current === navigationRequest.id) return
    pendingNavigationRef.current = { owner, kind: 'request', request: navigationRequest }
    schedulePendingNavigation()
  }, [
    appliedNavigationRequestIdRef,
    cancelNavigationFrame,
    codeEditorPath,
    navigationRequest,
    schedulePendingNavigation,
  ])

  const selectedExternalConflictKey = useMemo(() => {
    if (!selectedExternalChange) return null

    return [
      selectedFilePath ?? '',
      selectedExternalChange.status,
      selectedExternalChange.diskFile?.modifiedAt ?? '',
      selectedExternalChange.diskFile?.size ?? '',
      selectedExternalChange.message ?? '',
    ].join(':')
  }, [selectedExternalChange, selectedFilePath])
  const canKeepLocalExternalConflict =
    selectedExternalChange?.status === 'modified' && !!selectedExternalChange.diskFile
  // 并排两组时只有当前组弹确认框（另一组照样有提示条），不会同时叠出两个。
  const shouldShowExternalConflictDialog =
    group.focused && selectedExternalChange?.status === 'modified'
  const quickOpenShortcut = formatWorkbenchShortcutHint(keymap['quick-open'])
  const problemsShortcut = formatWorkbenchShortcutHint(keymap['toggle-problems'])
  const gitShortcut = formatWorkbenchShortcutHint(keymap['toggle-changes'])

  function cancelPendingGoToLine(): void {
    if (pendingNavigationRef.current?.kind !== 'go-to-line') return
    pendingNavigationRef.current = null
    cancelNavigationFrame()
  }

  /** 打开查找栏：`seed` 是预填的查找词，`withReplace` 连替换行一起展开。已经开着就把焦点放回查找框。 */
  function openFindBar(seed?: string, withReplace = false): void {
    if (!selectedFile || selectedImagePreview || markdownPreviewActive) return

    cancelPendingGoToLine()
    setIsGoToLineOpen(false)
    if (seed) setFindQuery(seed)
    if (withReplace) setIsFindReplaceOpen(true)
    setIsFindOpen(true)
    setFindFocusRequest((request) => request + 1)
  }

  function closeFindBar(): void {
    setIsFindOpen(false)
    setFindStatus(EmptyWorkbenchEditorFindStatus)
    editorRef.current?.focus()
  }

  function toggleFindOption(option: keyof WorkbenchEditorFindOptions): void {
    setFindOptions((current) => ({ ...current, [option]: !current[option] }))
  }

  function openGoToLineBar(): void {
    if (!selectedFile || selectedImagePreview) return

    cancelPendingGoToLine()
    setIsFindOpen(false)
    setIsGoToLineOpen(true)
    setGoToLineInput('')
  }

  function closeGoToLineBar(): void {
    cancelPendingGoToLine()
    setIsGoToLineOpen(false)
    setGoToLineInput('')
    editorRef.current?.focus()
  }

  function submitGoToLine(): void {
    if (!goToLineTarget) return
    const owner = navigationOwnerRef.current
    if (!owner) return
    onNavigationPoint?.()
    cancelNavigationFrame()
    pendingNavigationRef.current = {
      owner,
      kind: 'go-to-line',
      ...goToLineTarget,
      navigationRequestId: navigationRequestLatest.current?.id ?? null,
    }
    schedulePendingNavigation()
  }

  function openTabContextMenu(path: string, event: MouseEvent): void {
    event.preventDefault()
    event.stopPropagation()
    setTabContextMenu({
      path,
      x: Math.max(8, Math.min(event.clientX, window.innerWidth - 188)),
      y: Math.max(8, Math.min(event.clientY, window.innerHeight - 168)),
    })
  }

  function runTabContextAction(action: () => void): void {
    setTabContextMenu(null)
    action()
  }

  function toggleMarkdownPreview(): void {
    if (!markdownPreviewAvailable || !selectedFilePath) return
    setIsFindOpen(false)
    setIsGoToLineOpen(false)
    setMarkdownPreviewPaths((current) => {
      const next = new Set(current)
      if (next.has(selectedFilePath)) next.delete(selectedFilePath)
      else next.add(selectedFilePath)
      return next
    })
  }

  useEffect(() => {
    // 代码编辑器换文件时自己报光标（换回来的文件回到上次的位置）；图片、Markdown 预览没有光标，从头算。
    if (!selectedFile || selectedImagePreview || markdownPreviewActive) {
      cursorPosition.current = { line: 1, column: 1 }
      onCursorPositionLatest.current?.({ line: 1, column: 1 })
    }
    // 查找栏跟着换过去的文件接着找（与 VS Code 一样不关）；「在选区中查找」的范围属于上一个文件，关掉。
    setFindOptions((current) =>
      current.inSelection ? { ...current, inSelection: false } : current
    )
    setIsGoToLineOpen(false)
    setGoToLineInput('')
  }, [selectedFilePath])

  useEffect(() => {
    queueNavigationRequest()
    return cancelNavigationFrame
  }, [cancelNavigationFrame, codeEditorVisible, queueNavigationRequest])

  // ⌘1 / ⌘2、拆分之后：把键盘焦点放进这一组的编辑器。这一组眼前没有编辑器（图片、Markdown 预览、Git 对比）
  // 时把键盘焦点从原来的地方拿走：留在另一组的编辑器或终端里的话，下一次按键（包括 ⌘W）还是落在那边。
  const { id: focusRequestId, groupIndex: focusRequestGroupIndex } = group.focusRequest
  useEffect(() => {
    if (focusRequestGroupIndex !== group.index) return
    if (handledFocusRequestIdRef.current === focusRequestId) return
    handledFocusRequestIdRef.current = focusRequestId
    const editor = editorRef.current
    if (editor) editor.focus()
    else if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  }, [focusRequestGroupIndex, focusRequestId, group.index, handledFocusRequestIdRef])

  // 命令面板里的代码动作交给当前组的编辑器；编辑区挂上之前发出的请求不补做。每一组都把请求记成看过的，
  // 只有当时的当前组去做：之后换了当前组，不会把这个旧请求在另一组里再做一遍。
  const handledEditorCommandRequestIdRef = useRef(editorCommandRequest?.id ?? null)
  const isFocusedGroup = group.focused
  useEffect(() => {
    if (
      !editorCommandRequest ||
      handledEditorCommandRequestIdRef.current === editorCommandRequest.id
    )
      return
    handledEditorCommandRequestIdRef.current = editorCommandRequest.id
    if (isFocusedGroup) editorRef.current?.runCommand(editorCommandRequest.command)
  }, [editorCommandRequest, isFocusedGroup])

  useEffect(() => {
    if (
      !shouldShowExternalConflictDialog ||
      !selectedExternalConflictKey ||
      selectedExternalConflictKey === dismissedExternalConflictKey
    )
      return

    setExternalConflictDialogOpen(true)
  }, [dismissedExternalConflictKey, selectedExternalConflictKey, shouldShowExternalConflictDialog])

  function setExternalConflictDialogState(open: boolean): void {
    setExternalConflictDialogOpen(open)
    if (!open && selectedExternalConflictKey) {
      setDismissedExternalConflictKey(selectedExternalConflictKey)
    }
  }

  function resolveExternalFileConflict(resolution: 'external' | 'local'): void {
    if (resolution === 'local' && !canKeepLocalExternalConflict) return

    if (selectedExternalConflictKey) {
      setDismissedExternalConflictKey(selectedExternalConflictKey)
    }
    setExternalConflictDialogOpen(false)
    onResolveExternalFileConflict(resolution)
  }

  const tabMenuOpen = isPresent(tabContextMenu)
  useDismissOnWindowInteract({
    enabled: tabMenuOpen,
    onDismiss: () => setTabContextMenu(null),
  })

  /** 关掉编辑区前台的那个标签：辅助标签、差异、轻量预览、文件。 */
  function closeActiveEditorTab(): void {
    if (activeAuxiliaryTab) {
      activeAuxiliaryTab.onClose?.()
      return
    }
    if (activeDiffItem) {
      onCloseDiffTab?.()
      return
    }
    if (lightTab) {
      lightTab.onClose()
      return
    }
    // 固定标签不随 ⌘W 关掉（什么也不做）：要关先取消固定。
    if (selectedFilePath && !selectedTabPinned) onCloseOpenFile(selectedFilePath)
  }

  /** `:wq` 等着关的文件：保存落定（不在保存中了）、而且确实存下了才关。 */
  const [closeAfterSavePath, setCloseAfterSavePath] = useState<Nullable<string>>(null)
  /** 轻量预览标签最近一次保存：`:wq` 等它的结果。 */
  const lightTabSaveRef = useRef<Nullable<Promise<unknown>>>(null)
  const lightTabLatest = useLatest(lightTab)

  /**
   * Vim 键位方案下在这一组的编辑器里敲的 `:q`、`:wq`、`:wa`。关标签走平常的关闭：固定的标签不关，没保存的
   * 改动先问。`:wq` 到这里时编辑器已经走过保存了，等它落定、存下了才关；没存下（外部改过、写盘失败，保存那边
   * 已经提示了）就留着。
   */
  function handleEditorVimCommand(command: WorkbenchEditorVimHostCommand): void {
    if (command === 'write-all') {
      onSaveAllOpenFiles()
      return
    }
    if (command === 'quit') {
      closeActiveEditorTab()
      return
    }
    if (!lightTab) {
      setCloseAfterSavePath(selectedFilePath)
      return
    }
    const closingId = lightTab.item.id
    void Promise.resolve(lightTabSaveRef.current).then((saved) => {
      const current = lightTabLatest.current
      if (saved !== false && current?.item.id === closingId) current.onClose()
    })
  }

  useEffect(() => {
    if (!closeAfterSavePath || isSavingFile) return

    setCloseAfterSavePath(null)
    if (closeAfterSavePath === selectedFilePath && !hasUnsavedChanges) closeActiveEditorTab()
  })

  // 两组都记下每一次请求，只有当前组去关：换了当前组之后，另一组不会把旧请求再执行一遍。独占组（结构图、
  // AI 改动）占着整个编辑区时，它们的标签在左边那组里，由左边那组关。
  const closesActiveTab = group.focused || !!isolatedTabGroup
  const handledCloseActiveTabRequestIdRef = useRef(closeActiveTabRequestId)
  useEffect(() => {
    if (handledCloseActiveTabRequestIdRef.current === closeActiveTabRequestId) return

    handledCloseActiveTabRequestIdRef.current = closeActiveTabRequestId
    if (closesActiveTab) closeActiveEditorTab()
  })

  return (
    <section className={styles.editorPanel}>
      <div className={styles.editorMain}>
        <EditorTabBar
          openTabs={isolatedTabGroup ? [] : openTabs}
          groupIndex={group.index}
          groupCount={group.count}
          onMoveTabToGroup={group.onMoveTabToGroup}
          previewTabPath={previewTabPath}
          pinnedTabCount={isolatedTabGroup ? 0 : pinnedTabCount}
          selectedFilePath={isolatedTabGroup ? null : selectedFilePath}
          selectedFile={hasEditorOverlayTab ? null : selectedFile}
          hasUnsavedChanges={hasEditorOverlayTab ? false : hasUnsavedChanges}
          canEditSelectedFile={hasEditorOverlayTab ? false : canEditSelectedFile}
          selectedFileEditMode={hasEditorOverlayTab ? null : selectedFileEditMode}
          onToggleSelectedFileEditMode={onToggleSelectedFileEditMode}
          isSavingFile={isSavingFile}
          dirtyTabCount={dirtyTabCount}
          autosaveFailures={autosaveFailures}
          gitDecorations={gitDecorations}
          diffTabItem={isolatedTabGroup ? null : activeDiffItem}
          lightTabItem={isolatedTabGroup ? null : lightTab?.item || null}
          auxiliaryTabItems={visibleAuxiliaryTabs}
          tabContextMenu={tabContextMenu}
          onOpenTabContextMenu={openTabContextMenu}
          onRunTabContextAction={runTabContextAction}
          onSelectOpenFile={onSelectOpenFile}
          onKeepOpenFile={onKeepOpenFile}
          onPinOpenFile={onPinOpenFile}
          onUnpinOpenFile={onUnpinOpenFile}
          onCloseOpenFile={onCloseOpenFile}
          onCloseOtherOpenFiles={onCloseOtherOpenFiles}
          onCloseAllOpenFiles={onCloseAllOpenFiles}
          onCloseUnmodifiedOpenFiles={onCloseUnmodifiedOpenFiles}
          onCloseOpenFilesToRight={onCloseOpenFilesToRight}
          onRevertOpenFile={onRevertOpenFile}
          onAddFileToChat={onAddFilesToChat ? (path) => onAddFilesToChat([path]) : undefined}
          onReorderOpenTabs={onReorderOpenTabs}
          onSelectDiffTab={() => undefined}
          onCloseDiffTab={onCloseDiffTab}
          onSelectLightTab={lightTab?.onSelect}
          onCloseLightTab={lightTab?.onClose}
          onSaveAllOpenFiles={onSaveAllOpenFiles}
          markdownPreviewAvailable={markdownPreviewAvailable}
          markdownPreviewActive={markdownPreviewActive}
          onToggleMarkdownPreview={toggleMarkdownPreview}
          ariaLabel={
            isolatedTabGroup === 'structure'
              ? t('workbench.logicGraphStructureView')
              : isolatedTabGroup === 'ai-changes'
                ? t('workbench.aiChangesTitle')
                : undefined
          }
          showWorkspaceActions={!isolatedTabGroup}
        />
        <Dialog
          open={!!shouldShowExternalConflictDialog && externalConflictDialogOpen}
          onOpenChange={setExternalConflictDialogState}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('workbench.externalFileConflictDialogTitle')}</DialogTitle>
              <DialogDescription>
                {selectedExternalChange?.status === 'modified'
                  ? t('workbench.externalFileConflictDialogDescription', {
                      path: selectedFilePath ?? '',
                    })
                  : (selectedExternalChange?.message ??
                    t('workbench.externalFileUnavailableDescription', {
                      path: selectedFilePath ?? '',
                    }))}
              </DialogDescription>
            </DialogHeader>
            {selectedExternalChange?.status === 'modified' && (
              <div className={styles.editorExternalConflictOptions}>
                <div className={styles.editorExternalConflictOption}>
                  <Text className={styles.editorExternalConflictOptionTitle}>
                    {t('workbench.externalFileConflictLocalOptionTitle')}
                  </Text>
                  <Text tone="secondary">
                    {t('workbench.externalFileConflictLocalOptionDescription')}
                  </Text>
                </div>
                <div className={styles.editorExternalConflictOption}>
                  <Text className={styles.editorExternalConflictOptionTitle}>
                    {t('workbench.externalFileConflictExternalOptionTitle')}
                  </Text>
                  <Text tone="secondary">
                    {t('workbench.externalFileConflictExternalOptionDescription')}
                  </Text>
                </div>
              </div>
            )}
            <DialogFooter>
              <Button variant="ghost" onClick={() => setExternalConflictDialogState(false)}>
                {t('common.cancel')}
              </Button>
              {selectedExternalChange?.status === 'modified' && (
                <Button
                  variant="outline"
                  disabled={!canKeepLocalExternalConflict}
                  onClick={() => resolveExternalFileConflict('local')}
                >
                  {t('workbench.keepLocalDraft')}
                </Button>
              )}
              <Button
                className={styles.editorDefaultActionButton}
                onClick={() => resolveExternalFileConflict('external')}
              >
                {t('workbench.useExternalVersion')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <div className={styles.editorViewport}>
          {debugTabsLayer}
          {activeAuxiliaryTab ? (
            <>{toNullable(activeAuxiliaryTab.content)}</>
          ) : activeDiffItem ? (
            <GitDiffEditorPanel
              projectRoot={projectRoot}
              item={activeDiffItem}
              workbenchTheme={workbenchTheme}
              focusFirstChangeRequestId={focusFirstChangeRequestId}
              hasUnsavedOpenTabs={chrome.hasUnsavedOpenTabs}
              onGitStateChanged={onGitStateChanged}
            />
          ) : lightTab ? (
            <WorkbenchLightFilePanel
              tab={lightTab.item}
              readOnly={lightTab.readOnly}
              workbenchTheme={workbenchTheme}
              onContentChange={lightTab.onContentChange}
              onSave={() => {
                lightTabSaveRef.current = Promise.resolve(lightTab.onSave())
              }}
              onVimCommand={handleEditorVimCommand}
            />
          ) : (
            <>
              {!!(
                isFindOpen &&
                selectedFile &&
                !selectedImagePreview &&
                !markdownPreviewActive
              ) && (
                <EditorFindBar
                  query={findQuery}
                  replace={findReplace}
                  options={findOptions}
                  status={findStatus}
                  replaceOpen={isFindReplaceOpen}
                  readOnly={!canEditSelectedFile || !!selectedFile.truncated}
                  focusRequest={findFocusRequest}
                  onQueryChange={setFindQuery}
                  onReplaceChange={setFindReplace}
                  onToggleOption={toggleFindOption}
                  onToggleReplace={() => setIsFindReplaceOpen((open) => !open)}
                  onFindNext={() => editorRef.current?.findNext()}
                  onFindPrevious={() => editorRef.current?.findPrevious()}
                  onReplace={() => editorRef.current?.replaceNext()}
                  onReplaceAll={() => editorRef.current?.replaceAll()}
                  onClose={closeFindBar}
                />
              )}
              {!!(isGoToLineOpen && selectedFile && !selectedImagePreview) && (
                <EditorGoToLineBar
                  goToLineInput={goToLineInput}
                  editorLineCount={editorLineCount}
                  goToLineTarget={goToLineTarget}
                  onGoToLineInputChange={(input) => {
                    cancelPendingGoToLine()
                    setGoToLineInput(input)
                  }}
                  onSubmit={submitGoToLine}
                  onClose={closeGoToLineBar}
                />
              )}
              {!!selectedExternalChange && (
                <div
                  className={styles.editorExternalChangeBanner}
                  data-status={selectedExternalChange.status}
                >
                  <WarningCircleIcon size={16} />
                  <div>
                    <Text className={styles.editorExternalChangeTitle}>
                      {selectedExternalChange.status === 'modified'
                        ? t('workbench.externalFileChangedTitle')
                        : selectedExternalChange.status === 'deleted'
                          ? t('workbench.externalFileDeletedTitle')
                          : t('workbench.externalFileUnavailableTitle')}
                    </Text>
                    <Text tone="secondary" truncate>
                      {selectedExternalChange.status === 'modified'
                        ? t('workbench.externalFileChangedDescription', {
                            path: selectedFilePath ?? '',
                          })
                        : selectedExternalChange.status === 'deleted'
                          ? t(
                              selectedImagePreview
                                ? 'workbench.externalImageDeletedDescription'
                                : 'workbench.externalFileDeletedDescription',
                              { path: selectedFilePath ?? '' }
                            )
                          : t('workbench.externalFileUnavailableDescription', {
                              path: selectedFilePath ?? '',
                            })}
                    </Text>
                  </div>
                  {canKeepLocalExternalConflict && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => resolveExternalFileConflict('local')}
                    >
                      {t('workbench.keepLocalDraft')}
                    </Button>
                  )}
                  {selectedExternalChange.status === 'deleted' && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => selectedFilePath && onCloseOpenFile(selectedFilePath)}
                    >
                      {t('workbench.closeDeletedFileTab')}
                    </Button>
                  )}
                  {!(selectedExternalChange.status === 'deleted' && selectedImagePreview) && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={isSavingFile}
                      onClick={() => resolveExternalFileConflict('external')}
                    >
                      {selectedExternalChange.status === 'modified'
                        ? t('workbench.useExternalVersion')
                        : selectedExternalChange.status === 'deleted'
                          ? t('workbench.restoreDeletedFile')
                          : t('workbench.reloadFromDisk')}
                    </Button>
                  )}
                </div>
              )}
              {!!selectedTab && (
                <EditorTextFormatNotice
                  tab={selectedTab}
                  disabled={isSavingFile}
                  onConvert={onConvertSelectedFileTextFormat}
                />
              )}
              <div className={styles.editorScroll}>
                {/* 问题计数浮在代码区右上角：放在滚动区里，不压住上面的查找栏、跳行栏和提示条。 */}
                {!!selectedFile && !selectedImagePreview && (
                  <EditorFileDiagnosticSummary
                    diagnostics={selectedFileDiagnostics}
                    onOpenProblems={onToggleProblems}
                    onNavigatePrevious={() => navigateToDiagnostic('previous')}
                    onNavigateNext={() => navigateToDiagnostic('next')}
                  />
                )}
                {selectedFile ? (
                  selectedImagePreview ? (
                    <WorkbenchImagePreview
                      path={selectedFile.path}
                      size={selectedFile.size}
                      preview={selectedImagePreview}
                    />
                  ) : markdownPreviewActive ? (
                    <Suspense fallback={null}>
                      <LazyWorkbenchMarkdownPreview
                        path={selectedFile.path}
                        content={editorContent}
                        onOpenProjectPath={(path) => onGoToDefinition(path, 1, 1)}
                      />
                    </Suspense>
                  ) : (
                    <Suspense fallback={null}>
                      <LazyCodeMirrorEditor
                        ref={editorRef}
                        projectRoot={projectRoot}
                        path={selectedFile.path}
                        language={selectedLanguage}
                        value={editorContent}
                        readEditorContent={readEditorContent}
                        readOnly={!canEditSelectedFile || selectedFile.truncated}
                        disabled={false}
                        projectContextIndex={projectContextIndex}
                        openTabs={allOpenTabs}
                        packageManager={selectedPackageManager}
                        workbenchTheme={workbenchTheme}
                        externalRevision={externalRevision}
                        gitHeadContent={gitHeadContent}
                        gitBlame={gitBlame}
                        onToggleGitBlame={toggleWorkbenchGitBlameVisible}
                        fileStates={group.fileStates}
                        onChange={onEditorContentChange}
                        onReady={schedulePendingNavigation}
                        onCursorPositionChange={handleCursorPositionChange}
                        onOpenFind={openFindBar}
                        onCloseFind={closeFindBar}
                        find={findRequest}
                        onFindStatusChange={setFindStatus}
                        onOpenGoToLine={openGoToLineBar}
                        onNavigateBack={onNavigateBack}
                        onNavigateForward={onNavigateForward}
                        onIndentationChange={onIndentationChange}
                        indentationRequest={indentationRequest}
                        onGoToDefinition={onGoToDefinition}
                        symbolLocations={symbolLocations.state}
                        onOpenSymbolLocations={symbolLocations.open}
                        onCloseSymbolLocations={symbolLocations.close}
                        onNavigateSymbolLocation={navigateSymbolLocation}
                        onApplyLanguageServiceRename={onApplyLanguageServiceRename}
                        onApplyLanguageServiceEdit={onApplyLanguageServiceEdit}
                        onRunPackageScript={onRunPackageScript}
                        onOpenFileHistory={(mode) => {
                          if (!selectedFile) return
                          void window.velarosWorkbenchHistoryWindow
                            .open({
                              projectRoot,
                              path: selectedFile.path,
                              mode,
                              currentContent: editorContent,
                              editable: canEditSelectedFile,
                            })
                            .catch(() =>
                              messageLatest.current.error({
                                title: t('workbench.fileHistoryRestoreUnavailable'),
                              })
                            )
                        }}
                        onAddToChat={
                          onAddFilesToChat ? () => onAddFilesToChat([selectedFile.path]) : undefined
                        }
                        onSave={onSaveSelectedFile}
                        onVimCommand={handleEditorVimCommand}
                      />
                    </Suspense>
                  )
                ) : (
                  <div className={styles.editorEmpty} data-embedded={!showTopBar}>
                    <div className={styles.editorEmptyCard}>
                      {showTopBar && (
                        <div className={styles.editorEmptyShortcuts}>
                          <div className={styles.editorEmptyShortcutRow}>
                            <Text>{t('workbench.globalSearchFiles')}</Text>
                            <kbd>{quickOpenShortcut}</kbd>
                          </div>
                          <div className={styles.editorEmptyShortcutRow}>
                            <Text>{t('workbench.editorEmptyProblems')}</Text>
                            <kbd>{problemsShortcut}</kbd>
                          </div>
                          <div className={styles.editorEmptyShortcutRow}>
                            <Text>{t('workbench.editorEmptyGit')}</Text>
                            <kbd>{gitShortcut}</kbd>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  )
}
