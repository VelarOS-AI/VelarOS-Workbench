import { spawn } from 'node:child_process'
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'

import driverSource from './WorkbenchJvmDebugDriver.java?raw'

export async function startWorkbenchJvmDebugAdapter(
  java: string,
  port: number,
  sourceRoot: string,
  source: string | undefined,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  onErrorOutput: (chunk: string) => void
): Promise<Duplex> {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-jvm-debug-'))
  const entry = join(directory, 'WorkbenchJvmDebugDriver.java')
  const cleanup = async () => {
    await unlink(entry).catch(() => undefined)
    await rmdir(directory).catch(() => undefined)
  }
  try {
    await writeFile(entry, driverSource, 'utf8')
    signal.throwIfAborted()
    const adapterEnv = { ...env }
    for (const key of Object.keys(adapterEnv)) {
      if (['JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS'].includes(key.toUpperCase()))
        delete adapterEnv[key]
    }
    const child = spawn(
      java,
      ['--add-modules=jdk.jdi', entry, String(port), sourceRoot, source ?? ''],
      {
        cwd: directory,
        env: adapterEnv,
        windowsHide: true,
        stdio: 'pipe',
      }
    )
    const transport = Duplex.from({ readable: child.stdout, writable: child.stdin })
    transport.on('error', () => transport.destroy())
    transport.once('close', () => child.kill())
    child.stderr.setEncoding('utf8').on('data', onErrorOutput)
    child.once('error', (error) => transport.destroy(error))
    child.once('close', () => void cleanup())
    return transport
  } catch (error) {
    await cleanup()
    throw error
  }
}
