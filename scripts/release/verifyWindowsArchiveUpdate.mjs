// 用途：在原生 Windows 上验证真实 Electron 更新与安装数据保留。
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import yaml from 'js-yaml'
import { verifyWindowsArchiveUpdate } from '@velaros-ai/host-build/windowsUpdate'
await verifyWindowsArchiveUpdate({
  build,
  yaml,
  require: createRequire(import.meta.url),
  appId: 'com.velaros.workbench',
  executable: 'VelarOS Workbench.exe',
  ownerFile: true,
})
