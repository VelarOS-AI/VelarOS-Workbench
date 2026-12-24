import { type SystemWorkspaceGitSummary } from '@shared/contracts/system'

import type { WorkbenchGitChangeItem } from '../../models/git/workbenchGitModel'
import type { WorkbenchGitRootOption } from '../../models/git/workbenchGitRoots'

/** 提交与变更工具窗口共享的版本控制会话快照和刷新接线。 */
export interface WorkbenchGitPanelSessionProps {
  workspaceRoot: string
  gitSshKeyPath?: string
  summary: Nullable<SystemWorkspaceGitSummary>
  changeItems: WorkbenchGitChangeItem[]
  hasUnsavedOpenTabs: boolean
  isLoading: boolean
  error: Nullable<string>
  isGitMissing: boolean
  selectedFilePath: Nullable<string>
  /** 项目下的 VCS 根；多于一个时界面显示根选择器。 */
  rootOptions: readonly WorkbenchGitRootOption[]
  /** 当前选中的根；WorkbenchGitAllRootsId 表示所有根。 */
  selectedRootId: Nullable<string>
  /** 仓库推送目标跟随顶栏分支控件。 */
  pushRootId?: Nullable<string>
  onSelectRoot: (id: string) => void
  onRefresh: () => Promise<void> | void
}

/** 工作台变更工具窗口使用的版本控制属性，包含历史与分支面板。 */
export interface WorkbenchChangesPanelGitProps extends WorkbenchGitPanelSessionProps {
  projectRoot: string
  onRepositoryChanged: () => Promise<void> | void
}
