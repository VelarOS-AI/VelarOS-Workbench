import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { AppError } from '@velaros-ai/velaros/core/error'
import { writeTextFileAtomicallySync } from '@velaros-ai/velaros/core/utils/FilePersistence'

const DirectoryName = 'data'
const OwnershipFile = '.velaros-workbench-data'
const OwnershipValue = 'com.velaros.workbench:data:1'

function ownsDataRoot(root: string): boolean {
  const marker = join(root, OwnershipFile)
  const entry = lstatSync(marker, { throwIfNoEntry: false })
  return entry?.isFile() === true && readFileSync(marker, 'utf8') === OwnershipValue
}

/** Setup 与 Windows ZIP 共用程序目录下的数据根，避免占用已有的非应用目录。 */
export function prepareInstalledDataRoot(installRoot: string): string {
  const root = join(installRoot, DirectoryName)
  mkdirSync(root, { recursive: true })
  if (!lstatSync(root).isDirectory())
    throw new AppError('VALIDATION', 'The data path must be a real directory')
  if (ownsDataRoot(root)) return root
  if (readdirSync(root).length > 0)
    throw new AppError('VALIDATION', 'The data directory contains files from another application')
  writeTextFileAtomicallySync(join(root, OwnershipFile), OwnershipValue)
  return root
}

/** 只有显式卸载选项可以清除已标记的数据目录，链接及其目标均不属于该目录。 */
export function removeInstalledUserData(installRoot: string): void {
  const root = join(installRoot, DirectoryName)
  const entry = lstatSync(root, { throwIfNoEntry: false })
  if (!entry) return
  if (!entry.isDirectory() || !ownsDataRoot(root))
    throw new AppError('FORBIDDEN', 'The data directory is not owned by VelarOS Workbench')
  rmSync(root, { recursive: true })
}
