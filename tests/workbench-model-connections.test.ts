import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { WorkbenchModelCredentialStore } from '../src/main/model/WorkbenchModelCredentialStore'
import { loadWorkbenchProviderModelCatalog } from '../src/renderer/src/hooks/useWorkbenchProviderModelCatalog'
import {
  createStandaloneWorkbenchModelProviderOptions,
  listStandaloneWorkbenchVisibleModelProviderPresets,
} from '../src/renderer/src/runtime/standaloneWorkbenchModelCatalog'
import {
  addWorkbenchConnection,
  getStandaloneWorkbenchModelConfig,
  listWorkbenchConnections,
  removeWorkbenchConnection,
  selectStandaloneWorkbenchAgentModel,
  selectStandaloneWorkbenchModelProvider,
  updateStandaloneWorkbenchModelConfig,
  workbenchModelSelection,
} from '../src/renderer/src/runtime/standaloneWorkbenchModelConfig'
import type { WorkbenchListProviderModelsRequest } from '../src/shared/workbenchModel'

test('named connections isolate credentials, same model IDs and saved profiles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-connections-'))
  const credentials = new WorkbenchModelCredentialStore(root)
  const settings = new Map<string, string>()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const original = getStandaloneWorkbenchModelConfig()
  const primary = 'openai-compatible-gateway'
  const requests: WorkbenchListProviderModelsRequest[] = []
  const reads: Promise<string>[] = []
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => settings.get(key) ?? null,
        setItem: (key: string, value: string) => settings.set(key, value),
      },
      velarosWorkbenchModel: {
        getApiKey: ({ provider }: { provider: string }) => {
          const read = credentials.getApiKey(provider)
          reads.push(read)
          return read
        },
        setApiKey: ({ provider, apiKey }: { provider: string; apiKey: string }) =>
          credentials.setApiKey(provider, apiKey),
        listProviderModels: async (request: WorkbenchListProviderModelsRequest) => {
          requests.push(request)
          return {
            provider: request.provider,
            source: 'remote',
            models: [{ id: 'shared', label: 'Shared' }],
            fetchedAt: 1,
          }
        },
      },
    },
  })
  try {
    selectStandaloneWorkbenchModelProvider(primary)
    const a = {
      displayName: 'Team A',
      apiKey: 'secret-A',
      baseURL: 'https://a.invalid/v1',
      model: 'shared',
    }
    const b = {
      displayName: 'Team B',
      apiKey: 'secret-B',
      baseURL: 'https://b.invalid/v1',
      model: 'shared',
    }
    updateStandaloneWorkbenchModelConfig(a)
    addWorkbenchConnection()
    const secondary = getStandaloneWorkbenchModelConfig().provider
    expect(secondary).not.toBe(primary)
    expect(getStandaloneWorkbenchModelConfig()).toMatchObject({
      apiKey: '',
      baseURL: '',
      model: '',
    })
    expect(() => workbenchModelSelection(getStandaloneWorkbenchModelConfig(), 'shared')).toThrow()
    updateStandaloneWorkbenchModelConfig(b)
    updateStandaloneWorkbenchModelConfig({ displayName: 'Team A' })
    const presets = listStandaloneWorkbenchVisibleModelProviderPresets(
      [],
      listWorkbenchConnections()
    )
    expect(presets.find((row) => row.id === secondary)?.label).not.toBe(
      presets.find((row) => row.id === primary)?.label
    )
    updateStandaloneWorkbenchModelConfig({ displayName: 'Team B' })
    for (const [provider, pair] of [
      [primary, a],
      [secondary, b],
    ] as const) {
      selectStandaloneWorkbenchAgentModel(provider, 'shared')
      await Promise.all(reads)
      const config = getStandaloneWorkbenchModelConfig()
      expect(config).toMatchObject({ ...pair, provider })
      const selection = workbenchModelSelection(config, config.model)
      expect(selection).toEqual({
        provider: primary,
        model: 'shared',
        apiKey: pair.apiKey,
        baseURL: pair.baseURL,
      })
      const catalog = await loadWorkbenchProviderModelCatalog({
        provider,
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        purpose: 'chat',
      })
      expect(catalog.provider).toBe(provider)
      expect(requests.at(-1)).toMatchObject({
        provider: primary,
        apiKey: pair.apiKey,
        baseURL: pair.baseURL,
      })
    }
    expect([...settings.values()].join('')).not.toContain('secret-')
    await removeWorkbenchConnection()
    await Promise.all(reads)
    expect(getStandaloneWorkbenchModelConfig()).toMatchObject(a)
    expect(listWorkbenchConnections().some((row) => row.provider === secondary)).toBe(false)
    const reopened = new WorkbenchModelCredentialStore(root)
    expect(await reopened.getApiKey(secondary)).toBe('')
    expect(await reopened.getApiKey(primary)).toBe(a.apiKey)
    addWorkbenchConnection()
    const replacement = getStandaloneWorkbenchModelConfig().provider
    updateStandaloneWorkbenchModelConfig(b)
    await removeWorkbenchConnection(primary)
    expect(getStandaloneWorkbenchModelConfig().provider).toBe(replacement)
    expect(listWorkbenchConnections().filter((row) => row.provider === primary)).toHaveLength(0)
    await removeWorkbenchConnection(replacement)
    expect(getStandaloneWorkbenchModelConfig()).toMatchObject({
      provider: primary,
      baseURL: '',
      apiKey: '',
    })
    expect(
      listWorkbenchConnections().filter((row) => row.provider.startsWith(primary))
    ).toHaveLength(0)
    addWorkbenchConnection()
    expect(
      listWorkbenchConnections().filter((row) => row.provider.startsWith(primary))
    ).toHaveLength(1)
    const options = createStandaloneWorkbenchModelProviderOptions([], (label) => label, replacement)
    expect(options.some((row) => row.value.includes(':'))).toBe(false)
    expect(options.find((row) => row.value === 'anthropic-messages')?.label).toBe(
      'Anthropic Messages'
    )
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'window', descriptor)
    else Reflect.deleteProperty(globalThis, 'window')
    updateStandaloneWorkbenchModelConfig(original)
    await rm(root, { recursive: true, force: true })
  }
})
