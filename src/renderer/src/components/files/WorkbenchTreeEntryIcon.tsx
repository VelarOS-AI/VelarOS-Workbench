import { FolderIcon, FolderOpenIcon, PlayCircleIcon } from '@phosphor-icons/react'
import {
  getWorkbenchFilePresentationVariant,
  type WorkbenchFilePresentationVariant,
} from '@renderer/models/files/workbenchFilePresentation'
import {
  isWorkbenchTestDirectoryPath,
  isWorkbenchTestFilePath,
} from '@renderer/models/files/workbenchTestFile'
import {
  getWorkbenchJetBrainsFileIcon,
  getWorkbenchJetBrainsIcon,
} from '@renderer/models/workbenchJetBrainsIcons'
import type { ReactElement } from 'react'

import styles from '../../styles/workbenchPageStyles'

import { WorkbenchFileTypeIcon } from './WorkbenchFileTypeIcon'

export function WorkbenchTreeEntryIcon({
  path,
  fileName = path.split(/[/\\]/u).at(-1) ?? path,
  fileKind,
  directory = false,
  expanded = false,
}: {
  path: string
  fileName?: string
  fileKind?: WorkbenchFilePresentationVariant | null
  directory?: boolean
  expanded?: boolean
}): ReactElement {
  if (directory) {
    const Folder = expanded ? FolderOpenIcon : FolderIcon
    return (
      <span
        className={styles.treeFolderIcon}
        data-test-directory={isWorkbenchTestDirectoryPath(path) || undefined}
      >
        <Folder size={15} weight="fill" />
      </span>
    )
  }

  const variant = fileKind ?? getWorkbenchFilePresentationVariant({ fileName })
  const testFile = isWorkbenchTestFilePath(path)
  const icon = testFile ? null : getWorkbenchJetBrainsFileIcon(fileName, variant)
  return (
    <span
      className={styles.treeFileIcon}
      data-kind={variant}
      data-test-file={testFile || undefined}
    >
      {icon ? (
        <img
          src={getWorkbenchJetBrainsIcon(icon, false)}
          data-tree-icon={icon}
          width={15}
          height={15}
          alt=""
          draggable={false}
        />
      ) : (
        <WorkbenchFileTypeIcon fileName={fileName} size={15} weight="regular" />
      )}
      {testFile && (
        <PlayCircleIcon
          size={8}
          weight="fill"
          className={styles.treeTestFileBadge}
          aria-hidden="true"
        />
      )}
    </span>
  )
}
