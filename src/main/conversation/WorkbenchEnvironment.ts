import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeTextFileAtomically } from '@velaros-ai/velaros/core/utils/FilePersistence'
import { inspectEnvironment, installedCommand } from '@velaros-ai/host-runtime/EnvironmentManager'

export async function openWorkbenchEnvironment(root: string) {
  const path = join(root, 'automatic-environment')
  const capturePath = join(root, 'skill-capture')
  const read = async (path: string) =>
    readFile(path, 'utf8').then(
      (value) => value === 'on',
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT'
    )
  let enabled = await read(path),
    skillCapture = await read(capturePath)
  const state = async () => ({ enabled, skillCapture, tools: await inspectEnvironment() })
  return {
    state,
    enabled: () => enabled,
    skillCapture: () => skillCapture,
    async updateSkillCapture(value: boolean) {
      await writeTextFileAtomically(capturePath, value ? 'on' : 'off')
      skillCapture = value
      return state()
    },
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
