import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { typeScriptProjects } from '@velaros-ai/capabilities/project'
import { expect, test } from 'bun:test'

import {
  clearTypeScriptProjectCache,
  invalidateTypeScriptProjectConfigs,
  resolveTypeScriptProjectKey,
} from '../src/main/workspace/language/TypeScriptProjectHost'

test('editor and installed diagnostics agree when a narrower configuration appears and disappears', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ade-project-'))
  try {
    await mkdir(join(root, 'web'))
    const file = join(root, 'web/index.ts')
    await writeFile(file, 'export {}')
    const broad = join(root, 'tsconfig.json')
    const narrow = join(root, 'tsconfig.browser.json')
    const check = (path: string) => {
      const config = typeScriptProjects.resolveConfig(root, file)
      expect(typeScriptProjects.paths.normalize(config.configPath ?? '')).toBe(
        typeScriptProjects.paths.normalize(path)
      )
      expect(resolveTypeScriptProjectKey(root, file)).toBe(
        typeScriptProjects.paths.cacheKey(config)
      )
    }
    await writeFile(broad, JSON.stringify({ include: ['web'] }))
    check(broad)
    await writeFile(narrow, JSON.stringify({ include: ['web/*.ts'] }))
    invalidateTypeScriptProjectConfigs(root)
    check(narrow)
    await rm(narrow)
    invalidateTypeScriptProjectConfigs(root)
    check(broad)
  } finally {
    clearTypeScriptProjectCache(root)
    await rm(root, { recursive: true, force: true })
  }
})
