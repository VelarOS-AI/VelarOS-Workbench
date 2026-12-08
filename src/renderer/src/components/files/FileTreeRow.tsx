import {
  createContext,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  memo,
  type MouseEvent,
  type ReactElement,
  useContext,
  useEffect,
  useRef,
} from 'react'
import { ArrowBendUpRightIcon, CaretDownIcon, CaretRightIcon } from '@phosphor-icons/react'
import { type FileTreeNodeData } from '@renderer/models/files/fileTree.model'
import { isWorkbenchTestDirectoryPath } from '@renderer/models/files/workbenchTestFile'
import { keepFocusOutsideTreeAfterRename } from '@renderer/models/files/workbenchTreeRenameFocus'
import type { WorkbenchGitDecorationMap } from '@renderer/models/git/workbenchGitModel'
import { isWorkbenchTreeRoot } from '@renderer/models/shared/workbenchUtils'
import type { NodeRendererProps } from 'react-arborist'

import { StyleUtils } from '@velaros-ai/ui'
import { Input } from '@velaros-ai/ui/primitives/forms/Input'
import { isNumber } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'

import {
  type WorkbenchDirectoryEntry,
  type WorkbenchDirectoryEntrySymlink,
} from '@shared/contracts/workbench'

import styles from '../../styles/workbenchPageStyles'

import { WorkbenchTreeEntryIcon } from './WorkbenchTreeEntryIcon'

const cx = StyleUtils.bindCx(styles)

/** 树缩进之后的额外内缩，会再按内容左侧裁剪量向面板边缘收紧。 */
const TREE_ROW_SIDE_GUTTER = 4
const TREE_ROW_ROOT_SIDE_GUTTER = 2
/** 将目录行进一步左移；只扣减前导留白，尾部留白不变。 */
const TREE_ROW_CONTENT_LEFT_TRIM_PX = 4

function arboristTreeRowOuterStyle(
  style: CSSProperties | undefined,
  entry: Pick<WorkbenchDirectoryEntry, 'path'>
): CSSProperties {
  const base = style ?? {}
  const indent = isNumber(base.paddingLeft)
    ? base.paddingLeft
    : Number.parseFloat(String(base.paddingLeft ?? '0')) || 0

  const rawLeading = isWorkbenchTreeRoot(entry) ? TREE_ROW_ROOT_SIDE_GUTTER : TREE_ROW_SIDE_GUTTER
  const leadingGutter = Math.max(0, rawLeading - TREE_ROW_CONTENT_LEFT_TRIM_PX)

  return {
    ...base,
    paddingLeft: indent + leadingGutter,
  }
}

export interface FileTreeRowRuntime {
  collapseDirectoryLabel: string
  expandDirectoryLabel: string
  /** 符号链接行的提示：指向哪、在不在工程里。 */
  describeSymlink: (symlink: WorkbenchDirectoryEntrySymlink) => string
  gitDecorations: WorkbenchGitDecorationMap
  isMutatingTree: boolean
  isPendingDelete: (path: string) => boolean
  onContextMenuEntry: (entry: WorkbenchDirectoryEntry, event: MouseEvent) => void
  /** 双击文件：打开成普通标签（单击开出来的预览标签就此留下）。 */
  onOpenFile: (entry: WorkbenchDirectoryEntry) => void
}

export const FileTreeRowRuntimeContext = createContext<Nullable<FileTreeRowRuntime>>(null)

export const FileTreeRow = memo(function FileTreeRow({
  node,
  style,
  dragHandle,
}: NodeRendererProps<FileTreeNodeData>): ReactElement {
  const runtime = useContext(FileTreeRowRuntimeContext)
  if (!runtime) throw new AppError('INVARIANT', '文件树行缺少运行时上下文')

  const {
    collapseDirectoryLabel,
    expandDirectoryLabel,
    describeSymlink,
    gitDecorations,
    isMutatingTree,
    isPendingDelete,
    onContextMenuEntry,
    onOpenFile,
  } = runtime
  const inputRef = useRef<HTMLInputElement>(null)
  const entry = node.data.entry
  const deleting = isPendingDelete(entry.path)
  const canExpandDirectory = entry.type === 'directory' && entry.hasChildren
  const expanded = canExpandDirectory && node.isOpen
  const gitDecoration = gitDecorations.get(entry.path)
  const isGitIgnored = !!entry.gitIgnored
  const isTreeRoot = isWorkbenchTreeRoot(entry)
  const isTestDirectory = entry.type === 'directory' && isWorkbenchTestDirectoryPath(entry.path)

  useEffect(() => {
    if (!node.isEditing) return

    inputRef.current?.focus()
    inputRef.current?.select()
  }, [node.isEditing])

  function submitEdit(): void {
    const nextName = inputRef.current?.value ?? ''
    node.submit(nextName)
  }

  /** 改名框失去焦点：取消改名。焦点是被树外面拿走的就留在那里，不让树抢回来。 */
  function handleEditBlur(event: FocusEvent<HTMLInputElement>): void {
    keepFocusOutsideTreeAfterRename(
      event.currentTarget.closest<HTMLElement>('[role="tree"]'),
      event.relatedTarget
    )
    node.reset()
  }

  function handleEditKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Escape') {
      event.preventDefault()
      node.reset()
      return
    }

    if (event.key === 'Enter') {
      event.preventDefault()
      submitEdit()
    }
  }

  return (
    <div
      ref={dragHandle}
      className={cx(
        'treeRow',
        'arboristTreeRow',
        !deleting && node.isSelected && 'treeRowSelected',
        !deleting && node.isFocused && 'arboristTreeRowFocused',
        node.isDragging && 'arboristTreeRowDragging',
        node.willReceiveDrop && 'arboristTreeRowDropTarget',
        isGitIgnored && 'treeRowIgnored'
      )}
      data-tree-path={entry.path}
      aria-disabled={(deleting && entry.type === 'file') || undefined}
      data-delete-pending={deleting || undefined}
      data-workbench-agent-control={(!node.isEditing && !deleting) || undefined}
      data-workbench-agent-label={entry.path}
      data-tree-kind={entry.type}
      data-tree-root={isTreeRoot || undefined}
      data-test-directory={isTestDirectory || undefined}
      data-git-tone={entry.type === 'file' && !deleting ? gitDecoration?.tone : undefined}
      data-excluded={isGitIgnored || undefined}
      data-symlink={entry.symlink?.targetState}
      title={entry.symlink ? describeSymlink(entry.symlink) : undefined}
      style={arboristTreeRowOuterStyle(style, entry)}
      onContextMenu={(event) => onContextMenuEntry(entry, event)}
      onClickCapture={(event) => {
        if (deleting && entry.type === 'file') event.stopPropagation()
      }}
      onDoubleClick={
        entry.type === 'file' && !node.isEditing && !deleting ? () => onOpenFile(entry) : undefined
      }
    >
      {entry.type === 'directory' ? (
        <>
          {canExpandDirectory ? (
            <button
              type="button"
              className={styles.treeDisclosureButton}
              data-workbench-agent-control={(!node.isEditing && !deleting) || undefined}
              aria-expanded={expanded}
              aria-label={expanded ? collapseDirectoryLabel : expandDirectoryLabel}
              title={expanded ? collapseDirectoryLabel : expandDirectoryLabel}
              disabled={isMutatingTree && !deleting}
              onClick={(event) => {
                event.stopPropagation()
                node.toggle()
              }}
            >
              {expanded ? <CaretDownIcon size={13} /> : <CaretRightIcon size={13} />}
            </button>
          ) : (
            !isWorkbenchTreeRoot(entry) && <span className={styles.treeSpacer} />
          )}
          <WorkbenchTreeEntryIcon path={entry.path} directory expanded={expanded} />
        </>
      ) : (
        <>
          <span className={styles.treeSpacer} />
          <WorkbenchTreeEntryIcon
            path={entry.path}
            fileName={entry.name}
            fileKind={node.data.fileKind}
          />
        </>
      )}
      {node.isEditing ? (
        <Input
          ref={inputRef}
          variant="ghost"
          size="sm"
          className={styles.treeInlineInput}
          defaultValue={entry.name}
          disabled={isMutatingTree}
          onBlur={handleEditBlur}
          onKeyDown={handleEditKeyDown}
          onMouseDown={(event) => event.stopPropagation()}
        />
      ) : (
        <span className={styles.treeName}>{entry.name}</span>
      )}
      {entry.symlink && !node.isEditing && (
        <ArrowBendUpRightIcon size={11} className={styles.treeSymlinkBadge} aria-hidden="true" />
      )}
    </div>
  )
})
