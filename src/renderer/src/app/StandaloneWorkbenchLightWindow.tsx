import { type ReactElement, useEffect, useLayoutEffect, useState } from 'react'

import { Button } from '@velaros-ai/ui/primitives/buttons/Button'

import type { WorkbenchReadFileResult } from '@shared/contracts/workbench'
import type { WorkbenchWindowCloseRequest } from '@shared/workbenchWindowClose'

import { EditorUnsavedChangesDialog } from '../components/editor/EditorUnsavedChangesDialog'
import { WorkbenchLightFilePanel } from '../components/editor/WorkbenchLightFilePanel'
import { WorkbenchFileTypeIcon } from '../components/files/WorkbenchFileTypeIcon'
import { useWorkbenchEditorZoom } from '../hooks/useWorkbenchEditorZoom'
import { useWorkbenchPreferences } from '../hooks/useWorkbenchPreferences'
import { useStandaloneWorkbenchLocalization } from '../i18n/useStandaloneWorkbenchLocalization'
import {
  useWorkbenchI18n,
  WorkbenchLocalizationProvider,
} from '../i18n/WorkbenchLocalizationProvider'
import type { WorkbenchEditorCloseChoice } from '../models/editor/workbenchEditorTabClose'
import { buildLightTabFromReadFile } from '../models/lightEditorModel'
import { workbenchMessage, WorkbenchMessageHost } from '../runtime/workbenchMessageHost'
import styles from '../styles/workbenchPageStyles'

function LightFileSurface(): ReactElement {
  const { t } = useWorkbenchI18n()
  const preferences = useWorkbenchPreferences()
  useWorkbenchEditorZoom(preferences)
  const [file, setFile] = useState<WorkbenchReadFileResult | null>(null)
  const [content, setContent] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [closeRequest, setCloseRequest] = useState<WorkbenchWindowCloseRequest | null>(null)
  const [closeFailure, setCloseFailure] = useState<string | null>(null)
  const dirty = !!file && content !== file.content
  const bridge = window.velarosWorkbenchLightWindow
  const closeBridge = window.velarosWorkbenchWindowClose
  const title = t('workbench.lightWindowTitle')

  useEffect(() => {
    let active = true
    void bridge
      .read()
      .then((result) => {
        if (!active) return
        if (!result.ok) {
          setError(result.message)
          return
        }
        setFile(result.value)
        setContent(result.value.content)
      })
      .catch((reason: unknown) => {
        if (active) setError(String(reason))
      })
    return () => {
      active = false
    }
  }, [bridge])

  useEffect(() => {
    document.title = file ? `${file.path} — ${title}` : title
  }, [file?.path, title])

  useLayoutEffect(() => closeBridge.onCloseRequested(setCloseRequest), [closeBridge])

  useLayoutEffect(() => {
    closeBridge.setUnsavedChanges(dirty)
  }, [closeBridge, dirty])

  useEffect(() => {
    function closeWithShortcut(event: KeyboardEvent): void {
      if (
        event.defaultPrevented ||
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== 'w'
      )
        return
      event.preventDefault()
      window.close()
    }
    window.addEventListener('keydown', closeWithShortcut)
    return () => window.removeEventListener('keydown', closeWithShortcut)
  }, [])

  async function save(): Promise<string | null> {
    if (!file || !dirty) return null
    setSaving(true)
    try {
      const result = await bridge.save({
        content,
        encoding: file.encoding,
        eol: file.eol,
        expectedModifiedAt: file.modifiedAt,
        expectedSize: file.size,
      })
      if (!result.ok) return result.message
      setFile({ ...file, content, size: result.value.size, modifiedAt: result.value.modifiedAt })
      return null
    } catch (reason) {
      return String(reason)
    } finally {
      setSaving(false)
    }
  }

  async function saveFromEditor(): Promise<void> {
    if (saving || closeRequest) return
    const failure = await save()
    if (failure)
      workbenchMessage.error({ title: t('workbench.saveFileFailed'), description: failure })
  }

  async function resolveClose(choice: WorkbenchEditorCloseChoice): Promise<void> {
    if (!closeRequest || saving) return
    if (choice === 'save') {
      const failure = await save()
      if (failure) {
        setCloseFailure(failure)
        return
      }
    }
    closeBridge.resolveCloseRequest({ id: closeRequest.id, proceed: choice !== 'cancel' })
    setCloseRequest(null)
    setCloseFailure(null)
  }

  return (
    <main className={`${styles.root} ${styles.lightWindowRoot}`} style={preferences.style}>
      <header className={styles.lightWindowHeader}>
        <div className={styles.lightWindowTitleGroup}>
          {file && <WorkbenchFileTypeIcon fileName={file.path} size={16} />}
          <span className={styles.lightWindowTitle}>{file?.path ?? title}</span>
          {dirty && <span aria-label={t('workbench.unsaved')}>●</span>}
        </div>
        {file && !file.imagePreview && (
          <Button size="sm" variant="ghost" disabled={!dirty || saving} onClick={saveFromEditor}>
            {saving ? t('workbench.savingFile') : t('workbench.unsavedCloseSave')}
          </Button>
        )}
      </header>
      {file ? (
        <WorkbenchLightFilePanel
          tab={buildLightTabFromReadFile({ ...file, content })}
          workbenchTheme={preferences.preferences.theme}
          readOnly={saving || !!closeRequest}
          onContentChange={setContent}
          onSave={() => {
            void saveFromEditor()
          }}
        />
      ) : (
        <div className={styles.lightWindowEmpty} role={error === null ? 'status' : 'alert'}>
          {error === null ? t('common.loading') : `${t('workbench.readFileFailed')} · ${error}`}
        </div>
      )}
      <EditorUnsavedChangesDialog
        request={
          closeRequest && file
            ? {
                id: closeRequest.id,
                kind: 'window',
                windowReason: closeRequest.reason,
                paths: [],
                dirtyPaths: [file.path],
                reasons: closeFailure ? { [file.path]: closeFailure } : undefined,
              }
            : null
        }
        openTabs={[]}
        saving={saving}
        onResolve={(choice) => {
          void resolveClose(choice)
        }}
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
