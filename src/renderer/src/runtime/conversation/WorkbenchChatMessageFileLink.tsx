import { type ReactNode, useContext } from 'react'

import { WorkbenchPageModelContext } from '../../app/WorkbenchPageModelContext'
import { WorkbenchFileTypeIcon } from '../../components/files/WorkbenchFileTypeIcon'
import {
  resolveWorkbenchTerminalLinkPath,
  toWorkbenchProjectRelativePath,
} from '../../models/commands/workbenchTerminalFileLinks'
import styles from '../../styles/standaloneWorkbenchChat.module.css'

export function WorkbenchChatMessageFileLink({
  'data-path': path,
  'data-line': line,
  'data-column': column,
  children,
}: Record<string, unknown>) {
  const model = useContext(WorkbenchPageModelContext)
  const root = model?.workbench.activeProject?.rootPath
  const absolute =
    root && typeof path === 'string' ? resolveWorkbenchTerminalLinkPath(root, path) : null
  const relative = root && absolute ? toWorkbenchProjectRelativePath(root, absolute) : null
  if (!model || !relative) return <>{children as ReactNode}</>

  const filename = relative.split('/').at(-1)!
  const suffix =
    typeof line === 'number' ? `:${line}${typeof column === 'number' ? `:${column}` : ''}` : ''
  return (
    <button
      type="button"
      className={styles.workbenchChatMessageFileLink}
      title={`${relative}${suffix}`}
      onClick={() =>
        void model.actions.handleWorkbenchChatWorkspacePathOpen(
          relative,
          typeof line === 'number' ? line : undefined,
          typeof column === 'number' ? column : undefined
        )
      }
    >
      <WorkbenchFileTypeIcon size={14} fileName={filename} aria-hidden="true" />
      <span>
        {filename}
        {suffix}
      </span>
    </button>
  )
}
