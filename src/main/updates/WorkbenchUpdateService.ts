import { CancellationToken } from 'builder-util-runtime'
import type { AppUpdater } from 'electron-updater'
import { JSON_SCHEMA, load } from 'js-yaml'
import type { UpdateDownloadCache } from '@velaros-ai/host-runtime/UpdateDownloadCache'
import { UpdateLifecycle } from '@velaros-ai/host-runtime/UpdateLifecycle'
import { Log } from '@velaros-ai/velaros/core'
import type { WorkbenchUpdateChannel } from '../../shared/workbenchUpdate'
import { selectWorkbenchCoreUpdate } from './WorkbenchCoreUpdate'
import { WorkbenchReleaseFeedServer } from './WorkbenchReleaseFeedServer'
import {
  type ResolvedWorkbenchReleaseCatalog,
  type WorkbenchReleaseArtifact,
  type WorkbenchReleaseSource,
  validateWorkbenchReleaseCatalog,
} from './WorkbenchReleaseSource'
import type { WorkbenchUpdatePreferencesStore } from './WorkbenchUpdatePreferencesStore'

interface WorkbenchUpdateServiceOptions {
  readonly currentVersion: string
  readonly isPackaged: boolean
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly downloadCache?: UpdateDownloadCache
  readonly canUseCoreUpdate?: () => Promise<boolean>
  readonly onMacInstallReady?: (listener: () => void) => () => void
  readonly isWifi?: () => Promise<boolean>
}

export class WorkbenchUpdateService extends UpdateLifecycle<
  WorkbenchUpdateChannel,
  WorkbenchReleaseArtifact,
  ResolvedWorkbenchReleaseCatalog
> {
  public constructor(
    releases: WorkbenchReleaseSource,
    updater: AppUpdater | (() => Promise<AppUpdater>),
    preferences: WorkbenchUpdatePreferencesStore,
    options: WorkbenchUpdateServiceOptions
  ) {
    const available = async () => {
      try {
        return (await options.canUseCoreUpdate?.()) ?? false
      } catch (error) {
        Log.tag('WorkbenchUpdate').caught('Core update prerequisites unavailable', error)
        return false
      }
    }
    super({
      ...options,
      updater,
      preferences,
      platform: options.platform ?? process.platform,
      arch: options.arch ?? process.arch,
      createCancellation: () => new CancellationToken(),
      openEvents: releases.openReleaseEvents?.bind(releases),
      loadRelease: async (target) => {
        const release = await releases.getCurrentRelease(target)
        validateWorkbenchReleaseCatalog(release.catalog, target)
        return release
      },
      fetchArtifact: (release, artifact, init) =>
        releases.fetchArtifact(
          { baseUrl: release.baseUrl, downloadPath: artifact.downloadPath },
          init
        ),
      createFeed: (release, ...args) => new WorkbenchReleaseFeedServer(releases, release, ...args),
      isCoreArtifact: (artifact) => /(-core\.zip|-lite\.AppImage)$/u.test(artifact.fileName),
      selectMetadata: async (bytes, release, fullOnly) => {
        if (fullOnly || !(await available())) return { bytes }
        const choice = selectWorkbenchCoreUpdate(
          load(bytes.toString('utf8'), { schema: JSON_SCHEMA }),
          release.catalog.artifacts
        )
        if (!choice) return { bytes }
        return {
          bytes: choice.bytes,
          core: { fileName: choice.fileName, reuse: choice.entries, available },
        }
      },
    })
  }
  public override setAutomaticDownloads(enabled: boolean) {
    return super.setAutomaticDownloads(enabled)
  }
  public override setChannel(channel: WorkbenchUpdateChannel) {
    return super.setChannel(channel)
  }
}
