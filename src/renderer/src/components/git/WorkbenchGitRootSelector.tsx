import { type ReactElement } from 'react'
import { CaretDownIcon, GitForkIcon } from '@phosphor-icons/react'

import { useStableWorkbenchMessageTranslate } from '@renderer/runtime/useStableWorkbenchMessaging'

import { BubbleTooltip } from '@velaros-ai/ui/primitives/overlays/Tooltip'

import {
  type WorkbenchGitRootOption,
  WorkbenchGitAllRootsId,
} from '../../models/git/workbenchGitRoots'
import styles from '../../styles/workbenchPageStyles'

/** 根选择器里一项显示的文字：目录名 + 分支；所有根那一档用固定文案。 */
function describeOption(
  option: WorkbenchGitRootOption,
  allLabel: string,
  multipleLabel: string
): string {
  if (option.id === WorkbenchGitAllRootsId) return allLabel
  // 容器根自己（scope 为空）没有目录名可显示。
  const name = option.scope || multipleLabel
  return option.branch ? `${name} · ${option.branch}` : name
}

/**
 * 项目下并排多个仓库时的根选择器（JetBrains 的 VCS root 选择器同款）。
 *
 * 只有一个根时不渲染：那种项目没有“选哪个仓库”的问题。
 */
export function WorkbenchGitRootSelector({
  options,
  selectedId,
  onSelect,
}: {
  options: readonly WorkbenchGitRootOption[]
  selectedId: Nullable<string>
  onSelect: (id: string) => void
}): Nullable<ReactElement> {
  const { t } = useStableWorkbenchMessageTranslate()
  if (options.length <= 1) return null
  const current = options.find((option) => option.id === selectedId) ?? options[0]!
  return (
    <div className={styles.gitRootSelector}>
      <label className={styles.gitRootSelectorLabel}>
        <BubbleTooltip content={t('workbench.git.rootSelector')}>
          <span className={styles.gitRootSelectorIcon} aria-hidden="true">
            <GitForkIcon size={14} weight="duotone" />
          </span>
        </BubbleTooltip>
        <select
          className={styles.gitRootSelectorSelect}
          aria-label={t('workbench.git.rootSelector')}
          value={current.id}
          onChange={(event) => onSelect(event.target.value)}
        >
          {options.map((option) => (
            <option key={option.id} value={option.id}>
              {describeOption(option, t('workbench.git.rootAll'), t('workbench.git.multipleRoots'))}
              {option.changedFiles > 0 ? ` (${option.changedFiles})` : ''}
            </option>
          ))}
        </select>
        <CaretDownIcon className={styles.gitRootSelectorCaret} size={12} aria-hidden="true" />
      </label>
    </div>
  )
}
