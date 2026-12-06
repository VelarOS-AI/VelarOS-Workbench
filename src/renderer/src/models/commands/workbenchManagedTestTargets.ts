import type {
  WorkbenchDirectoryEntry,
  WorkbenchProjectToolTarget,
} from '@shared/contracts/workbench'

import {
  buildWorkbenchProjectToolSuggestions,
  isDotnetTestProject,
} from './workbenchProjectToolSuggestions'
import type { WorkbenchTestRunnerProbe } from './workbenchTestRunner'

export async function detectWorkbenchManagedTestTarget(
  path: string,
  language: 'java' | 'kotlin' | 'dotnet',
  probe: WorkbenchTestRunnerProbe,
  list: (path: string) => Promise<readonly WorkbenchDirectoryEntry[]>
): Promise<{ cwd: string; process: WorkbenchProjectToolTarget } | null> {
  const dirs: string[] = []
  for (let folder = parent(path); ; folder = parent(folder)) {
    dirs.push(folder)
    if (!folder) break
  }
  if (language === 'dotnet') {
    const sdk = (
      await probe.findExistingFiles(dirs.map((directory) => join(directory, 'global.json')))
    )[0]
    // VSTest and Microsoft.Testing.Platform use different selection arguments.
    if (
      sdk &&
      /"runner"\s*:\s*"Microsoft\.Testing\.Platform"/u.test((await probe.readFile(sdk)) ?? '')
    )
      return null
    for (const cwd of dirs) {
      const projects = (await list(cwd)).filter(
        ({ name, symlink, type }) => type === 'file' && !symlink && /\.csproj$/iu.test(name)
      )
      if (!projects.length) continue
      const tests = (
        await Promise.all(
          projects.map(async (project) => {
            const content = await probe.readFile(project.path)
            return content && isDotnetTestProject(content) ? project : null
          })
        )
      ).filter((project) => !!project)
      return tests.length === 1
        ? {
            cwd,
            process: {
              kind: 'project-tool',
              program: 'dotnet',
              argv: ['test', './' + tests[0]!.name],
            },
          }
        : null
    }
    return null
  }

  const filenames = [
    'build.gradle.kts',
    'build.gradle',
    'settings.gradle.kts',
    'settings.gradle',
    'pom.xml',
  ]
  const manifests = await probe.findExistingFiles(
    dirs.flatMap((directory) => filenames.map((name) => join(directory, name)))
  )
  const tasks = await buildWorkbenchProjectToolSuggestions(
    manifests.map((path) => ({
      path,
      name: path.split('/').at(-1)!,
      type: 'file',
      size: null,
      modifiedAt: null,
      hasChildren: false,
    })),
    probe.readFile,
    (kind) => kind
  )
  for (const directory of dirs) {
    const test = tasks.find(
      ({ source, kind, launch }) =>
        parent(source) === directory && kind === 'test' && launch?.process?.kind === 'project-tool'
    )
    const process = test?.launch?.process
    if (process?.kind === 'project-tool') return { cwd: test?.launch?.cwd ?? '', process }
  }
  return null
}

export function selectWorkbenchManagedTests(
  process: WorkbenchProjectToolTarget,
  cases: readonly string[]
): WorkbenchProjectToolTarget | null {
  if (
    !cases.length ||
    cases.some((name) => !/^[\p{L}\p{N}_.$+]+(?:#[\p{L}\p{N}_.$+ -]+)?$/u.test(name))
  )
    return null
  const filters =
    process.program === 'dotnet'
      ? ['--filter', cases.map((name) => 'FullyQualifiedName=' + name).join('|')]
      : process.program === 'mvn'
        ? ['-Dtest=' + cases.join(','), '-Dsurefire.failIfNoSpecifiedTests=false']
        : cases.flatMap((name) => ['--tests', name.replace('#', '.')])
  if (filters.join(' ').length > 3990 || filters.length > 40) return null
  return { ...process, argv: [...process.argv, ...filters] }
}

function parent(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')))
}

function join(directory: string, name: string): string {
  return directory ? directory + '/' + name : name
}
