import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { UpdateDownloadCache } from '@velaros-ai/host-runtime/UpdateDownloadCache'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { CancellationToken } from 'builder-util-runtime'
import { afterEach, describe, expect, mock, test } from 'bun:test'
import type { AppUpdater } from 'electron-updater'

import type { WorkbenchCloudEndpointProvider } from '../src/main/updates/WorkbenchCloudEndpointResolver'
import {
  CloudWorkbenchReleaseSource,
  type ResolvedWorkbenchReleaseCatalog,
  validateWorkbenchReleaseCatalog,
  type WorkbenchReleaseSource,
} from '../src/main/updates/WorkbenchReleaseSource'
import { WorkbenchUpdatePreferencesStore } from '../src/main/updates/WorkbenchUpdatePreferencesStore'
import { WorkbenchUpdateService } from '../src/main/updates/WorkbenchUpdateService'
import { WorkbenchUpdateChannels } from '../src/shared/workbenchUpdate'

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  )
})

class FakeUpdater extends EventEmitter {
  autoDownload = true
  allowPrerelease = true
  autoInstallOnAppQuit = false
  autoRunAppAfterInstall = false
  disableDifferentialDownload = false
  logger: unknown
  feedUrl = ''
  quitCalls = 0

  public setFeedURL(input: { readonly url: string }): void {
    this.feedUrl = input.url
  }

  public async checkForUpdates(): Promise<{ readonly isUpdateAvailable: boolean }> {
    this.emit('update-available', { version: '1.1.0' })
    return { isUpdateAvailable: true }
  }

  public downloadUpdate(token: CancellationToken): Promise<never> {
    this.emit('download-progress', {
      percent: 25,
      transferred: 25,
      total: 100,
      bytesPerSecond: 10,
    })
    return token.createPromise(() => undefined)
  }

  public quitAndInstall(): void {
    this.quitCalls += 1
  }
}

function releaseSource(): WorkbenchReleaseSource {
  return {
    getCurrentRelease: async ({ channel }) => ({
      baseUrl: 'https://updates.test',
      catalog: {
        product: 'workbench',
        channel,
        updatePolicy: 'optional',
        artifacts: [
          {
            id: 'metadata',
            softwareProduct: 'workbench',
            artifactRole: 'update-metadata',
            format: 'yml',
            version: '1.1.0',
            channel,
            platform: 'darwin',
            arch: 'arm64',
            fileName: 'latest-mac.yml',
            sha256: 'a'.repeat(64),
            sizeBytes: 10,
            signatureStatus: 'verified',
            attestationVerified: true,
            isCurrent: true,
            downloadPath: '/v1/releases/download/metadata',
          },
          {
            id: 'package',
            softwareProduct: 'workbench',
            artifactRole: 'update-package',
            format: 'zip',
            version: '1.1.0',
            channel,
            platform: 'darwin',
            arch: 'arm64',
            fileName: 'VelarOS-Workbench-1.1.0-mac-arm64.zip',
            sha256: 'b'.repeat(64),
            sizeBytes: 100,
            signatureStatus: 'notarized',
            attestationVerified: true,
            isCurrent: true,
            downloadPath: '/v1/releases/download/package',
          },
        ],
      },
    }),
    fetchArtifact: async () => new Response(),
  }
}

describe('Workbench update preferences startup', () => {
  test('unreadable update preferences reject installer requests without starting updates or replacing data', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-update-unavailable-'))
    temporaryRoots.push(root)
    const directory = join(root, 'storage')
    const path = join(directory, 'update-preferences.json')
    await mkdir(directory)
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    let initializationCalls = 0
    const application = Object.assign(new EventEmitter(), {
      getPath: (name: string) => {
        expect(name).toBe('userData')
        return root
      },
      getLocale: () => {
        initializationCalls += 1
        throw new Error('Update initialization must not start')
      },
    })
    mock.module('electron', () => ({
      ipcMain: {
        handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
          handlers.set(channel, handler),
        removeHandler: (channel: string) => handlers.delete(channel),
      },
      app: application,
      autoUpdater: new EventEmitter(),
      powerMonitor: new EventEmitter(),
      BrowserWindow: {
        getAllWindows: () => {
          throw new Error('No update state may be broadcast')
        },
      },
    }))
    const { installWorkbenchUpdateRuntime } = await import(
      '../src/main/updates/WorkbenchUpdateRuntime'
    )
    const invoke = (channel: string, value?: unknown): Promise<unknown> =>
      Promise.resolve().then(() => {
        const handler = handlers.get(channel)
        expect(handler).toBeDefined()
        return handler!({}, value)
      })
    const inspectUnavailable = async (): Promise<void> => {
      installWorkbenchUpdateRuntime(root, async () => {
        throw new Error('No update request may be sent')
      })
      try {
        await expect(invoke(WorkbenchUpdateChannels.getState)).rejects.toThrow()
        await expect(invoke(WorkbenchUpdateChannels.setAutomaticDownloads, false)).rejects.toThrow()
        await expect(invoke(WorkbenchUpdateChannels.setChannel, 'beta')).rejects.toThrow()
        await expect(invoke(WorkbenchUpdateChannels.check)).rejects.toThrow()
        expect(initializationCalls).toBe(0)
      } finally {
        expect(application.listenerCount('will-quit')).toBe(1)
        application.emit('will-quit')
      }
    }
    for (const source of [
      '{"version":1,"automaticDownloads":false}\n',
      '{"version":99,"automaticDownloads":false,"channel":"future","keep":true}\n',
      '{"version":2,',
      '{"version":2,"automaticDownloads":false,"channel":"future"}\n',
    ]) {
      await writeFile(path, source)
      await inspectUnavailable()
      expect(await readFile(path, 'utf8')).toBe(source)
    }
    await rm(path)
    await mkdir(path)
    await writeFile(join(path, 'keep.txt'), 'keep this directory')
    await inspectUnavailable()
    expect(await readFile(join(path, 'keep.txt'), 'utf8')).toBe('keep this directory')
  })
})

describe('WorkbenchUpdateService', () => {
  test('waits for Wi-Fi, automatically downloads, and honors cancellation', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'workbench-update-test-'))
    temporaryRoots.push(dataRoot)
    const updater = new FakeUpdater()
    let wifi = false
    const service = new WorkbenchUpdateService(
      releaseSource(),
      updater as unknown as AppUpdater,
      new WorkbenchUpdatePreferencesStore(dataRoot),
      {
        currentVersion: '1.0.0',
        isPackaged: true,
        platform: 'darwin',
        arch: 'arm64',
        isWifi: async () => wifi,
      }
    )

    expect((await service.checkForUpdates()).phase).toBe('available')
    const downloading = Promise.withResolvers<void>()
    const unsubscribe = service.subscribe((state) => {
      if (state.phase === 'downloading' && state.percent === 25) downloading.resolve()
    })
    wifi = true
    service.wake()
    await downloading.promise
    unsubscribe()
    expect(service.getState()).toMatchObject({
      phase: 'downloading',
      channel: 'stable',
      automaticDownloads: true,
      percent: 25,
    })
    expect(service.pauseDownload().phase).toBe('paused')
    expect((await service.cancelDownload()).phase).toBe('available')
    service.wake()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(service.getState().phase).toBe('available')
    expect(service.getState().percent).toBeUndefined()
    await service.dispose()
  })

  test('loads legacy test-channel preferences as the release channel', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-legacy-preview-'))
    temporaryRoots.push(root)
    const preferences = new WorkbenchUpdatePreferencesStore(root)
    preferences.setAutomaticDownloads(false)
    await writeFile(
      join(root, 'storage', 'update-preferences.json'),
      JSON.stringify({ version: 2, automaticDownloads: false, channel: 'beta' })
    )
    const reopened = new WorkbenchUpdatePreferencesStore(root)
    expect(reopened.channel).toBe('stable')
    expect(reopened.automaticDownloads).toBe(false)
  })

  test('persists a selected channel and checks that catalog immediately', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'workbench-update-channel-test-'))
    temporaryRoots.push(dataRoot)
    const updater = new FakeUpdater()
    const preferences = new WorkbenchUpdatePreferencesStore(dataRoot)
    preferences.setAutomaticDownloads(false)
    const service = new WorkbenchUpdateService(
      releaseSource(),
      updater as unknown as AppUpdater,
      preferences,
      {
        currentVersion: '1.0.0',
        isPackaged: true,
        platform: 'darwin',
        arch: 'arm64',
      }
    )

    const state = await service.setChannel('canary')
    expect(state).toMatchObject({ phase: 'available', channel: 'canary' })
    expect(new WorkbenchUpdatePreferencesStore(dataRoot).channel).toBe('canary')
    expect(updater.allowPrerelease).toBe(true)
    await service.dispose()
  })
})

describe('Workbench update channel ownership', () => {
  function emptyRelease(channel: string): ResolvedWorkbenchReleaseCatalog {
    return {
      baseUrl: 'https://updates.test',
      catalog: { product: 'workbench', channel, updatePolicy: 'optional', artifacts: [] },
    }
  }

  async function channelService(getCurrentRelease: WorkbenchReleaseSource['getCurrentRelease']) {
    const root = await mkdtemp(join(tmpdir(), 'workbench-update-channel-owner-'))
    temporaryRoots.push(root)
    const preferences = new WorkbenchUpdatePreferencesStore(root)
    preferences.setAutomaticDownloads(false)
    const service = new WorkbenchUpdateService(
      { ...releaseSource(), getCurrentRelease },
      new FakeUpdater() as unknown as AppUpdater,
      preferences,
      { currentVersion: '1.0.0', isPackaged: true, platform: 'darwin', arch: 'arm64' }
    )
    return { root, preferences, service }
  }

  test('same-tick channel choices check their own catalogs in admission order', async () => {
    const firstCatalog = Promise.withResolvers<ResolvedWorkbenchReleaseCatalog>()
    const entered = Promise.withResolvers<void>()
    const channels: string[] = []
    const { service, preferences } = await channelService(async ({ channel }) => {
      channels.push(channel)
      if (channels.length === 1) {
        entered.resolve()
        return firstCatalog.promise
      }
      return emptyRelease(channel)
    })
    const preview = service.setChannel('canary')
    const release = service.setChannel('stable')
    const settled = Promise.allSettled([preview, release])
    try {
      await entered.promise
      expect(channels).toEqual(['canary'])
      expect(preferences.channel).toBe('canary')
      firstCatalog.resolve(emptyRelease('canary'))
      expect(await preview).toMatchObject({ phase: 'idle', channel: 'canary' })
      expect(await release).toMatchObject({ phase: 'idle', channel: 'stable' })
      expect(channels).toEqual(['canary', 'stable'])
      expect(service.getState()).toMatchObject({ phase: 'idle', channel: 'stable' })
      expect(preferences.channel).toBe('stable')
    } finally {
      firstCatalog.resolve(emptyRelease('canary'))
      await settled
      await service.dispose()
    }
  })

  test('a failed channel choice preserves its error and does not skip a queued return to stable', async () => {
    const firstCatalog = Promise.withResolvers<ResolvedWorkbenchReleaseCatalog>()
    const entered = Promise.withResolvers<void>()
    const failure = new Error('controlled preview catalog failure')
    const channels: string[] = []
    const { service, preferences } = await channelService(async ({ channel }) => {
      channels.push(channel)
      if (channels.length === 1) {
        entered.resolve()
        return firstCatalog.promise
      }
      return emptyRelease(channel)
    })
    const beta = service.setChannel('canary')
    // stable is still the current preference at admission; it must be checked
    // again at the queue head after beta has persisted its own selection.
    const stable = service.setChannel('stable')
    const settled = Promise.allSettled([beta, stable])
    try {
      await entered.promise
      firstCatalog.reject(failure)
      expect(await beta.catch((error: unknown) => error)).toBe(failure)
      expect(await stable).toMatchObject({ phase: 'idle', channel: 'stable' })
      expect(channels).toEqual(['canary', 'stable'])
      expect(preferences.channel).toBe('stable')
    } finally {
      firstCatalog.resolve(emptyRelease('canary'))
      await settled
      await service.dispose()
    }
  })

  test('disposal drains running and queued channel choices without persisting them', async () => {
    const catalog = Promise.withResolvers<ResolvedWorkbenchReleaseCatalog>()
    const channels: string[] = []
    const { root, service, preferences } = await channelService(async ({ channel }) => {
      channels.push(channel)
      return catalog.promise
    })
    const path = join(root, 'storage', 'update-preferences.json')
    const previousBytes = await readFile(path)
    const checking = service.checkForUpdates()
    const preview = service.setChannel('canary')
    const release = service.setChannel('stable')
    const settled = Promise.allSettled([checking, preview, release])
    try {
      // Let the first queued choice reach the existing check's real await.
      await Promise.resolve()
      const finished = mock(() => undefined)
      const closing = service.dispose().then(finished)
      await expect(service.setChannel('canary')).rejects.toThrow('disposed')
      // Drain current microtasks while the catalog itself remains gated.
      await new Promise<void>((accept) => setImmediate(accept))
      expect(finished).not.toHaveBeenCalled()
      expect(await readFile(path)).toEqual(previousBytes)

      catalog.resolve(emptyRelease('stable'))
      await checking
      await expect(preview).rejects.toThrow('disposed')
      await expect(release).rejects.toThrow('disposed')
      await closing
      expect(finished).toHaveBeenCalledTimes(1)
      expect(channels).toEqual(['stable'])
      expect(preferences.channel).toBe('stable')
      expect(await readFile(path)).toEqual(previousBytes)
    } finally {
      catalog.resolve(emptyRelease('stable'))
      await settled
      await service.dispose()
    }
  })
})

describe('Workbench lazy update installer', () => {
  async function preferences() {
    const root = await mkdtemp(join(tmpdir(), 'workbench-lazy-update-'))
    temporaryRoots.push(root)
    const store = new WorkbenchUpdatePreferencesStore(root)
    store.setAutomaticDownloads(false)
    return store
  }
  const options = {
    currentVersion: '1.0.0',
    isPackaged: true,
    platform: 'darwin' as const,
    arch: 'arm64',
  }

  test('current, empty and development release checks never load the platform installer', async () => {
    let loads = 0
    for (const scenario of ['current', 'empty', 'development'] as const) {
      const releases = releaseSource()
      if (scenario === 'empty')
        releases.getCurrentRelease = async ({ channel }) => ({
          baseUrl: 'https://updates.test',
          catalog: { product: 'workbench', channel, updatePolicy: 'optional', artifacts: [] },
        })
      const service = new WorkbenchUpdateService(
        releases,
        async () => {
          loads++
          return new FakeUpdater() as unknown as AppUpdater
        },
        await preferences(),
        {
          ...options,
          currentVersion: scenario === 'current' ? '1.1.0' : '1.0.0',
          isPackaged: scenario !== 'development',
        }
      )
      expect((await service.checkForUpdates()).phase).toBe('idle')
      expect(loads).toBe(0)
      await service.dispose()
    }
  })

  test('concurrent real update checks share one installer and retain channel, events and disposal', async () => {
    let loads = 0
    const updater = new FakeUpdater()
    const service = new WorkbenchUpdateService(
      releaseSource(),
      async () => {
        loads++
        return updater as unknown as AppUpdater
      },
      await preferences(),
      options
    )
    expect(loads).toBe(0)
    const first = service.checkForUpdates()
    expect(service.checkForUpdates()).toBe(first)
    expect((await first).phase).toBe('available')
    expect(loads).toBe(1)
    expect(updater.listenerCount('update-available')).toBe(1)
    expect(updater.autoDownload).toBe(false)
    await service.setChannel('canary')
    expect(updater.allowPrerelease).toBe(true)
    expect(loads).toBe(1)
    updater.emit('update-downloaded', { version: '1.1.0' })
    expect(service.getState().phase).toBe('available')
    expect(() => service.restartToUpdate()).toThrow()
    const download = service.downloadUpdate()
    await new Promise<void>((resolve) => setImmediate(resolve))
    updater.emit('update-downloaded', { version: '1.0.0' })
    expect(service.getState().phase).toBe('downloading')
    updater.emit('update-downloaded', { version: '1.1.0' })
    await service.restartToUpdate()
    await service.restartToUpdate()
    expect(updater.quitCalls).toBe(1)
    await service.dispose()
    await download
    expect(updater.listenerCount('update-available')).toBe(0)
  })

  test('failed installer loading can retry and disposal during loading never attaches listeners', async () => {
    let loads = 0
    const updater = new FakeUpdater()
    const service = new WorkbenchUpdateService(
      releaseSource(),
      async () => {
        if (++loads === 1) throw new Error('controlled loader failure')
        return updater as unknown as AppUpdater
      },
      await preferences(),
      options
    )
    await expect(service.checkForUpdates()).rejects.toThrow('controlled loader failure')
    expect((await service.checkForUpdates()).phase).toBe('available')
    expect(loads).toBe(2)
    await service.dispose()

    let release!: (updater: AppUpdater) => void
    let started!: () => void
    const loading = new Promise<AppUpdater>((resolve) => {
      release = resolve
    })
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    const other = new FakeUpdater()
    const disposed = new WorkbenchUpdateService(
      releaseSource(),
      () => {
        started()
        return loading
      },
      await preferences(),
      options
    )
    const check = disposed.checkForUpdates()
    await ready
    await disposed.dispose()
    release(other as unknown as AppUpdater)
    await expect(check).rejects.toThrow('disposed while loading')
    expect(other.listenerCount('update-available')).toBe(0)
  })
})

describe('CloudWorkbenchReleaseSource', () => {
  test('accepts only the current attested unsigned Windows x64 installer', () => {
    const catalog = {
      product: 'workbench' as const,
      channel: 'stable',
      updatePolicy: 'optional' as const,
      artifacts: [
        {
          id: 'metadata',
          softwareProduct: 'workbench' as const,
          artifactRole: 'update-metadata' as const,
          format: 'yml',
          version: '1.1.0',
          channel: 'stable',
          platform: 'win32',
          arch: 'x64',
          fileName: 'latest.yml',
          sha256: 'a'.repeat(64),
          sizeBytes: 10,
          signatureStatus: 'verified' as const,
          attestationVerified: true,
          isCurrent: true,
          downloadPath: '/v1/releases/download/metadata',
        },
        {
          id: 'installer',
          softwareProduct: 'workbench' as const,
          artifactRole: 'installer' as const,
          format: 'exe',
          version: '1.1.0',
          channel: 'stable',
          platform: 'win32',
          arch: 'x64',
          fileName: 'VelarOS-Workbench-1.1.0-win-x64.exe',
          sha256: 'b'.repeat(64),
          sizeBytes: 100,
          signatureStatus: 'unsigned' as const,
          attestationVerified: true,
          isCurrent: true,
          downloadPath: '/v1/releases/download/installer',
        },
      ],
    }

    expect(
      validateWorkbenchReleaseCatalog(catalog, {
        channel: 'stable',
        platform: 'win32',
        arch: 'x64',
      })
    ).toEqual(catalog)

    const zip = {
      ...catalog.artifacts[1],
      id: 'zip',
      artifactRole: 'update-package' as const,
      format: 'zip',
      fileName: 'Workbench-1.1.0-win-x64.zip',
      downloadPath: '/v1/releases/download/zip',
    }
    const withArchive = {
      ...catalog,
      artifacts: [
        ...catalog.artifacts.map((artifact) => ({
          ...artifact,
          signatureStatus: 'unsigned' as const,
        })),
        zip,
      ],
    }
    expect(
      validateWorkbenchReleaseCatalog(withArchive, {
        channel: 'stable',
        platform: 'win32',
        arch: 'x64',
      })
    ).toEqual(withArchive)
    expect(() =>
      validateWorkbenchReleaseCatalog(
        {
          ...withArchive,
          artifacts: [...catalog.artifacts, { ...zip, attestationVerified: false }],
        },
        { channel: 'stable', platform: 'win32', arch: 'x64' }
      )
    ).toThrow('integrity validation')

    for (const installer of [
      { ...catalog.artifacts[1], attestationVerified: false },
      { ...catalog.artifacts[1], isCurrent: false },
      { ...catalog.artifacts[1], artifactRole: 'update-metadata' as const },
      { ...catalog.artifacts[1], signatureStatus: 'forged' as const },
    ]) {
      expect(() =>
        validateWorkbenchReleaseCatalog(
          { ...catalog, artifacts: [catalog.artifacts[0], installer] },
          { channel: 'stable', platform: 'win32', arch: 'x64' }
        )
      ).toThrow('integrity validation')
    }

    const arm64Catalog = {
      ...catalog,
      artifacts: catalog.artifacts.map((artifact) => ({ ...artifact, arch: 'arm64' })),
    }
    expect(() =>
      validateWorkbenchReleaseCatalog(arm64Catalog, {
        channel: 'stable',
        platform: 'win32',
        arch: 'arm64',
      })
    ).toThrow('integrity validation')
  })

  test('rejects unsigned artifacts outside Windows x64', () => {
    const unsignedLinuxCatalog = {
      product: 'workbench',
      channel: 'stable',
      updatePolicy: 'optional',
      artifacts: [
        {
          id: 'metadata',
          softwareProduct: 'workbench',
          artifactRole: 'update-metadata',
          format: 'yml',
          version: '1.1.0',
          channel: 'stable',
          platform: 'linux',
          arch: 'x64',
          fileName: 'latest-linux.yml',
          sha256: 'a'.repeat(64),
          sizeBytes: 10,
          signatureStatus: 'verified',
          attestationVerified: true,
          isCurrent: true,
          downloadPath: '/v1/releases/download/metadata',
        },
        {
          id: 'installer',
          softwareProduct: 'workbench',
          artifactRole: 'installer',
          format: 'appimage',
          version: '1.1.0',
          channel: 'stable',
          platform: 'linux',
          arch: 'x64',
          fileName: 'VelarOS-Workbench-1.1.0-linux-x64.AppImage',
          sha256: 'b'.repeat(64),
          sizeBytes: 100,
          signatureStatus: 'unsigned',
          attestationVerified: true,
          isCurrent: true,
          downloadPath: '/v1/releases/download/installer',
        },
      ],
    }

    expect(() =>
      validateWorkbenchReleaseCatalog(unsignedLinuxCatalog, {
        channel: 'stable',
        platform: 'linux',
        arch: 'x64',
      })
    ).toThrow('integrity validation')
  })

  test('falls back across connection, HTTP, and malformed catalog failures', async () => {
    const requestedUrls: string[] = []
    const healthyUrls: string[] = []
    const endpoints: WorkbenchCloudEndpointProvider = {
      currentBaseUrl: () => 'https://global.velaros.cn/api',
      candidates: async () => [
        'https://global.velaros.cn/api',
        'https://unavailable.example/api',
        'https://invalid.example/api',
        'https://wrong-product.example/api',
        'https://8.152.209.233/api',
      ],
      markHealthy: (baseUrl) => healthyUrls.push(baseUrl),
    }
    const request = (async (input: string | URL | Request) => {
      requestedUrls.push(String(input))
      if (String(input).startsWith('https://global.velaros.cn/')) {
        throw new TypeError('fetch failed')
      }
      if (String(input).startsWith('https://unavailable.example/'))
        return new Response(null, { status: 503 })
      if (String(input).startsWith('https://invalid.example/'))
        return new Response('<html>ICP interstitial</html>', {
          headers: { 'Content-Type': 'text/html' },
        })
      if (String(input).startsWith('https://wrong-product.example/'))
        return Response.json({
          product: 'desktop',
          channel: 'stable',
          updatePolicy: 'optional',
          artifacts: [],
        })
      return Response.json({
        product: 'workbench',
        channel: 'stable',
        updatePolicy: 'optional',
        artifacts: [],
      })
    }) as typeof fetch
    const source = new CloudWorkbenchReleaseSource(endpoints, request)

    const release = await source.getCurrentRelease({
      channel: 'stable',
      platform: 'darwin',
      arch: 'arm64',
    })

    expect(release.baseUrl).toBe('https://8.152.209.233/api')
    expect(requestedUrls).toEqual([
      'https://global.velaros.cn/api/v1/releases/current?product=workbench&channel=stable&platform=darwin&arch=arm64',
      'https://unavailable.example/api/v1/releases/current?product=workbench&channel=stable&platform=darwin&arch=arm64',
      'https://invalid.example/api/v1/releases/current?product=workbench&channel=stable&platform=darwin&arch=arm64',
      'https://wrong-product.example/api/v1/releases/current?product=workbench&channel=stable&platform=darwin&arch=arm64',
      'https://8.152.209.233/api/v1/releases/current?product=workbench&channel=stable&platform=darwin&arch=arm64',
    ])
    expect(healthyUrls).toEqual(['https://8.152.209.233/api'])
  })

  test('downloads only from a trusted candidate and a closed release path', async () => {
    const healthyUrls: string[] = []
    const endpoints: WorkbenchCloudEndpointProvider = {
      currentBaseUrl: () => 'https://8.152.209.233/api',
      candidates: async () => ['https://8.152.209.233/api'],
      markHealthy: (baseUrl) => healthyUrls.push(baseUrl),
    }
    const source = new CloudWorkbenchReleaseSource(
      endpoints,
      (async () => new Response('archive')) as typeof fetch
    )

    await expect(
      source.fetchArtifact({
        baseUrl: 'https://attacker.example/api',
        downloadPath: '/v1/releases/download/package',
      })
    ).rejects.toThrow('base URL is not trusted')
    await expect(
      source.fetchArtifact({
        baseUrl: 'https://8.152.209.233/api',
        downloadPath: '/v1/releases/download/../account',
      })
    ).rejects.toThrow('path is not trusted')

    const response = await source.fetchArtifact({
      baseUrl: 'https://8.152.209.233/api',
      downloadPath: '/v1/releases/download/package-1',
    })
    expect(await response.text()).toBe('archive')
    expect(healthyUrls).toEqual(['https://8.152.209.233/api'])
  })
})

for (const mode of ['active', 'paused', 'completed', 'superseded', 'rollback'] as const) {
  test(`release notification during ${mode} download respects the verification boundary`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'update-replacement-'))
    const directory = join(root, 'downloads')
    const base = await releaseSource().getCurrentRelease({
      channel: 'stable',
      platform: 'darwin',
      arch: 'arm64',
    })
    const old = '1.2.9'
    const latest = '1.2.12'
    const firstNotification =
      mode === 'superseded' ? '1.2.10' : mode === 'rollback' ? '1.2.8' : latest
    let published = old
    let checked = old
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const lookup = Promise.withResolvers<void>()
    const releaseLookup = Promise.withResolvers<void>()
    const partial = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<void>()
    const paused = Promise.withResolvers<void>()
    let body!: ReadableStreamDefaultController<Uint8Array>
    const files: string[] = []
    const installs: string[] = []
    const bytes = Buffer.from('package')
    const source: WorkbenchReleaseSource = {
      openReleaseEvents: async (_channel, signal) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller
              signal.addEventListener('abort', () => controller.close(), { once: true })
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } }
        ),
      getCurrentRelease: async () => {
        const version = published
        if (version === firstNotification) {
          lookup.resolve()
          await releaseLookup.promise
        }
        return {
          ...base,
          catalog: {
            ...base.catalog,
            artifacts: base.catalog.artifacts.map((artifact) => ({
              ...artifact,
              version,
              ...(artifact.format === 'zip'
                ? {
                    fileName: `${version}.zip`,
                    downloadPath: `/v1/releases/download/${version}`,
                    sizeBytes: bytes.length,
                    sha256: createHash('sha256').update(bytes).digest('hex'),
                  }
                : {}),
            })),
          },
        }
      },
      fetchArtifact: async (input, init) => {
        const version = input.downloadPath.split('/').at(-1)!
        files.push(version)
        assert.equal(new Headers(init?.headers).get('range'), null)
        if (version !== old) return new Response(bytes)
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              body = controller
              controller.enqueue(bytes.subarray(0, 1))
              init!.signal!.addEventListener(
                'abort',
                () => controller.error(new Error('aborted')),
                { once: true }
              )
            },
          })
        )
      },
    }
    const updater = Object.assign(new FakeUpdater(), {
      checkForUpdates: async () => {
        checked = published
        updater.emit('update-available', { version: checked, files: [{ url: `${checked}.zip` }] })
        return { isUpdateAvailable: true }
      },
      downloadUpdate: async () => {
        installs.push(checked)
        updater.emit('update-downloaded', { version: checked })
        return []
      },
    })
    const service = new WorkbenchUpdateService(
      source,
      updater as unknown as AppUpdater,
      new WorkbenchUpdatePreferencesStore(root),
      {
        downloadCache: new UpdateDownloadCache(directory),
        currentVersion: '1.0.0',
        platform: 'darwin',
        arch: 'arm64',
        isPackaged: true,
      }
    )
    service.subscribe((state) => {
      if (state.transferredBytes === 1) partial.resolve()
      if (state.phase === 'paused' && state.targetVersion === latest) paused.resolve()
      if (state.phase === 'downloaded') finished.resolve()
    })
    try {
      service.start()
      await service.checkForUpdates()
      const first = service.downloadUpdate()
      await partial.promise
      if (mode === 'paused') {
        await service.pauseDownload()
        await first
      }
      published = firstNotification
      stream.enqueue(new TextEncoder().encode('event: release\ndata: {}\n\n'))
      await lookup.promise
      if (mode === 'completed') {
        body.enqueue(bytes.subarray(1))
        body.close()
        await finished.promise
      }
      if (mode === 'superseded') {
        published = latest
        stream.enqueue(new TextEncoder().encode('event: release\ndata: {}\n\n'))
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      releaseLookup.resolve()
      if (mode === 'rollback') {
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.equal(service.getState().phase, 'downloading')
        body.enqueue(bytes.subarray(1))
        body.close()
      }
      await first
      if (mode === 'paused') {
        await paused.promise
        assert.deepEqual(files, [old])
        assert.deepEqual(await readdir(directory), [])
        await service.downloadUpdate()
      }
      await finished.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.deepEqual(files, mode === 'completed' || mode === 'rollback' ? [old] : [old, latest])
      assert.deepEqual(installs, [mode === 'completed' || mode === 'rollback' ? old : latest])
    } finally {
      releaseLookup.resolve()
      await service.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
}
