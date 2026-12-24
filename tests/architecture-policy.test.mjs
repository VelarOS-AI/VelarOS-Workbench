import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runArchGuard } from '@velaros-ai/engineering/guard'
import config from '../arch-guard.config.mjs'

test('Workbench checks real dependencies including renamed exports and side effects', async (t) => {
  const rootDir = await mkdtemp(join(tmpdir(), 'workbench-policy-'))
  t.after(() => rm(rootDir, { recursive: true, force: true }))
  await mkdir(join(rootDir, 'src/main'), { recursive: true })
  const file = join(rootDir, 'src/main/worker.ts')
  const check = async (source) => {
    await writeFile(file, source)
    const { aggregate } = await runArchGuard({
      config: { ...config, rootDir, checks: [] },
      reporters: [],
      ignoreBaseline: true,
    })
    assert.deepEqual(aggregate.executionErrors, [])
    return aggregate.allViolations.map((entry) => entry.message)
  }
  const good = `// import '@velaros-ai/project'
 import {project} from '@velaros-ai/capabilities/project'
 export const example = "new KernelModuleHost() safeStorage"`
  assert.deepEqual(await check(good), [])
  const errors = await check(
    good +
      `
 import '@velaros-ai/project'
 import '@velaros-ai/velaros/core/utils/CommandExecutionPolicy'
 export type {BrowserElementSelection as Selection} from '@velaros-ai/velaros/core'
 const read = import('../renderer/private')
 new KernelModuleHost()
 electron.safeStorage`
  )
  assert.equal(errors.length, 6, errors.join('\n'))
  for (const name of [
    '@velaros-ai/project',
    'CommandExecutionPolicy',
    'BrowserElementSelection',
    'renderer/private',
    'KernelModuleHost',
    'safeStorage',
  ]) {
    assert.ok(
      errors.some((error) => error.includes(name)),
      name
    )
  }
})
