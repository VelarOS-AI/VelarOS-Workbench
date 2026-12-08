import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'

import { z } from 'zod'

import {
  type AgentAction,
  type AgentControlState,
  type AgentEditorSave,
  agentError,
  type AgentEvent,
  type AgentInput,
  type AgentJson,
  type AgentMethod,
  type AgentMode,
  type AgentObject,
  type AgentOperation,
  type AgentPause,
  type AgentProgress,
  type AgentRendererReceipt,
  type AgentRendererRequest,
  type AgentReply,
  type AgentSettlement,
  type AgentScope,
  hasWorkbenchAgentControlCharacters,
  WorkbenchAgentActions,
  WorkbenchAgentFailure,
  WorkbenchAgentMethods,
  workbenchAgentActionInScope,
  workbenchAgentSectionInScope,
} from '../../shared/workbenchAgent'
import { isPathInsideRoot } from '../workspace/PathContainmentHelper'

// Match a complete terminal OSC title before stripping VT codes.
const OscSequence = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu

type RendererCommand<T = AgentRendererRequest> = T extends AgentRendererRequest
  ? Omit<T, 'token' | 'leaseId' | 'projectRoot'>
  : never

export interface AgentWindow {
  ownerId: number
  projectRoot: string
}

interface HostOptions {
  window(projectRoot: string): AgentWindow | undefined
  send(
    window: AgentWindow,
    request: AgentRendererRequest,
    signal: AbortSignal
  ): Promise<AgentRendererReceipt>
  control(window: AgentWindow, state: AgentControlState): void
  releaseWorkspace?(window: AgentWindow, leaseId: string): void
}

export interface AgentClient {
  id: string
  name: string
  projectRoot: string
  conversationId?: string
  scope?: AgentScope
  onPause?(event: AgentPause): void
  onProgress?(progress: AgentProgress): void
  onEditorSave?(save: AgentEditorSave): void
}

export type AuthorizeWorkbenchActions = (
  actions: ReadonlyArray<AgentInput<'invoke'>>,
  signal: AbortSignal
) => Promise<void>

type EventRecord = { cursor: string; at: string; event: AgentEvent }
type ActionInput = {
  args: AgentObject
  mode: AgentMode
  target: AgentInput<'invoke'>['target']
  view?: AgentInput<'invoke'>['view']
}
type PreparedAction = ActionInput & { action: AgentAction }

function groupWorkbenchActions(actions: readonly PreparedAction[]): PreparedAction[][] {
  const groups: PreparedAction[][] = []
  const files = new Set<string>()
  for (const action of actions) {
    const path =
      action.action === 'editor.applyEdits' || action.action === 'editor.save'
        ? action.target?.id
        : undefined
    if (!path || !files.size || files.has(path)) {
      groups.push([])
      files.clear()
    }
    groups.at(-1)!.push(action)
    if (path) files.add(path)
  }
  return groups
}

type LeaseState = {
  id: string
  client: AgentClient
  window: AgentWindow
  controller: AbortController
  events: EventRecord[]
  listeners: Set<() => void>
  pending: Promise<void>
  nextEvent: number
  sequence: number
  snapshot?: { query: string; revision: string; items: AgentJson[] }
  timer?: ReturnType<typeof setTimeout>
  expiresAt: number
  finishedAt?: number
  pause?: AgentPause
  ready: boolean
  scoped: boolean
}

const ActionIds = Object.keys(WorkbenchAgentActions).toSorted() as AgentAction[]
const Descriptors = ActionIds.map((id) => {
  const { input, output, ...descriptor } = WorkbenchAgentActions[id]
  return {
    id,
    ...descriptor,
    inputSchema: z.toJSONSchema(input),
    outputSchema: z.toJSONSchema(output),
  }
})
const LeaseDuration = 30 * 60_000
const IdleDuration = 5 * 60_000
const ReceiptRetention = 10 * 60_000

export function fail(
  code: Parameters<typeof agentError>[0],
  message: string,
  recovery?: Parameters<typeof agentError>[2]
): never {
  throw new WorkbenchAgentFailure(agentError(code, message, recovery))
}

function inputError(error: z.ZodError): string {
  return error.issues
    .map(({ path, message }) => (path.length ? `${path.join('.')}: ${message}` : message))
    .join('; ')
}

function offsetFromCursor(cursor: string | undefined, prefix: string): number {
  if (cursor === undefined) return 0
  const value = cursor.startsWith(prefix) ? cursor.slice(prefix.length) : ''
  if (!/^\d{1,9}$/u.test(value)) fail('CURSOR_EXPIRED', 'Refresh the Workbench cursor.', 'refresh')
  return Number(value)
}

export class WorkbenchAgentHost {
  private readonly active = new Map<number, LeaseState>()
  private readonly workspace = new Map<number, LeaseState>()
  private readonly leases = new Map<string, LeaseState>()
  private readonly paused = new Map<number, LeaseState>()

  constructor(private readonly options: HostOptions) {}

  public async call<K extends AgentMethod>(
    client: AgentClient,
    method: K,
    raw: unknown,
    signal: AbortSignal,
    authorize?: AuthorizeWorkbenchActions
  ): Promise<AgentReply<unknown>> {
    try {
      signal.throwIfAborted()
      this.prune()
      const result = WorkbenchAgentMethods[method].safeParse(raw ?? {})
      if (!result.success) fail('INVALID_ARGUMENT', `${method}: ${inputError(result.error)}`)
      const input = result.data
      switch (method) {
        case 'discover':
          return {
            ok: true,
            value: {
              actions: Descriptors.filter(({ id }) =>
                workbenchAgentActionInScope(id, client.scope)
              ),
            },
          }
        case 'acquire':
          return {
            ok: true,
            value: await this.acquire(client, signal),
          }
        case 'inspect': {
          const query = input as AgentInput<'inspect'>
          if (
            query.sections?.some((section) => !workbenchAgentSectionInScope(section, client.scope))
          )
            fail('FORBIDDEN', 'Use Workbench display control to inspect the page.')
          const previous = this.leases.get(client.id)
          if (
            query.after &&
            previous?.scoped &&
            previous.finishedAt &&
            !previous.pause &&
            this.options.window(client.projectRoot)?.ownerId === previous.window.ownerId
          )
            return { ok: true, value: await this.inspect(previous, query, signal) }
          return {
            ok: true,
            value: await this.withControl(client, signal, (lease) =>
              this.inspect(lease, query, signal)
            ),
          }
        }
        case 'invoke':
        case 'run':
          return await this.run(
            client,
            method === 'invoke'
              ? [input as AgentInput<'invoke'>]
              : (input as AgentInput<'run'>).steps,
            method === 'run',
            signal,
            authorize
          )
        case 'watch':
          return { ok: true, value: await this.watch(client, input as AgentInput<'watch'>, signal) }
        case 'release': {
          const lease = this.leases.get(client.id)
          if (lease) {
            this.closeLease(lease, 'control.released', 'CLIENT_RELEASE')
            await lease.pending
          }
          return { ok: true, value: { released: true } }
        }
      }
      fail('INVALID_ARGUMENT', 'Unknown Workbench method.')
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof WorkbenchAgentFailure
            ? error.error
            : signal.aborted
              ? agentError('CANCELLED', 'Workbench request cancelled.')
              : agentError('INTERNAL', 'Workbench request failed.'),
      }
    }
  }

  public pause(ownerId: number): boolean {
    const lease = this.active.get(ownerId)
    if (!lease) return false
    const pause: AgentPause = { eventId: randomUUID(), reason: 'USER_ESCAPE' }
    lease.pause = pause
    this.paused.set(ownerId, lease)
    this.closeLease(lease, 'control.paused', pause.reason)
    lease.client.onPause?.(pause)
    return true
  }

  public resume(ownerId: number, leaseId: string): void {
    const lease = this.paused.get(ownerId)
    if (!lease?.pause || lease.id !== leaseId) return
    this.paused.delete(ownerId)
    this.emit(lease, { kind: 'control.resumable', ...lease.pause })
    this.options.control(lease.window, { kind: 'closed', leaseId })
  }

  public resumeFromChat(projectRoot: string, eventId: string): void {
    const window = this.options.window(projectRoot)
    const lease = window && this.paused.get(window.ownerId)
    if (lease?.client.onPause && lease.pause?.eventId === eventId)
      this.resume(lease.window.ownerId, lease.id)
  }

  public revokeWindow(ownerId: number): void {
    const lease = this.active.get(ownerId)
    if (lease) this.closeLease(lease, 'control.revoked', 'WINDOW_CHANGED')
    const background = this.workspace.get(ownerId)
    if (background) this.closeLease(background, 'control.revoked', 'WINDOW_CHANGED')
    this.paused.delete(ownerId)
  }

  public disconnect(clientId: string): void {
    for (const lease of [...this.active.values(), ...this.workspace.values()]) {
      if (lease.client.id === clientId)
        this.closeLease(lease, 'control.revoked', 'CLIENT_DISCONNECTED')
    }
  }

  public dispose(): void {
    for (const ownerId of new Set([...this.active.keys(), ...this.workspace.keys()]))
      this.revokeWindow(ownerId)
    this.paused.clear()
  }

  private async acquire(client: AgentClient, signal: AbortSignal, scoped = false) {
    const window = this.options.window(client.projectRoot)
    if (!window) fail('UNAVAILABLE', 'The approved project window is closed.', 'user_action')
    const background = client.scope === 'workspace'
    const leases = background ? this.workspace : this.active
    const paused = background ? undefined : this.paused.get(window.ownerId)
    if (paused?.pause) throw new WorkbenchAgentFailure(this.pauseError(paused.pause))
    const active = leases.get(window.ownerId)
    if (active?.client.id === client.id && active.ready && !active.scoped && !scoped) {
      this.touch(active)
      return { active: true }
    }
    if (active) fail('BUSY', 'Workbench control is already in use or opening.', 'user_action')
    const lease: LeaseState = {
      id: randomUUID(),
      client,
      window,
      controller: new AbortController(),
      events: [],
      listeners: new Set(),
      pending: Promise.resolve(),
      nextEvent: 0,
      sequence: 0,
      expiresAt: Date.now() + LeaseDuration,
      ready: false,
      scoped,
    }
    leases.set(window.ownerId, lease)
    this.leases.set(client.id, lease)
    this.touch(lease)
    try {
      if (!background)
        await this.send(
          lease,
          { kind: 'show', clientName: client.name },
          AbortSignal.any([signal, lease.controller.signal, AbortSignal.timeout(5000)])
        )
      this.requireActive(lease)
      lease.ready = true
      this.emit(lease, { kind: 'control.acquired' })
      return { active: true }
    } catch (error) {
      this.closeLease(lease, 'control.revoked', 'WINDOW_UNAVAILABLE')
      throw error
    }
  }

  private async withControl<T>(
    client: AgentClient,
    signal: AbortSignal,
    run: (lease: LeaseState) => Promise<T>
  ): Promise<T> {
    signal.throwIfAborted()
    if (client.scope === 'workspace') {
      const existing = this.leases.get(client.id)
      if (existing && !existing.finishedAt) return run(this.activeLease(client))
      await this.acquire(client, signal, false)
      return run(this.activeLease(client))
    }
    const existing = this.leases.get(client.id)
    if (existing && !existing.finishedAt) {
      if (existing.scoped || !existing.ready) fail('BUSY', 'A Workbench run is already active.')
      return run(this.activeLease(client))
    }
    await this.acquire(client, signal, true)
    const lease = this.owned(client)
    try {
      return await run(this.activeLease(client))
    } finally {
      this.closeLease(lease, 'control.released', 'RUN_FINISHED')
    }
  }

  private async inspect(lease: LeaseState, input: AgentInput<'inspect'>, caller: AbortSignal) {
    const sections =
      input.sections ??
      (lease.client.scope === 'workspace' ? ['editors'] : ['editors', 'layout', 'focus'])
    const signal = AbortSignal.any([caller, lease.controller.signal, AbortSignal.timeout(5000)])
    const query = sections.join(',')
    const prefix = `${lease.id}:s:`
    if (!input.after || lease.snapshot?.query !== query) {
      if (input.after) fail('CURSOR_EXPIRED', 'Read a fresh Workbench snapshot.', 'refresh')
      const receipt = await this.send(lease, { kind: 'inspect', sections }, signal)
      if (!Array.isArray(receipt.value)) fail('INTERNAL', 'Invalid Workbench snapshot.')
      const revision = String(++lease.sequence)
      lease.snapshot = { query, revision, items: receipt.value }
    }
    const { revision, items } = lease.snapshot
    const cursorPrefix = `${prefix}${revision}:`
    const start = offsetFromCursor(input.after, cursorPrefix)
    const page = items.slice(start, start + (input.limit ?? 100))
    return {
      items: page,
      next: start + page.length < items.length ? `${cursorPrefix}${start + page.length}` : null,
    }
  }

  private prepareAction(input: AgentInput<'invoke'>): PreparedAction {
    const { action, target } = input
    if (!Object.hasOwn(WorkbenchAgentActions, action))
      fail('UNSUPPORTED_ACTION', `Unknown action: ${action}`)
    const id = action as AgentAction
    const descriptor = WorkbenchAgentActions[id]
    const mode = input.mode ?? (descriptor.modes.includes('read') ? 'read' : 'apply')
    if (!descriptor.modes.includes(mode))
      fail('INVALID_ARGUMENT', `${action}: mode must be ${descriptor.modes.join(' or ')}.`)
    if (
      descriptor.targets.length === 0
        ? target
        : !target || !descriptor.targets.includes(target.kind)
    )
      fail(
        'INVALID_ARGUMENT',
        descriptor.targets.length
          ? `${action}: pass a ${descriptor.targets.join(' or ')} reference as target.`
          : `${action}: omit target.`
      )
    const parsed = descriptor.input.safeParse(input.args ?? {})
    if (!parsed.success) fail('INVALID_ARGUMENT', `${action} args: ${inputError(parsed.error)}`)
    return { action: id, args: parsed.data, mode, target, view: input.view }
  }

  private async run(
    client: AgentClient,
    steps: Array<AgentInput<'invoke'>>,
    batch: boolean,
    signal: AbortSignal,
    authorize?: AuthorizeWorkbenchActions
  ): Promise<AgentReply<unknown>> {
    const actions = steps.map((step) => this.prepareAction(step))
    if (actions.some(({ action }) => !workbenchAgentActionInScope(action, client.scope)))
      fail('FORBIDDEN', 'This action belongs to the other Workbench capability.')
    if (client.scope === 'display') {
      for (const step of actions) step.view = { show: true, ...step.view }
    }
    if (client.scope === 'workspace') {
      if (actions.some(({ view }) => view?.show || view?.holdMs))
        fail('FORBIDDEN', 'Use Workbench display control to present an action.')
      for (const action of actions) action.view = { show: false }
    }
    const paused =
      client.scope === 'workspace'
        ? undefined
        : this.paused.get(this.options.window(client.projectRoot)?.ownerId ?? -1)?.pause
    if (paused) throw new WorkbenchAgentFailure(this.pauseError(paused))
    const writes = actions.filter(
      ({ action, mode }) =>
        mode === 'apply' &&
        WorkbenchAgentActions[action].effects.some((effect) => effect !== 'window')
    )
    if (authorize && writes.length) await authorize(writes, signal)
    return this.withControl(client, signal, async (lease) => {
      const completed: AgentRendererReceipt[] = []
      for (const group of groupWorkbenchActions(actions)) {
        const start = completed.length
        const results = await this.invokeGroup(lease, group, signal)
        const failed = results.findIndex(({ status }) => status !== 'succeeded')
        const completedSteps: number[] = []
        for (const [index, result] of results.entries()) {
          client.onProgress?.({
            ...this.progressInput(group[index]),
            status:
              result.status === 'succeeded'
                ? 'succeeded'
                : result.error.code === 'PAUSED' || result.error.code === 'CANCELLED'
                  ? 'interrupted'
                  : 'failed',
            effects: result.effects,
            details:
              result.status === 'succeeded'
                ? undefined
                : {
                    ...result.error.details,
                    code: result.error.code,
                    outcome: result.outcome,
                  },
          })
          if (result.status === 'succeeded') {
            completed.push({ value: result.value, effects: result.effects })
            completedSteps.push(start + index + 1)
          }
        }
        const result = results[failed]
        if (result && result.status !== 'succeeded') {
          if (client.onProgress) {
            for (const remaining of actions.slice(start + group.length))
              client.onProgress({ ...this.progressInput(remaining), status: 'not_started' })
          }
          const outcome = results.some(
            (entry) => entry.status !== 'succeeded' && entry.outcome === 'unknown'
          )
            ? 'unknown'
            : result.outcome === 'partial' || completed.some(({ effects }) => effects.length > 0)
              ? 'partial'
              : 'none'
          const details = { ...result.error.details }
          if (batch) details.step = start + failed + 1
          if (group.length > 1 && completedSteps.length) details.completedSteps = completedSteps
          if (outcome !== 'none') details.outcome = outcome
          return {
            ok: false,
            error: {
              ...result.error,
              details,
            },
          }
        }
      }
      if (!batch) return { ok: true, ...completed[0] }
      return {
        ok: true,
        value: completed.map(({ value }) => value),
        effects: completed.flatMap(({ effects }) => effects),
      }
    })
  }

  private progressInput({
    action,
    target,
    args,
    mode,
  }: PreparedAction): Pick<AgentProgress, 'action' | 'target' | 'args' | 'mode'> {
    if (action === 'editor.applyEdits') {
      const { edits } = WorkbenchAgentActions[action].input.parse(args)
      return {
        action,
        mode,
        target: target?.id,
        args: {
          edits: edits.map(
            (edit): AgentObject =>
              'from' in edit
                ? { from: edit.from, to: edit.to, insertedLength: edit.text.length }
                : { oldText: edit.oldText.slice(0, 150), insertedLength: edit.newText.length }
          ),
        },
      }
    }
    if (action === 'editor.annotate') {
      const { annotations } = WorkbenchAgentActions[action].input.parse(args)
      return {
        action,
        mode,
        target: target?.id,
        args: {
          annotations: annotations.map(({ startLine, endLine }) => ({ startLine, endLine })),
        },
      }
    }
    if (action === 'editor.demonstrate') {
      const { steps } = WorkbenchAgentActions[action].input.parse(args)
      return {
        action,
        mode,
        target: target?.id,
        args: {
          steps: steps.map(
            (step): AgentObject =>
              'text' in step
                ? { text: step.text.slice(0, 160), length: step.text.length }
                : { pauseMs: step.pauseMs }
          ),
        },
      }
    }
    return { action, mode, target: target?.id, args }
  }

  private invokeGroup(lease: LeaseState, actions: readonly PreparedAction[], caller: AbortSignal) {
    const before = lease.pending
    const result = Promise.all(
      actions.map(({ action, ...input }) => {
        const operationId = randomUUID()
        this.emit(lease, {
          kind: 'operation.changed',
          operation: { id: operationId, status: 'queued' },
        })
        return before.then(() => this.execute(lease, operationId, action, input, caller))
      })
    )
    lease.pending = result.then(
      () => {},
      () => {}
    )
    return result
  }

  private async execute(
    lease: LeaseState,
    operationId: string,
    id: AgentAction,
    input: ActionInput,
    caller: AbortSignal
  ): Promise<AgentSettlement> {
    const descriptor = WorkbenchAgentActions[id]
    const deadline = AbortSignal.timeout(id === 'editor.demonstrate' ? 90_000 : 30_000)
    const signal = AbortSignal.any([lease.controller.signal, caller, deadline])
    const publish = <T extends AgentOperation>(operation: T): T => {
      this.emit(lease, { kind: 'operation.changed', operation })
      return operation
    }
    let dispatched = false
    try {
      signal.throwIfAborted()
      if (id === 'editor.open') {
        const path = WorkbenchAgentActions['editor.open'].input.parse(input.args).path
        if (
          path.split(/[\\/]/u).some((part) => part === '..' || !part) ||
          path.includes(':') ||
          hasWorkbenchAgentControlCharacters(path)
        )
          fail('FORBIDDEN', 'Use a path relative to the Workbench project.')
        const root = await realpath(lease.window.projectRoot)
        const target = await realpath(resolve(root, path)).catch(() => null)
        if (!target) fail('UNAVAILABLE', 'The file does not exist.')
        if (!isPathInsideRoot(root, target))
          fail('FORBIDDEN', 'The file is outside the Workbench project.')
      }
      signal.throwIfAborted()
      publish({ id: operationId, status: 'running' })
      dispatched = true
      const receipt = await this.send(
        lease,
        {
          kind: 'invoke',
          action: id,
          mode: input.mode,
          target: input.target,
          args: input.args,
          conversationId: lease.client.conversationId,
          view: input.view,
        },
        signal
      )
      const output = descriptor.output.safeParse(receipt.value)
      if (!output.success)
        throw new WorkbenchAgentFailure(
          agentError('INTERNAL', 'Invalid Workbench action receipt.', 'lookup'),
          'unknown'
        )
      if (id === 'editor.save' && 'saved' in output.data && output.data.saved && receipt.editorSave)
        lease.client.onEditorSave?.(receipt.editorSave)
      const hold = input.view?.holdMs ?? (input.view?.show || id.endsWith('.reveal') ? 1200 : 0)
      if (hold) await delay(hold, undefined, { signal }).catch(() => undefined)
      let value = receipt.value
      if (id === 'console.output' && 'lines' in output.data) {
        const lines = Array.isArray(output.data.lines)
          ? output.data.lines.map((line) =>
              stripVTControlCharacters(String(line).replace(OscSequence, ''))
            )
          : []
        value = {
          ...output.data,
          lines: lines.map((line) => line.slice(0, 2000)),
          truncated: output.data.truncated || lines.some((line) => line.length > 2000),
        }
      }
      return publish({ id: operationId, status: 'succeeded', effects: receipt.effects, value })
    } catch (error) {
      const details = error instanceof WorkbenchAgentFailure ? error.error : undefined
      const failure = lease.pause
        ? {
            ...this.pauseError(lease.pause),
            details: {
              ...details?.details,
              ...lease.pause,
            },
          }
        : deadline.aborted
          ? agentError('DEADLINE_EXCEEDED', 'Workbench operation timed out.', 'lookup')
          : signal.aborted
            ? agentError('CANCELLED', 'Workbench operation cancelled.', 'lookup')
            : (details ?? agentError('INTERNAL', 'Workbench action failed.', 'lookup'))
      return publish({
        id: operationId,
        status:
          failure.code === 'DENIED'
            ? 'denied'
            : failure.code === 'DEADLINE_EXCEEDED'
              ? 'timed_out'
              : signal.aborted
                ? 'cancelled'
                : 'failed',
        outcome:
          error instanceof WorkbenchAgentFailure
            ? error.outcome
            : dispatched && signal.aborted
              ? 'unknown'
              : 'none',
        effects: [],
        error: failure,
      })
    }
  }

  private owned(client: AgentClient): LeaseState {
    const lease = this.leases.get(client.id)
    if (!lease) fail('LEASE_EXPIRED', 'Call acquire to start Workbench control.')
    return lease
  }

  private requireActive(lease: LeaseState): void {
    if (lease.pause) throw new WorkbenchAgentFailure(this.pauseError(lease.pause))
    if (lease.finishedAt) fail('LEASE_EXPIRED', 'Workbench lease has ended.')
    if (this.options.window(lease.window.projectRoot)?.ownerId !== lease.window.ownerId) {
      this.closeLease(lease, 'control.revoked', 'WINDOW_CHANGED')
      fail('LEASE_EXPIRED', 'The Workbench project window has changed.')
    }
  }

  private activeLease(client: AgentClient): LeaseState {
    const lease = this.owned(client)
    this.requireActive(lease)
    if (!lease.ready) fail('BUSY', 'Workbench control is opening.')
    this.touch(lease)
    return lease
  }

  private pauseError(pause: AgentPause) {
    return agentError(
      'PAUSED',
      'The user pressed Esc and paused Workbench control.',
      'user_action',
      pause
    )
  }

  private touch(lease: LeaseState): void {
    clearTimeout(lease.timer)
    lease.timer = setTimeout(
      () => this.closeLease(lease, 'control.revoked', 'LEASE_TIMEOUT'),
      Math.min(IdleDuration, Math.max(0, lease.expiresAt - Date.now()))
    )
    lease.timer.unref()
  }

  private send(lease: LeaseState, command: RendererCommand, signal: AbortSignal) {
    signal.throwIfAborted()
    this.requireActive(lease)
    return this.options.send(
      lease.window,
      {
        ...command,
        token: randomUUID(),
        leaseId: lease.id,
        projectRoot: lease.window.projectRoot,
        ...(lease.client.scope === 'workspace' && { background: true }),
      },
      signal
    )
  }

  private closeLease(
    lease: LeaseState,
    kind: 'control.released' | 'control.revoked' | 'control.paused',
    reason: string
  ): void {
    if (lease.finishedAt) return
    lease.finishedAt = Date.now()
    const leases = lease.client.scope === 'workspace' ? this.workspace : this.active
    leases.delete(lease.window.ownerId)
    clearTimeout(lease.timer)
    lease.controller.abort(
      lease.pause ? this.pauseError(lease.pause) : agentError('CANCELLED', reason)
    )
    this.emit(
      lease,
      kind === 'control.paused' && lease.pause
        ? { kind, ...lease.pause }
        : { kind: kind === 'control.paused' ? 'control.revoked' : kind, reason }
    )
    if (lease.client.scope === 'workspace') {
      this.options.releaseWorkspace?.(lease.window, lease.id)
      return
    }
    this.options.control(
      lease.window,
      lease.pause
        ? {
            kind: 'paused',
            leaseId: lease.id,
            clientName: lease.client.name,
            resumeInChat: Boolean(lease.client.onPause),
          }
        : { kind: 'closed', leaseId: lease.id }
    )
  }

  private cursor(lease: LeaseState, sequence: number): string {
    return `${lease.id}:e:${sequence}`
  }

  private emit(lease: LeaseState, event: AgentEvent): void {
    lease.events.push({
      cursor: this.cursor(lease, ++lease.nextEvent),
      at: new Date().toISOString(),
      event,
    })
    if (lease.events.length > 256) lease.events.shift()
    for (const listener of lease.listeners) listener()
  }

  private async watch(client: AgentClient, input: AgentInput<'watch'>, signal: AbortSignal) {
    const lease = this.owned(client)
    const oldest = lease.nextEvent - lease.events.length
    const sequence = input.after
      ? offsetFromCursor(input.after, this.cursor(lease, 0).slice(0, -1))
      : oldest
    if (sequence < oldest || sequence > lease.nextEvent)
      throw new WorkbenchAgentFailure(
        agentError('CURSOR_EXPIRED', 'The Workbench event cursor expired.', 'refresh', lease.pause)
      )
    if (sequence === lease.nextEvent && (input.waitMs ?? 0) > 0) {
      await new Promise<void>((done) => {
        const finish = (): void => {
          clearTimeout(timer)
          lease.listeners.delete(finish)
          signal.removeEventListener('abort', finish)
          done()
        }
        const timer = setTimeout(finish, input.waitMs)
        lease.listeners.add(finish)
        signal.addEventListener('abort', finish, { once: true })
        if (signal.aborted) finish()
      })
    }
    signal.throwIfAborted()
    const index = sequence - (lease.nextEvent - lease.events.length)
    if (index < 0) fail('CURSOR_EXPIRED', 'The Workbench event cursor expired.', 'refresh')
    const events = lease.events.slice(index, index + (input.limit ?? 100))
    return { events, next: events.at(-1)?.cursor ?? this.cursor(lease, sequence) }
  }

  private prune(): void {
    const cutoff = Date.now() - ReceiptRetention
    for (const [id, lease] of this.leases) {
      if (lease.finishedAt && lease.finishedAt < cutoff) this.leases.delete(id)
    }
  }
}
