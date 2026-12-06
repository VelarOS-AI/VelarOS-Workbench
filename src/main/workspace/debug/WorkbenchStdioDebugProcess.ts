import { spawn } from 'node:child_process'
import { Duplex } from 'node:stream'

import type {
  WorkbenchPtyExit,
  WorkbenchPtyProcess,
  WorkbenchPtySpawnOptions,
} from '../terminal/WorkbenchPty'

/** DAP owns stdin/stdout. Only diagnostics and the program's DAP output reach the Run card. */
export function spawnWorkbenchStdioDebugProcess(
  file: string,
  args: string[],
  { cwd, env, windowsVerbatimArguments }: WorkbenchPtySpawnOptions
) {
  const child = spawn(file, args, {
    cwd,
    env,
    windowsHide: true,
    windowsVerbatimArguments,
    stdio: 'pipe',
  })
  const transport = Duplex.from({ readable: child.stdout, writable: child.stdin })
  transport.on('error', () => transport.destroy())
  const outputListeners = new Set<(chunk: string) => void>()
  const exitListeners = new Set<(event: WorkbenchPtyExit) => void>()
  let debuggeeExitCode: number | undefined
  const output = (chunk: string) => {
    for (const listener of outputListeners) listener(chunk.replace(/\r?\n/gu, '\r\n'))
  }
  child.stderr.setEncoding('utf8').on('data', output)
  child.on('error', (error) => output(error.message + '\n'))
  child.once('close', (code, signal) => {
    for (const listener of exitListeners) {
      listener({ exitCode: debuggeeExitCode ?? code ?? 1, ...(signal && { signal: 1 }) })
    }
  })
  const terminal: WorkbenchPtyProcess = {
    pid: child.pid ?? 0,
    onData: (listener) => {
      outputListeners.add(listener)
      return { dispose: () => outputListeners.delete(listener) }
    },
    onExit: (listener) => {
      exitListeners.add(listener)
      return { dispose: () => exitListeners.delete(listener) }
    },
    write() {},
    resize() {},
    kill: (signal) => {
      child.kill(signal as NodeJS.Signals | undefined)
    },
    pause: () => {
      transport.pause()
      child.stderr.pause()
    },
    resume: () => {
      transport.resume()
      child.stderr.resume()
    },
  }
  return {
    terminal,
    transport,
    output,
    setExitCode: (code: number) => {
      debuggeeExitCode = code
    },
  }
}
