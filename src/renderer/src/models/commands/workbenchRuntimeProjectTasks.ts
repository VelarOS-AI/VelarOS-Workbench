import { yamlLanguage } from '@codemirror/lang-yaml'
import type { SyntaxNode } from '@lezer/common'
import type { WorkbenchProjectToolTarget } from '@shared/contracts/workbench'

import { buildWorkbenchProcessRunCommand } from './workbenchCommandLines'
import type { WorkbenchCommandSuggestion } from './workbenchCommandSuggestions'

type RuntimeTool = Extract<WorkbenchProjectToolTarget['program'], 'dart' | 'flutter' | 'swift'>
type Kind = NonNullable<WorkbenchCommandSuggestion['kind']>
type ReadFile = (path: string) => Promise<string | null>
type AddTask = (
  tool: RuntimeTool,
  kind: Kind,
  title: string,
  source: string,
  args: string[],
  cwd: string
) => void

const MaxProjectManifests = 96
const runtimeManifests = new Set(['pubspec.yaml', 'Package.swift'])

function directoryOf(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash < 0 ? '' : path.slice(0, slash)
}

function at(directory: string, file: string): string {
  return directory ? directory + '/' + file : file
}

function nameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

async function addDartTasks(
  source: string,
  files: readonly string[],
  read: ReadFile,
  add: AddTask
): Promise<void> {
  const cwd = directoryOf(source)
  const manifest = (await read(source)) ?? ''
  const document = yamlLanguage.parser.parse(manifest).topNode.getChild('Document')
  const mapping = document?.getChild('BlockMapping') ?? document?.getChild('FlowMapping')
  const scalar = (node: SyntaxNode | null | undefined): string =>
    node ? manifest.slice(node.from, node.to).replace(/^(['"])(.*)\1$/u, '$2') : ''
  const property = (
    map: SyntaxNode | null | undefined,
    key: string
  ): SyntaxNode | null | undefined =>
    map
      ?.getChildren('Pair')
      .find((entry) => scalar(entry.getChild('Key')) === key)
      ?.getChild(':')?.nextSibling
  const dependencies = property(mapping, 'dependencies')
  const devDependencies = property(mapping, 'dev_dependencies')
  const packageName = scalar(property(mapping, 'name'))
  const flutter =
    scalar(property(property(dependencies, 'flutter'), 'sdk')) === 'flutter' ||
    scalar(property(property(devDependencies, 'flutter_test'), 'sdk')) === 'flutter'
  const program = flutter ? 'flutter' : 'dart'
  const tool = flutter ? 'Flutter' : 'Dart'
  const name = cwd ? `${tool} · ${cwd}` : tool
  add(program, 'check', name, source, flutter ? ['analyze'] : ['analyze', '--format=machine'], cwd)
  const testFiles = files.filter((path) => path.endsWith('_test.dart'))
  if (property(devDependencies, flutter ? 'flutter_test' : 'test') || testFiles.length)
    add(program, 'test', name, source, ['test', '--reporter', 'expanded'], cwd)
  for (const path of testFiles)
    add(
      program,
      'test',
      nameOf(path),
      path,
      ['test', '--reporter', 'expanded', './' + path.slice(cwd ? cwd.length + 1 : 0)],
      cwd
    )
  if (flutter) {
    const [web, android, androidKotlin] = await Promise.all(
      ['web/index.html', 'android/app/build.gradle', 'android/app/build.gradle.kts'].map((path) =>
        read(at(cwd, path))
      )
    )
    if (web !== null) add('flutter', 'build', 'Flutter · Web', source, ['build', 'web'], cwd)
    if (android !== null || androidKotlin !== null)
      add('flutter', 'build', 'Flutter · APK', source, ['build', 'apk'], cwd)
  }
  const candidates = flutter ? ['lib/main.dart'] : ['bin/main.dart']
  if (!flutter && /^[A-Za-z_]\w*$/u.test(packageName)) candidates.unshift(`bin/${packageName}.dart`)
  for (const entry of new Set(candidates)) {
    if (
      !(await read(at(cwd, entry)))?.match(
        /^\s*(?:(?:void|Future\s*<\s*void\s*>|int)\s+)?main\s*\(/mu
      )
    )
      continue
    add(program, 'dev', name, source, ['run', './' + entry], cwd)
    if (!flutter) add('dart', 'build', name, source, ['compile', 'exe', './' + entry], cwd)
    break
  }
}

async function addSwiftTasks(
  source: string,
  files: readonly string[],
  read: ReadFile,
  add: AddTask
): Promise<void> {
  const cwd = directoryOf(source)
  const name = cwd ? `Swift · ${cwd}` : 'Swift'
  const manifest = (await read(source)) ?? ''
  add('swift', 'build', name, source, ['build'], cwd)
  if (
    /\.testTarget\s*\(/u.test(manifest) ||
    files.some((file) => file.startsWith(at(cwd, 'Tests/')))
  )
    add('swift', 'test', name, source, ['test'], cwd)
  const products = Array.from(
    manifest.matchAll(/\.executable\s*\(\s*name:\s*"([\w.-]+)"/gu),
    (match) => match[1]!
  )
  const targets = Array.from(
    manifest.matchAll(/\.executableTarget\s*\(\s*name:\s*"([\w.-]+)"/gu),
    (match) => match[1]!
  )
  const executables = [...new Set(products.length ? products : targets)].filter(
    (target) => !target.startsWith('-')
  )
  for (const executable of executables)
    add(
      'swift',
      executables.length === 1 ? 'dev' : 'task',
      `Swift · ${executable}`,
      source,
      ['run', executable],
      cwd
    )
}

export async function buildWorkbenchRuntimeProjectTasks(
  files: readonly string[],
  readFile: ReadFile,
  label: (kind: Kind, name: string) => string
): Promise<WorkbenchCommandSuggestion[]> {
  const tasks: WorkbenchCommandSuggestion[] = []
  const add: AddTask = (program, kind, name, source, argv, cwd) => {
    tasks.push({
      ...buildWorkbenchProcessRunCommand(
        { kind: 'project-tool', program, argv },
        cwd ? { cwd } : {}
      ),
      kind,
      source,
      label: label(kind, name),
    })
  }
  const manifests = files
    .filter((path) => runtimeManifests.has(nameOf(path)))
    .slice(0, MaxProjectManifests)
  const manifestFor = (path: string, name: string): string | undefined => {
    for (let directory = directoryOf(path); ; directory = directoryOf(directory)) {
      const manifest = at(directory, name)
      if (manifests.includes(manifest)) return manifest
      if (!directory) return undefined
    }
  }
  const sourcesByManifest = new Map<string, string[]>()
  for (const file of files) {
    const name = /\.dart$/iu.test(file)
      ? 'pubspec.yaml'
      : /\.swift$/iu.test(file)
        ? 'Package.swift'
        : null
    if (!name || runtimeManifests.has(nameOf(file))) continue
    const manifest = manifestFor(file, name)
    if (manifest) {
      const sources = sourcesByManifest.get(manifest) ?? []
      sources.push(file)
      sourcesByManifest.set(manifest, sources)
    }
    if (!manifest) {
      const program = name === 'pubspec.yaml' ? 'dart' : 'swift'
      add(
        program,
        'dev',
        nameOf(file),
        file,
        [...(program === 'dart' ? ['run'] : []), './' + nameOf(file)],
        directoryOf(file)
      )
    }
  }
  for (let offset = 0; offset < manifests.length; offset += 8) {
    await Promise.all(
      manifests.slice(offset, offset + 8).map((manifest) => {
        const sources = sourcesByManifest.get(manifest) ?? []
        switch (nameOf(manifest)) {
          case 'pubspec.yaml':
            return addDartTasks(manifest, sources, readFile, add)
          default:
            return addSwiftTasks(manifest, sources, readFile, add)
        }
      })
    )
  }
  return tasks
}
