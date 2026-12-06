import type {
  WorkbenchPackageManagerTarget,
  WorkbenchProcessTarget,
} from '@shared/contracts/workbench'

import { buildWorkbenchProcessRunCommand, type WorkbenchRunCommand } from './workbenchCommandLines'
import type { PackageManagerCommand } from './workbenchPackageScriptCommand'
import { getWorkbenchTestRunnerExecutable } from './workbenchToolchainLaunch'

export const WorkbenchVelarCliPackage = '@velarscript/cli'

export function workbenchVelarCliArguments(
  process: WorkbenchProcessTarget | undefined
): readonly string[] | undefined {
  if (
    process?.kind === 'node-package-bin' &&
    process.packageName === WorkbenchVelarCliPackage &&
    process.binName === 'velar'
  )
    return process.argv
  if (
    process?.kind === 'package-manager' &&
    process.argv[1] === 'velar' &&
    /^(?:--no-install|exec)$/u.test(process.argv[0] ?? '')
  )
    return process.argv.slice(2)
  return undefined
}

export function buildWorkbenchVelarProjectCommand(
  cwd: string,
  args: string[]
): WorkbenchRunCommand {
  return buildWorkbenchProcessRunCommand(
    {
      kind: 'node-package-bin',
      packageName: WorkbenchVelarCliPackage,
      binName: 'velar',
      argv: args,
    },
    cwd ? { cwd } : {}
  )
}

export function isWorkbenchVelarFilePath(path: Nullable<string>): boolean {
  return !!path?.toLowerCase().endsWith('.vel')
}

export function getWorkbenchVelarExecutable(
  packageManager: PackageManagerCommand
): WorkbenchPackageManagerTarget {
  return getWorkbenchTestRunnerExecutable('velar', packageManager)
}

export function buildWorkbenchVelarRunCommand(
  path: string,
  packageManager: PackageManagerCommand
): WorkbenchRunCommand {
  const process = getWorkbenchVelarExecutable(packageManager)
  return buildWorkbenchProcessRunCommand({ ...process, argv: [...process.argv, 'run', path] })
}

export function buildWorkbenchVelarBuildCommand(
  path: string,
  packageManager: PackageManagerCommand
): WorkbenchRunCommand {
  const process = getWorkbenchVelarExecutable(packageManager)
  return buildWorkbenchProcessRunCommand({ ...process, argv: [...process.argv, 'build', path] })
}
