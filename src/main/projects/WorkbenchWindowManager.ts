import { existsSync, realpathSync, type Stats, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

import { type BaseWindow, BrowserWindow, dialog, type WebContents } from 'electron'
import { execa } from 'execa'

import { AppError } from '@velaros-ai/velaros/core/error'

import {
  type WorkbenchOpenedProject,
  type WorkbenchProjectCloneResult,
  type WorkbenchProjectCreateResult,
  type WorkbenchProjectDropResult,
  WorkbenchProjectHubChannels,
  type WorkbenchProjectHubMenuCommand,
  type WorkbenchProjectHubState,
  type WorkbenchProjectOpenResult,
  type WorkbenchProjectSwitchResult,
  type WorkbenchRecentProject,
} from '../../shared/projectHub'
import {
  WorkbenchLightWindowChannels,
  type WorkbenchLightWindowState,
} from '../../shared/workbenchLightWindow'
import { workbenchMainText } from '../i18n/workbenchMainMessages'
import type { WorkbenchProxyEnvironment } from '../model/WorkbenchSystemHttpTransport'

import { validateProjectDirectory, WorkbenchProjectHub } from './ProjectHub'
import { pickDirectory } from './ProjectPicker'
import { RecentProjectsStore } from './RecentProjectsStore'

interface WorkbenchWindowRecord {
  hub: WorkbenchProjectHub
  window: BrowserWindow
  unsubscribeHub: () => void
}

interface WorkbenchLightWindowRecord {
  window: BrowserWindow
  paths: Map<number, string>
  revision: number
  reveal: WorkbenchLightWindowState['reveal']
}

interface WorkbenchWindowManagerOptions {
  createBrowserWindow: (hub: WorkbenchProjectHub) => BrowserWindow
  createLightWindow: (path: string) => BrowserWindow
  gitProxyEnvironment?: WorkbenchProxyEnvironment
  hasRunningConversation?: (projectRoot: string) => boolean
  releaseProjectResources?: (ownerId: number, projectRoot: string) => Promise<void>
  onLastProjectClosed?: () => void
}

type WorkbenchWindowManagerListener = () => void

/**
 * 独立 Workbench 的多窗口项目所有权：一个 BrowserWindow 只拥有一个项目，多个项目通过
 * 多个窗口并行。项目路径全局去重；再次打开已存在的根时只聚焦原窗口，不创建第二份
 * Git / LSP / terminal / Agent 上下文。
 */
export class WorkbenchWindowManager {
  private readonly store: RecentProjectsStore
  private readonly records = new Map<number, WorkbenchWindowRecord>()
  private readonly auxiliaryWindows = new Map<number, { ownerId: number; window: BrowserWindow }>()
  private light: Nullable<WorkbenchLightWindowRecord> = null
  private nextLightFileId = 0
  private readonly listeners = new Set<WorkbenchWindowManagerListener>()

  constructor(
    dataRootDir: string,
    private readonly options: WorkbenchWindowManagerOptions
  ) {
    this.store = new RecentProjectsStore(dataRootDir)
  }

  public createWindow(initialProjectPath?: string): BrowserWindow {
    const hub = new WorkbenchProjectHub(this.store)
    if (initialProjectPath) {
      const opened = hub.openProjectPath(initialProjectPath)
      if (!opened.ok) {
        throw new Error(`Cannot create Workbench window for project: ${initialProjectPath}`)
      }
    }

    const window = this.options.createBrowserWindow(hub)
    const ownerId = window.webContents.id
    const unsubscribeHub = hub.onStateChanged((state) => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(WorkbenchProjectHubChannels.stateChanged, state)
      }
      this.emitChanged()
    })
    this.records.set(ownerId, {
      hub,
      window,
      unsubscribeHub,
    })

    window.once('closed', () => {
      const record = this.records.get(ownerId)
      if (!record) return

      this.records.delete(ownerId)
      record.unsubscribeHub()
      const projectRoot = record.hub.getState().currentProject?.path
      if (projectRoot) {
        void this.releaseProjectResources(ownerId, projectRoot)
        this.quitAfterLastProjectClosed()
      }
      this.emitChanged()
    })
    window.on('focus', () => this.emitChanged())

    this.refreshRecentProjectsExcept(hub)
    this.emitChanged()
    return window
  }

  public getHubForWebContents(sender: WebContents): Nullable<WorkbenchProjectHub> {
    return this.getRecord(sender)?.hub ?? null
  }

  public updateProjectName(sender: WebContents, path: string, name: string): void {
    const hub = this.getHubForWebContents(sender)
    if (hub?.updateProjectName(path, name)) this.refreshRecentProjectsExcept(hub)
  }

  /** Attach a trusted application surface to the owner's existing project, without a second runtime. */
  public registerAuxiliaryWindow(owner: WebContents, window: BrowserWindow): void {
    const record = this.getRecord(owner)
    if (!record || record.window.isDestroyed())
      throw new AppError('PERMISSION', 'Missing owner window')
    const id = window.webContents.id
    this.auxiliaryWindows.set(id, { ownerId: record.window.webContents.id, window })
    const unsubscribe = record.hub.onStateChanged((state) => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(WorkbenchProjectHubChannels.stateChanged, state)
      }
    })
    const closeWithOwner = (): void => {
      if (!window.isDestroyed()) window.close()
    }
    record.window.once('closed', closeWithOwner)
    window.once('closed', () => {
      this.auxiliaryWindows.delete(id)
      unsubscribe()
      record.window.removeListener('closed', closeWithOwner)
    })
  }

  /** 新资源必须在自身 pending 登记之前同步通过本窗的唯一项目准入。 */
  public assertProjectForWebContents(sender: WebContents, requestedRoot: string): void {
    const record = this.getRecord(sender)
    const project = record?.hub.getCurrentProject()
    if (!record || !project || record.window.isDestroyed() || sender.isDestroyed())
      throw new AppError('PERMISSION', 'The window has no active project')
    if (resolve(requestedRoot) !== project.path)
      throw new AppError('PERMISSION', 'The requested project is not owned by this window')
  }

  public getWindowForWebContents(sender: WebContents): Nullable<BrowserWindow> {
    return this.getRecord(sender)?.window ?? null
  }

  public getFocusedWindow(): Nullable<BrowserWindow> {
    const focused = BrowserWindow.getFocusedWindow()
    if (focused && focused === this.light?.window) return focused
    return this.getFocusedRecord()?.window ?? this.light?.window ?? null
  }

  public getLightWindowForWebContents(sender: WebContents): Nullable<BrowserWindow> {
    return this.getLightRecord(sender)?.window ?? null
  }

  public getLightFilePath(sender: WebContents, id: number): Nullable<string> {
    return this.getLightRecord(sender)?.paths.get(id) ?? null
  }

  public getLightWindowState(sender: WebContents): Nullable<WorkbenchLightWindowState> {
    const record = this.getLightRecord(sender)
    return record ? this.lightWindowState(record) : null
  }

  public async pickLightFiles(sender: WebContents): Promise<void> {
    const record = this.getLightRecord(sender)
    if (!record) throw new AppError('PERMISSION', 'Missing Light window')
    const result = await dialog.showOpenDialog(record.window, {
      properties: ['openFile', 'multiSelections'],
    })
    if (!result.canceled && this.getLightRecord(sender) === record) {
      this.openExternalPaths(result.filePaths, record.window)
    }
  }

  public closeLightFiles(sender: WebContents, ids: number[]): void {
    const record = this.getLightRecord(sender)
    if (!record) throw new AppError('PERMISSION', 'Missing Light window')
    for (const id of ids) record.paths.delete(id)
    if (record.reveal && !record.paths.has(record.reveal.id)) record.reveal = null
    record.revision += 1
    this.publishLightWindowState(record)
  }

  public getFocusedState(): WorkbenchProjectHubState {
    return this.getFocusedRecord()?.hub.getState() ?? emptyProjectHubState()
  }

  /** 系统任务栏在没有窗口时也保留项目历史。 */
  public getRecentProjects(): WorkbenchRecentProject[] {
    return this.store.list().map((entry) => ({
      ...entry,
      missing: validateProjectDirectory(entry.path) !== null,
    }))
  }

  /** 打开着这个项目的窗口的 WebContents：项目路径全局去重，最多一个。 */
  public getWebContentsForProject(projectRoot: string): Nullable<WebContents> {
    const target = resolve(projectRoot)
    for (const record of this.records.values()) {
      const path = record.hub.getState().currentProject?.path
      if (path && resolve(path) === target && !record.window.isDestroyed())
        return record.window.webContents
    }
    return null
  }

  public getOpenProjectPaths(): string[] {
    return [...this.records.values()].flatMap((record) => {
      const path = record.hub.getState().currentProject?.path
      return path ? [path] : []
    })
  }

  public activateOrCreateWindow(): BrowserWindow {
    const window = this.getFocusedWindow() ?? this.createWindow()
    this.focusWindow(window)
    return window
  }

  public onChanged(listener: WorkbenchWindowManagerListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  public async openProjectViaDialog(
    targetWindow: Nullable<BrowserWindow>
  ): Promise<WorkbenchProjectOpenResult> {
    const picked = await pickDirectory(targetWindow, workbenchMainText('projects.pickOpen'))
    if (!picked) return { ok: false, reason: 'canceled' }

    return this.openProjectPath(targetWindow?.webContents ?? null, picked)
  }

  public async openProjectInNewWindowViaDialog(
    targetWindow: Nullable<BrowserWindow>
  ): Promise<WorkbenchProjectOpenResult> {
    const picked = await pickDirectory(
      targetWindow,
      workbenchMainText('projects.pickOpenInNewWindow')
    )
    if (!picked) return { ok: false, reason: 'canceled' }

    return this.openProjectPathInNewWindow(picked)
  }

  public openProjectPath(sender: Nullable<WebContents>, path: string): WorkbenchProjectOpenResult {
    const projectPath = resolve(path)
    const failure = validateProjectDirectory(projectPath)
    if (failure) {
      this.getRecord(sender)?.hub.refreshState()
      return { ok: false, reason: failure }
    }

    const existing = this.findProjectRecord(projectPath)
    if (existing) {
      const opened = existing.hub.openProjectPath(projectPath)
      this.focusWindow(existing.window)
      this.refreshRecentProjectsExcept(existing.hub)
      return opened
    }

    const target = this.getRecord(sender)
    if (!target || target.hub.getState().currentProject) {
      const window = this.createWindow(projectPath)
      this.focusWindow(window)
      const project = this.records.get(window.webContents.id)?.hub.getState().currentProject
      return project ? { ok: true, project } : { ok: false, reason: 'missing' }
    }

    const opened = target.hub.openProjectPath(projectPath)
    if (opened.ok) {
      this.focusWindow(target.window)
      this.refreshRecentProjectsExcept(target.hub)
    }
    return opened
  }

  /** 在原窗口重绑项目，旧项目资源在后台清理。 */
  public switchProjectPath(sender: WebContents, path: string): WorkbenchProjectSwitchResult {
    const target = this.getRecord(sender)
    if (!target) return { ok: false, reason: 'missing' }
    if (this.records.get(sender.id) !== target || sender.isDestroyed())
      return { ok: false, reason: 'canceled' }

    const projectPath = resolve(path)
    const failure = validateProjectDirectory(projectPath)
    if (failure) {
      target.hub.refreshState()
      return { ok: false, reason: failure }
    }

    const existing = this.findProjectRecord(projectPath)
    if (existing) {
      this.focusWindow(existing.window)
      return existing.hub.openProjectPath(projectPath)
    }

    const currentProject = target.hub.getCurrentProject()
    if (currentProject && this.options.hasRunningConversation?.(currentProject.path))
      return { ok: false, reason: 'conversation-running' }

    const opened = target.hub.openProjectPath(projectPath)
    if (opened.ok) {
      // 在处理新项目的 IPC 前，登记旧项目资源的终止，不等待退出回执。
      if (currentProject) void this.releaseProjectResources(sender.id, currentProject.path)
      this.focusWindow(target.window)
      this.refreshRecentProjectsExcept(target.hub)
    }
    return opened
  }

  public openProjectPathInNewWindow(path: string): WorkbenchProjectOpenResult {
    return this.openProjectPath(null, path)
  }

  public async cloneProjectInNewWindow(
    sender: WebContents,
    remoteUrl: string
  ): Promise<WorkbenchProjectCloneResult> {
    const normalizedRemote = normalizeGitRemote(remoteUrl)
    if (!normalizedRemote) return { ok: false, reason: 'invalid-remote' }

    const parent = await pickDirectory(
      this.getWindowForWebContents(sender),
      workbenchMainText('projects.pickCloneLocation')
    )
    if (!parent) return { ok: false, reason: 'canceled' }

    const projectPath = join(parent, normalizedRemote.projectName)
    if (existsSync(projectPath)) return { ok: false, reason: 'already-exists' }

    const environment = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    const env =
      (await this.options.gitProxyEnvironment?.(normalizedRemote.remoteUrl, environment)) ??
      environment
    const result = await execa('git', ['clone', '--', normalizedRemote.remoteUrl, projectPath], {
      env,
      reject: false,
      timeout: 120_000,
    })
    if (result.failed) {
      console.error('[workbench-app] failed to clone project', {
        projectPath,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
      })
      return { ok: false, reason: 'clone-failed' }
    }

    const opened = this.openProjectPathInNewWindow(projectPath)
    return opened.ok ? { ok: true, project: opened.project } : { ok: false, reason: 'clone-failed' }
  }

  public createProject(
    sender: WebContents,
    locationPath: string,
    name: string
  ): WorkbenchProjectCreateResult {
    const hub = this.getHubForWebContents(sender)
    if (!hub) return { ok: false, reason: 'io-error' }

    const created = hub.createProject(locationPath, name)
    if (!created.ok) return created

    const opened = this.openProjectPath(sender, created.project.path)
    return opened.ok ? { ok: true, project: opened.project } : { ok: false, reason: 'io-error' }
  }

  public removeRecentProject(sender: WebContents, path: string): WorkbenchProjectHubState {
    const hub = this.getHubForWebContents(sender)
    if (!hub) return emptyProjectHubState()

    const state = hub.removeRecentProject(path)
    this.refreshRecentProjectsExcept(hub)
    return state
  }

  /** 退出项目或账户都只释放当前项目并返回起手页；只有用户关闭最后一个窗口才退出应用。 */
  public returnToEntry(sender: WebContents): WorkbenchProjectHubState {
    const record = this.records.get(sender.id)
    if (!record || sender.isDestroyed()) return emptyProjectHubState()
    const projectRoot = record.hub.getCurrentProject()?.path
    const state = record.hub.closeProject()
    if (projectRoot) void this.releaseProjectResources(sender.id, projectRoot)
    return state
  }

  public openDroppedPaths(
    sender: WebContents,
    paths: readonly string[]
  ): WorkbenchProjectDropResult {
    return this.openResolvedExternalPaths(sender, paths)
  }

  public openExternalPaths(
    paths: readonly string[],
    targetWindow: Nullable<BrowserWindow> = this.getFocusedWindow()
  ): WorkbenchProjectDropResult {
    return this.openResolvedExternalPaths(targetWindow?.webContents ?? null, paths)
  }

  public acknowledgeFileOpen(sender: WebContents, id: number): WorkbenchProjectHubState {
    return this.getHubForWebContents(sender)?.acknowledgeFileOpen(id) ?? emptyProjectHubState()
  }

  private openResolvedExternalPaths(
    sender: Nullable<WebContents>,
    paths: readonly string[]
  ): WorkbenchProjectDropResult {
    const opened: WorkbenchOpenedProject[] = []
    const openedFiles: WorkbenchProjectDropResult['openedFiles'] = []
    const rejected: WorkbenchProjectDropResult['rejected'] = []
    const seen = new Set<string>()
    const openedProjectPaths = new Set<string>()

    for (const path of paths) {
      const externalPath = resolve(path)
      if (seen.has(externalPath)) continue
      seen.add(externalPath)

      let stat: Stats
      let realPath: string
      try {
        realPath = realpathSync(externalPath)
        stat = statSync(realPath)
      } catch {
        rejected.push({ path: externalPath, reason: 'missing' })
        continue
      }

      if (stat.isFile()) {
        if (!openedFiles.includes(realPath)) openedFiles.push(realPath)
        continue
      }

      if (!stat.isDirectory()) {
        rejected.push({ path: externalPath, reason: 'not-a-directory' })
        continue
      }

      const result = this.openProjectPath(sender, externalPath)
      if (result.ok) {
        if (!openedProjectPaths.has(result.project.path)) {
          openedProjectPaths.add(result.project.path)
          opened.push(result.project)
        }
      } else {
        rejected.push({ path: externalPath, reason: result.reason })
      }
    }

    if (openedFiles.length > 0) this.openLightFiles(openedFiles)
    return { opened, openedFiles, rejected }
  }

  private openLightFiles(paths: string[]): void {
    let record = this.light
    const existing = !!record && !record.window.isDestroyed()
    if (!record || !existing) {
      const window = this.options.createLightWindow(paths[0]!)
      record = { window, paths: new Map(), revision: 0, reveal: null }
      this.light = record
      window.once('closed', () => {
        if (this.light?.window !== window) return
        this.light = null
        this.emitChanged()
      })
      window.on('focus', () => this.emitChanged())
    }

    const ids = new Map([...record.paths].map(([id, path]) => [path, id]))
    const revision = ++record.revision
    for (const path of paths) {
      const id = ids.get(path) ?? ++this.nextLightFileId
      record.paths.set(id, path)
      record.reveal = { id, revision }
    }
    this.publishLightWindowState(record)
    if (existing) this.focusWindow(record.window)
  }

  private getLightRecord(sender: WebContents): Nullable<WorkbenchLightWindowRecord> {
    const record = this.light
    return record && !record.window.isDestroyed() && record.window.webContents === sender
      ? record
      : null
  }

  private lightWindowState(record: WorkbenchLightWindowRecord): WorkbenchLightWindowState {
    return {
      revision: record.revision,
      reveal: record.reveal,
      files: [...record.paths].map(([id, path]) => ({ id, path: path.split(sep).join('/') })),
    }
  }

  private publishLightWindowState(record: WorkbenchLightWindowRecord): void {
    if (!record.window.webContents.isDestroyed()) {
      record.window.webContents.send(
        WorkbenchLightWindowChannels.stateChanged,
        this.lightWindowState(record)
      )
    }
  }

  /** 只发给触发菜单的那个项目窗口；不是项目窗口（或已经关了）就什么也不做，不会新开窗口。 */
  public sendMenuCommandToWindow(
    target: Nullable<BaseWindow>,
    command: WorkbenchProjectHubMenuCommand
  ): void {
    const light = this.light?.window
    if (light && target === light && !light.isDestroyed()) {
      light.webContents.send(WorkbenchProjectHubChannels.menuCommand, command)
      return
    }
    const auxiliary = [...this.auxiliaryWindows.values()].find((entry) => entry.window === target)
    if (auxiliary) {
      if (command === 'close-editor' && !auxiliary.window.isDestroyed()) auxiliary.window.close()
      return
    }
    const record = [...this.records.values()].find((candidate) => candidate.window === target)
    if (!record || record.window.isDestroyed()) return

    record.window.webContents.send(WorkbenchProjectHubChannels.menuCommand, command)
  }

  public sendMenuCommand(command: WorkbenchProjectHubMenuCommand): void {
    const window = this.getFocusedWindow() ?? this.createWindow()
    if (window.webContents.isLoading()) {
      window.webContents.once('did-finish-load', () => {
        window.webContents.send(WorkbenchProjectHubChannels.menuCommand, command)
      })
      return
    }

    window.webContents.send(WorkbenchProjectHubChannels.menuCommand, command)
  }

  private getRecord(sender: Nullable<WebContents>): Nullable<WorkbenchWindowRecord> {
    if (!sender) return null
    return this.records.get(this.auxiliaryWindows.get(sender.id)?.ownerId ?? sender.id) ?? null
  }

  private getFocusedRecord(): Nullable<WorkbenchWindowRecord> {
    return (
      this.getRecord(BrowserWindow.getFocusedWindow()?.webContents ?? null) ??
      this.records.values().next().value ??
      null
    )
  }

  private findProjectRecord(projectPath: string): Nullable<WorkbenchWindowRecord> {
    for (const record of this.records.values()) {
      if (record.hub.getState().currentProject?.path === projectPath) return record
    }
    return null
  }

  private focusWindow(window: BrowserWindow): void {
    if (window.isMinimized()) window.restore()
    if (!window.isVisible()) window.show()
    window.focus()
  }

  private refreshRecentProjectsExcept(excludedHub: WorkbenchProjectHub): void {
    for (const { hub } of this.records.values()) {
      if (hub !== excludedHub) hub.refreshState()
    }
  }

  private async releaseProjectResources(ownerId: number, projectRoot: string): Promise<void> {
    try {
      await this.options.releaseProjectResources?.(ownerId, projectRoot)
    } catch (error) {
      console.error('[workbench-app] failed to release project resources', {
        error,
        ownerId,
        projectRoot,
      })
    }
  }

  private quitAfterLastProjectClosed(): void {
    if (!this.light && this.getOpenProjectPaths().length === 0) {
      this.options.onLastProjectClosed?.()
    }
  }

  private emitChanged(): void {
    for (const listener of this.listeners) listener()
  }
}

const GitRemoteMaxLength = 2_048
const GitRemoteProtocols = new Set(['git:', 'http:', 'https:', 'ssh:'])
const ScpLikeGitRemotePattern = /^[\w.-]+@[\w.-]+:[^\s]+$/u
const InvalidClonedProjectNamePattern = /[\\/:*?"<>|]/u

function normalizeGitRemote(
  remoteUrl: string
): Nullable<{ projectName: string; remoteUrl: string }> {
  const normalized = remoteUrl.trim()
  if (!normalized || normalized.length > GitRemoteMaxLength || /\s/u.test(normalized)) return null

  let pathPart = normalized
  if (!ScpLikeGitRemotePattern.test(normalized)) {
    try {
      const parsed = new URL(normalized)
      if (!GitRemoteProtocols.has(parsed.protocol) || !parsed.hostname) return null
      pathPart = parsed.pathname
    } catch {
      return null
    }
  } else {
    pathPart = normalized.slice(normalized.indexOf(':') + 1)
  }

  const rawName = pathPart.replace(/\/+$/u, '').split('/').at(-1) ?? ''
  const projectName = rawName.endsWith('.git') ? rawName.slice(0, -4) : rawName
  if (
    !projectName ||
    projectName.length > 80 ||
    projectName.startsWith('.') ||
    InvalidClonedProjectNamePattern.test(projectName)
  )
    return null

  return { projectName, remoteUrl: normalized }
}

function emptyProjectHubState(): WorkbenchProjectHubState {
  return { currentProject: null, recentProjects: [], pendingFileOpen: null }
}
