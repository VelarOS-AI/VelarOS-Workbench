import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeTextFileAtomically } from '@velaros-ai/velaros/core/utils/FilePersistence'
import { inspectEnvironment, installedCommand } from '@velaros-ai/host-runtime/EnvironmentManager'

export async function openWorkbenchEnvironment(root: string) {
  const path = join(root, 'automatic-environment')
  let enabled = await readFile(path, 'utf8').then(
    (value) => value === 'on',
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT'
  )
  const state = async () => ({ enabled, tools: await inspectEnvironment() })
  return {
    state,
    enabled: () => enabled,
    async update(value: boolean) {
      await writeTextFileAtomically(path, value ? 'on' : 'off')
      enabled = value
      return state()
    },
    async selection() {
      const executable = await installedCommand(['python3', 'python'])
      return executable ? { name: 'python', generation: executable, executable } : undefined
    },
  }
}
