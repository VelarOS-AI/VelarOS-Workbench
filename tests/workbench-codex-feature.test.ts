import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { test } from 'bun:test'

import { WorkbenchCodexCustomProvider } from '../src/shared/workbenchSettingsWindow'
import { WorkbenchCodexFeature } from '../src/main/engines/WorkbenchCodexFeature'

test('custom Codex service settings keep credentials out of preferences and never reuse them on a different server', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ade-codex-service-'))
  try {
    const feature = new WorkbenchCodexFeature(directory, fetch)
    const first = await feature.update({
      action: 'save-service',
      baseURL: 'https://one.example/v1/',
      model: 'first',
      apiKey: 'test-only-secret',
    })
    assert.deepEqual(first.custom, {
      baseURL: 'https://one.example/v1',
      model: 'first',
      hasApiKey: true,
    })
    assert.equal(first.provider, WorkbenchCodexCustomProvider)
    const settings = await readFile(join(directory, 'features/codex/settings.json'), 'utf8')
    assert.equal(settings.includes('test-only-secret'), false)

    const reopened = new WorkbenchCodexFeature(directory, fetch)
    assert.equal((await reopened.selection()).custom?.apiKey, 'test-only-secret')
    await reopened.update({
      action: 'save-service',
      baseURL: 'https://one.example/v1',
      model: 'second',
    })
    assert.deepEqual((await reopened.selection()).custom, {
      baseURL: 'https://one.example/v1',
      model: 'second',
      apiKey: 'test-only-secret',
    })
    await reopened.update({
      action: 'save-service',
      baseURL: 'https://two.example/v1',
      model: 'third',
    })
    assert.deepEqual((await reopened.selection()).custom, {
      baseURL: 'https://two.example/v1',
      model: 'third',
      apiKey: '',
    })
    await reopened.update({ action: 'select-provider', provider: 'openai' })
    assert.deepEqual(await reopened.selection(), { provider: 'openai' })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
