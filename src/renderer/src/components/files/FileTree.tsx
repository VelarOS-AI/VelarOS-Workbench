import {
  type MouseEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useWorkbenchDensity } from '@renderer/hooks/useWorkbenchPreferences'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'
import {
  buildTreeNodes,
  canDropTreeEntries,
  createOpenState,
  type FileTreeNodeData,
  getDefaultCreateName,
  isUnresolvedTreeSymlink,
  resolveEditedTreeEntryPath,
  resolveTreeCreateDirectoryPath,
  TREE_INDENT,
  TREE_OVERSCAN_COUNT,
} from '@renderer/models/files/fileTree.model'
import type { WorkbenchGitDecorationMap } from '@renderer/models/git/workbenchGitModel'
import { ROOT_PATH } from '@renderer/models/shared/workbenchUtils'
import { getWorkbenchFileTreeRowHeight } from '@renderer/models/workbenchPreferences'
import type { NodeApi, NodeRendererProps, TreeApi } from 'react-arborist'
import { Tree } from 'react-arborist'

import { isBlank, isEmpty } from '@velaros-ai/velaros/core'

import {
  type WorkbenchDirectoryEntry,
  type WorkbenchDirectoryEntrySymlink,
} from '@shared/contracts/workbench'

import { useFileTreeActions } from '../../hooks/useFileTreeActions'
import styles from '../../styles/workbenchPageStyles'
import { useLatest } from '../../support/genericHooks'

import { FileTreeRow, FileTreeRowRuntimeContext } from './FileTreeRow'

export type { FileTreeNodeData }

export type FileTreeApi = TreeApi<FileTreeNodeData>

interface FileTreeProps {
  entries: WorkbenchDirectoryEntry[]
  selectedPath: Nullable<string>
  /** 定位请求的计数：变了就把选中项滚进视野，哪怕选中项没变（用户滚走了、又定位到同一个文件）。 */
  revealRevision: number
  expandedPaths: Set<string>
  childrenByPath: Map<string, WorkbenchDirectoryEntry[]>
  gitDecorations: WorkbenchGitDecorationMap
  searchTerm?: string
  isMutatingTree: boolean
  isPendingDelete: (path: string) => boolean
  onTreeApiChange?: (api: Nullable<FileTreeApi>) => void
  onSetDirectoryOpen: (path: string, open: boolean) => void
  onSelectEntryPath: (path: Nullable<string>) => void
  /** 单击（或用键盘激活）文件：以预览标签打开。 */
  onSelectFile: (path: string) => void
  /** 双击文件：打开成普通标签。 */
  onOpenFile: (path: string) => void
  onContextMenuEntry: (entry: WorkbenchDirectoryEntry, event: MouseEvent) => void
  onRenameEntry: (
    entry: WorkbenchDirectoryEntry,
    name: string
  ) => Promise<Nullable<WorkbenchDirectoryEntry>>
  onDeleteEntries: (entries: WorkbenchDirectoryEntry[]) => Promise<void>
  onMoveEntries: (
    entries: WorkbenchDirectoryEntry[],
    parentEntry: Nullable<WorkbenchDirectoryEntry>,
    index: number
  ) => Promise<void>
}

function renderFileTreeNode(props: NodeRendererProps<FileTreeNodeData>): ReactElement {
  return <FileTreeRow {...props} />
}

/** Arborist 的默认拖拽预览会把同一目录再绘制一份，和原行叠在一起时看起来像重复条目。 */
function renderFileTreeDragPreview(): null {
  return null
}

function matchFileTreeSearch(node: NodeApi<FileTreeNodeData>, normalizedTerm: string): boolean {
  if (isBlank(normalizedTerm)) return true

  return (
    node.data.name.toLowerCase().includes(normalizedTerm) ||
    node.data.entry.path.toLowerCase().includes(normalizedTerm)
  )
}

export function FileTree({
  entries,
  selectedPath,
  revealRevision,
  expandedPaths,
  childrenByPath,
  gitDecorations,
  searchTerm = '',
  isMutatingTree,
  isPendingDelete,
  onTreeApiChange,
  onSetDirectoryOpen,
  onSelectEntryPath,
  onSelectFile,
  onOpenFile,
  onContextMenuEntry,
  onRenameEntry,
  onDeleteEntries,
  onMoveEntries,
}: FileTreeProps): ReactElement {
  const { t } = useWorkbenchI18n()
  const density = useWorkbenchDensity()
  const rowHeight = getWorkbenchFileTreeRowHeight(density)
  const treeRef = useRef<FileTreeApi>(null)
  const syncingOpenStateRef = useRef(false)

  const {
    setTreeShell,
    treeSize,
    setTreeRef,
    handleTreeContextMenuEntry,
    handleTreeActivate,
    handleTreeSelect,
    handleTreeToggle,
    handleTreeRename,
    handleTreeDelete,
    handleTreeMove,
  } = useFileTreeActions({
    treeRef,
    syncingOpenStateRef,
    isPendingDelete,
    onTreeApiChange,
    onSetDirectoryOpen,
    onSelectEntryPath,
    onSelectFile,
    onContextMenuEntry,
    onRenameEntry,
    onDeleteEntries,
    onMoveEntries,
  })

  const treeData = useMemo(
    () => buildTreeNodes(entries, childrenByPath, expandedPaths),
    [childrenByPath, entries, expandedPaths]
  )
  const [initialOpenState] = useState(() => createOpenState(expandedPaths))
  const normalizedSearchTerm = useMemo(() => searchTerm.trim().toLowerCase(), [searchTerm])
  const onOpenFileLatest = useLatest(onOpenFile)
  // 链接的目标在工程外或已不存在：打不开（单击也只是选中它）。
  const handleTreeOpenFile = useCallback(
    (entry: WorkbenchDirectoryEntry): void => {
      if (!isUnresolvedTreeSymlink(entry)) onOpenFileLatest.current(entry.path)
    },
    [onOpenFileLatest]
  )
  // @arch-guard:suspend velaros/code-style/prefer-meaningful-use-memo 理由：Context value 的引用稳定性用于阻止文件选择时刷新全部可见树行。
  const rowRuntime = useMemo(
    () => ({
      collapseDirectoryLabel: t('workbench.treeCollapseFolder'),
      expandDirectoryLabel: t('workbench.treeExpandFolder'),
      describeSymlink: (symlink: WorkbenchDirectoryEntrySymlink) =>
        t(
          symlink.targetState === 'inside'
            ? 'workbench.treeSymlinkInside'
            : symlink.targetState === 'outside'
              ? 'workbench.treeSymlinkOutside'
              : 'workbench.treeSymlinkMissing',
          { target: symlink.target }
        ),
      gitDecorations,
      isMutatingTree,
      isPendingDelete,
      onContextMenuEntry: handleTreeContextMenuEntry,
      onOpenFile: handleTreeOpenFile,
    }),
    [
      gitDecorations,
      handleTreeContextMenuEntry,
      handleTreeOpenFile,
      isMutatingTree,
      isPendingDelete,
      t,
    ]
  )
  const disableTreeEntryMutation = useCallback(
    (data: FileTreeNodeData) => isMutatingTree || data.entry.path === ROOT_PATH,
    [isMutatingTree]
  )
  // 拖到顶层条目之间或列表空白处时，Arborist 给的父节点是它自己的内部根节点（没有条目数据），
  // 那就是工程根目录。
  const disableTreeDrop = useCallback(
    ({
      parentNode,
      dragNodes,
    }: {
      parentNode: NodeApi<FileTreeNodeData>
      dragNodes: Array<NodeApi<FileTreeNodeData>>
    }): boolean => isMutatingTree || !canDropTreeEntries(parentNode, dragNodes),
    [isMutatingTree]
  )
  const syncedExpandedPaths = useRef(expandedPaths)
  useLayoutEffect(() => {
    const tree = treeRef.current
    if (!tree) return

    syncingOpenStateRef.current = true
    try {
      // Use IDs to synchronize descendants even while their parent is closed.
      for (const path of syncedExpandedPaths.current) {
        if (!expandedPaths.has(path) && !tree.get(path)) tree.close(path, false)
      }
      tree.visibleNodes.forEach((node) => {
        if (node.data.entry.type === 'directory' && !expandedPaths.has(node.id))
          tree.close(node.id, false)
      })
      expandedPaths.forEach((path) => tree.open(path, false))
      syncedExpandedPaths.current = expandedPaths
      tree.redrawList()
    } finally {
      syncingOpenStateRef.current = false
    }
  }, [expandedPaths, treeData, treeSize.measured])

  // 树要等测到真实尺寸才挂载（见 FileTreeSize.measured）；依赖带上 measured，挂上后补一次选中同步与滚动。
  // 祖先刚打开时，Arborist 可能要到下一帧才把目标加入可见节点。
  const scrolledRevealRevisionRef = useRef(revealRevision)
  useEffect(() => {
    const tree = treeRef.current
    if (!tree) return

    if (selectedPath) {
      const pendingReveal = scrolledRevealRevisionRef.current !== revealRevision
      if (!pendingReveal && !tree.get(selectedPath)) return
      return whenTreeEntryVisible(treeRef, selectedPath, (visibleTree) => {
        // 保留包含当前项的多选。select 自带滚动；已选中的项只在收到定位请求时滚动。
        if (!visibleTree.selectedIds.has(selectedPath))
          visibleTree.select(selectedPath, { focus: false })
        else if (pendingReveal) void visibleTree.scrollTo(selectedPath)
        scrolledRevealRevisionRef.current = revealRevision
      })
    }

    if (tree.selectedIds.size > 0) tree.deselectAll()
  }, [revealRevision, selectedPath, treeData, treeSize.measured])

  return (
    <div
      ref={setTreeShell}
      className={styles.arboristTreeShell}
      onKeyDownCapture={(event) => {
        const focused = treeRef.current?.focusedNode
        if (
          focused?.data.entry.type === 'file' &&
          isPendingDelete(focused.id) &&
          (event.key === 'Enter' || event.key === ' ')
        ) {
          event.preventDefault()
          event.stopPropagation()
        }
      }}
    >
      <FileTreeRowRuntimeContext.Provider value={rowRuntime}>
        {treeSize.measured && (
          <Tree<FileTreeNodeData>
            ref={setTreeRef}
            data={treeData}
            idAccessor="id"
            childrenAccessor="children"
            rowHeight={rowHeight}
            overscanCount={TREE_OVERSCAN_COUNT}
            indent={TREE_INDENT}
            width={treeSize.width}
            height={treeSize.height}
            openByDefault={false}
            initialOpenState={initialOpenState}
            disableEdit={disableTreeEntryMutation}
            disableDrag={disableTreeEntryMutation}
            disableDrop={disableTreeDrop}
            searchTerm={normalizedSearchTerm}
            searchMatch={matchFileTreeSearch}
            onActivate={handleTreeActivate}
            onSelect={handleTreeSelect}
            onToggle={handleTreeToggle}
            onRename={handleTreeRename}
            onDelete={handleTreeDelete}
            onMove={handleTreeMove}
            renderDragPreview={renderFileTreeDragPreview}
            className={styles.arboristTreeList}
            rowClassName={styles.arboristTreeVirtualRow}
          >
            {renderFileTreeNode}
          </Tree>
        )}
      </FileTreeRowRuntimeContext.Provider>
    </div>
  )
}

const TREE_ENTRY_VISIBILITY_MAX_FRAMES = 30

interface CreateTreeEntryOptions {
  treeRef: { readonly current: Nullable<FileTreeApi> }
  type: WorkbenchDirectoryEntry['type']
  /** 右键的那一项：目录建在它里面，文件建在它旁边，工程根（`.`）建在根目录。 */
  anchorEntry: WorkbenchDirectoryEntry
  childrenByPath: Map<string, WorkbenchDirectoryEntry[]>
  onCreateEntry: (
    type: WorkbenchDirectoryEntry['type'],
    parentEntry: Nullable<WorkbenchDirectoryEntry>,
    name: string
  ) => Promise<Nullable<WorkbenchDirectoryEntry>>
  /** 新建的文件起好名字之后打开它（普通标签）。 */
  onOpenFile: (path: string) => void
}

/**
 * 新建条目只走显式的命令（右键菜单）：`<Tree>` 不带 `onCreate`，Arborist 的默认快捷键（`a` 建文件、
 * `Shift+A` 建目录）因此什么也不做，打字跳转与方向键导航照旧。建好之后等新行出现，进入行内改名。
 */
export async function createTreeEntry({
  treeRef,
  type,
  anchorEntry,
  childrenByPath,
  onCreateEntry,
  onOpenFile,
}: CreateTreeEntryOptions): Promise<void> {
  const parentPath = resolveTreeCreateDirectoryPath(anchorEntry)
  const createdEntry = await onCreateEntry(
    type,
    anchorEntry,
    getDefaultCreateName(type, parentPath, childrenByPath)
  )
  if (createdEntry)
    editTreeEntryWhenVisible(treeRef, createdEntry.path, type === 'file' ? onOpenFile : null)
}

/**
 * 新行要等父目录重新读完才进树：出现后聚焦并进入改名。改完按改后的名字选中并打开（取消改名就是原来
 * 那一项）——改了名，原来的路径就不在树里了，选它会把选择清空、打开也落空。新建文件会打开标签，新建目录会展开。
 */
function editTreeEntryWhenVisible(
  treeRef: { readonly current: Nullable<FileTreeApi> },
  path: string,
  onOpenFile: Nullable<(path: string) => void>
): void {
  whenTreeEntryVisible(treeRef, path, (tree) => {
    tree.focus(path)
    void tree.edit(path).then((result) => {
      const editedPath = resolveEditedTreeEntryPath(path, result)
      // 改名没成（重名之类）时新名字不会出现：什么也不做，报错已经给过了。
      whenTreeEntryVisible(treeRef, editedPath, (current) => {
        current.select(editedPath)
        if (onOpenFile) onOpenFile(editedPath)
        else current.activate(editedPath)
      })
    })
  })
}

/** 逐帧等这一项出现在树里（父目录刚展开、刚读完），出现了再做；等不到就算了。 */
function whenTreeEntryVisible(
  treeRef: { readonly current: Nullable<FileTreeApi> },
  path: string,
  run: (tree: FileTreeApi) => void
): (() => void) | undefined {
  let frame: number | undefined
  function wait(remainingFrames: number): void {
    const tree = treeRef.current
    if (tree?.get(path)) {
      run(tree)
    } else if (remainingFrames > 0) {
      frame = requestAnimationFrame(() => wait(remainingFrames - 1))
    }
  }

  wait(TREE_ENTRY_VISIBILITY_MAX_FRAMES)
  return frame === undefined
    ? undefined
    : () => {
        if (frame !== undefined) cancelAnimationFrame(frame)
      }
}

export function renameSelectedTreeEntry(tree: Nullable<FileTreeApi>): void {
  const node = tree?.mostRecentNode
  if (!node || node.data.entry.path === ROOT_PATH) return

  void tree?.edit(node)
}

/** 右键点在一组多选（两项及以上）里面：这时菜单作用于整组，而不是把选择收成右键的那一项。 */
export function isTreeEntryInMultiSelection(tree: Nullable<FileTreeApi>, path: string): boolean {
  return !!tree && tree.selectedIds.size > 1 && tree.selectedIds.has(path)
}

/**
 * 右键「添加到聊天」要挂的文件：点在多选里取整组里的文件，否则只取右键的那个；目录不挂，
 * 目标在工程外或已不存在的链接也不挂（读不到）。
 */
export function resolveTreeChatFilePaths(
  tree: Nullable<FileTreeApi>,
  entry: WorkbenchDirectoryEntry
): string[] {
  const isChatFile = (candidate: WorkbenchDirectoryEntry): boolean =>
    candidate.type === 'file' && !isUnresolvedTreeSymlink(candidate)
  if (tree && isTreeEntryInMultiSelection(tree, entry.path))
    return tree.selectedNodes
      .map((node) => node.data.entry)
      .filter(isChatFile)
      .map((candidate) => candidate.path)

  return isChatFile(entry) ? [entry.path] : []
}

export function deleteSelectedTreeEntries(tree: Nullable<FileTreeApi>): void {
  if (!tree) return

  const selectedIds = [...tree.selectedIds].filter((id) => id !== ROOT_PATH)
  if (isEmpty(selectedIds)) return

  void tree.delete(selectedIds)
}

export function openAllTreeEntries(
  tree: Nullable<FileTreeApi>,
  onSetDirectoryOpen: (path: string, open: boolean) => void
): void {
  if (!tree) return

  tree.openAll()
  tree.visibleNodes
    .filter((node) => node.data.entry.type === 'directory')
    .forEach((node) => onSetDirectoryOpen(node.id, true))
}

export function closeAllTreeEntries(
  tree: Nullable<FileTreeApi>,
  expandedPaths: Set<string>,
  onSetDirectoryOpen: (path: string, open: boolean) => void
): void {
  tree?.closeAll()
  void tree?.open(ROOT_PATH)
  expandedPaths.forEach((path) => {
    if (path !== ROOT_PATH) {
      onSetDirectoryOpen(path, false)
    }
  })
}
