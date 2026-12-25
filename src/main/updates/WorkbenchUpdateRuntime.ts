import type { WorkbenchAccountService } from '../account/WorkbenchAccountService'
import { UpdateDownloadCache } from '@velaros-ai/host-runtime/UpdateDownloadCache'
import { isUpdateWifi } from '@velaros-ai/host-runtime/UpdateNetwork'
import { workbenchWindows } from '../workbenchWindows'
import { dirname, join } from 'node:path'

import { app, autoUpdater as nativeUpdater, ipcMain, powerMonitor } from 'electron'
import { getAppCacheDir } from 'electron-updater/out/AppAdapter.js'

import { Log } from '@velaros-ai/velaros/core'
import { Result } from '@velaros-ai/velaros/core/result'

import { isWorkbenchUpdateChannel, WorkbenchUpdateChannels } from '../../shared/workbenchUpdate'
import { resolveVelarOSOfficialWebsiteMarket } from '../VelarOSOfficialWebsite'

import { deferWindowsStartupDuringUpdate, WindowsArchiveUpdater } from './WindowsArchiveUpdater'
import {
  WorkbenchCloudEndpointResolver,
  WorkbenchCloudRoutingManifestFileStore,
  workbenchCloudRoutingManifestUrls,
  WorkbenchCloudRoutingMinimumRevision,
  WorkbenchCloudRoutingPublicKeySpki,
  WorkbenchEmbeddedCloudBaseUrl,
} from './WorkbenchCloudEndpointResolver'
import { CloudWorkbenchReleaseSource } from './WorkbenchReleaseSource'
import { WorkbenchUpdatePreferencesStore } from './WorkbenchUpdatePreferencesStore'
import { WorkbenchUpdateService } from './WorkbenchUpdateService'

function windowsUpdateLocation() {
  return {
    appId: 'com.velaros.workbench',
    executable: process.execPath,
    userDataDirectory: app.getPath('userData'),
  }
}

export function deferWorkbenchStartupForWindowsUpdate(paths: readonly string[]): boolean {
  return (
    process.platform === 'win32' &&
    app.isPackaged &&
    deferWindowsStartupDuringUpdate(windowsUpdateLocation(), paths)
  )
}

export function createWorkbenchCloudEndpointResolver(request: typeof fetch) {
  const market = resolveVelarOSOfficialWebsiteMarket({
    configuredMarket: process.env.VELAROS_MARKET,
    locale: app.getLocale(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  })
  return new WorkbenchCloudEndpointResolver({
    fetchImpl: request,
    market,
    embeddedBaseUrl: WorkbenchEmbeddedCloudBaseUrl,
    overrideBaseUrl: process.env.VELAROS_CLOUD_URL,
    manifestUrls: workbenchCloudRoutingManifestUrls(market),
    routingPublicKeySpki: WorkbenchCloudRoutingPublicKeySpki,
    minimumRevision: WorkbenchCloudRoutingMinimumRevision,
    manifestStore: new WorkbenchCloudRoutingManifestFileStore(app.getPath('userData'), market),
  })
}

export function installWorkbenchUpdateRuntime(
  dataRootDir: string,
  request: typeof fetch,
  endpointResolver?: WorkbenchCloudEndpointResolver,
  canUseCoreUpdate?: () => Promise<boolean>,
  fetchAuthenticated?: WorkbenchAccountService['fetchRelease']
): (execPath: string, paths: readonly string[]) => boolean {
  const preferences = Result.wrapSync(() => new WorkbenchUpdatePreferencesStore(dataRootDir))
  const removeHandlers = (): void => {
    for (const channel of Object.values(WorkbenchUpdateChannels))
      if (channel !== WorkbenchUpdateChannels.changed) ipcMain.removeHandler(channel)
  }
  if (!preferences.ok) {
    Log.tag('WorkbenchUpdate').error('Update preferences are unavailable', {
      error: preferences.error,
    })
    for (const channel of Object.values(WorkbenchUpdateChannels))
      if (channel !== WorkbenchUpdateChannels.changed)
        ipcMain.handle(channel, () => Result.unwrap(preferences))
    app.once('will-quit', removeHandlers)
    return () => false
  }
  const windowsUpdater =
    process.platform === 'win32' && app.isPackaged
      ? new WindowsArchiveUpdater({
          ...windowsUpdateLocation(),
          maintenanceFile: join(process.resourcesPath, 'windows-maintenance.ps1'),
          workerFile: join(process.resourcesPath, 'windows-update.cjs'),
        })
      : null
  const service = new WorkbenchUpdateService(
    new CloudWorkbenchReleaseSource(
      endpointResolver ?? createWorkbenchCloudEndpointResolver(request),
      request,
      fetchAuthenticated
    ),
    windowsUpdater ?? (async () => (await import('electron-updater')).default.autoUpdater),
    preferences.data,
    {
      currentVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      isWifi: isUpdateWifi,
      canUseCoreUpdate,
      onMacInstallReady:
        process.platform === 'darwin' && app.isPackaged
          ? (listener) => {
              nativeUpdater.on('update-downloaded', listener)
              return () => nativeUpdater.removeListener('update-downloaded', listener)
            }
          : undefined,
      downloadCache: new UpdateDownloadCache(
        join(app.getPath('userData'), 'update-downloads'),
        app.isPackaged
          ? {
              version: app.getVersion(),
              ...(process.platform === 'darwin'
                ? { reusableApp: dirname(dirname(dirname(process.execPath))) }
                : {}),
              pendingDirectory: join(getAppCacheDir(), 'velaros-workbench-updater', 'pending'),
            }
          : undefined
      ),
    }
  )
  const broadcast = (): void => {
    const state = service.getState()
    for (const window of workbenchWindows()) {
      if (!window.isDestroyed()) window.webContents.send(WorkbenchUpdateChannels.changed, state)
    }
  }
  service.subscribe(broadcast)
  const wake = (): void => service.wake()
  app.on('browser-window-focus', wake)
  const resume = (): void => service.reconnect()
  powerMonitor.on('resume', resume)

  ipcMain.handle(WorkbenchUpdateChannels.getState, () => service.getState())
  ipcMain.handle(WorkbenchUpdateChannels.check, () => service.checkForUpdates())
  ipcMain.handle(WorkbenchUpdateChannels.download, () => service.downloadUpdate())
  ipcMain.handle(WorkbenchUpdateChannels.pause, () => service.pauseDownload())
  ipcMain.handle(WorkbenchUpdateChannels.resume, () => service.resumeDownload())
  ipcMain.handle(WorkbenchUpdateChannels.cancel, () => service.cancelDownload())
  ipcMain.handle(WorkbenchUpdateChannels.restart, () => service.restartToUpdate())
  ipcMain.handle(WorkbenchUpdateChannels.setAutomaticDownloads, (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new Error('Automatic update setting must be boolean.')
    return service.setAutomaticDownloads(enabled)
  })
  ipcMain.handle(WorkbenchUpdateChannels.setChannel, (_event, channel: unknown) => {
    if (!isWorkbenchUpdateChannel(channel)) throw new Error('Update channel is invalid.')
    return service.setChannel(channel)
  })

  app.once('will-quit', () => {
    void service.dispose()
    app.removeListener('browser-window-focus', wake)
    powerMonitor.removeListener('resume', resume)
    removeHandlers()
  })
  // Catalog checks do not depend on deleting a previous installation backup.
  // Installation still awaits the validated recovery receipt in WindowsArchiveUpdater.
  void windowsUpdater?.recovery.catch((error) => {
    Log.tag('WorkbenchUpdate').caught('Windows update startup recovery failed', error)
  })
  service.start()
  return (execPath, paths) => windowsUpdater?.deferRelaunch(execPath, paths) === true
}
