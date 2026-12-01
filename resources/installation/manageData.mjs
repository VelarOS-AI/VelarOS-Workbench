// 用途：安装与卸载共用宿主目录归属规则，不启用 Electron 或读取账号凭据。
import {
  prepareInstalledDataRoot,
  removeInstalledUserData,
} from '../../src/main/workspace/InstalledDataLocation'

const [operation, installRoot] = process.argv.slice(2)
try {
  if (!installRoot) throw new Error('Installation directory is missing')
  if (operation === 'configure') prepareInstalledDataRoot(installRoot)
  else if (operation === 'remove') removeInstalledUserData(installRoot)
  else throw new Error('Unknown data management operation')
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
