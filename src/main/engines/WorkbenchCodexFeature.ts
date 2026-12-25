import { createHash, randomUUID } from 'node:crypto'
import { constants, createWriteStream } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'

import { PluginLimits } from '@velaros-ai/host-runtime/FeatureArchivePolicy'
import { extractOfficialFeature } from '@velaros-ai/host-runtime/OfficialFeatureArchive'
import { Log } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { writeTextFileAtomically } from '@velaros-ai/velaros/core/utils/FilePersistence'
import { z } from 'zod'

import {
  WorkbenchCodexCustomProvider,
  type WorkbenchCodexFeatureAction,
  type WorkbenchCodexFeatureState,
} from '../../shared/workbenchSettingsWindow'
import { WorkbenchModelCredentialStore } from '../model/WorkbenchModelCredentialStore'
import { workbenchMainText } from '../i18n/workbenchMainMessages'
import { runEngineCommand, type WorkbenchEngineCommand } from './WorkbenchEngineProcess'

const log = Log.tag('WorkbenchCodexFeature')
const registry = 'https://registry.npmjs.org'
const packageMetadata = `${registry}/@openai%2fcodex`
const platform = `${process.platform}-${process.arch}`
const versionSchema = z.string().regex(/^\d+\.\d+\.\d+$/u)
const providerSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => value.trim() === value)
const installedSchema = z.object({ version: versionSchema, generation: z.uuid() })
const customSchema = z.object({
  baseURL: z.string(),
  model: z.string(),
  credential: z.uuid().nullable(),
})
const preferencesSchema = z.object({
  installed: installedSchema.nullable(),
  active: z.boolean(),
  provider: providerSchema.nullable(),
  custom: customSchema.nullable().default(null),
})
type Preferences = z.infer<typeof preferencesSchema>

const defaultPreferences: Preferences = {
  installed: null,
  active: false,
  provider: null,
  custom: null,
}
const platformTriples: Record<string, string> = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-musl',
  'linux-x64': 'x86_64-unknown-linux-musl',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'win32-x64': 'x86_64-pc-windows-msvc',
}

function codexExecutable(directory: string): string {
  return join(
    directory,
    'package',
    'vendor',
    platformTriples[platform]!,
    'bin',
    process.platform === 'win32' ? 'codex.exe' : 'codex'
  )
}

export function readWorkbenchCodexFeatureAction(value: unknown): WorkbenchCodexFeatureAction {
  return z
    .discriminatedUnion('action', [
      z.object({ action: z.literal('install') }),
      z.object({ action: z.literal('remove') }),
      z.object({ action: z.literal('activate'), active: z.boolean() }),
      z.object({ action: z.literal('select-provider'), provider: providerSchema.nullable() }),
      z.object({
        action: z.literal('save-service'),
        baseURL: z.string().trim().min(1).max(2048),
        model: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .regex(/^[^\p{Cc}]+$/u),
        apiKey: z
          .string()
          .trim()
          .max(4096)
          .regex(/^[^\p{Cc}]*$/u)
          .optional(),
      }),
    ])
    .parse(value)
}

export interface WorkbenchCodexSelection {
  executable?: string
  version?: string
  provider: string | null
  custom?: { baseURL: string; model: string; apiKey: string }
}

export class WorkbenchCodexFeature {
  private readonly root: string
  private readonly packages: string
  private readonly preferencesPath: string
  private readonly ready: Promise<void>
  private readonly credentials: WorkbenchModelCredentialStore
  private preferences = defaultPreferences
  private mutation: Promise<unknown> = Promise.resolve()

  public constructor(
    dataRoot: string,
    private readonly request: typeof fetch
  ) {
    this.root = join(dataRoot, 'features', 'codex')
    this.credentials = new WorkbenchModelCredentialStore(this.root)
    this.packages = join(this.root, 'packages')
    this.preferencesPath = join(this.root, 'settings.json')
    this.ready = this.initialize()
    void this.ready.catch((error: unknown) =>
      log.caught('Could not read Codex Feature settings', error)
    )
  }

  public async state(): Promise<WorkbenchCodexFeatureState> {
    await this.ready
    const { installed, active, provider, custom } = this.preferences
    return {
      version: installed?.version ?? null,
      active,
      provider,
      supported: !!platformTriples[platform],
      custom: custom
        ? { baseURL: custom.baseURL, model: custom.model, hasApiKey: !!custom.credential }
        : null,
    }
  }

  public async selection(): Promise<WorkbenchCodexSelection> {
    await this.ready
    const { installed, active, provider, custom } = this.preferences
    const selection: WorkbenchCodexSelection = { provider }
    if (provider === WorkbenchCodexCustomProvider && custom) {
      selection.custom = {
        baseURL: custom.baseURL,
        model: custom.model,
        apiKey: custom.credential ? await this.credentials.getApiKey(custom.credential) : '',
      }
    }
    if (!installed || !active) return selection
    const executable = codexExecutable(join(this.packages, installed.generation))
    await access(executable, process.platform === 'win32' ? constants.R_OK : constants.X_OK).catch(
      () => {
        throw new AppError('UNAVAILABLE', workbenchMainText('engines.codexFeatureUnavailable'))
      }
    )
    return { ...selection, executable, version: installed.version }
  }

  public update(action: WorkbenchCodexFeatureAction): Promise<WorkbenchCodexFeatureState> {
    const operation = this.mutation.then(async () => {
      await this.ready
      const previous = this.preferences
      let next: Preferences
      switch (action.action) {
        case 'install':
          next = { ...previous, installed: await this.install(), active: true }
          break
        case 'remove':
          next = { ...previous, installed: null, active: false }
          break
        case 'activate':
          if (action.active && !previous.installed)
            throw new AppError('UNAVAILABLE', workbenchMainText('engines.codexFeatureUnavailable'))
          next = { ...previous, active: action.active }
          break
        case 'select-provider':
          if (action.provider === WorkbenchCodexCustomProvider && !previous.custom)
            throw new AppError('VALIDATION', workbenchMainText('engines.codexServiceInvalid'))
          next = { ...previous, provider: action.provider }
          break
        case 'save-service': {
          const baseURL = readBaseURL(action.baseURL)
          const credential = action.apiKey
            ? randomUUID()
            : action.apiKey === undefined && baseURL === previous.custom?.baseURL
              ? previous.custom.credential
              : null
          if (action.apiKey && credential)
            await this.credentials.setApiKey(credential, action.apiKey)
          next = {
            ...previous,
            provider: WorkbenchCodexCustomProvider,
            custom: { baseURL, model: action.model, credential },
          }
          break
        }
      }
      const oldKey = previous.custom?.credential
      const newKey = next.custom?.credential
      try {
        await writeTextFileAtomically(this.preferencesPath, JSON.stringify(next, null, 2) + '\n', {
          mode: 0o600,
        })
      } catch (error) {
        if (newKey && newKey !== oldKey) await this.removeKey(newKey)
        throw error
      }
      this.preferences = next
      if (oldKey && oldKey !== newKey) await this.removeKey(oldKey)
      return this.state()
    })
    this.mutation = operation.catch(() => undefined)
    return operation
  }

  private async removeKey(id: string): Promise<void> {
    await this.credentials.setApiKey(id, '').catch((error: unknown) => {
      log.caught('Could not remove a replaced Codex credential', error)
    })
  }

  private async initialize(): Promise<void> {
    const text = await readFile(this.preferencesPath, 'utf8').catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined
        throw error
      }
    )
    if (text !== undefined) this.preferences = preferencesSchema.parse(JSON.parse(text))
    await mkdir(this.packages, { recursive: true, mode: 0o700 })
    // Older generations may still back an in-flight app-server during this launch.
    await Promise.all(
      (await readdir(this.packages)).map(async (entry) => {
        if (
          entry !== this.preferences.installed?.generation &&
          installedSchema.shape.generation.safeParse(entry).success
        )
          await rm(join(this.packages, entry), { recursive: true, force: true })
      })
    )
    await Promise.all(
      (await readdir(this.root))
        .filter((entry) => entry.startsWith('install-'))
        .map((entry) => rm(join(this.root, entry), { recursive: true, force: true }))
    )
  }

  private async install(): Promise<z.infer<typeof installedSchema>> {
    if (!platformTriples[platform])
      throw new AppError('UNAVAILABLE', workbenchMainText('engines.codexFeatureUnavailable'))
    const signal = AbortSignal.timeout(PluginLimits.timeoutMs)
    const latest = z
      .object({ version: versionSchema })
      .parse(await this.metadata(`${packageMetadata}/latest`, signal))
    const installed = this.preferences.installed
    if (installed?.version === latest.version) {
      const executable = codexExecutable(join(this.packages, installed.generation))
      const info = await stat(executable).catch(() => undefined)
      if (info?.isFile() && info.size > 0) return installed
    }
    const version = `${latest.version}-${platform}`
    const tarball = `${registry}/@openai/codex/-/codex-${version}.tgz`
    const release = z
      .object({
        name: z.literal('@openai/codex'),
        version: z.literal(version),
        dist: z.object({
          tarball: z.literal(tarball),
          integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/u),
        }),
      })
      .parse(await this.metadata(`${packageMetadata}/${version}`, signal))

    const stage = await mkdtemp(join(this.root, 'install-'))
    try {
      const response = await this.fetch(tarball, signal)
      if (!response.body)
        throw new AppError('UNAVAILABLE', workbenchMainText('engines.codexFeatureDownload'))
      const archive = join(stage, 'codex.tgz')
      const content = join(stage, 'content')
      const hash = createHash('sha512')
      let size = 0
      await pipeline(
        Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
        new Transform({
          transform(chunk: Buffer, _encoding, done) {
            size += chunk.length
            if (size > PluginLimits.archiveBytes)
              return done(
                new AppError('VALIDATION', workbenchMainText('engines.codexFeatureArchive'))
              )
            hash.update(chunk)
            done(null, chunk)
          },
        }),
        createWriteStream(archive, { flags: 'wx', mode: 0o600 }),
        { signal }
      )
      if (`sha512-${hash.digest('base64')}` !== release.dist.integrity)
        throw new AppError('VALIDATION', workbenchMainText('engines.codexFeatureArchive'))
      await mkdir(content)
      await extractOfficialFeature(archive, content, signal)
      const command: WorkbenchEngineCommand = {
        executable: codexExecutable(content),
        env: process.env,
      }
      const check = await runEngineCommand(command, ['--version'], {
        cwd: stage,
        timeoutMs: 10_000,
        signal,
      })
      if (check.code !== 0 || check.stdout.trim() !== `codex-cli ${latest.version}`)
        throw new AppError('VALIDATION', workbenchMainText('engines.codexFeatureArchive'))
      const generation = randomUUID()
      await rename(content, join(this.packages, generation))
      return { version: latest.version, generation }
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  }

  private async metadata(url: string, signal: AbortSignal): Promise<unknown> {
    return (await this.fetch(url, signal)).json()
  }

  private async fetch(url: string, signal: AbortSignal): Promise<Response> {
    const response = await this.request(url, { signal, redirect: 'error', credentials: 'omit' })
    if (!response.ok)
      throw new AppError('UNAVAILABLE', workbenchMainText('engines.codexFeatureDownload'))
    return response
  }
}

function readBaseURL(value: string): string {
  const url = URL.parse(value)
  const local = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (
    !url ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
  )
    throw new AppError('VALIDATION', workbenchMainText('engines.codexServiceInvalid'))
  return url.toString().replace(/\/+$/u, '')
}
