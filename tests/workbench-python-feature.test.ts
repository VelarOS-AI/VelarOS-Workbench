import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, test } from 'bun:test'
import { c as tar } from 'tar'
import { WorkbenchPythonFeature } from '../src/main/conversation/WorkbenchPythonFeature'
import { isPortableFeaturePath } from '@velaros-ai/host-runtime/FeatureArchivePolicy'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'ade-python-'))
  roots.push(root)
  const target = process.platform + '-' + process.arch
  const version = '1.2.3'
  const file = 'python-' + target + '-' + version + '.tar.gz'
  const archive = join(root, file)
  const binary = join(
    root,
    'resources/python',
    'python-' + target,
    'python',
    process.platform === 'win32' ? 'python.exe' : 'bin/python3'
  )
  await mkdir(dirname(binary), { recursive: true })
  await writeFile(binary, 'fixture', { mode: 0o755 })
  await chmod(binary, 0o755)
  await mkdir(join(root, 'skills/python'), { recursive: true })
  await writeFile(join(root, 'skills/python/SKILL.md'), '# Python')
  await writeFile(
    join(root, 'plugin.json'),
    JSON.stringify({
      schemaVersion: 1,
      version,
      id: 'python',
      runtime: 'python',
      skills: ['skills/python'],
      permissions: [],
    })
  )
  await tar({ file: archive, cwd: root, gzip: true }, ['resources', 'skills', 'plugin.json'])
  const body = await readFile(archive)
  const sha256 = createHash('sha256').update(body).digest('hex')
  const manifest = {
    plugins: { python: { version, platforms: { [target]: { file, size: body.length, sha256 } } } },
  }
  await writeFile(join(root, 'manifest-' + target + '.json'), JSON.stringify(manifest))
  const cloud = {
    currentBaseUrl: () => 'https://example.test',
    candidates: async () => ['https://example.test'],
    markHealthy: () => {},
  }
  const open = (offline = true, request: typeof fetch = fetch) =>
    new WorkbenchPythonFeature(root, offline ? root : undefined, cloud, request)
  return { root, open, archive, body, version, manifest }
}

test('ADE Pro validates its interpreter before advertising Python or reusing a core update', async () => {
  const { open, version, root } = await fixture()
  const service = open()
  assert.deepEqual(await service.state(), { version })
  const executable = (await service.selection())?.executable
  assert.ok(executable)
  await rm(executable)
  assert.equal((await service.selection())?.executable, undefined)
  assert.equal((await service.state()).version, null)
  assert.equal(await service.hasPreparedData(), false)
  assert.deepEqual(await Promise.all([service.install(), service.install()]), [
    { version },
    { version },
  ])
  const active = await service.selection()
  assert.ok(active)
  assert.equal(active.revoked.aborted, false)
  const repaired = (await service.selection())?.executable
  assert.ok(repaired && repaired !== executable)
  assert.equal(await service.hasPreparedData(), true)
  await writeFile(join(root, 'features/python/active.json'), '{broken')
  assert.equal((await service.selection())?.executable, undefined)
  assert.equal(await service.hasPreparedData(), false)
  assert.deepEqual(await service.install(), { version })
  assert.equal(active.revoked.aborted, true)
  const replacement = await service.selection()
  assert.ok(replacement)
  assert.notEqual(replacement.generation, active.generation)
  assert.equal(replacement.revoked.aborted, false)
  await service.remove()
  assert.equal(replacement.revoked.aborted, true)
  assert.equal(await service.selection(), undefined)
  assert.equal(await readFile(repaired, 'utf8'), 'fixture')
  const restart = open()
  assert.equal((await restart.selection())?.executable, undefined)
  assert.equal(await restart.hasPreparedData(), true)
})

test('a complete update repairs a broken pointer, while a core launch leaves it recoverable', async () => {
  const { open, root, version } = await fixture()
  assert.equal((await open().state()).version, version)
  await writeFile(join(root, 'features/python/active.json'), '{')
  const core = open(false)
  assert.equal((await core.selection())?.executable, undefined)
  assert.equal(await core.hasPreparedData(), false)
  const complete = open()
  assert.equal((await complete.state()).version, version)
  assert.equal(await complete.hasPreparedData(), true)
})

test('invalid offline bytes never publish a generation and a successful retry completes preparation', async () => {
  const { open, archive, body, version } = await fixture()
  await rm(archive)
  const service = open()
  assert.equal(await service.hasPreparedData(), false)
  assert.equal((await service.selection())?.executable, undefined)
  await assert.rejects(service.install(), /ENOENT/)
  await writeFile(archive, 'broken')
  await assert.rejects(service.install(), /integrity/)
  await writeFile(archive, body)
  assert.deepEqual(await service.install(), { version })
  assert.equal(await service.hasPreparedData(), true)
})

test('Lite only downloads on explicit install and ignores unsupported platforms in the catalog', async () => {
  const { open, manifest, body, version } = await fixture()
  let requests = 0
  Object.assign(manifest.plugins.python.platforms, { 'other-platform': {} })
  const service = open(false, async (input) => {
    requests++
    return String(input).endsWith('.json') ? Response.json(manifest) : new Response(body)
  })
  assert.equal((await service.selection())?.executable, undefined)
  assert.equal(requests, 0)
  assert.deepEqual(await service.install(), { version })
  assert.equal(requests, 2)
  assert.ok((await service.selection())?.executable)
})

test('portable archive entries reject Windows device aliases and control characters on all hosts', () => {
  for (const path of ['a/conout$.txt', 'a/CONIN$', 'a/com1 .log', 'a/../b', 'a/b\u0085'])
    assert.equal(isPortableFeaturePath(path), false)
  assert.equal(isPortableFeaturePath('skills/python/SKILL.md'), true)
})
