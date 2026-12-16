import { type ReactElement } from 'react'
import { GitBranchIcon } from '@phosphor-icons/react'

import type { WorkbenchGitRootOption } from '../../models/git/workbenchGitRoots'
import styles from '../../styles/workbenchPageStyles'

/**
 * 项目下并排多个仓库时的仓库切换条：一个仓库一个标签，没有“全部”这一档。
 *
 * 观感对齐编辑器顶部的文件标签（紧凑、底部贴边、选中项接住下方内容），
 * 因为它就是在切换“现在这个面板在看哪个仓库”。
 * 只有一个仓库时不渲染。
 */
export function WorkbenchGitRootTabs({
  options,
  selectedId,
  onSelect,
  rootLabel,
}: {
  options: readonly WorkbenchGitRootOption[]
  selectedId: Nullable<string>
  onSelect: (id: string) => void
  /** 仓库就是项目根时标签上显示的名字。 */
  rootLabel: string
}): Nullable<ReactElement> {
  if (options.length <= 1) return null
  return (
    <div className={styles.gitRootTabs} role="tablist">
      {options.map((option) => {
        const active = option.id === selectedId
        const name = option.scope || rootLabel
        return (
          <button
            key={option.id}
            type="button"
            role="tab"
            aria-selected={active}
            className={styles.gitRootTab}
            data-active={active ? 'true' : undefined}
            title={option.branch ? `${name} · ${option.branch}` : name}
            onClick={() => onSelect(option.id)}
          >
            <GitBranchIcon size={12} aria-hidden="true" />
            <span className={styles.gitRootTabName}>{name}</span>
            {option.changedFiles > 0 && (
              <span className={styles.gitRootTabCount}>{option.changedFiles}</span>
            )}
          </button>
        )
      })}
    </div>
  )
}
