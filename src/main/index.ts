import { skillConfirmation } from '@velaros-ai/host-runtime/SkillCapture'
import { randomUUID } from 'node:crypto'
import { mkdirSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  type IpcMainInvokeEvent,
  nativeImage,
  nativeTheme,
  session,
  shell,
  webContents,
} from 'electron'

import { createElectronBrowserRuntime } from '@velaros-ai/capabilities/browser/electron'
import { createImageRasterResizer } from '@velaros-ai/capabilities/images/local'
import { Log } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { velarosSharedResources } from '@velaros-ai/velaros/core/platform/shared-resources'
import { createShellEnvironment } from '@velaros-ai/velaros/execution/local'
import type { ModelRuntimeCompositionApi } from '@velaros-ai/velaros/model'

import { workbenchWindows } from './workbenchWindows'
import productionAppIconPath from '../../resources/icons/icon.png?asset'
import developmentAppIconPath from '../../resources/icons/icon-dev.png?asset'
import type { AgentEditorSave, AgentProgress } from '../shared/workbenchAgent'
import { getWorkbenchNativeAppearance } from '../shared/workbenchAppearance'
import {
  normalizeWorkbenchBrowserPageUrl,
  WorkbenchBrowserPartition,
} from '../shared/workbenchBrowser'
import {
  WorkbenchHistoryWindowChannels,
  WorkbenchHistoryWindowQuery,
} from '../shared/workbenchHistoryWindow'
import { WorkbenchLightWindowQuery } from '../shared/workbenchLightWindow'
import {
  WorkbenchSettingsTargetQuery,
  WorkbenchSettingsWindowChannels,
  WorkbenchSettingsWindowQuery,
} from '../shared/workbenchSettingsWindow'

import { registerWorkbenchAccountIpc } from './account/WorkbenchAccountIpc'
import { WorkbenchAccountService } from './account/WorkbenchAccountService'
import { WorkbenchSharedAccountStore } from './account/WorkbenchSharedAccountStore'
import { registerWorkbenchAgentIpc } from './agent/WorkbenchAgentIpc'
import { startWorkbenchAgentLocalServer } from './agent/WorkbenchAgentLocalServer'
import { WorkbenchProductAnalyticsReporter } from './analytics/WorkbenchProductAnalyticsReporter'
import { installWorkbenchProductAnalyticsRuntime } from './analytics/WorkbenchProductAnalyticsRuntime'
import { WorkbenchBrowserBackgroundPages } from './browser/WorkbenchBrowserBackgroundPages'
import { registerWorkbenchBrowserIpc } from './browser/WorkbenchBrowserIpc'
import {
  installWorkbenchBrowserDefaultPermissionPolicy,
  registerWorkbenchBrowserRuntimePermissionHandler,
} from './browser/WorkbenchBrowserPermissionPolicy'
import { WorkbenchBrowserService } from './browser/WorkbenchBrowserService'
import { WorkbenchBrowserWebviewGate } from './browser/WorkbenchBrowserWebviewGate'
import { registerWorkbenchAgentProcessesIpc } from './conversation/WorkbenchAgentProcessesIpc'
import { createWorkbenchConversationConfiguration } from './conversation/WorkbenchConversationConfiguration'
import { createWorkbenchConversationDispatcher } from './conversation/WorkbenchConversationDispatcher'
import { registerWorkbenchConversationIpc } from './conversation/WorkbenchConversationIpc'
import { WorkbenchConversationRecovery } from './conversation/WorkbenchConversationRecovery'
import { createWorkbenchConversationRuntime } from './conversation/WorkbenchConversationRuntime'
import { registerWorkbenchMemoryIpc } from './conversation/WorkbenchMemoryIpc'
import { WorkbenchMemoryService } from './conversation/WorkbenchMemoryService'
import { resolveWorkbenchNodeExecutable } from './conversation/WorkbenchNodeRuntime'
import { openWorkbenchEnvironment } from './conversation/WorkbenchEnvironment'
import { registerWorkbenchSessionPeersIpc } from './conversation/WorkbenchSessionPeersIpc'
import { WorkbenchShellHostRegistry } from './conversation/WorkbenchShellHostRegistry'
import { loadWorkbenchShellTerminal } from './conversation/WorkbenchShellTerminal'
import { WorkbenchWebSearchPages } from './conversation/WorkbenchWebSearchPages'
import { CodexEngine } from './engines/CodexEngine'
import {
  WorkbenchCodexFeature,
  readWorkbenchCodexFeatureAction,
} from './engines/WorkbenchCodexFeature'
import { WorkbenchEngineConversationRuntime } from './engines/WorkbenchEngineConversationRuntime'
import { WorkbenchEngineSessionStore } from './engines/WorkbenchEngineSessionStore'
import { setWorkbenchSystemLanguageSource } from './i18n/workbenchMainLocale'
import { WorkbenchModelCredentialStore } from './model/WorkbenchModelCredentialStore'
import { registerWorkbenchModelIpc } from './model/WorkbenchModelIpc'
import {
  fetchThroughWorkbenchSystemProxy,
  workbenchSystemProxy,
} from './model/WorkbenchSystemHttpTransport'
import { WorkbenchWebSearchSettingsService } from './model/WorkbenchWebSearchSettings'
import type { WorkbenchProjectHub } from './projects/ProjectHub'
import { registerProjectHubIpc } from './projects/ProjectHubIpc'
import { installProjectHubMenu } from './projects/ProjectHubMenu'
import { installWorkbenchEditorZoom } from './projects/WorkbenchEditorZoom'
import { installWorkbenchExternalNavigation } from './projects/WorkbenchExternalNavigation'
import { WorkbenchHistoryWindows } from './projects/WorkbenchHistoryWindows'
import { WorkbenchNativeAppearance } from './projects/WorkbenchNativeAppearance'
import { WorkbenchProjectRegistry } from './projects/WorkbenchProjectRegistry'
import { WorkbenchSettingsWindows } from './projects/WorkbenchSettingsWindows'
import { prepareWorkbenchWebviewAttachment } from './projects/WorkbenchWebviewSecurity'
import { WorkbenchWindowCloseGuard } from './projects/WorkbenchWindowCloseGuard'
import { registerWorkbenchWindowCloseIpc } from './projects/WorkbenchWindowCloseIpc'
import { WorkbenchWindowManager } from './projects/WorkbenchWindowManager'
import { installWorkbenchWindowsJumpList } from './projects/WorkbenchWindowsJumpList'
import { installWorkbenchWindowState } from './projects/WorkbenchWindowState'
import { registerWorkbenchWindowStateIpc } from './projects/WorkbenchWindowStateIpc'
import {
  deferWorkbenchStartupForWindowsUpdate,
  createWorkbenchCloudEndpointResolver,
  installWorkbenchUpdateRuntime,
} from './updates/WorkbenchUpdateRuntime'
import { registerWorkbenchDebugIpc } from './workspace/debug/WorkbenchDebugIpc'
import { registerWorkbenchGitIpc } from './workspace/git/WorkbenchGitIpc'
import { prepareInstalledDataRoot } from './workspace/InstalledDataLocation'
import { callWithEnvelope } from './workspace/ipcBoundary'
import { WorkbenchInlineCompletionGenerator } from './workspace/language/WorkbenchInlineCompletion'
import { registerWorkbenchLanguageServiceIpc } from './workspace/language/WorkbenchLanguageServiceIpc'
import {
  languageSyncOnAgentEdits,
  languageSyncOnUserWrites,
} from './workspace/language/WorkbenchLanguageWriteSync'
import { registerWorkbenchTerminalIpc } from './workspace/terminal/WorkbenchTerminalIpc'
import { registerWorkbenchWatchIpc } from './workspace/watch/WorkbenchWatchIpc'
import { moveWorkbenchEntryToWindowsRecycleBin } from './workspace/WindowsRecycleBin'
import { registerWorkbenchFsIpc } from './workspace/WorkbenchFsIpc'
import { registerWorkbenchWorkspaceIpc } from './workspace/WorkbenchWorkspaceIpc'
import {
  resolveVelarOSOfficialWebsiteMarket,
  resolveVelarOSOfficialWebsiteOrigin,
  resolveVelarOSOfficialWebsiteUrl,
} from './VelarOSOfficialWebsite'
import { createDefaultWorkbenchMainCapabilityProviders } from './WorkbenchMainCapabilityProviders'

/**
 * 独立 VelarOS Workbench 应用的主进程。
 *
 * 负责多窗口生命周期 + 项目枢纽（一个项目一个窗口、起手页三主动作、最近项目持久化、
 * Finder / 第二实例目录投递、窗口标题与菜单跟随焦点项目状态）。
 * IDE 本地能力由应用私有 IPC 语义端口承载；主聊天接 VelarOS Platform 的会话运行时（与 Desktop 同一套：
 * 模型写脚本、隔离子进程执行、项目与命令能力由 Platform 模块提供），不反向依赖 Desktop。
 *
 * Windows 正式版将 Workbench 数据放在安装目录，开发版和其他平台使用各自的 Electron 用户目录。
 */
const WorkbenchProductName = 'VelarOS ADE'
const WorkbenchWindowWidth = 1280
const WorkbenchWindowHeight = 800
const PlatformNames: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux',
}
/** 给模型看的操作系统：产品名、系统版本与架构，例如 macOS 26.3.1 (arm64)；进程内不变，启动时算一次。 */
const WorkbenchHostEnvironment = Object.freeze({
  os: `${PlatformNames[process.platform] ?? process.platform} ${process.getSystemVersion()} (${process.arch})`,
})

function isWorkbenchDevelopmentRuntime(): boolean {
  return process.env['NODE_ENV'] === 'development' || !app.isPackaged
}

const WorkbenchIsDevelopmentRuntime = isWorkbenchDevelopmentRuntime()
const WorkbenchApplicationName = WorkbenchIsDevelopmentRuntime
  ? `${WorkbenchProductName} Dev`
  : WorkbenchProductName
const WorkbenchApplicationIconPath = WorkbenchIsDevelopmentRuntime
  ? developmentAppIconPath
  : productionAppIconPath

interface WorkbenchInstanceLaunchData {
  productName: string
  executablePath: string
  version: string
  externalPaths: string[]
}

app.setName(WorkbenchApplicationName)
if (process.platform === 'win32') {
  app.setAppUserModelId(
    WorkbenchIsDevelopmentRuntime ? 'com.velaros.workbench.dev' : 'com.velaros.workbench'
  )
}
if (WorkbenchIsDevelopmentRuntime) {
  app.setPath('userData', join(process.cwd(), '.velaros', 'data', 'workbench-app'))
} else if (!app.commandLine.hasSwitch('user-data-dir')) {
  // The display name changed. Keep the existing profile and single-instance lock.
  const base = app.getPath('appData')
  const displayPath = join(base, WorkbenchProductName)
  for (const key of ['userData', 'sessionData'] as const) {
    if (app.getPath(key) === displayPath) app.setPath(key, join(base, 'VelarOS Workbench'))
  }
}

let windowManager: Nullable<WorkbenchWindowManager> = null
let agentIpc: ReturnType<typeof registerWorkbenchAgentIpc> | undefined
let nativeAppearance: WorkbenchNativeAppearance | undefined
let shutdownStarted = false
let deferUpdateRelaunch: ((execPath: string, paths: readonly string[]) => boolean) | undefined
let pendingRelaunch: { execPath: string; paths: Set<string> } | undefined

function workbenchWindowBackground(): string {
  return (
    nativeAppearance?.backgroundColor ??
    getWorkbenchNativeAppearance('light-modern').backgroundColor
  )
}
// 有未保存编辑器改动的窗口，关窗与退出前先交给 renderer 存或问；答应了才继续退出。
const windowCloseGuard = new WorkbenchWindowCloseGuard(
  () => app.quit(),
  process.platform,
  () => {
    pendingRelaunch = undefined
  }
)
let productAnalytics: WorkbenchProductAnalyticsReporter | undefined
let workbenchBrowserWebviewGate: Nullable<WorkbenchBrowserWebviewGate> = null
const pendingExternalPaths = collectExternalPathArguments(process.argv)

app.on('open-file', (event, path) => {
  event.preventDefault()
  dispatchExternalPaths([path])
})

const instanceLaunchData: WorkbenchInstanceLaunchData = {
  productName: WorkbenchApplicationName,
  executablePath: process.execPath,
  version: app.getVersion(),
  externalPaths: pendingExternalPaths,
}
const hasSingleInstanceLock = app.requestSingleInstanceLock(instanceLaunchData)
const deferredByWindowsUpdate =
  hasSingleInstanceLock && deferWorkbenchStartupForWindowsUpdate(pendingExternalPaths)
if (!hasSingleInstanceLock || deferredByWindowsUpdate) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv, workingDirectory, additionalData) => {
    const requested = parseWorkbenchInstanceLaunchData(additionalData)
    const requestedExecutable = requested && resolveRequestedExecutable(requested.executablePath)
    const paths = requested?.externalPaths ?? collectExternalPathArguments(argv, workingDirectory)
    if (shutdownStarted || requestedExecutable) {
      // 清理开始后 IPC 已陆续停用，打开的窗口也会一起退出。把这次启动交给下一个实例。
      pendingRelaunch ??= { execPath: process.execPath, paths: new Set() }
      for (const path of paths) pendingRelaunch.paths.add(path)
      if (requestedExecutable) {
        pendingRelaunch.execPath = requestedExecutable
        for (const path of windowManager?.getOpenProjectPaths() ?? [])
          pendingRelaunch.paths.add(path)
        if (!shutdownStarted) app.quit()
      }
      return
    }
    if (paths.length > 0) {
      dispatchExternalPaths(paths)
      return
    }

    windowManager?.activateOrCreateWindow()
  })
  app.once('will-quit', () => {
    if (!pendingRelaunch) return
    const { execPath, paths } = pendingRelaunch
    if (deferUpdateRelaunch?.(execPath, [...paths])) return
    const args = app.isPackaged ? [] : [app.getAppPath()]
    const userDataDir = app.commandLine.getSwitchValue('user-data-dir')
    if (userDataDir) args.push(`--user-data-dir=${userDataDir}`)
    app.relaunch({ execPath, args: [...args, ...paths] })
  })
}

const dataRootDir =
  hasSingleInstanceLock && !deferredByWindowsUpdate ? configureWorkbenchDataRoot() : null

function configureWorkbenchDataRoot(): Nullable<string> {
  if (WorkbenchIsDevelopmentRuntime || process.platform !== 'win32') return app.getPath('userData')
  try {
    const override = process.env['VELAROS_DATA_ROOT']?.trim()
    const root = override
      ? resolve(override)
      : prepareInstalledDataRoot(dirname(app.getPath('exe')))
    const sessionData = join(root, 'electron')
    mkdirSync(sessionData, { recursive: true })
    // Workbench 的聊天和编辑器设置包含 renderer localStorage，随产品数据一起保存。
    app.setPath('sessionData', sessionData)
    return root
  } catch (error) {
    Log.tag('WorkbenchStartup').caught('Workbench data directory is unavailable', error)
    app.exit(1)
    return null
  }
}

function getWorkbenchWindowTitle(projectName: Nullable<string>): string {
  return projectName || WorkbenchApplicationName
}

function createWorkbenchWindow(hub: WorkbenchProjectHub): BrowserWindow {
  const window = new BrowserWindow({
    width: WorkbenchWindowWidth,
    height: WorkbenchWindowHeight,
    minWidth: 900,
    minHeight: 600,
    icon: WorkbenchApplicationIconPath,
    show: false,
    autoHideMenuBar: process.platform !== 'darwin',
    backgroundColor: workbenchWindowBackground(),
    title: getWorkbenchWindowTitle(hub.getCurrentProject()?.name ?? null),
    ...nativeAppearance!.frameOptions(process.platform),
    webPreferences: {
      sandbox: false,
      webviewTag: true,
      // electron-vite 对 type:module 应用输出 ESM preload（.mjs）。
      preload: join(__dirname, '../preload/index.mjs'),
    },
  })

  if (process.platform === 'win32') nativeAppearance!.registerCaptionWindow(window)

  installWorkbenchExternalNavigation(
    (handler) => window.webContents.setWindowOpenHandler(handler),
    (url) => shell.openExternal(url),
    (url, error) => {
      Log.tag('WorkbenchExternalNavigation').warn('open_external_failed', { url, error })
    }
  )
  window.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    if (
      !workbenchBrowserWebviewGate?.allowsAttachment() ||
      !prepareWorkbenchWebviewAttachment(webPreferences, params)
    )
      event.preventDefault()
  })
  window.webContents.on('did-attach-webview', (_event, guestContents) => {
    if (!workbenchBrowserWebviewGate?.track(guestContents)) return
    agentIpc?.track(guestContents, window.webContents.id)
    installWorkbenchExternalNavigation(
      (handler) => guestContents.setWindowOpenHandler(handler),
      (url) => shell.openExternal(url),
      (url, error) => {
        Log.tag('WorkbenchExternalNavigation').warn('open_guest_external_failed', { url, error })
      }
    )
    guestContents.on('will-navigate', (event, url) => {
      if (!normalizeWorkbenchBrowserPageUrl(url)) event.preventDefault()
    })
  })
  agentIpc?.track(window.webContents, window.webContents.id)
  installWorkbenchEditorZoom(window)
  installWorkbenchWindowState(window)
  windowCloseGuard.install(window)

  // 原生窗口标题跟随项目枢纽，页面标题不能覆盖它。
  window.on('page-title-updated', (event) => {
    event.preventDefault()
  })

  const unsubscribeTitleSync = hub.onStateChanged((state) => {
    if (window.isDestroyed()) return

    window.setTitle(getWorkbenchWindowTitle(state.currentProject?.name ?? null))
  })
  window.on('closed', unsubscribeTitleSync)

  window.on('ready-to-show', () => {
    window.show()
  })

  const rendererUrl = process.env['ELECTRON_RENDERER_URL']
  if (rendererUrl) {
    void window.loadURL(rendererUrl)
  } else {
    void window.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return window
}

if (dataRootDir)
  void app.whenReady().then(async () => {
    if (WorkbenchIsDevelopmentRuntime) app.dock?.setIcon(WorkbenchApplicationIconPath)
    nativeAppearance = new WorkbenchNativeAppearance({
      file: join(dataRootDir, 'native-appearance.json'),
      nativeTheme,
      windows: workbenchWindows,
    })
    const disposeBrowserPermissionPolicy = installWorkbenchBrowserDefaultPermissionPolicy(
      session.fromPartition(WorkbenchBrowserPartition),
      { isInteractiveGuest: (guest) => workbenchBrowserWebviewGate?.ownsGuest(guest) === true }
    )
    const websiteMarket = resolveVelarOSOfficialWebsiteMarket({
      configuredMarket: process.env['VELAROS_MARKET'],
      locale: app.getLocale(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    })
    const websiteOrigin = resolveVelarOSOfficialWebsiteOrigin(websiteMarket)
    productAnalytics = await WorkbenchProductAnalyticsReporter.create({
      dataRoot: dataRootDir,
      appVersion: app.getVersion(),
      fetchImpl: fetchThroughWorkbenchSystemProxy,
      isActive: () =>
        workbenchWindows().some(
          (window) =>
            !window.isDestroyed() &&
            window.isVisible() &&
            !window.isMinimized() &&
            window.isFocused()
        ),
    }).catch(() => undefined)
    const disposeProductAnalyticsRuntime = installWorkbenchProductAnalyticsRuntime({
      dataRootDir,
      privacyDetailsUrl: resolveVelarOSOfficialWebsiteUrl(
        websiteMarket,
        '/privacy#product-improvement-data'
      ),
      reporter: productAnalytics,
    })
    const cloudEndpoints = createWorkbenchCloudEndpointResolver(fetchThroughWorkbenchSystemProxy)
    const accountService = new WorkbenchAccountService(
      new WorkbenchSharedAccountStore(),
      (url) => shell.openExternal(url),
      cloudEndpoints,
      fetchThroughWorkbenchSystemProxy
    )
    const disposeAccountIpc = registerWorkbenchAccountIpc(accountService)
    // 界面里的调试浏览器（用户自己开的网页标签）：闸门只负责记下挂上来的页面，退出时一并关掉。
    workbenchBrowserWebviewGate = new WorkbenchBrowserWebviewGate()
    productAnalytics?.start()
    // 登录 shell 的环境全应用共用一份：Agent 的命令、外部引擎的命令行和 Git（连同提交钩子）都起在它里面。
    const shellEnvironment = createShellEnvironment()
    const providers = createDefaultWorkbenchMainCapabilityProviders(
      dataRootDir,
      {
        moveToTrash:
          process.platform === 'win32'
            ? (path) =>
                moveWorkbenchEntryToWindowsRecycleBin(
                  join(
                    app.isPackaged ? join(process.resourcesPath, 'windows-execution') : __dirname,
                    'workbench-recycle.exe'
                  ),
                  path
                )
            : (path) => shell.trashItem(path),
      },
      () => shellEnvironment.getEnvironment(),
      workbenchSystemProxy.environmentFor
    )
    // 上次运行留下的删除撤销副本：撤销记录只在内存里，重启后已对不上；删掉的东西在系统废纸篓里。
    void providers.parts.files.purgePreviousDeleteUndoCopies()
    // 共享同一份模型装配，等模型列表、补全或对话实际用到时再加载。
    const modelEnvironment = Object.freeze({ ...process.env })
    let modelComposition: Promise<ModelRuntimeCompositionApi> | undefined
    const getModelComposition = (): Promise<ModelRuntimeCompositionApi> => {
      modelComposition ??= import('@velaros-ai/velaros/model').then(
        ({ createModelRuntimeComposition }) => {
          const composition = createModelRuntimeComposition({
            environment: modelEnvironment,
            fetch: fetchThroughWorkbenchSystemProxy,
            providerCatalog: {
              attribution: {
                referer: websiteOrigin,
                title: WorkbenchProductName,
              },
            },
          })
          for (const providerId of ['velaros', 'velar-dev'] as const) {
            composition.velarCloudRuntime.registerProvider(providerId, {
              baseURL: accountService.getManagedModelBaseUrl(providerId),
              fetch: (input, init) => accountService.fetchManagedModel(providerId, input, init),
            })
          }
          return composition
        }
      )
      return modelComposition
    }
    const disposeModelIpc = registerWorkbenchModelIpc(
      async () => (await getModelComposition()).providerModelCatalogService,
      dataRootDir,
      accountService
    )
    // 本机 shell 宿主全应用共用：Agent 起的后台任务才能活过一轮运行；交互式命令跑在 node-pty 的真终端里。
    const shellHosts = new WorkbenchShellHostRegistry(shellEnvironment, loadWorkbenchShellTerminal)
    const syncAgentEdits = languageSyncOnAgentEdits(providers.language)
    // 长期记忆按项目划分，网页搜索连接在应用内共用。
    const memory = new WorkbenchMemoryService(
      join(velarosSharedResources.dataRoot(), 'memory', 'projects')
    )
    const webPages = new WorkbenchWebSearchPages()
    const webSearchSettings = new WorkbenchWebSearchSettingsService(
      new WorkbenchModelCredentialStore(join(dataRootDir, 'web-search')),
      fetchThroughWorkbenchSystemProxy
    )
    // Agent 浏览器（与 Desktop 同一套运行时）：运行时一个进程一份；页面发起的权限请求交给运行时变成模型处理的待办，
    // 无人管理的一律拒绝。
    const browserService = new WorkbenchBrowserService({
      createRuntime: (callbacks) =>
        createElectronBrowserRuntime({
          ...callbacks,
          registerPermissionRequestHandler: (electronSession, handler) =>
            registerWorkbenchBrowserRuntimePermissionHandler(electronSession, handler),
          resolvePermissionRequest: () => false,
          resolveUnmanagedPermissionRequest: () => false,
          selectWebAuthnAccount: async () => null,
        }),
      siteWorkspaceRoot: providers.parts.storagePaths.getBrowserSitesDir(),
      backgroundPages: new WorkbenchBrowserBackgroundPages(),
      resolveGuest: (webContentsId) => webContents.fromId(webContentsId) ?? null,
    })
    const executionEnvironment = await openWorkbenchEnvironment(dataRootDir)
    const nodePackagesDirectory = app.isPackaged
      ? join(process.resourcesPath, 'node-runtime')
      : undefined
    const platformConversationRuntime = createWorkbenchConversationRuntime({
      confirmSkill: async (detail, language, signal) =>
        (await dialog.showMessageBox(skillConfirmation(detail, language, signal))).response === 1,
      resizeImage: createImageRasterResizer(nativeImage.createFromBuffer),
      sessions: (request) => sessionPeers?.peers.forSession(request),
      workbenchAgent: (request, onPause, resumeEventId) => {
        const host = agentIpc?.host
        if (!host) return undefined
        if (resumeEventId) host.resumeFromChat(request.projectRoot, resumeEventId)
        const progress: AgentProgress[] = []
        const editorSaves: AgentEditorSave[] = []
        const calls = new Set<Promise<unknown>>()
        const client = {
          id: randomUUID(),
          name: 'VelarOS',
          projectRoot: request.projectRoot,
          conversationId: request.sessionId,
          onPause,
          onProgress: (entry: AgentProgress) => {
            progress.push(entry)
          },
          onEditorSave: (save: AgentEditorSave) => {
            editorSaves.push(save)
          },
        }
        return {
          call: async (method, input, signal, authorize, scope) => {
            const scopedClient = scope ? { ...client, id: client.id + ':' + scope, scope } : client
            const call = host.call(scopedClient, method, input, signal, authorize)
            calls.add(call)
            try {
              return await call
            } finally {
              calls.delete(call)
            }
          },
          close: () => {
            host.disconnect(client.id)
            host.disconnect(client.id + ':display')
            host.disconnect(client.id + ':workspace')
          },
          checkpoint: async () => {
            await Promise.allSettled(calls)
            return progress
          },
          editorSaves: async () => {
            await Promise.allSettled(calls)
            return editorSaves
          },
        }
      },
      nodeExecutable: resolveWorkbenchNodeExecutable(
        app.isPackaged ? process.resourcesPath : undefined
      ),
      resolvePython: executionEnvironment.selection,
      enableEnvironment: executionEnvironment.enabled,
      enableSkillCapture: executionEnvironment.skillCapture,
      onEnvironment: (event) => productAnalytics?.recordEnvironment(event),
      nodePackagesDirectory,
      shells: shellHosts,
      dataDir: providers.parts.storagePaths.getConversationRuntimeDir(),
      configure: createWorkbenchConversationConfiguration({
        resolve: async (...args) =>
          (await getModelComposition()).agentModelResolver.resolve(...args),
      }),
      environment: () => WorkbenchHostEnvironment,
      runChanges: providers.chatRunChanges,
      captureProjectHistory: (root, paths) =>
        providers.parts.files.captureProjectHistory(root, paths),
      // Agent 改完的文件当场告诉语言服务，别的文件里的诊断不等文件监听。
      projectFilesEdited: (ref, paths) => syncAgentEdits(ref.projectRoot, paths),
      projectRules: async (projectRoot) =>
        (await providers.workspace.projectRules(projectRoot)).files,
      memory: (workspace) => memory.forRun(workspace),
      webPages,
      searchApi: () => webSearchSettings.getApiConnection(),
      fetchSearchApi: fetchThroughWorkbenchSystemProxy,
      browser: browserService,
    })
    const codexFeature = new WorkbenchCodexFeature(dataRootDir, fetchThroughWorkbenchSystemProxy)
    const codexEngine = new CodexEngine(shellEnvironment, app.getVersion(), codexFeature)
    const engineConversationRuntime = new WorkbenchEngineConversationRuntime({
      engines: [codexEngine],
      sessions: new WorkbenchEngineSessionStore(dataRootDir),
      projectFilesEdited: (ref, paths) => syncAgentEdits(ref.projectRoot, paths),
    })
    const conversationRecovery = new WorkbenchConversationRecovery(
      join(providers.parts.storagePaths.getChatHistoryBackupsDir(), 'events')
    )
    const conversationRuntime = createWorkbenchConversationDispatcher(
      platformConversationRuntime,
      engineConversationRuntime,
      conversationRecovery
    )
    windowManager = new WorkbenchWindowManager(dataRootDir, {
      gitProxyEnvironment: workbenchSystemProxy.environmentFor,
      createBrowserWindow: createWorkbenchWindow,
      createLightWindow: (path) => {
        const window = createAuxiliaryWindow(
          null,
          `${basename(path)} — VelarOS Light`,
          { width: 900, height: 650, minWidth: 480, minHeight: 320 },
          'light'
        )
        installWorkbenchEditorZoom(window)
        windowCloseGuard.install(window)
        window.once('ready-to-show', () => window.show())
        loadAuxiliaryWindow(window, { view: WorkbenchLightWindowQuery })
        return window
      },
      hasRunningConversation: conversationRuntime.hasRunningConversation,
      onLastProjectClosed: () => app.quit(),
      releaseProjectResources: async (ownerId, projectRoot) => {
        const releases = {
          agent: () => agentIpc?.host.revokeWindow(ownerId),
          peers: () => sessionPeers?.releaseProject(projectRoot),
          watchers: () => watchIpc.closeSubscriptionsForSender(ownerId),
          // 先登记调试关闭，再登记终端关闭；两者都保留到实际收束。
          debugger: () => providers.parts.debug.closeSessionsForOwner(ownerId),
          commands: () => fsIpc.cancelCommandsForSender(ownerId),
          terminal: () => providers.parts.terminal.closeSessionsForOwner(ownerId),
          language: () => providers.language.invalidateProject({ projectRoot }),
          // 窗口关掉或切走项目：这个项目里还在跑的对话一并停下，浏览器页面一并离站。
          conversation: () => {
            if (!shutdownStarted) return conversationRuntime.cancelProject(projectRoot)
          },
          browser: () => browserService.releaseProject(projectRoot),
          searches: () => fsIpc.cancelContentSearchesForSender(ownerId),
        }
        await Promise.all(
          Object.entries(releases).map(async ([resource, release]) => {
            try {
              await release()
            } catch (error) {
              console.error(
                '[workbench-app] failed to release project resource',
                { resource, ownerId, projectRoot },
                error
              )
            }
          })
        )
      },
    })
    registerWorkbenchGitIpc(
      providers.git,
      providers.chatRunChanges,
      () => shellEnvironment.refresh(),
      windowManager,
      getModelComposition
    )
    const createAuxiliaryWindow = (
      owner: Nullable<BrowserWindow>,
      title: string,
      dimensions = { width: 1040, height: 720, minWidth: 640, minHeight: 480 },
      kind: 'standard' | 'light' = 'standard'
    ): BrowserWindow => {
      const settings = new BrowserWindow({
        ...dimensions,
        parent: owner ?? undefined,
        modal: false,
        ...nativeAppearance!.frameOptions(process.platform, kind === 'standard'),
        show: false,
        autoHideMenuBar: true,
        backgroundColor: workbenchWindowBackground(),
        icon: WorkbenchApplicationIconPath,
        title,
        webPreferences: {
          preload: join(__dirname, '../preload/index.mjs'),
          sandbox: false,
          contextIsolation: true,
          nodeIntegration: false,
          webviewTag: false,
        },
      })
      if (process.platform === 'win32') nativeAppearance!.registerCaptionWindow(settings)
      installWorkbenchWindowState(settings)
      settings.setMenu(null)
      installWorkbenchExternalNavigation(
        (handler) => settings.webContents.setWindowOpenHandler(handler),
        (url) => shell.openExternal(url)
      )
      settings.webContents.on('will-navigate', (event) => event.preventDefault())
      if (owner) agentIpc?.track(settings.webContents, owner.webContents.id)
      return settings
    }
    const loadAuxiliaryWindow = (settings: BrowserWindow, query: Record<string, string>): void => {
      const rendererUrl = process.env['ELECTRON_RENDERER_URL']
      if (rendererUrl) {
        const target = new URL(rendererUrl)
        for (const [key, value] of Object.entries(query)) target.searchParams.set(key, value)
        void settings.loadURL(target.href)
      } else
        void settings.loadFile(join(__dirname, '../renderer/index.html'), {
          query,
        })
    }
    const settingsWindows = new WorkbenchSettingsWindows({
      windows: windowManager,
      createWindow: (owner) => {
        const window = createAuxiliaryWindow(owner, 'VelarOS ADE Settings')
        window.setMaximizable(false)
        window.setFullScreenable(false)
        // Windows minimizes owned windows into small desktop tiles instead of the taskbar.
        if (process.platform === 'win32') window.setMinimizable(false)
        return window
      },
      loadWindow: (window, target) => {
        const query: Record<string, string> = { view: WorkbenchSettingsWindowQuery }
        if (target) query[WorkbenchSettingsTargetQuery] = target
        loadAuxiliaryWindow(window, query)
      },
    })
    agentIpc = registerWorkbenchAgentIpc(windowManager, settingsWindows, (notice) =>
      platformConversationRuntime.recordAgentEditUndo(notice)
    )
    const localAgentServer = startWorkbenchAgentLocalServer({
      host: agentIpc.host,
      endpointFile: join(dataRootDir, 'workbench-agent.json'),
      approve: async (projectRoot, clientName, signal) => {
        const sender = windowManager?.getWebContentsForProject(projectRoot)
        const owner = sender && windowManager?.getWindowForWebContents(sender)
        if (!sender || !owner || signal.aborted) return false
        const result = await dialog.showMessageBox(owner, {
          type: 'question',
          title: 'Connect an ADE Agent',
          message: `Allow ${clientName} to operate this ADE project?`,
          detail: `${projectRoot}\n\nThe client can inspect and navigate the IDE, read editor buffers, and request approval for edits, settings changes, and project commands. Press Esc to pause its control.`,
          buttons: ['Decline', 'Allow'],
          defaultId: 0,
          cancelId: 0,
          signal,
        })
        if (result.response !== 1 || signal.aborted) return false
        return windowManager?.getWebContentsForProject(projectRoot) === sender
      },
    }).catch((error: unknown) => {
      Log.tag('WorkbenchAgent').warn('Could not start the local Workbench Agent endpoint', {
        error,
      })
      return undefined
    })
    ipcMain.handle(WorkbenchSettingsWindowChannels.open, (event, target: unknown) => {
      if (target !== undefined && target !== 'model')
        throw new AppError('VALIDATION', 'Unknown settings destination.')
      settingsWindows.open(event.sender, target)
    })
    ipcMain.handle(WorkbenchSettingsWindowChannels.ready, (event) => {
      if (event.senderFrame !== event.sender.mainFrame)
        throw new AppError('PERMISSION', 'Settings readiness requires the main settings frame.')
      settingsWindows.ready(event.sender)
    })
    ipcMain.handle(WorkbenchSettingsWindowChannels.close, (event) =>
      settingsWindows.close(event.sender)
    )
    ipcMain.handle(WorkbenchSettingsWindowChannels.exitProject, (event) =>
      settingsWindows.exitProject(event.sender)
    )
    const assertSettingsSender = (event: IpcMainInvokeEvent): void => {
      if (event.senderFrame !== event.sender.mainFrame)
        throw new AppError('PERMISSION', 'Settings require the main settings frame.')
      settingsWindows.assertSettingsWindow(event.sender)
    }
    ipcMain.handle(WorkbenchSettingsWindowChannels.getCodexFeature, (event) =>
      callWithEnvelope(async () => {
        assertSettingsSender(event)
        const state = await codexFeature.state()
        return { ...state, services: await codexEngine.services() }
      })
    )
    ipcMain.handle(WorkbenchSettingsWindowChannels.updateCodexFeature, (event, value: unknown) =>
      callWithEnvelope(async () => {
        assertSettingsSender(event)
        const action = readWorkbenchCodexFeatureAction(value)
        const state = await codexFeature.update(action)
        codexEngine.configurationChanged()
        engineConversationRuntime.invalidateStatus('codex')
        for (const window of workbenchWindows()) {
          if (!window.webContents.isDestroyed())
            window.webContents.send(WorkbenchSettingsWindowChannels.codexFeatureChanged)
        }
        return state
      })
    )
    ipcMain.handle(WorkbenchSettingsWindowChannels.getExecutionEnvironment, (event) =>
      callWithEnvelope(async () => {
        assertSettingsSender(event)
        return executionEnvironment.state()
      })
    )
    ipcMain.handle(
      WorkbenchSettingsWindowChannels.updateExecutionEnvironment,
      (event, action: unknown) =>
        callWithEnvelope(async () => {
          assertSettingsSender(event)
          if (action === 'capture-on' || action === 'capture-off')
            return executionEnvironment.updateSkillCapture(action === 'capture-on')
          if (typeof action !== 'boolean')
            throw new AppError('VALIDATION', 'Expected an environment preference')
          return executionEnvironment.update(action)
        })
    )
    ipcMain.handle(WorkbenchSettingsWindowChannels.getWebSearch, (event) => {
      assertSettingsSender(event)
      return webSearchSettings.getSettings()
    })
    ipcMain.handle(WorkbenchSettingsWindowChannels.updateWebSearch, (event, value: unknown) =>
      callWithEnvelope(async () => {
        assertSettingsSender(event)
        return webSearchSettings.update(value)
      })
    )
    const historyWindows = new WorkbenchHistoryWindows({
      windows: windowManager,
      createWindow: (owner) => {
        const window = createAuxiliaryWindow(owner, 'File History', {
          width: 1120,
          height: 760,
          minWidth: 760,
          minHeight: 480,
        })
        installWorkbenchEditorZoom(window)
        return window
      },
      loadWindow: (window) => loadAuxiliaryWindow(window, { view: WorkbenchHistoryWindowQuery }),
    })
    ipcMain.handle(WorkbenchHistoryWindowChannels.open, (event, file) =>
      historyWindows.open(event.sender, file)
    )
    ipcMain.handle(WorkbenchHistoryWindowChannels.state, (event) =>
      historyWindows.getState(event.sender)
    )
    ipcMain.handle(WorkbenchHistoryWindowChannels.synchronize, (event, update) =>
      historyWindows.synchronize(event.sender, update)
    )
    ipcMain.handle(WorkbenchHistoryWindowChannels.close, (event) =>
      historyWindows.close(event.sender)
    )
    ipcMain.handle(WorkbenchHistoryWindowChannels.restore, (event, request) =>
      historyWindows.restore(event.sender, request)
    )
    ipcMain.handle(WorkbenchHistoryWindowChannels.restoreResolved, (event, response) =>
      historyWindows.resolveRestore(event.sender, response)
    )
    // 项目准入由同一个窗口 record 持有；先完成真实 owner，再注册会新建资源的入口。
    registerWorkbenchTerminalIpc(providers.parts.terminal, windowManager)
    const disposeDebugIpc = registerWorkbenchDebugIpc(providers.parts.debug, windowManager)
    const watchIpc = registerWorkbenchWatchIpc(providers.watch, windowManager)
    const disposeWorkspaceIpc = registerWorkbenchWorkspaceIpc(providers.workspace, windowManager)
    registerWorkbenchLanguageServiceIpc(
      providers.language,
      new WorkbenchInlineCompletionGenerator(undefined, getModelComposition),
      windowManager
    )
    const sessionPeers = registerWorkbenchSessionPeersIpc({
      runtime: conversationRuntime,
      recovery: conversationRecovery,
      windows: windowManager,
    })
    const disposeConversationIpc = registerWorkbenchConversationIpc({
      runtime: conversationRuntime,
      recovery: conversationRecovery,
      windows: windowManager,
      backupDir: () => providers.parts.storagePaths.getChatHistoryBackupsDir(),
      analytics: productAnalytics,
    })
    const disposeAgentProcessesIpc = registerWorkbenchAgentProcessesIpc({
      shells: shellHosts,
      windows: windowManager,
    })
    const disposeMemoryIpc = registerWorkbenchMemoryIpc({ memory, windows: windowManager })
    const disposeBrowserIpc = registerWorkbenchBrowserIpc({
      browser: browserService,
      windows: windowManager,
    })
    const fsIpc = registerWorkbenchFsIpc(
      providers.fileSystem,
      providers.parts,
      windowManager,
      languageSyncOnUserWrites(providers.language)
    )
    registerProjectHubIpc(windowManager, new WorkbenchProjectRegistry(dataRootDir))
    registerWorkbenchWindowStateIpc(
      nativeAppearance,
      (sender) =>
        !!(
          windowManager?.getHubForWebContents(sender) ??
          windowManager?.getLightWindowForWebContents(sender)
        )
    )
    registerWorkbenchWindowCloseIpc(windowCloseGuard)
    app.on('before-quit', (event) => {
      if (shutdownStarted) return
      // 有未保存改动的窗口先存或问过用户：都答应了才开始收拾。先收拾再关窗的话，用户在确认框里点了
      // 取消，窗口还开着，IPC 与子进程却已经停了。
      if (windowCloseGuard.holdQuit()) {
        event.preventDefault()
        return
      }

      shutdownStarted = true
      agentIpc?.dispose()
      agentIpc = undefined
      settingsWindows.dispose()
      ipcMain.removeHandler(WorkbenchSettingsWindowChannels.ready)
      ipcMain.removeHandler(WorkbenchSettingsWindowChannels.getWebSearch)
      ipcMain.removeHandler(WorkbenchSettingsWindowChannels.updateWebSearch)
      historyWindows.dispose()
      event.preventDefault()
      // Electron 不等待 async listener：第一次 before-quit 必须拦住退出，待子进程与 worker
      // 真正收口后再触发第二次 quit；shutdownStarted 让第二次事件直接放行。
      watchIpc.dispose()
      workbenchBrowserWebviewGate?.dispose()
      workbenchBrowserWebviewGate = null
      disposeAccountIpc()
      disposeModelIpc()
      sessionPeers?.dispose()
      disposeConversationIpc()
      disposeAgentProcessesIpc()
      disposeMemoryIpc()
      disposeBrowserIpc()
      browserService.close()
      disposeWorkspaceIpc()
      const analyticsClosing = disposeProductAnalyticsRuntime()
      disposeDebugIpc()
      void Promise.allSettled([
        fsIpc.cancelCommands(),
        providers.parts.debug.closeAllSessions(),
        providers.parts.terminal.closeAllSessions(),
        providers.language.dispose(),
        providers.workspace.dispose(),
        // 先停对话（运行时关闭时释放脚本子进程与存储），再停 Agent 起的后台任务。
        conversationRuntime.close().finally(() => shellHosts.dispose()),
        analyticsClosing.finally(() => productAnalytics?.dispose()),
        fsIpc.cancelContentSearches(),
        localAgentServer.then((close) => close?.()),
      ])
        .then((results) => {
          const failures = results.flatMap((result, index) =>
            result.status === 'rejected'
              ? [
                  {
                    operation: [
                      'commands',
                      'debug',
                      'terminal',
                      'language',
                      'workspace',
                      'conversation',
                      'analytics',
                      'searches',
                      'agent',
                    ][index],
                    error: result.reason,
                  },
                ]
              : []
          )
          if (failures.length > 0) {
            Log.tag('WorkbenchShutdown').warn('shutdown_cleanup_failed', { failures })
          }
        })
        .finally(() => {
          disposeBrowserPermissionPolicy()
          app.quit()
        })
    })

    deferUpdateRelaunch = installWorkbenchUpdateRuntime(
      dataRootDir,
      fetchThroughWorkbenchSystemProxy,
      cloudEndpoints,
      // Core updates no longer require an offline Python archive in user data.
      async () => true,
      accountService.fetchRelease.bind(accountService)
    )
    setWorkbenchSystemLanguageSource(() => app.getPreferredSystemLanguages()[0] ?? app.getLocale())
    installProjectHubMenu(windowManager)
    installWorkbenchWindowsJumpList(windowManager)
    if (pendingExternalPaths.length > 0) {
      const paths = pendingExternalPaths.splice(0)
      const result = windowManager.openExternalPaths(paths)
      if (result.opened.length === 0 && result.openedFiles.length === 0)
        windowManager.createWindow()
    } else {
      windowManager.createWindow()
    }

    app.on('activate', () => {
      if (workbenchWindows().length === 0) {
        windowManager?.createWindow()
      }
    })
  })

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

export { createWorkbenchWindow }

function dispatchExternalPaths(paths: readonly string[]): void {
  const externalPaths = paths.filter((path) => validateExternalPathArgument(path))
  if (externalPaths.length === 0) return

  if (!windowManager) {
    pendingExternalPaths.push(...externalPaths)
    return
  }

  void windowManager.openExternalPaths(externalPaths)
}

function resolveRequestedExecutable(path: string): Nullable<string> {
  const currentExecutablePath = resolve(process.execPath)
  const requestedExecutablePath = resolve(path)
  const normalize = (path: string): string =>
    process.platform === 'win32' ? path.toLowerCase() : path
  if (normalize(requestedExecutablePath) === normalize(currentExecutablePath)) return null
  if (normalize(basename(requestedExecutablePath)) !== normalize(basename(currentExecutablePath)))
    return null
  try {
    return statSync(requestedExecutablePath).isFile() ? requestedExecutablePath : null
  } catch {
    return null
  }
}

function parseWorkbenchInstanceLaunchData(value: unknown): Nullable<WorkbenchInstanceLaunchData> {
  if (typeof value !== 'object' || value === null) return null
  const data = value as Partial<WorkbenchInstanceLaunchData>
  if (
    data.productName !== WorkbenchApplicationName ||
    typeof data.executablePath !== 'string' ||
    typeof data.version !== 'string' ||
    !Array.isArray(data.externalPaths) ||
    !data.externalPaths.every((path) => typeof path === 'string')
  )
    return null

  return {
    productName: WorkbenchApplicationName,
    executablePath: data.executablePath,
    version: data.version,
    externalPaths: data.externalPaths.filter((path) => validateExternalPathArgument(path)),
  }
}

function collectExternalPathArguments(
  argv: readonly string[],
  workingDirectory = process.cwd()
): string[] {
  const userArguments = argv.slice(app.isPackaged ? 1 : 2)
  const paths: string[] = []
  const seen = new Set<string>()

  for (const argument of userArguments) {
    if (!argument || argument.startsWith('-')) continue
    const path = resolve(workingDirectory, argument)
    if (seen.has(path) || !validateExternalPathArgument(path)) continue
    seen.add(path)
    paths.push(path)
  }
  return paths
}

function validateExternalPathArgument(path: string): boolean {
  try {
    const stat = statSync(path)
    return stat.isDirectory() || stat.isFile()
  } catch {
    return false
  }
}
