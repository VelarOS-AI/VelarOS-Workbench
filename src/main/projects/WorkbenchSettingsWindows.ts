import { once } from 'node:events'

import type { BrowserWindow, WebContents } from 'electron'

import { AppError } from '@velaros-ai/velaros/core/error'

import {
  type WorkbenchSettingsTarget,
  WorkbenchSettingsWindowChannels,
} from '../../shared/workbenchSettingsWindow'

import type { WorkbenchWindowManager } from './WorkbenchWindowManager'

interface SettingsWindowsOptions {
  windows: Pick<
    WorkbenchWindowManager,
    'getWindowForWebContents' | 'registerAuxiliaryWindow' | 'sendMenuCommandToWindow'
  >
  createWindow: (owner: BrowserWindow) => BrowserWindow
  loadWindow: (window: BrowserWindow, target?: WorkbenchSettingsTarget) => void
}

/** One modeless settings window per project owner; never create a second workspace. */
export class WorkbenchSettingsWindows {
  private readonly windows = new Map<number, BrowserWindow>()
  private readonly initialized = new WeakSet<BrowserWindow>()
  private readonly pendingTargets = new WeakMap<BrowserWindow, WorkbenchSettingsTarget>()

  public constructor(private readonly options: SettingsWindowsOptions) {}

  public open(sender: WebContents, target?: WorkbenchSettingsTarget): BrowserWindow {
    const owner = this.options.windows.getWindowForWebContents(sender)
    if (!owner || owner.isDestroyed())
      throw new AppError('PERMISSION', 'Settings require an application window')
    const ownerId = owner.webContents.id
    const existing = this.windows.get(ownerId)
    if (existing && !existing.isDestroyed()) {
      if (!this.initialized.has(existing)) {
        if (target) this.pendingTargets.set(existing, target)
        return existing
      }
      if (target) existing.webContents.send(WorkbenchSettingsWindowChannels.navigate, target)
      if (existing.isMinimized()) existing.restore()
      if (!existing.isVisible()) existing.show()
      existing.focus()
      return existing
    }
    const window = this.options.createWindow(owner)
    this.windows.set(ownerId, window)
    this.options.windows.registerAuxiliaryWindow(owner.webContents, window)
    window.once('closed', () => {
      if (this.windows.get(ownerId) === window) this.windows.delete(ownerId)
    })
    this.options.loadWindow(window, target)
    return window
  }

  public openForAgent(sender: WebContents) {
    const previous = this.windows.get(sender.id)
    const visible = previous?.isVisible()
    const minimized = previous?.isMinimized()
    const focused = previous?.isFocused()
    const window = this.open(sender)
    return {
      contents: window.webContents,
      ready: (signal: AbortSignal) => this.waitForAgentWindow(window, signal),
      restore: () => {
        if (window.isDestroyed()) return
        if (window !== previous) window.close()
        else if (minimized) window.minimize()
        else if (!visible) window.hide()
        if (!focused) this.options.windows.getWindowForWebContents(sender)?.focus()
      },
    }
  }

  private async waitForAgentWindow(
    window: BrowserWindow,
    signal: AbortSignal
  ): Promise<WebContents> {
    if (!this.initialized.has(window)) {
      const settled = new AbortController()
      const wait = { signal: AbortSignal.any([signal, settled.signal]) }
      try {
        await Promise.race([
          once(window, 'show', wait),
          once(window, 'closed', wait).then(() => {
            throw new AppError('CLOSED', 'The Settings window was closed.')
          }),
        ])
      } finally {
        settled.abort()
      }
    }
    signal.throwIfAborted()
    return window.webContents
  }

  /** 显示设置前，等渲染器按已保存的主题绘制。 */
  public ready(sender: WebContents): void {
    const window = this.findSettingsWindow(sender)
    if (!window) throw new AppError('PERMISSION', 'Not a settings window')
    if (this.initialized.has(window)) return

    this.initialized.add(window)
    const target = this.pendingTargets.get(window)
    if (target) {
      this.pendingTargets.delete(window)
      sender.send(WorkbenchSettingsWindowChannels.navigate, target)
    }
    window.show()
    window.focus()
  }

  public close(sender: WebContents): void {
    const window = [...this.windows.values()].find(
      (candidate) => candidate.webContents.id === sender.id
    )
    if (window && !window.isDestroyed()) window.close()
  }

  public exitProject(sender: WebContents): void {
    this.assertSettingsWindow(sender)
    const owner = this.options.windows.getWindowForWebContents(sender)
    // The project renderer still owns its unsaved-editor check.
    this.options.windows.sendMenuCommandToWindow(owner, 'close-project')
  }

  public assertSettingsWindow(sender: WebContents): void {
    if (!this.findSettingsWindow(sender)) throw new AppError('PERMISSION', 'Not a settings window')
  }

  private findSettingsWindow(sender: WebContents): BrowserWindow | undefined {
    return [...this.windows.values()].find(
      (window) => !window.isDestroyed() && window.webContents.id === sender.id
    )
  }

  public dispose(): void {
    for (const window of this.windows.values()) if (!window.isDestroyed()) window.close()
    this.windows.clear()
  }
}
