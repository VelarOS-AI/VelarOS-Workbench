import { useEffect, useState } from 'react'

import type {
  WorkbenchHistoryRestoreRequest,
  WorkbenchHistoryRestoreResult,
  WorkbenchHistoryWindowState,
} from '@shared/workbenchHistoryWindow'
import { normalizeWorkbenchTextEol } from '@shared/workbenchTextFormat'

import {
  isWorkbenchFileEditable,
  type WorkbenchEditorEditMode,
} from '../models/editor/workbenchEditorEditMode'
import { useLatest } from '../support/genericHooks'
import type { WorkbenchOpenEditorTab } from '../types/workbenchTypes'

/** The editor remains the only writer, even when another tab is now selected. */
export function useWorkbenchHistoryWindowOwner(options: {
  projectRoot: string | null
  openTabs: readonly WorkbenchOpenEditorTab[]
  editModes: ReadonlyMap<string, WorkbenchEditorEditMode>
  getOpenTab: (path: string) => WorkbenchOpenEditorTab | undefined
  openFile: (path: string) => Promise<string | null>
  restore: (content: string, path: string) => void
}): void {
  const bridge = window.velarosWorkbenchHistoryWindow
  const latest = useLatest(options)
  const [binding, setBinding] = useState<WorkbenchHistoryWindowState | null>(null)

  useEffect(() => {
    if (!bridge) return undefined
    const removeOpened = bridge.onOpened(setBinding)
    const removeRestore = bridge.onRestoreRequested((request) => {
      void applyRestore(request)
        .catch(() => ({ ok: false as const, reason: 'unavailable' as const }))
        .then((result) => bridge.resolveRestore({ requestId: request.requestId, result }))
        .catch(console.warn)
    })

    async function applyRestore(
      request: WorkbenchHistoryRestoreRequest
    ): Promise<WorkbenchHistoryRestoreResult> {
      if (latest.current.projectRoot !== request.projectRoot)
        return { ok: false, reason: 'unavailable' }

      if (request.missing) {
        const restored = await window.velarosWorkbenchFs.restoreMissingFile({
          projectRoot: request.projectRoot,
          path: request.path,
          content: request.content,
          createParents: true,
          localHistorySnapshotId: request.snapshotId,
        })
        return restored.ok ? { ok: true } : { ok: false, reason: 'unavailable' }
      }

      if (request.directory && !latest.current.getOpenTab(request.path))
        await latest.current.openFile(request.path)

      const current = latest.current
      if (current.projectRoot !== request.projectRoot) return { ok: false, reason: 'unavailable' }
      const tab = current.getOpenTab(request.path)
      if (!tab) return { ok: false, reason: 'closed' }
      if (!isWorkbenchFileEditable(tab.file, current.editModes.get(tab.path)))
        return { ok: false, reason: 'read-only' }
      if (tab.content !== request.expectedContent) return { ok: false, reason: 'stale' }

      current.restore(normalizeWorkbenchTextEol(request.content), request.path)
      return { ok: true }
    }
    return () => {
      removeOpened()
      removeRestore()
      void bridge.synchronize(null).catch(console.warn)
    }
  }, [bridge, latest])

  useEffect(() => {
    if (!bridge || !binding) return undefined
    if (binding.projectRoot !== options.projectRoot) {
      void bridge.synchronize(null).catch(console.warn)
      return undefined
    }
    const tab = options.openTabs.find((item) => item.path === binding.path)
    if (binding.missing || binding.directory) return undefined
    const synchronize = (): void => {
      void bridge
        .synchronize({
          id: binding.id,
          currentContent: tab?.content ?? null,
          editable: !!tab && isWorkbenchFileEditable(tab.file, options.editModes.get(tab.path)),
        })
        .catch(console.warn)
    }
    // Keep live comparisons current without serializing the entire draft on every key.
    if (!tab) {
      synchronize()
      return undefined
    }
    const timer = setTimeout(synchronize, 120)
    return () => clearTimeout(timer)
  }, [binding, bridge, options.editModes, options.openTabs, options.projectRoot])
}
