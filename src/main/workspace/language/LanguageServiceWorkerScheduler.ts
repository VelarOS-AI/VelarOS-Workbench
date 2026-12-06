import { AppError } from '@velaros-ai/velaros/core/error'

import { workbenchMainText } from '../../i18n/workbenchMainMessages'

import {
  getWorkbenchLanguageServiceWorkerPriority,
  isWorkbenchLanguageServiceOperationSuperseded,
  isWorkbenchLanguageServiceRequestCancelled,
  isWorkbenchLanguageServiceWorkerControl,
  type WorkbenchLanguageServiceWorkerControl,
  type WorkbenchLanguageServiceWorkerMessage,
  type WorkbenchLanguageServiceWorkerPong,
  type WorkbenchLanguageServiceWorkerPriority,
  type WorkbenchLanguageServiceWorkerRequest,
  type WorkbenchLanguageServiceWorkerResponse,
} from './LanguageServiceWorkerProtocol'

export interface WorkbenchLanguageServiceWorkerSchedulerOptions {
  dispatch: (
    request: WorkbenchLanguageServiceWorkerRequest,
    signal: AbortSignal,
    yieldToInteractive: (phase?: 'startup') => void
  ) => Promise<unknown>
  post: (
    message: WorkbenchLanguageServiceWorkerResponse | WorkbenchLanguageServiceWorkerPong
  ) => void
  /** 与主进程共享的取消缓冲（见 markWorkbenchLanguageServiceRequestCancelled）。 */
  cancellation?: Int32Array
}

interface RunningLanguageServiceRequest {
  request: WorkbenchLanguageServiceWorkerRequest
  controller: AbortController
  cancelled: boolean
}

const MaxConcurrentExternalStartups = 2

/**
 * worker 里的请求调度：同一时刻只算一个请求（TypeScript LanguageService 的 overlay 与缓存是可变状态），
 * 生命周期与交互请求越过诊断、语义着色这类后台积压先算。控制消息不排队：`ping` 立刻回 `pong`，
 * `cancel` 把排队的请求丢掉、让正在算的尽快放弃。
 */
export class WorkbenchLanguageServiceWorkerScheduler {
  private readonly queues: Record<
    WorkbenchLanguageServiceWorkerPriority,
    WorkbenchLanguageServiceWorkerRequest[]
  > = {
    lifecycle: [],
    interactive: [],
    background: [],
  }
  private running: Nullable<RunningLanguageServiceRequest> = null
  private readonly yieldedBackground = new Map<number, RunningLanguageServiceRequest>()
  private readonly starting = new Map<number, RunningLanguageServiceRequest>()
  private yieldedHover: Nullable<RunningLanguageServiceRequest> = null
  private draining = false

  public constructor(private readonly options: WorkbenchLanguageServiceWorkerSchedulerOptions) {}

  /** 正在处理请求（内存看守此时不动手）。 */
  public get busy(): boolean {
    return (
      this.draining ||
      this.starting.size > 0 ||
      this.yieldedBackground.size > 0 ||
      this.yieldedHover !== null
    )
  }

  public receive(message: WorkbenchLanguageServiceWorkerMessage): void {
    if (isWorkbenchLanguageServiceWorkerControl(message)) {
      this.control(message)
      return
    }
    this.queues[getWorkbenchLanguageServiceWorkerPriority(message.operation)].push(message)
    void this.drain()
  }

  /**
   * 正在算的请求已被新请求顶掉。TypeScript 在同步计算里的取消检查点调用它：那时收不到消息，只能读共享缓冲。
   * 只有跟着光标走的请求会被顶掉；诊断这类请求中途放弃会让 TypeScript 丢掉整个类型检查器，从不取消。
   */
  public isRunningRequestCancelled(): boolean {
    const running = this.running
    if (!running || !isWorkbenchLanguageServiceOperationSuperseded(running.request.operation))
      return false
    if (!running.cancelled && this.options.cancellation)
      running.cancelled = isWorkbenchLanguageServiceRequestCancelled(
        this.options.cancellation,
        running.request.id
      )
    return running.cancelled
  }

  private control(message: WorkbenchLanguageServiceWorkerControl): void {
    if (message.control === 'ping') {
      this.options.post({ control: 'pong', id: message.id })
      return
    }
    // 还在排队：直接丢掉，主进程那边已经不等它的答复了。
    for (const queue of Object.values(this.queues)) {
      const index = queue.findIndex((request) => request.id === message.id)
      if (index < 0) continue
      queue.splice(index, 1)
      return
    }
    const running =
      this.running?.request.id === message.id
        ? this.running
        : this.yieldedHover?.request.id === message.id
          ? this.yieldedHover
          : (this.starting.get(message.id) ?? this.yieldedBackground.get(message.id))
    if (!running) return
    running.cancelled = true
    running.controller.abort()
  }

  private next(): WorkbenchLanguageServiceWorkerRequest | undefined {
    return (
      this.queues.lifecycle.shift() ??
      this.takeReady(this.queues.interactive) ??
      (this.yieldedBackground.size === 0 ? this.takeReady(this.queues.background) : undefined)
    )
  }

  private takeReady(queue: WorkbenchLanguageServiceWorkerRequest[]) {
    const index = queue.findIndex((request) => {
      if (!request.externalServiceId && request.operation !== 'getFileRenameEdits') return true
      if (request.externalServiceId && this.starting.size >= MaxConcurrentExternalStartups)
        return false
      // C# hover and navigation can resolve a source declaration while the server loads.
      if (
        request.externalServiceId === 'csharp' &&
        (request.operation === 'getHover' || request.operation === 'getDefinition')
      )
        return true
      return ![...this.starting.values()].some(
        ({ request: pending }) =>
          'projectRoot' in pending.request &&
          'projectRoot' in request.request &&
          pending.request.projectRoot === request.request.projectRoot &&
          (request.operation === 'getFileRenameEdits' ||
            pending.externalServiceId === request.externalServiceId)
      )
    })
    return index < 0 ? undefined : queue.splice(index, 1)[0]
  }

  private async drain(): Promise<void> {
    if (this.draining) return
    this.draining = true
    try {
      for (let request = this.next(); request; request = this.next()) await this.handle(request)
    } finally {
      this.draining = false
    }
  }

  private async handle(request: WorkbenchLanguageServiceWorkerRequest): Promise<void> {
    const running: RunningLanguageServiceRequest = {
      request,
      controller: new AbortController(),
      cancelled: false,
    }
    this.running = running
    let release: () => void = () => undefined
    const yielded = new Promise<void>((resolve) => {
      release = resolve
    })
    const completed = this.execute(running, (phase) => {
      // While a server starts, hold requests sharing its mutable document state.
      // A different language or workspace can already serve its requests.
      if (phase === 'startup') {
        if (
          this.running === running &&
          request.externalServiceId &&
          this.starting.size < MaxConcurrentExternalStartups
        ) {
          this.starting.set(request.id, running)
          release()
        }
        return
      }
      // 文档已同步。等待外部服务器的悬浮不必挡住补全和跳转。
      const resumedAfterStartup = this.starting.get(request.id) === running
      if (this.running !== running && !resumedAfterStartup) return
      if (getWorkbenchLanguageServiceWorkerPriority(request.operation) === 'background')
        this.yieldedBackground.set(request.id, running)
      else if (request.operation === 'getHover' && !this.yieldedHover) this.yieldedHover = running
      else return
      this.starting.delete(request.id)
      release()
      if (resumedAfterStartup && !this.draining) void this.drain()
    }).finally(() => {
      this.starting.delete(request.id)
      this.yieldedBackground.delete(request.id)
      if (this.yieldedHover === running) this.yieldedHover = null
      if (this.running === running) this.running = null
      if (!this.draining) void this.drain()
    })
    await Promise.race([completed, yielded])
    if (this.running === running) this.running = null
  }

  private async execute(
    running: RunningLanguageServiceRequest,
    yieldToInteractive: (phase?: 'startup') => void
  ): Promise<void> {
    const { request } = running
    let response: WorkbenchLanguageServiceWorkerResponse
    try {
      // 排队时就被顶掉了（取消消息还没轮到处理，共享缓冲里已经有它）：不必再算。
      if (this.isRunningRequestCancelled())
        throw new AppError('CANCELLED', workbenchMainText('language.requestCancelledPlain'))
      response = {
        id: request.id,
        result: await this.options.dispatch(request, running.controller.signal, yieldToInteractive),
      }
    } catch (error) {
      // 取消后抛出的任何东西（TypeScript 的取消异常、被中止的外部请求）都按取消答复。
      response = {
        id: request.id,
        error: (running.cancelled
          ? new AppError(
              'CANCELLED',
              workbenchMainText('language.serviceRequestCancelled', {
                operation: request.operation,
              })
            )
          : AppError.from(error)
        ).toJSON(),
      }
    }
    this.options.post(response)
  }
}
