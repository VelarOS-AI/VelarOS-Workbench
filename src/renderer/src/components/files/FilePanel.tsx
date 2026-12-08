import {
  type MouseEvent,
  type ReactElement,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  ArrowClockwiseIcon,
  ArrowsInLineVerticalIcon,
  ArrowsOutLineVerticalIcon,
  ChatCircleTextIcon,
  ClipboardTextIcon,
  ClockCounterClockwiseIcon,
  CopyIcon,
  CopySimpleIcon,
  FilePlusIcon,
  FilesIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  GitBranchIcon,
  HammerIcon,
  MagnifyingGlassIcon,
  PencilSimpleIcon,
  PlayIcon,
  ScissorsIcon,
  SignOutIcon,
  TerminalWindowIcon,
  TrashIcon,
} from '@phosphor-icons/react'
import type { WorkbenchProjectSearchEngineOptions } from '@renderer/hooks/useWorkbenchProjectSearchEngine'
import type { WorkbenchProjectSearchPanelModel } from '@renderer/hooks/useWorkbenchProjectSearchPanel'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'
import { isWorkbenchVelarFilePath } from '@renderer/models/commands/workbenchVelarFileCommand'
import type { WorkbenchEditorOpenTabIntent } from '@renderer/models/editor/workbenchEditorGroups'
import { isUnresolvedTreeSymlink } from '@renderer/models/files/fileTree.model'
import {
  getWorkbenchFileTreeShortcutAction,
  selectTopLevelTreeEntries,
} from '@renderer/models/files/workbenchTreeMutation'
import type { WorkbenchGitDecorationMap } from '@renderer/models/git/workbenchGitModel'
import type { WorkbenchProject } from '@renderer/models/project/workbenchProjects'
import { isSameOrChildPath, ROOT_PATH } from '@renderer/models/shared/workbenchUtils'

import { IconButton } from '@velaros-ai/ui/primitives/buttons/IconButton'
import { Button } from '@velaros-ai/ui/primitives/buttons/Button'
import { Paragraph } from '@velaros-ai/ui/primitives/display/Paragraph'
import { ScrollArea } from '@velaros-ai/ui/primitives/layout/ScrollArea'
import { Input } from '@velaros-ai/ui/primitives/forms/Input'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@velaros-ai/ui/primitives/overlays/Dialog'
import { currentPlatform as systemPlatformCompatibility } from '@velaros-ai/velaros/core/platform'
import { AppError } from '@velaros-ai/velaros/core/error'

import {
  type WorkbenchDirectoryEntry,
  type WorkbenchSearchEntriesResult,
} from '@shared/contracts/workbench'

import styles from '../../styles/workbenchPageStyles'
import { useLatest } from '../../support/genericHooks'
import { lazyWithPreload, preloadWhenIdle } from '../../support/lazyWithPreload'
import {
  WorkbenchContextMenu,
  type WorkbenchContextMenuAction,
} from '../chrome/WorkbenchContextMenu'

import {
  createTreeEntry,
  deleteSelectedTreeEntries,
  FileTree,
  type FileTreeApi,
  isTreeEntryInMultiSelection,
  resolveTreeChatFilePaths,
} from './FileTree'

// 搜索面板（搜索、替换与结果列表）不进工作区外壳包：空闲时预先加载，第一次打开搜索时一般已经就绪。
const LazyProjectSearchView = lazyWithPreload(
  async () => (await import('./ProjectSearchView')).ProjectSearchView
)

export interface WorkbenchFilePanelTreeProps {
  project: WorkbenchProject
  rootEntries: WorkbenchDirectoryEntry[]
  selectedEntryPath: Nullable<string>
  /** 定位请求的计数（见 useWorkbenchTreeController）：变了就把选中项滚进视野。 */
  revealRevision: number
  expandedPaths: Set<string>
  childrenByPath: Map<string, WorkbenchDirectoryEntry[]>
  pendingDeletePaths: readonly string[]
  isLoadingTree: boolean
  isMutatingTree: boolean
  gitDecorations: WorkbenchGitDecorationMap
}

export interface WorkbenchFilePanelSearchProps
  extends Pick<
    WorkbenchProjectSearchEngineOptions,
    'openTabs' | 'replaceOpenTabContents' | 'onOpenMatch'
  > {
  /** 输入框里的查找词：按文件名找（searchResult）与项目内容搜索共用。 */
  searchQuery: string
  searchResult: Nullable<WorkbenchSearchEntriesResult>
  /** 查找词不是空白：结果盖住文件树。 */
  searchActive: boolean
  /** 搜索面板开没开、表单里的条件（跟着页面走，切面板不丢）。 */
  projectSearch: WorkbenchProjectSearchPanelModel
}

export interface WorkbenchFilePanelHandlersProps {
  onSelectEntryPath: (path: Nullable<string>) => void
  onCreateEntry: (
    type: WorkbenchDirectoryEntry['type'],
    parentEntry: Nullable<WorkbenchDirectoryEntry>,
    name: string
  ) => Promise<Nullable<WorkbenchDirectoryEntry>>
  onRenameEntry: (
    entry: WorkbenchDirectoryEntry,
    name: string
  ) => Promise<Nullable<WorkbenchDirectoryEntry>>
  onDeleteEntries: (entries: WorkbenchDirectoryEntry[]) => Promise<void>
  onUndoDeleteEntries: () => Promise<void>
  onCancelPendingDelete: () => void
  onMoveEntries: (
    entries: WorkbenchDirectoryEntry[],
    parentEntry: Nullable<WorkbenchDirectoryEntry>,
    index: number
  ) => Promise<void>
  onSearchQueryChange: (query: string) => void
  onRefreshProject: () => void
  onReloadProject?: () => void
  onCloseProject?: () => void
  onOpenProjectTerminal?: () => void
  /** 打开按文件名找到的条目：单击是预览标签，双击、回车是普通标签。 */
  onOpenSearchEntry: (entry: WorkbenchDirectoryEntry, intent?: WorkbenchEditorOpenTabIntent) => void
  onSetDirectoryOpen: (path: string, open: boolean) => void
  onSetDirectoryBranchOpen: (path: string, open: boolean) => Promise<void>
  /** 单击文件树里的文件：以预览标签打开。 */
  onSelectFile: (path: string) => void
  /** 双击文件、新建文件：打开成普通标签。 */
  onOpenFile: (path: string) => void
  onOpenFileHistory?: (path: string, mode: 'local' | 'git') => void | Promise<void>
  onOpenDirectoryHistory?: (path: string) => void | Promise<void>
  onRunFile?: (path: string) => void
  onBuildFile?: (path: string) => void
  getProjectTaskItems?: (entry: WorkbenchDirectoryEntry) => WorkbenchContextMenuAction[]
  /** 右键「添加到聊天」：把文件作为引用挂到聊天输入框（只挂路径，一次可以挂一组多选的文件）。 */
  onAddFilesToChat?: (paths: readonly string[]) => void
  /** 复制（粘贴、创建副本）到 `parentEntry` 里，null 是项目根。 */
  onCopyEntries?: (
    entries: WorkbenchDirectoryEntry[],
    parentEntry: Nullable<WorkbenchDirectoryEntry>
  ) => Promise<void>
  /** 在访达（资源管理器）里显示这个绝对路径。 */
  onRevealEntry?: (absolutePath: string) => void
}

/** 文件树的剪贴板：复制或剪切了哪些项，粘贴时复制或移动过去。只在工作台里用，不碰系统剪贴板。 */
interface FileTreeClipboard {
  mode: 'copy' | 'cut'
  entries: WorkbenchDirectoryEntry[]
}

const isApplePlatform = /Mac|iPhone|iPad/u.test(navigator.platform)
const PrimaryKeyLabel = isApplePlatform ? '⌘' : 'Ctrl+'
const RevealInSystemLabelKey = isApplePlatform
  ? 'workbench.revealInFinder'
  : navigator.platform.startsWith('Win')
    ? 'workbench.revealInExplorer'
    : 'workbench.openContainingFolder'

export function resolveWorkbenchEntryAbsolutePath(projectRoot: string, entryPath: string): string {
  return entryPath === ROOT_PATH
    ? projectRoot
    : systemPlatformCompatibility.joinPathText(projectRoot, entryPath)
}

interface FilePanelProps {
  showHeader?: boolean
  projectName?: string
  tree: WorkbenchFilePanelTreeProps
  search: WorkbenchFilePanelSearchProps
  handlers: WorkbenchFilePanelHandlersProps
}

export function FilePanel({
  showHeader = true,
  projectName,
  tree: {
    project,
    rootEntries,
    selectedEntryPath,
    revealRevision,
    expandedPaths,
    childrenByPath,
    pendingDeletePaths,
    isLoadingTree,
    isMutatingTree,
    gitDecorations,
  },
  search: {
    searchQuery,
    searchResult,
    searchActive,
    projectSearch,
    openTabs,
    replaceOpenTabContents,
    onOpenMatch,
  },
  handlers: {
    onSelectEntryPath,
    onCreateEntry,
    onRenameEntry,
    onDeleteEntries,
    onUndoDeleteEntries,
    onCancelPendingDelete,
    onMoveEntries,
    onSearchQueryChange,
    onRefreshProject,
    onReloadProject,
    onCloseProject,
    onOpenProjectTerminal,
    onOpenSearchEntry,
    onSetDirectoryOpen,
    onSetDirectoryBranchOpen,
    onSelectFile,
    onOpenFile,
    onOpenFileHistory,
    onOpenDirectoryHistory,
    onRunFile,
    onBuildFile,
    getProjectTaskItems,
    onAddFilesToChat,
    onCopyEntries,
    onRevealEntry,
  },
}: FilePanelProps): ReactElement {
  const { t } = useWorkbenchI18n()
  const filePanelRef = useRef<HTMLElement>(null)
  const treeScrollRef = useRef<HTMLDivElement>(null)
  const treeApiRef = useRef<FileTreeApi>(null)
  const [contextMenu, setContextMenu] =
    useState<
      LooseOptional<{
        x: number
        y: number
        entry: WorkbenchDirectoryEntry
        actionEntries: WorkbenchDirectoryEntry[]
        /** 「添加到聊天」要挂的文件：右键时就定下来，点在多选里是整组里的文件。 */
        chatFilePaths: string[]
      }>
    >(null)
  const [treeClipboard, setTreeClipboard] = useState<Nullable<FileTreeClipboard>>(null)
  const [renameDraft, setRenameDraft] = useState<string | null>(null)
  const [renameError, setRenameError] = useState<string | null>(null)
  const [renaming, setRenaming] = useState(false)
  useEffect(() => preloadWhenIdle([LazyProjectSearchView]), [])
  const rootTreeEntry = useMemo(
    () =>
      ({
        name: projectName ?? project.name,
        path: ROOT_PATH,
        type: 'directory',
        size: null,
        modifiedAt: null,
        hasChildren: true,
      }) satisfies WorkbenchDirectoryEntry,
    [project.name, projectName]
  )
  const treeEntries = useMemo(() => [rootTreeEntry], [rootTreeEntry])
  const treeChildren = useMemo(
    () =>
      childrenByPath.get(ROOT_PATH) === rootEntries
        ? childrenByPath
        : new Map(childrenByPath).set(ROOT_PATH, rootEntries),
    [childrenByPath, rootEntries]
  )
  const isPendingDelete = useCallback(
    (path: string) => pendingDeletePaths.some((pending) => isSameOrChildPath(path, pending)),
    [pendingDeletePaths]
  )

  async function renameProject(): Promise<void> {
    if (renameDraft === null || renaming) return
    setRenaming(true)
    setRenameError(null)
    try {
      if (await window.velarosWorkbenchProjectHub.renameProject(project.rootPath, renameDraft)) {
        setRenameDraft(null)
      } else {
        setRenameError(t('workbench.invalidProjectDisplayName'))
      }
    } catch (error) {
      setRenameError(AppError.getMessage(error))
    } finally {
      setRenaming(false)
    }
  }
  /**
   * 右键或快捷键作用的一组项：右键点在多选里（或用快捷键）是整组，否则是右键的那一项；不含项目根，已经在选中的
   * 目录里面的子项去掉（复制目录本来就带着它们）。
   */
  const resolveActionEntries = (
    tree: Nullable<FileTreeApi>,
    entry?: WorkbenchDirectoryEntry
  ): WorkbenchDirectoryEntry[] => {
    const entries =
      entry && !isTreeEntryInMultiSelection(tree, entry.path)
        ? [entry]
        : (tree?.selectedNodes.map((node) => node.data.entry) ?? [])
    return selectTopLevelTreeEntries(
      entries.filter(
        (candidate) => candidate.path !== ROOT_PATH && !isPendingDelete(candidate.path)
      )
    )
  }
  const parentDirectoryOf = (entry: WorkbenchDirectoryEntry): WorkbenchDirectoryEntry => {
    const cut = entry.path.lastIndexOf('/')
    if (cut < 0) return rootTreeEntry
    const path = entry.path.slice(0, cut)
    return (
      treeApiRef.current?.get(path)?.data.entry ?? {
        ...rootTreeEntry,
        name: path.slice(path.lastIndexOf('/') + 1),
        path,
      }
    )
  }
  /** 粘贴到哪：目录就是它自己，文件是它所在的目录，什么都没选时是项目根。 */
  const pasteTargetOf = (entry: Nullable<WorkbenchDirectoryEntry>): WorkbenchDirectoryEntry =>
    !entry ? rootTreeEntry : entry.type === 'directory' ? entry : parentDirectoryOf(entry)
  const toParentArgument = (target: WorkbenchDirectoryEntry): Nullable<WorkbenchDirectoryEntry> =>
    target.path === ROOT_PATH ? null : target

  const clipEntries = (
    mode: FileTreeClipboard['mode'],
    entries: WorkbenchDirectoryEntry[]
  ): void => {
    if (entries.length > 0) setTreeClipboard({ mode, entries })
  }
  const pasteInto = async (target: WorkbenchDirectoryEntry): Promise<void> => {
    if (!treeClipboard) return
    if (treeClipboard.mode === 'cut') {
      setTreeClipboard(null)
      await onMoveEntries(treeClipboard.entries, toParentArgument(target), 0)
    } else {
      await onCopyEntries?.(treeClipboard.entries, toParentArgument(target))
    }
  }
  /** 每一项复制一份放在它自己所在的目录里（重名时主进程取「名字 copy」）。 */
  const duplicateEntries = async (entries: WorkbenchDirectoryEntry[]): Promise<void> => {
    for (const entry of entries)
      await onCopyEntries?.([entry], toParentArgument(parentDirectoryOf(entry)))
  }
  const treeClipboardActionsLatest = useLatest({
    copy: () => clipEntries('copy', resolveActionEntries(treeApiRef.current)),
    cut: () => clipEntries('cut', resolveActionEntries(treeApiRef.current)),
    paste: () => pasteInto(pasteTargetOf(treeApiRef.current?.mostRecentNode?.data.entry ?? null)),
    duplicate: () => duplicateEntries(resolveActionEntries(treeApiRef.current)),
  })

  const handleTreeApiChange = useCallback((api: Nullable<FileTreeApi>): void => {
    treeApiRef.current = api || null
  }, [])

  useEffect(() => {
    function isEditableShortcutTarget(target: Nullable<EventTarget>): boolean {
      return (
        target instanceof HTMLElement &&
        !!target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]')
      )
    }

    function handleFilePanelKeyDown(event: KeyboardEvent): void {
      const panel = filePanelRef.current
      if (!panel) return

      const targetNode = event.target instanceof Node ? event.target : null
      const activeElement = document.activeElement
      const targetInside = targetNode ? panel.contains(targetNode) : false
      const focusInside = activeElement ? panel.contains(activeElement) : false
      if (!targetInside && !focusInside) return

      if (isEditableShortcutTarget(event.target)) return

      const action = getWorkbenchFileTreeShortcutAction(event)
      if (!action) return

      event.preventDefault()
      event.stopPropagation()

      const treePanel = treeScrollRef.current
      const treeTargetInside = !!(targetNode && treePanel?.contains(targetNode))
      const treeFocusInside = !!(activeElement && treePanel?.contains(activeElement))
      const inTree = !searchActive && (treeTargetInside || treeFocusInside)
      const clipboardActions = treeClipboardActionsLatest.current
      if (action === 'delete-selected') {
        if (inTree) deleteSelectedTreeEntries(treeApiRef.current)
      } else if (action === 'undo-delete') {
        void onUndoDeleteEntries()
      } else if (inTree) {
        if (action === 'copy-selected') clipboardActions.copy()
        else if (action === 'cut-selected') clipboardActions.cut()
        else if (action === 'paste') void clipboardActions.paste()
        else void clipboardActions.duplicate()
      }
    }

    window.addEventListener('keydown', handleFilePanelKeyDown, true)
    return () => window.removeEventListener('keydown', handleFilePanelKeyDown, true)
  }, [onUndoDeleteEntries, searchActive, treeClipboardActionsLatest])

  function openContextMenu(entry: WorkbenchDirectoryEntry, event: MouseEvent): void {
    event.preventDefault()
    event.stopPropagation()
    // 文件树多选只作用于树行，搜索结果有自己的选中项。
    const tree = searchActive && projectSearch.isOpen ? null : treeApiRef.current
    if (!isTreeEntryInMultiSelection(tree, entry.path)) onSelectEntryPath(entry.path)
    setContextMenu({
      x: event.clientX,
      y: event.clientY,
      entry,
      actionEntries: resolveActionEntries(tree, entry),
      chatFilePaths: resolveTreeChatFilePaths(tree, entry),
    })
  }

  function openRootContextMenu(event: MouseEvent): void {
    // 顶栏下拉面板用 portal 渲染，右键事件仍会沿 React 树冒泡到这里。
    const target = event.target
    if (!(target instanceof Element) || !event.currentTarget.contains(target)) return
    // 文件树与搜索结果里的行各有各的菜单。
    if (target.closest('button, [data-tree-path], [data-search-row]')) return

    event.preventDefault()
    setContextMenu({
      x: event.clientX,
      y: event.clientY,
      entry: rootTreeEntry,
      actionEntries: [],
      chatFilePaths: [],
    })
  }

  // 右键的那一项决定落在哪个目录（根目录与空白处的菜单对应工程根），不看树里当前聚焦或选中的是谁。
  function createEntryFromContext(type: WorkbenchDirectoryEntry['type']): void {
    if (!contextMenu) return

    void createTreeEntry({
      treeRef: treeApiRef,
      type,
      anchorEntry: contextMenu.entry,
      childrenByPath,
      onCreateEntry,
      onOpenFile,
    })
  }

  const treeContent = (
    <>
      <FileTree
        entries={treeEntries}
        selectedPath={selectedEntryPath}
        revealRevision={revealRevision}
        expandedPaths={expandedPaths}
        childrenByPath={treeChildren}
        gitDecorations={gitDecorations}
        isMutatingTree={isMutatingTree}
        isPendingDelete={isPendingDelete}
        onTreeApiChange={handleTreeApiChange}
        onSetDirectoryOpen={onSetDirectoryOpen}
        onSelectEntryPath={onSelectEntryPath}
        onSelectFile={onSelectFile}
        onOpenFile={onOpenFile}
        onContextMenuEntry={openContextMenu}
        onRenameEntry={onRenameEntry}
        onDeleteEntries={onDeleteEntries}
        onMoveEntries={onMoveEntries}
      />
      {!rootEntries.length && expandedPaths.has(ROOT_PATH) && !isLoadingTree && (
        <Paragraph spacing="none" tone="secondary" className={styles.panelEmpty}>
          {t('workbench.noFiles')}
        </Paragraph>
      )}
    </>
  )
  const treeBody = (
    <div className={styles.filePanelBody} hidden={projectSearch.isOpen && searchActive}>
      <ScrollArea
        ref={treeScrollRef}
        className={styles.treeScroll}
        aria-label={t('workbench.files')}
        onContextMenu={openRootContextMenu}
      >
        {treeContent}
      </ScrollArea>
    </div>
  )

  const projectTaskItems = contextMenu ? (getProjectTaskItems?.(contextMenu.entry) ?? []) : []
  return (
    <aside ref={filePanelRef} className={styles.filePanel}>
      {showHeader && (
        <div
          className={styles.filePanelProjectHeader}
          title={project.rootPath}
          onContextMenu={openRootContextMenu}
        >
          <span className={styles.filePanelViewTitle}>{t('workbench.projectView')}</span>
          <IconButton
            variant="ghost"
            size="icon-sm"
            className={styles.filePanelProjectAction}
            title={t('workbench.searchFiles')}
            label={t('workbench.searchFiles')}
            data-active={projectSearch.isOpen || undefined}
            onClick={projectSearch.togglePanel}
          >
            <MagnifyingGlassIcon size={14} />
          </IconButton>
        </div>
      )}
      {projectSearch.isOpen && (
        <Suspense fallback={null}>
          <LazyProjectSearchView
            panel={projectSearch}
            query={searchQuery}
            onQueryChange={onSearchQueryChange}
            searchActive={searchActive}
            searchResult={searchResult}
            isPendingDelete={isPendingDelete}
            projectRoot={project.rootPath}
            openTabs={openTabs}
            replaceOpenTabContents={replaceOpenTabContents}
            onOpenMatch={onOpenMatch}
            gitDecorations={gitDecorations}
            selectedEntryPath={selectedEntryPath}
            onOpenEntry={onOpenSearchEntry}
            onRootContextMenu={openRootContextMenu}
            onEntryContextMenu={openContextMenu}
          />
        </Suspense>
      )}
      {treeBody}
      {!!contextMenu && isPendingDelete(contextMenu.entry.path) && (
        <WorkbenchContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          ariaLabel={contextMenu.entry.name}
          compact
          onDismiss={() => setContextMenu(null)}
          items={[
            {
              id: 'cancel-delete',
              label: t('workbench.cancelDeleteEntry'),
              icon: <ClockCounterClockwiseIcon size={14} />,
              onSelect: onCancelPendingDelete,
            },
          ]}
        />
      )}
      {!!contextMenu && !isPendingDelete(contextMenu.entry.path) && (
        <WorkbenchContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          ariaLabel={contextMenu.entry.name}
          compact
          onDismiss={() => setContextMenu(null)}
          items={[
            ...(contextMenu.entry.path === ROOT_PATH
              ? [
                  {
                    id: 'rename-project',
                    label: t('workbench.renameProject'),
                    icon: <PencilSimpleIcon size={14} />,
                    onSelect: () => {
                      setRenameError(null)
                      setRenameDraft(rootTreeEntry.name)
                    },
                  },
                  {
                    id: 'reload-project',
                    label: t('workbench.reloadProject'),
                    icon: <ArrowClockwiseIcon size={14} />,
                    disabled: isLoadingTree || isMutatingTree,
                    onSelect: onReloadProject ?? onRefreshProject,
                  },
                ]
              : []),
            ...(contextMenu.chatFilePaths.length > 0
              ? [
                  {
                    id: 'add-to-chat',
                    label:
                      contextMenu.chatFilePaths.length > 1
                        ? t('workbench.addFilesToChat', {
                            count: contextMenu.chatFilePaths.length,
                          })
                        : t('workbench.editorContextAddToChat'),
                    icon: <ChatCircleTextIcon size={14} />,
                    disabled: !onAddFilesToChat,
                    onSelect: () => onAddFilesToChat?.(contextMenu.chatFilePaths),
                  },
                ]
              : []),
            ...(contextMenu.entry.type === 'file' &&
            isWorkbenchVelarFilePath(contextMenu.entry.path)
              ? [
                  {
                    id: 'run-file',
                    label: t('workbench.editorContextRun'),
                    icon: <PlayIcon size={14} />,
                    separatorBefore: contextMenu.chatFilePaths.length > 0,
                    disabled: !onRunFile,
                    onSelect: () => onRunFile?.(contextMenu.entry.path),
                  },
                  {
                    id: 'build-file',
                    label: t('workbench.editorContextBuild'),
                    icon: <HammerIcon size={14} />,
                    disabled: !onBuildFile,
                    onSelect: () => onBuildFile?.(contextMenu.entry.path),
                  },
                ]
              : []),
            ...(projectTaskItems.length > 0
              ? [
                  {
                    id: 'project-tasks',
                    label: t('workbench.projectToolActions'),
                    icon: <HammerIcon size={14} />,
                    separatorBefore: contextMenu.chatFilePaths.length > 0,
                    submenu: projectTaskItems,
                  },
                ]
              : []),
            {
              id: 'create-file',
              label: t('workbench.createFile'),
              icon: <FilePlusIcon size={14} />,
              separatorBefore:
                contextMenu.chatFilePaths.length > 0 ||
                projectTaskItems.length > 0 ||
                (contextMenu.entry.type === 'file' &&
                  isWorkbenchVelarFilePath(contextMenu.entry.path)),
              disabled: isMutatingTree,
              onSelect: () => createEntryFromContext('file'),
            },
            {
              id: 'create-directory',
              label: t('workbench.createDirectory'),
              icon: <FolderPlusIcon size={14} />,
              disabled: isMutatingTree,
              onSelect: () => createEntryFromContext('directory'),
            },
            ...(onRevealEntry
              ? [
                  {
                    id: 'reveal-in-system',
                    label: t(RevealInSystemLabelKey),
                    icon: <FolderOpenIcon size={14} />,
                    onSelect: () =>
                      onRevealEntry(
                        resolveWorkbenchEntryAbsolutePath(project.rootPath, contextMenu.entry.path)
                      ),
                  },
                ]
              : []),
            ...(onOpenFileHistory &&
            contextMenu.entry.type === 'file' &&
            !isUnresolvedTreeSymlink(contextMenu.entry)
              ? [
                  {
                    id: 'local-history',
                    label: t('workbench.editorContextLocalHistory'),
                    icon: <ClockCounterClockwiseIcon size={14} />,
                    separatorBefore: true,
                    onSelect: () => onOpenFileHistory(contextMenu.entry.path, 'local'),
                  },
                  {
                    id: 'git-history',
                    label: t('workbench.editorContextGitHistory'),
                    icon: <GitBranchIcon size={14} />,
                    onSelect: () => onOpenFileHistory(contextMenu.entry.path, 'git'),
                  },
                ]
              : []),
            ...(contextMenu.entry.type === 'directory'
              ? [
                  {
                    id: 'expand-all-folders',
                    label: t('workbench.treeExpandAll'),
                    icon: <ArrowsOutLineVerticalIcon size={14} />,
                    separatorBefore: true,
                    disabled: isLoadingTree || !contextMenu.entry.hasChildren,
                    onSelect: () => onSetDirectoryBranchOpen(contextMenu.entry.path, true),
                  },
                  {
                    id: 'collapse-all-folders',
                    label: t('workbench.treeCollapseAll'),
                    icon: <ArrowsInLineVerticalIcon size={14} />,
                    onSelect: () => onSetDirectoryBranchOpen(contextMenu.entry.path, false),
                  },
                ]
              : []),
            ...(onOpenDirectoryHistory &&
            contextMenu.entry.type === 'directory' &&
            !contextMenu.entry.symlink
              ? [
                  {
                    id: 'directory-history',
                    label: t('workbench.editorContextLocalHistory'),
                    icon: <ClockCounterClockwiseIcon size={14} />,
                    separatorBefore: true,
                    onSelect: () => onOpenDirectoryHistory(contextMenu.entry.path),
                  },
                ]
              : []),
            {
              id: 'search-project',
              label: t('workbench.searchFiles'),
              icon: <MagnifyingGlassIcon size={14} />,
              separatorBefore: true,
              onSelect: () => projectSearch.openPanel(),
            },
            ...(contextMenu.entry.path === ROOT_PATH
              ? []
              : [
                  {
                    id: 'refresh-project',
                    label: t('workbench.refreshFiles'),
                    icon: <ArrowClockwiseIcon size={14} />,
                    disabled: isLoadingTree || isMutatingTree,
                    onSelect: onRefreshProject,
                  },
                ]),
            ...(onCopyEntries
              ? [
                  {
                    id: 'cut-entry',
                    label: t('workbench.cutEntry'),
                    icon: <ScissorsIcon size={14} />,
                    shortcut: `${PrimaryKeyLabel}X`,
                    separatorBefore: true,
                    disabled: isMutatingTree || contextMenu.entry.path === ROOT_PATH,
                    onSelect: () => clipEntries('cut', contextMenu.actionEntries),
                  },
                  {
                    id: 'copy-entry',
                    label: t('workbench.copyEntry'),
                    icon: <CopySimpleIcon size={14} />,
                    shortcut: `${PrimaryKeyLabel}C`,
                    disabled: contextMenu.entry.path === ROOT_PATH,
                    onSelect: () => clipEntries('copy', contextMenu.actionEntries),
                  },
                  {
                    id: 'paste-entry',
                    label: t('workbench.pasteEntry'),
                    icon: <ClipboardTextIcon size={14} />,
                    shortcut: `${PrimaryKeyLabel}V`,
                    disabled: isMutatingTree || !treeClipboard,
                    onSelect: () => pasteInto(pasteTargetOf(contextMenu.entry)),
                  },
                  {
                    id: 'duplicate-entry',
                    label: t('workbench.duplicateEntry'),
                    icon: <FilesIcon size={14} />,
                    shortcut: `${PrimaryKeyLabel}D`,
                    disabled: isMutatingTree || contextMenu.entry.path === ROOT_PATH,
                    onSelect: () => duplicateEntries(contextMenu.actionEntries),
                  },
                ]
              : []),
            {
              id: 'copy-relative-path',
              label: t('workbench.copyRelativePath'),
              icon: <CopyIcon size={14} />,
              disabled: contextMenu.entry.path === ROOT_PATH,
              separatorBefore: true,
              onSelect: () => navigator.clipboard.writeText(contextMenu.entry.path),
            },
            {
              id: 'copy-absolute-path',
              label: t('workbench.copyAbsolutePath'),
              icon: <CopyIcon size={14} />,
              onSelect: () =>
                navigator.clipboard.writeText(
                  resolveWorkbenchEntryAbsolutePath(project.rootPath, contextMenu.entry.path)
                ),
            },
            ...(contextMenu.entry.path === ROOT_PATH
              ? []
              : [
                  {
                    id: 'rename',
                    label: t('workbench.renameEntry'),
                    icon: <PencilSimpleIcon size={14} />,
                    disabled: isMutatingTree || contextMenu.entry.path === ROOT_PATH,
                    separatorBefore: true,
                    onSelect: () => {
                      void treeApiRef.current?.edit(contextMenu.entry.path)
                    },
                  },
                  {
                    id: 'delete',
                    label: t('workbench.deleteEntry'),
                    icon: <TrashIcon size={14} />,
                    disabled: isMutatingTree || contextMenu.entry.path === ROOT_PATH,
                    onSelect: () => onDeleteEntries(contextMenu.actionEntries),
                  },
                ]),
            ...(contextMenu.entry.path === ROOT_PATH && onOpenProjectTerminal
              ? [
                  {
                    id: 'open-project-terminal',
                    label: t('workbench.openProjectTerminal'),
                    icon: <TerminalWindowIcon size={14} />,
                    separatorBefore: true,
                    onSelect: onOpenProjectTerminal,
                  },
                ]
              : []),
            ...(contextMenu.entry.path === ROOT_PATH && onCloseProject
              ? [
                  {
                    id: 'close-project',
                    label: t('workbench.closeProject'),
                    icon: <SignOutIcon size={14} />,
                    separatorBefore: true,
                    onSelect: onCloseProject,
                  },
                ]
              : []),
          ]}
        />
      )}
      <Dialog
        open={renameDraft !== null}
        onOpenChange={(open) => {
          if (!open && !renaming) setRenameDraft(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('workbench.renameProject')}</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              void renameProject()
            }}
          >
            <Input
              aria-label={t('workbench.renameProject')}
              autoFocus
              maxLength={80}
              value={renameDraft ?? ''}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => setRenameDraft(event.target.value)}
              disabled={renaming}
            />
            {!!renameError && <p role="alert">{renameError}</p>}
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                disabled={renaming}
                onClick={() => setRenameDraft(null)}
              >
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={renaming || !renameDraft?.trim()}>
                {t('workbench.renameEntry')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </aside>
  )
}
