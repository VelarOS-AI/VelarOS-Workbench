import { session } from 'electron'

import { SystemProxyTransport, type SystemProxyTransportApi } from '@velaros-ai/velaros/core'

export type WorkbenchProxyEnvironment = SystemProxyTransportApi['environmentFor']

/** 使用主进程独立的 Chromium 会话解析系统代理。 */
export const workbenchSystemProxy = new SystemProxyTransport(() =>
  session.fromPartition('velaros-workbench-host-http', { cache: false })
)

export const fetchThroughWorkbenchSystemProxy = workbenchSystemProxy.fetch
