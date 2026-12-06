import type {
  WorkbenchDirectoryEntry,
  WorkbenchProjectToolTarget,
} from '@shared/contracts/workbench'
import { isRecord } from '@velaros-ai/velaros/core/utils/unknownJsonRecord'
import {
  readWorkbenchCmakeBuildPreset,
  readWorkbenchCmakePresets,
} from '@shared/workbenchCmakePresets'
import { isWorkbenchCppTranslationUnit } from '@shared/workbenchLanguageServices'

import { buildWorkbenchProcessRunCommand } from './workbenchCommandLines'
import type { WorkbenchCommandSuggestion } from './workbenchCommandSuggestions'

type ReadFile = (path: string) => Promise<string | null>
type NativeTool = Extract<
  WorkbenchProjectToolTarget['program'],
  'clang-check' | 'cmake' | 'ctest' | 'make'
>
type TaskKind = NonNullable<WorkbenchCommandSuggestion['kind']>
type LabelTask = (kind: TaskKind, name: string) => string

const Makefile = /^(?:GNUmakefile|[Mm]akefile)$/u
const CMakeProjectFile = /^(?:CMakeLists\.txt|CMake(?:User)?Presets\.json)$/u
const ShellFile = /\.(?:ba)?sh$|\.ps1$/iu
const TaskLimit = 64

function makeTargets(content: string): Set<string> {
  const targets = new Set<string>()
  const add = (line: string): void => {
    for (const name of line.trim().split(/\s+/u)) {
      if (/^[A-Za-z0-9_][\w./-]*$/u.test(name)) targets.add(name)
      if (targets.size >= TaskLimit) break
    }
  }
  for (const line of content.replace(/\\\r?\n/g, ' ').split(/\r?\n/u)) {
    if (line.startsWith('\t')) continue
    const rule = /^\s*([^#:=]+)(?!:{1,3}=)::?\s*([^#]*)/u.exec(line)
    if (!rule) continue
    add(rule[1]?.trim() === '.PHONY' ? (rule[2]?.split(';')[0] ?? '') : (rule[1] ?? ''))
    if (targets.size >= TaskLimit) break
  }
  return targets
}

function directoryOf(path: string): string {
  const end = path.lastIndexOf('/')
  return end === -1 ? '' : path.slice(0, end)
}

function cmakeExecutableTargets(commands: string): string[] {
  return [
    ...new Set(
      [
        ...commands.matchAll(
          /\badd_executable\s*\(\s*([A-Za-z0-9_][\w.-]*)\s+(?!(?:ALIAS|IMPORTED)\b)/giu
        ),
      ].map((match) => match[1]!)
    ),
  ].slice(0, TaskLimit)
}

export async function buildWorkbenchNativeTaskSuggestions(
  entries: readonly WorkbenchDirectoryEntry[],
  readFile: ReadFile,
  label: LabelTask
): Promise<WorkbenchCommandSuggestion[]> {
  const files = entries.filter(
    ({ type, name, symlink }) =>
      type === 'file' &&
      !symlink &&
      (Makefile.test(name) || CMakeProjectFile.test(name) || ShellFile.test(name))
  )
  const result: WorkbenchCommandSuggestion[] = []
  const cmakeDirectories = new Map<string, string[]>()
  for (const { name, path } of files) {
    if (!CMakeProjectFile.test(name)) continue
    const directory = directoryOf(path)
    const paths = cmakeDirectories.get(directory) ?? []
    paths.push(path)
    cmakeDirectories.set(directory, paths)
  }
  function tool(
    program: NativeTool,
    kind: TaskKind,
    name: string,
    source: string,
    args: string[],
    cwd = directoryOf(source),
    runExecutable?: true
  ): void {
    result.push({
      ...buildWorkbenchProcessRunCommand(
        { kind: 'project-tool', program, argv: args, ...(runExecutable && { runExecutable }) },
        cwd ? { cwd } : {}
      ),
      kind,
      source,
      label: label(kind, name),
    })
  }
  const databaseScopes = [
    ...cmakeDirectories.keys(),
    ...entries
      .filter(
        ({ name, symlink, type }) => name === 'compile_commands.json' && !symlink && type === 'file'
      )
      .map(({ path }) => directoryOf(path)),
  ]
  if (databaseScopes.length) {
    for (const { path, name, type, symlink } of entries) {
      if (
        type === 'file' &&
        !symlink &&
        isWorkbenchCppTranslationUnit(path) &&
        databaseScopes.some((scope) => !scope || path.startsWith(scope + '/'))
      )
        tool('clang-check', 'check', name, path, [path], '')
    }
  }
  await Promise.all(
    Array.from(cmakeDirectories, async ([directory, paths]) => {
      const project = paths.find((path) => path.endsWith('CMakeLists.txt'))
      const description = directory ? `CMake · ${directory}` : 'CMake'
      function executable(source: string, name: string, args: string[], offerBuild = true): void {
        if (offerBuild) tool('cmake', 'build', name, source, args, directory)
        tool('cmake', 'dev', name, source, args, directory, true)
      }
      const presets = await readWorkbenchCmakePresets(
        paths.filter((path) => path !== project).sort(),
        readFile
      )
      const actions = [
        ['configurePresets', 'cmake', 'configure', []],
        ['buildPresets', 'cmake', 'build', ['--build']],
        ['testPresets', 'ctest', 'test', []],
      ] as const
      let hasConfigurePresets = false
      const buildPresets: Array<{ source: string; name: string }> = []
      for (const [key, program, kind, prefix] of actions) {
        for (const { document, path } of presets) {
          const declared = document[key]
          if (!Array.isArray(declared)) continue
          for (const preset of declared.slice(0, TaskLimit)) {
            if (
              !isRecord(preset) ||
              typeof preset.name !== 'string' ||
              !preset.name.trim() ||
              /[\0\r\n]/u.test(preset.name) ||
              preset.hidden === true
            )
              continue
            hasConfigurePresets ||= kind === 'configure'
            const source = paths.includes(path) ? path : (project ?? paths[0]!)
            const presetName = preset.name
            if (key === 'buildPresets') buildPresets.push({ source, name: presetName })
            tool(
              program,
              kind,
              `${description} · ${presetName}`,
              source,
              [
                ...prefix,
                '--preset',
                presetName,
                ...(program === 'ctest' ? ['--output-on-failure'] : []),
              ],
              directory
            )
          }
        }
      }
      if (!project) return
      const content = await readFile(project)
      const commands = (content ?? '').replace(/^[ \t]*#[^\n]*/gmu, '')
      const executables = cmakeExecutableTargets(commands)
      if (hasConfigurePresets) {
        let count = 0
        for (const { source, name } of buildPresets) {
          const build = readWorkbenchCmakeBuildPreset(presets, name)
          if (!build) continue
          const targets = build.targets.length
            ? executables.filter((target) => build.targets.includes(target))
            : executables
          const offerBuildTarget = targets.length > 1 || /\badd_subdirectory\s*\(/iu.test(commands)
          for (const target of targets) {
            executable(
              source,
              `${description} · ${name} · ${target}`,
              ['--build', '--preset', name, '--target', target],
              offerBuildTarget
            )
            if (++count >= TaskLimit) return
          }
        }
        return
      }
      const hasAncestor =
        directory &&
        Array.from(cmakeDirectories.keys()).some(
          (parent) => parent !== directory && (!parent || directory.startsWith(parent + '/'))
        )
      if (hasAncestor && !/\bproject\s*\(/iu.test(commands)) return
      tool('cmake', 'configure', description, project, [
        '-S',
        '.',
        '-B',
        'build',
        '-DCMAKE_BUILD_TYPE=Debug',
        '-DCMAKE_EXPORT_COMPILE_COMMANDS=ON',
      ])
      tool('cmake', 'build', description, project, ['--build', 'build', '--config', 'Debug'])
      if (/\b(?:enable_testing|add_test)\s*\(|\binclude\s*\(\s*CTest\b/iu.test(commands))
        tool('ctest', 'test', description, project, [
          '--test-dir',
          'build',
          '-C',
          'Debug',
          '--output-on-failure',
        ])
      for (const target of executables)
        executable(project, `${description} · ${target}`, [
          '--build',
          'build',
          '--config',
          'Debug',
          '--target',
          target,
        ])
    })
  )
  const readable = files.filter(({ name }) => Makefile.test(name) || /\.sh$/iu.test(name))
  const contents = new Map<string, string | null>()
  for (let offset = 0; offset < readable.length; offset += 8) {
    const batch = readable.slice(offset, offset + 8)
    await Promise.all(batch.map(async ({ path }) => contents.set(path, await readFile(path))))
  }
  for (const { name, path } of files) {
    const cwd = directoryOf(path)
    const content = contents.get(path) ?? ''
    if (Makefile.test(name)) {
      const description = cwd ? `Make · ${cwd}` : 'Make'
      const args = ['-f', './' + name]
      tool('make', 'build', description, path, args)
      for (const target of makeTargets(content)) {
        const targetKind = /^(?:run|start|serve|dev)$/iu.test(target)
          ? 'dev'
          : /^(?:tests?|check)$/iu.test(target)
            ? 'test'
            : /^(?:all|build|compile)$/iu.test(target)
              ? 'build'
              : 'task'
        tool('make', targetKind, `${description} · ${target}`, path, [...args, '--', target])
      }
    } else if (ShellFile.test(name)) {
      const interpreter = /\.ps1$/iu.test(name)
        ? 'pwsh'
        : /\.bash$/iu.test(name) || /^#![^\r\n]*\bbash(?:\s|$)/u.test(content)
          ? 'bash'
          : 'sh'
      for (const action of ['run', 'check'] as const) {
        const kind = action === 'run' ? 'dev' : 'check'
        result.push({
          ...buildWorkbenchProcessRunCommand(
            { kind: 'shell-script', interpreter, action, script: path },
            cwd ? { cwd } : {}
          ),
          kind,
          source: path,
          label: label(kind, name),
        })
      }
    }
  }
  return result
}
