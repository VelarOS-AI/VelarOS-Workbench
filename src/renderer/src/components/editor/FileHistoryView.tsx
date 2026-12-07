import {
  type MouseEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  CaretDownIcon,
  CaretUpIcon,
  ClockCounterClockwiseIcon,
  FileCodeIcon,
  FolderIcon,
  GitDiffIcon,
  SquareSplitHorizontalIcon,
} from '@phosphor-icons/react'
import {
  useWorkbenchFileHistory,
  type WorkbenchFileHistoryMode,
} from '@renderer/hooks/useWorkbenchFileHistory'
import { useWorkbenchHistoryRecordContent } from '@renderer/hooks/useWorkbenchHistoryRecordContent'
import { useWorkbenchHistorySearchIndex } from '@renderer/hooks/useWorkbenchHistorySearchIndex'
import { useWorkbenchDiffLayout } from '@renderer/hooks/useWorkbenchPreferences'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'
import { buildWorkbenchContentDiffRows } from '@renderer/models/git/workbenchGitDiffModel'
import {
  saveWorkbenchDiffLayout,
  type WorkbenchThemeId,
} from '@renderer/models/workbenchPreferences'

import { Paragraph } from '@velaros-ai/ui/primitives/display/Paragraph'
import { Text } from '@velaros-ai/ui/primitives/display/Text'
import { SearchField } from '@velaros-ai/ui/primitives/forms/SearchField'
import { ScrollArea } from '@velaros-ai/ui/primitives/layout/ScrollArea'
import { isEmpty, isNotNull, toNullable } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'

import styles from '../../styles/workbenchPageStyles'
import { WorkbenchContextMenu, type WorkbenchContextMenuItem } from '../chrome/WorkbenchContextMenu'
import { WorkbenchFileTypeIcon } from '../files/WorkbenchFileTypeIcon'
import { WorkbenchGitReloadLink } from '../git/WorkbenchGitReloadLink'
import type { WorkbenchUnifiedDiffRowsHandle } from '../git/WorkbenchUnifiedDiffRows'
import { WorkbenchUnifiedDiffRows } from '../git/WorkbenchUnifiedDiffRows'

import { HistoryTimeline } from './HistoryTimeline'
import { ReadOnlyWorkbenchCode } from './ReadOnlyWorkbenchCode'

export type FileHistoryMode = WorkbenchFileHistoryMode

function fileNameFromPath(path: string): string {
  return path.split('/').findLast(Boolean) ?? path
}

export function FileHistoryView({
  projectRoot,
  path,
  workbenchTheme,
  mode,
  currentContent,
  onRestore,
  restoreDisabledReason,
  directory = false,
}: {
  projectRoot: string
  path: string
  workbenchTheme: WorkbenchThemeId
  mode: FileHistoryMode
  currentContent: string
  onRestore: (
    content: string,
    recordId: string,
    target?: { path: string; missing: boolean; expectedContent: string }
  ) => void | Promise<void>
  restoreDisabledReason?: string
  directory?: boolean
}): ReactElement {
  const { t, locale } = useWorkbenchI18n()
  const [view, setView] = useState<'content' | 'diff'>('content')
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<Nullable<string>>(null)
  const [isRestoring, setIsRestoring] = useState(false)
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const [contextMenu, setContextMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  const diffViewRef = useRef<WorkbenchUnifiedDiffRowsHandle>(null)
  const diffLayout = useWorkbenchDiffLayout()
  const source = useWorkbenchFileHistory({
    mode,
    projectRoot,
    path,
    locale,
    enabled: true,
    directory,
  })
  const selected = useWorkbenchHistoryRecordContent({
    loadContent: source.loadContent,
    selectedId,
  })
  const trimmedQuery = query.trim()
  const searchActive = !isEmpty(trimmedQuery)
  const searchIndex = useWorkbenchHistorySearchIndex({
    records: source.records,
    loadContent: source.loadContent,
    query: trimmedQuery,
  })
  const filteredRecords = useMemo(
    () =>
      searchActive
        ? source.records.filter(
            ({ id, file }) =>
              searchIndex.matches.has(id) ||
              file?.path.toLowerCase().includes(trimmedQuery.toLowerCase())
          )
        : source.records,
    [searchActive, searchIndex.matches, source.records, trimmedQuery]
  )

  // 改名、挪位置之前的提交：作者后面写上文件当时的路径（太长被截断时悬停看全）。
  const timelineItems = useMemo(
    () =>
      filteredRecords.map((record) => {
        if (!record.formerPath) return record
        const formerPath = t('workbench.fileHistoryFormerPath', { path: record.formerPath })
        return {
          ...record,
          subtitle: record.subtitle ? `${record.subtitle} · ${formerPath}` : formerPath,
          tooltip: formerPath,
        }
      }),
    [filteredRecords, t]
  )

  useEffect(() => {
    if (searchActive && searchIndex.isIndexing) return
    if (selectedId && filteredRecords.some((record) => record.id === selectedId)) return
    setSelectedId(toNullable(filteredRecords[0]?.id))
  }, [filteredRecords, searchActive, searchIndex.isIndexing, selectedId])

  const selectedFile = directory
    ? source.records.find((record) => record.id === selectedId)?.file
    : undefined
  const activePath = selectedFile?.path ?? path
  const loadCurrentFile = useCallback(
    async (path: string) => {
      const result = await window.velarosWorkbenchFs.readFile({
        projectRoot,
        path,
        maxChars: 1_000_000,
      })
      if (result.ok) return result.value
      if (result.code === 'NOT_FOUND') return null
      throw new AppError(result.code ?? 'UNAVAILABLE', result.message)
    },
    [projectRoot]
  )
  const current = useWorkbenchHistoryRecordContent({
    loadContent: loadCurrentFile,
    selectedId: selectedFile && (view === 'diff' || contextMenu) ? activePath : null,
  })
  const comparison = directory ? (current.content?.content ?? '') : currentContent
  const directoryRestoreDisabled =
    directory &&
    (!selectedFile || current.isLoading || !!current.error || !!current.content?.truncated)

  const diffRows = useMemo(
    () =>
      view === 'diff' && !current.isLoading && !current.error && isNotNull(selected.content)
        ? buildWorkbenchContentDiffRows(activePath, selected.content, comparison, {
            fullFile: true,
          })
        : [],
    [activePath, comparison, current.error, current.isLoading, selected.content, view]
  )
  const hasChanges = diffRows.some(({ kind }) => kind === 'addition' || kind === 'deletion')
  const showIndexing = searchActive && searchIndex.isIndexing
  const emptyMessage = searchActive
    ? t('workbench.fileHistorySearchNoMatch')
    : mode === 'local'
      ? t('workbench.localHistoryEmpty')
      : t('workbench.gitLogEmpty')
  const loadingMessage = showIndexing
    ? t('workbench.fileHistorySearching')
    : mode === 'local'
      ? t('workbench.localHistoryLoading')
      : t('workbench.gitLogLoading')

  function openRecordMenu(id: string, event: MouseEvent<HTMLButtonElement>): void {
    event.preventDefault()
    setSelectedId(id)
    const anchor = event.currentTarget.getBoundingClientRect()
    setContextMenu({
      id,
      x: event.clientX || anchor.left,
      y: event.clientY || anchor.bottom,
    })
  }

  async function restoreRecord(id: string): Promise<void> {
    if (isRestoring || restoreDisabledReason || directoryRestoreDisabled) return
    setIsRestoring(true)
    setRestoreError(null)
    try {
      const content =
        id === selectedId && isNotNull(selected.content)
          ? selected.content
          : await source.loadContent(id)
      await onRestore(
        content,
        selectedFile?.snapshotId ?? id,
        selectedFile
          ? { path: selectedFile.path, missing: !current.content, expectedContent: comparison }
          : undefined
      )
    } catch (error) {
      setRestoreError(AppError.getMessage(error))
    } finally {
      setIsRestoring(false)
    }
  }

  function recordMenuItems(id: string): WorkbenchContextMenuItem[] {
    const split = diffLayout === 'split'
    const items: WorkbenchContextMenuItem[] = [
      {
        id: 'content',
        label: t('workbench.fileHistoryViewContent'),
        icon: <FileCodeIcon size={14} />,
        onSelect: () => setView('content'),
      },
      {
        id: 'diff',
        label: t('workbench.fileHistoryViewDiff'),
        icon: <GitDiffIcon size={14} />,
        onSelect: () => setView('diff'),
      },
    ]
    if (view === 'diff') {
      items.push(
        {
          id: 'diff-layout',
          label: t(split ? 'workbench.gitDiffShowUnified' : 'workbench.gitDiffShowSideBySide'),
          icon: <SquareSplitHorizontalIcon size={14} />,
          separatorBefore: true,
          onSelect: () => {
            saveWorkbenchDiffLayout(split ? 'unified' : 'split')
          },
        },
        {
          id: 'previous-difference',
          label: t('workbench.fileHistoryDiffPrev'),
          icon: <CaretUpIcon size={14} />,
          disabled: !hasChanges,
          onSelect: () => diffViewRef.current?.goToChange(-1),
        },
        {
          id: 'next-difference',
          label: t('workbench.fileHistoryDiffNext'),
          icon: <CaretDownIcon size={14} />,
          disabled: !hasChanges,
          onSelect: () => diffViewRef.current?.goToChange(1),
        }
      )
    }
    items.push({
      id: 'restore',
      label: t(isRestoring ? 'workbench.fileHistoryRestoring' : 'workbench.localHistoryRestore'),
      icon: <ClockCounterClockwiseIcon size={14} />,
      separatorBefore: true,
      disabled: isRestoring || !!restoreDisabledReason || directoryRestoreDisabled,
      onSelect: () => restoreRecord(id),
    })
    return items
  }

  return (
    <div className={styles.fileHistoryRoot} data-directory={directory || undefined}>
      <header className={styles.fileHistoryHeader}>
        <div className={styles.fileHistoryIdentity}>
          {directory ? (
            <FolderIcon size={18} />
          ) : (
            <WorkbenchFileTypeIcon fileName={path} size={18} />
          )}
          <div className={styles.fileHistoryFile}>
            <Text truncate className={styles.fileHistoryFileName}>
              {fileNameFromPath(
                directory && path === '.' ? projectRoot.replace(/\\/gu, '/') : path
              )}
            </Text>
            <Text truncate className={styles.fileHistoryFilePath} title={path}>
              {path}
            </Text>
          </div>
        </div>
      </header>
      <div className={styles.fileHistoryBody}>
        <aside
          className={`${styles.fileHistorySidebar} ${styles.gitLogListPane}`}
          aria-label={t('workbench.fileHistoryVersions')}
        >
          <div className={styles.gitSearchBar}>
            <div className={styles.gitSearchField}>
              <SearchField
                size="sm"
                value={query}
                placeholder={t('workbench.fileHistorySearchPlaceholder')}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
          </div>
          <ScrollArea className={styles.gitGraphScroll}>
            {source.isLoadingList || showIndexing ? (
              <Paragraph spacing="none" tone="muted" className={styles.gitDiffEmpty}>
                {loadingMessage}
              </Paragraph>
            ) : source.listError ? (
              <Paragraph spacing="none" tone="muted" className={styles.gitDiffEmpty}>
                {source.listError}
                {source.isGitMissing && <WorkbenchGitReloadLink />}
              </Paragraph>
            ) : isEmpty(filteredRecords) ? (
              <Paragraph spacing="none" tone="muted" className={styles.gitDiffEmpty}>
                {emptyMessage}
              </Paragraph>
            ) : (
              <HistoryTimeline
                items={timelineItems}
                selectedId={selectedId}
                onSelect={setSelectedId}
                onContextMenu={openRecordMenu}
              />
            )}
          </ScrollArea>
        </aside>
        <section
          className={styles.editorHistoryRight}
          aria-label={t(
            view === 'diff' ? 'workbench.fileHistoryViewDiff' : 'workbench.fileHistoryViewContent'
          )}
          aria-busy={isRestoring || undefined}
        >
          {(restoreError || restoreDisabledReason) && (
            <p className={styles.fileHistoryNotice} role={restoreError ? 'alert' : 'status'}>
              {restoreError ?? restoreDisabledReason}
            </p>
          )}
          {renderRight()}
        </section>
      </div>
      {contextMenu && (
        <WorkbenchContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={recordMenuItems(contextMenu.id)}
          onDismiss={() => setContextMenu(null)}
          compact
          fitContent
        />
      )}
    </div>
  )

  function renderRight(): ReactElement {
    if (!selectedId)
      return (
        <Paragraph spacing="none" tone="muted" className={styles.gitDiffEmpty}>
          {mode === 'local' ? t('workbench.localHistoryEmpty') : t('workbench.gitCommitSelect')}
        </Paragraph>
      )
    if (selected.isLoading || (view === 'diff' && current.isLoading))
      return (
        <Paragraph spacing="none" tone="muted" className={styles.gitDiffEmpty}>
          {mode === 'local' ? t('workbench.localHistoryLoading') : t('workbench.gitDiffLoading')}
        </Paragraph>
      )
    if (selected.error || (view === 'diff' && current.error))
      return (
        <Paragraph spacing="none" tone="muted" className={styles.gitDiffEmpty}>
          {selected.error ?? current.error}
        </Paragraph>
      )
    if (view === 'diff') {
      if (isEmpty(diffRows))
        return (
          <Paragraph spacing="none" tone="muted" className={styles.gitDiffEmpty}>
            {t('workbench.fileHistoryNoDiff')}
          </Paragraph>
        )
      return (
        <WorkbenchUnifiedDiffRows
          ref={diffViewRef}
          rows={diffRows}
          path={activePath}
          workbenchTheme={workbenchTheme}
        />
      )
    }
    return (
      <ReadOnlyWorkbenchCode
        content={selected.content ?? ''}
        path={activePath}
        workbenchTheme={workbenchTheme}
        highlightQuery={searchActive ? trimmedQuery : ''}
      />
    )
  }
}
