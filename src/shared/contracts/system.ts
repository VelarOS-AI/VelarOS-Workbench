import type { WorkbenchGitBlame } from '../workbenchGitBlame'

import type {
  WorkspaceGitBranch,
  WorkspaceGitCommitResult,
  WorkspaceGitDetachedHead,
  WorkspaceGitDiffOptions,
  WorkspaceGitDiffResult,
  WorkspaceGitFileAction,
  WorkspaceGitFileActionResult,
  WorkspaceGitResetResult,
  WorkspaceGitFileStatusEntry,
  WorkspaceGitLineStats,
  WorkspaceGitLogEntry,
  WorkspaceGitLogOptions,
  WorkspaceGitOperationResult,
  WorkspaceGitOperationState,
  WorkspaceGitRemoteAction,
  WorkspaceGitRemoteActionResult,
  WorkspaceGitStash,
  WorkspaceGitStashActionResult,
  WorkspaceGitStatusResult,
} from './workspaceGit'

export type SystemDefaultEditorId =
  | 'velaros-light'
  | 'system'
  | 'visual-studio-code'
  | 'cursor'
  | 'windsurf'
  | 'trae'
  | 'zed'
  | 'webstorm'
  | 'sublime-text'

export interface SystemGitConfig {
  githubToken: string
  privateKeyPath: string
}

export interface SystemWorkspaceFilesChangedEvent {
  kind: 'velaros.systemWorkspaceFilesChanged'
  source?: 'filesystem-watch' | 'file-change-transaction'
  rootPath: string
  paths: string[]
  sessionIds: string[]
  changedAt: number
}

/**
 * 一个 VCS 根。项目可以并排挂着好几个仓库（一个文件夹装多个独立项目是常见布局），
 * 每个仓库是一个独立的根：分支、历史、进行到一半的操作都只对单个根有意义。
 */
export interface WorkspaceGitRoot {
  /** 稳定标识，用仓库的 git 目录绝对路径；跨刷新不变，界面靠它记住选中的根。 */
  id: string
  /** 仓库在项目根下的目录，带结尾斜杠；仓库就是项目根时为空串。 */
  scope: string
  /** 这个根里的改动；路径已折回项目根（带 scope 前缀）。 */
  status: WorkspaceGitStatusResult
  branches: WorkspaceGitBranch[]
  lineStats: WorkspaceGitLineStats
  /** 这个根里进行到一半的合并、变基、拣选或撤销；没有为 null。 */
  operation: Nullable<WorkspaceGitOperationState>
}

export interface SystemWorkspaceGitSummary {
  rootPath: Nullable<string>
  repository: boolean
  checkedAt: number
  /** 项目下的全部 VCS 根：单仓库项目一个，容器目录多个，没有仓库时为空。 */
  roots: WorkspaceGitRoot[]
  /**
   * 全部根合起来的改动总览，路径带各自的 scope 前缀。只用于“所有根”这一层，
   * 不承载分支语义——分支看 roots[].branches。
   */
  status: Nullable<WorkspaceGitStatusResult>
  /** 只有一个根时是它的分支；多个根时为空（各看各的）。 */
  branches: WorkspaceGitBranch[]
  /** 全部根加起来。 */
  lineStats: WorkspaceGitLineStats
  /** 只有一个根时是它的操作；多个根时看 roots[].operation。 */
  operation: Nullable<WorkspaceGitOperationState>
}

export interface SystemWorkspaceGitLineStatsSnapshot {
  rootPath: Nullable<string>
  repository: boolean
  checkedAt: number
  lineStats: WorkspaceGitLineStats
  /** 当前分支；HEAD 是分离的时为 null，这时看 `detachedHead`。 */
  branch: Nullable<string>
  detachedHead: Nullable<WorkspaceGitDetachedHead>
}

export interface SystemWorkspaceGitCommitResult {
  rootPath: string
  commit: WorkspaceGitCommitResult
  summary: SystemWorkspaceGitSummary
}

export interface SystemWorkspaceGitCommitMessageResult {
  rootPath: string
  message: Nullable<string>
}

export interface SystemWorkspaceGitDiffResult extends WorkspaceGitDiffResult {
  rootPath: string
}

export interface SystemWorkspaceGitFileAtCommitResult {
  rootPath: string
  content: string
}

/** 每一行最后是哪个提交改的。文件还没纳入版本管理时 `lines` 是空的。 */
export interface SystemWorkspaceGitBlameResult extends WorkbenchGitBlame {
  rootPath: string
}

export interface SystemWorkspaceGitSwitchBranchResult {
  rootPath: string
  previousBranch: Nullable<string>
  branch: string
  summary: SystemWorkspaceGitSummary
}

export interface SystemWorkspaceGitCreateBranchResult {
  rootPath: string
  currentBranch: Nullable<string>
  branch: string
  summary: SystemWorkspaceGitSummary
}

export interface SystemWorkspaceGitInitializeRepositoryResult {
  rootPath: string
  summary: SystemWorkspaceGitSummary
}

export interface SystemWorkspaceGitLogResult {
  rootPath: string
  checkedAt: number
  /** 子提交排在父提交前面。 */
  commits: WorkspaceGitLogEntry[]
  /** 这一页后面还有提交（按 `skip` 接着读）。 */
  hasMore: boolean
}

export interface SystemWorkspaceGitFileActionRequest {
  sessionId: string
  action: WorkspaceGitFileAction
  paths: string[]
}

export interface SystemWorkspaceGitFileActionResult {
  rootPath: string
  fileAction: WorkspaceGitFileActionResult
  summary: SystemWorkspaceGitSummary
}

export interface SystemWorkspaceGitHunkActionResult {
  rootPath: string
  summary: SystemWorkspaceGitSummary
}

export interface SystemWorkspaceGitResetResult {
  rootPath: string
  reset: WorkspaceGitResetResult
  summary: SystemWorkspaceGitSummary
}

export interface SystemWorkspaceGitOperationResult {
  rootPath: string
  operation: WorkspaceGitOperationResult
  summary: SystemWorkspaceGitSummary
}

export interface SystemWorkspaceGitStashListResult {
  rootPath: string
  /** 最新的在前（`stash@{0}`）。 */
  stashes: WorkspaceGitStash[]
}

/** 贮藏了改动：新贮藏、贮藏之后的全部贮藏和工作区状态。 */
export interface SystemWorkspaceGitStashResult {
  rootPath: string
  stash: WorkspaceGitStash
  stashes: WorkspaceGitStash[]
  summary: SystemWorkspaceGitSummary
}

export interface SystemWorkspaceGitStashActionResult {
  rootPath: string
  stashAction: WorkspaceGitStashActionResult
  stashes: WorkspaceGitStash[]
  summary: SystemWorkspaceGitSummary
}

export interface SystemWorkspaceGitActionRequest {
  sessionId: string
  action: WorkspaceGitRemoteAction
  branch?: string
  githubToken?: string
  privateKeyPath?: string
  /** 这次操作的编号：给了之后凭它中途取消。 */
  operationId?: string
}

export interface SystemWorkspaceGitActionResult {
  rootPath: string
  action: WorkspaceGitRemoteActionResult
  summary: SystemWorkspaceGitSummary
}

export interface SystemOpenPathOptions {
  editor?: SystemDefaultEditorId
}

export interface SystemOpenPathResult {
  path: string
  opened: boolean
  editor?: SystemDefaultEditorId
  application?: LooseOptional<string>
}

export interface SystemFileChangePreviewResult {
  changeId: string
  rootPath?: string
  path: string
  created: boolean
  deleted?: boolean
  rolledBack: boolean
  revertAvailable?: boolean
  beforeContent: string
  afterContent: string
}

export type {
  WorkspaceGitBranch,
  WorkspaceGitCommitResult,
  WorkspaceGitDiffOptions,
  WorkspaceGitFileAction,
  WorkspaceGitFileStatusEntry,
  WorkspaceGitLineStats,
  WorkspaceGitLogEntry,
  WorkspaceGitLogOptions,
  WorkspaceGitRemoteAction,
  WorkspaceGitRemoteActionResult,
  WorkspaceGitStatusResult,
}
