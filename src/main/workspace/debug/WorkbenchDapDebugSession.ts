import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { AppError } from '@velaros-ai/velaros/core/error'

import type {
  WorkbenchDebuggerBreakpoint,
  WorkbenchDebuggerBreakpointStatus,
  WorkbenchDebuggerControlAction,
  WorkbenchDebuggerEndReason,
  WorkbenchDebuggerEvaluateResult,
  WorkbenchDebuggerFrame,
  WorkbenchDebuggerLaunchTarget,
  WorkbenchDebuggerPauseReason,
  WorkbenchDebuggerValue,
  WorkbenchDebuggerVariablesResult,
} from '../../../shared/workbenchDebugger'
import { workbenchMainText } from '../../i18n/workbenchMainMessages'
import { isWorkbenchNativeDebugTarget } from '../../../shared/workbenchDebugger'
import { getRelativePathInsideRoot, toPortableRelativePath } from '../PathContainmentHelper'

import { connectWorkbenchDap, WorkbenchDapConnection } from './WorkbenchDapConnection'
import type { WorkbenchDebugSessionOptions } from './WorkbenchDebugSession'

interface DapStackFrame {
  id: number
  name: string
  source?: { path?: string; name?: string }
  line: number
  column: number
}

interface DapValue {
  value: string
  type?: string
  variablesReference: number
}

const Controls = {
  continue: 'continue',
  pause: 'pause',
  'step-into': 'stepIn',
  'step-out': 'stepOut',
  'step-over': 'next',
}
const DapValueType: Record<string, WorkbenchDebuggerValue['type']> = {
  str: 'string',
  string: 'string',
  bool: 'boolean',
  int: 'number',
  float: 'number',
  double: 'number',
  long: 'number',
  decimal: 'number',
  NoneType: 'null',
  function: 'function',
  method: 'function',
}

type DapDebugTarget = Extract<
  WorkbenchDebuggerLaunchTarget,
  {
    kind:
      | 'go-package'
      | 'jvm-source'
      | 'jvm-project'
      | 'local-attach'
      | 'dotnet-project'
      | 'dotnet-test'
      | 'python-script'
      | 'python-test'
      | 'cargo-binary'
      | 'cargo-test'
      | 'cmake-executable'
      | 'swift-package'
      | 'dart-debug'
  }
>

function valueFromDap(value: DapValue): WorkbenchDebuggerValue {
  return {
    type:
      value.type && Object.hasOwn(DapValueType, value.type) ? DapValueType[value.type]! : 'object',
    text: value.value,
    objectId: value.variablesReference > 0 ? String(value.variablesReference) : null,
  }
}

export class WorkbenchDapDebugSession {
  private readonly lifetime = new AbortController()
  private readonly initialized = Promise.withResolvers<void>()
  private readonly ready: Promise<WorkbenchDapConnection>
  private connection?: WorkbenchDapConnection
  private attached = false
  private ended = false
  private stopping = false
  private terminating = false
  private launchError?: string
  private stopOperation?: Promise<void>
  private stoppedThread: number | null = null
  private pauseVersion = 0
  private breakpointFiles = new Set<string>()
  private breakpointStatuses: WorkbenchDebuggerBreakpointStatus[] = []
  private breakpointBindings = new Map<number, WorkbenchDebuggerBreakpointStatus>()
  private breakpointUpdate: Promise<unknown> = Promise.resolve()
  private uncaughtFilter?: string
  private outputBinary?: string

  public constructor(
    private readonly options: WorkbenchDebugSessionOptions,
    private readonly target: DapDebugTarget
  ) {
    this.options.process.onExit(({ exitCode }) => {
      if (this.outputBinary) void rm(this.outputBinary, { force: true }).catch(() => undefined)
      if (this.launchError && !this.stopping) {
        this.finish('failed', null, this.launchError)
        return
      }
      const reason = this.stopping
        ? 'stopped'
        : this.attached || exitCode === 0
          ? 'exited'
          : 'failed'
      this.finish(
        reason,
        exitCode,
        reason === 'failed'
          ? this.target.kind === 'python-script' || this.target.kind === 'python-test'
            ? workbenchMainText('debug.pythonExitedBeforeAttach')
            : workbenchMainText('debug.sessionEnded')
          : null
      )
    })
    this.ready = this.attach()
    void this.ready.catch(async (error: unknown) => {
      if (this.ended || this.stopping) return
      this.launchError = AppError.from(error).message
      await this.process.stop().catch(() => undefined)
      this.finish('failed', null, this.launchError)
    })
  }

  public get process() {
    return this.options.process
  }
  public get hasEnded() {
    return this.ended
  }

  private async attach(): Promise<WorkbenchDapConnection> {
    const dotnet =
      this.target.kind === 'dotnet-project' || this.target.kind === 'dotnet-test'
        ? this.target
        : null
    const native = isWorkbenchNativeDebugTarget(this.target) ? this.target : null
    const dap = this.process.dap
    const jvm = this.isJvmTarget
    const dart = this.target.kind === 'dart-debug' ? this.target : null
    const programTarget = dart ?? (dotnet?.kind === 'dotnet-project' ? dotnet : null)
    if ((dotnet || native || jvm || dart) && !dap)
      throw new AppError('UNAVAILABLE', workbenchMainText('debug.sessionEnded'))
    const socket =
      dap?.transport ??
      (await connectWorkbenchDap(
        this.options.port,
        this.options.attachTimeoutMs,
        this.lifetime.signal
      ))
    if (this.lifetime.signal.aborted) {
      socket.destroy()
      this.lifetime.signal.throwIfAborted()
    }
    const connection = new WorkbenchDapConnection(
      socket,
      (event, body) => this.onEvent(connection, event, body),
      () => {
        this.initialized.reject(new AppError('CLOSED', workbenchMainText('debug.sessionEnded')))
        if (this.attached && !this.terminating && !this.ended && !this.stopping)
          void this.process.stop().catch(() => undefined)
      },
      jvm
    )
    this.connection = connection
    void this.initialized.promise.catch(() => undefined)
    const go = this.target.kind === 'go-package' ? this.target : null
    const capabilities = await connection.send<{
      exceptionBreakpointFilters?: Array<{ filter: string }>
    }>('initialize', {
      clientID: 'velaros-workbench',
      adapterID: native
        ? 'lldb-dap'
        : dotnet
          ? 'coreclr'
          : go
            ? 'go'
            : jvm
              ? 'java'
              : dart
                ? 'dart'
                : 'debugpy',
      linesStartAt1: true,
      columnsStartAt1: true,
      pathFormat: 'path',
    })
    this.uncaughtFilter = capabilities.exceptionBreakpointFilters?.find(
      ({ filter }) => filter === (dotnet ? 'user-unhandled' : dart ? 'Unhandled' : 'uncaught')
    )?.filter
    if (go)
      this.outputBinary = join(
        tmpdir(),
        `velaros-go-debug-${randomUUID()}${process.platform === 'win32' ? '.exe' : ''}`
      )
    // Some adapters return the launch/attach response only after configurationDone.
    const testPid =
      dap && 'attachProcess' in dap ? await dap.attachProcess(this.lifetime.signal) : undefined
    const attaching =
      dap && 'program' in dap && native
        ? connection.send('launch', {
            name: 'Workbench',
            type: 'lldb-dap',
            request: 'launch',
            program: dap.program,
            cwd: this.process.cwd,
            args: native.kind === 'cmake-executable' ? [] : native.args,
            stopOnEntry: false,
          })
        : dap && 'program' in dap && programTarget
          ? connection.send(
              'launch',
              {
                program: dap.program,
                cwd: this.process.cwd,
                args: programTarget.args,
                ...(dart?.program === 'dart' && { vmAdditionalArgs: ['--no-dds'] }),
                ...(dart?.device && { toolArgs: ['-d', dart.device] }),
                ...(!dart && { stopAtEntry: false }),
              },
              dart?.program === 'flutter' ? 120_000 : undefined
            )
          : testPid !== undefined
            ? connection.send('attach', { processId: testPid })
            : go
              ? connection.send(
                  'launch',
                  {
                    mode: go.mode,
                    program: '.',
                    cwd: this.process.cwd,
                    args: go.args,
                    output: this.outputBinary,
                    stopOnEntry: false,
                  },
                  90_000
                )
              : connection.send(
                  'attach',
                  { justMyCode: true, redirectOutput: false },
                  this.target.kind === 'jvm-project' ? 120_000 : undefined
                )
    await Promise.race([this.initialized.promise, attaching.then(() => this.initialized.promise)])
    await this.applyExceptionPause(connection, this.options.pauseOnUncaughtExceptions)
    await this.applyBreakpoints(connection, this.options.breakpoints)
    await connection.send('configurationDone')
    await attaching
    this.lifetime.signal.throwIfAborted()
    this.attached = true
    this.options.emit({ type: 'attached', sessionId: this.options.sessionId })
    return connection
  }

  private get isJvmTarget(): boolean {
    return (
      this.target.kind === 'jvm-source' ||
      this.target.kind === 'jvm-project' ||
      (this.target.kind === 'local-attach' && this.target.protocol === 'jvm')
    )
  }

  private onEvent(
    connection: WorkbenchDapConnection,
    event: string,
    body: Record<string, unknown>
  ): void {
    if (this.ended) return
    if (event === 'initialized') this.initialized.resolve()
    const dap = this.process.dap
    if (event === 'output' && typeof body.output === 'string' && dap && 'output' in dap)
      dap.output(body.output)
    if (event === 'dart.testNotification') this.process.onDartTestEvent?.(body)
    if (event === 'breakpoint') this.updateBreakpoint(body.breakpoint)
    if (event === 'exited' && typeof body.exitCode === 'number')
      this.process.onDebuggeeExit?.(body.exitCode)
    if (event === 'exited' && typeof body.exitCode === 'number' && dap && 'setExitCode' in dap)
      dap.setExitCode(body.exitCode)
    if (event === 'terminated' && !this.terminating) {
      this.terminating = true
      if (
        (this.target.kind === 'go-package' ||
          this.target.kind === 'dotnet-project' ||
          this.target.kind === 'dotnet-test' ||
          this.target.kind === 'dart-debug' ||
          isWorkbenchNativeDebugTarget(this.target)) &&
        !this.stopping
      )
        void connection
          .send('disconnect', { terminateDebuggee: false })
          .catch(() => undefined)
          .finally(() => {
            // Dart keeps its adapter alive for further requests until stdin reaches EOF.
            if (this.target.kind === 'dart-debug') dap?.transport.end()
          })
    }
    if (
      event === 'exited' &&
      (this.target.kind === 'python-script' || this.target.kind === 'python-test')
    )
      this.terminating = true
    if (event === 'continued') {
      if (this.stoppedThread !== null) {
        this.stoppedThread = null
        this.pauseVersion += 1
        this.options.emit({ type: 'resumed', sessionId: this.options.sessionId })
      }
    }
    if (event === 'stopped' && typeof body.threadId === 'number') {
      // Dart may suspend the test runner or fresh isolates even when the user set no breakpoint.
      if (this.target.kind === 'dart-debug' && (body.reason === 'entry' || body.reason === 'exit'))
        void connection.send('continue', { threadId: body.threadId }).catch(() => undefined)
      else void this.showPaused(connection, body.threadId, body.reason).catch(() => undefined)
    }
  }

  private async showPaused(
    connection: WorkbenchDapConnection,
    threadId: number,
    reason: unknown
  ): Promise<void> {
    await this.ready
    this.stoppedThread = threadId
    const version = ++this.pauseVersion
    const result = await connection.send<{ stackFrames: DapStackFrame[] }>('stackTrace', {
      threadId,
      levels: 80,
    })
    const frames = await Promise.all(
      result.stackFrames.map(async (frame): Promise<WorkbenchDebuggerFrame> => {
        const absolute = frame.source?.path
        const relative =
          absolute && isAbsolute(absolute)
            ? getRelativePathInsideRoot(this.options.projectRoot, absolute)
            : null
        // Native frames in a managed stack can have no scope information.
        const scopes =
          frame.line > 0
            ? await connection
                .send<{
                  scopes: Array<{ name: string; variablesReference: number }>
                }>('scopes', { frameId: frame.id })
                .catch(() => null)
            : null
        return {
          id: String(frame.id),
          functionName: frame.name,
          location: {
            path: relative && relative !== '.' ? toPortableRelativePath(relative) : null,
            source: absolute ?? frame.source?.name ?? frame.name,
            line: frame.line,
            column: Math.max(1, frame.column),
          },
          scopes: (scopes?.scopes ?? [])
            .filter(({ variablesReference }) => variablesReference > 0)
            .map((scope) => ({
              type: /global/iu.test(scope.name) ? 'global' : 'local',
              name: scope.name,
              objectId: String(scope.variablesReference),
            })),
        }
      })
    )
    let exception: WorkbenchDebuggerValue | null = null
    if (reason === 'exception') {
      const details = await connection
        .send<{ exceptionId: string; description?: string }>('exceptionInfo', { threadId })
        .catch(() => null)
      if (details)
        exception = {
          type: 'object',
          text: details.description ?? details.exceptionId,
          objectId: null,
        }
    }
    if (this.ended || version !== this.pauseVersion) return
    const pauseReason: WorkbenchDebuggerPauseReason =
      reason === 'breakpoint' || reason === 'exception' || reason === 'step' || reason === 'pause'
        ? reason
        : 'other'
    this.options.emit({
      type: 'paused',
      sessionId: this.options.sessionId,
      frames,
      reason: pauseReason,
      exception,
    })
  }

  public async control(action: WorkbenchDebuggerControlAction): Promise<void> {
    const connection = await this.ready
    const threadId =
      this.stoppedThread ??
      (action === 'pause'
        ? (await connection.send<{ threads: Array<{ id: number }> }>('threads')).threads[0]?.id
        : undefined)
    if (threadId !== undefined) await connection.send(Controls[action], { threadId })
  }

  public setBreakpoints(
    breakpoints: WorkbenchDebuggerBreakpoint[]
  ): Promise<WorkbenchDebuggerBreakpointStatus[]> {
    const update = this.breakpointUpdate.then(async () =>
      this.applyBreakpoints(await this.ready, breakpoints)
    )
    this.breakpointUpdate = update.catch(() => undefined)
    return update
  }

  private async applyBreakpoints(
    connection: WorkbenchDapConnection,
    breakpoints: readonly WorkbenchDebuggerBreakpoint[]
  ): Promise<WorkbenchDebuggerBreakpointStatus[]> {
    const statuses: WorkbenchDebuggerBreakpointStatus[] = breakpoints.map((item) => ({
      ...item,
      verified: false,
      resolvedLine: null,
    }))
    this.breakpointStatuses = statuses
    this.breakpointBindings.clear()
    const extension = this.isJvmTarget
      ? /\.(?:java|kt)$/iu
      : this.target.kind === 'go-package'
        ? /\.go$/iu
        : this.target.kind === 'dotnet-project' || this.target.kind === 'dotnet-test'
          ? /\.(?:cs|fs|vb)$/iu
          : this.target.kind === 'cargo-binary' || this.target.kind === 'cargo-test'
            ? /\.rs$/iu
            : this.target.kind === 'cmake-executable'
              ? /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|ixx|cppm)$/iu
              : this.target.kind === 'dart-debug'
                ? /\.dart$/iu
                : this.target.kind === 'swift-package'
                  ? /\.swift$/iu
                  : /\.pyw?$/iu
    const byFile = new Map<string, WorkbenchDebuggerBreakpointStatus[]>()
    for (const status of statuses) {
      if (!extension.test(status.path)) continue
      const absolutePath = await this.options.pathResolver
        .resolveInsideProject(this.options.projectRoot, status.path)
        .then(
          ({ realPath }) => realPath,
          () => null
        )
      if (
        absolutePath &&
        getRelativePathInsideRoot(this.options.projectRoot, absolutePath) !== null
      ) {
        const entries = byFile.get(absolutePath) ?? []
        entries.push(status)
        byFile.set(absolutePath, entries)
      }
    }
    for (const path of new Set([...this.breakpointFiles, ...byFile.keys()])) {
      const entries = byFile.get(path) ?? []
      const response = await connection.send<{
        breakpoints: Array<{ id?: number; verified: boolean; line?: number }>
      }>('setBreakpoints', {
        source: { path: resolve(path) },
        breakpoints: entries.map(({ line }) => ({ line })),
      })
      response.breakpoints.forEach((binding, index) => {
        const status = entries[index]
        if (status) {
          status.verified = binding.verified
          status.resolvedLine = binding.verified ? (binding.line ?? status.line) : null
          if (typeof binding.id === 'number') this.breakpointBindings.set(binding.id, status)
        }
      })
    }
    this.breakpointFiles = new Set(byFile.keys())
    this.options.emit({
      type: 'breakpoints',
      sessionId: this.options.sessionId,
      breakpoints: statuses,
    })
    return statuses
  }

  private updateBreakpoint(value: unknown): void {
    if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'number')
      return
    const status = this.breakpointBindings.get(value.id)
    if (!status || !('verified' in value) || typeof value.verified !== 'boolean') return
    status.verified = value.verified
    status.resolvedLine = value.verified
      ? 'line' in value && typeof value.line === 'number'
        ? value.line
        : status.line
      : null
    this.options.emit({
      type: 'breakpoints',
      sessionId: this.options.sessionId,
      breakpoints: this.breakpointStatuses,
    })
  }

  public async setExceptionPause(uncaught: boolean): Promise<void> {
    await this.applyExceptionPause(await this.ready, uncaught)
  }

  private async applyExceptionPause(
    connection: WorkbenchDapConnection,
    uncaught: boolean
  ): Promise<void> {
    if (this.uncaughtFilter)
      await connection.send('setExceptionBreakpoints', {
        filters: uncaught ? [this.uncaughtFilter] : [],
      })
  }

  public async getVariables(objectId: string): Promise<WorkbenchDebuggerVariablesResult> {
    if (!/^\d+$/u.test(objectId) || this.stoppedThread === null)
      return { variables: [], truncated: false }
    const result = await (await this.ready).send<{ variables: Array<DapValue & { name: string }> }>(
      'variables',
      { variablesReference: Number(objectId) }
    )
    return {
      variables: result.variables
        .slice(0, 500)
        .map((variable) => ({ name: variable.name, value: valueFromDap(variable) })),
      truncated: result.variables.length > 500,
    }
  }

  public async evaluate(
    expression: string,
    frameId: string | null,
    sideEffectFree: boolean
  ): Promise<WorkbenchDebuggerEvaluateResult> {
    if (sideEffectFree) return { value: null, error: null }
    try {
      const result = await (await this.ready).send<Omit<DapValue, 'value'> & { result: string }>(
        'evaluate',
        {
          expression,
          ...(frameId && /^\d+$/u.test(frameId) && { frameId: Number(frameId) }),
          context: 'repl',
        }
      )
      return { value: valueFromDap({ ...result, value: result.result }), error: null }
    } catch (error) {
      return { value: null, error: AppError.from(error).message }
    }
  }

  public stop(): Promise<void> {
    return (this.stopOperation ??= this.stopProcess())
  }

  private async stopProcess(): Promise<void> {
    this.stopping = true
    try {
      const dap = this.process.dap
      if (this.process.external && this.attached && this.connection)
        await this.connection
          .send('disconnect', { terminateDebuggee: false }, 3000)
          .catch(() => undefined)
      if (this.target.kind === 'dart-debug' && this.attached && dap && this.connection) {
        const disconnected = await this.connection
          .send('disconnect', { terminateDebuggee: true }, 5_000)
          .then(
            () => true,
            () => false
          )
        if (disconnected) {
          dap.transport.end()
          const exited = new Promise<true>((resolve) => this.process.onExit(() => resolve(true)))
          if (await Promise.race([exited, delay(3_000, false, { ref: false })])) return
        }
      }
      // Snapshot the process tree while the adapter still owns its children.
      await this.process.stop()
    } finally {
      this.finish('stopped', null, null)
    }
  }

  public dispose(): void {
    this.stopping = true
    this.lifetime.abort(new AppError('CLOSED', workbenchMainText('debug.sessionEnded')))
    this.connection?.close()
  }

  private finish(
    reason: WorkbenchDebuggerEndReason,
    exitCode: number | null,
    message: string | null
  ): void {
    if (this.ended) return
    this.ended = true
    this.dispose()
    this.options.emit({
      type: 'ended',
      sessionId: this.options.sessionId,
      reason,
      exitCode,
      message,
    })
    this.options.onEnded()
  }
}
