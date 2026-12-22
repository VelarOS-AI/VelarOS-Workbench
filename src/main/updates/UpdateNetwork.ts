import { execFile } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)

async function command(executable: string, args: string[]): Promise<string> {
  const { stdout } = await execute(executable, args, {
    timeout: 5_000,
    maxBuffer: 64 * 1024,
    windowsHide: true,
    encoding: 'utf8',
  })
  return stdout
}

async function macWifi(): Promise<boolean> {
  const [route, hardwarePorts] = await Promise.all([
    command('/sbin/route', ['-n', 'get', 'default']).catch(() =>
      command('/sbin/route', ['-n', 'get', '-inet6', 'default'])
    ),
    command('/usr/sbin/networksetup', ['-listallhardwareports']),
  ])
  const iface = /^\s*interface:\s*(\S+)/mu.exec(route)?.[1]
  return hardwarePorts
    .split(/\r?\n\s*\r?\n/u)
    .some(
      (port) =>
        /^Hardware Port: (?:Wi-Fi|AirPort)\s*$/mu.test(port) &&
        /^Device: (\S+)/mu.exec(port)?.[1] === iface &&
        Boolean(iface)
    )
}

async function windowsWifi(): Promise<boolean> {
  const systemRoot = process.env.SystemRoot
  if (!systemRoot) return false
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$network = [Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]',
    '$profile = $network::GetInternetConnectionProfile()',
    'if ($profile -and $profile.IsWlanConnectionProfile) { "wifi" }',
  ].join('\n')
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return (
    (await command(powershell, ['-NoProfile', '-NonInteractive', '-Command', script])).trim() ===
    'wifi'
  )
}

async function linuxWifi(): Promise<boolean> {
  const routes = (await readFile('/proc/net/route', 'utf8')).trim().split('\n').slice(1)
  const defaults = routes
    .map((line) => line.trim().split(/\s+/u))
    .filter((row) => row[1] === '00000000' && (Number.parseInt(row[3] ?? '', 16) & 1) !== 0)
    .sort((a, b) => Number(a[6]) - Number(b[6]))
  const iface = defaults[0]?.[0]
  if (!iface || !/^[a-zA-Z0-9_.-]+$/u.test(iface) || iface === '.' || iface === '..') return false
  if (defaults[1]?.[6] === defaults[0]?.[6] && defaults[1]?.[0] !== iface) return false
  await access(join('/sys/class/net', iface, 'wireless'))
  return true
}

/** Unknown routes remain eligible for user-initiated downloads. */
export async function isUpdateWifi(): Promise<boolean> {
  try {
    if (process.platform === 'darwin') return await macWifi()
    if (process.platform === 'win32') return await windowsWifi()
    if (process.platform === 'linux') return await linuxWifi()
  } catch {
    // An offline host or a restricted OS probe cannot confirm Wi-Fi.
  }
  return false
}
