import { CancellationError, CancellationToken } from 'builder-util-runtime'
import type { AppUpdater, ProgressInfo, UpdateDownloadedEvent, UpdateInfo } from 'electron-updater'

import { JSON_SCHEMA, load } from 'js-yaml'
import { gt, prerelease, valid } from 'semver'

import { Log } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { TimerScope } from '@velaros-ai/velaros/core/utils/TimerScope'

import type {
  WorkbenchUpdateChannel,
  WorkbenchUpdatePreparationProgress,
  WorkbenchUpdateState,
} from '../../shared/workbenchUpdate'

import { selectWorkbenchCoreUpdate } from './CoreUpdateReuse'
import { WorkbenchReleaseFeedServer } from './WorkbenchReleaseFeedServer'
import type {
  ResolvedWorkbenchReleaseCatalog,
  WorkbenchReleaseArtifact,
  WorkbenchReleaseSource,
} from './WorkbenchReleaseSource'
import { validateWorkbenchReleaseCatalog } from './WorkbenchReleaseSource'
import type { WorkbenchUpdateDownloadCache } from './WorkbenchUpdateDownloadCache'
import { ReleaseUpdateEvents } from './ReleaseUpdateEvents'
import type { WorkbenchUpdatePreferencesStore } from './WorkbenchUpdatePreferencesStore'

interface WorkbenchUpdateServiceOptions {
  readonly currentVersion: string
  readonly isPackaged: boolean
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly downloadCache?: WorkbenchUpdateDownloadCache
  readonly canUseCoreUpdate?: () => Promise<boolean>
  readonly isWifi?: () => Promise<boolean>
}

interface WorkbenchUpdateInstaller extends AppUpdater {
  cancelPreparedUpdate?(): Promise<void>
  subscribePreparationProgress?(
    listener: (progress: WorkbenchUpdatePreparationProgress) => void
  ): () => void
}

type WorkbenchUpdateListener = (state: WorkbenchUpdateState) => void

const DownloadRetryLimit = 3
const DownloadRetryDelayMs = 1000

function expectedFiles(platform: NodeJS.Platform): Nullable<{
  readonly metadata: string
  readonly packageFormat: string
}> {
  if (platform === 'darwin') return { metadata: 'latest-mac.yml', packageFormat: 'zip' }
  if (platform === 'win32') return { metadata: 'latest.yml', packageFormat: 'exe' }
  if (platform === 'linux') return { metadata: 'latest-linux.yml', packageFormat: 'appimage' }
  return null
}

export class WorkbenchUpdateService {
  readonly #log = Log.tag('WorkbenchUpdate')
  readonly #listeners = new Set<WorkbenchUpdateListener>()
  readonly #currentVersion: string
  readonly #isPackaged: boolean
  readonly #platform: NodeJS.Platform
  readonly #arch: string
  #state: WorkbenchUpdateState
  #feed: Nullable<WorkbenchReleaseFeedServer> = null
  #checkPromise: Nullable<Promise<WorkbenchUpdateState>> = null
  #cancelPromise?: Promise<WorkbenchUpdateState>
  #channelChangeTail: Promise<void> = Promise.resolve()
  #reuse?: ReturnType<typeof selectWorkbenchCoreUpdate>
  #downloadPromise: Nullable<Promise<WorkbenchUpdateState>> = null
  #downloadCancellation: Nullable<CancellationToken> = null
  #downloadController: Nullable<AbortController> = null
  #release: Nullable<ResolvedWorkbenchReleaseCatalog> = null
  #selectedArtifact: Nullable<WorkbenchReleaseArtifact> = null
  readonly #cached = new Map<string, string>()
  #replacementMode?: 'download' | 'paused'
  #installingCached = false
  #updater: WorkbenchUpdateInstaller | null = null
  #updaterPromise: Promise<AppUpdater> | null = null
  #disposed = false
  #disposePromise: Nullable<Promise<void>> = null
  #removePreparationListener?: () => void
  readonly #events?: ReleaseUpdateEvents
  #probingWifi = false
  #cancelledAutomaticVersion?: string

  public constructor(
    private readonly releases: WorkbenchReleaseSource,
    private readonly updaterSource: AppUpdater | (() => Promise<AppUpdater>),
    private readonly preferences: WorkbenchUpdatePreferencesStore,
    private readonly options: WorkbenchUpdateServiceOptions
  ) {
    this.#currentVersion = options.currentVersion
    this.#isPackaged = options.isPackaged
    this.#platform = options.platform ?? process.platform
    this.#arch = options.arch ?? process.arch
    if (releases.openReleaseEvents) {
      this.#events = new ReleaseUpdateEvents(
        (signal) => releases.openReleaseEvents!(this.preferences.channel, signal),
        () => this.#reconcileRelease(),
        (error) => this.#log.caught('update subscription failed; will reconnect', error)
      )
    }
    this.#state = {
      revision: 0,
      phase: 'idle',
      currentVersion: this.#currentVersion,
      channel: preferences.channel,
      automaticDownloads: preferences.automaticDownloads,
    }

    if (typeof updaterSource !== 'function') this.#configureUpdater(updaterSource)
  }

  #configureUpdater(updater: AppUpdater): void {
    this.#updater = updater
    updater.autoDownload = false
    updater.allowPrerelease = this.preferences.channel !== 'stable'
    updater.autoInstallOnAppQuit = true
    updater.autoRunAppAfterInstall = true
    updater.disableDifferentialDownload = true
    updater.logger = {
      info: (message) => this.#log.info(String(message)),
      warn: (message) => this.#log.warn(String(message)),
      error: (message) => this.#log.error(String(message)),
      debug: (message) => this.#log.debug(String(message)),
    }
    updater.on('update-available', this.#handleAvailable)
    updater.on('update-not-available', this.#handleNotAvailable)
    updater.on('download-progress', this.#handleProgress)
    this.#removePreparationListener = (
      updater as WorkbenchUpdateInstaller
    ).subscribePreparationProgress?.(this.#handlePreparationProgress)
    updater.on('update-downloaded', this.#handleDownloaded)
    updater.on('update-cancelled', this.#handleCancelled)
    updater.on('error', this.#handleError)
  }

  private get updater(): WorkbenchUpdateInstaller {
    if (!this.#updater) throw new Error('Workbench update installer is not initialized.')
    return this.#updater
  }

  #loadUpdater(): Promise<AppUpdater> {
    if (this.#disposed) return Promise.reject(new Error('Workbench update service is disposed.'))
    if (this.#updater) return Promise.resolve(this.#updater)
    if (!this.#updaterPromise) {
      const pending = Promise.resolve()
        .then(() =>
          typeof this.updaterSource === 'function' ? this.updaterSource() : this.updaterSource
        )
        .then((updater) => {
          if (this.#disposed)
            throw new Error('Workbench update service was disposed while loading its installer.')
          this.#configureUpdater(updater)
          return updater
        })
        .finally(() => {
          if (this.#updaterPromise === pending) this.#updaterPromise = null
        })
      this.#updaterPromise = pending
    }
    return this.#updaterPromise
  }

  public getState(): WorkbenchUpdateState {
    return { ...this.#state }
  }

  public subscribe(listener: WorkbenchUpdateListener): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  public start(): void {
    if (!this.#isPackaged || !expectedFiles(this.#platform)) return
    this.#events?.start()
  }

  public wake(): void {
    this.#tryAutomaticDownload()
  }

  public reconnect(): void {
    this.#events?.reconnect()
  }

  #canReplaceDownload(): boolean {
    return ['downloading', 'retrying', 'paused'].includes(this.#state.phase)
  }

  async #reconcileRelease(): Promise<void> {
    await this.#channelChangeTail
    await this.#cancelPromise
    await this.#checkPromise?.catch((error: unknown) => {
      this.#log.debug('Previous update check failed before release notification', { error })
    })
    if (this.#disposed) return
    if (this.#canReplaceDownload() && this.#state.targetVersion) {
      await this.#startCheck(this.#state.targetVersion)
    } else if (!this.#downloadPromise && this.#state.phase !== 'downloaded') {
      await this.checkForUpdates()
    }
  }

  public checkForUpdates(): Promise<WorkbenchUpdateState> {
    if (
      this.#downloadPromise ||
      this.#state.phase === 'downloading' ||
      this.#state.phase === 'paused' ||
      this.#state.phase === 'downloaded'
    )
      return Promise.resolve(this.getState())
    return this.#startCheck()
  }

  #startCheck(replacingVersion?: string): Promise<WorkbenchUpdateState> {
    if (this.#checkPromise) return this.#checkPromise
    const operation = Promise.resolve()
      .then(() => this.#performCheck(replacingVersion))
      .finally(() => {
        if (this.#checkPromise === operation) this.#checkPromise = null
      })
    this.#checkPromise = operation
    return operation
  }

  public downloadUpdate(): Promise<WorkbenchUpdateState> {
    if (this.#disposed) return Promise.reject(new Error('Workbench update service is disposed.'))
    if (this.#downloadPromise) return this.#downloadPromise
    if (
      this.#state.phase !== 'available' &&
      this.#state.phase !== 'error' &&
      this.#state.phase !== 'paused'
    )
      return Promise.resolve(this.getState())
    if (!this.#state.targetVersion) throw new Error('No Workbench update is available.')

    const targetVersion = this.#state.targetVersion
    const cancellation = new CancellationToken()
    const controller = new AbortController()
    this.#downloadCancellation = cancellation
    this.#downloadController = controller
    this.#installingCached = false
    // 先登记任务再通知状态，订阅者重入时共享同一次下载。
    const operation = Promise.resolve()
      .then(async () => {
        controller.signal.throwIfAborted()
        this.#setState({
          ...this.#downloadSnapshot(),
          phase: 'downloading',
          targetVersion,
          percent: this.#state.percent ?? 0,
          transferredBytes: this.#state.transferredBytes ?? 0,
        })
        if (this.options.downloadCache) {
          if (!this.#selectedArtifact || !this.#release)
            throw new Error('Update metadata does not select an admitted package.')
          await this.#cacheArtifactWithRetries(this.#selectedArtifact, controller.signal)
          this.#installingCached = true
          this.#setState({ ...this.#downloadSnapshot(), phase: 'preparing', bytesPerSecond: 0 })
        }
        controller.signal.throwIfAborted()
        await this.updater.downloadUpdate(cancellation)
        return this.getState()
      })
      .catch((error) => {
        if (
          controller.signal.aborted ||
          error instanceof CancellationError ||
          cancellation.cancelled
        )
          return this.getState()
        this.#setError(error, targetVersion)
        throw error
      })
      .finally(() => {
        if (this.#downloadPromise === operation) this.#downloadPromise = null
        if (this.#downloadCancellation === cancellation) this.#downloadCancellation = null
      })
    this.#downloadPromise = operation
    return operation
  }

  async #cacheArtifactWithRetries(
    artifact: WorkbenchReleaseArtifact,
    signal: AbortSignal
  ): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      signal.throwIfAborted()
      this.#setState({ ...this.#downloadSnapshot(), phase: 'downloading' })
      try {
        await this.#cacheArtifact(artifact, signal)
        return
      } catch (error) {
        if (
          signal.aborted ||
          !(error instanceof AppError) ||
          error.code !== 'NETWORK' ||
          attempt >= DownloadRetryLimit
        )
          throw error
        this.#log.caught('update download interrupted; resuming cached bytes', error)
        this.#setState({
          ...this.#downloadSnapshot(),
          phase: 'retrying',
          retryAttempt: attempt + 1,
          bytesPerSecond: 0,
        })
        await TimerScope.sleep(DownloadRetryDelayMs * 2 ** attempt, {
          signal,
          label: 'WorkbenchUpdate.retry',
        })
      }
    }
  }

  async #cacheArtifact(artifact: WorkbenchReleaseArtifact, signal: AbortSignal): Promise<void> {
    const release = this.#release!
    const started = Date.now()
    let initialBytes: Nullable<number> = null
    const path = await this.options.downloadCache!.download(
      artifact,
      (init) =>
        this.releases.fetchArtifact(
          { baseUrl: release.baseUrl, downloadPath: artifact.downloadPath },
          init
        ),
      signal,
      (transferred) => {
        initialBytes ??= transferred
        this.#handleProgress({
          total: artifact.sizeBytes,
          transferred,
          percent: (transferred / artifact.sizeBytes) * 100,
          delta: 0,
          bytesPerSecond: Math.round(
            ((transferred - initialBytes) * 1000) / Math.max(1, Date.now() - started)
          ),
        })
      },
      this.#reuse?.fileName === artifact.fileName ? this.#reuse.entries : undefined
    )
    this.#cached.set(artifact.fileName, path)
  }

  public pauseDownload(): WorkbenchUpdateState {
    if (this.#state.phase !== 'downloading' && this.#state.phase !== 'retrying')
      return this.getState()
    if (this.options.downloadCache) {
      this.#downloadController?.abort()
      this.#downloadCancellation?.cancel()
    } else this.#feed?.pause()
    this.#setState({
      ...this.#downloadSnapshot(),
      phase: 'paused',
      bytesPerSecond: 0,
    })
    return this.getState()
  }

  public async resumeDownload(): Promise<WorkbenchUpdateState> {
    if (this.#state.phase !== 'paused') return this.getState()
    if (this.options.downloadCache || !this.#downloadPromise) {
      await this.#downloadPromise
      if (this.#state.phase !== 'paused' || this.#disposed) return this.getState()
      void this.downloadUpdate().catch((error) => {
        this.#log.caught('resumed update download failed', error)
      })
      await Promise.resolve()
      return this.getState()
    }
    this.#feed?.resume()
    this.#setState({
      ...this.#downloadSnapshot(),
      phase: 'downloading',
    })
    return this.getState()
  }

  public cancelDownload(): Promise<WorkbenchUpdateState> {
    if (this.#cancelPromise) return this.#cancelPromise
    const operation = this.#cancelPausedDownload().finally(() => {
      this.#cancelPromise = undefined
    })
    this.#cancelPromise = operation
    return operation
  }

  async #cancelPausedDownload(): Promise<WorkbenchUpdateState> {
    if (this.#state.phase !== 'paused') return this.getState()
    await this.#checkPromise?.catch((error: unknown) => {
      this.#log.debug('Update check failed before cancellation', { error })
    })
    if (this.#state.phase !== 'paused') return this.getState()
    const targetVersion = this.#state.targetVersion
    this.#cancelledAutomaticVersion = targetVersion
    this.#feed?.resume()
    this.#downloadController?.abort()
    this.#downloadCancellation?.cancel()
    await this.#downloadPromise
    await this.#updater?.cancelPreparedUpdate?.()
    this.#cached.clear()
    await this.options.downloadCache?.clear()
    this.#setState({ phase: 'available', targetVersion })
    return this.getState()
  }

  public setAutomaticDownloads(enabled: boolean): WorkbenchUpdateState {
    this.preferences.setAutomaticDownloads(enabled)
    const {
      currentVersion: _currentVersion,
      channel: _channel,
      automaticDownloads: _automaticDownloads,
      ...state
    } = this.#stateWithoutRevision()
    this.#setState({ ...state, automaticDownloads: enabled })
    if (enabled) {
      this.#cancelledAutomaticVersion = undefined
      this.#tryAutomaticDownload()
    }
    return this.getState()
  }

  public setChannel(channel: WorkbenchUpdateChannel): Promise<WorkbenchUpdateState> {
    if (this.#disposed) return Promise.reject(new Error('Workbench update service is disposed.'))
    const operation = this.#channelChangeTail.then(() => this.#changeChannel(channel))
    // 调用者保留本次原错误；队尾只负责让后续通道选择继续进入。
    this.#channelChangeTail = operation.then(
      () => undefined,
      () => undefined
    )
    return operation
  }

  #assertNotDisposed(): void {
    if (this.#disposed) throw new Error('Workbench update service is disposed.')
  }

  async #changeChannel(channel: WorkbenchUpdateChannel): Promise<WorkbenchUpdateState> {
    this.#assertNotDisposed()
    if (this.preferences.channel === channel) return this.getState()
    if (this.#checkPromise) {
      await this.#checkPromise.catch(() => undefined)
      this.#assertNotDisposed()
    }
    this.#feed?.resume()
    this.#downloadController?.abort()
    this.#downloadCancellation?.cancel()
    if (this.#downloadPromise) {
      await this.#downloadPromise.catch(() => undefined)
      this.#assertNotDisposed()
    }
    await this.#updater?.cancelPreparedUpdate?.()
    this.#assertNotDisposed()
    await this.#replaceFeed(null)
    this.#assertNotDisposed()
    try {
      this.preferences.setChannel(channel)
    } catch (error) {
      if (this.#updater?.cancelPreparedUpdate) this.#setState({ phase: 'idle' })
      throw error
    }
    if (this.#updater) this.#updater.allowPrerelease = channel !== 'stable'
    this.#cancelledAutomaticVersion = undefined
    this.#replacementMode = undefined
    this.#setState({ phase: 'idle' })
    this.reconnect()
    return this.checkForUpdates()
  }

  public restartToUpdate(): void {
    if (this.#state.phase !== 'downloaded') throw new Error('Update is not downloaded yet.')
    this.updater.quitAndInstall(true, true)
  }

  public dispose(): Promise<void> {
    if (this.#disposePromise) return this.#disposePromise
    this.#disposed = true
    this.#events?.dispose()
    const channelChanges = this.#channelChangeTail
    this.#disposePromise = Promise.resolve().then(async () => {
      // 先撤当前 feed，不能让队中的检查等它，而关闭又只等队尾。
      const results = await Promise.allSettled([this.#replaceFeed(null), channelChanges])
      const failures = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : []
      )
      try {
        // 队中已经开始的检查可能稍后才交来 feed；最终清理仍归本次关闭。
        await this.#replaceFeed(null)
      } catch (error) {
        failures.push(error)
      }
      if (this.#downloadPromise) await this.#downloadPromise.catch(() => undefined)
      this.#listeners.clear()
      if (failures.length)
        throw new AggregateError(failures, 'Workbench update service did not close')
    })
    this.#updater?.removeListener('update-available', this.#handleAvailable)
    this.#updater?.removeListener('update-not-available', this.#handleNotAvailable)
    this.#updater?.removeListener('download-progress', this.#handleProgress)
    this.#removePreparationListener?.()
    this.#updater?.removeListener('update-downloaded', this.#handleDownloaded)
    this.#updater?.removeListener('update-cancelled', this.#handleCancelled)
    this.#downloadCancellation?.cancel()
    this.#downloadController?.abort()
    // 更新器仍可能为已发出的请求报告取消错误，等在途任务收束后再移除接收者。
    void Promise.allSettled([
      this.#checkPromise,
      this.#downloadPromise,
      channelChanges,
      this.#disposePromise,
    ]).then(() => {
      this.#updater?.removeListener('error', this.#handleError)
    })
    return this.#disposePromise
  }

  async #beginReplacement(
    replacingVersion: string,
    artifacts: readonly WorkbenchReleaseArtifact[]
  ): Promise<boolean> {
    const version = artifacts[0]?.version
    // 目录返回期间可能已收齐字节并开始校验，此时要让原安装继续。
    if (
      this.#events?.hasPendingRelease ||
      (!this.#canReplaceDownload() && this.#state.phase !== 'error') ||
      this.#state.targetVersion !== replacingVersion ||
      !version ||
      !valid(version) ||
      !gt(version, replacingVersion) ||
      (this.preferences.channel === 'stable' && prerelease(version)) ||
      !artifacts.some(
        (artifact) =>
          artifact.format.toLowerCase() === (this.#platform === 'linux' ? 'appimage' : 'zip')
      )
    )
      return false
    this.#replacementMode =
      this.#state.phase === 'paused' || this.#downloadController?.signal.aborted
        ? 'paused'
        : 'download'
    const oldArtifact = this.#selectedArtifact
    this.#setState({ phase: 'checking' })
    this.#downloadController?.abort()
    this.#downloadCancellation?.cancel()
    this.#feed?.resume()
    await this.#downloadPromise
    if (this.#disposed) return false
    if (oldArtifact) await this.options.downloadCache?.discardPartial(oldArtifact)
    return !this.#disposed
  }

  async #performCheck(replacingVersion?: string): Promise<WorkbenchUpdateState> {
    if (this.#disposed || !this.#isPackaged || !expectedFiles(this.#platform))
      return this.getState()
    if (!replacingVersion) this.#setState({ phase: 'checking' })
    try {
      const release = await this.releases.getCurrentRelease({
        channel: this.preferences.channel,
        platform: this.#platform,
        arch: this.#arch,
      })
      validateWorkbenchReleaseCatalog(release.catalog, {
        channel: this.preferences.channel,
        platform: this.#platform,
        arch: this.#arch,
      })
      if (this.#disposed) return this.getState()
      if (
        replacingVersion &&
        !(await this.#beginReplacement(replacingVersion, release.catalog.artifacts))
      )
        return this.getState()
      if (
        release.catalog.artifacts.length === 0 ||
        release.catalog.artifacts.every((artifact) => artifact.version === this.#currentVersion)
      ) {
        await this.#replaceFeed(null)
        await this.options.downloadCache?.cleanInstalledArtifacts(release.catalog.artifacts)
        this.#setState({ phase: 'idle' })
        return this.getState()
      }
      await this.#loadUpdater()
      this.#release = release
      this.#selectedArtifact = null
      this.#cached.clear()
      this.#reuse = undefined
      const feed = new WorkbenchReleaseFeedServer(
        this.releases,
        release,
        (artifact, range) => {
          const path = this.#cached.get(artifact.fileName)
          return path ? this.options.downloadCache!.stream(path, range) : null
        },
        async (bytes) => {
          if (!(await this.options.canUseCoreUpdate?.())) return bytes
          const value: unknown = load(bytes.toString('utf8'), { schema: JSON_SCHEMA })
          this.#reuse = selectWorkbenchCoreUpdate(value, release.catalog.artifacts)
          return this.#reuse?.bytes ?? bytes
        }
      )
      const feedUrl = await feed.listen()
      if (this.#disposed) {
        await feed.close()
        return this.getState()
      }
      await this.#replaceFeed(feed)
      this.updater.setFeedURL({
        provider: 'generic',
        url: feedUrl,
        channel: 'latest',
        useMultipleRangeRequest: false,
      })
      const result = await this.updater.checkForUpdates()
      if (!result?.isUpdateAvailable) await this.#replaceFeed(null)
      if (this.#replacementMode === 'download' && this.#state.phase === 'available') {
        void this.downloadUpdate().catch((error: unknown) => {
          this.#log.caught('replacement update download failed', error)
        })
      }
      return this.getState()
    } catch (error) {
      // 查询失败时保留还在工作的旧下载和 feed，订阅层负责重新连接。
      if (replacingVersion && !this.#replacementMode) throw error
      await this.#replaceFeed(null)
      this.#setError(error)
      throw error
    } finally {
      if (this.#state.phase !== 'error') this.#replacementMode = undefined
    }
  }

  async #replaceFeed(next: Nullable<WorkbenchReleaseFeedServer>): Promise<void> {
    const previous = this.#feed
    this.#feed = next
    if (previous && previous !== next) await previous.close()
  }

  readonly #handleAvailable = (info: UpdateInfo): void => {
    const format = this.#platform === 'win32' ? 'zip' : expectedFiles(this.#platform)?.packageFormat
    const names = new Set(
      (info.files ?? []).map((file) =>
        decodeURIComponent(new URL(file.url, 'https://update.invalid/').pathname.split('/').at(-1)!)
      )
    )
    this.#selectedArtifact =
      this.#release?.catalog.artifacts.find(
        (artifact) =>
          names.has(artifact.fileName) &&
          artifact.format === format &&
          artifact.version === info.version
      ) ?? null
    if (this.#replacementMode && !this.#selectedArtifact)
      throw new AppError('SECURITY', 'Replacement metadata does not select the admitted package.')
    this.#setState({
      phase: this.#replacementMode === 'paused' ? 'paused' : 'available',
      targetVersion: info.version,
    })
    if (!this.#replacementMode) this.#tryAutomaticDownload()
  }

  #tryAutomaticDownload(): void {
    if (
      this.#disposed ||
      this.#probingWifi ||
      this.#downloadPromise ||
      this.#state.phase !== 'available' ||
      !this.preferences.automaticDownloads ||
      this.#state.targetVersion === this.#cancelledAutomaticVersion ||
      !this.options.isWifi
    )
      return
    this.#probingWifi = true
    const revision = this.#state.revision
    void this.options
      .isWifi()
      .then((wifi) => {
        this.#probingWifi = false
        if (revision !== this.#state.revision) {
          this.#tryAutomaticDownload()
        } else if (wifi && !this.#disposed && !this.#downloadPromise) {
          return this.downloadUpdate()
        }
        return undefined
      })
      .catch((error) => {
        this.#probingWifi = false
        this.#log.caught('automatic update download failed', error)
      })
  }

  readonly #handleNotAvailable = (): void => {
    this.#setState({ phase: 'idle' })
  }

  readonly #handleProgress = (progress: ProgressInfo): void => {
    if (
      this.#disposed ||
      this.#installingCached ||
      this.#downloadController?.signal.aborted ||
      this.#state.phase !== 'downloading'
    )
      return
    this.#setState({
      phase: progress.percent >= 100 ? 'verifying' : 'downloading',
      targetVersion: this.#state.targetVersion,
      percent: Math.max(0, Math.min(100, progress.percent)),
      transferredBytes: progress.transferred,
      totalBytes: progress.total,
      bytesPerSecond: progress.bytesPerSecond,
    })
  }

  readonly #handleDownloaded = (event: UpdateDownloadedEvent): void => {
    if (
      this.#disposed ||
      this.#state.phase === 'paused' ||
      this.#downloadController?.signal.aborted
    )
      return
    this.#setState({ phase: 'downloaded', targetVersion: event.version, percent: 100 })
  }

  readonly #handlePreparationProgress = (progress: WorkbenchUpdatePreparationProgress): void => {
    if (this.#disposed || !this.#downloadPromise || this.#downloadController?.signal.aborted) return
    this.#setState({
      ...this.#downloadSnapshot(),
      phase: progress.phase,
      percent: Math.max(0, Math.min(100, progress.percent)),
      preparationStep: progress.step,
      bytesPerSecond: 0,
    })
  }

  readonly #handleCancelled = (): void => {
    if (
      this.#disposed ||
      this.#state.phase === 'paused' ||
      this.#downloadController?.signal.aborted
    )
      return
    this.#setState({ phase: 'available', targetVersion: this.#state.targetVersion })
  }

  readonly #handleError = (error: Error): void => {
    if (
      this.#disposed ||
      this.#downloadPromise ||
      this.#downloadCancellation?.cancelled ||
      this.#downloadController?.signal.aborted
    )
      return
    this.#setError(error, this.#state.targetVersion)
  }

  #downloadSnapshot(): Omit<
    WorkbenchUpdateState,
    'revision' | 'currentVersion' | 'automaticDownloads' | 'channel'
  > {
    return {
      phase: this.#state.phase,
      targetVersion: this.#state.targetVersion,
      percent: this.#state.percent,
      transferredBytes: this.#state.transferredBytes,
      totalBytes: this.#state.totalBytes,
      bytesPerSecond: this.#state.bytesPerSecond,
    }
  }

  #setError(error: unknown, targetVersion?: string): void {
    this.#setState({
      ...this.#downloadSnapshot(),
      phase: 'error',
      targetVersion,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  #stateWithoutRevision(): Omit<WorkbenchUpdateState, 'revision'> {
    const { revision: _revision, ...state } = this.#state
    return state
  }

  #setState(
    state: Omit<
      WorkbenchUpdateState,
      'revision' | 'currentVersion' | 'automaticDownloads' | 'channel'
    > &
      Partial<Pick<WorkbenchUpdateState, 'automaticDownloads'>>
  ): void {
    if (this.#disposed) return
    const next: Omit<WorkbenchUpdateState, 'revision'> = {
      ...state,
      currentVersion: this.#currentVersion,
      channel: this.preferences.channel,
      automaticDownloads: state.automaticDownloads ?? this.preferences.automaticDownloads,
    }
    const current = this.#stateWithoutRevision()
    if (JSON.stringify(current) === JSON.stringify(next)) return
    this.#state = { ...next, revision: this.#state.revision + 1 }
    const snapshot = this.getState()
    for (const listener of this.#listeners) listener(snapshot)
  }
}
