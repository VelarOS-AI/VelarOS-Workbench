import type {
  SystemWorkspaceGitSummary,
  WorkspaceGitFileStatusEntry,
} from '@shared/contracts/system'
import type { WorkspaceGitRoot } from '@shared/contracts/workspaceGit'

/**
 * 界面不再提供“所有仓库”这一档（一个仓库一个标签）。
 * 保留这个标识只为让还引用它的分支不至于编译不过：选项里永远不会出现它。
 */
export const WorkbenchGitAllRootsId = '__all_roots__'

/** 变更面板里的一档：一个仓库，也就是一个 VCS 根。 */
export interface WorkbenchGitRootOption {
  id: string
  /** 显示用的目录名，如 VelarOS-Platform；仓库就是项目根时为空串。 */
  scope: string
  /** 这个仓库当前的分支；不在分支上为 null。 */
  branch: Nullable<string>
  /** 这个仓库的改动文件数。 */
  changedFiles: number
}

/**
 * 切换条的选项：一个仓库一项，没有“全部混在一起”这一档。
 * 每个仓库的分支、历史、进行中的操作都是独立的，混着看反而不知道在操作谁。
 */
export function buildWorkbenchGitRootOptions(
  summary: Nullable<SystemWorkspaceGitSummary>
): WorkbenchGitRootOption[] {
  return (summary?.roots ?? []).map((root) => ({
    id: root.id,
    scope: root.scope.replace(/\/$/u, ''),
    branch: root.status.branch,
    changedFiles: root.status.changedFiles,
  }))
}

/** 记住的仓库这次不存在了就退回第一个，不停在一个已经没有的仓库上。 */
export function resolveWorkbenchGitSelectedRootId(
  options: readonly WorkbenchGitRootOption[],
  remembered: Nullable<string>
): Nullable<string> {
  if (options.length === 0) return null
  if (remembered && options.some((option) => option.id === remembered)) return remembered
  return options[0]!.id
}

/** 选中仓库的改动条目；路径已带目录前缀，直接显示。 */
export function filterWorkbenchGitEntries(
  summary: Nullable<SystemWorkspaceGitSummary>,
  selectedId: Nullable<string>
): WorkspaceGitFileStatusEntry[] {
  const roots = summary?.roots ?? []
  if (roots.length === 0) return summary?.status?.entries ?? []
  const root = roots.find((candidate) => candidate.id === selectedId) ?? roots[0]!
  return root.status.entries
}

/** 工作区相对路径所属的仓库。 */
export function findWorkbenchGitRootForPath(
  roots: readonly WorkspaceGitRoot[],
  path: string
): WorkspaceGitRoot | undefined {
  return (
    roots.find((root) => root.scope && path.startsWith(root.scope)) ??
    roots.find((root) => !root.scope)
  )
}

export function isWorkbenchGitContainer(summary: Nullable<SystemWorkspaceGitSummary>): boolean {
  return !!summary?.roots?.some((root) => root.scope)
}

/** 顶栏与状态栏显示的分支：选中仓库自己的。 */
export function resolveWorkbenchGitDisplayBranch(
  summary: Nullable<SystemWorkspaceGitSummary>,
  selectedId: Nullable<string>
): Nullable<string> {
  const roots = summary?.roots ?? []
  if (roots.length === 0) return summary?.status?.branch ?? null
  const root = roots.find((candidate) => candidate.id === selectedId) ?? roots[0]!
  return root.status.branch
}

/** 按选中的仓库收窄一份快照：分支、操作和计数都取这个仓库。 */
export function narrowWorkbenchGitSummary(
  summary: Nullable<SystemWorkspaceGitSummary>,
  selectedId: Nullable<string>
): Nullable<SystemWorkspaceGitSummary> {
  const roots = summary?.roots ?? []
  if (!summary || roots.length === 0) return summary
  const root = roots.find((candidate) => candidate.id === selectedId) ?? roots[0]!
  return {
    ...summary,
    status: root.status,
    branches: root.branches,
    operation: root.operation,
    lineStats: root.lineStats,
  }
}

/**
 * 选中仓库对应的目录：容器目录下是子仓库的目录，单仓库项目就是项目根。
 * 日志、贮藏、提交、推送这些按仓库调用的操作都用它。
 */
export function resolveWorkbenchGitSelectedRootPath(
  summary: Nullable<SystemWorkspaceGitSummary>,
  selectedId: Nullable<string>,
  projectRoot: string
): string {
  const roots = summary?.roots ?? []
  const root = roots.find((candidate) => candidate.id === selectedId)
  if (!root) return projectRoot
  const scope = root.scope.replace(/\/+$/u, '')
  if (!scope) return projectRoot
  const separator = projectRoot.includes('\\') && !projectRoot.includes('/') ? '\\' : '/'
  const trimmed = projectRoot.replace(/[\\/]+$/u, '')
  return `${trimmed}${separator}${scope.split('/').join(separator)}`
}

/** 项目下是不是有多个仓库。 */
export function hasWorkbenchGitMultipleRoots(
  summary: Nullable<SystemWorkspaceGitSummary>
): boolean {
  return (summary?.roots ?? []).length > 1
}

/** 历史视图用的根：选中的仓库；没选中就第一个。 */
export function resolveWorkbenchGitHistoryRootId(
  summary: Nullable<SystemWorkspaceGitSummary>,
  selectedId: Nullable<string>
): Nullable<string> {
  const roots = summary?.roots ?? []
  if (roots.length === 0) return null
  return (roots.find((root) => root.id === selectedId) ?? roots[0]!).id
}
