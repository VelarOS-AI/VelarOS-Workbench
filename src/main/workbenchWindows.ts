import { BrowserWindow } from 'electron'
import { isWebSearchWindow } from '@velaros-ai/host-runtime/WebSearchPages'

/** 隐藏的外部网页不属于工作台窗口，不能接收应用广播或阻止重新打开。 */
export function workbenchWindows(): BrowserWindow[] {
  return BrowserWindow.getAllWindows().filter((window) => !isWebSearchWindow(window))
}
