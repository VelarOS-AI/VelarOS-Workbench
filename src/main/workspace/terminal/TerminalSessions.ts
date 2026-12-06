/**
 * 工作台持久终端会话服务：每个会话一个真正的伪终端（PTY）。
 *
 * shell 坐在 PTY 上，提示符、行编辑、补全、颜色、进度条与交互由 shell 和程序处理；
 * renderer 只负责把字节送进 xterm、把按键送回来。
 *
 * 键控轴：service 单例（Parts 装配），会话按请求 `projectRoot` 解析根、按随机 `sessionId` 登记进程内 Map；
 * `WorkbenchTerminalStartResult.sessionId` 是 PTY 会话 id，是本服务对外的持久句柄。多卡 = 每次运行新开会话，
 * 支持重启 / 终止 / 关闭。
 */
import { stat } from 'node:fs/promises'
import { stripVTControlCharacters } from 'node:util'

import { isEmpty } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { currentPlatform } from '@velaros-ai/velaros/core/platform'
import { type TimerLease, TimerScope } from '@velaros-ai/velaros/core/utils/TimerScope'

import {
  type WorkbenchTerminalAcknowledgeRequest,
  type WorkbenchTerminalCwdRequest,
  type WorkbenchTerminalCwdResult,
  type WorkbenchTerminalInputRequest,
  type WorkbenchTerminalOutputEvent,
  type WorkbenchTerminalResizeRequest,
  type WorkbenchTerminalStartRequest,
  type WorkbenchTerminalStartResult,
  type WorkbenchTerminalStopRequest,
} from '@shared/contracts/workbench'

import { workbenchMainText } from '../../i18n/workbenchMainMessages'
import type { CommandHelper } from '../CommandHelper'
import type { PathResolver } from '../PathResolver'
import {
  resolveWorkbenchProcessLaunch,
  type WorkbenchCliQuery,
  type WorkbenchProcessContext,
  type WorkbenchResolvedProcess,
} from '../WorkbenchProcessLaunch'

import { nodePtyFactory, type WorkbenchPtyFactory, type WorkbenchPtyProcess } from './WorkbenchPty'

export const DefaultTerminalColumns = 80
export const DefaultTerminalRows = 24
const MaxTerminalColumns = 1_000
const MaxTerminalRows = 500
/**
 * 输出合并窗口：PTY 一次读出来常常只有几十字节（一个按键的回显、进度条的一格），逐条过 IPC 会把 renderer
 * 淹没在事件里。攒这么久（或攒到这么大）发一次，肉眼看不出延迟。
 */
const OutputFlushDelayMs = 8
const OutputFlushChars = 64 * 1024
const MaxRunResultChars = 96 * 1024
const MaxReportStartChars = 4 * 1024
const OscSequence = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu
const CsiSequence = /\x1b\[[0-?]*[ -/]*[@-~]/gu
/**
 * 流控（与 VS Code 同值）：发出去、renderer 还没确认写进 xterm 的字符超过高水位就暂停读伪终端，程序写满缓冲区后
 * 阻塞；确认回来降到低水位以下再继续。`yes` 这类一秒刷几十 MB 的命令不会再把界面淹死。
 */
const FlowControlHighWatermarkChars = 100_000
const FlowControlLowWatermarkChars = 5_000
/** 等进程退出最多再多等这么久（强杀之后）。 */
const ExitWaitGraceMs = 1_000
const DefaultUtf8Locale = 'en_US.UTF-8'
const TerminalName = 'xterm-256color'
/** Ctrl+C（ETX）：写进伪终端后行规程给前台进程组发 SIGINT。 */
const InterruptCharacter = String.fromCharCode(3)

function plainTerminalOutput(output: string): string {
  return stripVTControlCharacters(output.replace(OscSequence, '').replace(CsiSequence, ''))
}

interface WorkbenchTerminalSession {
  pty: WorkbenchPtyProcess
  onOutput: (event: WorkbenchTerminalOutputEvent) => void
  /** 该会话的输出合并、延迟强杀与兜底收口任务作用域。 */
  timers: TimerScope
  /** 发起该会话的 renderer webContents.id；用于多项目窗口的资源与权限隔离。 */
  ownerId: Nullable<number>
  /** 进程已退出（onExit 已到）；停止流程上的延迟回调据此空操作。 */
  exited: boolean
  pendingOutput: string
  runOutput: Nullable<{ tail: string; reportStart: string; truncated: boolean }>
  flushLease: Nullable<TimerLease>
  /** 发给 renderer、还没被确认处理完的字符数。 */
  unackedChars: number
  /** 因为 renderer 跟不上，暂停读伪终端了。 */
  paused: boolean
  /** 进程退出时通知等待者（停止时要等它真的退出）。 */
  exitWaiters: Set<() => void>
}

/**
 * 交给 shell 的环境：告诉它这是个真终端，并保证有 UTF-8 locale。`overrides` 是运行配置里写的变量，最后盖上去——
 * 用户明确写的值优先，`TERM`、`LANG` 这些也不例外。
 */
export function buildTerminalEnvironment(
  base: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  overrides: Readonly<Record<string, string>> = {}
): NodeJS.ProcessEnv {
  const defaults: NodeJS.ProcessEnv = {
    TERM: TerminalName,
    COLORTERM: 'truecolor',
    TERM_PROGRAM: 'VelarOS-Workbench',
    VELAROS_WORKBENCH_TERMINAL: '1',
  }
  const env: NodeJS.ProcessEnv = {}
  const names = new Map<string, string>()
  const setVariable = (name: string, value: NodeJS.ProcessEnv[string]): void => {
    if (platform === 'win32') {
      const identity = name.toUpperCase()
      const previous = names.get(identity)
      if (previous && previous !== name) delete env[previous]
      names.set(identity, name)
    }
    env[name] = value
  }
  for (const [name, value] of Object.entries(base)) setVariable(name, value)
  for (const [name, value] of Object.entries(defaults)) setVariable(name, value)
  // 从 Finder / Dock 启动的 Electron 没有 LANG：zsh 会按 C locale 处理输入，中文成了乱码或问号。
  if (platform !== 'win32' && !env.LANG && !env.LC_ALL && !env.LC_CTYPE)
    env.LANG = DefaultUtf8Locale

  // 登录环境和用户覆盖都只保留一个 Windows 同名变量，CLI 解析与真实进程不会各拿到一份 PATH。
  for (const [name, value] of Object.entries(overrides)) setVariable(name, value)
  return env
}

export function clampTerminalDimension(
  value: LooseOptional<number>,
  fallback: number,
  max: number
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(1, Math.floor(value)))
}

export class TerminalSessions {
  /** sessionId -> 会话实体；存活的伪终端都在这里登记。 */
  private readonly terminalSessions = new Map<string, WorkbenchTerminalSession>()
  private readonly pendingStarts = new Map<
    AbortController,
    { ownerId: Nullable<number>; completed: Promise<WorkbenchTerminalStartResult> }
  >()
  private readonly closingOwners = new Map<number, Promise<void>>()
  private readonly closingController = new AbortController()
  private readonly ownerControllers = new Map<number, AbortController>()
  private readonly cliQueries = new Map<WorkbenchCliQuery, Nullable<number>>()
  private closing?: Promise<void>

  constructor(
    private readonly pathResolver: PathResolver,
    private readonly commandHelper: CommandHelper,
    private readonly ptyFactory: WorkbenchPtyFactory = nodePtyFactory,
    private readonly loginEnvironment: () => Promise<NodeJS.ProcessEnv> = async () => ({
      ...process.env,
    })
  ) {}

  public startTerminalSession(
    request: WorkbenchTerminalStartRequest,
    onOutput: (event: WorkbenchTerminalOutputEvent) => void,
    ownerId: Nullable<number> = null
  ): Promise<WorkbenchTerminalStartResult> {
    return this.startSession(
      async (signal) => {
        if (request.initialCommand !== undefined && request.initialProcess !== undefined)
          throw new AppError('VALIDATION', workbenchMainText('process.invalidTarget'))
        const context = await this.prepareProcessContext(request, signal, ownerId)
        const target = request.initialProcess
        if (
          target?.kind === 'project-tool' &&
          target.program === 'gradle' &&
          target.argv.some((argument) => argument === 'test' || argument.endsWith(':test'))
        ) {
          const { prepareWorkbenchGradleRun } = await import('../WorkbenchGradleRunReport')
          return { context, process: await prepareWorkbenchGradleRun(target.argv, context) }
        }
        if (target)
          return {
            context,
            process: await resolveWorkbenchProcessLaunch(target, context),
          }
        const command = request.initialCommand?.trim()
        const shellPath = currentPlatform.getPreferredShellPath(context.env)
        const shell = command
          ? currentPlatform.getShellCommandSpec(command, { shellPath, env: context.env })
          : {
              file: shellPath,
              args: currentPlatform.getInteractiveShellArgs({ shellPath, env: context.env }),
              windowsVerbatimArguments: false,
            }
        return {
          context,
          process: {
            file: shell.file,
            argv: shell.args,
            windowsVerbatimArguments: shell.windowsVerbatimArguments,
          },
        }
      },
      onOutput,
      ownerId,
      request,
      !!request.initialProcess || !!request.initialCommand?.trim()
    )
  }

  /** Main 调试启动复用同一份已解析上下文；不再将展示命令送回 shell。 */
  public startResolvedProcessSession(
    context: WorkbenchProcessContext,
    spec: WorkbenchResolvedProcess,
    onOutput: (event: WorkbenchTerminalOutputEvent) => void,
    ownerId: Nullable<number> = null,
    dimensions: Pick<WorkbenchTerminalStartRequest, 'cols' | 'rows'> = {},
    spawn?: WorkbenchPtyFactory['spawn']
  ): Promise<WorkbenchTerminalStartResult> {
    return this.startSession(
      async (signal) => ({
        context: { ...context, signal: AbortSignal.any([context.signal, signal]) },
        process: { ...spec, argv: [...spec.argv] },
      }),
      onOutput,
      ownerId,
      dimensions,
      Boolean(spawn || spec.readTestSummary),
      spawn
    )
  }

  /** CLI 解析与最终启动共用已校验目录和登录环境快照。 */
  public async prepareProcessContext(
    request: Pick<WorkbenchTerminalStartRequest, 'projectRoot' | 'cwd' | 'env' | 'runtime'>,
    callerSignal: AbortSignal,
    ownerId: Nullable<number> = null
  ): Promise<WorkbenchProcessContext> {
    if (this.closing || (ownerId !== null && this.closingOwners.has(ownerId)))
      throw new AppError('CLOSED', workbenchMainText('terminal.sessionEnded'))
    let ownerController: Nullable<AbortController> = null
    if (ownerId !== null) {
      ownerController = this.ownerControllers.get(ownerId) ?? new AbortController()
      this.ownerControllers.set(ownerId, ownerController)
    }
    const signal = AbortSignal.any([
      callerSignal,
      this.closingController.signal,
      ...(ownerController ? [ownerController.signal] : []),
    ])
    signal.throwIfAborted()
    const projectRoot = await this.pathResolver.resolveProjectRoot(request.projectRoot)
    signal.throwIfAborted()
    const cwd = await this.pathResolver.resolveInsideProject(projectRoot, request.cwd ?? '.')
    signal.throwIfAborted()
    if (!(await stat(cwd.realPath)).isDirectory())
      throw new AppError('VALIDATION', workbenchMainText('terminal.cwdNotFolder'))
    signal.throwIfAborted()
    const environment = await this.loginEnvironment()
    signal.throwIfAborted()
    return {
      projectRoot,
      cwd: cwd.realPath,
      env: buildTerminalEnvironment(environment, process.platform, request.env),
      runtime: request.runtime,
      signal,
      pathResolver: this.pathResolver,
      registerCliQuery: (query) => {
        this.cliQueries.set(query, ownerId)
        void query.closed.then(() => this.cliQueries.delete(query))
      },
    }
  }

  private startSession(
    prepare: (signal: AbortSignal) => Promise<{
      context: WorkbenchProcessContext
      process: WorkbenchResolvedProcess
    }>,
    onOutput: (event: WorkbenchTerminalOutputEvent) => void,
    ownerId: Nullable<number>,
    dimensions: Pick<WorkbenchTerminalStartRequest, 'cols' | 'rows'>,
    captureRunOutput = false,
    spawn?: WorkbenchPtyFactory['spawn']
  ): Promise<WorkbenchTerminalStartResult> {
    if (this.closing || (ownerId !== null && this.closingOwners.has(ownerId)))
      return Promise.reject(new AppError('CLOSED', workbenchMainText('terminal.sessionEnded')))
    const controller = new AbortController()
    const completed = Promise.resolve().then(async () => {
      const launch = await prepare(controller.signal)
      try {
        controller.signal.throwIfAborted()
        launch.context.signal.throwIfAborted()
        return this.createTerminalSession(
          launch.context,
          launch.process,
          onOutput,
          ownerId,
          dimensions,
          captureRunOutput,
          spawn
        )
      } catch (error) {
        await launch.process.cleanup?.()
        throw error
      }
    })
    this.pendingStarts.set(controller, { ownerId, completed })
    void completed.finally(() => this.pendingStarts.delete(controller)).catch(() => undefined)
    return completed
  }

  private createTerminalSession(
    context: WorkbenchProcessContext,
    spec: WorkbenchResolvedProcess,
    onOutput: (event: WorkbenchTerminalOutputEvent) => void,
    ownerId: Nullable<number>,
    dimensions: Pick<WorkbenchTerminalStartRequest, 'cols' | 'rows'>,
    captureRunOutput: boolean,
    spawn?: WorkbenchPtyFactory['spawn']
  ): WorkbenchTerminalStartResult {
    context.signal.throwIfAborted()
    const cols = clampTerminalDimension(dimensions.cols, DefaultTerminalColumns, MaxTerminalColumns)
    const rows = clampTerminalDimension(dimensions.rows, DefaultTerminalRows, MaxTerminalRows)
    const startedAt = Date.now()
    const sessionId = `terminal-${startedAt}-${Math.random().toString(36).slice(2, 8)}`
    const started = {
      sessionId,
      projectRoot: context.projectRoot,
      cwd: context.cwd,
      shell: spec.file,
      startedAt,
    }
    const buildOutput = spec.buildOutput
    const buildText = buildOutput?.text.replace(/\r?\n/gu, '\r\n')
    if (buildOutput?.failed) {
      onOutput({ sessionId, stream: 'stdout', chunk: buildText ?? '' })
      onOutput({
        sessionId,
        stream: 'system',
        chunk: `\r\n${workbenchMainText('terminal.processExited', { code: 1, signal: '-' })}\r\n`,
        closed: true,
        exitCode: 1,
        runResult: {
          projectRoot: context.projectRoot,
          cwd: context.cwd,
          output: stripVTControlCharacters(buildText ?? ''),
          truncated: buildOutput.truncated,
          startedAt,
          finishedAt: Date.now(),
        },
      })
      return started
    }

    const env = spec.env ?? context.env
    let pty: WorkbenchPtyProcess
    try {
      pty = (spawn ?? this.ptyFactory.spawn)(spec.file, spec.argv, {
        cwd: context.cwd,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        env,
        cols,
        rows,
        // The bundled ConPTY preserves output when Windows redraws a short-lived command.
        useConptyDll: process.platform === 'win32' && captureRunOutput,
        // node-pty 拿这个名字去设进程的 TERM：运行配置里写了 TERM 的照它来，否则写了也到不了进程手里。
        name:
          (process.platform === 'win32'
            ? Object.entries(env).find(([name]) => name.toUpperCase() === 'TERM')?.[1]
            : env.TERM) || TerminalName,
      })
    } catch (error) {
      throw AppError.from(error, 'PLATFORM')
    }

    const session: WorkbenchTerminalSession = {
      pty,
      onOutput,
      timers: new TimerScope({ name: 'WorkbenchTerminalSession' }),
      ownerId,
      exited: false,
      pendingOutput: '',
      runOutput: captureRunOutput ? { tail: '', reportStart: '', truncated: false } : null,
      flushLease: null,
      unackedChars: 0,
      paused: false,
      exitWaiters: new Set(),
    }
    this.terminalSessions.set(sessionId, session)
    if (session.runOutput && buildOutput?.truncated) session.runOutput.truncated = true
    if (buildText) this.queueOutput(sessionId, session, buildText)

    pty.onData((data) => this.queueOutput(sessionId, session, data))
    pty.onExit(({ exitCode: reportedCode, signal }) => {
      session.exited = true
      this.flushOutput(sessionId, session)
      // 正常退出时 node-pty 给的信号是 0：不是被信号结束的，按没有信号算。
      const endedBySignal = signal ? signal : undefined
      const exitCode = signal
        ? reportedCode
        : (spec.normalizeExitCode?.(reportedCode) ?? reportedCode)
      const runOutput = session.runOutput
      const output = runOutput && plainTerminalOutput(runOutput.tail)
      const testSummary =
        endedBySignal || output === null
          ? undefined
          : spec.readTestSummary?.(
              output,
              runOutput?.truncated ? plainTerminalOutput(runOutput.reportStart) : undefined
            )
      // 终端里换行要 CR LF：xterm 不会替 LF 补回车。
      onOutput({
        sessionId,
        stream: 'system',
        chunk: `\r\n${workbenchMainText('terminal.processExited', {
          code: exitCode,
          signal: endedBySignal ?? '-',
        })}\r\n`,
        closed: true,
        exitCode,
        signal: endedBySignal === undefined ? undefined : String(endedBySignal),
        ...(runOutput && {
          runResult: {
            projectRoot: context.projectRoot,
            cwd: context.cwd,
            ...(spec.diagnosticCwd && { diagnosticCwd: spec.diagnosticCwd }),
            output: output ?? '',
            truncated: runOutput.truncated,
            startedAt,
            finishedAt: Date.now(),
            ...(testSummary && { testSummary }),
          },
        }),
      })
      this.dropSession(sessionId, session)
      void spec.cleanup?.()
      for (const waiter of session.exitWaiters) waiter()
    })

    return started
  }

  public writeTerminalInput(
    request: WorkbenchTerminalInputRequest,
    ownerId: Nullable<number> = null
  ): void {
    const session = this.liveSession(request.sessionId)
    assertSessionOwner(session, ownerId)
    session.pty.write(request.input)
  }

  /** xterm 量出的格子数变了：伪终端跟着改，前台程序会收到 SIGWINCH 重排版。 */
  public resizeTerminalSession(
    request: WorkbenchTerminalResizeRequest,
    ownerId: Nullable<number> = null
  ): void {
    const session = this.liveSession(request.sessionId)
    assertSessionOwner(session, ownerId)
    session.pty.resize(
      clampTerminalDimension(request.cols, DefaultTerminalColumns, MaxTerminalColumns),
      clampTerminalDimension(request.rows, DefaultTerminalRows, MaxTerminalRows)
    )
  }

  /**
   * 会话的 shell 此刻所在的目录（问操作系统）：终端输出里的相对路径按它解析，`cd` 之后也对得上。
   * 会话已经结束、平台问不到时是 null。
   */
  public async readTerminalCwd(
    request: WorkbenchTerminalCwdRequest,
    ownerId: Nullable<number> = null
  ): Promise<WorkbenchTerminalCwdResult> {
    const session = this.terminalSessions.get(request.sessionId)
    if (!session || session.exited) return { cwd: null }
    assertSessionOwner(session, ownerId)
    return { cwd: await this.ptyFactory.readCwd(session.pty.pid) }
  }

  /** renderer 确认把一段输出写进了 xterm：降到低水位以下就接着读伪终端。 */
  public acknowledgeTerminalOutput(
    request: WorkbenchTerminalAcknowledgeRequest,
    ownerId: Nullable<number> = null
  ): void {
    const session = this.terminalSessions.get(request.sessionId)
    if (!session || session.exited) return
    assertSessionOwner(session, ownerId)

    session.unackedChars = Math.max(0, session.unackedChars - request.chars)
    if (session.paused && session.unackedChars < FlowControlLowWatermarkChars) {
      session.paused = false
      session.pty.resume()
    }
  }

  /**
   * 停止终端会话。
   *
   * `SIGINT` 是「打断」：往伪终端里写 Ctrl+C，行规程把 SIGINT 送给前台进程组，与在真终端里按 Ctrl+C 完全
   * 一样，shell 本身活着。默认硬停给整棵进程树发 SIGTERM——shell 起的前台任务、放到后台的任务都在里面，
   * 不只是 shell；延迟后仍没退出的再 SIGKILL。`waitForExit` 时等到进程真的退出（或强杀后再等一会儿）才返回：
   * 重新运行要等旧进程让出端口。
   */
  public async stopTerminalSession(
    request: WorkbenchTerminalStopRequest,
    ownerId: Nullable<number> = null
  ): Promise<void> {
    const session = this.terminalSessions.get(request.sessionId)
    if (!session) return
    assertSessionOwner(session, ownerId)

    if (request.signal === 'SIGINT') {
      session.pty.write(InterruptCharacter)
      return
    }

    const errors: unknown[] = []
    let tree = [session.pty.pid]
    try {
      // 趁 shell 仍在时快照进程树；失败仍须清理 PTY，且不能向调用者报成功。
      tree = await this.ptyFactory.processTree.list(session.pty.pid)
    } catch (error) {
      console.error('[WorkbenchTerminal] process tree snapshot failed', {
        sessionId: request.sessionId,
        pid: session.pty.pid,
        error,
      })
      errors.push(error)
    }
    const exited = request.waitForExit
      ? this.waitForExit(session).catch((error: unknown) => errors.push(error))
      : null
    errors.push(...(await this.signalSessionProcesses(request.sessionId, session, tree, 'SIGTERM')))
    // 独立于会话计时器，shell 先退出也继续清理子孙；方法内部接住并记录所有错误。
    const forceKill = setTimeout(() => {
      void this.signalSessionProcesses(request.sessionId, session, tree, 'SIGKILL')
    }, this.commandHelper.getForceKillDelayMs())
    forceKill.unref()
    if (exited) await exited
    if (errors.length === 1 && errors[0] instanceof AppError && errors[0].code === 'TIMEOUT')
      throw errors[0]
    if (errors.length > 0)
      throw new AggregateError(errors, `Failed to stop terminal ${request.sessionId}`)
  }

  /** 树终止失败不能跳过 PTY；后台调用也必须有诊断而不是未处理拒绝。 */
  private async signalSessionProcesses(
    sessionId: string,
    session: WorkbenchTerminalSession,
    tree: readonly number[],
    signal: NodeJS.Signals
  ): Promise<unknown[]> {
    const errors: unknown[] = []
    try {
      await this.ptyFactory.processTree.signal(tree, signal)
    } catch (error) {
      console.error('[WorkbenchTerminal] process tree signal failed', {
        sessionId,
        pids: tree,
        signal,
        error,
      })
      errors.push(error)
    }
    try {
      if (!session.exited) session.pty.kill(signal)
    } catch (error) {
      console.error('[WorkbenchTerminal] PTY signal failed', {
        sessionId,
        pid: session.pty.pid,
        signal,
        error,
      })
      errors.push(error)
    }
    return errors
  }

  /** 关闭所有持久终端会话；进程退出前调用。 */
  public closeAllSessions(): Promise<void> {
    if (this.closing) return this.closing
    const completion = Promise.withResolvers<void>()
    this.closing = completion.promise
    void this.closeOwnedSessions().then(completion.resolve, completion.reject)
    return completion.promise
  }

  /** 关闭一个项目窗口拥有的全部终端 / 运行卡，其他项目窗口不受影响。 */
  public closeSessionsForOwner(ownerId: number): Promise<void> {
    if (this.closing) return this.closing
    const current = this.closingOwners.get(ownerId)
    if (current) return current
    const completion = Promise.withResolvers<void>()
    this.closingOwners.set(ownerId, completion.promise)
    void this.closeOwnedSessions(ownerId)
      .then(completion.resolve, completion.reject)
      .finally(() => {
        this.closingOwners.delete(ownerId)
        this.ownerControllers.delete(ownerId)
      })
    return completion.promise
  }

  private async closeOwnedSessions(ownerId?: number): Promise<void> {
    const reason = new AppError('CANCELLED', workbenchMainText('terminal.sessionEnded'))
    if (ownerId === undefined) this.closingController.abort(reason)
    else this.ownerControllers.get(ownerId)?.abort(reason)
    const pending = [...this.pendingStarts].filter(
      ([, start]) => ownerId === undefined || start.ownerId === ownerId
    )
    for (const [controller] of pending) controller.abort(reason)
    const queries = [...this.cliQueries].filter(
      ([, queryOwnerId]) => ownerId === undefined || queryOwnerId === ownerId
    )
    for (const [query] of queries) query.stop()
    // 被撤销的准备只能在 spawn 前失败；已有进程同时收束，请求错误仍由启动调用者接收。
    const closed = this.closeSessions(
      [...this.terminalSessions.entries()].filter(
        ([, session]) => ownerId === undefined || session.ownerId === ownerId
      )
    )
    const outcomes = await Promise.allSettled([
      closed,
      ...pending.map(([, start]) => start.completed),
      ...queries.map(([query]) => query.settled),
    ])
    const errors: unknown[] = []
    if (outcomes[0]?.status === 'rejected') errors.push(outcomes[0].reason)
    for (const [query, queryOwnerId] of this.cliQueries) {
      if (ownerId !== undefined && queryOwnerId !== ownerId) continue
      errors.push(
        new AppError(
          'UNAVAILABLE',
          workbenchMainText('process.cliQueryFailed', { program: 'npm-prefix' }),
          undefined,
          { ownerId: queryOwnerId, query: query.diagnostics() }
        )
      )
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Failed to close terminal sessions')
  }

  /** 等实际退出回执；原有强杀及余量耗尽仍未退出时，保留会话并报告超时。 */
  private waitForExit(session: WorkbenchTerminalSession): Promise<void> {
    if (session.exited) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const finish = (): void => {
        clearTimeout(timeout)
        session.exitWaiters.delete(finish)
        resolve()
      }
      const timeout = setTimeout(() => {
        session.exitWaiters.delete(finish)
        reject(
          new AppError(
            'TIMEOUT',
            'Terminal process did not report exit before the shutdown deadline.'
          )
        )
      }, this.commandHelper.getForceKillDelayMs() + ExitWaitGraceMs)
      timeout.unref()
      session.exitWaiters.add(finish)
    })
  }

  private liveSession(sessionId: string): WorkbenchTerminalSession {
    const session = this.terminalSessions.get(sessionId)
    if (!session || session.exited)
      throw new AppError('VALIDATION', workbenchMainText('terminal.sessionEnded'))
    return session
  }

  private queueOutput(sessionId: string, session: WorkbenchTerminalSession, data: string): void {
    session.pendingOutput += data
    if (session.pendingOutput.length >= OutputFlushChars) {
      this.flushOutput(sessionId, session)
      return
    }
    if (session.flushLease) return
    session.flushLease = session.timers.after(OutputFlushDelayMs, () => {
      session.flushLease = null
      this.flushOutput(sessionId, session)
    })
  }

  private flushOutput(sessionId: string, session: WorkbenchTerminalSession): void {
    session.flushLease?.cancel()
    session.flushLease = null
    if (!session.pendingOutput) return
    const chunk = session.pendingOutput
    session.pendingOutput = ''
    if (session.runOutput) {
      const remaining = MaxReportStartChars - session.runOutput.reportStart.length
      if (remaining > 0) session.runOutput.reportStart += chunk.slice(0, remaining)
      const output = session.runOutput.tail + chunk
      if (output.length > MaxRunResultChars) session.runOutput.truncated = true
      session.runOutput.tail = output.slice(-MaxRunResultChars)
    }
    session.onOutput({ sessionId, stream: 'stdout', chunk })
    session.unackedChars += chunk.length
    if (
      !session.paused &&
      !session.exited &&
      session.unackedChars > FlowControlHighWatermarkChars
    ) {
      session.paused = true
      session.pty.pause()
    }
  }

  private dropSession(sessionId: string, session: WorkbenchTerminalSession): void {
    if (this.terminalSessions.get(sessionId) === session) this.terminalSessions.delete(sessionId)
    session.timers.dispose()
  }

  /**
   * 先 SIGTERM，原期限内升级 SIGKILL；仍没有退出回执时报告失败，实体留给原 owner 重试。
   */
  private async closeSessions(sessions: Array<[string, WorkbenchTerminalSession]>): Promise<void> {
    if (isEmpty(sessions)) return
    // 每个会话都完成必要清理后再汇总失败，不能因某棵树失败跳过其他会话。
    const results = await Promise.allSettled(
      sessions.map(async ([sessionId, session]) => {
        try {
          if (!session.exited) await this.stopTerminalSession({ sessionId, waitForExit: true })
        } finally {
          if (session.exited) this.dropSession(sessionId, session)
        }
      })
    )
    const errors = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    )
    if (errors.length > 0) throw new AggregateError(errors, 'Failed to close terminal sessions')
  }
}

function assertSessionOwner(session: WorkbenchTerminalSession, ownerId: Nullable<number>): void {
  if (ownerId === null || session.ownerId === null || ownerId === session.ownerId) return

  throw new AppError('PERMISSION', workbenchMainText('terminal.sessionNotInWindow'))
}
