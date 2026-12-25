import { EventEmitter } from 'node:events'
import type { AppUpdater } from 'electron-updater'
import { WorkbenchUpdateService } from '../src/main/updates/WorkbenchUpdateService'
import { WorkbenchUpdatePreferencesStore } from '../src/main/updates/WorkbenchUpdatePreferencesStore'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'bun:test'
import { AppError } from '@velaros-ai/velaros/core/error'
import { selectWorkbenchCoreUpdate } from '../src/main/updates/WorkbenchCoreUpdate'
import { UpdateDownloadCache } from '@velaros-ai/host-runtime/UpdateDownloadCache'
import { WorkbenchReleaseFeedServer } from '../src/main/updates/WorkbenchReleaseFeedServer'
import type { WorkbenchReleaseArtifact } from '../src/main/updates/WorkbenchReleaseSource'

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const local = Buffer.from('existing')
const archive = Buffer.concat([Buffer.from('head'), local, Buffer.from('tail')])
const entry = {
  path: 'Contents/Frameworks/Electron',
  start: 4,
  size: local.length,
  sourceSize: local.length,
  method: 0,
  blocks: [hash(local)],
}
const version = '1.2.3'
const sha512 = createHash('sha512').update(archive).digest('base64')
const full: WorkbenchReleaseArtifact = {
  id: 'full',
  softwareProduct: 'workbench',
  platform: 'darwin',
  arch: 'arm64',
  channel: 'stable',
  format: 'zip',
  artifactRole: 'update-package',
  version,
  fileName: 'Work.zip',
  sha256: hash(archive),
  isCurrent: true,
  attestationVerified: true,
  signatureStatus: 'verified',
  sizeBytes: 100,
  downloadPath: '/full',
}
const core = {
  ...full,
  id: 'core',
  fileName: 'Work-core.zip',
  sizeBytes: archive.length,
  downloadPath: '/core',
}
const metadata = {
  version,
  size: 100,
  path: full.fileName,
  sha512,
  files: [{ url: full.fileName, sha512, size: 100 }],
  velarosCore: { url: core.fileName, sha512, size: archive.length },
  velarosCoreReuse: { version: 2, entries: [entry] },
}

test('only pair an admitted ADE core with its matching complete release', () => {
  for (const changed of [
    { arch: 'x64' },
    { isCurrent: false },
    { attestationVerified: false },
    { version: '2.0.0' },
    { channel: 'beta' },
    { sizeBytes: 5 },
  ])
    assert.equal(selectWorkbenchCoreUpdate(metadata, [core, { ...full, ...changed }]), undefined)
  assert.equal(selectWorkbenchCoreUpdate(metadata, [core]), undefined)
  const selected = selectWorkbenchCoreUpdate(metadata, [core, full])
  assert.ok(selected)
  const result = JSON.parse(selected.bytes.toString())
  assert.deepEqual(result.files, [metadata.velarosCore])
  assert.equal(result.size, archive.length)
  assert.equal(result.path, core.fileName)
  assert.equal(result.velarosCoreReuse, undefined)
  assert.deepEqual(selected.entries, [entry])
  const invalid = { ...metadata, velarosCoreReuse: { version: 2, entries: [entry, entry] } }
  assert.deepEqual(selectWorkbenchCoreUpdate(invalid, [full, core])?.entries, [])
})

test('ADE core recipe requests only missing ranges and verifies the assembled cache', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ade-core-'))
  try {
    const app = join(root, 'ADE.app')
    await mkdir(dirname(join(app, entry.path)), { recursive: true })
    await writeFile(join(app, entry.path), local)
    const cache = new UpdateDownloadCache(join(root, 'cache'), {
      version: '1.0.0',
      reusableApp: app,
      pendingDirectory: join(root, 'pending'),
    })
    const ranges: string[] = []
    const path = await cache.download(
      core,
      async (init) => {
        const range = new Headers(init.headers).get('Range')
        assert.ok(range)
        ranges.push(range)
        const [start, end] = range.slice(6).split('-').map(Number)
        return new Response(archive.subarray(start, end + 1), {
          status: 206,
          headers: { 'Content-Range': 'bytes ' + start + '-' + end + '/' + archive.length },
        })
      },
      new AbortController().signal,
      () => {},
      selectWorkbenchCoreUpdate(metadata, [full, core])?.entries
    )
    assert.deepEqual(ranges, ['bytes=0-3', 'bytes=12-15'])
    assert.deepEqual(await readFile(path), archive)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('metadata HEAD and GET return the same length after switching to the core', async () => {
  const bytes = Buffer.from(JSON.stringify(metadata))
  const yml: WorkbenchReleaseArtifact = {
    ...full,
    format: 'yml',
    artifactRole: 'update-metadata',
    fileName: 'latest-mac.yml',
    sizeBytes: bytes.length,
    sha256: hash(bytes),
  }
  const release = {
    baseUrl: 'https://example.test',
    catalog: {
      product: 'workbench',
      channel: 'stable',
      updatePolicy: 'optional',
      artifacts: [yml, full, core],
    },
  } as const
  const feed = new WorkbenchReleaseFeedServer(
    { getCurrentRelease: async () => release, fetchArtifact: async () => new Response(bytes) },
    release,
    undefined,
    async (buffer) =>
      selectWorkbenchCoreUpdate(JSON.parse(buffer.toString()), release.catalog.artifacts)!.bytes
  )
  try {
    const url = (await feed.listen()) + 'latest-mac.yml'
    const head = await fetch(url, { method: 'HEAD' })
    const get = await fetch(url)
    assert.equal(head.status, 200)
    assert.equal(get.status, 200)
    assert.equal(head.headers.get('content-length'), get.headers.get('content-length'))
    assert.equal((await get.json()).path, core.fileName)
  } finally {
    await feed.close()
  }
})

test('cache preserves policy errors and does not retry a bad full download as a failed assembly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ade-update-error-'))
  try {
    const cache = new UpdateDownloadCache(join(root, 'cache'), {
      version: '1.0.0',
      reusableApp: root,
      pendingDirectory: join(root, 'pending'),
    })
    const signal = new AbortController().signal
    const policy = new AppError('SECURITY', 'untrusted source')
    await assert.rejects(
      cache.download(
        core,
        async () => {
          throw policy
        },
        signal,
        () => {}
      ),
      (error) => error === policy
    )
    let requests = 0
    await assert.rejects(
      cache.download(
        core,
        async () => {
          requests++
          return new Response(Buffer.alloc(archive.length))
        },
        signal,
        () => {},
        selectWorkbenchCoreUpdate(metadata, [full, core])?.entries
      ),
      /SHA-256/
    )
    assert.equal(requests, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

for (const loss of ['before-download', 'after-cache', 'before-restart'] as const) {
  test(`ADE falls back to the verified complete archive on seed loss ${loss}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-core-switch-'))
    const complete = Buffer.alloc(100, 5)
    const completeHash = createHash('sha512').update(complete).digest('base64')
    const bytes = Buffer.from(
      JSON.stringify({
        ...metadata,
        sha512: completeHash,
        files: [{ ...metadata.files[0], sha512: completeHash }],
      })
    )
    const artifact = (item: WorkbenchReleaseArtifact) => ({
      ...item,
      downloadPath: '/v1/releases/download/' + item.id,
    })
    const yml = artifact({
      ...full,
      id: 'metadata',
      format: 'yml',
      artifactRole: 'update-metadata',
      fileName: 'latest-mac.yml',
      sizeBytes: bytes.length,
      sha256: hash(bytes),
    })
    const artifacts = [yml, artifact({ ...full, sha256: hash(complete) }), artifact(core)]
    const downloaded: string[] = []
    const installed: string[] = []
    let prepared = true
    let url = ''
    let info: typeof metadata
    const updater = Object.assign(new EventEmitter(), {
      autoInstallOnAppQuit: true,
      setFeedURL(input: { url: string }) {
        url = input.url
      },
      async checkForUpdates() {
        const response = await fetch(url + yml.fileName)
        assert.equal(response.status, 200)
        info = (await response.json()) as typeof metadata
        this.emit('update-available', info)
        return { isUpdateAvailable: true }
      },
      async downloadUpdate() {
        const body = await fetch(url + info.path)
        assert.equal(
          createHash('sha512')
            .update(Buffer.from(await body.arrayBuffer()))
            .digest('base64'),
          info.sha512
        )
        downloaded.push(info.path)
        this.emit('update-downloaded', info)
        return [info.path]
      },
      quitAndInstall() {
        installed.push(info.path)
      },
    })
    const preferences = new WorkbenchUpdatePreferencesStore(root)
    preferences.setAutomaticDownloads(false)
    const service = new WorkbenchUpdateService(
      {
        async getCurrentRelease() {
          return {
            baseUrl: 'https://updates.test',
            catalog: {
              product: 'workbench',
              channel: 'stable',
              updatePolicy: 'optional',
              artifacts,
            },
          }
        },
        async fetchArtifact({ downloadPath }) {
          if (downloadPath === yml.downloadPath) return new Response(bytes)
          if (downloadPath.endsWith('/core')) {
            if (loss === 'after-cache') prepared = false
            return new Response(archive)
          }
          return new Response(complete)
        },
      },
      updater as unknown as AppUpdater,
      preferences,
      {
        currentVersion: '1.0.0',
        platform: 'darwin',
        arch: 'arm64',
        isPackaged: true,
        downloadCache: new UpdateDownloadCache(join(root, 'downloads')),
        canUseCoreUpdate: async () => prepared,
      }
    )
    try {
      assert.equal((await service.checkForUpdates()).phase, 'available')
      assert.equal(updater.autoInstallOnAppQuit, false)
      if (loss === 'before-download') prepared = false
      assert.equal((await service.downloadUpdate()).phase, 'downloaded')
      if (loss === 'before-restart') {
        prepared = false
        await service.restartToUpdate()
        assert.deepEqual(installed, [])
      }
      assert.deepEqual(
        downloaded,
        loss === 'before-restart' ? [core.fileName, full.fileName] : [full.fileName]
      )
      await service.restartToUpdate()
      assert.deepEqual(installed, [full.fileName])
    } finally {
      await service.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
}
