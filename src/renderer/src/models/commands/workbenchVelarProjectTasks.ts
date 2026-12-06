import { isRecord } from '@velaros-ai/velaros/core/utils/unknownJsonRecord'

import type { WorkbenchCommandSuggestion } from './workbenchCommandSuggestions'
import { normalizeWorkbenchRunConfigurationCwd } from './workbenchNamedRunConfigurations'
import { buildWorkbenchVelarProjectCommand } from './workbenchVelarFileCommand'

type Kind = NonNullable<WorkbenchCommandSuggestion['kind']>

export async function buildWorkbenchVelarProjectTasks(
  files: readonly string[],
  readFile: (path: string) => Promise<string | null>,
  label: (kind: Kind, name: string) => string
): Promise<WorkbenchCommandSuggestion[]> {
  const manifests = files.filter((path) => /(?:^|\/)velar\.json$/u.test(path)).slice(0, 96)
  const manifestSet = new Set(manifests)
  const result: WorkbenchCommandSuggestion[] = []
  function directoryOf(path: string): string {
    const slash = path.lastIndexOf('/')
    return slash < 0 ? '' : path.slice(0, slash)
  }
  function nearestManifest(path: string): string | undefined {
    for (let directory = directoryOf(path); ; directory = directoryOf(directory)) {
      const manifest = directory ? `${directory}/velar.json` : 'velar.json'
      if (manifestSet.has(manifest)) return manifest
      if (!directory) return undefined
    }
  }
  async function discover(source: string): Promise<void> {
    const text = await readFile(source)
    if (text === null) return
    let manifest: unknown
    try {
      manifest = JSON.parse(text)
    } catch {
      manifest = null
    }
    const cwd = directoryOf(source)
    const declaredName = isRecord(manifest) ? manifest.name : undefined
    const name =
      typeof declaredName === 'string' && declaredName.trim() && !/[\0-\x1f]/u.test(declaredName)
        ? declaredName.slice(0, 100)
        : cwd || 'VelarScript'
    const add = (kind: Kind, title: string, args: string[], taskSource = source): void => {
      result.push({
        ...buildWorkbenchVelarProjectCommand(cwd, args),
        label: label(kind, title),
        kind,
        source: taskSource,
      })
    }
    add('check', name, ['check'])
    if (!isRecord(manifest) || manifest.formatVersion !== 2) return
    add('test', name, ['test'])
    const extensions = Array.isArray(manifest.extensions) ? manifest.extensions : []
    const web = extensions.includes('@velarscript/web')
    const desktop = extensions.includes('@velarscript/desktop')
    const server = extensions.includes('@velarscript/server')
    const library = manifest.kind === 'library'
    const entry =
      typeof manifest.entry === 'string'
        ? normalizeWorkbenchRunConfigurationCwd(manifest.entry)
        : null
    if (entry?.toLowerCase().endsWith('.vel')) {
      add('build', name, [library ? 'build-library' : 'build'])
      const entrySource = library ? null : await readFile(cwd ? `${cwd}/${entry}` : entry)
      if (entrySource !== null) {
        if (web || desktop || server) add('dev', name, ['dev'])
        else if (
          /^@main\s*:/mu.test(entrySource) ||
          (extensions.includes('@velarscript/node') &&
            isRecord(manifest.node) &&
            typeof manifest.node.app === 'string')
        )
          add('dev', name, ['run'])
      }
    }
    if (web || desktop) add('test', `${name} · Browser`, ['test', '--browser'])
    for (const file of files) {
      if (!file.toLowerCase().endsWith('.test.vel') || nearestManifest(file) !== source) continue
      const local = cwd ? file.slice(cwd.length + 1) : file
      const filename = file.slice(file.lastIndexOf('/') + 1)
      const args = ['test', './' + local]
      if (file.toLowerCase().endsWith('.browser.test.vel')) args.push('--browser')
      add('test', filename, args, file)
    }
  }
  for (let offset = 0; offset < manifests.length; offset += 8)
    await Promise.all(manifests.slice(offset, offset + 8).map(discover))
  return result
}
