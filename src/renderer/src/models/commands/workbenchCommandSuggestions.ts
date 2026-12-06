import { isNonBlankString, isObject, isPlainObject, Log } from '@velaros-ai/velaros/core'

import { type WorkbenchDirectoryEntry } from '@shared/contracts/workbench'

import type { WorkbenchRunCommand } from './workbenchCommandLines'
import {
  buildWorkbenchPackageScriptRunCommand,
  type PackageManagerCommand,
  resolveWorkbenchPackageManager,
} from './workbenchPackageScriptCommand'

const COMMON_SCRIPT_PRIORITY = ['check', 'typecheck', 'test', 'lint', 'build', 'dev']
const log = Log.tag('workbench-command-suggestions')

export interface WorkbenchCommandSuggestion extends WorkbenchRunCommand {
  label: string
  source: string
  kind?: 'build' | 'check' | 'configure' | 'dev' | 'lint' | 'task' | 'test'
}

export function inferPackageManagerCommand(
  rootEntries: WorkbenchDirectoryEntry[]
): PackageManagerCommand {
  return resolveWorkbenchPackageManager(rootEntries.map(({ name }) => name)) ?? 'npm'
}

function compareScriptNames(left: string, right: string): number {
  const leftPriority = COMMON_SCRIPT_PRIORITY.indexOf(left)
  const rightPriority = COMMON_SCRIPT_PRIORITY.indexOf(right)

  if (leftPriority !== -1 || rightPriority !== -1)
    return (
      (leftPriority === -1 ? COMMON_SCRIPT_PRIORITY.length : leftPriority) -
      (rightPriority === -1 ? COMMON_SCRIPT_PRIORITY.length : rightPriority)
    )

  return left.localeCompare(right)
}

export function buildPackageScriptCommandSuggestions(
  packageJsonContent: string,
  packageManager: PackageManagerCommand,
  limit?: number,
  packageJsonPath = 'package.json'
): WorkbenchCommandSuggestion[] {
  let manifest: unknown
  try {
    manifest = JSON.parse(packageJsonContent)
  } catch (error) {
    log.debug('解析 package.json 脚本建议失败，返回空建议', {
      error: String(error),
    })
    return []
  }

  if (!manifest || !isObject(manifest)) return []

  const scripts = (manifest as Record<string, unknown>).scripts
  if (!isPlainObject(scripts)) return []

  const scriptNames = Object.entries(scripts)
    .filter(([, value]) => isNonBlankString(value))
    .map(([name]) => name)
    .sort(compareScriptNames)

  return (limit === undefined ? scriptNames : scriptNames.slice(0, limit)).map((name) => ({
    ...buildWorkbenchPackageScriptRunCommand({
      packageJsonPath,
      packageManager,
      scriptName: name,
    }),
    label: name,
    source: packageJsonPath,
  }))
}
