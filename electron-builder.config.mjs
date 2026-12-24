import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const executablePaths = {
  darwin: 'Electron.app/Contents/MacOS/Electron',
  linux: 'electron',
  win32: 'electron.exe',
}

async function resolveLocalElectron({ packager, platformName, arch, version }) {
  const executable = executablePaths[platformName]
  if (platformName !== process.platform || !executable) return null

  const distribution = resolve(packager.projectDir, 'node_modules/electron/dist')
  try {
    const { stdout } = await run(
      resolve(distribution, executable),
      ['-p', 'JSON.stringify([process.platform, process.arch, process.versions.electron])'],
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        timeout: 10_000,
        windowsHide: true,
      }
    )
    const [localPlatform, localArch, localVersion] = JSON.parse(stdout)
    return localPlatform === platformName && localArch === arch && localVersion === version
      ? distribution
      : null
  } catch {
    return null
  }
}

export default {
  extends: './electron-builder.yml',
  electronDist: resolveLocalElectron,
  ...(process.platform === 'win32' && {
    electronFuses: {
      runAsNode: true,
      enableNodeOptionsEnvironmentVariable: true,
    },
  }),
}
