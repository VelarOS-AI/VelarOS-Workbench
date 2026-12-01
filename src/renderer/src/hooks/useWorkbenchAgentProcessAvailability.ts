import { useEffect, useState } from 'react'

import { createCoalescedRefresh } from '../support/coalescedRefresh'

/** 运行入口和聊天控制台开关在面板关闭时也需要感知会话启动的后台进程。 */
export function useWorkbenchAgentProcessAvailability(
  projectRoot: Nullable<string> | undefined,
  sessionId: Nullable<string>
): Nullable<string> {
  const scope = projectRoot && sessionId ? `${projectRoot}\0${sessionId}` : null
  const [scopeWithProcesses, setScopeWithProcesses] = useState<Nullable<string>>(null)

  useEffect(() => {
    const bridge = window.velarosWorkbenchAgentProcesses
    if (!bridge || !projectRoot || !sessionId || !scope) return

    let disposed = false
    const refresh = createCoalescedRefresh({
      delayMs: 0,
      async run() {
        try {
          const result = await bridge.list({ projectRoot, sessionId })
          if (!disposed && result.ok) setScopeWithProcesses(result.value.length > 0 ? scope : null)
        } catch {
          // 读取失败时保留上次确认的可用状态，进程面板会显示自己的读取错误。
        }
      },
    })
    const off = bridge.onChanged((ref) => {
      if (ref.projectRoot === projectRoot && ref.sessionId === sessionId) refresh.schedule()
    })
    refresh.schedule()
    return () => {
      disposed = true
      off()
      refresh.cancel()
    }
  }, [projectRoot, sessionId, scope])

  return scope === scopeWithProcesses ? scope : null
}
