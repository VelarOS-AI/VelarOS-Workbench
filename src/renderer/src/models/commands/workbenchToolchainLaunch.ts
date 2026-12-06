import type { WorkbenchPackageManagerTarget } from '@shared/contracts/workbench'
import {
  resolveWorkbenchToolchain,
  type WorkbenchPackageManager,
  type WorkbenchRuntimeSelection,
  type WorkbenchToolchain,
} from '@shared/workbenchToolchains'

import { buildWorkbenchProcessRunCommand, type WorkbenchRunCommand } from './workbenchCommandLines'

export function getWorkbenchTestRunnerExecutable(
  runner: 'vitest' | 'jest' | 'playwright' | 'velar',
  packageManager: WorkbenchPackageManager
): WorkbenchPackageManagerTarget {
  const [program, action] = {
    bun: ['bunx', '--no-install'],
    pnpm: ['pnpm', 'exec'],
    yarn: ['yarn', runner === 'velar' ? 'exec' : 'run'],
    npm: ['npx', '--no-install'],
  }[packageManager] as [WorkbenchPackageManagerTarget['program'], string]
  return { kind: 'package-manager', program, argv: [action, runner] }
}

function applyPackageManager(
  target: WorkbenchPackageManagerTarget,
  manager: WorkbenchPackageManager
): WorkbenchPackageManagerTarget {
  const [action, task, ...args] = target.argv
  const isTestRunner =
    (task === 'vitest' || task === 'jest' || task === 'playwright') &&
    (action === '--no-install' ||
      action === 'exec' ||
      (target.program === 'yarn' && action === 'run' && args.length > 0))
  if (isTestRunner) {
    const runner = getWorkbenchTestRunnerExecutable(task, manager)
    return { ...runner, argv: [...runner.argv, ...args] }
  }
  return action === 'run' ? { ...target, program: manager } : target
}

export function resolveWorkbenchRunToolchain(
  run: WorkbenchRunCommand,
  toolchains: readonly WorkbenchToolchain[]
): { run: WorkbenchRunCommand; runtime?: WorkbenchRuntimeSelection } {
  const launch = run.launch
  const debugTarget = launch?.debug?.target
  const target =
    debugTarget?.kind === 'inspect-process'
      ? debugTarget.process
      : debugTarget?.kind === 'inspect-command'
        ? undefined
        : (debugTarget ?? launch?.process)
  if (!launch || !target || !toolchains.length) return { run }

  const directory =
    'script' in target
      ? (target.script.replaceAll('\\', '/').match(/^(.*)\/[^/]+$/u)?.[1] ?? '')
      : (launch.cwd ?? '')
  const { node, python, packageManager } = resolveWorkbenchToolchain(toolchains, directory)
  const isPython = target.kind === 'python-script' || target.kind === 'python-test'
  const runtime = isPython ? (python ? { python } : undefined) : node ? { node } : undefined
  if (target.kind !== 'package-manager' || !packageManager) return { run, runtime }

  const process = applyPackageManager(target, packageManager)
  if (process === target) return { run, runtime }
  const configured = buildWorkbenchProcessRunCommand(process, launch)
  if (debugTarget?.kind === 'inspect-process') {
    configured.launch = {
      ...launch,
      debug: { target: { kind: 'inspect-process', process } },
    }
  }
  return { run: { ...run, ...configured }, runtime }
}
