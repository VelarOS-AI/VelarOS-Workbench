import { isWorkbenchCppFilePath } from '@shared/workbenchLanguageServices'

import type { WorkbenchCommandHistoryItem } from './workbenchCommandHistory'
import { type WorkbenchRunCommand, workbenchRunCommandKey } from './workbenchCommandLines'
import type { WorkbenchCommandSuggestion } from './workbenchCommandSuggestions'
import { workbenchVelarCliArguments } from './workbenchVelarFileCommand'

export type WorkbenchRunConfigurationKind =
  | 'build'
  | 'check'
  | 'configure'
  | 'dev'
  | 'lint'
  | 'test'
  | 'task'

export interface WorkbenchRunConfiguration extends WorkbenchRunCommand {
  id: string
  label: string
  source: string
  kind: WorkbenchRunConfigurationKind
}

const KIND_PRIORITY: WorkbenchRunConfigurationKind[] = [
  'check',
  'test',
  'lint',
  'configure',
  'build',
  'dev',
  'task',
]

export function inferWorkbenchRunConfigurationKind(
  run: WorkbenchRunCommand
): WorkbenchRunConfigurationKind {
  const process = run.launch?.process
  const velar = workbenchVelarCliArguments(process)?.[0]
  if (velar === 'run' || velar === 'dev') return 'dev'
  if (velar === 'build' || velar === 'build-library') return 'build'
  if (velar === 'test') return 'test'
  if (velar === 'check') return 'check'
  if (process?.kind === 'python-test') return 'test'
  if (process?.kind === 'node-script' && process.testPattern !== undefined) return 'test'
  if (process?.kind === 'shell-script') return process.action === 'check' ? 'check' : 'dev'
  if (process?.kind === 'node-script' || process?.kind === 'python-script') return 'task'
  if (process?.kind === 'node-package-bin')
    return process.packageName === 'vitest' || process.packageName === 'jest' ? 'test' : 'task'
  if (
    process?.kind === 'package-manager' &&
    process.argv.some((arg) => arg === 'vitest' || arg === 'jest')
  )
    return 'test'
  // A generated command's display string includes the working directory. Classify the
  // executable arguments, so directories such as test-app or dev-tools don't become actions.
  const text = (
    process && 'argv' in process ? process.argv?.join(' ') || '' : run.command
  ).toLowerCase()

  if (/\b(typecheck|check|verify|validate)\b/.test(text)) return 'check'

  if (/\b(test|spec)\b/.test(text)) return 'test'

  if (/\b(lint|eslint)\b/.test(text)) return 'lint'

  if (/\b(build|compile)\b/.test(text)) return 'build'

  if (/\b(dev|serve|start)\b/.test(text)) return 'dev'

  return 'task'
}

export function chooseWorkbenchAutomaticRun(
  configurations: readonly (WorkbenchRunCommand & {
    kind?: WorkbenchRunConfigurationKind
    source?: string
  })[],
  recent: Nullable<WorkbenchRunCommand>,
  {
    packageDirectory,
    filePath,
    projectSources,
  }: { packageDirectory?: string; filePath?: string; projectSources?: ReadonlySet<string> } = {}
): Nullable<WorkbenchRunCommand> {
  const startup = configurations.filter(
    (run) =>
      run.source !== 'history' && (run.kind ?? inferWorkbenchRunConfigurationKind(run)) === 'dev'
  )
  const recentKey =
    recent && !recent.launch?.debug && !recent.launch?.configurationId
      ? workbenchRunCommandKey(recent.command, recent.launch)
      : null
  const chooseStartup = (runs: typeof startup) =>
    runs.find((run) => workbenchRunCommandKey(run.command, run.launch) === recentKey) ??
    runs.find((run) => {
      const process = run.launch?.process
      return (
        process?.kind === 'package-manager' &&
        process.argv[0] === 'run' &&
        /^(?:dev|start|serve)$/iu.test(process.argv[1] ?? '')
      )
    }) ??
    (runs.length > 1 &&
    runs.every(
      ({ launch }) => launch?.process?.kind === 'project-tool' && launch.process.runExecutable
    )
      ? undefined
      : runs[0])
  const selectedPath = filePath?.replaceAll('\\', '/')
  if (projectSources?.size && packageDirectory === undefined) {
    const scoped = startup.filter((run) => run.source && projectSources.has(run.source))
    const exact = scoped.filter((run) => run.source === selectedPath)
    const integrationTest = configurations.find((run) => {
      const process = run.launch?.process
      return (
        selectedPath &&
        run.source === selectedPath &&
        projectSources.has(selectedPath) &&
        process?.kind === 'project-tool' &&
        process.program === 'cargo' &&
        process.argv[0] === 'test' &&
        process.argv[1] === '--test'
      )
    })
    return chooseStartup(exact) ?? integrationTest ?? chooseStartup(scoped) ?? null
  }

  const nodePackage = packageDirectory ? `${packageDirectory}/package.json` : 'package.json'
  const recentProcess = recent?.launch?.process
  const currentScript =
    selectedPath &&
    recentKey &&
    (recentProcess?.kind === 'node-script' || recentProcess?.kind === 'python-script') &&
    recentProcess.script === selectedPath
      ? recent
      : null
  if (
    selectedPath &&
    (isWorkbenchCppFilePath(selectedPath) ||
      /(?:^|\/)velar\.json$|\.(?:py[wi]?|go|rs|cs|fs|vb|java|kt|kts|bash|sh|ps1|dart|swift|vel)$/iu.test(
        selectedPath
      ))
  )
    return currentScript
  if (packageDirectory !== undefined) {
    return chooseStartup(startup.filter((run) => run.source === nodePackage)) ?? currentScript
  }

  // An entry file can specify a particular binary. Without that file in focus, use its manifest.
  const projects = startup.filter(
    (run) =>
      run.launch?.process?.kind !== 'shell-script' &&
      (!/\.(?:go|rs|dart|swift)$/iu.test(run.source ?? '') ||
        /(?:^|\/)Package\.swift$/u.test(run.source ?? ''))
  )
  return (
    chooseStartup(projects.filter((run) => !run.launch?.cwd)) ??
    currentScript ??
    (projects.length === 1 ? projects[0]! : null)
  )
}

function compareRunConfigurations(
  left: WorkbenchRunConfiguration,
  right: WorkbenchRunConfiguration
): number {
  const leftPriority = KIND_PRIORITY.indexOf(left.kind)
  const rightPriority = KIND_PRIORITY.indexOf(right.kind)
  if (leftPriority !== rightPriority) return leftPriority - rightPriority

  return left.label.localeCompare(right.label)
}

export function buildWorkbenchRunConfigurations({
  suggestions,
  history,
  limit,
}: {
  suggestions: WorkbenchCommandSuggestion[]
  history: WorkbenchCommandHistoryItem[]
  limit?: number
}): WorkbenchRunConfiguration[] {
  const byCommand = new Map<string, WorkbenchRunConfiguration>()

  for (const suggestion of suggestions) {
    const command = suggestion.command.trim()
    const key = workbenchRunCommandKey(command, suggestion.launch)
    if (!command || byCommand.has(key)) {
      continue
    }

    byCommand.set(key, {
      id: `suggestion:${key}`,
      label: suggestion.label,
      command,
      launch: suggestion.launch,
      source: suggestion.source,
      kind: suggestion.kind ?? inferWorkbenchRunConfigurationKind(suggestion),
    })
  }

  for (const item of history) {
    const command = item.command.trim()
    const key = workbenchRunCommandKey(command)
    if (!command || byCommand.has(key)) {
      continue
    }

    byCommand.set(key, {
      id: `history:${key}`,
      label: command,
      command,
      source: 'history',
      kind: inferWorkbenchRunConfigurationKind({ command }),
    })
  }

  const configurations = [...byCommand.values()].sort(compareRunConfigurations)
  return limit === undefined ? configurations : configurations.slice(0, limit)
}
