import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises'
import { basename, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

import { Log } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { writeTextFileAtomically } from '@velaros-ai/velaros/core/utils/FilePersistence'
import { z } from 'zod'

import { PluginLimits } from '@velaros-ai/host-runtime/FeatureArchivePolicy'
import { extractOfficialFeature } from '@velaros-ai/host-runtime/OfficialFeatureArchive'

import type { WorkbenchPythonFeatureState } from '../../shared/workbenchSettingsWindow'
import type { WorkbenchCloudEndpointProvider } from '../updates/WorkbenchCloudEndpointResolver'

const log = Log.tag('WorkbenchPythonFeature')
const target = `${process.platform}-${process.arch}`
const Version = z.string().regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u)
const Artifact = z.object({
  file: z.string(),
  size: z.number().int().positive().max(PluginLimits.archiveBytes),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
})
const Release = z.object({
  version: Version,
  platforms: z.record(z.string(), z.unknown()),
})
const Catalog = z.object({ plugins: z.object({ python: Release }) })
const Pointer = z.strictObject({
  generation: z.string().uuid(),
  version: Version,
})
const Manifest = z.object({
  schemaVersion: z.literal(1),
  id: z.literal('python'),
  runtime: z.literal('python'),
  version: Version,
  skills: z.tuple([z.literal('skills/python')]),
  permissions: z.tuple([]),
})

function executable(directory: string): string {
  return join(
    directory,
    'resources',
    'python',
    `python-${target}`,
    'python',
    process.platform === 'win32' ? 'python.exe' : 'bin/python3'
  )
}

async function verifyInstallation(directory: string, version: string): Promise<string> {
  if (!(await lstat(directory)).isDirectory())
    throw new AppError('VALIDATION', 'Invalid Python Feature directory.')
  const manifest = Manifest.parse(
    JSON.parse(await readFile(join(directory, 'plugin.json'), 'utf8'))
  )
  if (manifest.version !== version)
    throw new AppError('VALIDATION', 'Python Feature version does not match the catalog.')
  if (!(await stat(join(directory, manifest.skills[0], 'SKILL.md'))).isFile())
    throw new AppError('VALIDATION', 'Invalid Python Feature instructions.')
  const path = executable(directory)
  const info = await stat(path)
  if (
    !info.isFile() ||
    !info.size ||
    (await realpath(path)) !== executable(await realpath(directory))
  )
    throw new AppError('VALIDATION', 'Invalid Python executable.')
  await access(path, process.platform === 'win32' ? constants.R_OK : constants.X_OK)
  return path
}

function readRelease(value: unknown) {
  const { version, platforms } = Catalog.parse(value).plugins.python
  const artifact = Artifact.safeParse(platforms[target])
  if (!artifact.success || artifact.data.file !== `python-${target}-${version}.tar.gz`)
    throw new AppError('UNAVAILABLE', 'The Python Feature is unavailable for this platform.')
  return { ...artifact.data, version }
}

function trustedFeatureRedirect(location: string): boolean {
  const url = URL.parse(location)
  return Boolean(
    url &&
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      /(?:^|\.)(?:github\.com|githubusercontent\.com)$/u.test(url.hostname)
  )
}

/** Committed generations stay on disk until next launch so active Python processes keep their environment. */
export class WorkbenchPythonFeature {
  readonly #root: string
  readonly #pointer: string
  readonly #packages: string
  readonly #marker: string
  readonly #ready: Promise<void>
  #active = new AbortController()
  #mutation: Promise<unknown> = Promise.resolve()

  public constructor(
    dataRoot: string,
    private readonly offline: string | undefined,
    private readonly cloud: WorkbenchCloudEndpointProvider,
    private readonly request: typeof fetch
  ) {
    this.#root = join(dataRoot, 'features', 'python')
    this.#marker = join(this.#root, 'initial-media-handled')
    this.#pointer = join(this.#root, 'active.json')
    this.#packages = join(this.#root, 'packages')
    this.#ready = this.#initialize().catch((error: unknown) => {
      log.caught('Could not prepare the Python Feature', error)
    })
  }

  async #mediaHandled(): Promise<boolean> {
    try {
      return (await readFile(this.#marker, 'utf8')) === '1\n'
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }

  /** 没有指针表示未安装，损坏的指针不能让更新器丢掉完整介质。 */
  async #current() {
    try {
      const pointer = await this.#readPointer()
      if (!pointer)
        return { generation: undefined, version: null, executable: undefined, valid: true }
      const path = await verifyInstallation(
        join(this.#packages, pointer.generation),
        pointer.version
      )
      return { ...pointer, executable: path, valid: true }
    } catch (error) {
      log.caught('The installed Python Feature is unavailable', error)
      return { generation: undefined, version: null, executable: undefined, valid: false }
    }
  }

  public async hasPreparedData(): Promise<boolean> {
    await this.#ready
    try {
      return (await this.#mediaHandled()) && (await this.#current()).valid
    } catch (error) {
      log.caught('Could not verify Python media preparation', error)
      return false
    }
  }

  public async state(): Promise<WorkbenchPythonFeatureState> {
    await this.#ready
    return { version: (await this.#current()).version }
  }

  public async selection() {
    await this.#ready
    const revoked = this.#active.signal
    const installed = await this.#current()
    if (!installed.executable || !installed.generation || revoked.aborted) return undefined
    return {
      name: 'python',
      generation: installed.generation,
      executable: installed.executable,
      revoked,
    }
  }

  #invalidate(): void {
    const previous = this.#active
    this.#active = new AbortController()
    previous.abort(new AppError('UNAVAILABLE', 'Python Feature is unavailable for this session'))
  }

  public install(): Promise<WorkbenchPythonFeatureState> {
    return this.#serialize(async () => {
      const installed = await this.#current()
      if (installed.version) return { version: installed.version }
      const signal = AbortSignal.timeout(PluginLimits.timeoutMs)
      const result = this.offline
        ? await this.#installOffline(this.offline, signal)
        : await this.#installOnline(signal)
      await writeTextFileAtomically(this.#marker, '1\n')
      return result
    })
  }

  public remove(): Promise<WorkbenchPythonFeatureState> {
    return this.#serialize(async () => {
      await writeTextFileAtomically(this.#marker, '1\n')
      await rm(this.#pointer, { force: true })
      this.#invalidate()
      return { version: null }
    })
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#mutation.then(() => this.#ready).then(operation)
    this.#mutation = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  async #readPointer(): Promise<z.infer<typeof Pointer> | undefined> {
    const bytes = await readFile(this.#pointer, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    return bytes === undefined ? undefined : Pointer.parse(JSON.parse(bytes))
  }

  async #initialize(): Promise<void> {
    await mkdir(this.#packages, { recursive: true, mode: 0o700 })
    const installed = await this.#current()
    // 指针损坏时无法确定旧代次归属，修复成功后再于下一次启动回收。
    if (installed.valid) {
      for (const entry of await readdir(this.#packages)) {
        if (entry !== installed.generation && Pointer.shape.generation.safeParse(entry).success)
          await rm(join(this.#packages, entry), { recursive: true, force: true })
      }
    }
    for (const entry of await readdir(this.#root)) {
      if (entry.startsWith('install-'))
        await rm(join(this.#root, entry), { recursive: true, force: true })
    }
    const handled = await this.#mediaHandled()
    if (this.offline && (!installed.valid || (!handled && !installed.version)))
      await this.#installOffline(this.offline, AbortSignal.timeout(PluginLimits.timeoutMs))
    if (!handled) await writeTextFileAtomically(this.#marker, '1\n')
  }

  async #installOffline(directory: string, signal: AbortSignal) {
    const release = readRelease(
      JSON.parse(await readFile(join(directory, `manifest-${target}.json`), 'utf8'))
    )
    return this.#commit(
      release,
      () => createReadStream(join(directory, release.file), { signal }),
      signal
    )
  }

  async #installOnline(signal: AbortSignal) {
    let lastError: unknown
    for (const baseUrl of await this.cloud.candidates()) {
      try {
        const manifest = await this.request(`${baseUrl}/v1/plugins/manifest.json`, {
          signal,
          redirect: 'error',
          credentials: 'omit',
        })
        if (!manifest.ok) throw new AppError('UNAVAILABLE', 'Could not load the Feature catalog.')
        const release = readRelease(await manifest.json())
        let response = await this.request(`${baseUrl}/v1/plugins/${release.file}`, {
          signal,
          redirect: 'manual',
          credentials: 'omit',
        })
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location') ?? ''
          await response.body?.cancel()
          if (!trustedFeatureRedirect(location))
            throw new AppError('SECURITY', 'Untrusted Python Feature download redirect.')
          response = await this.request(location, {
            signal,
            redirect: 'error',
            credentials: 'omit',
          })
        }
        if (!response.ok || !response.body)
          throw new AppError('UNAVAILABLE', 'Could not download the Python Feature.')
        const result = await this.#commit(
          release,
          () => Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>),
          signal
        )
        this.cloud.markHealthy(baseUrl)
        return result
      } catch (error) {
        signal.throwIfAborted()
        lastError = error
      }
    }
    throw AppError.from(lastError, 'UNAVAILABLE')
  }

  async #commit(
    release: ReturnType<typeof readRelease>,
    openInput: () => Readable,
    signal: AbortSignal
  ): Promise<WorkbenchPythonFeatureState> {
    const stage = await mkdtemp(join(this.#root, 'install-'))
    const archive = join(stage, basename(release.file))
    const content = join(stage, 'content')
    try {
      const hash = createHash('sha256')
      let size = 0
      await pipeline(
        openInput(),
        new Transform({
          transform(chunk: Buffer, _encoding, done) {
            size += chunk.length
            if (size > release.size)
              return done(new AppError('SECURITY', 'Python archive is too large.'))
            hash.update(chunk)
            done(null, chunk)
          },
        }),
        createWriteStream(archive, { flags: 'wx', mode: 0o600 }),
        { signal }
      )
      if (size !== release.size || hash.digest('hex') !== release.sha256)
        throw new AppError('SECURITY', 'Python Feature archive failed integrity verification.')
      await mkdir(content)
      await extractOfficialFeature(archive, content, signal)
      await verifyInstallation(content, release.version)
      signal.throwIfAborted()
      const generation = randomUUID()
      await rename(content, join(this.#packages, generation))
      await writeTextFileAtomically(
        this.#pointer,
        JSON.stringify({ generation, version: release.version })
      )
      this.#invalidate()
      return { version: release.version }
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  }
}
