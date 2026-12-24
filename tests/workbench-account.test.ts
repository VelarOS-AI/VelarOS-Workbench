import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, test } from 'bun:test'

import {
  parseModelPricingCatalog,
  parseWorkbenchManagedModelAccessSnapshot,
  WorkbenchAccountService,
} from '../src/main/account/WorkbenchAccountService'
import {
  type WorkbenchCloudSession,
  WorkbenchSharedAccountStore,
} from '../src/main/account/WorkbenchSharedAccountStore'

function session(accountId: string): WorkbenchCloudSession {
  return {
    account: {
      id: accountId,
      displayName: `Account ${accountId}`,
      email: `${accountId}@example.com`,
    },
    sessionFamilyId: `family-${accountId}`,
    accessToken: `access-${accountId}`,
    accessExpiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    refreshToken: `refresh-${accountId}`,
    refreshExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString(),
  }
}

const DevModelId = 'velar-dev/Z3B0LTUuNi1zb2w'

function usageSnapshot(managedModels: unknown[]): Record<string, unknown> {
  return {
    account: {
      id: 'internal-account',
      displayName: 'Internal User',
      email: 'internal@example.com',
      initials: 'IU',
      membershipLevel: 'none',
      administrator: true,
    },
    features: {},
    managedModels,
    updatedAt: '2026-09-05T10:00:00.000Z',
  }
}

const VelarDevAccess = {
  providerId: 'velar-dev',
  displayName: 'Velar Dev',
  enabled: true,
  defaultModel: DevModelId,
  models: [
    { id: DevModelId, label: 'GPT 5.6 Sol', status: 'available' },
    { id: 'velar-dev/dW5wcmljZWQ', label: 'Unpriced', status: 'not-configured' },
  ],
}

void describe('Workbench shared VelarOS account', () => {
  void test('gates the built-in chat on the shared account and exposes product-local sign-out in settings', () => {
    const chatAdapter = readFileSync(
      new URL('../src/renderer/src/runtime/standaloneWorkbenchChatAdapter.tsx', import.meta.url),
      'utf8'
    )
    const settings = readFileSync(
      new URL(
        '../src/renderer/src/components/settings/WorkbenchSettingsDialog.tsx',
        import.meta.url
      ),
      'utf8'
    )
    const submitStart = chatAdapter.indexOf('  async function submit(')
    const submit = chatAdapter.slice(submitStart, chatAdapter.indexOf('\n  }\n', submitStart))

    // 一轮开跑前先要有账号：没登录就不发，登录期间输入框按「发送中」挡住重复提交。
    assert.match(
      submit,
      /const account = await window\.velarosWorkbenchAccount\.ensureSignedIn\(\)\n\s*if \(account\.status !== 'signed-in'\) return false/u
    )
    assert.ok(submit.indexOf('ensureSignedIn()') < submit.indexOf('velarosWorkbenchConversation'))
    assert.equal(chatAdapter.match(/velarosWorkbenchAccount\.ensureSignedIn\(\)/gu)?.length, 1)
    assert.match(
      submit,
      /shouldBlockStandaloneRunSubmission\(\s*currentSession\.status,\s*!!currentRun,\s*accountSignInPending\s*\)/u
    )
    assert.match(settings, /velarosWorkbenchAccount\.signOut\(\)/u)
    assert.match(settings, /velarosWorkbenchProjectHub\.returnToEntry\(\)/u)
  })

  void test('reuses a local session while keeping product account bindings independent', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'velaros-shared-account-'))
    const desktop = new WorkbenchSharedAccountStore({
      productId: 'velaros.desktop',
      rootDir,
    })
    const workbench = new WorkbenchSharedAccountStore({
      productId: 'velaros.workbench',
      rootDir,
    })

    try {
      await desktop.save(session('desktop-account'))
      assert.equal((await workbench.load())?.account.id, 'desktop-account')

      assert.equal(await workbench.disconnect(), false)
      assert.equal((await desktop.load())?.account.id, 'desktop-account')
      assert.equal(await workbench.load(), null)

      await workbench.save(session('workbench-account'))
      assert.equal((await desktop.load())?.account.id, 'desktop-account')
      assert.equal((await workbench.load())?.account.id, 'workbench-account')

      assert.equal(await workbench.disconnect(), true)
      assert.equal((await desktop.load())?.account.id, 'desktop-account')
    } finally {
      await rm(rootDir, { recursive: true, force: true })
    }
  })

  void test('does not open browser authorization when a reusable session is already bound', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'velaros-account-reuse-'))
    const store = new WorkbenchSharedAccountStore({ rootDir })
    let browserOpenCount = 0
    let requestCount = 0

    try {
      await store.save(session('shared-account'))
      const service = new WorkbenchAccountService(
        store,
        async () => {
          browserOpenCount += 1
        },
        'https://cloud.example.com',
        async () => {
          requestCount += 1
          throw new Error('unexpected request')
        }
      )

      const state = await service.ensureSignedIn()
      assert.equal(state.status, 'signed-in')
      assert.equal(state.status === 'signed-in' ? state.account.id : null, 'shared-account')
      assert.equal(browserOpenCount, 0)
      assert.equal(requestCount, 0)
    } finally {
      await rm(rootDir, { recursive: true, force: true })
    }
  })

  void test('derives managed providers only from the online managedModels list', () => {
    const authorized = parseWorkbenchManagedModelAccessSnapshot(usageSnapshot([VelarDevAccess]))
    assert.deepEqual(authorized.managedModels, [
      {
        providerId: 'velar-dev',
        displayName: 'VelarOS-Dev',
        enabled: true,
        defaultModel: DevModelId,
        models: [
          { id: DevModelId, label: 'GPT 5.6 Sol', status: 'available' },
          { id: 'velar-dev/dW5wcmljZWQ', label: 'Unpriced', status: 'not-configured' },
        ],
      },
    ])

    const roleOnly = parseWorkbenchManagedModelAccessSnapshot({
      ...usageSnapshot([]),
      managedModel: VelarDevAccess,
    })
    assert.deepEqual(roleOnly.managedModels, [])
  })

  void test('loads the authorized Velar Dev model catalog through its isolated Cloud route', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'velaros-managed-models-'))
    const store = new WorkbenchSharedAccountStore({ rootDir })
    const requests: Array<{ url: string; authorization: string | null; method: string }> = []
    try {
      await store.save(session('internal-account'))
      const service = new WorkbenchAccountService(
        store,
        async () => undefined,
        'https://cloud.example.com/api',
        (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
          const url = input instanceof Request ? input.url : input.toString()
          requests.push({
            url,
            authorization: new Headers(init?.headers).get('authorization'),
            method: init?.method ?? (input instanceof Request ? input.method : 'GET'),
          })
          if (url.endsWith('/v1/account/usage'))
            return Response.json(usageSnapshot([VelarDevAccess]))
          if (url.endsWith('/v1/velar-dev/models'))
            return Response.json({
              object: 'list',
              data: [
                { id: DevModelId, display_name: 'GPT 5.6 Sol' },
                { id: 'velar-dev/dW5wcmljZWQ', display_name: 'Unpriced' },
              ],
            })
          throw new Error(`unexpected request: ${url}`)
        }) as typeof fetch
      )

      const catalog = await service.listManagedProviderModels('velar-dev')
      assert.deepEqual(catalog.models, [{ id: DevModelId, label: 'GPT 5.6 Sol' }])
      assert.deepEqual(
        requests.map((request) => request.url),
        [
          'https://cloud.example.com/api/v1/account/usage',
          'https://cloud.example.com/api/v1/velar-dev/models',
        ]
      )
      assert.ok(
        requests.every((request) => request.authorization === 'Bearer access-internal-account')
      )
      assert.ok(requests.every((request) => request.method === 'GET'))
    } finally {
      await rm(rootDir, { recursive: true, force: true })
    }
  })

  void test('injects the account token only into the selected managed provider chat route', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'velaros-managed-chat-'))
    const store = new WorkbenchSharedAccountStore({ rootDir })
    let chatRequest:
      | { url: string; authorization: string | null; idempotencyKey: string | null }
      | undefined
    try {
      await store.save(session('internal-account'))
      const service = new WorkbenchAccountService(
        store,
        async () => undefined,
        'https://cloud.example.com/api',
        (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
          const url = input instanceof Request ? input.url : input.toString()
          if (url.endsWith('/v1/account/usage'))
            return Response.json(usageSnapshot([VelarDevAccess]))
          const headers = new Headers(init?.headers)
          chatRequest = {
            url,
            authorization: headers.get('authorization'),
            idempotencyKey: headers.get('idempotency-key'),
          }
          return Response.json({ id: 'response-1' })
        }) as typeof fetch
      )

      await assert.rejects(
        service.fetchManagedModel(
          'velar-dev',
          'https://cloud.example.com/api/v1/model/chat/completions',
          { method: 'POST' }
        ),
        /地址不受信任/u
      )
      assert.equal(chatRequest, undefined)

      const response = await service.fetchManagedModel(
        'velar-dev',
        'https://cloud.example.com/api/v1/velar-dev/chat/completions',
        { method: 'POST', headers: { Authorization: 'Bearer velar-dev-managed' } }
      )
      assert.equal(response.status, 200)
      assert.equal(chatRequest?.url, 'https://cloud.example.com/api/v1/velar-dev/chat/completions')
      assert.equal(chatRequest?.authorization, 'Bearer access-internal-account')
      assert.ok(chatRequest?.idempotencyKey)
    } finally {
      await rm(rootDir, { recursive: true, force: true })
    }
  })

  void test('keeps the transport address stable and resolves the signed origin again for chat', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'workbench-chat-routing-'))
    const store = new WorkbenchSharedAccountStore({ rootDir })
    try {
      await store.save(session('routing'))
      const urls: string[] = []
      let origin = 'https://embedded.example.com/api'
      const service = new WorkbenchAccountService(
        store,
        async () => undefined,
        {
          currentBaseUrl: () => origin,
          candidates: async () => {
            origin = urls.length
              ? 'https://second.example.com/api'
              : 'https://first.example.com/api'
            return [origin]
          },
        },
        (async (input: string | URL | Request, init?: RequestInit) => {
          urls.push(input instanceof Request ? input.url : input.toString())
          assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer access-routing')
          return Response.json(usageSnapshot([VelarDevAccess]))
        }) as typeof fetch
      )
      const logical = service.getManagedModelBaseUrl('velar-dev')
      await service.fetchManagedModel(
        'velar-dev',
        new Request(`${logical}/chat/completions?stream=1`, { method: 'POST' })
      )
      assert.deepEqual(urls, [
        'https://first.example.com/api/v1/account/usage',
        'https://second.example.com/api/v1/velar-dev/chat/completions?stream=1',
      ])
      assert.equal(service.getManagedModelBaseUrl('velar-dev'), logical)
      await assert.rejects(service.fetchManagedModel('velar-dev', urls[1]!))
      assert.equal(urls.length, 2)
    } finally {
      await rm(rootDir, { recursive: true, force: true })
    }
  })

  void test('does not dispatch managed chat after logout while its device identity is awaited', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'workbench-managed-dispatch-owner-'))
    const deviceEntered = Promise.withResolvers<void>()
    const deviceReady = Promise.withResolvers<void>()
    class PausedDeviceStore extends WorkbenchSharedAccountStore {
      pauseNextDeviceId = false
      public override async getDeviceId(): Promise<string> {
        const deviceId = await super.getDeviceId()
        if (this.pauseNextDeviceId) {
          this.pauseNextDeviceId = false
          deviceEntered.resolve()
          await deviceReady.promise
        }
        return deviceId
      }
    }
    const store = new PausedDeviceStore({ rootDir })
    let request: Promise<unknown> | undefined
    let chatRequests = 0
    try {
      await store.save(session('internal-account'))
      const service = new WorkbenchAccountService(
        store,
        async () => {},
        'https://cloud.example.com',
        (async (input) => {
          const url = String(input)
          if (url.endsWith('/v1/account/usage')) {
            store.pauseNextDeviceId = true
            return Response.json(usageSnapshot([VelarDevAccess]))
          }
          if (url.endsWith('/logout')) return Response.json({})
          chatRequests += 1
          return Response.json({ id: 'unexpected-chat' })
        }) as typeof fetch
      )
      request = service.fetchManagedModel(
        'velar-dev',
        `${service.getManagedModelBaseUrl('velar-dev')}/chat/completions`,
        { method: 'POST' }
      )
      const rejectedRequest = assert.rejects(request)
      await deviceEntered.promise
      await service.signOut()
      deviceReady.resolve()
      await rejectedRequest
      assert.equal(chatRequests, 0)
      assert.equal(await store.load(), null)
    } finally {
      deviceReady.resolve()
      await Promise.allSettled([request])
      await rm(rootDir, { recursive: true, force: true })
    }
  })

  void test('does not dispatch a managed model request without explicit authorization', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'velaros-managed-denied-'))
    const store = new WorkbenchSharedAccountStore({ rootDir })
    let chatRequests = 0
    try {
      await store.save(session('regular-account'))
      const service = new WorkbenchAccountService(
        store,
        async () => undefined,
        'https://cloud.example.com/api',
        (async (input: string | URL | Request): Promise<Response> => {
          const url = input instanceof Request ? input.url : input.toString()
          if (url.endsWith('/v1/account/usage')) return Response.json(usageSnapshot([]))
          chatRequests += 1
          return Response.json({ id: 'unexpected' })
        }) as typeof fetch
      )

      await assert.rejects(
        service.fetchManagedModel(
          'velar-dev',
          'https://cloud.example.com/api/v1/velar-dev/chat/completions',
          { method: 'POST' }
        ),
        /尚未获得 VelarOS-Dev 授权/u
      )
      assert.equal(chatRequests, 0)
    } finally {
      await rm(rootDir, { recursive: true, force: true })
    }
  })
  void test('reads the public model price list without signing in, keeping only well-formed prices', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'velaros-model-pricing-'))
    const store = new WorkbenchSharedAccountStore({ rootDir })
    const requests: Array<{ url: string; authorization: string | null }> = []
    let reachable = true
    try {
      const service = new WorkbenchAccountService(
        store,
        async () => undefined,
        'https://cloud.example.com/api',
        (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
          const url = input instanceof Request ? input.url : input.toString()
          requests.push({ url, authorization: new Headers(init?.headers).get('authorization') })
          if (!reachable) throw new Error('offline')
          return Response.json({
            currency: 'USD',
            version: '2026-09-10',
            updatedAt: '2026-09-10T00:00:00.000Z',
            expiresAt: '2000-01-01T00:00:00.000Z',
            entries: [
              {
                provider: 'openai',
                model: 'gpt-5',
                aliases: ['gpt-5-latest', 7],
                inputUsdPerMillion: 1.25,
                outputUsdPerMillion: 10,
                source: 'openai',
              },
              {
                provider: 'openai',
                model: 'broken',
                inputUsdPerMillion: -1,
                outputUsdPerMillion: 2,
              },
              'garbage',
            ],
          })
        }) as typeof fetch
      )

      const catalog = await service.getPublicModelPricing()
      assert.deepEqual(catalog.entries, [
        {
          provider: 'openai',
          model: 'gpt-5',
          aliases: ['gpt-5-latest'],
          inputUsdPerMillion: 1.25,
          outputUsdPerMillion: 10,
          cacheReadUsdPerMillion: undefined,
          cacheWriteUsdPerMillion: undefined,
          source: 'openai',
        },
      ])
      assert.deepEqual(requests, [
        { url: 'https://cloud.example.com/api/v1/model-pricing', authorization: null },
      ])
      // 服务端给的过期时间已过：下一次重新取；取不到时沿用上一份。
      reachable = false
      assert.deepEqual(await service.getPublicModelPricing(), catalog)
      assert.equal(requests.length, 2)
      assert.throws(() => parseModelPricingCatalog({ currency: 'EUR', entries: [] }), /币种/u)
    } finally {
      await rm(rootDir, { recursive: true, force: true })
    }
  })
})

void test('expired access is refreshed once for concurrent model catalog requests', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'workbench-refresh-'))
  const store = new WorkbenchSharedAccountStore({ rootDir })
  const old = { ...session('refresh'), accessExpiresAt: new Date(0).toISOString() }
  const fresh = {
    ...session('refresh'),
    accessToken: 'fresh-access',
    refreshToken: 'fresh-refresh',
  }
  let refreshes = 0
  try {
    await store.save(old)
    const service = new WorkbenchAccountService(
      store,
      async () => {},
      'https://cloud.example.com',
      async (url, init) => {
        if (String(url).endsWith('/refresh')) {
          refreshes++
          await new Promise((resolve) => setTimeout(resolve, 20))
          return Response.json(fresh)
        }
        assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer fresh-access')
        return Response.json(usageSnapshot([VelarDevAccess]))
      }
    )
    await Promise.all([service.getManagedModelAccess(), service.getManagedModelAccess()])
    assert.equal(refreshes, 1)
    assert.equal((await store.load())?.refreshToken, 'fresh-refresh')
  } finally {
    await rm(rootDir, { recursive: true, force: true })
  }
})

void test('a late refresh does not overwrite another product or restore a signed-out account', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'workbench-refresh-race-'))
  const store = new WorkbenchSharedAccountStore({ rootDir })
  const desktop = new WorkbenchSharedAccountStore({ rootDir, productId: 'velaros.desktop' })
  const original = session('shared')
  const next = { ...original, refreshToken: 'rotated' }
  try {
    await store.save(original)
    await desktop.save(next)
    assert.equal(
      (await store.replaceSession(original, { ...original, refreshToken: 'late' }))?.refreshToken,
      'rotated'
    )
    await store.disconnect()
    assert.equal(await store.replaceSession(next, original), null)
    assert.equal((await desktop.load())?.refreshToken, 'rotated')
    await store.save(session('different-account'))
    assert.equal(await store.replaceSession(next, original), null)
    assert.equal((await store.load())?.account.id, 'different-account')
  } finally {
    await rm(rootDir, { recursive: true, force: true })
  }
})
