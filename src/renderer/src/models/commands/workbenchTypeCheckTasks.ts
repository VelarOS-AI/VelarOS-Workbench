import { isRecord } from '@velaros-ai/velaros/core/utils/unknownJsonRecord'
import { parse, type ParseError } from 'jsonc-parser'

import { buildWorkbenchProcessRunCommand } from './workbenchCommandLines'
import type { WorkbenchCommandSuggestion } from './workbenchCommandSuggestions'

function packageDependencies(text: string | null): ReadonlySet<string> | null {
  const manifest: unknown = text && parse(text)
  if (!isRecord(manifest)) return null
  return new Set(
    [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies].flatMap((group) =>
      isRecord(group) ? Object.keys(group) : []
    )
  )
}

export async function buildWorkbenchTypeCheckTasks(
  configs: readonly string[],
  readFile: (path: string) => Promise<string | null>,
  label: (name: string) => string
): Promise<WorkbenchCommandSuggestion[]> {
  const dependencies = new Map<string, Promise<ReadonlySet<string> | null>>()
  const tasks = await Promise.all(
    configs.map(async (source) => {
      const slash = source.lastIndexOf('/')
      const cwd = source.slice(0, Math.max(0, slash))
      const filename = source.slice(slash + 1)
      const text = await readFile(source)
      if (!text) return null
      const errors: ParseError[] = []
      const config: unknown = parse(text, errors, { allowTrailingComma: true })
      if (errors.length || !isRecord(config)) return null
      // A solution config with no sources delegates checking to its named project configs.
      if (
        Array.isArray(config.files) &&
        config.files.length === 0 &&
        (!Array.isArray(config.include) || config.include.length === 0) &&
        Array.isArray(config.references) &&
        config.references.length
      )
        return null

      let vue: boolean | undefined
      let compiler: 'vue-tsc' | 'typescript' | undefined
      for (
        let directory = cwd;
        ;
        directory = directory.slice(0, Math.max(0, directory.lastIndexOf('/')))
      ) {
        let pending = dependencies.get(directory)
        if (!pending) {
          pending = readFile(directory ? directory + '/package.json' : 'package.json').then(
            packageDependencies
          )
          dependencies.set(directory, pending)
        }
        const packages = await pending
        if (packages) {
          vue ??=
            packages.has('vue') || packages.has('@vue/compiler-sfc') || packages.has('vue-tsc')
          if (vue && packages.has('vue-tsc')) {
            compiler = 'vue-tsc'
            break
          }
          if (packages.has('typescript')) compiler = 'typescript'
        }
        if (!directory) break
      }
      if (!compiler) return null
      return {
        ...buildWorkbenchProcessRunCommand(
          {
            kind: 'node-package-bin',
            packageName: compiler,
            binName: compiler === 'typescript' ? 'tsc' : compiler,
            argv: ['--noEmit', '--pretty', 'false', '--project', filename],
          },
          cwd ? { cwd } : {}
        ),
        kind: 'check' as const,
        label: label(source),
        source,
      }
    })
  )
  return tasks.filter((task) => task !== null)
}
