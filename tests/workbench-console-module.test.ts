import { expect, test } from 'bun:test'
import type { OperationContext } from '@velaros-ai/velaros/kernel'

import { createWorkbenchConsoleModule } from '../src/main/conversation/WorkbenchConsoleModule'

test('workspace confirmation precedes sandboxed console launch', async () => {
  const controller = new AbortController()
  const calls: unknown[] = []
  const module = createWorkbenchConsoleModule(
    {
      async startConsoleCommand(request, signal) {
        calls.push(request, signal)
        throw new Error('probe')
      },
      async listBackgroundTasks() {
        return []
      },
      async readConsoleOutput() {
        throw new Error('unexpected')
      },
      async terminateBackgroundTask() {
        throw new Error('unexpected')
      },
    },
    'parent',
    '/work',
    true,
    async (command, signal) => {
      calls.push(command, signal)
    }
  )
  const input = { command: 'build', sessionId: 'untrusted' }
  const call: OperationContext = {
    invocation: {
      id: 'call',
      sessionId: 'child',
      executionId: 'test',
      binding: module.binding,
      operation: 'start',
      input,
      inputFingerprint: 'test',
      requestFingerprint: 'test',
    },
    signal: controller.signal,
    attach: () => {},
    recordEffect: (effect) => calls.push(effect),
  }
  await expect(Promise.resolve(module.operations.start.run(input, call))).rejects.toThrow('probe')
  expect(calls).toEqual([
    'build',
    controller.signal,
    'unknown',
    { sessionId: 'parent', command: 'build', cwd: '/work', sandbox: true },
    controller.signal,
  ])
})
