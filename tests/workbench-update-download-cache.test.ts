import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { test } from 'bun:test'

import type { WorkbenchReleaseArtifact } from '../src/main/updates/WorkbenchReleaseSource'
import { WorkbenchUpdateDownloadCache } from '../src/main/updates/WorkbenchUpdateDownloadCache'

const body = Buffer.alloc(128 * 1024, 42)
const firstWriteBytes = 32 * 1024
const artifact: WorkbenchReleaseArtifact = {
  id: 'package',
  softwareProduct: 'workbench',
  artifactRole: 'update-package',
  format: 'zip',
  version: '1.0.0',
  channel: 'stable',
  platform: 'win32',
  arch: 'x64',
  fileName: 'update.zip',
  sha256: createHash('sha256').update(body).digest('hex'),
  sizeBytes: body.length,
  signatureStatus: 'verified',
  attestationVerified: true,
  isCurrent: true,
  downloadPath: '/package',
}

for (const mode of ['pause', 'disconnect', 'ignore-range', 'bad-range', 'bad-hash'] as const) {
  void test(`HTTP cache preserves partials and validates ${mode}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'update-resume-'))
    const ranges: Array<string | undefined> = []
    const controller = new AbortController()
    let first = true
    const server = createServer((request, response) => {
      ranges.push(request.headers.range)
      const start = Number(request.headers.range?.match(/bytes=(\d+)-/u)?.[1] ?? 0)
      if (first) {
        first = false
        response.writeHead(200, { 'Content-Length': body.length })
        response.write(body.subarray(0, firstWriteBytes))
        if (mode === 'disconnect') setTimeout(() => response.destroy(), 40)
        return
      }
      if (mode === 'ignore-range') {
        response.writeHead(200)
        response.end(body)
        return
      }
      response.writeHead(206, {
        'Content-Range': `bytes ${mode === 'bad-range' ? start + 1 : start}-${body.length - 1}/${body.length}`,
      })
      response.end(
        mode === 'bad-hash' ? Buffer.alloc(body.length - start, 0) : body.subarray(start)
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const url = `http://127.0.0.1:${address.port}/package`
    try {
      await assert.rejects(
        new WorkbenchUpdateDownloadCache(directory).download(
          artifact,
          (init) => fetch(url, init),
          controller.signal,
          (bytes) => {
            if (bytes > 0 && mode !== 'disconnect') controller.abort()
          }
        )
      )
      const [partial] = await readdir(directory)
      assert.ok(partial?.endsWith('.partial'))
      const prefix = await readFile(join(directory, partial))
      assert.ok(prefix.length > 0 && prefix.length <= firstWriteBytes)
      assert.deepEqual(prefix, body.subarray(0, prefix.length))
      const restarted = new WorkbenchUpdateDownloadCache(directory)
      const operation = restarted.download(
        artifact,
        (init) => fetch(url, init),
        new AbortController().signal,
        () => {}
      )
      if (mode === 'bad-range' || mode === 'bad-hash')
        await assert.rejects(operation, /Content-Range|SHA-256/u)
      else assert.deepEqual(await readFile(await operation), body)
      assert.equal(ranges[1], `bytes=${prefix.length}-`)
    } finally {
      controller.abort()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    }
  })
}

void test('installed version reclaims both package copies and preserves a pending newer update', async () => {
  const root = await mkdtemp(join(tmpdir(), 'installed-update-'))
  const directory = join(root, 'downloads')
  const pendingDirectory = join(root, 'pending')
  const download = (cache: WorkbenchUpdateDownloadCache) =>
    cache.download(
      artifact,
      async () => new Response(body),
      new AbortController().signal,
      () => {}
    )
  const cacheFor = (version: string) =>
    new WorkbenchUpdateDownloadCache(directory, { version, pendingDirectory })
  try {
    await mkdir(pendingDirectory)
    const native = join(pendingDirectory, artifact.fileName)
    const partial = await download(cacheFor('0.1.0'))
    await writeFile(native, body)
    const other = join(pendingDirectory, 'next.zip')
    await writeFile(other, 'next')
    // 空目录响应只等待启动回收，用于模拟离线重启。
    await cacheFor('0.1.0').cleanInstalledArtifacts([])
    assert.deepEqual(await readFile(partial), body)
    assert.deepEqual(await readFile(native), body)
    await cacheFor(artifact.version).cleanInstalledArtifacts([])
    await assert.rejects(readFile(partial), { code: 'ENOENT' })
    await assert.rejects(readFile(native), { code: 'ENOENT' })
    await assert.rejects(readFile(join(directory, 'prepared-package.json')), { code: 'ENOENT' })
    assert.equal(await readFile(other, 'utf8'), 'next')

    // 升级自未写回执的版本；已验证目录仍能识别原来的缓存文件名。
    await download(new WorkbenchUpdateDownloadCache(directory))
    await writeFile(native, body)
    const installed = cacheFor(artifact.version)
    await installed.cleanInstalledArtifacts([{ ...artifact, version: '9.0.0' }])
    assert.deepEqual(await readFile(native), body)
    await installed.cleanInstalledArtifacts([artifact])
    await assert.rejects(readFile(partial), { code: 'ENOENT' })
    await assert.rejects(readFile(native), { code: 'ENOENT' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
