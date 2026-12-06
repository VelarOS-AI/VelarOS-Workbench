import { addAbortListener } from 'node:events'

import { AppError } from '@velaros-ai/velaros/core/error'

import { workbenchMainText } from '../../i18n/workbenchMainMessages'
import { buildTerminalEnvironment, type TerminalSessions } from '../terminal/TerminalSessions'
import { listWorkbenchProcessTree } from '../terminal/WorkbenchProcessTree'
import {
  prepareWorkbenchDotnetDebugTest,
  type WorkbenchProcessContext,
} from '../WorkbenchProcessLaunch'

import type {
  WorkbenchDebugLaunchOptions,
  WorkbenchDebugProcess,
  WorkbenchDebugProcessExit,
} from './WorkbenchDebugLaunch'
import { spawnWorkbenchStdioDebugProcess } from './WorkbenchStdioDebugProcess'

export async function startWorkbenchDotnetTestDebug(
  terminal: TerminalSessions,
  context: WorkbenchProcessContext,
  options: WorkbenchDebugLaunchOptions,
  target: Extract<WorkbenchDebugLaunchOptions['target'], { kind: 'dotnet-test' }>
): Promise<WorkbenchDebugProcess> {
  const { adapter, runner } = await prepareWorkbenchDotnetDebugTest(target, context)
  const stop = (sessionId: string) =>
    terminal.stopTerminalSession({ sessionId, waitForExit: true }, options.ownerId)
  const ready = Promise.withResolvers<number>()
  void ready.promise.catch(() => undefined)
  const exitListeners: Array<(exit: WorkbenchDebugProcessExit) => void> = []
  let exit: WorkbenchDebugProcessExit | undefined
  let adapterStream: ReturnType<typeof spawnWorkbenchStdioDebugProcess> | undefined
  const adapterSession = await terminal.startResolvedProcessSession(
    context,
    { file: adapter, argv: ['--interpreter=vscode'] },
    (event) => {
      if (event.closed)
        ready.reject(new AppError('CLOSED', workbenchMainText('debug.sessionEnded')))
    },
    options.ownerId,
    {},
    (...args) => {
      adapterStream = spawnWorkbenchStdioDebugProcess(...args)
      return adapterStream.terminal
    }
  )

  try {
    const stream = adapterStream!
    const started = await terminal.startResolvedProcessSession(
      context,
      {
        ...runner,
        env: buildTerminalEnvironment(context.env, process.platform, {
          VSTEST_HOST_DEBUG: '1',
          VSTEST_DEBUG_NOBP: '1',
        }),
      },
      (event) => {
        options.onOutput(event)
        if (!event.closed) return
        exit = { exitCode: event.exitCode ?? null }
        ready.reject(new AppError('CLOSED', workbenchMainText('debug.sessionEnded')))
        for (const listener of exitListeners.splice(0)) listener(exit)
        stream.transport.destroy()
      },
      options.ownerId,
      { cols: options.cols, rows: options.rows },
      (...args) => {
        const test = spawnWorkbenchStdioDebugProcess(...args)
        let tail = ''
        let found = false
        test.transport.setEncoding('utf8').on('data', (chunk: string) => {
          test.output(chunk)
          if (found) return
          const combined = tail + chunk
          const match = /^Process Id:\s*(\d+),\s*Name:\s*(?:testhost(?:\.x86)?|dotnet)\r?$/imu.exec(
            combined
          )
          tail = combined.slice(-1024)
          if (!match) return
          const pid = Number(match[1])
          found = true
          void listWorkbenchProcessTree(test.terminal.pid).then((descendants) => {
            if (pid !== test.terminal.pid && descendants.includes(pid)) ready.resolve(pid)
            else
              ready.reject(new AppError('VALIDATION', workbenchMainText('process.invalidTarget')))
          }, ready.reject)
        })
        return test.terminal
      }
    )
    return {
      terminalSessionId: started.sessionId,
      projectRoot: started.projectRoot,
      shell: started.shell,
      cwd: started.cwd,
      command: runner.argv.join(' '),
      skipInitialPause: false,
      dap: {
        transport: stream.transport,
        attachProcess: async (signal) => {
          const wait = AbortSignal.any([signal, AbortSignal.timeout(120_000)])
          wait.throwIfAborted()
          const aborted = Promise.withResolvers<never>()
          const listener = addAbortListener(wait, () => aborted.reject(wait.reason))
          try {
            return await Promise.race([ready.promise, aborted.promise])
          } finally {
            listener[Symbol.dispose]()
          }
        },
      },
      onExit: (listener) => {
        if (exit) listener(exit)
        else exitListeners.push(listener)
      },
      stop: async () => {
        const stopped = await Promise.allSettled([
          stop(started.sessionId),
          stop(adapterSession.sessionId),
        ])
        const failures = stopped.flatMap((result) =>
          result.status === 'rejected' ? [result.reason as unknown] : []
        )
        if (failures.length)
          throw new AggregateError(failures, workbenchMainText('debug.sessionEnded'))
      },
    }
  } catch (error) {
    await stop(adapterSession.sessionId)
    throw error
  }
}
