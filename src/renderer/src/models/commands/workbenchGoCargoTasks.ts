import { isRecord } from '@velaros-ai/velaros/core/utils/unknownJsonRecord'
import { parse } from 'smol-toml'

import type { WorkbenchDirectoryEntry } from '@shared/contracts/workbench'
import { isWorkbenchCargoFeatures, isWorkbenchNativeTargetName } from '@shared/workbenchProjectTool'

import { normalizeWorkbenchRunConfigurationCwd } from './workbenchNamedRunConfigurations'

type NativeTool = 'go' | 'cargo'
type AddTask = (
  program: NativeTool,
  kind: 'build' | 'test' | 'dev' | 'check' | 'lint',
  name: string,
  source: string,
  argv: string[],
  cwd: string
) => void

const DiscoveryLimit = 96
const IgnoredDirectories = new Set(['.git', 'node_modules', 'target', 'vendor', 'testdata'])

function directoryOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')))
}

function joinPath(folder: string, name: string): string {
  return folder ? folder + '/' + name : name
}

function within(path: string, folder: string): boolean {
  return !folder || path === folder || path.startsWith(folder + '/')
}

function packageName(label: string, directory: string): string {
  return directory ? label + ' · ' + directory : label
}

function goWorkUses(content: string): string[] {
  const matches = content.matchAll(/^\s*use\s*(?:\(([\s\S]*?)\)|([^\r\n]+))/gmu)
  return [
    ...new Set(
      [...matches].flatMap((match) =>
        (match[1] ?? match[2] ?? '').split(/\r?\n/u).flatMap((line) => {
          const token = /^\s*("(?:[^"\\]|\\.)*"|`[^`]*`|[^\s/][^\s]*|\.\/[^\s]*|\/[^\s]*)/u.exec(
            line
          )?.[1]
          if (!token || token.startsWith('//')) return []
          let value = token
          try {
            if (token.startsWith('"')) value = JSON.parse(token) as string
            else if (token.charCodeAt(0) === 96) value = token.slice(1, -1)
          } catch {
            return []
          }
          const folder = normalizeWorkbenchRunConfigurationCwd(value)
          return folder === null ? [] : [folder]
        })
      )
    ),
  ]
}

function stringItems(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : []
}

function cargoRequiredFeatures(options?: Record<string, unknown>): string[] {
  const features = stringItems(options?.['required-features']).join(',')
  return isWorkbenchCargoFeatures(features) ? ['--features', features] : []
}

function cargoManifest(content: string): Record<string, unknown> | null {
  try {
    return parse(content, { unsafeKeyBehaviour: 'drop' })
  } catch {
    return null
  }
}

function pathPattern(pattern: string): RegExp {
  const body = pattern
    .split(/(\*\*|[*?])/u)
    .map((part) => {
      if (part === '**') return '.*'
      if (part === '*') return '[^/]*'
      if (part === '?') return '[^/]'
      return part.replace(/[.*+?^$(){}|[\]\\]/gu, '\\$&')
    })
    .join('')
  return new RegExp('^' + body + '$', 'u')
}

/** Inspect manifests and conventional source directories using the existing file service. */
export async function addWorkbenchGoCargoTasks(
  entries: readonly WorkbenchDirectoryEntry[],
  readFile: (path: string) => Promise<string | null>,
  listDirectory: ((path: string) => Promise<readonly WorkbenchDirectoryEntry[]>) | undefined,
  add: AddTask,
  manifests: readonly WorkbenchDirectoryEntry[] = [],
  libtestOnly = false
): Promise<void> {
  const files = [...entries, ...manifests]
    .filter((entry) => entry.type === 'file' && !entry.symlink)
    .map((entry) => entry.path.replaceAll('\\', '/'))
  const reads = new Map<string, Promise<string | null>>()
  const read = (path: string): Promise<string | null> => {
    const existing = reads.get(path)
    if (existing) return existing
    const result = readFile(path)
    reads.set(path, result)
    return result
  }
  const listings = new Map<string, Promise<readonly WorkbenchDirectoryEntry[]>>()
  const list = (path: string): Promise<readonly WorkbenchDirectoryEntry[]> => {
    const known = listings.get(path)
    if (known) return known
    const loaded = entries.filter((entry) => directoryOf(entry.path.replaceAll('\\', '/')) === path)
    const result =
      loaded.length || !listDirectory || listings.size >= DiscoveryLimit
        ? Promise.resolve(loaded)
        : listDirectory(path)
    listings.set(path, result)
    return result
  }
  const useful = async (path: string): Promise<WorkbenchDirectoryEntry[]> =>
    (await list(path)).filter((entry) => !entry.symlink && !IgnoredDirectories.has(entry.name))

  async function cargoTargets(
    declared: unknown,
    source: string,
    subdirectory: string,
    discover: boolean
  ): Promise<Map<string, { path: string; options?: Record<string, unknown> }>> {
    const targets = new Map<string, { path: string; options?: Record<string, unknown> }>()
    const root = directoryOf(source)
    const directory = joinPath(root, subdirectory)
    for (const target of Array.isArray(declared) ? declared : []) {
      if (!isRecord(target) || !isWorkbenchNativeTargetName(target.name)) continue
      const path =
        typeof target.path === 'string' ? normalizeWorkbenchRunConfigurationCwd(target.path) : null
      targets.set(target.name, { path: path ? joinPath(root, path) : source, options: target })
    }
    if (!discover) return targets
    for (const entry of (await useful(directory)).slice(0, DiscoveryLimit)) {
      const name =
        entry.type === 'file' && entry.name.endsWith('.rs')
          ? entry.name.slice(0, -3)
          : entry.type === 'directory'
            ? entry.name
            : null
      if (!isWorkbenchNativeTargetName(name)) continue
      const declared = targets.get(name)
      if (declared && declared.path !== source) continue
      const file = joinPath(directory, entry.name)
      const path = entry.type === 'file' ? file : joinPath(file, 'main.rs')
      if (entry.type === 'file' || (await read(path)) !== null)
        targets.set(name, { path, options: declared?.options })
    }
    return targets
  }

  const goModules = new Set(files.filter((path) => /(?:^|\/)go\.mod$/u.test(path)))
  for (const path of files.filter((path) => /(?:^|\/)go\.work$/u.test(path))) {
    const directory = directoryOf(path)
    const uses = goWorkUses((await read(path)) ?? '').slice(0, DiscoveryLimit)
    for (const member of uses)
      goModules.add(joinPath(joinPath(directory, member).replace(/\/$/u, ''), 'go.mod'))
    const packages = uses.map((member) => (member ? './' + member + '/...' : './...'))
    if (packages.length) {
      const name = packageName('Go', directory)
      add('go', 'build', name, path, ['build', ...packages], directory)
      add('go', 'check', name, path, ['vet', ...packages], directory)
      add('go', 'test', name, path, ['test', '-v', '-fullpath', ...packages], directory)
    }
  }

  const goPackages = new Map<string, Set<string>>()
  for (const path of files) {
    if (!path.endsWith('.go')) continue
    const directory = directoryOf(path)
    const sources = goPackages.get(directory) ?? new Set<string>()
    sources.add(path)
    goPackages.set(directory, sources)
  }
  for (const manifest of [...goModules].slice(0, DiscoveryLimit)) {
    const directory = directoryOf(manifest)
    const name = packageName('Go', directory)
    add('go', 'build', name, manifest, ['build', './...'], directory)
    add('go', 'check', name, manifest, ['vet', './...'], directory)
    add('go', 'test', name, manifest, ['test', '-v', '-fullpath', './...'], directory)
    const commands = joinPath(directory, 'cmd')
    const commandDirectories = (await useful(commands))
      .filter((entry) => entry.type === 'directory')
      .slice(0, DiscoveryLimit)
      .map((entry) => joinPath(commands, entry.name))
    for (const candidate of [directory, ...commandDirectories]) {
      const sources = goPackages.get(candidate) ?? new Set<string>()
      for (const entry of await useful(candidate)) {
        if (entry.type === 'file' && entry.name.endsWith('.go'))
          sources.add(joinPath(candidate, entry.name))
      }
      if (sources.size) goPackages.set(candidate, sources)
    }
  }
  const moduleDirectories = [...goModules].map(directoryOf).sort((a, b) => b.length - a.length)
  for (const [directory, sources] of [...goPackages].slice(0, DiscoveryLimit)) {
    if (!moduleDirectories.some((module) => within(directory, module))) continue
    const sourcePaths = [...sources]
    const first = sourcePaths[0]
    if (!first) continue
    const name = packageName('Go', directory)
    add('go', 'build', name, first, ['build', '.'], directory)
    add('go', 'check', name, first, ['vet', '.'], directory)
    if (sourcePaths.some((path) => path.endsWith('_test.go')))
      add('go', 'test', name, first, ['test', '-v', '-fullpath', '.'], directory)
    const nonTests = sourcePaths.filter((path) => !path.endsWith('_test.go'))
    nonTests.sort(
      (left, right) =>
        Number(right.endsWith('/main.go') || right === 'main.go') -
        Number(left.endsWith('/main.go') || left === 'main.go')
    )
    for (const file of nonTests.slice(0, 8)) {
      const content = (await read(file))?.replace(/\/\*[\s\S]*?\*\/|^[ \t]*\/\/[^\r\n]*/gmu, '')
      if (
        content &&
        /^\s*package\s+main\b/u.test(content) &&
        /^\s*func\s+main\s*\(\s*\)\s*\{/mu.test(content)
      ) {
        const manifest = joinPath(directory, 'go.mod')
        add('go', 'dev', name, goModules.has(manifest) ? manifest : file, ['run', '.'], directory)
        break
      }
    }
  }

  const cargoFiles = new Set(files.filter((path) => /(?:^|\/)Cargo\.toml$/u.test(path)))
  const manifestData = new Map<string, Record<string, unknown>>()
  const cargoMembers = async (directory: string, expression: string): Promise<string[]> => {
    const pattern = normalizeWorkbenchRunConfigurationCwd(expression)
    if (pattern === null || !pattern || pattern.split('/').length > 8) return []
    let candidates = [directory]
    for (const segment of pattern.split('/')) {
      const filter = pathPattern(segment)
      const next: string[] = []
      for (const candidate of candidates) {
        if (!/[*?]/u.test(segment)) next.push(joinPath(candidate, segment))
        else
          for (const item of await useful(candidate)) {
            if (item.type === 'directory' && filter.test(item.name))
              next.push(joinPath(candidate, item.name))
          }
        if (next.length >= DiscoveryLimit) break
      }
      candidates = next.slice(0, DiscoveryLimit)
    }
    return candidates
  }

  for (const file of cargoFiles) {
    if (manifestData.size >= DiscoveryLimit) break
    const text = await read(file)
    const document = text && cargoManifest(text)
    if (!document) continue
    manifestData.set(file, document)
    if (libtestOnly || !isRecord(document.workspace)) continue
    const directory = directoryOf(file)
    const exclude = stringItems(document.workspace.exclude).map(pathPattern)
    for (const expression of stringItems(document.workspace.members).slice(0, DiscoveryLimit)) {
      for (const member of await cargoMembers(directory, expression)) {
        const relative = directory ? member.slice(directory.length + 1) : member
        if (!exclude.some((pattern) => pattern.test(relative)))
          cargoFiles.add(joinPath(member, 'Cargo.toml'))
      }
    }
  }

  for (const [source, doc] of manifestData) {
    const directory = directoryOf(source)
    const project = isRecord(doc.package) ? doc.package : null
    const name = packageName('Cargo', directory)
    const workspace = isRecord(doc.workspace)
    if (workspace || project) {
      const scope = workspace ? ['--workspace'] : []
      add('cargo', 'build', name, source, ['build', ...scope], directory)
      add('cargo', 'test', name, source, ['test', ...scope], directory)
      add('cargo', 'check', name, source, ['check', ...scope], directory)
      add(
        'cargo',
        'lint',
        packageName('Clippy', directory),
        source,
        ['clippy', ...scope],
        directory
      )
    }
    if (!project || typeof project.name !== 'string') continue
    const library = isRecord(doc.lib) ? doc.lib : {}
    const libraryPath =
      typeof library.path === 'string'
        ? normalizeWorkbenchRunConfigurationCwd(library.path)
        : 'src/lib.rs'
    if (
      (doc.lib || project.autolib !== false) &&
      library.test !== false &&
      libraryPath &&
      (!libtestOnly || library.harness !== false)
    ) {
      const path = joinPath(directory, libraryPath)
      if (files.includes(path) || (await read(path)) !== null)
        add('cargo', 'test', packageName('Cargo', libraryPath), path, ['test', '--lib'], directory)
    }
    const tests = await cargoTargets(doc.test, source, 'tests', project.autotests !== false)
    for (const [test, { path, options }] of tests) {
      if (libtestOnly && options?.harness === false) continue
      const argv = ['test', '--test', test, ...cargoRequiredFeatures(options)]
      add('cargo', 'test', packageName('Cargo', test), path, argv, directory)
    }
    const bins = await cargoTargets(doc.bin, source, 'src/bin', project.autobins !== false)
    if (project.autobins !== false) {
      const main = joinPath(directory, 'src/main.rs')
      if (!bins.has(project.name) && (files.includes(main) || (await read(main)) !== null))
        bins.set(project.name, { path: main })
    }
    const preferred = project['default-run']
    const defaultBin =
      typeof preferred === 'string'
        ? bins.get(preferred)
        : bins.size === 1
          ? bins.values().next().value
          : undefined
    if (defaultBin)
      add(
        'cargo',
        'dev',
        name,
        source,
        ['run', ...cargoRequiredFeatures(defaultBin.options)],
        directory
      )
    for (const [bin, { path, options }] of bins) {
      const flags = ['--bin', bin, ...cargoRequiredFeatures(options)]
      const title = packageName('Cargo', bin)
      add('cargo', 'dev', title, path, ['run', ...flags], directory)
      if (options?.test !== false && (!libtestOnly || options?.harness !== false))
        add('cargo', 'test', title, path, ['test', ...flags], directory)
    }
    const examples = await cargoTargets(
      doc.example,
      source,
      'examples',
      project.autoexamples !== false
    )
    for (const [example, { path, options }] of examples) {
      const title = packageName('Cargo', example)
      const flags = ['--example', example, ...cargoRequiredFeatures(options)]
      add('cargo', 'build', title, path, ['build', ...flags], directory)
      if (!Array.isArray(options?.['crate-type']) || options['crate-type'].includes('bin'))
        add('cargo', 'dev', title, path, ['run', ...flags], directory)
    }
  }
}
