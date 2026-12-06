import { useEffect, useState } from 'react'
import { useWorkbenchHostRuntime } from '@renderer/host/WorkbenchHostProvider'
import {
  buildWorkbenchLanguageServiceOpenFiles,
  buildWorkbenchLanguageServiceRequestBase,
  usesWorkbenchInlayHintLanguageService,
} from '@renderer/models/editor/workbenchCodeMirrorLanguageService'
import { getWorkbenchLanguageServiceDocumentSymbols } from '@renderer/models/editor/workbenchLanguageServiceIpc'
import { fileLanguage } from '@renderer/models/shared/workbenchUtils'
import { readWorkbenchProjectRunSettings } from '@renderer/models/workbenchPreferences'
import type { WorkbenchOpenEditorTab } from '@renderer/types/workbenchTypes'

import {
  type WorkbenchLanguageServiceDocumentSymbol,
  type WorkbenchLanguageServiceWorkspaceSymbol,
} from '@shared/contracts/workbench'
import { readWorkbenchPythonToolchains } from '@shared/workbenchToolchains'

import { useLatest, useTimerScope } from '../support/genericHooks'

type QuickOpenSymbol = WorkbenchLanguageServiceDocumentSymbol &
  Partial<Pick<WorkbenchLanguageServiceWorkspaceSymbol, 'path' | 'container'>>

/** `@` 读取当前文件大纲，`@@` 按输入查询工作区里的语言服务。 */
export function useWorkbenchQuickOpenSymbols({
  enabled,
  projectRoot,
  path,
  content,
  openTabs,
  query,
  files,
}: {
  enabled: boolean
  projectRoot: Nullable<string>
  path: Nullable<string>
  content: string
  openTabs: readonly WorkbenchOpenEditorTab[]
  query?: string
  files?: Nullable<readonly string[]>
}): Nullable<readonly QuickOpenSymbol[]> {
  const hostRuntime = useWorkbenchHostRuntime()
  const timers = useTimerScope('WorkbenchQuickOpenSymbols')
  const openTabsLatest = useLatest(openTabs)
  const key =
    enabled && projectRoot && (query ?? path)
      ? JSON.stringify([projectRoot, query, query === undefined ? path : null])
      : ''
  const [state, setState] = useState<{ key: string; symbols: readonly QuickOpenSymbol[] }>()

  useEffect(() => {
    if (!key || !projectRoot) return
    let cancelled = false
    const search = async (): Promise<void> => {
      let symbols: readonly QuickOpenSymbol[] = []
      try {
        const tabs = openTabsLatest.current
        if (query !== undefined) {
          const anchors = new Map<string, string>()
          for (const candidate of [path, ...tabs.map((tab) => tab.path), ...(files ?? [])]) {
            if (!candidate || !usesWorkbenchInlayHintLanguageService(candidate)) continue
            const directory = candidate.slice(0, candidate.lastIndexOf('/') + 1)
            const identity = directory + fileLanguage(candidate)
            if (!anchors.has(identity)) anchors.set(identity, candidate)
            if (anchors.size >= 256) break
          }
          const result =
            await hostRuntime.kernel.project.getWorkbenchLanguageServiceWorkspaceSymbols?.({
              projectRoot,
              query,
              anchorPaths: [...anchors.values()],
              openFiles: buildWorkbenchLanguageServiceOpenFiles(tabs),
              pythonToolchains: readWorkbenchPythonToolchains(
                readWorkbenchProjectRunSettings(projectRoot).toolchains
              ),
            })
          if (result?.ok) symbols = result.data
        } else if (path) {
          const result = await getWorkbenchLanguageServiceDocumentSymbols(
            buildWorkbenchLanguageServiceRequestBase({
              projectRoot,
              path,
              language: fileLanguage(path),
              content,
              openTabs: tabs,
            }),
            hostRuntime
          )
          if (result.ok) symbols = result.data.symbols
        }
      } catch {
        // arch-guard:silent-catch-ok 文件搜索面板在语言服务不可用时仍可继续使用。
      }
      if (!cancelled) setState({ key, symbols })
    }
    const timer = query ? timers.after(160, () => void search()) : undefined
    if (!timer) void search()
    return () => {
      cancelled = true
      timer?.cancel()
    }
  }, [content, files, hostRuntime, key, openTabsLatest, path, projectRoot, query, timers])

  return state?.key === key ? state.symbols : null
}
