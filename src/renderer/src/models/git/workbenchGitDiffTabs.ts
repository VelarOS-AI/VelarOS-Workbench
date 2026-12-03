import { getCommitPanelItemKey } from './commitPanel.model'
import { isSameWorkbenchGitChangeItem, type WorkbenchGitChangeItem } from './workbenchGitModel'

interface WorkbenchGitDiffTab {
  readonly id: string
  readonly item: WorkbenchGitChangeItem
  readonly focusFirstChangeRequestId: number
}

export interface WorkbenchGitDiffTabs {
  readonly tabs: readonly WorkbenchGitDiffTab[]
  readonly activeId: string | null
}

export const EmptyWorkbenchGitDiffTabs: WorkbenchGitDiffTabs = { tabs: [], activeId: null }

export function openWorkbenchGitDiffTab(
  state: WorkbenchGitDiffTabs,
  item: WorkbenchGitChangeItem
): WorkbenchGitDiffTabs {
  const id = getCommitPanelItemKey(item)
  const index = state.tabs.findIndex((tab) => tab.id === id)
  const tab = {
    id,
    item,
    focusFirstChangeRequestId: (state.tabs[index]?.focusFirstChangeRequestId ?? 0) + 1,
  }
  const tabs = [...state.tabs]
  if (index === -1) tabs.push(tab)
  else tabs[index] = tab
  return { tabs, activeId: id }
}

export function closeWorkbenchGitDiffTab(
  state: WorkbenchGitDiffTabs,
  id: string
): WorkbenchGitDiffTabs {
  const index = state.tabs.findIndex((tab) => tab.id === id)
  if (index === -1) return state
  const tabs = state.tabs.filter((tab) => tab.id !== id)
  const activeId =
    state.activeId === id ? ((tabs[index] ?? tabs[index - 1])?.id ?? null) : state.activeId
  return { tabs, activeId }
}

/** 保留仍有改动的标签；仅当原侧消失时，把标签跟到文件的另一侧。 */
export function refreshWorkbenchGitDiffTabs(
  state: WorkbenchGitDiffTabs,
  items: readonly WorkbenchGitChangeItem[]
): WorkbenchGitDiffTabs {
  if (!state.tabs.length) return state
  const byId = new Map(items.map((item) => [getCommitPanelItemKey(item), item]))
  const byPath = new Map<string, WorkbenchGitChangeItem>()
  for (const item of items) if (!byPath.has(item.path)) byPath.set(item.path, item)
  const openIds = new Set(state.tabs.map((tab) => tab.id))
  const next = new Map<string, WorkbenchGitDiffTab>()
  let activeId = state.activeId
  for (const tab of state.tabs) {
    const item = byId.get(tab.id) ?? byPath.get(tab.item.path)
    if (!item) continue
    const id = getCommitPanelItemKey(item)
    if (activeId === tab.id) activeId = id
    if (next.has(id) || (id !== tab.id && openIds.has(id))) continue
    next.set(id, isSameWorkbenchGitChangeItem(tab.item, item) ? tab : { ...tab, id, item })
  }
  const tabs = [...next.values()]
  if (activeId !== null && !next.has(activeId)) activeId = tabs.at(-1)?.id ?? null
  if (
    activeId === state.activeId &&
    tabs.length === state.tabs.length &&
    tabs.every((tab, index) => tab === state.tabs[index])
  )
    return state
  return { tabs, activeId }
}
