import { useEffect, useRef, useState } from 'react'

import type {
  WorkbenchLightWindowFile,
  WorkbenchLightWindowState,
} from '@shared/workbenchLightWindow'

import { resolveWorkbenchEditorSelectionAfterClose } from '../models/editor/workbenchEditorTabClose'
import { useMemoizedFn } from '../support/genericHooks'
import type { WorkbenchOpenEditorTab } from '../types/workbenchTypes'

interface LightTab extends WorkbenchLightWindowFile {
  tab?: WorkbenchOpenEditorTab
  error?: string
}

interface LightTabs {
  entries: LightTab[]
  selectedPath: string | null
}

export function useWorkbenchLightTabs() {
  const bridge = window.velarosWorkbenchLightWindow
  const current = useRef<LightTabs>({ entries: [], selectedPath: null })
  const [tabs, setTabs] = useState(current.current)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const update = useMemoizedFn((apply: (tabs: LightTabs) => LightTabs): void => {
    current.current = apply(current.current)
    setTabs(current.current)
  })

  const updateEntry = useMemoizedFn((id: number, apply: (entry: LightTab) => LightTab): void => {
    update((tabs) => ({
      ...tabs,
      entries: tabs.entries.map((entry) => (entry.id === id ? apply(entry) : entry)),
    }))
  })

  useEffect(() => {
    let active = true
    let revision = -1
    const reading = new Set<number>()

    async function read({ id, path }: WorkbenchLightWindowFile): Promise<void> {
      reading.add(id)
      try {
        const result = await bridge.read(id)
        if (!active) return
        updateEntry(id, (entry) =>
          result.ok
            ? {
                ...entry,
                tab: { path, file: result.value, content: result.value.content },
                error: undefined,
              }
            : { ...entry, error: result.message }
        )
      } catch (reason) {
        if (active) updateEntry(id, (entry) => ({ ...entry, error: String(reason) }))
      } finally {
        reading.delete(id)
      }
    }

    function applyState(state: WorkbenchLightWindowState): void {
      if (!active || state.revision <= revision) return
      const reveal = state.reveal && state.reveal.revision > revision ? state.reveal : null
      revision = state.revision
      const ids = new Set(state.files.map(({ id }) => id))
      const previous = current.current
      const retained = previous.entries.filter(({ id }) => ids.has(id))
      const previousIds = new Set(retained.map(({ id }) => id))
      const entries = [...retained, ...state.files.filter(({ id }) => !previousIds.has(id))]
      const closedPaths = new Set(
        previous.entries.filter(({ id }) => !ids.has(id)).map(({ path }) => path)
      )
      const revealedPath = entries.find(({ id }) => id === reveal?.id)?.path
      const selectedPath =
        revealedPath ??
        resolveWorkbenchEditorSelectionAfterClose(
          previous.entries.map(({ path }) => path),
          closedPaths,
          previous.selectedPath
        ) ??
        entries[0]?.path ??
        null
      update(() => ({ entries, selectedPath }))
      setReady(true)
      setError(null)
      for (const entry of entries) {
        if (
          !('tab' in entry) &&
          !reading.has(entry.id) &&
          (!('error' in entry) || entry.id === reveal?.id)
        ) {
          void read(entry)
        }
      }
    }

    const unsubscribe = bridge.onStateChanged(applyState)
    void bridge
      .getState()
      .then((result) => {
        if (!active) return
        if (result.ok) applyState(result.value)
        else if (revision < 0) setError(result.message)
      })
      .catch((reason: unknown) => {
        if (active && revision < 0) setError(String(reason))
      })
    return () => {
      active = false
      unsubscribe()
    }
  }, [bridge, update, updateEntry])

  return { ...tabs, ready, error, current, update, updateEntry }
}
