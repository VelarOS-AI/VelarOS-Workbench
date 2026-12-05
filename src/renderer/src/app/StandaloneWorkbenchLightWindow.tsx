import {
  lazy,
  type MouseEvent,
  type ReactElement,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'

import type { WorkbenchTextFormat } from '@shared/workbenchTextFormat'

import { StatusBar } from '../components/chrome/StatusBar'
import { EditorTabBar } from '../components/editor/EditorTabBar'
import { EditorTextFormatNotice } from '../components/editor/EditorTextFormatNotice'
import { WorkbenchLightFilePanel } from '../components/editor/WorkbenchLightFilePanel'
import { useWorkbenchEditorZoom } from '../hooks/useWorkbenchEditorZoom'
import { useWorkbenchLightTabs } from '../hooks/useWorkbenchLightTabs'
import { useWorkbenchPreferences } from '../hooks/useWorkbenchPreferences'
import { useWorkbenchWindowFullScreen } from '../hooks/useWorkbenchWindowFullScreen'
import { useStandaloneWorkbenchLocalization } from '../i18n/useStandaloneWorkbenchLocalization'
import {
  useWorkbenchI18n,
  WorkbenchLocalizationProvider,
} from '../i18n/WorkbenchLocalizationProvider'
import { WORKBENCH_EDITOR_AUTOSAVE_DELAY_MS } from '../models/editor/workbenchEditorAutosave'
import { createWorkbenchEditorCursorStore } from '../models/editor/workbenchEditorCursorStore'
import {
  isWorkbenchFileEditable,
  resolveWorkbenchEditorEditMode,
  type WorkbenchEditorEditMode,
} from '../models/editor/workbenchEditorEditMode'
import {
  WorkbenchEditorFileStates,
  workbenchEditorFileStateKey,
} from '../models/editor/workbenchEditorFileStates'
import {
  isWorkbenchEditorTabSavable,
  mergeWorkbenchEditorSavedTab,
} from '../models/editor/workbenchEditorSaving'
import {
  collectWorkbenchEditorTabsToRight,
  collectWorkbenchEditorUnsavedPaths,
} from '../models/editor/workbenchEditorTabClose'
import { isDirtyTab } from '../models/editor/workbenchEditorTabs'
import {
  buildWorkbenchStatusBarTextFormat,
  resolveWorkbenchTabTextFormat,
  resolveWorkbenchTextConversion,
} from '../models/editor/workbenchEditorTextFormat'
import type {
  WorkbenchIndentation,
  WorkbenchIndentationRequest,
} from '../models/editor/workbenchIndentation'
import { isWorkbenchMarkdownPreviewPath } from '../models/editor/workbenchMarkdownPreview'
import { isAppleWorkbenchPlatform } from '../models/layout/workbenchKeymapPresets'
import { buildLightTabFromReadFile } from '../models/lightEditorModel'
import { workbenchMessage, WorkbenchMessageHost } from '../runtime/workbenchMessageHost'
import styles from '../styles/workbenchPageStyles'
import { useMemoizedFn } from '../support/genericHooks'

const EmptyGitDecorations = new Map()
const LazyMarkdownPreview = lazy(async () => ({
  default: (await import('../components/editor/WorkbenchMarkdownPreview')).WorkbenchMarkdownPreview,
}))

interface LightAutosave {
  timer: number | null
  promise: Promise<void>
  resolve: () => void
}

function LightFileSurface(): ReactElement {
  const { t } = useWorkbenchI18n()
  const preferences = useWorkbenchPreferences()
  const fullScreen = useWorkbenchWindowFullScreen()
  const mac = isAppleWorkbenchPlatform()
  useWorkbenchEditorZoom(preferences)
  const bridge = window.velarosWorkbenchLightWindow
  const closeBridge = window.velarosWorkbenchWindowClose
  const projectHub = window.velarosWorkbenchProjectHub
  const { entries, selectedPath, current, update, updateEntry, ready, error } =
    useWorkbenchLightTabs()
  const [tabMenu, setTabMenu] = useState<{ path: string; x: number; y: number } | null>(null)
  const saving = useRef(new Map<number, Promise<string | null>>())
  const autosaves = useRef(new Map<number, LightAutosave>())
  const saveFailures = useRef(new Map<number, string>())
  const [savingIds, setSavingIds] = useState<ReadonlySet<number>>(new Set())
  const tabCloseInProgress = useRef(false)
  const [locked, setLocked] = useState(false)
  const [fileStates] = useState(() => new WorkbenchEditorFileStates())
  const [cursorStore] = useState(createWorkbenchEditorCursorStore)
  const [indentation, setIndentation] = useState<Nullable<WorkbenchIndentation>>(null)
  const [indentationRequest, setIndentationRequest] = useState<
    (WorkbenchIndentationRequest & { fileId: number }) | null
  >(null)
  const [pinnedIds, setPinnedIds] = useState<ReadonlySet<number>>(new Set())
  const [editModes, setEditModes] = useState<ReadonlyMap<number, WorkbenchEditorEditMode>>(
    new Map()
  )
  const [previewIds, setPreviewIds] = useState<ReadonlySet<number>>(new Set())
  const selected = entries.find(({ path }) => path === selectedPath)
  const tab = selected?.tab
  const file = tab?.file
  const openTabs = entries.flatMap((entry) => (entry.tab ? [entry.tab] : []))
  const dirtyPaths = collectWorkbenchEditorUnsavedPaths(openTabs)
  const isSaving = savingIds.size > 0
  const selectedSaving = !!selected && savingIds.has(selected.id)
  const editMode =
    file && selected ? resolveWorkbenchEditorEditMode(file, editModes.get(selected.id)) : null
  const editable = !!file && isWorkbenchFileEditable(file, editMode)
  const markdownAvailable =
    !!file && !file.imagePreview && isWorkbenchMarkdownPreviewPath(file.path)
  const markdownActive = !!selected && markdownAvailable && previewIds.has(selected.id)
  const hasTextEditor = !!file && !file.imagePreview && !markdownActive
  const title = t('workbench.lightWindowTitle')
  const caption = selectedPath ? `${selectedPath.split('/').at(-1)} — ${title}` : title

  useEffect(() => {
    document.title = caption
  }, [caption])

  useEffect(() => {
    fileStates.retain(
      openTabs.map(({ file }) => workbenchEditorFileStateKey(file.projectRoot, file.path))
    )
  })

  const dirty = dirtyPaths.length > 0
  useLayoutEffect(() => closeBridge.setUnsavedChanges(dirty), [closeBridge, dirty])

  function showFailure(title: string, failure: string): void {
    workbenchMessage.error({ title, description: failure })
  }

  const saveTab = useMemoizedFn(async (id: number): Promise<string | null> => {
    const existing = saving.current.get(id)
    if (existing) return existing
    const requested = current.current.entries.find((entry) => entry.id === id)?.tab
    if (!requested || !isWorkbenchEditorTabSavable(requested)) return null

    const write = async (): Promise<string | null> => {
      try {
        const result = await bridge.save({
          id,
          content: requested.content,
          ...resolveWorkbenchTabTextFormat(requested),
          expectedModifiedAt: requested.file.modifiedAt,
          expectedSize: requested.file.size,
        })
        if (!result.ok) return result.message
        updateEntry(id, (entry) =>
          entry.tab
            ? { ...entry, tab: mergeWorkbenchEditorSavedTab(entry.tab, requested, result.value) }
            : entry
        )
        return null
      } catch (reason) {
        return String(reason)
      }
    }

    const pending = write()
    saving.current.set(id, pending)
    setSavingIds(new Set(saving.current.keys()))
    try {
      const failure = await pending
      if (failure === null) saveFailures.current.delete(id)
      else saveFailures.current.set(id, failure)
      return failure
    } finally {
      saving.current.delete(id)
      setSavingIds(new Set(saving.current.keys()))
    }
  })

  const scheduleAutosave = useMemoizedFn((id: number): void => {
    const pending = autosaves.current.get(id)
    const job: LightAutosave =
      pending && pending.timer !== null
        ? pending
        : { timer: null, ...Promise.withResolvers<void>() }
    if (job.timer !== null) window.clearTimeout(job.timer)
    job.timer = window.setTimeout(async () => {
      job.timer = null
      try {
        const lastFailure = saveFailures.current.get(id)
        await saving.current.get(id)
        const failure = await saveTab(id)
        if (failure !== null && failure !== lastFailure)
          showFailure(t('workbench.saveFileFailed'), failure)
      } finally {
        if (autosaves.current.get(id) === job) autosaves.current.delete(id)
        job.resolve()
      }
    }, WORKBENCH_EDITOR_AUTOSAVE_DELAY_MS)
    autosaves.current.set(id, job)
  })

  useEffect(() => {
    const scheduled = autosaves.current
    return () => {
      for (const job of scheduled.values()) {
        if (job.timer !== null) window.clearTimeout(job.timer)
        job.resolve()
      }
      scheduled.clear()
    }
  }, [])

  async function savePaths(paths: string[]): Promise<Record<string, string>> {
    const targets = current.current.entries.filter(({ path }) => paths.includes(path))
    const results = await Promise.all(
      targets.map(async ({ id, path }) => [path, await saveTab(id)] as const)
    )
    return Object.fromEntries(
      results.flatMap(([path, failure]) => (failure === null ? [] : [[path, failure] as const]))
    )
  }

  async function saveFromEditor(
    id: number,
    content?: string,
    format?: WorkbenchTextFormat
  ): Promise<void> {
    if (locked || saving.current.has(id)) return
    updateEntry(id, (entry) =>
      entry.tab
        ? {
            ...entry,
            tab: {
              ...entry.tab,
              content: content ?? entry.tab.content,
              textConversion: format
                ? resolveWorkbenchTextConversion(entry.tab.file, format)
                : entry.tab.textConversion,
            },
          }
        : entry
    )
    const failure = await saveTab(id)
    if (failure !== null) showFailure(t('workbench.saveFileFailed'), failure)
  }

  async function waitForSaves(ids: readonly number[]): Promise<boolean> {
    await Promise.all(ids.map((id) => autosaves.current.get(id)?.promise ?? saving.current.get(id)))
    const unsaved = current.current.entries.filter(
      ({ id, tab }) => ids.includes(id) && tab && isDirtyTab(tab)
    )
    for (const { id, path } of unsaved) {
      const failure = saveFailures.current.get(id)
      showFailure(t('workbench.saveFileFailed'), failure ? `${path} · ${failure}` : path)
    }
    return unsaved.length === 0
  }

  const requestCloseTabs = useMemoizedFn(async (paths: string[]): Promise<void> => {
    if (!paths.length || locked || tabCloseInProgress.current) return
    const ids = current.current.entries
      .filter(({ path }) => paths.includes(path))
      .map(({ id }) => id)
    tabCloseInProgress.current = true
    setLocked(true)
    try {
      if (!(await waitForSaves(ids))) return
      const result = await bridge.closeFiles(ids)
      if (!result.ok) throw new Error(result.message)
      setPinnedIds((previous) => new Set([...previous].filter((id) => !ids.includes(id))))
      setEditModes((previous) => new Map([...previous].filter(([id]) => !ids.includes(id))))
      setPreviewIds((previous) => new Set([...previous].filter((id) => !ids.includes(id))))
      ids.forEach((id) => saveFailures.current.delete(id))
    } catch (reason) {
      showFailure(t('workbench.editorTabActions'), String(reason))
    } finally {
      tabCloseInProgress.current = false
      setLocked(false)
    }
  })

  const waitForWindowSaves = useMemoizedFn(async (id: number): Promise<void> => {
    setLocked(true)
    const proceed = await waitForSaves(current.current.entries.map((entry) => entry.id))
    closeBridge.resolveCloseRequest({ id, proceed })
    setLocked(false)
  })
  useLayoutEffect(
    () => closeBridge.onCloseRequested(({ id }) => void waitForWindowSaves(id)),
    [closeBridge, waitForWindowSaves]
  )

  function selectPath(path: string): void {
    update((tabs) => ({ ...tabs, selectedPath: path }))
  }

  function pinTab(path: string, pin: boolean): void {
    const entry = entries.find((item) => item.path === path)
    if (!entry) return
    const next = new Set(pinnedIds)
    if (pin) next.add(entry.id)
    else next.delete(entry.id)
    setPinnedIds(next)
    update((tabs) => {
      const remaining = tabs.entries.filter(({ id }) => id !== entry.id)
      const pinned = remaining.filter(({ id }) => next.has(id))
      const unpinned = remaining.filter(({ id }) => !next.has(id))
      return { ...tabs, entries: [...pinned, entry, ...unpinned] }
    })
  }

  function openTabMenu(path: string, event: MouseEvent): void {
    event.preventDefault()
    setTabMenu({
      path,
      x: Math.max(8, Math.min(event.clientX, window.innerWidth - 188)),
      y: Math.max(8, Math.min(event.clientY, window.innerHeight - 265)),
    })
  }

  const saveAll = useMemoizedFn(async (): Promise<void> => {
    if (locked) return
    const failures = await savePaths(dirtyPaths)
    for (const [path, failure] of Object.entries(failures))
      showFailure(t('workbench.saveFileFailed'), `${path} · ${failure}`)
  })

  const closeActiveTab = useMemoizedFn((): void => {
    if (selected && !pinnedIds.has(selected.id)) void requestCloseTabs([selected.path])
  })

  const handleShortcut = useMemoizedFn((event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.altKey) return
    const key = event.key.toLowerCase()
    if (event.ctrlKey && key === 'tab' && entries.length > 1 && !locked) {
      event.preventDefault()
      const index = entries.findIndex(({ path }) => path === selectedPath)
      const next = (index + (event.shiftKey ? -1 : 1) + entries.length) % entries.length
      selectPath(entries[next]!.path)
      return
    }
    if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return
    if (key === 'w') {
      event.preventDefault()
      if (event.shiftKey) window.close()
      else closeActiveTab()
    } else if (key === 'o' && !event.shiftKey && !locked) {
      event.preventDefault()
      if (event.repeat) return
      void bridge
        .pickFiles()
        .then((result) => {
          if (!result.ok) showFailure(t('workbench.readFileFailed'), result.message)
        })
        .catch((reason: unknown) => showFailure(t('workbench.readFileFailed'), String(reason)))
    } else if (key === 's' && selected && !locked) {
      event.preventDefault()
      if (event.shiftKey) void saveAll()
      else void saveFromEditor(selected.id)
    }
  })

  useEffect(() => {
    window.addEventListener('keydown', handleShortcut)
    const unsubscribe = projectHub.onMenuCommand((command) => {
      if (command === 'close-editor') closeActiveTab()
    })
    return () => {
      unsubscribe()
      window.removeEventListener('keydown', handleShortcut)
    }
  }, [closeActiveTab, handleShortcut, projectHub])

  return (
    <main
      className={`${styles.root} ${styles.workbenchShell} ${styles.lightWindowRoot}`}
      style={preferences.style}
      data-workbench-titlebar="light"
      data-mac-title-inset={mac && !fullScreen}
      data-velar-theme-scope={preferences.preferences.theme}
      data-workbench-theme={preferences.preferences.theme}
      data-workbench-density={preferences.preferences.density}
      data-workbench-accent={preferences.preferences.accent}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes('Files')) event.preventDefault()
      }}
      onDrop={(event) => {
        const dropped = Array.from(event.dataTransfer.files)
        if (!dropped.length) return
        event.preventDefault()
        const paths = dropped.map(projectHub.getPathForFile).filter(Boolean)
        if (paths.length) {
          void projectHub
            .openDroppedPaths(paths)
            .then(({ rejected }) => {
              if (rejected.length)
                showFailure(
                  t('workbench.readFileFailed'),
                  rejected.map(({ path }) => path).join('\n')
                )
            })
            .catch((reason: unknown) => showFailure(t('workbench.readFileFailed'), String(reason)))
        }
      }}
    >
      <EditorTabBar
        openTabs={entries.map((entry) => entry.tab ?? { path: entry.path })}
        pinnedTabCount={entries.filter(({ id }) => pinnedIds.has(id)).length}
        selectedFilePath={selectedPath}
        selectedFile={file ?? null}
        selectedFileEditMode={editMode}
        onToggleSelectedFileEditMode={
          selected && !locked
            ? () => {
                setEditModes((modes) =>
                  new Map(modes).set(selected.id, editMode === 'edit' ? 'read-only' : 'edit')
                )
              }
            : undefined
        }
        hasUnsavedChanges={!!tab && isDirtyTab(tab)}
        canEditSelectedFile={editable}
        isSavingFile={isSaving}
        dirtyTabCount={dirtyPaths.length}
        gitDecorations={EmptyGitDecorations}
        tabContextMenu={tabMenu}
        onOpenTabContextMenu={openTabMenu}
        onRunTabContextAction={(action) => {
          setTabMenu(null)
          action()
        }}
        onSelectOpenFile={selectPath}
        onPinOpenFile={(path) => pinTab(path, true)}
        onUnpinOpenFile={(path) => pinTab(path, false)}
        onCloseOpenFile={(path) => requestCloseTabs([path])}
        onCloseOtherOpenFiles={(path) =>
          requestCloseTabs(
            entries
              .filter((entry) => entry.path !== path && !pinnedIds.has(entry.id))
              .map((entry) => entry.path)
          )
        }
        onCloseAllOpenFiles={() =>
          requestCloseTabs(entries.filter(({ id }) => !pinnedIds.has(id)).map(({ path }) => path))
        }
        onCloseUnmodifiedOpenFiles={() =>
          requestCloseTabs(
            entries
              .filter(({ id, tab }) => !pinnedIds.has(id) && (!tab || !isDirtyTab(tab)))
              .map(({ path }) => path)
          )
        }
        onCloseOpenFilesToRight={(path) =>
          requestCloseTabs(
            collectWorkbenchEditorTabsToRight(
              entries.map((entry) => entry.path),
              path
            ).filter(
              (target) => !entries.some((entry) => entry.path === target && pinnedIds.has(entry.id))
            )
          )
        }
        onReorderOpenTabs={(from, to) =>
          update((tabs) => {
            const entry = tabs.entries.find(({ path }) => path === from)
            const toIndex = tabs.entries.findIndex(({ path }) => path === to)
            if (!entry || toIndex < 0) return tabs
            const ordered = tabs.entries.filter(({ path }) => path !== from)
            ordered.splice(toIndex, 0, entry)
            return { ...tabs, entries: ordered }
          })
        }
        onSaveAllOpenFiles={() => void saveAll()}
        markdownPreviewAvailable={markdownAvailable}
        markdownPreviewActive={markdownActive}
        onToggleMarkdownPreview={
          selected
            ? () =>
                setPreviewIds((previous) => {
                  const next = new Set(previous)
                  if (next.has(selected.id)) next.delete(selected.id)
                  else next.add(selected.id)
                  return next
                })
            : undefined
        }
      />
      <div className={styles.lightWindowContent}>
        {tab && file && selected ? (
          <>
            <EditorTextFormatNotice
              key={selected.id}
              tab={tab}
              disabled={selectedSaving || locked}
              onConvert={(format) => void saveFromEditor(selected.id, undefined, format)}
            />
            {markdownActive ? (
              <Suspense fallback={null}>
                <LazyMarkdownPreview
                  path={file.path}
                  content={tab.content}
                  onOpenProjectPath={(path) => {
                    const target = entries.find(
                      (entry) =>
                        entry.tab?.file.projectRoot === file.projectRoot &&
                        entry.tab.file.path === path
                    )
                    if (target) selectPath(target.path)
                  }}
                />
              </Suspense>
            ) : (
              <WorkbenchLightFilePanel
                tab={buildLightTabFromReadFile({ ...file, content: tab.content })}
                workbenchTheme={preferences.preferences.theme}
                readOnly={!editable || locked}
                fileStates={fileStates}
                focusOnOpen
                onCursorPositionChange={cursorStore.set}
                onIndentationChange={setIndentation}
                indentationRequest={
                  indentationRequest?.fileId === selected.id ? indentationRequest : null
                }
                onContentChange={(content) => {
                  updateEntry(selected.id, (entry) =>
                    entry.tab ? { ...entry, tab: { ...entry.tab, content } } : entry
                  )
                  scheduleAutosave(selected.id)
                }}
                onSave={(content) => void saveFromEditor(selected.id, content)}
                onVimCommand={(command) => {
                  if (command === 'write-all') void saveAll()
                  else if (command === 'write-quit') {
                    void (saving.current.get(selected.id) ?? Promise.resolve(null)).then(
                      (failure) => {
                        if (failure === null) requestCloseTabs([selected.path])
                      }
                    )
                  } else requestCloseTabs([selected.path])
                }}
              />
            )}
          </>
        ) : (
          <div
            className={styles.lightWindowEmpty}
            role={selected?.error || error ? 'alert' : 'status'}
          >
            {selected?.error || error
              ? `${t('workbench.readFileFailed')} · ${selected?.error ?? error}`
              : selected || !ready
                ? t('common.loading')
                : t('workbench.noFileSelected')}
          </div>
        )}
      </div>
      <StatusBar
        selectedFilePath={selectedPath}
        cursorStore={cursorStore}
        showCursor={hasTextEditor}
        hasUnsavedChanges={!!tab && isDirtyTab(tab)}
        readOnly={!!file && !editable}
        isSavingFile={selectedSaving}
        openFileCount={entries.length}
        showUpdateProgress={false}
        textFormat={
          tab && !markdownActive ? buildWorkbenchStatusBarTextFormat(tab, editMode) : null
        }
        onChangeEol={
          tab && selected && !locked && !selectedSaving
            ? (eol) => {
                void saveFromEditor(selected.id, undefined, {
                  encoding: resolveWorkbenchTabTextFormat(tab).encoding,
                  eol,
                })
              }
            : undefined
        }
        indentation={hasTextEditor ? indentation : null}
        onChangeIndentation={
          selected && !locked && !selectedSaving
            ? (change) => {
                setIndentationRequest((previous) => ({
                  id: (previous?.id ?? 0) + 1,
                  fileId: selected.id,
                  change,
                }))
              }
            : undefined
        }
      />
      <WorkbenchMessageHost />
    </main>
  )
}

export function StandaloneWorkbenchLightWindow(): ReactElement {
  const localization = useStandaloneWorkbenchLocalization()
  return (
    <WorkbenchLocalizationProvider value={localization}>
      <LightFileSurface />
    </WorkbenchLocalizationProvider>
  )
}
