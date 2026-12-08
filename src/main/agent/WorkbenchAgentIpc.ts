import { ipcMain, type WebContents } from 'electron'

import {
  type AgentEditUndoNotice,
  agentEditUndoNotice,
  agentError,
  type AgentRendererReceipt,
  type AgentRendererRequest,
  type AgentReply,
  WorkbenchAgentActions,
  WorkbenchAgentChannels as Channels,
  WorkbenchAgentFailure,
} from '../../shared/workbenchAgent'
import type { WorkbenchSettingsWindows } from '../projects/WorkbenchSettingsWindows'
import type { WorkbenchWindowManager } from '../projects/WorkbenchWindowManager'

import { WorkbenchAgentHost } from './WorkbenchAgentHost'

export function registerWorkbenchAgentIpc(
  windows: WorkbenchWindowManager,
  settings: WorkbenchSettingsWindows,
  recordEditUndo: (notice: AgentEditUndoNotice) => void
) {
  const requests = new Map<
    string,
    {
      senderId: number
      reply(value: AgentReply<AgentRendererReceipt>): void
    }
  >()
  const tracked = new Map<number, () => void>()
  const settingsTargets = new Map<
    number,
    ReturnType<WorkbenchSettingsWindows['openForAgent']> & { leaseId: string }
  >()
  const restoreSettings = (ownerId: number): void => {
    const target = settingsTargets.get(ownerId)
    settingsTargets.delete(ownerId)
    if (!target) return
    if (!target.contents.isDestroyed())
      target.contents.send(Channels.control, { kind: 'closed', leaseId: target.leaseId })
    target.restore()
  }
  const primary = (projectRoot: string, ownerId: number): WebContents | undefined => {
    const sender = windows.getWebContentsForProject(projectRoot)
    if (!sender || sender.id !== ownerId || sender.isDestroyed()) return undefined
    try {
      windows.assertProjectForWebContents(sender, projectRoot)
      return sender
    } catch {
      return undefined
    }
  }
  const send = (
    sender: WebContents,
    request: AgentRendererRequest,
    signal: AbortSignal
  ): Promise<AgentRendererReceipt> =>
    new Promise((resolve, reject) => {
      let cancelTimer: ReturnType<typeof setTimeout> | undefined
      const commitPossible = request.kind === 'invoke'
      const finish = (): void => {
        requests.delete(request.token)
        clearTimeout(cancelTimer)
        signal.removeEventListener('abort', cancel)
        sender.removeListener('destroyed', disconnected)
      }
      const disconnected = (): void => {
        finish()
        reject(
          new WorkbenchAgentFailure(
            agentError('UNAVAILABLE', 'The Workbench surface closed.', 'lookup'),
            commitPossible ? 'unknown' : 'none'
          )
        )
      }
      const cancel = (): void => {
        if (!sender.isDestroyed()) sender.send(Channels.cancel, request.token)
        cancelTimer = setTimeout(() => {
          finish()
          reject(
            new WorkbenchAgentFailure(
              agentError('CANCELLED', 'Workbench renderer did not settle.', 'lookup'),
              commitPossible ? 'unknown' : 'none'
            )
          )
        }, 2000)
      }
      if (signal.aborted || sender.isDestroyed()) {
        reject(new WorkbenchAgentFailure(agentError('CANCELLED', 'Workbench action cancelled.')))
        return
      }
      requests.set(request.token, {
        senderId: sender.id,
        reply: (response) => {
          finish()
          if (response.ok) resolve(response.value)
          else
            reject(
              new WorkbenchAgentFailure(
                response.error,
                response.error.details?.outcome === 'partial'
                  ? 'partial'
                  : response.error.details?.outcome === 'none'
                    ? 'none'
                    : response.error.details?.outcome === 'unknown' ||
                        (signal.aborted && commitPossible)
                      ? 'unknown'
                      : 'none'
              )
            )
        },
      })
      signal.addEventListener('abort', cancel, { once: true })
      sender.once('destroyed', disconnected)
      try {
        sender.send(Channels.request, request)
      } catch {
        disconnected()
      }
    })

  const host = new WorkbenchAgentHost({
    window: (projectRoot) => {
      const sender = windows.getWebContentsForProject(projectRoot)
      return sender && primary(projectRoot, sender.id)
        ? { ownerId: sender.id, projectRoot }
        : undefined
    },
    send: async ({ ownerId, projectRoot }, request, signal) => {
      const sender = primary(projectRoot, ownerId)
      if (!sender)
        throw new WorkbenchAgentFailure(
          agentError('UNAVAILABLE', 'The Workbench window is unavailable.')
        )
      if (
        request.kind === 'invoke' &&
        request.action === 'settings.reveal' &&
        request.view?.show !== false
      ) {
        await send(sender, request, signal)
        const { key } = WorkbenchAgentActions['settings.reveal'].input.parse(request.args)
        let window = settingsTargets.get(ownerId)
        if (!window) {
          window = { ...settings.openForAgent(sender), leaseId: request.leaseId }
          settingsTargets.set(ownerId, window)
        }
        const target = await window.ready(signal)
        return send(target, { ...request, kind: 'settings', key }, signal)
      }
      if (request.kind === 'invoke' && !request.background) restoreSettings(ownerId)
      if (
        request.kind === 'invoke' &&
        (request.view?.show ||
          (request.view?.show !== false &&
            request.mode === 'apply' &&
            request.action !== 'search.start' &&
            request.action !== 'console.run' &&
            WorkbenchAgentActions[request.action].effects.includes('window')))
      ) {
        const owner = windows.getWindowForWebContents(sender)
        if (owner?.isMinimized()) owner.restore()
        owner?.focus()
      }
      return send(sender, request, signal)
    },
    releaseWorkspace: ({ ownerId, projectRoot }, leaseId) => {
      primary(projectRoot, ownerId)?.send(Channels.workspaceReleased, leaseId)
    },
    control: ({ ownerId, projectRoot }, state) => {
      primary(projectRoot, ownerId)?.send(Channels.control, state)
      if (state.kind !== 'active') restoreSettings(ownerId)
    },
  })
  const track = (sender: WebContents, ownerId: number): void => {
    if (tracked.has(sender.id)) return
    const handle = (event: Electron.Event, input: Electron.Input): void => {
      if (
        input.type !== 'keyDown' ||
        input.key !== 'Escape' ||
        input.alt ||
        input.control ||
        input.meta ||
        input.shift ||
        input.isAutoRepeat
      )
        return
      if (host.pause(ownerId)) {
        event.preventDefault()
        windows.getWindowForWebContents(sender.hostWebContents ?? sender)?.focus()
      }
    }
    const cleanup = (): void => {
      tracked.delete(sender.id)
      if (!sender.isDestroyed()) sender.removeListener('before-input-event', handle)
    }
    sender.on('before-input-event', handle)
    sender.once('destroyed', cleanup)
    tracked.set(sender.id, cleanup)
  }
  const onReply = (
    event: Electron.IpcMainEvent,
    token: string,
    response: AgentReply<AgentRendererReceipt>
  ): void => {
    const pending = requests.get(token)
    if (event.senderFrame === event.sender.mainFrame && pending?.senderId === event.sender.id) {
      pending.reply(response)
    }
  }
  const onResume = (event: Electron.IpcMainEvent, leaseId: string): void => {
    if (event.senderFrame !== event.sender.mainFrame) return
    const owner = windows.getWindowForWebContents(event.sender)
    if (owner) host.resume(owner.webContents.id, leaseId)
  }
  const onEditUndone = (event: Electron.IpcMainEvent, value: unknown): void => {
    if (event.senderFrame !== event.sender.mainFrame) return
    const notice = agentEditUndoNotice.safeParse(value)
    if (notice.success && primary(notice.data.projectRoot, event.sender.id))
      recordEditUndo(notice.data)
  }
  ipcMain.on(Channels.reply, onReply)
  ipcMain.on(Channels.resume, onResume)
  ipcMain.on(Channels.editUndone, onEditUndone)
  return {
    host,
    track,
    dispose: () => {
      host.dispose()
      for (const cleanup of tracked.values()) cleanup()
      ipcMain.removeListener(Channels.reply, onReply)
      ipcMain.removeListener(Channels.resume, onResume)
      ipcMain.removeListener(Channels.editUndone, onEditUndone)
    },
  }
}
