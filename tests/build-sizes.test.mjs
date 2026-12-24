import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { checkBuildBudgets } from '../scripts/checkBuildBudgets.mjs'

test('ADE reports all JavaScript and CSS sizes and still requires its main entry', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ade-build-sizes-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const main = join(root, 'build/electron/main')
  const renderer = join(root, 'build/electron/renderer')
  await mkdir(main, { recursive: true })
  await mkdir(renderer, { recursive: true })
  await writeFile(join(renderer, 'index.html'), '<script src="./main.js"></script>')
  const bytes = 30_000_000
  for (const path of [
    join(main, 'index.js'),
    join(renderer, 'main.js'),
    join(renderer, 'lazy.js'),
    join(renderer, 'main.css'),
  ]) {
    await writeFile(path, '')
    await truncate(path, bytes)
  }
  const metrics = await checkBuildBudgets(root)
  assert.equal(metrics.mainEntry, bytes)
  assert.equal(metrics.rendererStartup, bytes)
  assert.equal(metrics.rendererJavaScript, 2 * bytes)
  assert.equal(metrics.rendererStyles, bytes)
  await rm(join(main, 'index.js'))
  await assert.rejects(checkBuildBudgets(root), /index\.js/u)
})
