import { useEffect, useState } from 'react'

import type { WorkbenchWindowState, WorkbenchWindowStateBridge } from '@shared/workbenchWindowState'

/**
 * 当前窗口是否处于系统全屏：投影 main 侧 BrowserWindow 的全屏状态，renderer 不自己猜。
 *
 * 挂载（含页面重载）时先读一次，之后跟着 `enter-full-screen` / `leave-full-screen` 的推送走。
 * 推送总是带完整的新状态，所以一旦收到过推送，稍后才回来的那次初始读取就是旧的，直接丢掉。
 */
export function useWorkbenchWindowFullScreen(): boolean {
  const [fullScreen, setFullScreen] = useState(false)

  useEffect(() => observeWindowFullScreen(window.velarosWorkbenchWindowState, setFullScreen), [])
  return fullScreen
}

/** 推送会覆盖更早发出的读取请求，卸载后丢弃所有晚到的状态。 */
export function observeWindowFullScreen(
  bridge: Pick<WorkbenchWindowStateBridge, 'getState' | 'onChanged'>,
  publish: (fullScreen: boolean) => void
): () => void {
  let active = true
  let pushed = false
  const apply = (state: WorkbenchWindowState): void => {
    if (active) publish(state.fullScreen)
  }
  const unsubscribe = bridge.onChanged((state) => {
    pushed = true
    apply(state)
  })
  void bridge.getState().then(
    (state) => {
      if (!pushed) apply(state)
    },
    (error: unknown) => {
      if (active && !pushed) console.warn('Unable to read initial window state', error)
    }
  )
  return () => {
    active = false
    unsubscribe()
  }
}
