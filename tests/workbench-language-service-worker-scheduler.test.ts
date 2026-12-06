import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'

import { describe, test } from 'bun:test'

import { ExternalLspProcessHost } from '../src/main/workspace/language/ExternalLspProcessHost'
import { WorkbenchLanguageServices } from '../src/main/workspace/language/LanguageServices'
import {
  createWorkbenchLanguageServiceCancellationBuffer,
  markWorkbenchLanguageServiceRequestCancelled,
  type WorkbenchLanguageServiceWorkerPong,
  type WorkbenchLanguageServiceWorkerRequest,
  type WorkbenchLanguageServiceWorkerResponse,
} from '../src/main/workspace/language/LanguageServiceWorkerProtocol'
import { WorkbenchLanguageServiceWorkerScheduler } from '../src/main/workspace/language/LanguageServiceWorkerScheduler'
import { ProjectToolWorkerHost } from '../src/main/workspace/language/ProjectToolWorkerHost'
import {
  clearTypeScriptProjectCache,
  configureTypeScriptCancellation,
} from '../src/main/workspace/language/TypeScriptProjectHost'

type Posted = WorkbenchLanguageServiceWorkerResponse | WorkbenchLanguageServiceWorkerPong

function positionRequest(id: number, operation: 'getCompletions' | 'getHover' | 'getDefinition') {
  return {
    id,
    operation,
    request: { projectRoot: '/p', path: 'a.ts', position: { line: 1, column: 1 } },
  } as WorkbenchLanguageServiceWorkerRequest
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

function isInside(projectRoot: string, absolutePath: string): boolean {
  const value = relative(projectRoot, absolutePath)
  return value === '' || (!value.startsWith('..') && !isAbsolute(value))
}

const languagePathResolver = {
  async resolveProjectRoot(input: string): Promise<string> {
    return realpath(resolve(input))
  },
  assertAllowedProjectPath(projectRoot: string, absolutePath: string, inputPath: string): void {
    if (!isInside(projectRoot, absolutePath))
      throw new Error(`Language path escapes the project: ${inputPath}`)
  },
  isAllowedProjectPath(projectRoot: string, absolutePath: string): boolean {
    return isInside(projectRoot, absolutePath)
  },
  toProjectRelativePath(projectRoot: string, absolutePath: string): string {
    return (relative(projectRoot, absolutePath) || '.').replaceAll('\\', '/')
  },
}

void describe('language worker scheduler', () => {
  void test('keeps a cold server isolated while other languages serve requests', async () => {
    const cold = deferred()
    const response = deferred()
    const other = deferred()
    const same = deferred()
    const started: number[] = []
    const scheduler = new WorkbenchLanguageServiceWorkerScheduler({
      dispatch: async (request, _signal, yieldToInteractive) => {
        started.push(request.id)
        if (request.id === 1) {
          yieldToInteractive('startup')
          await cold.promise
          yieldToInteractive()
          await response.promise
        }
      },
      post: ({ id }) => {
        if (id === 2) same.resolve()
        if (id === 3) other.resolve()
      },
    })
    scheduler.receive({ ...positionRequest(1, 'getHover'), externalServiceId: 'csharp' })
    scheduler.receive({ ...positionRequest(2, 'getCompletions'), externalServiceId: 'csharp' })
    scheduler.receive({ ...positionRequest(3, 'getHover'), externalServiceId: 'python' })
    try {
      await other.promise
      assert.deepEqual(started, [1, 3])
      cold.resolve()
      await same.promise
      assert.deepEqual(started, [1, 3, 2])
    } finally {
      cold.resolve()
      response.resolve()
    }
  })

  void test('serves completion while external hover waits for the server', async () => {
    const hover = deferred()
    const completion = deferred()
    const scheduler = new WorkbenchLanguageServiceWorkerScheduler({
      dispatch: async (request, _signal, yieldToInteractive) => {
        if (request.operation === 'getHover') {
          yieldToInteractive()
          await hover.promise
        }
      },
      post: ({ id }) => {
        if (id === 2) completion.resolve()
      },
    })
    scheduler.receive(positionRequest(1, 'getHover'))
    scheduler.receive(positionRequest(2, 'getCompletions'))
    try {
      await completion.promise
      assert.equal(scheduler.busy, true)
    } finally {
      hover.resolve()
    }
  })

  void test('runs C# source navigation while diagnostics are starting the same server', async () => {
    const cold = deferred()
    const navigation = deferred()
    const started: number[] = []
    const scheduler = new WorkbenchLanguageServiceWorkerScheduler({
      dispatch: async (request, _signal, yieldToInteractive) => {
        started.push(request.id)
        if (request.operation === 'getDiagnostics') {
          yieldToInteractive('startup')
          await cold.promise
        }
      },
      post: ({ id }) => {
        if (id === 3) navigation.resolve()
      },
    })
    scheduler.receive({
      id: 1,
      externalServiceId: 'csharp',
      operation: 'getDiagnostics',
      request: { projectRoot: '/p', path: 'a.cs' },
    })
    scheduler.receive({ ...positionRequest(2, 'getCompletions'), externalServiceId: 'csharp' })
    scheduler.receive({ ...positionRequest(3, 'getDefinition'), externalServiceId: 'csharp' })
    try {
      await navigation.promise
      assert.deepEqual(started, [1, 3])
    } finally {
      cold.resolve()
    }
  })

  void test('serves cursor hints while external semantic tokens await their response', async () => {
    const response = deferred()
    const foreground = deferred()
    const started: string[] = []
    const scheduler = new WorkbenchLanguageServiceWorkerScheduler({
      dispatch: async (request, _signal, yieldToInteractive) => {
        started.push(request.operation)
        if (request.operation === 'getSemanticTokens') {
          yieldToInteractive()
          await response.promise
        }
      },
      post: (message) => {
        if (message.id === 2) foreground.resolve()
      },
    })
    scheduler.receive({
      id: 1,
      operation: 'getSemanticTokens',
      request: { projectRoot: '/p', path: 'Main.cs' },
    })
    scheduler.receive(positionRequest(2, 'getHover'))
    try {
      await foreground.promise
      assert.deepEqual(started, ['getSemanticTokens', 'getHover'])
      assert.equal(scheduler.busy, true)
    } finally {
      response.resolve()
    }
  })

  void test('runs hover and navigation while diagnostics await tools without starting another background run', async () => {
    const tools = deferred()
    const started: number[] = []
    const posted: Posted[] = []
    const scheduler = new WorkbenchLanguageServiceWorkerScheduler({
      dispatch: async (request, _signal, yieldToInteractive) => {
        started.push(request.id)
        if (request.id === 1) {
          yieldToInteractive()
          await tools.promise
        }
        return request.id
      },
      post: (message) => posted.push(message),
    })
    scheduler.receive({
      id: 1,
      operation: 'getDiagnostics',
      request: { projectRoot: '/p', path: 'a.ts' },
    })
    scheduler.receive({
      id: 2,
      operation: 'getDiagnostics',
      request: { projectRoot: '/p', path: 'b.ts' },
    })
    scheduler.receive(positionRequest(3, 'getHover'))
    scheduler.receive(positionRequest(4, 'getDefinition'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(started, [1, 3, 4])
    assert.deepEqual(
      posted.map((message) => message.id),
      [3, 4]
    )
    assert.equal(scheduler.busy, true)
    tools.resolve()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(started, [1, 3, 4, 2])
    assert.deepEqual(
      posted.map((message) => message.id),
      [3, 4, 1, 2]
    )
    assert.equal(scheduler.busy, false)
  })

  void test('cancels a yielded diagnostic without cancelling the interactive request', async () => {
    const tools = deferred()
    const hover = deferred()
    const signals = new Map<number, AbortSignal>()
    const posted: Posted[] = []
    const scheduler = new WorkbenchLanguageServiceWorkerScheduler({
      dispatch: async (request, signal, yieldToInteractive) => {
        signals.set(request.id, signal)
        if (request.id === 1) {
          yieldToInteractive()
          await tools.promise
        } else await hover.promise
        return request.id
      },
      post: (message) => posted.push(message),
    })
    scheduler.receive({
      id: 1,
      operation: 'getDiagnostics',
      request: { projectRoot: '/p', path: 'a.ts' },
    })
    scheduler.receive(positionRequest(2, 'getHover'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    scheduler.receive({ control: 'cancel', id: 1 })
    assert.equal(signals.get(1)?.aborted, true)
    assert.equal(signals.get(2)?.aborted, false)
    tools.resolve()
    hover.resolve()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(scheduler.busy, false)
  })

  void test('drops a cancelled request that is still queued and runs interactive work first', async () => {
    const started: string[] = []
    const gate = deferred()
    const posted: Posted[] = []
    const scheduler = new WorkbenchLanguageServiceWorkerScheduler({
      dispatch: async (request) => {
        started.push(`${request.operation}:${request.id}`)
        if (request.id === 1) await gate.promise
        return request.id
      },
      post: (message) => posted.push(message),
    })

    scheduler.receive({
      id: 1,
      operation: 'getDiagnostics',
      request: { projectRoot: '/p', path: 'a.ts' },
    })
    scheduler.receive({
      id: 2,
      operation: 'getDiagnostics',
      request: { projectRoot: '/p', path: 'b.ts' },
    })
    scheduler.receive(positionRequest(3, 'getCompletions'))
    scheduler.receive(positionRequest(4, 'getHover'))
    scheduler.receive({ control: 'cancel', id: 3 })
    // 探活不排队：前面的请求还在算，照样立刻回 pong。
    scheduler.receive({ control: 'ping', id: 99 })
    assert.deepEqual(posted, [{ control: 'pong', id: 99 }])

    gate.resolve()
    await new Promise((settle) => setTimeout(settle, 0))
    assert.deepEqual(started, ['getDiagnostics:1', 'getHover:4', 'getDiagnostics:2'])
    assert.deepEqual(
      posted.filter((message) => 'result' in message).map((message) => message.id),
      [1, 4, 2]
    )
  })

  void test('aborts the running request when it is cancelled and answers with a cancellation', async () => {
    const posted: Posted[] = []
    let aborted = false
    const scheduler = new WorkbenchLanguageServiceWorkerScheduler({
      dispatch: (_request, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true
            reject(new Error('aborted by signal'))
          })
        }),
      post: (message) => posted.push(message),
    })

    scheduler.receive(positionRequest(7, 'getCompletions'))
    await new Promise((settle) => setTimeout(settle, 0))
    scheduler.receive({ control: 'cancel', id: 7 })
    await new Promise((settle) => setTimeout(settle, 0))

    assert.equal(aborted, true)
    assert.equal(posted.length, 1)
    assert.equal((posted[0] as WorkbenchLanguageServiceWorkerResponse).error?.code, 'CANCELLED')
  })

  void test('reads cancellations from the shared buffer while the worker is busy', async () => {
    const buffer = new Int32Array(createWorkbenchLanguageServiceCancellationBuffer())
    const checks: boolean[] = []
    const scheduler: WorkbenchLanguageServiceWorkerScheduler =
      new WorkbenchLanguageServiceWorkerScheduler({
        dispatch: async (request) => {
          checks.push(scheduler.isRunningRequestCancelled())
          // 主进程在 worker 算到一半时写入取消：同步代码里也能读到。
          markWorkbenchLanguageServiceRequestCancelled(buffer, request.id)
          checks.push(scheduler.isRunningRequestCancelled())
          return null
        },
        post: () => undefined,
        cancellation: buffer,
      })

    scheduler.receive(positionRequest(11, 'getCompletions'))
    // 诊断、跳转定义这类请求从不中途放弃。
    scheduler.receive(positionRequest(12, 'getDefinition'))
    await new Promise((settle) => setTimeout(settle, 0))
    assert.deepEqual(checks, [false, true, false, false])
  })

  void test('stops a superseded TypeScript semantic pass at its next checkpoint', async () => {
    const projectRoot = await realpath(await mkdtemp(join(tmpdir(), 'workbench-ts-cancel-')))
    const services = new WorkbenchLanguageServices(
      languagePathResolver,
      new ExternalLspProcessHost(),
      new ProjectToolWorkerHost(
        new URL('../src/main/workspace/language/ProjectToolWorker.ts', import.meta.url)
      )
    )
    const buffer = new Int32Array(createWorkbenchLanguageServiceCancellationBuffer())
    const content = 'export function greet(name: string) { return name }\nexport class Box {}\n'
    await writeFile(join(projectRoot, 'main.ts'), content)
    const posted: WorkbenchLanguageServiceWorkerResponse[] = []
    const scheduler = new WorkbenchLanguageServiceWorkerScheduler({
      dispatch: async (request) => {
        // 模拟请求算到一半时被新请求顶掉。
        markWorkbenchLanguageServiceRequestCancelled(buffer, request.id)
        return request.operation === 'getSemanticTokens'
          ? services.getSemanticTokens(request.request)
          : services.getDiagnostics(request.request as { projectRoot: string; path: string })
      },
      post: (message) => posted.push(message as WorkbenchLanguageServiceWorkerResponse),
      cancellation: buffer,
    })
    configureTypeScriptCancellation(() => scheduler.isRunningRequestCancelled())

    try {
      scheduler.receive({
        id: 21,
        operation: 'getSemanticTokens',
        request: { projectRoot, path: 'main.ts', content },
      })
      scheduler.receive({
        id: 22,
        operation: 'getDiagnostics',
        request: { projectRoot, path: 'main.ts', content },
      })
      for (let attempt = 0; attempt < 200 && posted.length < 2; attempt += 1)
        await new Promise((settle) => setTimeout(settle, 10))

      assert.equal(posted[0]?.id, 21)
      assert.equal(posted[0]?.error?.code, 'CANCELLED')
      // 诊断不参与顶替：照常算完。
      assert.equal(posted[1]?.id, 22)
      assert.equal(posted[1]?.error, undefined)
      assert.deepEqual((posted[1]?.result as { diagnostics: unknown[] }).diagnostics, [])

      // 没被取消的语义着色照常出结果（同一个服务还能用）。
      configureTypeScriptCancellation(() => false)
      const tokens = await services.getSemanticTokens({ projectRoot, path: 'main.ts', content })
      assert.ok(tokens.tokens.length > 0)
    } finally {
      configureTypeScriptCancellation(() => false)
      await services.dispose()
      clearTypeScriptProjectCache(projectRoot)
      await rm(projectRoot, { recursive: true, force: true })
    }
  })
})
