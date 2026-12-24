import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  WorkbenchEditorCommandId,
  WorkbenchEditorCommandRequest,
} from '@renderer/models/editor/workbenchEditorCommands'
import {
  createWorkbenchEditorCursorStore,
  createWorkbenchEditorFrameStore,
} from '@renderer/models/editor/workbenchEditorCursorStore'
import type { WorkbenchEditorOpenTabIntent } from '@renderer/models/editor/workbenchEditorGroups'
import type {
  WorkbenchIndentation,
  WorkbenchIndentationChange,
  WorkbenchIndentationRequest,
} from '@renderer/models/editor/workbenchIndentation'
import {
  WorkbenchNavigationHistory,
  type WorkbenchNavigationPoint,
} from '@renderer/models/editor/workbenchNavigationHistory'
import {
  closeWorkbenchGitDiffTab,
  EmptyWorkbenchGitDiffTabs,
  openWorkbenchGitDiffTab,
  refreshWorkbenchGitDiffTabs,
} from '@renderer/models/git/workbenchGitDiffTabs'
import type { WorkbenchGitChangeItem } from '@renderer/models/git/workbenchGitModel'
import type { WorkbenchLightEditorTab } from '@renderer/types/workbenchTypes'

import { isFalse, isPositiveNumber, optionalWhen, toNullable } from '@velaros-ai/velaros/core'

import type { EditorNavigationRequest } from '../components/editor/CodeInsightPanel'
import { useLatest } from '../support/genericHooks'

/** 打开文件时带给编辑器控制器的：标签怎么开、没开着时开在哪一组。 */
export interface WorkbenchEditorOpenTabRequest extends WorkbenchEditorOpenTabIntent {
  groupIndex?: number
}

/** 跳到某个位置时的选项：选中的范围、要不要抢焦点、标签怎么开、没开着时开在哪一组。 */
export type WorkbenchEditorLocationOptions = Pick<
  EditorNavigationRequest,
  'endLine' | 'endColumn' | 'focus' | 'revealSource'
> &
  WorkbenchEditorOpenTabRequest

/** 编辑器区里的一个内置 webview 调试选项卡。 */
export interface WorkbenchDebugTab {
  id: string
  url: string
  title: string
}

const WorkbenchAgentBrowserTabPrefix = 'agent-browser:'

/** 用 host（含端口）作为调试选项卡标题，取不到就退回原始 URL。 */
function deriveDebugTabTitle(url: string): string {
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

interface UseWorkbenchEditorNavigationStateOptions {
  /** 所有仓库的改动。没有读到 Git 状态时，保留已打开的差异标签。 */
  gitChangeItems: Nullable<readonly WorkbenchGitChangeItem[]>
  selectedFilePath: Nullable<string>
  /** 全局动作所在的编辑器组（0 左，1 右）：后退 / 前进记下它。 */
  focusedGroupIndex?: number
  /** 这个文件的标签在哪一组、或者打开它时会落在哪一组（见 resolveWorkbenchEditorTabGroupIndex）。 */
  resolveFileGroupIndex?: (path: string, preferredGroupIndex?: number) => number
  /** 打开文件并切过去；给出标签的路径（规范化后的，可能与传进去的写法不同），没打开给 null。 */
  onSelectFile: (
    path: string,
    options?: WorkbenchEditorOpenTabRequest
  ) => Promise<LooseOptional<string>>
  /** 左边那组上盖的标签（Git 对比、只读预览、网页调试）被用户打开或切到：全局动作交给左边那组。 */
  onPrimaryGroupTabShown?: () => void
}

export function useWorkbenchEditorNavigationState({
  gitChangeItems,
  selectedFilePath,
  focusedGroupIndex = 0,
  resolveFileGroupIndex,
  onSelectFile,
  onPrimaryGroupTabShown,
}: UseWorkbenchEditorNavigationStateOptions) {
  const onSelectFileLatest = useLatest(onSelectFile)
  const onPrimaryGroupTabShownLatest = useLatest(onPrimaryGroupTabShown)
  const resolveFileGroupIndexLatest = useLatest(resolveFileGroupIndex)
  const focusedGroupIndexLatest = useLatest(focusedGroupIndex)
  const [cursorStore] = useState(createWorkbenchEditorCursorStore)
  const { getSnapshot: readCursorPosition, set: setCursorPosition } = cursorStore
  const [gitDiff, setGitDiff] = useState(EmptyWorkbenchGitDiffTabs)
  const diffItem = gitDiff.tabs.find((tab) => tab.id === gitDiff.activeId)?.item ?? null
  const hideGitDiff = useCallback((): void => {
    setGitDiff((current) => (current.activeId ? { ...current, activeId: null } : current))
  }, [])
  const closeAllGitDiffTabs = useCallback((): void => setGitDiff(EmptyWorkbenchGitDiffTabs), [])
  const [lightTab, setLightTab] = useState<Nullable<WorkbenchLightEditorTab>>(null)
  const [debugTabs, setDebugTabs] = useState<WorkbenchDebugTab[]>([])
  const [activeDebugTabId, setActiveDebugTabId] = useState<Nullable<string>>(null)
  /** Agent 浏览器标签属于哪个聊天会话；会话的浏览器没进站点时为 null。 */
  const [agentBrowserTabSessionId, setAgentBrowserTabSessionId] = useState<Nullable<string>>(null)
  const debugTabsRef = useLatest(debugTabs)
  const [navigationRequest, setNavigationRequest] =
    useState<Nullable<EditorNavigationRequest>>(null)
  const restoreCursor = useCallback((path: string, line: number, column?: number): void => {
    setNavigationRequest((request) => ({
      id: (request?.id ?? 0) + 1,
      path,
      line,
      column,
      focus: false,
    }))
  }, [])
  // 状态栏显示的缩进（编辑器报上来），以及状态栏缩进菜单交回编辑器的操作。
  const [indentation, setIndentation] = useState<Nullable<WorkbenchIndentation>>(null)
  const [indentationRequest, setIndentationRequest] =
    useState<Nullable<WorkbenchIndentationRequest>>(null)
  const requestIndentationChange = useCallback((change: WorkbenchIndentationChange): void => {
    setIndentationRequest((current) => ({ id: (current?.id ?? 0) + 1, change }))
  }, [])
  // 命令面板交给编辑器去做的代码动作（快速修复……）：作用在光标处，只有编辑器自己知道光标在哪。
  const [editorCommandRequest, setEditorCommandRequest] =
    useState<Nullable<WorkbenchEditorCommandRequest>>(null)
  const requestEditorCommand = useCallback((command: WorkbenchEditorCommandId): void => {
    setEditorCommandRequest((current) => ({ id: (current?.id ?? 0) + 1, command }))
  }, [])
  const [activeProblemStore] = useState(() =>
    createWorkbenchEditorFrameStore<Nullable<string>>(null)
  )
  const { set: setActiveProblemId } = activeProblemStore

  useEffect(() => {
    setActiveProblemId(null)
  }, [selectedFilePath, setActiveProblemId])

  // 后退 / 前进：切文件、跳到定义或某一行之前记下当前的文件和光标。
  const navigationHistoryRef = useRef(new WorkbenchNavigationHistory())
  const selectedFilePathLatest = useLatest(selectedFilePath)
  const currentNavigationPoint = (): Nullable<WorkbenchNavigationPoint> => {
    const path = selectedFilePathLatest.current
    if (!path) return null
    const { line, column } = readCursorPosition()
    return { path, line, column, group: focusedGroupIndexLatest.current }
  }
  const recordNavigationPoint = useCallback((): void => {
    const path = selectedFilePathLatest.current
    if (!path) return
    const { line, column } = readCursorPosition()
    navigationHistoryRef.current.record({
      path,
      line,
      column,
      group: focusedGroupIndexLatest.current,
    })
  }, [focusedGroupIndexLatest, readCursorPosition, selectedFilePathLatest])

  /** 回到左组的文件编辑器：保留 Git 对比和网页调试标签，关闭只读预览。 */
  const uncoverPrimaryGroup = useCallback((): void => {
    hideGitDiff()
    setLightTab(null)
    setActiveDebugTabId(null)
  }, [hideGitDiff])

  /**
   * 要在编辑区里显示一个文件了：它落在左边那组时，把盖在那组编辑器上的标签让开。落在右边那组时不动它们——
   * 那些标签只在左边那组里。
   */
  function revealFileGroup(path: string, groupIndex?: number): void {
    if ((resolveFileGroupIndexLatest.current?.(path, groupIndex) ?? 0) === 0) uncoverPrimaryGroup()
  }

  async function selectFile(
    path: string,
    intent?: WorkbenchEditorOpenTabRequest
  ): Promise<Nullable<string>> {
    if (path !== selectedFilePathLatest.current) recordNavigationPoint()
    revealFileGroup(path, intent?.groupIndex)
    return (await onSelectFileLatest.current(path, intent)) ?? null
  }

  async function goToLocation(
    path: string,
    line: number,
    column?: number,
    options?: WorkbenchEditorLocationOptions
  ): Promise<Nullable<string>> {
    recordNavigationPoint()
    return openLocation(path, line, column, options)
  }

  /**
   * 后退或前进到历史里的位置（这一步本身不再记进历史）：文件还开着就去它所在的那一组；标签已经关掉时在
   * 当时那一组里以预览标签重新打开（与 VS Code 一致）。
   */
  async function goThroughHistory(direction: 'back' | 'forward'): Promise<void> {
    const history = navigationHistoryRef.current
    const current = currentNavigationPoint()
    const target = direction === 'back' ? history.back(current) : history.forward(current)
    if (target)
      await openLocation(target.path, target.line, target.column, {
        preview: true,
        groupIndex: target.group,
      })
  }

  async function openLocation(
    path: string,
    line: number,
    column?: number,
    options?: WorkbenchEditorLocationOptions
  ): Promise<Nullable<string>> {
    revealFileGroup(path, options?.groupIndex)
    // 已经是当前文件时也过一遍：普通打开要把预览标签留下。
    const openedPath = await onSelectFileLatest.current(path, {
      preview: options?.preview,
      keepSource: options?.keepSource,
      groupIndex: options?.groupIndex,
    })

    setNavigationRequest((request) => ({
      id: (request?.id ?? 0) + 1,
      // 定位请求按标签的路径找编辑器：用打开之后的那个写法（还在读的文件先按传进来的，读完补跳）。
      path: openedPath ?? path,
      line,
      column,
      endLine: optionalWhen(isPositiveNumber, options?.endLine),
      endColumn: optionalWhen(isPositiveNumber, options?.endColumn),
      revealSource: options?.revealSource,
      focus: optionalWhen(isFalse, options?.focus),
    }))
    return openedPath ?? null
  }

  useEffect(() => {
    if (!gitChangeItems) return
    setGitDiff((current) => refreshWorkbenchGitDiffTabs(current, gitChangeItems))
  }, [gitChangeItems])

  function openDiff(item: WorkbenchGitChangeItem): void {
    onPrimaryGroupTabShownLatest.current?.()
    setLightTab(null)
    setActiveDebugTabId(null)
    setGitDiff((current) => openWorkbenchGitDiffTab(current, item))
  }

  function selectGitDiffTab(id: string): void {
    onPrimaryGroupTabShownLatest.current?.()
    setLightTab(null)
    setActiveDebugTabId(null)
    setGitDiff((current) =>
      current.activeId !== id && current.tabs.some((tab) => tab.id === id)
        ? { ...current, activeId: id }
        : current
    )
  }

  function openLightTab(tab: WorkbenchLightEditorTab): void {
    onPrimaryGroupTabShownLatest.current?.()
    hideGitDiff()
    setActiveDebugTabId(null)
    setLightTab(tab)
  }

  const openDebugTab = useCallback(
    (rawUrl: string): void => {
      const url = rawUrl.trim()
      if (!url) return

      onPrimaryGroupTabShownLatest.current?.()
      // webview 调试页与 diff/light 互斥（都占编辑区）。
      hideGitDiff()
      setLightTab(null)

      const existing = debugTabsRef.current.find((tab) => tab.url === url)
      if (existing) {
        setActiveDebugTabId(existing.id)
        return
      }

      const id = `debug-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      setDebugTabs((current) => [...current, { id, url, title: deriveDebugTabTitle(url) }])
      setActiveDebugTabId(id)
    },
    [debugTabsRef, hideGitDiff, onPrimaryGroupTabShownLatest]
  )

  const selectDebugTab = useCallback(
    (id: string): void => {
      onPrimaryGroupTabShownLatest.current?.()
      hideGitDiff()
      setLightTab(null)
      setActiveDebugTabId(id)
    },
    [hideGitDiff, onPrimaryGroupTabShownLatest]
  )

  const closeDebugTab = useCallback((id: string): void => {
    setDebugTabs((current) => {
      const next = current.filter((tab) => tab.id !== id)
      setActiveDebugTabId((active) => (active === id ? toNullable(next.at(-1)?.id) : active))
      return next
    })
  }, [])

  const navigateDebugTab = useCallback((id: string, url: string, title?: string): void => {
    setDebugTabs((current) =>
      current.map((tab) =>
        tab.id === id ? { ...tab, url, title: title?.trim() || deriveDebugTabTitle(url) } : tab
      )
    )
  }, [])

  const agentBrowserTabId = agentBrowserTabSessionId
    ? `${WorkbenchAgentBrowserTabPrefix}${agentBrowserTabSessionId}`
    : null
  /** Agent 进了站点：打开（或切到）这个会话的浏览器标签。 */
  const openAgentBrowserTab = useCallback(
    (sessionId: string): void => {
      const normalizedSessionId = sessionId.trim()
      if (!normalizedSessionId) return

      setAgentBrowserTabSessionId(normalizedSessionId)
      hideGitDiff()
      setLightTab(null)
      setActiveDebugTabId(`${WorkbenchAgentBrowserTabPrefix}${normalizedSessionId}`)
    },
    [hideGitDiff]
  )
  const selectAgentBrowserTab = useCallback((): void => {
    if (!agentBrowserTabSessionId) return

    onPrimaryGroupTabShownLatest.current?.()
    hideGitDiff()
    setLightTab(null)
    setActiveDebugTabId(`${WorkbenchAgentBrowserTabPrefix}${agentBrowserTabSessionId}`)
  }, [agentBrowserTabSessionId, hideGitDiff, onPrimaryGroupTabShownLatest])
  /** 会话的浏览器离站（或换了会话）：收起标签；给了会话就只收那个会话的。 */
  const closeAgentBrowserTab = useCallback((expectedSessionId?: string): void => {
    setAgentBrowserTabSessionId((sessionId) => {
      if (expectedSessionId && sessionId !== expectedSessionId) return sessionId
      if (sessionId) {
        const id = `${WorkbenchAgentBrowserTabPrefix}${sessionId}`
        setActiveDebugTabId((active) => (active === id ? null : active))
      }
      return null
    })
  }, [])
  const agentBrowser = {
    tabId: agentBrowserTabId,
    sessionId: agentBrowserTabSessionId,
    open: openAgentBrowserTab,
    select: selectAgentBrowserTab,
    close: closeAgentBrowserTab,
  }
  const debug = {
    tabs: debugTabs,
    activeTabId: activeDebugTabId,
    openTab: openDebugTab,
    selectTab: selectDebugTab,
    closeTab: closeDebugTab,
    navigateTab: navigateDebugTab,
    agentBrowser,
  }

  function updateLightTabContent(content: string): void {
    setLightTab((current) => (current ? { ...current, content } : null))
  }

  function patchLightTabMetadata(metadata: { size: number; modifiedAt: number }): void {
    setLightTab((current) => (current ? { ...current, ...metadata } : null))
  }

  return {
    activeProblemStore,
    cursorStore,
    diffItem,
    gitDiff,
    goToLocation,
    goBack: () => goThroughHistory('back'),
    goForward: () => goThroughHistory('forward'),
    recordNavigationPoint,
    indentation,
    setIndentation,
    indentationRequest,
    requestIndentationChange,
    editorCommandRequest,
    requestEditorCommand,
    restoreCursor,
    lightTab,
    navigationRequest,
    openDiff,
    openLightTab,
    updateLightTabContent,
    patchLightTabMetadata,
    selectFile,
    setActiveProblemId,
    setCursorPosition,
    readCursorPosition,
    debug,
    selectGitDiffTab,
    closeGitDiffTab: (id: string) => setGitDiff((current) => closeWorkbenchGitDiffTab(current, id)),
    closeAllGitDiffTabs,
    closeLightTab: () => setLightTab(null),
    /** 左边那组要显示文件了（标签从右边那组挪了过来）：把盖在那组编辑器上的标签让开。 */
    uncoverPrimaryGroup,
  }
}
