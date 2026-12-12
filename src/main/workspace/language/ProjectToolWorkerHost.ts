import { totalmem } from 'node:os'
import { dirname, relative, resolve } from 'node:path'
import { isMainThread, Worker } from 'node:worker_threads'

import { AppError, type SerializedError } from '@velaros-ai/velaros/core/error'

import type { WorkbenchLanguageServiceDiagnostic } from '@shared/contracts/workbench'
import {
  resolveWorkbenchToolchain,
  type WorkbenchPythonToolchain,
} from '@shared/workbenchToolchains'

import { getRelativePathInsideRoot } from '../PathContainmentHelper'
import { PathResolver } from '../PathResolver'
import type { WorkbenchCliQuery, WorkbenchProcessContext } from '../WorkbenchProcessLaunch'
import { computeWorkbenchLanguageWorkerHeapLimitMb } from './LanguageServiceMemoryGuard'
import { getWorkbenchLanguageServiceRequestTimeoutMs } from './LanguageServiceWorkerProtocol'
import { finishProjectToolRun } from './ProjectToolWorkerEndpoint'
import type { WorkbenchNativeFormatter } from './WorkbenchNativeFormatter'

async function withinProjectToolDeadline<T>(pending: Promise<T>, deadlineAt: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      pending,
      new Promise<never>((_accept, reject) => {
        timer = setTimeout(
          () => reject(new AppError('TIMEOUT', 'Project tool request timed out')),
          Math.max(0, deadlineAt - Date.now())
        )
      }),
    ])
    if (Date.now() >= deadlineAt) throw new AppError('TIMEOUT', 'Project tool request timed out')
    return result
  } finally {
    clearTimeout(timer)
  }
}

export interface ProjectToolOperationMap {
  lint: {
    input: {
      projectRoot: string
      absolutePath: string
      relativePath: string
      content: string
      pythonToolchains?: WorkbenchPythonToolchain[]
      shellCheck?: true
    }
    result: WorkbenchLanguageServiceDiagnostic[]
  }
  format: {
    input: {
      projectRoot: string
      absolutePath: string
      content: string
      pythonToolchains?: WorkbenchPythonToolchain[]
      nativeFormatter?: WorkbenchNativeFormatter
    }
    result: string | null
  }
}

export type ProjectToolLanguageOperation = 'getDiagnostics' | 'getFormat'

export interface ProjectToolOperations {
  lint(
    input: ProjectToolOperationMap['lint']['input']
  ): Promise<ProjectToolOperationMap['lint']['result']>
  format(
    input: ProjectToolOperationMap['format']['input']
  ): Promise<ProjectToolOperationMap['format']['result']>
}

/** 一组只归一个 Services/语言 worker owner；run 不把工具模块或已结算结果留到下次请求。 */
export interface ProjectToolRunner {
  run<T>(
    operation: ProjectToolLanguageOperation,
    projectRoot: string,
    body: (tools: ProjectToolOperations) => Promise<T>
  ): Promise<T>
  close(deadlineAt: number): Promise<void>
}

export type ProjectToolWorkerRequest = {
  [TOperation in keyof ProjectToolOperationMap]: {
    id: number
    operation: TOperation
    input: ProjectToolOperationMap[TOperation]['input']
  }
}[keyof ProjectToolOperationMap]

export interface ProjectToolWorkerResponse {
  id: number
  result?: ProjectToolOperationMap[keyof ProjectToolOperationMap]['result']
  error?: SerializedError
}

export type ProjectToolEndpointRequest =
  | { control: 'project-tools'; id: number; action: 'close'; requestId?: number }
  | { control: 'project-tools'; id: number; action: 'finish'; requestId: number }
  | ({ control: 'project-tools'; requestId: number; action: 'invoke' } & ProjectToolWorkerRequest)

export interface ProjectToolEndpointResponse {
  control: 'project-tools-result'
  id: number
  result?: ProjectToolWorkerResponse['result']
  error?: SerializedError
}

interface ToolThread {
  worker: Worker
  exited: Promise<number>
  exitCode?: number
  calls: Map<
    number,
    { resolve(value: ProjectToolWorkerResponse['result']): void; reject(error: Error): void }
  >
}

/** main 持有的单次真实请求；body 完成不等于物理线程已退出。 */
export class ProjectToolRequest {
  public readonly operations: ProjectToolOperations
  public thread?: ToolThread
  public starting?: Promise<ToolThread>
  public closing?: Promise<void>
  public failure?: AppError
  public stopReason?: AppError
  public readonly stopped: Promise<void>
  public readonly cliController = new AbortController()
  private readonly cliQueries = new Set<WorkbenchCliQuery>()
  private stop!: () => void

  public constructor(
    private readonly host: ProjectToolWorkerHost,
    public readonly owner: object,
    public readonly id: number,
    public readonly projectRoot: string,
    public readonly deadlineAt: number
  ) {
    this.stopped = new Promise((accept) => {
      this.stop = accept
    })
    this.operations = {
      lint: (input) => host.invoke(this, 'lint', input),
      format: (input) => host.invoke(this, 'format', input),
    }
  }

  public close(deadlineAt = this.deadlineAt, reason?: AppError): Promise<void> {
    this.closing ??= this.stopThread(reason)
    return withinProjectToolDeadline(this.closing, deadlineAt)
  }

  public registerCliQuery(query: WorkbenchCliQuery): void {
    this.cliController.signal.throwIfAborted()
    this.cliQueries.add(query)
    void query.closed.then(() => this.cliQueries.delete(query))
  }

  private async stopThread(reason?: AppError): Promise<void> {
    const stopReason = reason ?? new AppError('CLOSED', 'Project tool request is closed')
    this.stopReason = stopReason
    this.stop()
    this.cliController.abort(stopReason)
    for (const call of this.thread?.calls.values() ?? []) call.reject(this.failure ?? stopReason)
    this.thread?.calls.clear()
    // 请求可以已经超时。调用方停止等待时，实际线程仍须退出，项目释放可继续等待同一份回执。
    await this.starting?.then(
      () => undefined,
      () => undefined
    )
    const thread = this.thread
    if (thread && thread.exitCode === undefined) {
      await thread.worker.terminate()
      await thread.exited
    }
    await Promise.all([...this.cliQueries].map((query) => query.closed))
    this.host.release(this)
  }
}

/**
 * main 唯一物理 Tools Worker owner。所有请求排同一个实际线程槽，exit 前不创建后继；
 * 额外短命 isolate 使用既有 H 堆限额，H 不是两个 isolate 的聚合上限。
 */
export class ProjectToolWorkerHost implements ProjectToolRunner {
  private readonly requests = new Map<object, Map<number, ProjectToolRequest>>()
  private readonly ownerClosings = new WeakMap<object, Promise<void>>()
  private active?: ToolThread
  private nextRequest = 1
  private nextCall = 1
  private closing?: Promise<void>

  public constructor(private readonly workerPath: string | URL) {
    if (!isMainThread) throw new AppError('INVARIANT', 'Project tool workers belong to main')
  }

  public createRequest(
    owner: object,
    id: number,
    projectRoot: string,
    deadlineAt: number
  ): ProjectToolRequest {
    if (this.closing || this.ownerClosings.has(owner))
      throw new AppError('CLOSED', 'Project tool owner is closed')
    let requests = this.requests.get(owner)
    if (!requests) {
      requests = new Map()
      this.requests.set(owner, requests)
    }
    if (requests.has(id)) throw new AppError('CONFLICT', 'Project tool request already exists')
    const request = new ProjectToolRequest(this, owner, id, resolve(projectRoot), deadlineAt)
    requests.set(id, request)
    return request
  }

  public async run<T>(
    operation: ProjectToolLanguageOperation,
    projectRoot: string,
    body: (tools: ProjectToolOperations) => Promise<T>
  ): Promise<T> {
    const deadlineAt = Date.now() + getWorkbenchLanguageServiceRequestTimeoutMs(operation)
    const canonicalRoot = await withinProjectToolDeadline(
      new PathResolver().resolveProjectRoot(projectRoot),
      deadlineAt
    )
    const request = this.createRequest(this, this.nextRequest++, canonicalRoot, deadlineAt)
    return finishProjectToolRun(
      () =>
        withinProjectToolDeadline(
          Promise.resolve().then(() => body(request.operations)),
          request.deadlineAt
        ),
      async () => {
        const interrupted = request.stopReason
        await request.close()
        if (interrupted) throw interrupted
      }
    )
  }

  private assertActive(request: ProjectToolRequest): void {
    if (request.failure) throw request.failure
    if (request.stopReason) throw request.stopReason
    if (this.closing || this.ownerClosings.has(request.owner))
      throw new AppError('CLOSED', 'Project tool owner is closed')
    if (Date.now() >= request.deadlineAt)
      throw new AppError('TIMEOUT', 'Project tool request timed out')
  }

  private start(request: ProjectToolRequest): Promise<ToolThread> {
    if (request.starting) return request.starting
    request.starting = (async () => {
      this.assertActive(request)
      while (this.active) {
        await withinProjectToolDeadline(
          Promise.race([this.active.exited, request.stopped]),
          request.deadlineAt
        )
        this.assertActive(request)
      }
      // request 已在 main 登记；构造和真实 Worker/回执接纳间没有 await。
      const worker = new Worker(this.workerPath, {
        resourceLimits: {
          maxOldGenerationSizeMb: computeWorkbenchLanguageWorkerHeapLimitMb(totalmem()),
        },
      })
      let resolveExit!: (code: number) => void
      const thread: ToolThread = {
        worker,
        exited: new Promise((accept) => {
          resolveExit = accept
        }),
        calls: new Map(),
      }
      request.thread = thread
      this.active = thread
      const fail = (error: AppError): void => {
        request.failure ??= error
        for (const call of thread.calls.values()) call.reject(error)
        thread.calls.clear()
      }
      worker.on('message', (message: ProjectToolWorkerResponse) => {
        const call = thread.calls.get(message.id)
        if (!call) return
        thread.calls.delete(message.id)
        if (message.error) call.reject(AppError.fromJSON(message.error))
        else call.resolve(message.result)
      })
      worker.on('error', (error) => fail(AppError.from(error, 'PLATFORM')))
      worker.on('messageerror', (error) => fail(AppError.from(error, 'IPC')))
      worker.on('exit', (code) => {
        thread.exitCode = code
        if (this.active === thread) this.active = undefined
        if (!request.closing) fail(new AppError('PLATFORM', `Project tool worker exited (${code})`))
        resolveExit(code)
        // 保留原超时/终止失败 Promise；实际 exit 后不再强持已关闭的线程/请求。
        if (request.stopReason) this.release(request)
      })
      return thread
    })()
    return request.starting
  }

  public async invoke<TOperation extends keyof ProjectToolOperationMap>(
    request: ProjectToolRequest,
    operation: TOperation,
    input: ProjectToolOperationMap[TOperation]['input']
  ): Promise<ProjectToolOperationMap[TOperation]['result']> {
    this.assertActive(request)
    if (resolve(input.projectRoot) !== request.projectRoot)
      throw new AppError('CONFLICT', 'Project tool request changed project')
    const nativeFormatter = 'nativeFormatter' in input ? input.nativeFormatter : undefined
    const shellCheck = 'shellCheck' in input && input.shellCheck
    if (input.pythonToolchains || nativeFormatter || shellCheck) {
      if (getRelativePathInsideRoot(request.projectRoot, input.absolutePath) === null)
        throw new AppError('CONFLICT', 'Project tool path is outside its project')
      const cwd = dirname(input.absolutePath)
      const context: WorkbenchProcessContext = {
        projectRoot: request.projectRoot,
        cwd,
        env: process.env,
        runtime: resolveWorkbenchToolchain(
          input.pythonToolchains ?? [],
          relative(request.projectRoot, cwd)
        ),
        signal: request.cliController.signal,
        pathResolver: new PathResolver(),
        registerCliQuery: (query) => request.registerCliQuery(query),
      }
      if (nativeFormatter) {
        const { formatWorkbenchNativeDocument } = await import('./WorkbenchNativeFormatter')
        return (await formatWorkbenchNativeDocument(
          nativeFormatter,
          input.absolutePath,
          input.content,
          context,
          request.deadlineAt
        )) as ProjectToolOperationMap[TOperation]['result']
      }
      if (shellCheck) {
        const { lintWorkbenchShellDocument } = await import('./WorkbenchShellCheck')
        return (await lintWorkbenchShellDocument(
          input.relativePath,
          input.content,
          context,
          request.deadlineAt
        )) as ProjectToolOperationMap[TOperation]['result']
      }
      const { formatWorkbenchPythonDocument, lintWorkbenchPythonDocument } = await import(
        './WorkbenchPythonTools'
      )
      const result =
        operation === 'lint' && 'relativePath' in input
          ? await lintWorkbenchPythonDocument(
              input.absolutePath,
              input.relativePath,
              input.content,
              context,
              request.deadlineAt
            )
          : await formatWorkbenchPythonDocument(
              input.absolutePath,
              input.content,
              context,
              request.deadlineAt
            )
      if (result !== null) return result as ProjectToolOperationMap[TOperation]['result']
    }
    const thread = await this.start(request)
    this.assertActive(request)
    const id = this.nextCall++
    const result = new Promise<ProjectToolWorkerResponse['result']>((accept, reject) => {
      thread.calls.set(id, { resolve: accept, reject })
      try {
        thread.worker.postMessage({ id, operation, input } as ProjectToolWorkerRequest)
      } catch (error) {
        thread.calls.delete(id)
        reject(AppError.from(error, 'IPC'))
      }
    })
    return (await withinProjectToolDeadline(
      result,
      request.deadlineAt
    )) as ProjectToolOperationMap[TOperation]['result']
  }

  public release(request: ProjectToolRequest): void {
    const requests = this.requests.get(request.owner)
    if (requests?.get(request.id) === request) requests.delete(request.id)
    if (requests?.size === 0) this.requests.delete(request.owner)
  }

  public finishRequest(owner: object, id: number): Promise<void> {
    return this.requests.get(owner)?.get(id)?.close() ?? Promise.resolve()
  }

  public closeOwner(owner: object, deadlineAt: number): Promise<void> {
    const current = this.ownerClosings.get(owner)
    if (current) return current
    const requests = [...(this.requests.get(owner)?.values() ?? [])]
    const closing = Promise.resolve().then(() => this.closeRequests(requests, deadlineAt))
    this.ownerClosings.set(owner, closing)
    return closing
  }

  public closeProject(projectRoot: string, deadlineAt: number): Promise<void> {
    const root = resolve(projectRoot)
    const requests = [...this.requests.values()]
      .flatMap((group) => [...group.values()])
      .filter((request) => request.projectRoot === root)
    return this.closeRequests(
      requests,
      deadlineAt,
      new AppError('CANCELLED', 'Language project was released')
    )
  }

  private async closeRequests(
    requests: ProjectToolRequest[],
    deadlineAt: number,
    reason?: AppError
  ): Promise<void> {
    const results = await withinProjectToolDeadline(
      Promise.allSettled(requests.map((request) => request.close(deadlineAt, reason))),
      deadlineAt
    )
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    )
    if (failures.length) throw new AggregateError(failures, 'Project tool workers did not close')
  }

  public close(deadlineAt: number): Promise<void> {
    if (this.closing) return this.closing
    const requests = [...this.requests.values()].flatMap((group) => [...group.values()])
    this.closing = Promise.resolve().then(() => this.closeRequests(requests, deadlineAt))
    return this.closing
  }
}
