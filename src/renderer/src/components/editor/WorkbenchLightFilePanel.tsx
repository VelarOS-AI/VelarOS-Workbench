import { lazy, type ReactElement, Suspense, useMemo, useRef, useState } from 'react'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'
import type { WorkbenchEditorCursorSnapshot } from '@renderer/models/editor/workbenchEditorCursorStore'
import type { WorkbenchEditorFileStates } from '@renderer/models/editor/workbenchEditorFileStates'
import {
  DefaultWorkbenchEditorFindOptions,
  EmptyWorkbenchEditorFindStatus,
  type WorkbenchEditorFindOptions,
} from '@renderer/models/editor/workbenchEditorFindState'
import {
  getWorkbenchEditorLineCount,
  parseWorkbenchGoToLineInput,
} from '@renderer/models/editor/workbenchEditorModel'
import type { WorkbenchEditorVimHostCommand } from '@renderer/models/editor/workbenchEditorVim'
import type {
  WorkbenchIndentation,
  WorkbenchIndentationRequest,
} from '@renderer/models/editor/workbenchIndentation'
import { EMPTY_LIGHT_EDITOR_PROJECT_CONTEXT_INDEX } from '@renderer/models/lightEditorModel'
import { fileLanguage } from '@renderer/models/shared/workbenchUtils'
import type { WorkbenchThemeId } from '@renderer/models/workbenchPreferences'
import type { WorkbenchLightEditorTab } from '@renderer/types/workbenchTypes'

import { Text } from '@velaros-ai/ui/primitives/display/Text'

import styles from '../../styles/workbenchPageStyles'

import type { CodeMirrorEditorHandle } from './CodeMirrorEditor'
import { EditorFindBar } from './EditorFindBar'
import { EditorGoToLineBar } from './EditorGoToLineBar'
import { WorkbenchImagePreview } from './WorkbenchImagePreview'

const codeMirrorEditorModulePromise = import('./CodeMirrorEditor')

const LazyCodeMirrorEditor = lazy(async () => {
  const module = await codeMirrorEditorModulePromise

  return { default: module.CodeMirrorEditor }
})

interface WorkbenchLightFilePanelProps {
  tab: WorkbenchLightEditorTab
  workbenchTheme?: WorkbenchThemeId
  onContentChange?: (content: string) => void
  onSave?: (content?: string) => void
  /** Vim 键位方案下 `:q`、`:wq`、`:wa` 要页面做的事。 */
  onVimCommand?: (command: WorkbenchEditorVimHostCommand) => void
  readOnly?: boolean
  fileStates?: WorkbenchEditorFileStates
  focusOnOpen?: boolean
  onCursorPositionChange?: (position: WorkbenchEditorCursorSnapshot) => void
  onIndentationChange?: (indentation: Nullable<WorkbenchIndentation>) => void
  indentationRequest?: Nullable<WorkbenchIndentationRequest>
}

export function WorkbenchLightFilePanel({
  tab,
  readOnly = false,
  workbenchTheme = 'light-modern',
  onContentChange,
  onSave,
  onVimCommand,
  fileStates,
  focusOnOpen,
  onCursorPositionChange,
  onIndentationChange,
  indentationRequest,
}: WorkbenchLightFilePanelProps): ReactElement {
  const { t } = useWorkbenchI18n()
  const editor = useRef<CodeMirrorEditorHandle>(null)
  const [findOpen, setFindOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [replace, setReplace] = useState('')
  const [replaceOpen, setReplaceOpen] = useState(false)
  const [options, setOptions] = useState(DefaultWorkbenchEditorFindOptions)
  const [status, setStatus] = useState(EmptyWorkbenchEditorFindStatus)
  const [focusRequest, setFocusRequest] = useState(0)
  const [goToLineInput, setGoToLineInput] = useState<string | null>(null)
  const find = useMemo(
    () => (findOpen ? { query, replace, ...options } : null),
    [findOpen, options, query, replace]
  )
  const editable = !readOnly && !tab.truncated && !tab.textIssue

  function openFind(seed?: string, withReplace = false): void {
    if (seed) setQuery(seed)
    if (withReplace) setReplaceOpen(true)
    setGoToLineInput(null)
    setFindOpen(true)
    setFocusRequest((request) => request + 1)
  }

  function closeFind(): void {
    setFindOpen(false)
    setStatus(EmptyWorkbenchEditorFindStatus)
    setOptions((current) => ({ ...current, inSelection: false }))
    editor.current?.focus()
  }

  function openGoToLine(): void {
    setFindOpen(false)
    setGoToLineInput('')
  }

  function closeGoToLine(): void {
    setGoToLineInput(null)
    editor.current?.focus()
  }

  function toggleOption(option: keyof WorkbenchEditorFindOptions): void {
    setOptions((current) => ({ ...current, [option]: !current[option] }))
  }

  if (tab.imagePreview)
    return (
      <section className={styles.lightEditorPanel}>
        <WorkbenchImagePreview path={tab.path} size={tab.size} preview={tab.imagePreview} />
      </section>
    )

  const editorLineCount = goToLineInput === null ? 0 : getWorkbenchEditorLineCount(tab.content)
  const goToLineTarget =
    goToLineInput === null ? null : parseWorkbenchGoToLineInput(goToLineInput, editorLineCount)

  return (
    <section className={styles.lightEditorPanel}>
      {findOpen && (
        <EditorFindBar
          query={query}
          replace={replace}
          options={options}
          status={status}
          replaceOpen={replaceOpen}
          readOnly={!editable}
          focusRequest={focusRequest}
          onQueryChange={setQuery}
          onReplaceChange={setReplace}
          onToggleOption={toggleOption}
          onToggleReplace={() => setReplaceOpen((open) => !open)}
          onFindNext={() => editor.current?.findNext()}
          onFindPrevious={() => editor.current?.findPrevious()}
          onReplace={() => editor.current?.replaceNext()}
          onReplaceAll={() => editor.current?.replaceAll()}
          onClose={closeFind}
        />
      )}
      {goToLineInput !== null && (
        <EditorGoToLineBar
          goToLineInput={goToLineInput}
          editorLineCount={editorLineCount}
          goToLineTarget={goToLineTarget}
          onGoToLineInputChange={setGoToLineInput}
          onSubmit={() => {
            if (
              goToLineTarget &&
              editor.current?.moveToLine(goToLineTarget.line, goToLineTarget.column)
            )
              closeGoToLine()
          }}
          onClose={closeGoToLine}
        />
      )}
      <div className={styles.lightEditorScroll}>
        <Suspense fallback={null}>
          <LazyCodeMirrorEditor
            ref={editor}
            projectRoot={tab.projectRoot}
            path={tab.path}
            language={fileLanguage(tab.path)}
            value={tab.content}
            readOnly={!editable}
            disabled={false}
            projectContextIndex={EMPTY_LIGHT_EDITOR_PROJECT_CONTEXT_INDEX}
            workbenchTheme={workbenchTheme}
            fileStates={fileStates}
            onReady={focusOnOpen ? () => editor.current?.focus() : undefined}
            onCursorPositionChange={onCursorPositionChange}
            onIndentationChange={onIndentationChange}
            indentationRequest={indentationRequest}
            onChange={(content) => onContentChange?.(content)}
            onOpenFind={openFind}
            onCloseFind={closeFind}
            find={find}
            onFindStatusChange={setStatus}
            onOpenGoToLine={openGoToLine}
            onGoToDefinition={() => undefined}
            onSave={onSave ?? (() => undefined)}
            onVimCommand={onVimCommand}
          />
        </Suspense>
        {!!tab.truncated && (
          <Text className={styles.lightEditorTruncated} tone="caption">
            {t('workbench.previewTruncated')}
          </Text>
        )}
      </div>
    </section>
  )
}
