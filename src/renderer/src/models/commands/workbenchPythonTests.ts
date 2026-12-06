import { buildWorkbenchProcessRunCommand, type WorkbenchRunCommand } from './workbenchCommandLines'
import type { WorkbenchDirectoryEntry } from '@shared/contracts/workbench'
import type { WorkbenchCommandSuggestion } from './workbenchCommandSuggestions'
import {
  listWorkbenchTestRunnerLookupDirectories,
  type WorkbenchTestRunnerProbe,
} from './workbenchTestRunner'

const PythonProjectFiles = [
  'pytest.ini',
  'pytest.toml',
  '.pytest.ini',
  '.pytest.toml',
  'pyproject.toml',
  'setup.cfg',
  'tox.ini',
  'setup.py',
  'requirements.txt',
  '.venv/pyvenv.cfg',
]
const PytestConfigFiles = new Set(['pytest.ini', 'pytest.toml', '.pytest.ini', '.pytest.toml'])
const PytestConfigSection = /^\s*\[(?:tool\.pytest(?:\.ini_options)?|tool:pytest|pytest)\]\s*$/imu
const PythonPytestSections = ['pyproject.toml', 'setup.cfg', 'tox.ini']

function parent(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')))
}

export function isWorkbenchPythonTestPath(path: Nullable<string>): boolean {
  return /(?:^|\/)(?:test[^/]*|[^/]+_test)\.py$/u.test(path?.replace(/\\/gu, '/') ?? '')
}

export async function detectWorkbenchPythonTestProject(
  path: string,
  probe: WorkbenchTestRunnerProbe
): Promise<{ cwd: string; prefersPytest: boolean }> {
  const directories = listWorkbenchTestRunnerLookupDirectories(path)
  for (const cwd of directories) {
    const prefix = cwd ? `${cwd}/` : ''
    const files = await probe.findExistingFiles(PythonProjectFiles.map((name) => prefix + name))
    const markers = files.map((file) => file.slice(prefix.length))
    if (!markers.length) continue
    if (markers.some((name) => PytestConfigFiles.has(name))) return { cwd, prefersPytest: true }
    const configs = markers.filter((name) => PythonPytestSections.includes(name))
    const contents = await Promise.all(configs.map((name) => probe.readFile(prefix + name)))
    return {
      cwd,
      prefersPytest: contents.some((content) => PytestConfigSection.test(content ?? '')),
    }
  }
  return { cwd: '', prefersPytest: false }
}

export async function buildWorkbenchPythonProjectTests(
  files: readonly string[],
  read: (path: string) => Promise<string | null>,
  label: (name: string) => string,
  listDirectory?: (path: string) => Promise<readonly WorkbenchDirectoryEntry[]>
): Promise<WorkbenchCommandSuggestion[]> {
  const projects = new Map<string, { manifest: string; priority: number; tests: string[] }>()
  const known = new Set(files)
  for (const file of files) {
    const name = file.slice(file.lastIndexOf('/') + 1)
    const priority = PythonProjectFiles.indexOf(name)
    if (priority < 0) continue
    const directory = parent(file)
    const project = projects.get(directory)
    if (!project || priority < project.priority)
      projects.set(directory, { manifest: file, priority, tests: [] })
  }
  for (const file of files) {
    if (!isWorkbenchPythonTestPath(file)) continue
    for (let directory = parent(file); ; directory = parent(directory)) {
      const project = projects.get(directory)
      if (project) {
        project.tests.push(file)
        break
      }
      if (!directory) break
    }
  }

  return (
    await Promise.all(
      [...projects].slice(0, 64).map(async ([cwd, { manifest, tests }]) => {
        const prefix = cwd ? cwd + '/' : ''
        const configs = PythonPytestSections.map((name) => prefix + name).filter((path) =>
          known.has(path)
        )
        const prefersPytest =
          PytestConfigFiles.has(manifest.slice(prefix.length)) ||
          (await Promise.all(configs.map(read))).some((content) =>
            PytestConfigSection.test(content ?? '')
          )
        let file: string | undefined = tests[0]
        if (!file && !prefersPytest && listDirectory) {
          for (const directory of ['tests', 'test']) {
            file = (await listDirectory(prefix + directory)).find(
              (entry) =>
                entry.type === 'file' && !entry.symlink && isWorkbenchPythonTestPath(entry.path)
            )?.path
            if (file) break
          }
        }
        if (!prefersPytest && !file) return
        const useUnittest =
          !prefersPytest &&
          file &&
          /^\s*(?:from unittest\b|import unittest\b)/mu.test((await read(file)) ?? '')
        const folder = file?.slice(prefix.length).split('/')[0]
        const argv = useUnittest
          ? ['discover', '-s', folder && /^(?:test|tests)$/u.test(folder) ? folder : '.']
          : []
        return {
          ...buildWorkbenchProcessRunCommand(
            { kind: 'python-test', runner: useUnittest ? 'unittest' : 'pytest', argv },
            { cwd: cwd || undefined }
          ),
          kind: 'test' as const,
          source: manifest,
          label: label(cwd ? 'Python · ' + cwd : 'Python'),
        }
      })
    )
  ).filter((task) => task !== undefined)
}

export function buildWorkbenchPythonTestCommand(
  path: string,
  cwd: string,
  runner: 'pytest' | 'unittest',
  selector: Nullable<string>,
  kind: 'suite' | 'test' | 'file'
): WorkbenchRunCommand {
  const normalized = path.replace(/\\/gu, '/')
  const relative = cwd ? normalized.slice(cwd.length + 1) : normalized
  const argv =
    runner === 'pytest'
      ? ['--', selector ? `./${relative}::${selector}` : `./${relative}`]
      : [
          ...(selector
            ? ['-k', `*.${selector.replaceAll('::', '.')}${kind === 'suite' ? '.*' : ''}`]
            : []),
          `./${relative}`,
        ]
  return buildWorkbenchProcessRunCommand(
    { kind: 'python-test', runner, argv },
    { cwd: cwd || undefined }
  )
}
