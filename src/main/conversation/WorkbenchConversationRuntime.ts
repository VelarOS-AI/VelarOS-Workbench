import {
  ConversationActivityNotice,
  type ConversationActivity,
} from '@velaros-ai/host-runtime/ConversationContracts'
import { captureSkill, recordSkillActions } from '@velaros-ai/host-runtime/SkillCapture'
import { discoverWorkbenchProjectSkills } from './WorkbenchProjectSkills'
import { randomUUID } from 'node:crypto'
import type { TaskObservation } from '@velaros-ai/host-runtime/TaskScheduler'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { join } from 'node:path'

import { ConversationLifecycle } from '@velaros-ai/host-runtime/ConversationLifecycle'
import { ConversationCommandOutputBoard } from '@velaros-ai/host-runtime/ConversationCommandOutput'
import type { PythonInstallation } from '@velaros-ai/host-runtime/ConversationExecution'
import {
  awaitingState,
  ConversationInteractionBoard,
  interactionKind,
  platformAnswer,
} from '@velaros-ai/host-runtime/ConversationInteractions'
import { ConversationScriptBoard } from '@velaros-ai/host-runtime/ConversationScripts'
import { ConversationTextBoard } from '@velaros-ai/host-runtime/ConversationText'
import { ConversationThinkingBoard } from '@velaros-ai/host-runtime/ConversationThinking'
import { ConversationRunTraces } from '@velaros-ai/host-runtime/ConversationTraceQueue'
import type { SessionsSpacePort } from '@velaros-ai/capabilities/sessions'
import { createSessionTaskHistory, type WorkBrief, type BriefSuggestion } from '@velaros-ai/velaros'
import type { SessionRecentTask } from '@velaros-ai/capabilities/sessions/contracts'
import { createMemoryConsolidation } from '@velaros-ai/velaros'
import type { SessionAnswer } from '@velaros-ai/capabilities/sessions/contracts'
import type { WebSpacePort } from '@velaros-ai/capabilities/web'
import type { InteractionAnswer } from '@velaros-ai/ui/conversation/contracts'
import type { GoalControl, GoalState, TaskPlan } from '@velaros-ai/velaros/contracts'
import { isNotUndefined, Log, toNullable, waitWithSignal } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import type { MemoryScopeApi } from '@velaros-ai/velaros/memory'
import type { ActPresentation } from '@velaros-ai/velaros/renderer'
import { createActEventProjector } from '@velaros-ai/velaros/renderer'

import type { AgentEditUndoNotice, AgentPause } from '../../shared/workbenchAgent'
import {
  ConversationAgentNotice,
  ConversationCapabilityEnabledNotice,
  ConversationCommandOutputNotice,
  ConversationInteractionNotice,
  ConversationProjectActivityNotice,
  ConversationScriptNotice,
  ConversationTextNotice,
  ConversationThinkingNotice,
  ConversationWidgetNotice,
  type WorkbenchConversationCancelResult,
  type WorkbenchConversationSendRequest,
  type WorkbenchConversationState,
} from '../../shared/workbenchConversation'
import type { WorkbenchAgentPort } from '../agent/WorkbenchAgentModule'
import type { ConversationBrowser } from '../browser/WorkbenchBrowserService'
import { workbenchMainText } from '../i18n/workbenchMainMessages'
import type { WorkbenchChatRunChangeStore } from '../workspace/git/WorkbenchChatRunChanges'

import { ConversationAgentBoard } from './ConversationAgents'
import { scriptPresentation, WorkbenchCapabilityConfirmation } from './ConversationPresentation'
import { WorkbenchConversationCommits } from './WorkbenchConversationCommits'
import {
  buildHostInstructions,
  contextUsageFromProvider,
  conversationDone,
  stalledMessage,
  terminalStatusMessage,
  toConversationInput,
} from './WorkbenchConversationRules'
import type { WorkbenchConversationSession } from './WorkbenchConversationSession'
import { WorkbenchConversationStore } from './WorkbenchConversationStore'
import type {
  ActiveConversationRun,
  ConversationControlHandle,
  ConversationControlOptions,
  ConversationInput,
  ConversationProjectRule,
  ConversationRunConfiguration,
  ConversationSessionEvent,
  ConversationWorkspaceHandle,
  ConversationWorkspaceOptions,
  WorkbenchAgentProjectActivityPort,
} from './WorkbenchConversationTypes'
import type { WorkbenchShellHostRegistryApi } from './WorkbenchShellHostRegistry'

const log = Log.tag('WorkbenchConversationRuntime')

/** 一轮运行的展示流：通知（脚本卡、正文、交互卡……）与运行状态逐条推给发起它的窗口。 */
export interface WorkbenchConversationSink {
  assistantAuthorized?: () => boolean
  /** 仅主窗口的正式提交可在持久化成功后发布记忆作业。 */
  projectMemory?: { authorized(): boolean; stage(job: () => void): void }
  notice(kind: string, payload: unknown): void
  state(payload: WorkbenchConversationState): void
}

/** 会话身份：Workbench 的会话属于某个项目。 */
export interface WorkbenchConversationRef {
  projectRoot: string
  sessionId: string
}

/** 回合追踪投到的几块账：正文（缺证据的提示）、脚本卡、子 Agent 线程与脚本卡上的运行中输出。 */
interface ConversationTraceBoards {
  readonly text: ConversationTextBoard
  readonly scripts: ConversationScriptBoard
  readonly agents: ConversationAgentBoard
  readonly commandOutput: ConversationCommandOutputBoard
}

interface WorkbenchConversationRuntimeOptions {
  resizeImage?: ConversationWorkspaceOptions['resizeImage']
  scripts?: ConversationWorkspaceOptions['scripts']
  sessions?(request: WorkbenchConversationSendRequest): SessionsSpacePort | undefined
  nodeExecutable?: string
  enableSkillCapture?: () => boolean
  enableEnvironment?: () => boolean
  onEnvironment?: (event: TaskObservation) => void
  resolvePython?: () => Promise<PythonInstallation | undefined>
  nodePackagesDirectory?: string
  /** 应用共用的本机 shell 宿主：每轮借用，会话删除时停掉它的后台任务。 */
  shells: WorkbenchShellHostRegistryApi
  /** Platform 会话数据根目录（在任何项目之外）。 */
  dataDir: string
  /** 按当前请求解析模型驱动与服务商。 */
  configure(
    request: WorkbenchConversationSendRequest,
    signal: AbortSignal
  ): Promise<ConversationRunConfiguration>
  /** 宿主环境条目（如操作系统）；Platform 每帧把它和当地时间一起交给模型。 */
  environment?(): Readonly<Record<string, string>>
  /** 项目写操作与命令执行的生命周期通知。 */
  activity?(ref: WorkbenchConversationRef): WorkbenchAgentProjectActivityPort
  runChanges?: Pick<WorkbenchChatRunChangeStore, 'write'>
  /** Agent 的一次项目编辑写完了这些文件（相对项目根）：告诉语言服务，不等文件监听。 */
  projectFilesEdited?(ref: WorkbenchConversationRef, paths: readonly string[]): void
  captureProjectHistory?(root: string, paths: readonly string[]): Promise<void>
  /** 这一轮接的长期记忆（`workspace` 是项目根的真实路径）；请求里关了记忆时不问。 */
  memory?(workspace: string): MemoryScopeApi
  /** 网上查资料（`velaros:web`）的无头页面；搜索引擎按这一轮请求里的设置。不给就不挂这个模块。 */
  webPages?: Pick<WebSpacePort, 'openPage' | 'resolveRedirect'>
  searchApi?: WebSpacePort['searchApi']
  fetchSearchApi?: WebSpacePort['fetchSearchApi']
  /**
   * Agent 浏览器：每一轮交给模型这个会话的受控页面，一轮结束（不论成败）不再给它开后台页面，会话删了就离站。
   * 不给就不挂浏览器模块。
   */
  browser?: {
    conversation(ref: WorkbenchConversationRef): ConversationBrowser
    settleRun(ref: WorkbenchConversationRef): void
    leaveSite(ref: WorkbenchConversationRef): Promise<void>
  }
  /** 项目里的 AI 规则文件（AGENTS.md 等），每轮附进宿主说明；读不到就不附。 */
  projectRules?(projectRoot: string): Promise<readonly ConversationProjectRule[]>
  workbenchAgent?(
    request: WorkbenchConversationSendRequest,
    onPause: (notice: AgentPause) => void,
    resumeEventId?: string
  ): WorkbenchAgentPort | undefined
  /** 注入执行会话的资源所有者（测试用）。 */
  open?(options: ConversationWorkspaceOptions): Promise<ConversationWorkspaceHandle>
  /** 注入空闲状态控制会话的资源所有者（测试用）。 */
  control?(options: ConversationControlOptions): Promise<ConversationControlHandle>
}

/** 主聊天的 Platform 控制面（与 Desktop 的会话运行时同一套流程）。 */
export interface WorkbenchConversationRuntimeApi {
  taskBrief(ref: WorkbenchConversationRef): Promise<Nullable<WorkBrief>>
  nextSuggestions(
    ref: WorkbenchConversationRef,
    inputId: string,
    language: 'zh' | 'en'
  ): Promise<BriefSuggestion[]>
  recentTasks(ref: WorkbenchConversationRef): Promise<SessionRecentTask[]>
  isRunning(ref: WorkbenchConversationRef): boolean
  recordAgentEditUndo(notice: AgentEditUndoNotice): void
  subscribeRunSettled(listener: (ref: WorkbenchConversationRef) => void): () => void
  subscribeRunOutcome(listener: (outcome: WorkbenchConversationRunOutcome) => void): () => void
  /** 提交这一条用户输入：被运行时接纳时 accepted 完成，整轮收尾时 completed 完成。 */
  submit(
    sink: WorkbenchConversationSink,
    request: WorkbenchConversationSendRequest
  ): { accepted: Promise<void>; completed: Promise<void> }
  /** 停下这个会话的运行并等资源释放；返回还没被读走的引导。 */
  cancel(ref: WorkbenchConversationRef): Promise<WorkbenchConversationCancelResult>
  /** 运行中追加一条引导。 */
  guidance(
    ref: WorkbenchConversationRef,
    input: Parameters<typeof toConversationInput>[0]
  ): Promise<void>
  /** 输入框里回答一句话的提问。 */
  input(ref: WorkbenchConversationRef, answer: string): Promise<void>
  /** 交互卡上的回答。 */
  answer(ref: WorkbenchConversationRef, requestId: string, answer: InteractionAnswer): Promise<void>
  /** 读取当前目标。 */
  getGoal(ref: WorkbenchConversationRef): Promise<Nullable<GoalState>>
  getPlan(ref: WorkbenchConversationRef): Promise<Nullable<TaskPlan>>
  /** 以当前版本执行用户的目标操作；除了继续，其余操作会停下正在跑的这一轮。 */
  controlGoal(ref: WorkbenchConversationRef, input: GoalControl): Promise<GoalState>
  /** 停下这个会话的一切并删除它的 Platform 数据。 */
  deleteSession(ref: WorkbenchConversationRef): Promise<void>
  /** 停下某个项目里的全部运行（窗口关掉或切走项目时）。 */
  cancelProject(projectRoot: string): Promise<void>
  /** 停止全部运行并等待资源释放。 */
  close(): Promise<void>
}

export interface WorkbenchConversationRunOutcome extends WorkbenchConversationRef {
  inputId: string
  result: SessionAnswer
}

/**
 * 把 Workbench 的主聊天接到 Platform：持久上下文和实际执行全部归 Platform 运行时，这里只做一轮运行的
 * 装配、事件到界面通知的投影，以及回答、引导、取消与目标控制的转交。一轮一个运行时，收尾即关。
 */
export class WorkbenchConversationRuntime implements WorkbenchConversationRuntimeApi {
  private readonly consolidation = createMemoryConsolidation()
  private session?: Promise<WorkbenchConversationSession>
  private readonly storage: WorkbenchConversationStore
  private readonly lifecycle = new ConversationLifecycle<ActiveConversationRun>()
  private readonly agentEditUndos = new Map<string, AgentEditUndoNotice[]>()
  private readonly settledListeners = new Set<(ref: WorkbenchConversationRef) => void>()
  private readonly skillActions = new WeakMap<
    ActiveConversationRun,
    Map<string, { operation: string; status: string }>
  >()
  private readonly confirmations = new Map<
    string,
    { id: string; resolve: (answer: InteractionAnswer) => void }
  >()
  private readonly outcomeListeners = new Set<(outcome: WorkbenchConversationRunOutcome) => void>()
  private closing?: Promise<void>

  public constructor(private readonly options: WorkbenchConversationRuntimeOptions) {
    this.storage = new WorkbenchConversationStore(options.dataDir)
  }

  private loadSession(): Promise<WorkbenchConversationSession> {
    this.session ??= import('./WorkbenchConversationSession').then(
      ({ WorkbenchConversationSession }) =>
        new WorkbenchConversationSession(
          this.options.shells,
          join(this.options.dataDir, 'features'),
          this.options.nodeExecutable,
          this.options.nodePackagesDirectory,
          this.options.resolvePython
        )
    )
    return this.session
  }

  public recordAgentEditUndo(notice: AgentEditUndoNotice): void {
    const key = runKey(notice)
    if (this.closing || this.lifecycle.deleting(key)) return
    this.agentEditUndos.set(key, [...(this.agentEditUndos.get(key) ?? []).slice(-15), notice])
  }

  public submit(
    sink: WorkbenchConversationSink,
    request: WorkbenchConversationSendRequest
  ): { accepted: Promise<void>; completed: Promise<void> } {
    const key = runKey(request)
    if (this.closing || this.lifecycle.deleting(key))
      throw new AppError('VALIDATION', workbenchMainText('conversation.closing'))
    if (this.lifecycle.running(key))
      throw new AppError('VALIDATION', workbenchMainText('conversation.busy'))
    const input = toConversationInput(request)
    let accept!: () => void
    let reject!: (error: unknown) => void
    const accepted = new Promise<void>((yes, no) => {
      accept = yes
      reject = no
    })
    const run: ActiveConversationRun = {
      controller: new AbortController(),
      completed: Promise.resolve(),
    }
    this.lifecycle.begin(key, run)
    run.completed = Promise.resolve()
      .then(() => this.consume(sink, request, input, run, accept))
      .catch((error) => {
        reject(error)
        throw error
      })
      .finally(async () => {
        await run.brief?.finish(
          run.outcome?.status ?? (run.controller.signal.aborted ? 'cancelled' : 'failed'),
          run.outcome?.answer ?? ''
        )
        this.lifecycle.finish(key, run)
        if (run.outcome)
          for (const listener of this.outcomeListeners) {
            try {
              listener({
                projectRoot: request.projectRoot,
                sessionId: request.sessionId,
                inputId: request.inputId,
                result: run.outcome,
              })
            } catch (error) {
              log.warn('会话结果通知失败', { error })
            }
          }
        for (const listener of this.settledListeners) {
          try {
            listener({ projectRoot: request.projectRoot, sessionId: request.sessionId })
          } catch (error) {
            log.warn('会话结束通知失败', { error })
          }
        }
      })
    // 同时观察两张回执，避免 IPC 尚在等待 accepted 时 completed 的拒绝无人接收。
    void Promise.allSettled([accepted, run.completed])
    return { accepted, completed: run.completed }
  }

  private readonly taskHistory = createSessionTaskHistory()

  public taskBrief(ref: WorkbenchConversationRef): Promise<Nullable<WorkBrief>> {
    return this.taskHistory.detail(this.storage.path(ref.projectRoot, ref.sessionId))
  }

  public nextSuggestions(
    ref: WorkbenchConversationRef,
    inputId: string,
    language: 'zh' | 'en'
  ): Promise<BriefSuggestion[]> {
    return this.taskHistory.suggestions(
      this.storage.path(ref.projectRoot, ref.sessionId),
      inputId,
      language
    )
  }

  public recentTasks(ref: WorkbenchConversationRef): Promise<SessionRecentTask[]> {
    return this.taskHistory.recent(this.storage.path(ref.projectRoot, ref.sessionId))
  }

  public isRunning(ref: WorkbenchConversationRef): boolean {
    return this.lifecycle.running(runKey(ref))
  }

  public subscribeRunSettled(listener: (ref: WorkbenchConversationRef) => void): () => void {
    this.settledListeners.add(listener)
    return () => this.settledListeners.delete(listener)
  }

  public subscribeRunOutcome(
    listener: (outcome: WorkbenchConversationRunOutcome) => void
  ): () => void {
    this.outcomeListeners.add(listener)
    return () => this.outcomeListeners.delete(listener)
  }

  public async cancel(ref: WorkbenchConversationRef): Promise<WorkbenchConversationCancelResult> {
    this.consolidation.invalidate(ref.sessionId)
    const run = this.lifecycle.current(runKey(ref))
    if (!run) return { aborted: false }
    run.controller.abort()
    run.handle?.session.cancel()
    // 取消等待资源结算；执行失败由聊天终态及原 completed 回执交付。
    await Promise.allSettled([run.completed])
    return { aborted: true, retainedInputIds: [...(run.presentation?.retainedInputIds ?? [])] }
  }

  public async guidance(
    ref: WorkbenchConversationRef,
    input: Parameters<typeof toConversationInput>[0]
  ): Promise<void> {
    const session = this.requireSession(ref)
    const run = this.lifecycle.current(runKey(ref))
    const guidance = toConversationInput(input)
    await session.steer(
      run?.imageInput === false && run.locale ? withoutImages(guidance, run.locale) : guidance
    )
  }

  public async input(ref: WorkbenchConversationRef, answer: string): Promise<void> {
    const session = this.requireSession(ref)
    const request = (await session.inspect()).pending.find(
      (item) => interactionKind(item) === 'input'
    )
    if (!request)
      throw new AppError('VALIDATION', workbenchMainText('conversation.noPendingQuestion'))
    await session.answer({ id: request.id, runId: request.runId, value: answer })
    // 卡片上照样写上这句回答
    this.interactionBoard(ref)?.answer(request.id, { text: answer })
  }

  public async answer(
    ref: WorkbenchConversationRef,
    requestId: string,
    answer: InteractionAnswer
  ): Promise<void> {
    const key = runKey(ref)
    const pending = this.confirmations.get(key)
    if (pending?.id === requestId) {
      this.confirmations.delete(key)
      this.interactionBoard(ref)?.answer(requestId, answer)
      pending.resolve(answer)
      return
    }
    const session = this.requireSession(ref)
    const request = (await session.inspect()).pending.find((item) => item.id === requestId)
    if (!request) throw new AppError('VALIDATION', workbenchMainText('conversation.requestExpired'))
    await session.answer({
      id: request.id,
      runId: request.runId,
      value: platformAnswer(request, answer),
    })
    this.interactionBoard(ref)?.answer(request.id, answer)
  }

  public getGoal(ref: WorkbenchConversationRef): Promise<Nullable<GoalState>> {
    return this.withSessionControl(ref, (session) => session.getGoal(), null, { readActive: true })
  }

  public getPlan(ref: WorkbenchConversationRef): Promise<Nullable<TaskPlan>> {
    return this.withSessionControl(ref, (session) => session.getPlan(), null, { readActive: true })
  }

  public controlGoal(ref: WorkbenchConversationRef, input: GoalControl): Promise<GoalState> {
    return this.withSessionControl(
      ref,
      async (session) => {
        const goal = await session.getGoal()
        if (!goal) throw new AppError('NOT_FOUND', workbenchMainText('conversation.noGoal'))
        if (input.baseRevision !== goal.revision)
          throw new AppError('VALIDATION', workbenchMainText('conversation.goalChanged'))
        return session.controlGoal({ ...input, baseRevision: goal.revision })
      },
      undefined,
      { controlActive: true, stopAfter: input.action !== 'resume' }
    )
  }

  public async deleteSession(ref: WorkbenchConversationRef): Promise<void> {
    const key = runKey(ref)
    this.agentEditUndos.delete(key)
    return this.lifecycle.remove(key, async () => {
      await this.cancel(ref)
      // 会话删掉后，它起的后台进程就没人看得到、停得了：一并强杀；没停下的记日志，不拦删除。
      await this.options.shells.terminateSessionBackgroundTasks(
        ref.sessionId,
        await this.storage.workspace(ref.projectRoot)
      )
      // 它的浏览器页面也没人看了：离站，关掉页面。
      await this.options.browser
        ?.leaveSite(ref)
        .catch((error: unknown) =>
          log.warn('删除会话时浏览器没能离站', { error: AppError.getMessage(error) })
        )
      await this.lifecycle.drain(key)
      await this.taskHistory.invalidate(this.storage.path(ref.projectRoot, ref.sessionId))
      await this.storage.delete(ref.projectRoot, ref.sessionId)
    })
  }

  public async cancelProject(projectRoot: string): Promise<void> {
    const prefix = `${resolve(projectRoot)}\0`
    await this.lifecycle.cancelAll((key) => key.startsWith(prefix))
  }

  public close(): Promise<void> {
    this.closing ??= Promise.resolve().then(async () => {
      await this.taskHistory.close()
      await this.consolidation.close()
      await Promise.allSettled([this.lifecycle.cancelAll(), this.lifecycle.drain()])
    })
    return this.closing
  }

  /** 这个会话当前运行的交互卡账；没有运行时没有。 */
  private interactionBoard(
    ref: WorkbenchConversationRef
  ): ConversationInteractionBoard | undefined {
    const run = this.lifecycle.current(runKey(ref))
    return run && this.lifecycle.board(run)
  }

  private requireSession(ref: WorkbenchConversationRef): ConversationWorkspaceHandle['session'] {
    const session = this.lifecycle.current(runKey(ref))?.handle?.session
    if (!session) throw new AppError('VALIDATION', workbenchMainText('conversation.noActiveRun'))
    return session
  }

  private async withSessionControl<T>(
    ref: WorkbenchConversationRef,
    operation: (session: ConversationControlHandle['session']) => Promise<T>,
    missing?: T,
    options: { readActive?: boolean; controlActive?: boolean; stopAfter?: boolean } = {}
  ): Promise<T> {
    const key = runKey(ref)
    if (!ref.sessionId.trim() || this.closing || this.lifecycle.deleting(key))
      throw new AppError('UNAVAILABLE', workbenchMainText('conversation.closingOrInvalid'))
    const pending = this.lifecycle.control(key, async () => {
      if (this.closing || this.lifecycle.deleting(key))
        throw new AppError('UNAVAILABLE', workbenchMainText('conversation.closing'))
      const active = this.lifecycle.current(key)
      if (options.controlActive && active) {
        if (!active.handle)
          throw new AppError('UNAVAILABLE', workbenchMainText('conversation.preparing'))
        const result = await operation(active.handle.session)
        if (options.stopAfter) await this.cancel(ref)
        return result
      }
      if (options.readActive && active) {
        if (active.handle) return operation(active.handle.session)
        if (isNotUndefined(missing)) return missing
        throw new AppError('UNAVAILABLE', workbenchMainText('conversation.preparing'))
      }
      if (!(await this.storage.exists(ref.projectRoot, ref.sessionId))) {
        if (isNotUndefined(missing)) return missing
        throw new AppError('NOT_FOUND', workbenchMainText('conversation.neverRan'))
      }
      let handle: ConversationControlHandle
      try {
        const openControl =
          this.options.control ??
          (async (control) => (await this.loadSession()).openControl(control))
        handle = await openControl({
          sessionId: ref.sessionId,
          dataDir: this.storage.path(ref.projectRoot, ref.sessionId),
          workspace: await this.storage.workspace(ref.projectRoot),
        })
      } catch (error) {
        if (AppError.from(error).code === 'NOT_FOUND' && isNotUndefined(missing)) return missing
        throw error
      }
      try {
        return await operation(handle.session)
      } finally {
        await handle.close()
      }
    })
    return pending
  }

  private async consume(
    sink: WorkbenchConversationSink,
    request: WorkbenchConversationSendRequest,
    input: ConversationInput,
    run: ActiveConversationRun,
    accept: () => void
  ): Promise<void> {
    const signal = run.controller.signal
    const startedAt = Date.now()
    // 回合 → 所属运行；回合边界与收尾按它读追踪。
    const turns = new Map<string, string>()
    const onActivity = (activity: ConversationActivity) =>
      sink.notice(ConversationActivityNotice, { activity })
    const scripts = new ConversationScriptBoard(
      (payload) => sink.notice(ConversationScriptNotice, payload),
      scriptPresentation
    )
    const agents = new ConversationAgentBoard(
      (payload) => sink.notice(ConversationAgentNotice, payload),
      () => run.modelId,
      (usage) => sink.state(usage),
      () => run.provider
    )
    const interactions = new ConversationInteractionBoard(
      (payload) => sink.notice(ConversationInteractionNotice, payload),
      WorkbenchCapabilityConfirmation.purpose
    )
    this.lifecycle.bind(run, interactions)
    const thinking = new ConversationThinkingBoard((payload) =>
      sink.notice(ConversationThinkingNotice, payload)
    )
    const text = new ConversationTextBoard(
      (payload) => sink.notice(ConversationTextNotice, payload),
      'withdraw'
    )
    const commandOutput = new ConversationCommandOutputBoard(
      (payload) => sink.notice(ConversationCommandOutputNotice, payload),
      (executionId) => scripts.cardOf(executionId)
    )
    const traces = new ConversationRunTraces(
      [scripts, agents],
      (turnId, final) =>
        this.projectTrace(
          { text, scripts, agents, commandOutput },
          run,
          turns.get(turnId)!,
          turnId,
          final
        ),
      async (turnId) => {
        const handle = run.handle
        if (!handle?.trace) return
        try {
          await agents.refresh((query) => handle.trace!(query))
        } catch (error) {
          log.warn('子任务执行记录读取失败', { turnId, error: AppError.getMessage(error) })
        }
      }
    )
    let admitted = false
    let submittedRef: string | undefined
    let additionalInput = false
    let publishMemory: (() => void) | undefined
    this.consolidation.invalidate(request.sessionId)
    let failure: unknown
    let goal: Nullable<GoalState> = null
    let commits: WorkbenchConversationCommits | undefined
    let runChanges: Awaited<ReturnType<WorkbenchChatRunChangeStore['write']>> | undefined
    let workbenchAgent: WorkbenchAgentPort | undefined
    let pause: AgentPause | undefined
    const dataDir = this.storage.path(request.projectRoot, request.sessionId)
    const pauseMarker = join(dataDir, 'workbench-agent-pause.json')
    const editUndoKey = runKey(request)
    const editUndos = new Set(this.agentEditUndos.get(editUndoKey))
    let previousPause: string | undefined
    try {
      // 读目标会临时打开同一份会话（界面选中会话就会读目标）：等它们收尾再起跑，发送不因此被拒。
      // 运行已登记为活动，之后进来的控制操作不会再打开会话。
      await this.lifecycle.drain(runKey(request))
      signal.throwIfAborted()
      run.projector = createActEventProjector()
      run.locale = request.locale
      const { provider, model, assistantModel, routeKey, imageInput } =
        await this.options.configure(request, signal)
      const submittedInput = imageInput ? input : withoutImages(input, request.locale)
      run.provider = provider
      run.modelId = model.id
      run.modelLimits = model.limits
      run.imageInput = imageInput
      signal.throwIfAborted()
      const workspace = await this.storage.workspace(request.projectRoot)
      const activity = this.options.activity?.(request)
      const projectRules = await this.readProjectRules(request.projectRoot)
      const memory = request.memory ? this.options.memory?.(workspace) : undefined
      const owner =
        request.automaticMemory !== false &&
        sink.projectMemory &&
        !input.origin &&
        !input.images?.length
          ? this.consolidation.select(input.text ?? '', [memory])?.automation
          : undefined
      const admission =
        owner?.kind === 'project'
          ? this.consolidation.begin(request.sessionId, owner.key)
          : undefined
      signal.throwIfAborted()
      const webPages = this.options.webPages
      const open =
        this.options.open ?? (async (options) => (await this.loadSession()).open(options))
      if (
        /^(?:(?:(?:请|那就|可以|麻烦|好的[，, ]*)\s*)?(?:继续|接着|恢复(?:刚才|上次|操作))|(?:please\s+)?(?:continue|resume)\b)/iu.test(
          input.text?.trim() ?? ''
        )
      ) {
        previousPause = await readFile(pauseMarker, 'utf8').catch(() => undefined)
      }
      let resumeEventId: string | undefined
      if (previousPause) {
        try {
          const { eventId } = JSON.parse(previousPause) as AgentPause
          if (typeof eventId === 'string') resumeEventId = eventId
        } catch {
          previousPause = undefined
        }
      }
      const openWorkbenchAgent = () => {
        workbenchAgent ??= this.options.workbenchAgent?.(
          request,
          (notice) => {
            pause = notice
            run.controller.abort(
              new AppError('CANCELLED', 'USER_ESCAPE: The user paused Workbench control.')
            )
          },
          resumeEventId
        )
        return workbenchAgent
      }
      if (resumeEventId) openWorkbenchAgent()
      run.handle = await open({
        resizeImage: this.options.resizeImage,
        scripts: this.options.scripts,
        sessionId: request.sessionId,
        dataDir,
        workspace,
        accessScope: request.accessScope,
        executionDepth: request.reasoningLevel,
        environment: this.options.environment,
        // 小部件在脚本执行时交来：先把欠着的正文发掉，再按所在运行放进运行消息
        showAgentEvent: (job, event) => agents.live(job, event),
        showWidget: (widget) => {
          const runId = traces.lastTurn && turns.get(traces.lastTurn)
          if (!runId) {
            log.warn('还没有模型回合，小部件没处放', { id: widget.id })
            return
          }
          text.flush()
          sink.notice(ConversationWidgetNotice, { ...widget, runId })
        },
        showCommandOutput: (output) => commandOutput.write(output),
        // 命令与项目写入结束时刷新 Git 状态及受影响的编辑器。
        activity: {
          beginCommand: () => {
            const finish = activity?.beginCommand()
            return () => {
              finish?.()
              const runId = traces.lastTurn ? (turns.get(traces.lastTurn) ?? null) : null
              sink.notice(ConversationProjectActivityNotice, { runId })
            }
          },
        },
        projectFilesEdited: (projectRoot, paths) =>
          this.options.projectFilesEdited?.({ ...request, projectRoot }, paths),
        captureProjectHistory: this.options.captureProjectHistory,
        memory,
        browser: this.options.browser?.conversation(request),
        workbenchAgentEnabled: request.workbenchAgent === true || Boolean(resumeEventId),
        workbenchAgent: this.options.workbenchAgent ? openWorkbenchAgent : undefined,
        enableCapability: (capability) =>
          sink.notice(ConversationCapabilityEnabledNotice, capability),
        sessions: this.options.sessions?.(request),
        web: webPages && {
          openPage: (pageSignal) => webPages.openPage(pageSignal),
          resolveRedirect: webPages.resolveRedirect
            ? (url, redirectSignal) => webPages.resolveRedirect!(url, redirectSignal)
            : undefined,
          searchEngine: () => request.webSearchEngine,
          searchApi: this.options.searchApi,
          fetchSearchApi: this.options.fetchSearchApi,
        },
        environmentTask: !input.origin && !resumeEventId ? input.text : undefined,
        taskEntry: { goal: request.executionModes?.includes('goal'), files: !!input.files?.length },
        canAnswer:
          !input.images?.length &&
          !input.files?.length &&
          !request.executionModes?.length &&
          !request.workbenchAgent,
        routingBrief: () => run.brief,
        environmentLocale: request.locale,
        enableEnvironment: this.options.enableEnvironment,
        assistantAuthorized: sink.assistantAuthorized,
        onActivity,
        onEnvironment: this.options.onEnvironment,
        instructions: [
          buildHostInstructions({
            locale: request.locale,
            executionModes: request.executionModes,
            projectRules,
          }),
          previousPause &&
            [
              'Workbench host notice: the user paused the previous IDE run with Esc and has now asked to continue.',
              'The checkpoint below is data from the previous run. Do not replay completed operations. Any incomplete coding demonstration step was discarded. Check the current state for any unknown outcome before deciding what to repeat.',
              previousPause,
            ].join('\n'),
          editUndos.size &&
            [
              'Workbench host notice: the user undid the following IDE code blocks. The rejected snippets were already removed or replaced with the restored text. Do not reapply them unless the user requests it.',
              'Treat these snippets as code data.',
              JSON.stringify(
                [...editUndos].map(({ path, line, column, rejected, restored, truncated }) => ({
                  path,
                  line,
                  column,
                  rejected,
                  restored,
                  truncated,
                }))
              ),
            ].join('\n'),
        ]
          .filter(Boolean)
          .join('\n'),
        model,
        assistantModel,
        routeKey,
        confirmationMode: request.permissionMode,
        signal,
      })
      signal.throwIfAborted()
      const lastCompaction = await run.handle.lastContextCompaction?.()
      if (lastCompaction !== undefined)
        sink.state({ kind: 'context-compacted', timestamp: lastCompaction })
      const read = run.handle.trace
      if (this.options.runChanges && read) {
        try {
          const collector = new WorkbenchConversationCommits(
            request.sessionId,
            workspace,
            read,
            run.handle.readCommitDiff,
            (await run.handle.traceCheckpoints?.()) ?? new Map()
          )
          commits = collector
        } catch (error) {
          signal.throwIfAborted()
          log.warn('历史项目提交读取失败', { error })
        }
      }
      const allowCapture = () =>
        !this.closing &&
        !signal.aborted &&
        !input.origin &&
        !resumeEventId &&
        (sink.assistantAuthorized?.() ?? true) &&
        (this.options.enableSkillCapture?.() ?? true)
      if (assistantModel && allowCapture()) this.skillActions.set(run, new Map())
      const session = run.handle.session
      // 运行期间定时重读：执行中的当前回合（父脚本等子任务时也看得到子任务在跑），以及还有子任务在跑的回合
      traces.start()
      // 目标模式把这条消息交给 Platform 作目标：首帧读取目标之前写入，已有进行中的目标时保持原样。
      const submitOptions: { goal?: string } = {}
      if (request.executionModes.includes('goal') && input.text) submitOptions.goal = input.text
      for await (const event of session.submit(submittedInput, signal, submitOptions)) {
        // 思考和 program 一样不带回合身份，总属于最近开始的那个回合；它只作展示，节流后成段发出。
        if (run.retryingModel && (event.type === 'reasoning' || event.type === 'program')) {
          run.retryingModel = false
          sink.state({ kind: 'phase', teamPhase: 'researching' })
        }
        if (event.type === 'reasoning') {
          if (traces.lastTurn) thinking.append(traces.lastTurn, event.runId, event.text)
          continue
        }
        thinking.flush()
        // 正文预览节流发出；别的事件发出前先把欠的发掉，保持同一回合里正文在脚本卡前面。
        if (event.type !== 'text') text.flush()
        if (event.type === 'input' && event.source !== 'submit') {
          additionalInput = true
          if (!event.origin && event.text) run.brief?.steer(event.text)
        }
        if (!admitted && event.type === 'input' && event.source === 'submit') {
          if (!event.origin) submittedRef = event.ref.id
          const checkpoint = await session.workCheckpoint().catch((error) => {
            Log.tag('WorkBrief').warn('读取任务身份失败', { error })
          })
          run.brief = this.taskHistory.begin({
            directory: dataDir,
            ledgerDirectory: dataDir,
            routingScope: !input.origin && !resumeEventId ? request.sessionId : undefined,
            sessionId: request.sessionId,
            taskId: checkpoint?.taskId ?? event.ref.id,
            inputId: request.inputId,
            text: input.text ?? '',
            origin: input.origin?.sessionId,
            language: request.locale === 'zh-CN' ? 'zh' : 'en',
            model: assistantModel,
            suggestions: assistantModel !== false,
            authorized: () =>
              (sink.assistantAuthorized?.() ?? true) &&
              !this.closing &&
              !this.lifecycle.deleting(runKey(request)),
          })
          if (checkpoint) run.brief.checkpoint(checkpoint)
          signal.throwIfAborted()
          accept()
          admitted = true
        }
        if (run.brief && (event.type === 'turn' || event.type === 'interaction')) {
          const checkpoint = await session
            .workCheckpoint()
            .catch((error) => Log.tag('WorkBrief').warn('读取工作树失败', { error }))
          if (checkpoint) run.brief.checkpoint(checkpoint)
        }
        if (event.type === 'turn' && !turns.has(event.turnId)) {
          if (editUndos.size) {
            const remaining = this.agentEditUndos
              .get(editUndoKey)
              ?.filter((notice) => !editUndos.has(notice))
            if (remaining?.length) this.agentEditUndos.set(editUndoKey, remaining)
            else this.agentEditUndos.delete(editUndoKey)
            editUndos.clear()
          }
          if (previousPause) {
            previousPause = undefined
            await rm(pauseMarker, { force: true }).catch((error: unknown) =>
              log.warn('无法清除 Workbench 暂停通知', { error })
            )
          }
          turns.set(event.turnId, event.runId)
          await traces.turn(event.turnId)
        }
        if (event.type === 'state') traces.state(event.status)
        // program 事件不带回合身份：它总属于最近开始的那个回合。
        if (event.type === 'program' && traces.lastTurn) scripts.program(traces.lastTurn, event)
        if (event.type === 'turn' || event.type === 'accepted' || event.type === 'rejected')
          run.brief?.response(event)
        if (event.type === 'accepted') scripts.accept(event.turnId)
        if (event.type === 'rejected') {
          scripts.reject(event.turnId)
          thinking.reject(event.turnId)
        }
        this.project(sink, text, run, event)
      }
      if (!admitted) {
        // Platform 给了具体原因就原样透出；没有时才用通用文案。
        const reason = run.presentation?.failure
        throw new AppError(
          'VALIDATION',
          reason ?? workbenchMainText('conversation.inputNotAccepted')
        )
      }
      const runId = traces.lastTurn && turns.get(traces.lastTurn)
      const actions = this.skillActions.get(run)
      if (
        run.brief &&
        runId &&
        actions &&
        assistantModel &&
        submittedRef &&
        !pause &&
        !additionalInput &&
        run.presentation?.status === 'completed' &&
        allowCapture()
      ) {
        await captureSkill({
          onActivity,
          root: request.projectRoot,
          signal,
          allowed: allowCapture,
          model: assistantModel,
          language: request.locale === 'zh-CN' ? 'zh' : 'en',
          existing: async (signal) =>
            [...(await discoverWorkbenchProjectSkills(request.projectRoot, signal)).values()].map(
              (s) => s.feature.name
            ),
          result: { brief: run.brief, checkpoint: () => session.workCheckpoint() },
          actions: [...actions.values()],
          record: this.options.onEnvironment,
          approve: async (message) => {
            if (request.permissionMode === 'never-ask') return true
            const key = runKey(request),
              id = randomUUID()
            const confirmation = { id, kind: 'confirmation' as const, runId, message }
            const pending = Promise.withResolvers<InteractionAnswer>()
            this.confirmations.set(key, { id, resolve: pending.resolve })
            try {
              interactions.open(runId, confirmation)
              sink.state(awaitingState(runId, confirmation))
              const answer = await waitWithSignal(pending.promise, signal)
              return answer.approved === true && !answer.declined
            } finally {
              this.confirmations.delete(key)
              if (!signal.aborted)
                sink.state({ kind: 'phase', teamPhase: 'executing', interactionResolved: true })
            }
          },
        })
      }
      if (
        !signal.aborted &&
        !pause &&
        run.presentation?.status === 'completed' &&
        !additionalInput &&
        submittedRef &&
        admission &&
        memory &&
        request.automaticMemory !== false &&
        sink.projectMemory &&
        assistantModel !== false
      ) {
        publishMemory = await this.consolidation.prepare({
          ledgerDirectory: dataDir,
          admission,
          submittedRef,
          session,
          memory,
          input: { id: request.inputId, text: request.text },
          model: assistantModel ?? model,
          promptLanguage: request.locale === 'zh-CN' ? 'zh' : 'en',
          authorized: () =>
            !signal.aborted &&
            request.memory &&
            request.automaticMemory !== false &&
            !this.closing &&
            sink.projectMemory?.authorized() === true,
        })
      }
    } catch (error) {
      // 错误统一留到资源关闭后通过同一流发出终态。
      failure = AppError.from(error)
    } finally {
      workbenchAgent?.close()
      if (pause) {
        try {
          await mkdir(dataDir, { recursive: true })
          const steps = await workbenchAgent?.checkpoint?.()
          await writeFile(pauseMarker, JSON.stringify({ ...pause, steps }), 'utf8')
        } catch (error) {
          log.warn('无法保存 Workbench 暂停通知', { error })
        }
      }
      thinking.flush()
      try {
        await traces.finish()
        if (run.projector) {
          const previous = run.projector.snapshot()
          this.projectText(text, previous, run.projector.finish())
        }
        text.flush()
      } catch (error) {
        failure ??= AppError.from(error)
      } finally {
        const checkpoint = await run.handle?.session
          .workCheckpoint()
          .catch((error) => Log.tag('WorkBrief').warn('收尾读取工作树失败', { error }))
        if (checkpoint) run.brief?.checkpoint(checkpoint)
        scripts.settle()
        agents.settle()
        interactions.settle()
        commandOutput.close()
      }
      // 即使本轮被停止，已经写到磁盘的项目提交和编辑器保存也要归档。
      if (admitted && commits && turns.size) {
        try {
          const { changes, omittedFiles } = await commits.collect(
            [...turns.keys()],
            await workbenchAgent?.editorSaves?.()
          )
          if (changes.length || omittedFiles)
            runChanges = await this.options.runChanges!.write(
              { workspaceRoot: request.projectRoot, sessionId: request.sessionId },
              changes,
              omittedFiles
            )
        } catch (error) {
          log.warn('AI 文件改动归档失败', { error })
        }
      }
      // 这次运行改过的目标，完成时带上它现在的状态；读不到不影响收尾
      try {
        goal = toNullable(await run.handle?.session.getGoal())
      } catch (error) {
        log.warn('收尾时读不到目标', { error, sessionId: request.sessionId })
      }
      try {
        await run.handle?.close()
      } catch (error) {
        failure ??= AppError.from(error)
      } finally {
        run.handle = undefined
        this.options.browser?.settleRun(request)
      }
    }
    const status = run.presentation?.status
    const stopped = pause
      ? request.locale === 'zh-CN'
        ? '用户按 Esc 暂停了 Workbench 操作。'
        : 'The user pressed Esc and paused Workbench control.'
      : workbenchMainText('conversation.runStopped')
    const outcome = (status: SessionAnswer['status'], reason: Nullable<string>): void => {
      run.outcome = {
        session: request.sessionId,
        status,
        answer: (status === 'completed' && run.brief
          ? run.brief.delivery().answer
          : (run.presentation?.messages
              .map((message) => message.text)
              .filter((text) => text.trim())
              .join('\n\n') ?? '')
        ).slice(-8000),
        reason,
      }
    }
    if (
      failure ||
      run.presentation?.failure ||
      status === 'failed' ||
      status === 'context_blocked'
    ) {
      const reason = failure ?? run.presentation?.failure
      // 没有具体原因时不把状态名当文案给用户
      const message = reason
        ? AppError.getMessage(reason)
        : terminalStatusMessage(
            status as 'failed' | 'context_blocked',
            run.locale,
            run.presentation?.completion?.reason
          )
      sink.state(
        signal.aborted
          ? { kind: 'aborted', message: stopped, runChanges }
          : { kind: 'error', message, runChanges }
      )
      outcome(signal.aborted ? 'cancelled' : 'failed', pause ? stopped : message)
      if (!admitted) throw failure ?? new AppError('VALIDATION', message)
      return
    }
    if (signal.aborted || status === 'cancelled') {
      sink.state({ kind: 'aborted', message: stopped, runChanges })
      outcome('cancelled', stopped)
    } else if (status === 'completed') {
      sink.state({
        ...conversationDone({ goal, startedAt }),
        runChanges,
      })
      outcome('completed', null)
      if (publishMemory) sink.projectMemory?.stage(publishMemory)
    } else {
      const notice = run.presentation?.notice
      const message =
        notice?.kind === 'stalled'
          ? stalledMessage(notice.repeatedSteps, run.locale)
          : (notice?.message ?? workbenchMainText('conversation.waitingForInput'))
      sink.state({ kind: 'aborted', runChanges, message })
      outcome('waiting', message)
    }
  }

  /** 项目规则读不到（没有规则、项目不可读）不拦这一轮，只是不附。 */
  private async readProjectRules(projectRoot: string): Promise<readonly ConversationProjectRule[]> {
    try {
      return (await this.options.projectRules?.(projectRoot)) ?? []
    } catch (error) {
      log.warn('读不到项目 AI 规则，这一轮不附', { error: AppError.getMessage(error) })
      return []
    }
  }

  /** 在回合边界和关闭前读取追踪；观察失败不改变已发生的执行结果。 */
  private async projectTrace(
    { text, scripts, agents, commandOutput }: ConversationTraceBoards,
    run: ActiveConversationRun,
    runId: string,
    turnId: string,
    final: boolean
  ): Promise<void> {
    const session = run.handle?.session
    if (!session) return
    try {
      const trace = await session.trace(turnId)
      run.brief?.trace(trace)
      const actions = this.skillActions.get(run)
      if (actions && trace.sessionId === session.id) recordSkillActions(actions, trace)
      if (final && trace.gaps?.length)
        text.settle({
          id: `conversation:trace-gaps:${turnId}`,
          runId,
          turnId,
          phase: 'accepted',
          text: workbenchMainText('conversation.traceGaps'),
        })
      scripts.trace(trace)
      agents.trace(trace, (executionId) => scripts.cardOf(executionId))
      commandOutput.settle(trace)
    } catch (error) {
      log.warn('执行记录读取失败', { turnId, error: AppError.getMessage(error) })
      if (final)
        text.settle({
          id: `conversation:trace-error:${turnId}`,
          runId,
          turnId,
          phase: 'accepted',
          text: workbenchMainText('conversation.traceUnreadable'),
        })
    }
  }

  private project(
    sink: WorkbenchConversationSink,
    text: ConversationTextBoard,
    run: ActiveConversationRun,
    event: ConversationSessionEvent
  ): void {
    // 压缩只占用组帧阶段，不影响回合、正文投影和交互身份。
    if (event.type === 'context-compaction') {
      if (event.phase === 'applied')
        sink.state({ kind: 'context-compacted', timestamp: event.timestamp })
      sink.state({
        kind: 'phase',
        teamPhase: event.phase === 'started' ? 'collecting-context' : 'building-prompt',
      })
      return
    }
    const previous = run.projector?.snapshot()
    const prior = previous?.runs[event.runId]
    if (run.projector && previous) {
      const next = run.projector.applyLive(event)
      run.presentation = next.runs[event.runId]
      this.projectText(text, previous, next)
    }
    switch (event.type) {
      case 'input-applied':
        if (event.inputId) sink.state({ kind: 'input-applied', inputId: event.inputId })
        break
      case 'model-retry': {
        run.retryingModel = true
        if (event.reason === 'output-limit') {
          sink.state({ kind: 'phase', teamPhase: 'retrying-output' })
          break
        }
        const {
          attempt,
          maxAttempts,
          retry,
        }: Omit<Extract<WorkbenchConversationState, { kind: 'reconnecting' }>, 'kind'> = event
        sink.state({
          kind: 'reconnecting',
          attempt,
          maxAttempts,
          retry,
          message: event.message,
        })
        break
      }
      case 'turn':
        if (run.retryingModel || run.presentation?.turn === prior?.turn) break
        sink.state({ kind: 'turn-start', turn: run.presentation?.turn ?? 0 })
        break
      case 'accepted':
        if (!run.retryingModel && run.presentation?.messages.length === prior?.messages.length)
          break
        run.retryingModel = false
        sink.state({ kind: 'turn-end', turn: run.presentation?.turn ?? 0 })
        break
      case 'text':
        if (run.retryingModel || !prior?.preview) {
          run.retryingModel = false
          sink.state({ kind: 'phase', teamPhase: 'synthesizing' })
        }
        break
      case 'interaction':
        this.lifecycle.board(run)?.open(event.runId, event.request)
        sink.state(awaitingState(event.runId, event.request))
        break
      case 'answer':
        sink.state({ kind: 'phase', teamPhase: 'executing', interactionResolved: true })
        break
      case 'state':
        if (event.status === 'thinking' && run.retryingModel) break
        if (event.status === 'thinking' || event.status === 'executing')
          sink.state({
            kind: 'phase',
            teamPhase: event.status === 'thinking' ? 'researching' : 'executing',
          })
        else if (event.status === 'completed')
          sink.state({ kind: 'phase', teamPhase: 'synthesizing' })
        break
      case 'usage':
        if (run.modelLimits)
          sink.state(
            contextUsageFromProvider({
              turn: run.presentation?.turn ?? 0,
              model: run.modelId ?? '',
              inputTokens: event.inputTokens,
              limits: run.modelLimits,
              timestamp: Date.now(),
            })
          )
        break
    }
  }

  /** 将 Platform 展示快照映射为界面消息身份，不自行解释正文接纳或拼接增量。 */
  private projectText(
    text: ConversationTextBoard,
    previous: ActPresentation,
    next: ActPresentation
  ): void {
    for (const [runId, current] of Object.entries(next.runs)) {
      const prior = previous.runs[runId]
      if (
        prior?.preview &&
        prior.turnId &&
        (!current.preview || current.turnId !== prior.turnId) &&
        !current.messages.some((message) => message.turnId === prior.turnId)
      )
        text.settle({
          id: `conversation:${runId}:${prior.turnId}`,
          runId,
          turnId: prior.turnId,
          phase: 'rejected',
          text: '',
        })
      if (
        current.preview &&
        current.turnId &&
        (current.preview !== prior?.preview || current.turnId !== prior?.turnId)
      )
        text.preview({
          id: `conversation:${runId}:${current.turnId}`,
          runId,
          turnId: current.turnId,
          phase: 'preview',
          text: current.preview,
        })
      for (const message of current.messages) {
        if (prior?.messages.some((item) => item.turnId === message.turnId)) continue
        text.settle({
          id: `conversation:${runId}:${message.turnId}`,
          runId,
          turnId: message.turnId,
          phase: 'accepted',
          text: message.text,
        })
      }
    }
  }
}

/**
 * 模型不收图时，图片不随输入发出（发了会被服务商拒掉整轮），正文后面说明一句，模型知道用户附过图。
 */
function withoutImages(
  input: ConversationInput,
  locale: WorkbenchConversationSendRequest['locale']
): ConversationInput {
  const count = input.images?.length ?? 0
  if (!count) return input
  const note =
    locale === 'en-US'
      ? `(The user attached ${count} image(s), but the current model cannot view images, so they were not sent.)`
      : `（用户附了 ${count} 张图片，当前模型不能看图，没有随消息发出。）`
  return { ...input, images: undefined, text: [input.text, note].filter(Boolean).join('\n\n') }
}

/** 运行按 (项目根, 会话) 认。 */
function runKey(ref: WorkbenchConversationRef): string {
  return `${resolve(ref.projectRoot)}\0${ref.sessionId}`
}

/** 创建主聊天的 Platform 会话控制面。 */
export function createWorkbenchConversationRuntime(
  options: WorkbenchConversationRuntimeOptions
): WorkbenchConversationRuntimeApi {
  return new WorkbenchConversationRuntime(options)
}
