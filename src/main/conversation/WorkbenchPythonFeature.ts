import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

import { Log } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { writeTextFileAtomically } from '@velaros-ai/velaros/core/utils/FilePersistence'
import { t as inspect, x as extract } from 'tar'
import { z } from 'zod'

import type { WorkbenchPythonFeatureState } from '../../shared/workbenchSettingsWindow'
import type { WorkbenchCloudEndpointProvider } from '../updates/WorkbenchCloudEndpointResolver'

const log = Log.tag('WorkbenchPythonFeature')
const target = `${process.platform}-${process.arch}`
const limits = { archive: 512 * 1024 ** 2, expanded: 2 * 1024 ** 3, entries: 100_000 }
const Version = z.string().regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u)
const Release = z.object({
  version: Version,
  platforms: z.record(
    z.string(),
    z.object({
      file: z.string(),
      size: z.number().int().positive().max(limits.archive),
      sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    })
  ),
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

async function verifyExecutable(directory: string): Promise<string> {
  const path = executable(directory)
  if (!(await stat(path)).isFile()) throw new AppError('VALIDATION', 'Invalid Python executable.')
  await access(path, process.platform === 'win32' ? constants.R_OK : constants.X_OK)
  return path
}

function readRelease(value: unknown) {
  const { version, platforms } = Catalog.parse(value).plugins.python
  const artifact = platforms[target]
  if (!artifact || artifact.file !== `python-${target}-${version}.tar.gz`)
    throw new AppError('UNAVAILABLE', 'The Python Feature is unavailable for this platform.')
  return { ...artifact, version }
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

async function extractOfficialFeature(archive: string, directory: string, signal: AbortSignal) {
  let bytes = 0
  const entries = new Set<string>()
  let invalid = false
  await inspect({
    file: archive,
    strict: true,
    onReadEntry(entry) {
      const name = entry.path.replace(/^\.\//u, '').replace(/\/$/u, '')
      const key = name.normalize('NFC').toLowerCase()
      bytes += entry.size
      if (
        bytes > limits.expanded ||
        entries.size >= limits.entries ||
        !['File', 'Directory'].includes(entry.type) ||
        entries.has(key) ||
        name
          .split('/')
          .some(
            (part) =>
              !part ||
              part === '.' ||
              part === '..' ||
              /[\\:<>"|?*\u0000-\u001f]|[. ]$/u.test(part) ||
              /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part)
          )
      )
        invalid = true
      if (!invalid) entries.add(key)
    },
  })
  signal.throwIfAborted()
  if (invalid) throw new AppError('VALIDATION', 'Unsafe Python Feature archive.')
  await extract({
    file: archive,
    cwd: directory,
    strict: true,
    noChmod: false,
    preservePaths: false,
  })
}

/** Committed generations stay on disk until next launch so active Python processes keep their environment. */
export class WorkbenchPythonFeature {
  readonly #root: string
  readonly #pointer: string
  readonly #packages: string
  readonly #ready: Promise<void>
  #mutation: Promise<unknown> = Promise.resolve()

  public constructor(
    dataRoot: string,
    private readonly offline: string | undefined,
    private readonly cloud: WorkbenchCloudEndpointProvider,
    private readonly request: typeof fetch
  ) {
    this.#root = join(dataRoot, 'features', 'python')
    this.#pointer = join(this.#root, 'active.json')
    this.#packages = join(this.#root, 'packages')
    this.#ready = this.#initialize().catch((error: unknown) => {
      log.caught('Could not prepare the Python Feature', error)
    })
  }

  public async hasPreparedData(): Promise<boolean> {
    await this.#ready
    try {
      await access(join(this.#root, 'initial-media-handled'))
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }

  public async state(): Promise<WorkbenchPythonFeatureState> {
    await this.#ready
    return { version: (await this.#readPointer())?.version ?? null }
  }

  public async resolve(): Promise<string | undefined> {
    await this.#ready
    const installed = await this.#readPointer()
    if (!installed) return
    return verifyExecutable(join(this.#packages, installed.generation)).catch((error: unknown) => {
      log.caught('The installed Python Feature is unavailable', error)
      return undefined
    })
  }

  public install(): Promise<WorkbenchPythonFeatureState> {
    return this.#serialize(async () => {
      const installed = await this.#readPointer()
      if (installed) return { version: installed.version }
      const signal = AbortSignal.timeout(300_000)
      if (this.offline) return this.#installOffline(this.offline, signal)
      return this.#installOnline(signal)
    })
  }

  public remove(): Promise<WorkbenchPythonFeatureState> {
    return this.#serialize(async () => {
      await rm(this.#pointer, { force: true })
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
    const installed = await this.#readPointer()
    for (const entry of await readdir(this.#packages)) {
      if (entry !== installed?.generation && z.string().uuid().safeParse(entry).success)
        await rm(join(this.#packages, entry), { recursive: true, force: true })
    }
    for (const entry of await readdir(this.#root)) {
      if (entry.startsWith('install-'))
        await rm(join(this.#root, entry), { recursive: true, force: true })
    }
    const marker = join(this.#root, 'initial-media-handled')
    try {
      await access(marker)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (this.offline && !installed)
      await this.#installOffline(this.offline, AbortSignal.timeout(300_000))
    await writeTextFileAtomically(marker, '1\n')
  }

  async #installOffline(directory: string, signal: AbortSignal) {
    const release = readRelease(
      JSON.parse(await readFile(join(directory, `manifest-${target}.json`), 'utf8'))
    )
    return this.#commit(
      release,
      createReadStream(join(directory, release.file), { signal }),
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
          Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>),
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
    input: Readable,
    signal: AbortSignal
  ): Promise<WorkbenchPythonFeatureState> {
    const stage = await mkdtemp(join(this.#root, 'install-'))
    const archive = join(stage, basename(release.file))
    const content = join(stage, 'content')
    try {
      const hash = createHash('sha256')
      let size = 0
      await pipeline(
        input,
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
      const manifest = Manifest.parse(
        JSON.parse(await readFile(join(content, 'plugin.json'), 'utf8'))
      )
      if (manifest.version !== release.version)
        throw new AppError('VALIDATION', 'Python Feature version does not match the catalog.')
      await access(join(content, manifest.skills[0], 'SKILL.md'))
      await verifyExecutable(content)
      signal.throwIfAborted()
      const generation = randomUUID()
      await rename(content, join(this.#packages, generation))
      await writeTextFileAtomically(
        this.#pointer,
        JSON.stringify({ generation, version: manifest.version })
      )
      return { version: manifest.version }
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  }
}
