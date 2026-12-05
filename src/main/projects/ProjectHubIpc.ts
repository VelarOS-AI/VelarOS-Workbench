/**
 * 项目枢纽 IPC 装配：根据 event.sender 路由到对应窗口的项目状态。
 *
 * IPC 入参是边界外来数据，在此解析一次（非字符串一律按无效路径处理），枢纽服务内部只见类型。
 */
import { stat } from 'node:fs/promises'

import { BrowserWindow, ipcMain, shell } from 'electron'

import { AppError } from '@velaros-ai/velaros/core/error'

import { WorkbenchProjectHubChannels } from '../../shared/projectHub'
import { isWorkbenchAppLocale, setWorkbenchMainLocale } from '../i18n/workbenchMainLocale'
import { workbenchMainText } from '../i18n/workbenchMainMessages'

import { pickDirectory } from './ProjectPicker'
import type { WorkbenchProjectRegistry } from './WorkbenchProjectRegistry'
import type { WorkbenchWindowManager } from './WorkbenchWindowManager'

export function registerProjectHubIpc(
  windows: WorkbenchWindowManager,
  registry: WorkbenchProjectRegistry
): void {
  ipcMain.handle(
    WorkbenchProjectHubChannels.resolveRegistration,
    async (event, legacyProjects: unknown) => {
      const project = windows.getHubForWebContents(event.sender)?.getState().currentProject
      if (!project) throw new AppError('PERMISSION', 'The window has no active project')
      const registered = await registry.resolve(project.path, legacyProjects)
      windows.updateProjectName(event.sender, project.path, registered.name)
      return registered
    }
  )
  ipcMain.on(WorkbenchProjectHubChannels.setLocale, (_event, locale: unknown) => {
    if (isWorkbenchAppLocale(locale)) setWorkbenchMainLocale(locale)
  })

  ipcMain.handle(
    WorkbenchProjectHubChannels.getState,
    (event) => windows.getHubForWebContents(event.sender)?.getState() ?? emptyState()
  )

  ipcMain.handle(WorkbenchProjectHubChannels.openProjectDialog, (event) =>
    windows.openProjectViaDialog(BrowserWindow.fromWebContents(event.sender))
  )

  ipcMain.handle(WorkbenchProjectHubChannels.openProjectPath, (event, path: unknown) =>
    typeof path === 'string' && path.length > 0
      ? windows.openProjectPath(event.sender, path)
      : { ok: false as const, reason: 'missing' as const }
  )

  ipcMain.handle(WorkbenchProjectHubChannels.switchProjectPath, (event, path: unknown) =>
    typeof path === 'string' && path.length > 0
      ? windows.switchProjectPath(event.sender, path)
      : { ok: false as const, reason: 'missing' as const }
  )

  ipcMain.handle(WorkbenchProjectHubChannels.openProjectDialogInNewWindow, (event) =>
    windows.openProjectInNewWindowViaDialog(BrowserWindow.fromWebContents(event.sender))
  )

  ipcMain.handle(WorkbenchProjectHubChannels.openProjectPathInNewWindow, (_event, path: unknown) =>
    typeof path === 'string' && path.length > 0
      ? windows.openProjectPathInNewWindow(path)
      : { ok: false as const, reason: 'missing' as const }
  )

  ipcMain.handle(
    WorkbenchProjectHubChannels.cloneProjectInNewWindow,
    (event, remoteUrl: unknown) =>
      typeof remoteUrl === 'string'
        ? windows.cloneProjectInNewWindow(event.sender, remoteUrl)
        : { ok: false as const, reason: 'invalid-remote' as const }
  )

  ipcMain.handle(WorkbenchProjectHubChannels.openDroppedPaths, (event, paths: unknown) =>
    Array.isArray(paths) && paths.length <= 32 && paths.every((path) => typeof path === 'string')
      ? windows.openDroppedPaths(event.sender, paths)
      : { opened: [], openedFiles: [], rejected: [] }
  )

  ipcMain.handle(WorkbenchProjectHubChannels.acknowledgeFileOpen, (event, id: unknown) =>
    typeof id === 'number' && Number.isSafeInteger(id) && id > 0
      ? windows.acknowledgeFileOpen(event.sender, id)
      : (windows.getHubForWebContents(event.sender)?.getState() ?? emptyState())
  )

  ipcMain.handle(WorkbenchProjectHubChannels.openSystemPath, async (_event, path: unknown) => {
    if (typeof path !== 'string' || path.trim().length === 0)
      return { opened: false, error: 'Path is required.' }
    const error = await shell.openPath(path)
    return error ? { opened: false, error } : { opened: true }
  })

  ipcMain.handle(WorkbenchProjectHubChannels.revealSystemPath, async (_event, path: unknown) => {
    if (typeof path !== 'string' || path.trim().length === 0)
      return { opened: false, error: 'Path is required.' }
    try {
      await stat(path)
    } catch {
      return { opened: false, error: `Path does not exist: ${path}` }
    }
    shell.showItemInFolder(path)
    return { opened: true }
  })

  ipcMain.handle(WorkbenchProjectHubChannels.pickNewProjectLocation, async (event) => {
    const picked = await pickDirectory(
      BrowserWindow.fromWebContents(event.sender),
      workbenchMainText('projects.pickNewProjectLocation')
    )
    return picked
      ? { ok: true as const, path: picked }
      : { ok: false as const, reason: 'canceled' as const }
  })

  ipcMain.handle(
    WorkbenchProjectHubChannels.createProject,
    (event, locationPath: unknown, name: unknown) =>
      typeof locationPath === 'string' && typeof name === 'string'
        ? windows.createProject(event.sender, locationPath, name)
        : { ok: false as const, reason: 'invalid-name' as const }
  )
  ipcMain.handle(
    WorkbenchProjectHubChannels.renameProject,
    async (event, path: unknown, name: unknown) => {
      if (typeof path !== 'string' || typeof name !== 'string') return false
      const displayName = name.trim()
      if (!displayName || displayName.length > 80 || /\p{Cc}/u.test(displayName)) return false
      windows.assertProjectForWebContents(event.sender, path)
      const renamed = await registry.rename(path, displayName)
      windows.updateProjectName(event.sender, renamed.rootPath, renamed.name)
      return true
    }
  )

  ipcMain.handle(WorkbenchProjectHubChannels.removeRecentProject, (event, path: unknown) =>
    typeof path === 'string'
      ? windows.removeRecentProject(event.sender, path)
      : (windows.getHubForWebContents(event.sender)?.getState() ?? emptyState())
  )

  ipcMain.handle(WorkbenchProjectHubChannels.returnToEntry, (event) =>
    windows.returnToEntry(event.sender)
  )
}

function emptyState() {
  return { currentProject: null, recentProjects: [], pendingFileOpen: null }
}
