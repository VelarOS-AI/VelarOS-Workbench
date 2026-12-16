import type {
  SystemWorkspaceGitSummary,
  WorkspaceGitFileStatusEntry,
} from '@shared/contracts/system'

/** “所有根”这一档：变更列表不按根收窄，分支与操作不显示（各看各的）。 */
export const WorkbenchGitAllRootsId = 'all'

/** 变更面板根选择器里的一项。 */
export interface WorkbenchGitRootOption {
  /** 根的稳定标识；WorkbenchGitAllRootsId 表示所有根。 */
  id: string
  /** 显示用的目录名，如 VelarOS-Platform；只有一个根时为空串（不用选）。 */
  scope: string
  /** 这个根当前的分支；不在分支上为 null。 */
  branch: Nullable<string>
  /** 这个根的改动文件数。 */
  changedFiles: number
}

/**
 * 根选择器的选项。只有一个根时返回单一项（界面不显示选择器），
 * 多个根时前面加一档“所有根”。
 */
export function buildWorkbenchGitRootOptions(
  summary: Nullable<SystemWorkspaceGitSummary>
): WorkbenchGitRootOption[] {
  const roots = summary?.roots ?? []
  const options = roots.map((root) => ({
    id: root.id,
    scope: root.scope.replace(/\/$/u, ''),
    branch: root.status.branch,
    changedFiles: root.status.changedFiles,
  }))
  if (options.length <= 1) return options
  return [
    {
      id: WorkbenchGitAllRootsId,
      scope: '',
      branch: null,
      changedFiles: roots.reduce((total, root) => total + root.status.changedFiles, 0),
    },
    ...options,
  ]
}

/**
 * 选中的根。记住的选择在新快照里找不到时退回“所有根”（或唯一的那个根），
 * 不让界面停在一个已经不存在的根上。
 */
export function resolveWorkbenchGitSelectedRootId(
  options: readonly WorkbenchGitRootOption[],
  remembered: Nullable<string>
): Nullable<string> {
  if (options.length === 0) return null
  if (options.length === 1) return options[0]!.id
  if (remembered && options.some((option) => option.id === remembered)) return remembered
  return WorkbenchGitAllRootsId
}

/**
 * 变更列表要显示的条目。选了某个根就只留那个根的文件；路径本身已经带目录前缀，
 * 不用再改。只有多个根时“所有根”才有意义。
 */
export function filterWorkbenchGitEntries(
  summary: Nullable<SystemWorkspaceGitSummary>,
  selectedId: Nullable<string>
): WorkspaceGitFileStatusEntry[] {
  const roots = summary?.roots ?? []
  if (roots.length === 0) return summary?.status?.entries ?? []
  if (roots.length === 1) return roots[0]!.status.entries
  const root = roots.find((candidate) => candidate.id === selectedId)
  if (root) return root.status.entries
  return roots.flatMap((candidate) => candidate.status.entries)
}

/**
 * 顶栏与状态栏要显示的分支：选中某个根时是它的分支；多个根且选中“所有根”时为 null，
 * 由调用方显示“多个根”。只有一个根时照旧。
 */
export function resolveWorkbenchGitDisplayBranch(
  summary: Nullable<SystemWorkspaceGitSummary>,
  selectedId: Nullable<string>
): Nullable<string> {
  const roots = summary?.roots ?? []
  if (roots.length === 0) return summary?.status?.branch ?? null
  if (roots.length === 1) return roots[0]!.status.branch
  const root = roots.find((candidate) => candidate.id === selectedId)
  return root?.status.branch ?? null
}

/**
 * 选中的根对应的目录路径：容器目录下是子仓库的目录，单根项目就是项目根。
 * 日志、贮藏、提交这些按仓库调用的操作要用它，容器根本身不是仓库。
 */
export function resolveWorkbenchGitSelectedRootPath(
  summary: Nullable<SystemWorkspaceGitSummary>,
  selectedId: Nullable<string>,
  projectRoot: string
): string {
  const roots = summary?.roots ?? []
  if (roots.length <= 1) return projectRoot
  const root = roots.find((candidate) => candidate.id === selectedId)
  if (!root) return projectRoot
  const scope = root.scope.replace(/\/+$/u, '')
  if (!scope) return projectRoot
  const separator = projectRoot.includes('\\') && !projectRoot.includes('/') ? '\\' : '/'
  const trimmed = projectRoot.replace(/[\\/]+$/u, '')
  return `${trimmed}${separator}${scope.split('/').join(separator)}`
}

/**
 * 历史、分支这类只对单个仓库有意义的视图用哪个根：选了某个根就是它；“所有根”时落到第一个根
 * （JetBrains 的 Log 同样一次只画一个根的提交图，不把几个仓库的历史交织在一起）。
 */
export function resolveWorkbenchGitHistoryRootId(
  summary: Nullable<SystemWorkspaceGitSummary>,
  selectedId: Nullable<string>
): Nullable<string> {
  const roots = summary?.roots ?? []
  if (roots.length === 0) return null
  return roots.find((root) => root.id === selectedId)?.id ?? roots[0]!.id
}

/** 项目下是不是有多个 VCS 根。 */
export function hasWorkbenchGitMultipleRoots(
  summary: Nullable<SystemWorkspaceGitSummary>
): boolean {
  // roots 可能不存在（更早的快照、或宿主还没升级）：缺了就当作单根。
  return (summary?.roots ?? []).length > 1
}

/**
 * 按选中的根收窄一份快照：顶栏分支、进行中的操作、分支菜单都只该显示选中的那个根。
 * “所有根”或只有一个根时原样返回——那种情况下聚合值本来就是对的。
 */
export function narrowWorkbenchGitSummary(
  summary: Nullable<SystemWorkspaceGitSummary>,
  selectedId: Nullable<string>
): Nullable<SystemWorkspaceGitSummary> {
  const roots = summary?.roots ?? []
  if (!summary || roots.length <= 1) return summary
  const root = roots.find((candidate) => candidate.id === selectedId)
  if (!root) return summary
  return {
    ...summary,
    status: root.status,
    branches: root.branches,
    operation: root.operation,
  }
}
