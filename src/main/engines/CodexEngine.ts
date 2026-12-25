import type { AppLocale, ReasoningLevel } from '@velaros-ai/ui/conversation/contracts'
import {
  isArray,
  isFiniteNumber,
  isNonBlankString,
  isPlainObject,
  isString,
  Log,
  optionalWhen,
} from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'

import type {
  WorkbenchAgentEngineModel,
  WorkbenchAgentEngineStatus,
  WorkbenchConversationImage,
  WorkbenchPermissionConfirmationMode,
} from '../../shared/workbenchConversation'
import {
  WorkbenchCodexCustomProvider,
  type WorkbenchCodexService,
} from '../../shared/workbenchSettingsWindow'
import { workbenchMainText } from '../i18n/workbenchMainMessages'

import {
  CodexAppServerClient,
  CodexRpcError,
  type CodexServerRequest,
} from './CodexAppServerClient'
import type { WorkbenchCodexSelection } from './WorkbenchCodexFeature'
import { engineInstructions } from './WorkbenchEngineInstructions'
import {
  displayPath,
  type EngineAction,
  engineConfirmation,
  oneLine,
  projectRelativePaths,
} from './WorkbenchEnginePermissions'
import {
  engineFailure,
  resolveEngineCommand,
  withTimeout,
  type WorkbenchEngineEnvironmentSource,
  type WorkbenchEngineCommand,
} from './WorkbenchEngineProcess'
import type { EngineRunSurface } from './WorkbenchEngineRunSurface'
import type {
  WorkbenchAgentEngine,
  WorkbenchEngineRunInput,
  WorkbenchEngineRunResult,
} from './WorkbenchEngineTypes'

const log = Log.tag('CodexEngine')

/** 起 app-server、探模型与账号最多等这么久。 */
const StatusTimeoutMs = 20_000
const TitleChars = 160
/** 没有回合在跑这么久，就停下常驻的 app-server；下次用到再起（起一次不到一秒）。 */
const IdleCloseMs = 5 * 60_000
/** 思考力度从低到高；模型不支持所选的档时取它支持的、不超过所选的最高一档。 */
const EffortOrder: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']

interface CodexActiveRun {
  readonly input: WorkbenchEngineRunInput
  threadId: Nullable<string>
  connection?: CodexConnection
  readonly preparing: Set<Promise<unknown>>
  readonly translator: CodexTranslator
  turnId: Nullable<string>
  turnRequested: boolean
  interrupt?: Promise<unknown>
  settled: boolean
  /** 最近一次不再重试的错误；回合以失败收尾时用它说明原因。 */
  lastError?: string
  model?: string
  settle(outcome: { status: 'completed' | 'aborted' } | { error: unknown }): void
}

interface CodexConnection {
  readonly efforts: Map<string, readonly string[]>
  readonly runs: Map<string, CodexActiveRun>
  readonly requests: Map<string, AbortController>
  provider?: string
  version?: string
  customModel?: string
  readonly ready: Promise<CodexAppServerClient>
  client?: CodexAppServerClient
  closing?: Promise<void>
  stopReason?: AppError
}

/**
 * Codex 引擎：起本机装好的 `codex app-server`（一个进程跑所有会话，每个 Workbench 会话一条 thread），走它的
 * JSON-RPC 协议。登录、模型、工具、AGENTS.md 与会话记录都归 Codex；Workbench 把回答、命令、改文件画进对话，
 * 按 Workbench 的权限档回答它的审批请求，把它的提问变成提问卡。
 */
export class CodexEngine implements WorkbenchAgentEngine {
  public readonly id = 'codex' as const
  public readonly label = 'Codex'
  private connection?: CodexConnection
  private closing?: Promise<void>
  private readonly connections = new Set<CodexConnection>()
  private readonly owners = new Set<CodexActiveRun>()
  private idleTimer?: ReturnType<typeof setTimeout>

  public constructor(
    private readonly environment: WorkbenchEngineEnvironmentSource,
    private readonly clientVersion: string,
    private readonly feature?: {
      selection(): Promise<WorkbenchCodexSelection>
    }
  ) {}

  public async status(signal?: AbortSignal): Promise<WorkbenchAgentEngineStatus> {
    try {
      const client = await withTimeout(
        this.connect(null),
        StatusTimeoutMs,
        workbenchMainText('engines.codexNoResponse'),
        signal
      )
      const connection = [...this.connections].find((entry) => entry.client === client)!
      const [account, models] = await withTimeout(
        Promise.all([
          client.request('account/read', { refreshToken: false }),
          this.listModels(client, connection),
        ]),
        StatusTimeoutMs,
        workbenchMainText('engines.codexNoResponse'),
        signal
      )
      if (
        isPlainObject(account) &&
        account.requiresOpenaiAuth === true &&
        !isPlainObject(account.account)
      )
        return {
          id: this.id,
          available: false,
          problem: 'signed-out',
          reason: workbenchMainText('engines.codexSignedOut'),
          models,
        }
      if (models.length === 0)
        return {
          id: this.id,
          available: false,
          problem: 'error',
          reason: workbenchMainText('engines.codexNoModels'),
          models,
        }
      return { id: this.id, available: true, version: connection.version, models }
    } catch (error) {
      return engineFailure(this.id, error)
    } finally {
      this.scheduleIdleClose()
    }
  }

  public async services(): Promise<WorkbenchCodexService[]> {
    const services = new Map<string, string>([['openai', 'OpenAI']])
    try {
      const config = await withTimeout(
        this.connect(null).then((client) => this.readConfig(client)),
        StatusTimeoutMs,
        workbenchMainText('engines.codexNoResponse')
      )
      if (isNonBlankString(config.model_provider))
        services.set(
          config.model_provider,
          services.get(config.model_provider) ?? config.model_provider
        )
      if (isPlainObject(config.model_providers)) {
        for (const [id, provider] of Object.entries(config.model_providers)) {
          if (isPlainObject(provider) && isNonBlankString(provider.name))
            services.set(id, provider.name)
        }
      }
    } catch (error) {
      log.debug('Could not list Codex services', { error: AppError.getMessage(error) })
    } finally {
      this.scheduleIdleClose()
    }
    return [...services].map(([id, name]) => ({ id, name }))
  }

  /** New runs use the new Feature selection; an existing turn owns its original process. */
  public configurationChanged(): void {
    const previous = this.connection
    this.connection = undefined
    this.scheduleIdleClose()
    this.closeRetired(previous)
  }

  public async run(input: WorkbenchEngineRunInput): Promise<WorkbenchEngineRunResult> {
    const { signal, ref } = input
    let resolveOutcome!: (value: WorkbenchEngineRunResult) => void
    let rejectOutcome!: (error: unknown) => void
    const outcome = new Promise<WorkbenchEngineRunResult>((resolve, reject) => {
      resolveOutcome = resolve
      rejectOutcome = reject
    })
    // 回合开不出来时没人等它：失败由下面的 catch 交出去。
    void outcome.catch(() => undefined)
    const run: CodexActiveRun = {
      input,
      threadId: null,
      preparing: new Set(),
      translator: new CodexTranslator(input.surface, ref.projectRoot, input.locale),
      turnId: null,
      turnRequested: false,
      settled: false,
      settle: (result) => {
        if (run.settled) return
        run.settled = true
        if (run.threadId && run.connection?.runs.get(run.threadId) === run)
          run.connection.runs.delete(run.threadId)
        this.owners.delete(run)
        if ('error' in result) rejectOutcome(result.error)
        else resolveOutcome(result)
      },
    }
    this.owners.add(run)
    const stop = (): void => this.interrupt(run)
    signal.addEventListener('abort', stop, { once: true })
    try {
      signal.throwIfAborted()
      const client = await withTimeout(
        this.connect(run),
        StatusTimeoutMs,
        workbenchMainText('engines.codexNoResponse'),
        signal
      )
      const connection = run.connection!
      const permissions = codexPermissions(input.permissionMode, ref.projectRoot)
      const selectedModel = connection.customModel ?? input.model
      const settings = {
        cwd: ref.projectRoot,
        approvalPolicy: permissions.approvalPolicy,
        approvalsReviewer: 'user',
        sandbox: permissions.sandbox,
        developerInstructions: engineInstructions(input.executionModes, input.locale),
        model: selectedModel,
        modelProvider: connection.provider,
      }
      let thread: ReturnType<typeof readThread> = null
      if (input.resume) {
        try {
          thread = readThread(
            await this.prepare(run, () =>
              client.request('thread/resume', {
                threadId: input.resume,
                excludeTurns: true,
                ...settings,
              })
            )
          )
        } catch (error) {
          signal.throwIfAborted()
          // Configuration or permission errors must not discard the saved thread.
          if (
            !(error instanceof CodexRpcError) ||
            error.rpcCode !== -32600 ||
            !/no rollout found|thread not found|no such thread/iu.test(error.message)
          )
            throw error
          log.info('Codex thread no longer exists', { threadId: input.resume })
        }
        if (!thread) await this.prepare(run, () => input.sessionLost())
      }
      const resumed = thread !== null
      thread ??= readThread(
        await this.prepare(run, () =>
          client.request('thread/start', { ...settings, ephemeral: false })
        )
      )
      if (!thread) throw new AppError('PROTOCOL', workbenchMainText('engines.codexNoThread'))
      const threadId = thread.id
      if (connection.runs.has(threadId))
        throw new AppError('VALIDATION', workbenchMainText('engines.conversationBusy'))
      run.threadId = threadId
      run.model = selectedModel ?? thread.model
      connection.runs.set(threadId, run)
      await this.prepare(run, () => input.sessionStarted(threadId))
      if (input.executionModes.includes('goal') || resumed)
        await this.prepare(run, () => this.applyGoal(client, threadId, input))
      signal.throwIfAborted()
      const effort = codexEffort(
        input.reasoningLevel,
        run.model ? connection.efforts.get(run.model) : undefined
      )
      if (run.settled) return await outcome
      run.preparing.clear()
      run.turnRequested = true
      const starting = client.request('turn/start', {
        threadId,
        input: userInput(input.text, input.images),
        cwd: ref.projectRoot,
        approvalPolicy: permissions.approvalPolicy,
        sandboxPolicy: permissions.sandboxPolicy,
        model: selectedModel,
        effort,
      })
      // 回执仍归这个 owner；真实 started/completed 不必等 turn/start 的响应。
      void starting.then(
        (turn) => {
          if (isPlainObject(turn) && isPlainObject(turn.turn) && isNonBlankString(turn.turn.id))
            this.started(run, turn.turn.id)
        },
        (error: unknown) => {
          if (run.settled) return
          if (!run.turnId && AppError.from(error).code === 'PROTOCOL') run.settle({ error })
          else run.lastError = AppError.getMessage(error)
        }
      )
      return await outcome
    } catch (error) {
      // 撤销的是后续准入；已发的准备请求与持久化仍须由原 owner 收完。
      if (!run.turnRequested) {
        const connection = run.connection
        const results = await Promise.allSettled([...run.preparing])
        const expectedCancel = (reason: unknown): boolean =>
          signal.aborted && (reason === signal.reason || reason === connection?.stopReason)
        const failures = new Set<unknown>(expectedCancel(error) ? [] : [error])
        for (const result of results)
          if (result.status === 'rejected' && !expectedCancel(result.reason))
            failures.add(result.reason)
        if (connection?.closing) {
          try {
            await connection.closing
          } catch (closeError) {
            failures.add(closeError)
          }
          await connection.client?.exited
        } else if (
          connection?.client &&
          (results.some(
            (result) => result.status === 'rejected' && result.reason === connection.client?.failure
          ) ||
            connection.client.failure)
        ) {
          await connection.client.exited
        }
        const errors = [...failures]
        if (errors.length)
          run.settle({
            error:
              errors.length === 1
                ? errors[0]
                : new AggregateError(
                    errors,
                    errors.map((failure) => AppError.getMessage(failure)).join('\n')
                  ),
          })
        else run.settle({ status: 'aborted' })
      }
      return await outcome
    } finally {
      signal.removeEventListener('abort', stop)
      this.closeRetired(run.connection)
      this.scheduleIdleClose()
    }
  }

  public close(): Promise<void> {
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
    const reason = new AppError('CANCELLED', workbenchMainText('engines.cancelled'))
    this.closing ??= Promise.allSettled(
      [...this.connections].map((connection) => this.closeConnection(connection, reason))
    ).then((results) => {
      const failures = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : []
      )
      if (failures.length === 1) throw failures[0]
      if (failures.length)
        throw new AggregateError(failures, workbenchMainText('engines.codexClosed'))
    })
    return this.closing
  }

  /** 常驻的 app-server：第一次用时起，闲下来或退出了下次再起。 */
  private connect(run: Nullable<CodexActiveRun>): Promise<CodexAppServerClient> {
    run?.input.signal.throwIfAborted()
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
    if (this.closing)
      return Promise.reject(new AppError('CLOSED', workbenchMainText('engines.codexClosed')))
    if (this.connection?.closing) return this.connection.closing.then(() => this.connect(run))
    if (this.connection) {
      if (run) {
        run.connection = this.connection
        run.preparing.add(this.connection.ready)
      }
      return this.connection.ready
    }
    const connection: CodexConnection = {
      efforts: new Map(),
      runs: new Map(),
      requests: new Map(),
      ready: Promise.resolve().then(async () => {
        const selection = await this.feature?.selection()
        connection.provider = selection?.provider ?? undefined
        connection.version = selection?.version
        connection.customModel = selection?.custom?.model
        const command: WorkbenchEngineCommand = selection?.executable
          ? {
              executable: selection.executable,
              env: await this.environment.getEnvironment().catch((error: unknown) => {
                log.debug('Could not resolve Codex shell environment', {
                  error: AppError.getMessage(error),
                })
                return { ...process.env }
              }),
            }
          : await resolveEngineCommand(this.environment, 'codex', this.label)
        if (connection.stopReason || this.closing)
          throw (
            connection.stopReason ??
            new AppError('CLOSED', workbenchMainText('engines.codexClosed'))
          )
        const overrides = connection.provider
          ? [`model_provider=${tomlString(connection.provider)}`]
          : []
        if (selection?.custom) {
          const { baseURL, model, apiKey } = selection.custom
          const prefix = `model_providers.${WorkbenchCodexCustomProvider}`
          overrides.push(
            `model=${tomlString(model)}`,
            `${prefix}.name="ADE Responses"`,
            `${prefix}.base_url=${tomlString(baseURL)}`,
            `${prefix}.wire_api="responses"`,
            `${prefix}.requires_openai_auth=false`
          )
          if (apiKey) {
            const key = 'VELAROS_CODEX_SERVICE_API_KEY'
            command.env = { ...command.env, [key]: apiKey }
            overrides.push(`${prefix}.env_key="${key}"`, `shell_environment_policy.set.${key}=""`)
          }
        }
        const client = CodexAppServerClient.start(
          command,
          {
            notification: (method, params) => {
              this.notification(connection, method, params)
            },
            request: (request) => this.request(connection, request),
            closed: (error) => {
              this.connections.delete(connection)
              if (this.connection === connection) this.connection = undefined
              for (const run of connection.runs.values()) {
                if (!run.turnRequested) continue
                void (async () => {
                  let failure: unknown = connection.client?.failure ?? error
                  if (connection.closing) {
                    try {
                      await connection.closing
                    } catch (closeError) {
                      failure = closeError
                    }
                  }
                  if (run.input.signal.aborted && failure === connection.stopReason)
                    run.settle({ status: 'aborted' })
                  else run.settle({ error: failure })
                })()
              }
            },
          },
          overrides
        )
        connection.client = client
        await client.initialize(this.clientVersion, StatusTimeoutMs)
        return client
      }),
    }
    this.connection = connection
    this.connections.add(connection)
    if (run) {
      run.connection = connection
      run.preparing.add(connection.ready)
    }
    void connection.ready.catch(() => {
      if (!connection.client) {
        this.connections.delete(connection)
        if (this.connection === connection) this.connection = undefined
      }
    })
    return connection.ready
  }

  private closeRetired(connection: CodexConnection | undefined): void {
    if (
      !connection ||
      this.connection === connection ||
      [...this.owners].some((run) => run.connection === connection)
    )
      return
    void this.closeConnection(
      connection,
      new AppError('CLOSED', workbenchMainText('engines.codexClosed'))
    ).catch((error: unknown) =>
      log.warn('Could not close retired Codex process', { error: AppError.getMessage(error) })
    )
  }

  private closeConnection(
    connection: CodexConnection | undefined,
    reason: AppError
  ): Promise<void> {
    if (!connection) return Promise.resolve()
    connection.stopReason ??= reason
    if (!connection.client) {
      if (this.connection === connection) this.connection = undefined
      return Promise.resolve()
    }
    connection.closing ??= connection.client.close(connection.stopReason)
    return connection.closing
  }

  private async prepare<T>(run: CodexActiveRun, action: () => Promise<T>): Promise<T> {
    const { signal } = run.input
    signal.throwIfAborted()
    if (run.settled) throw new AppError('CLOSED', workbenchMainText('engines.codexClosed'))
    const pending = action()
    run.preparing.add(pending)
    let abort!: () => void
    try {
      const value = await Promise.race([
        new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason)
          signal.addEventListener('abort', abort, { once: true })
          if (signal.aborted) abort()
        }),
        pending,
      ])
      signal.throwIfAborted()
      if (run.settled) throw new AppError('CLOSED', workbenchMainText('engines.codexClosed'))
      return value
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  private started(run: CodexActiveRun, turnId: string): void {
    if (run.settled || !run.turnRequested || (run.turnId && run.turnId !== turnId)) return
    if (!run.turnId) {
      run.turnId = turnId
      run.input.accepted()
    }
    if (run.input.signal.aborted) this.interrupt(run)
  }

  private interrupt(run: CodexActiveRun): void {
    const client = run.connection?.client
    if (run.settled || !client || !run.threadId || !run.turnId || run.interrupt) return
    run.interrupt = client.request('turn/interrupt', { threadId: run.threadId, turnId: run.turnId })
    void run.interrupt.catch((error: unknown) => {
      log.warn('Codex 回合仍在等待停止确认', { error: AppError.getMessage(error) })
    })
  }

  /** 没有回合在跑时，过一阵停下 app-server：不用 Codex 的人不必一直开着它。 */
  private scheduleIdleClose(): void {
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
    if (this.owners.size > 0 || !this.connection || this.closing) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.owners.size === 0)
        void this.closeConnection(
          this.connection,
          new AppError('CLOSED', workbenchMainText('engines.codexClosed'))
        ).catch((error: unknown) =>
          log.warn('关闭空闲 Codex 失败', { error: AppError.getMessage(error) })
        )
    }, IdleCloseMs)
    this.idleTimer.unref()
  }

  private async readConfig(client: CodexAppServerClient): Promise<Record<string, unknown>> {
    const response = await client.request('config/read', {
      includeLayers: false,
      excludeOrigins: true,
    })
    return isPlainObject(response) && isPlainObject(response.config) ? response.config : {}
  }

  private async listModels(
    client: CodexAppServerClient,
    connection: CodexConnection
  ): Promise<WorkbenchAgentEngineModel[]> {
    if (connection.customModel)
      return [{ value: connection.customModel, label: connection.customModel, isDefault: true }]
    const config = await this.readConfig(client).catch((error: unknown) => {
      if (error instanceof CodexRpcError && error.rpcCode === -32601)
        return {} as Record<string, unknown>
      throw error
    })
    const configuredModel = isNonBlankString(config.model) ? config.model : undefined
    const entries: Record<string, unknown>[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      const response = await client.request('model/list', {
        includeHidden: false,
        modelProvider: connection.provider,
        cursor,
      })
      if (!isPlainObject(response) || !isArray(response.data)) break
      entries.push(...response.data.filter(isPlainObject))
      cursor =
        isNonBlankString(response.nextCursor) && !seen.has(response.nextCursor)
          ? response.nextCursor
          : undefined
      if (cursor) seen.add(cursor)
    } while (cursor && seen.size < 20)
    connection.efforts.clear()
    const models = entries.flatMap((entry) => {
      const value = [entry.model, entry.id].find(isNonBlankString)
      if (!value) return []
      const efforts = isArray(entry.supportedReasoningEfforts)
        ? entry.supportedReasoningEfforts.flatMap((option) =>
            isPlainObject(option) && isNonBlankString(option.reasoningEffort)
              ? [option.reasoningEffort]
              : []
          )
        : []
      if (connection.efforts.has(value)) return []
      connection.efforts.set(value, efforts)
      return [
        {
          value,
          label: isNonBlankString(entry.displayName) ? entry.displayName : value,
          description: optionalWhen(isNonBlankString, entry.description),
          isDefault: optionalWhen(
            configuredModel ? value === configuredModel : entry.isDefault === true,
            true
          ),
        },
      ]
    })
    if (configuredModel && !connection.efforts.has(configuredModel))
      models.unshift({
        value: configuredModel,
        label: configuredModel,
        description: undefined,
        isDefault: true,
      })
    return models
  }

  /** 目标模式交给 Codex 自己的目标；没开时清掉上一轮留下的。 */
  private async applyGoal(
    client: CodexAppServerClient,
    threadId: string,
    input: WorkbenchEngineRunInput
  ): Promise<void> {
    if (input.executionModes.includes('goal') && input.text.trim())
      await client.request('thread/goal/set', {
        threadId,
        objective: input.text,
        status: 'active',
        origin: 'user',
      })
    else {
      try {
        await client.request('thread/goal/clear', { threadId, origin: 'user' })
      } catch (error) {
        if (!(error instanceof CodexRpcError) || error.rpcCode !== -32601) throw error
      }
    }
  }

  private notification(
    connection: CodexConnection,
    method: string,
    params: Record<string, unknown>
  ): void {
    const threadId = isString(params.threadId) ? params.threadId : undefined
    const run = threadId ? connection.runs.get(threadId) : undefined
    if (!run || !run.turnRequested) return
    if (method === 'serverRequest/resolved') {
      const key = `${String(threadId)}\0${String(params.requestId)}`
      connection.requests
        .get(key)
        ?.abort(new AppError('CANCELLED', workbenchMainText('engines.codexRequestWithdrawn')))
      return
    }
    if (isString(params.turnId) && run.turnId && params.turnId !== run.turnId) return
    switch (method) {
      case 'turn/started':
        if (isPlainObject(params.turn) && isNonBlankString(params.turn.id))
          this.started(run, params.turn.id)
        return
      case 'turn/completed': {
        const turn = isPlainObject(params.turn) ? params.turn : {}
        if (!isNonBlankString(turn.id) || (run.turnId && turn.id !== run.turnId)) return
        this.started(run, turn.id)
        if (turn.status !== 'completed' && turn.status !== 'interrupted') {
          const error =
            isPlainObject(turn.error) && isNonBlankString(turn.error.message)
              ? turn.error.message
              : run.lastError
          run.settle({
            error: new AppError(
              'UNAVAILABLE',
              error ?? workbenchMainText('engines.codexRunIncomplete')
            ),
          })
        } else run.settle({ status: turn.status === 'interrupted' ? 'aborted' : 'completed' })
        return
      }
      case 'thread/tokenUsage/updated': {
        const usage = isPlainObject(params.tokenUsage) ? params.tokenUsage : {}
        const last = isPlainObject(usage.last) ? usage.last : {}
        if (
          run.model &&
          isFiniteNumber(last.inputTokens) &&
          isFiniteNumber(usage.modelContextWindow)
        )
          run.input.surface.contextUsage(run.model, last.inputTokens, usage.modelContextWindow)
        return
      }
      case 'error': {
        const message =
          isPlainObject(params.error) && isNonBlankString(params.error.message)
            ? params.error.message
            : undefined
        if (params.willRetry === true)
          run.input.surface.reconnecting(message ?? workbenchMainText('engines.codexRetrying'))
        else if (message) run.lastError = message
        return
      }
      default:
        run.translator.notification(method, params)
    }
  }

  /** app-server 问宿主的请求：审批按 Workbench 的权限档，提问变成提问卡，其余一律拒绝。 */
  private async request(
    connection: CodexConnection,
    request: CodexServerRequest
  ): Promise<unknown> {
    const { params } = request
    const threadId = isString(params.threadId) ? params.threadId : undefined
    const run = threadId ? connection.runs.get(threadId) : undefined
    const refuse = (): unknown => {
      if (request.method === 'item/tool/requestUserInput') return { answers: {} }
      if (request.method === 'item/permissions/requestApproval')
        return { permissions: {}, scope: 'turn' }
      if (request.method === 'mcpServer/elicitation/request')
        return { action: 'cancel', content: null, _meta: null }
      return { decision: 'decline' }
    }
    if (
      !run ||
      !run.turnRequested ||
      (isString(params.turnId) && run.turnId && params.turnId !== run.turnId)
    ) {
      if (isApproval(request.method) || request.method === 'item/tool/requestUserInput')
        return refuse()
      throw new AppError(
        'PROTOCOL',
        workbenchMainText('engines.unhandledRequest', { request: request.method })
      )
    }
    const key = `${threadId}\0${String(request.id)}`
    const controller = new AbortController()
    connection.requests.set(key, controller)
    const signal = AbortSignal.any([controller.signal, run.input.signal])
    try {
      switch (request.method) {
        case 'item/commandExecution/requestApproval':
          return approvalDecision(
            await this.approve(run, commandAction(params, run.input.ref.projectRoot), signal)
          )
        case 'item/fileChange/requestApproval':
          return approvalDecision(
            await this.approve(
              run,
              {
                kind: 'edit',
                paths: run.translator.fileChangePaths(params),
                reason: stringOf(params.reason),
              },
              signal
            )
          )
        case 'item/permissions/requestApproval':
          return (await this.approve(
            run,
            { kind: 'other', name: 'Codex', detail: permissionSummary(params, run.input.locale) },
            signal,
            true
          ))
            ? {
                permissions: isPlainObject(params.permissions) ? params.permissions : {},
                scope: 'turn',
              }
            : { permissions: {}, scope: 'turn' }
        case 'item/tool/requestUserInput':
          return { answers: await askQuestions(run.input.surface, params.questions, signal) }
        default:
          return refuse()
      }
    } catch (error) {
      if (signal.aborted) return refuse()
      throw error
    } finally {
      if (connection.requests.get(key) === controller) connection.requests.delete(key)
    }
  }

  /** 按权限档决定要不要问；`always` 表示这件事无论哪一档（从不询问除外）都要问。 */
  private async approve(
    run: CodexActiveRun,
    action: EngineAction,
    signal: AbortSignal,
    always = false
  ): Promise<boolean> {
    const { permissionMode, ref, locale } = run.input
    const confirmation = engineConfirmation(
      always && permissionMode === 'standard-open' ? 'ask-every-time' : permissionMode,
      action,
      ref.projectRoot,
      locale
    )
    if (!confirmation) return true
    return (await run.input.surface.confirm(confirmation, signal)).approved
  }
}

/**
 * 把一个回合的通知画进对话：正文与思考逐字到，命令、改文件、外部工具各一张工具卡，计划更新成计划卡。
 */
class CodexTranslator {
  /** 改文件那一步要写的文件（审批请求不带路径，按这一步找）。 */
  private readonly fileChanges = new Map<string, string[]>()
  private readonly planIds = new Set<string>()

  public constructor(
    private readonly surface: EngineRunSurface,
    private readonly projectRoot: string,
    private readonly locale: AppLocale
  ) {}

  public fileChangePaths(params: Record<string, unknown>): string[] {
    return isString(params.itemId) ? (this.fileChanges.get(params.itemId) ?? []) : []
  }

  public notification(method: string, params: Record<string, unknown>): void {
    const itemId = isString(params.itemId) ? params.itemId : ''
    switch (method) {
      case 'item/agentMessage/delta':
        if (isString(params.delta)) this.surface.appendText(itemId, params.delta)
        this.surface.phase('researching')
        return
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        if (isString(params.delta)) this.surface.appendThinking(itemId, params.delta)
        this.surface.phase('researching')
        return
      case 'item/reasoning/summaryPartAdded':
        if (isFiniteNumber(params.summaryIndex) && params.summaryIndex > 0)
          this.surface.appendThinking(itemId, '\n\n')
        return
      case 'item/commandExecution/outputDelta':
      case 'item/fileChange/outputDelta':
        if (isString(params.delta)) this.surface.toolProgress(itemId, params.delta)
        return
      case 'item/fileChange/patchUpdated':
        if (itemId) this.started({ type: 'fileChange', id: itemId, changes: params.changes })
        return
      case 'item/plan/delta':
        if (itemId && isString(params.delta)) this.surface.appendText(itemId, params.delta)
        return
      case 'item/started':
        if (isPlainObject(params.item)) this.started(params.item)
        return
      case 'item/completed':
        if (isPlainObject(params.item)) this.completed(params.item)
        return
      case 'turn/plan/updated':
        this.plan(params)
        return
    }
  }

  private started(item: Record<string, unknown>): void {
    const id = isNonBlankString(item.id) ? item.id : null
    if (!id) return
    const zh = this.locale !== 'en-US'
    switch (item.type) {
      case 'commandExecution':
        this.surface.startTool({
          id,
          toolName: 'project:run',
          title: oneLine(stringOf(item.command) ?? '', TitleChars),
          args: { command: item.command, cwd: item.cwd },
        })
        this.surface.beginProjectActivity(id)
        break
      case 'fileChange': {
        const changes = isArray(item.changes) ? item.changes.filter(isPlainObject) : []
        const paths = fileChangePaths(changes)
        this.fileChanges.set(id, paths)
        this.surface.startTool({
          id,
          toolName: 'project:edit',
          title:
            `${zh ? '编辑' : 'Edit'} ${oneLine(paths.map((path) => displayPath(this.projectRoot, path)).join(zh ? '、' : ', '), TitleChars)}`.trim(),
          args: {
            changes: changes.map((change) => ({
              ...change,
              path: isString(change.path)
                ? displayPath(this.projectRoot, change.path)
                : change.path,
              kind:
                isPlainObject(change.kind) && isString(change.kind.move_path)
                  ? {
                      ...change.kind,
                      move_path: displayPath(this.projectRoot, change.kind.move_path),
                    }
                  : change.kind,
            })),
          },
        })
        this.surface.beginProjectActivity(id)
        break
      }
      case 'mcpToolCall':
        this.surface.startTool({
          id,
          toolName: `mcp:${String(item.server)}/${String(item.tool)}`,
          title: `${String(item.server)} · ${String(item.tool)}`,
          args: isPlainObject(item.arguments) ? item.arguments : { arguments: item.arguments },
        })
        break
      case 'dynamicToolCall':
        this.surface.startTool({
          id,
          toolName: String(item.tool),
          title: String(item.tool),
          args: isPlainObject(item.arguments) ? item.arguments : { arguments: item.arguments },
        })
        break
      case 'webSearch':
        this.surface.startTool({
          id,
          toolName: 'web:search',
          title:
            `${zh ? '搜索网页' : 'Search the web'} ${oneLine(stringOf(item.query) ?? '', TitleChars)}`.trim(),
          args: { query: item.query },
        })
        break
      case 'imageView':
        this.surface.startTool({
          id,
          toolName: 'project:read',
          title:
            `${zh ? '查看图片' : 'View image'} ${displayPath(this.projectRoot, stringOf(item.path) ?? '')}`.trim(),
          args: { path: item.path },
        })
        break
      case 'collabAgentToolCall':
        this.surface.startTool({
          id,
          toolName: 'agent:dispatch',
          title: oneLine(stringOf(item.prompt) ?? String(item.tool), TitleChars),
          args: { tool: item.tool, prompt: item.prompt, model: item.model },
        })
        break
      default:
        return
    }
    this.surface.phase('executing')
  }

  private completed(item: Record<string, unknown>): void {
    const id = isNonBlankString(item.id) ? item.id : null
    if (!id) return
    const zh = this.locale !== 'en-US'
    switch (item.type) {
      case 'agentMessage':
      case 'plan':
        this.surface.finishText(id, isString(item.text) ? item.text : undefined)
        return
      case 'contextCompaction':
        this.surface.contextCompacted()
        return
      case 'commandExecution': {
        const exitCode = isFiniteNumber(item.exitCode) ? item.exitCode : null
        const output = stringOf(item.aggregatedOutput) ?? ''
        const result = { exitCode, output, durationMs: item.durationMs }
        this.surface.finishTool(
          id,
          item.status === 'declined'
            ? { error: zh ? '用户拒绝了这条命令。' : 'The user declined this command.' }
            : item.status === 'failed'
              ? {
                  result,
                  error:
                    exitCode === null
                      ? output || (zh ? '命令没有跑完。' : 'The command did not finish.')
                      : `${zh ? '退出码' : 'Exit code'} ${exitCode}`,
                }
              : { result }
        )
        this.surface.endProjectActivity(id)
        return
      }
      case 'fileChange': {
        const paths = isArray(item.changes)
          ? fileChangePaths(item.changes)
          : (this.fileChanges.get(id) ?? [])
        if (isArray(item.changes) && item.changes.length) this.started(item)
        this.fileChanges.delete(id)
        const ok = item.status === 'completed'
        this.surface.finishTool(
          id,
          ok
            ? { result: { files: paths.map((path) => displayPath(this.projectRoot, path)) } }
            : {
                error:
                  item.status === 'declined'
                    ? zh
                      ? '用户拒绝了这次修改。'
                      : 'The user declined this change.'
                    : zh
                      ? '修改没有写进去。'
                      : 'The change was not applied.',
              }
        )
        this.surface.endProjectActivity(id, ok ? projectRelativePaths(this.projectRoot, paths) : [])
        return
      }
      case 'mcpToolCall':
        this.surface.finishTool(
          id,
          isPlainObject(item.error) && isNonBlankString(item.error.message)
            ? { error: item.error.message }
            : { result: item.result }
        )
        return
      case 'dynamicToolCall':
        this.surface.finishTool(
          id,
          item.success === false
            ? { error: zh ? '工具调用失败。' : 'The tool call failed.', result: item.contentItems }
            : { result: item.contentItems }
        )
        return
      case 'webSearch':
      case 'imageView':
      case 'collabAgentToolCall':
        this.surface.finishTool(
          id,
          item.status === 'failed'
            ? { error: zh ? '没有完成。' : 'Did not complete.' }
            : { result: item }
        )
        return
    }
  }

  /** 计划更新：一个回合一张计划卡，原位换成最新的步骤。 */
  private plan(params: Record<string, unknown>): void {
    const turnId = isNonBlankString(params.turnId) ? params.turnId : 'turn'
    const id = `${turnId}:plan`
    const plan = (isArray(params.plan) ? params.plan.filter(isPlainObject) : []).flatMap((step) =>
      isNonBlankString(step.step)
        ? [
            {
              step: step.step,
              status: step.status === 'inProgress' ? 'in_progress' : String(step.status),
            },
          ]
        : []
    )
    const args = { explanation: optionalWhen(isNonBlankString, params.explanation), plan }
    const title = this.locale !== 'en-US' ? '更新计划' : 'Update plan'
    if (this.planIds.has(id)) this.surface.updateTool(id, { args, result: args })
    else {
      this.planIds.add(id)
      this.surface.startTool({ id, toolName: 'plan:update', title, args })
      this.surface.finishTool(id, { result: args })
    }
  }
}

function tomlString(value: string): string {
  // JSON's basic string escapes are also valid TOML escapes for these values.
  return JSON.stringify(value)
}

function fileChangePaths(changes: unknown[]): string[] {
  return changes
    .filter(isPlainObject)
    .flatMap((change) => [
      ...(isNonBlankString(change.path) ? [change.path] : []),
      ...(isPlainObject(change.kind) && isNonBlankString(change.kind.move_path)
        ? [change.kind.move_path]
        : []),
    ])
}

function codexPermissions(
  mode: WorkbenchPermissionConfirmationMode,
  projectRoot: string
): { approvalPolicy: string; sandbox: string; sandboxPolicy: Record<string, unknown> } {
  if (mode === 'never-ask')
    return {
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      sandboxPolicy: { type: 'dangerFullAccess' },
    }
  return {
    // 标准档：沙箱里随便跑，要出沙箱（联网之外的越界写、改 .git）才问，问到时按 Workbench 的危险命令规则答。
    // 每次都问：除了只读的命令都问。
    approvalPolicy: mode === 'ask-every-time' ? 'untrusted' : 'on-request',
    sandbox: 'workspace-write',
    sandboxPolicy: {
      type: 'workspaceWrite',
      writableRoots: [projectRoot],
      networkAccess: true,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  }
}

function codexEffort(
  level: ReasoningLevel,
  supported: Nullable<readonly string[]> | undefined
): string | undefined {
  if (!supported?.length) return undefined
  if (supported.includes(level)) return level
  const ceiling = EffortOrder.indexOf(level)
  const within = supported.filter((effort) => {
    const rank = EffortOrder.indexOf(effort)
    return rank >= 0 && rank <= ceiling
  })
  return (
    within.sort((left, right) => EffortOrder.indexOf(left) - EffortOrder.indexOf(right)).at(-1) ??
    supported[0]
  )
}

function userInput(text: string, images: readonly WorkbenchConversationImage[]): unknown[] {
  return [
    ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
    ...images.map((image) => ({
      type: 'image',
      url: `data:${image.mediaType};base64,${image.data}`,
    })),
  ]
}

function readThread(value: unknown): { id: string; model?: string } | null {
  if (!isPlainObject(value) || !isPlainObject(value.thread) || !isNonBlankString(value.thread.id))
    return null
  return { id: value.thread.id, model: optionalWhen(isNonBlankString, value.model) }
}

function isApproval(method: string): boolean {
  return (
    method === 'item/commandExecution/requestApproval' ||
    method === 'item/fileChange/requestApproval' ||
    method === 'item/permissions/requestApproval'
  )
}

function approvalDecision(approved: boolean): { decision: 'accept' | 'decline' } {
  return { decision: approved ? 'accept' : 'decline' }
}

function commandAction(params: Record<string, unknown>, projectRoot: string): EngineAction {
  return {
    kind: 'command',
    command: stringOf(params.command) ?? '',
    cwd: stringOf(params.cwd) ?? projectRoot,
    reason: stringOf(params.reason),
  }
}

function permissionSummary(params: Record<string, unknown>, locale: AppLocale): string {
  const zh = locale !== 'en-US'
  const permissions = isPlainObject(params.permissions) ? params.permissions : {}
  const parts = [
    ...(isPlainObject(permissions.network) ? [zh ? '联网' : 'network access'] : []),
    ...(isPlainObject(permissions.fileSystem) ? [zh ? '额外的文件读写' : 'extra file access'] : []),
  ]
  const reason = stringOf(params.reason)
  return [
    zh
      ? `申请${parts.join('、') || '额外权限'}`
      : `requests ${parts.join(', ') || 'extra permissions'}`,
    reason,
  ]
    .filter(Boolean)
    .join(zh ? '：' : ': ')
}

/** request_user_input：一题一张卡，依次问；回答按 Codex 认的形状（题号 → 选中的文字）。 */
async function askQuestions(
  surface: EngineRunSurface,
  value: unknown,
  signal: AbortSignal
): Promise<Record<string, { answers: string[] }>> {
  const questions = isArray(value) ? value.filter(isPlainObject) : []
  const answers: Record<string, { answers: string[] }> = {}
  for (const [index, question] of questions.entries()) {
    const text = stringOf(question.question)
    if (!text) continue
    const options = (
      isArray(question.options) ? question.options.filter(isPlainObject) : []
    ).flatMap((option) =>
      isNonBlankString(option.label)
        ? [{ label: option.label, description: optionalWhen(isNonBlankString, option.description) }]
        : []
    )
    const header = stringOf(question.header)
    const answer = await surface.ask(
      {
        question: header ? `${header}\n${text}` : text,
        options,
        allowText: question.isOther === true || options.length === 0,
      },
      signal
    )
    if (answer.declined) continue
    answers[stringOf(question.id) ?? `q${index}`] = {
      answers: [...answer.choices, ...(answer.text ? [answer.text] : [])],
    }
  }
  return answers
}

function stringOf(value: unknown): string | undefined {
  return isNonBlankString(value) ? value : undefined
}
