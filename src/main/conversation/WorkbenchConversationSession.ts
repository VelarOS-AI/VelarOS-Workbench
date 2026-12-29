import { installedCommand } from '@velaros-ai/host-runtime/EnvironmentManager'
import { TaskScheduler } from '@velaros-ai/host-runtime/TaskScheduler'
import { discoverWorkbenchProjectSkills } from './WorkbenchProjectSkills'
import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'

import {
  conversationExecution,
  type PythonInstallation,
} from '@velaros-ai/host-runtime/ConversationExecution'
import { LoginConfirmation } from '@velaros-ai/host-runtime/ConversationInteractions'
import {
  type BrowserOperationContext,
  browserOperations,
  cdpOperations,
  createBrowserLoginGate,
  devtoolsOperations,
} from '@velaros-ai/capabilities/browser'
import {
  VelarBrowserModule,
  VelarCdpModule,
  VelarDevtoolsModule,
} from '@velaros-ai/capabilities/browser/contracts'
import { imageOverview } from '@velaros-ai/capabilities/images/local'
import { sessionsOperations } from '@velaros-ai/capabilities/sessions'
import { VelarSessionsModule } from '@velaros-ai/capabilities/sessions/contracts'
import { webOperations } from '@velaros-ai/capabilities/web'
import { VelarWebModule } from '@velaros-ai/capabilities/web/contracts'
import type { RuntimeMetric, VelarosRuntime, VelarosSession } from '@velaros-ai/velaros'
import { createCapabilityModule, createRuntime, openSessionControl } from '@velaros-ai/velaros'
import { localContextStorage } from '@velaros-ai/velaros/context/node'
import {
  isArray,
  isBoolean,
  isNonBlankString,
  isPlainObject,
  isTrue,
  Log,
} from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import type {
  ApprovalDecision,
  OperationContext,
  PreparedInvocation,
  ToolConfirmationDecisionOptions,
} from '@velaros-ai/velaros/kernel'
import { resolveNodeRuntimeBinding } from '@velaros-ai/velaros/node'

import {
  agentError,
  WorkbenchAgentActions,
  WorkbenchAgentFailure,
} from '../../shared/workbenchAgent'
import { DefaultWorkbenchAccessScope } from '../../shared/workbenchConversation'
import type { AuthorizeWorkbenchActions } from '../agent/WorkbenchAgentHost'
import {
  createWorkbenchAgentModule,
  WorkbenchAgentModuleId,
  WorkbenchWorkspaceModuleId,
  type WorkbenchAgentPort,
} from '../agent/WorkbenchAgentModule'
import { workbenchMainText } from '../i18n/workbenchMainMessages'
import { isRelativePathInsideRoot } from '../workspace/PathContainmentHelper'

import { WorkbenchCapabilityConfirmation } from './ConversationPresentation'
import { createWorkbenchConsoleModule } from './WorkbenchConsoleModule'
import {
  bindWorkbenchConversationExecution,
  migrateWorkbenchModuleBinding,
  readWorkbenchConversationExecution,
  WorkbenchConversationContextFileName,
} from './WorkbenchConversationBinding'
import { createWorkbenchConversationProject } from './WorkbenchConversationProject'
import { workbenchProjectWorkflow } from './WorkbenchConversationRules'

import {
  createWorkbenchFeatureLibrary,
  createWorkbenchFeatureModule,
} from './WorkbenchFeatureLibrary'
import type {
  ConversationControlHandle,
  ConversationControlOptions,
  ConversationWorkspaceHandle,
  ConversationWorkspaceOptions,
  WorkbenchAgentProjectActivityPort,
} from './WorkbenchConversationTypes'
import {
  resolveWorkbenchNodeEnvironment,
  resolveWorkbenchNodeExecutable,
} from './WorkbenchNodeRuntime'
import type { WorkbenchShellHostRegistryApi } from './WorkbenchShellHostRegistry'

/** 项目能力的写入由 Kernel 效果闸记录；标准 Node 进程由宿主单独记录。 */
const ProjectWritingModules: readonly string[] = ['velaros:project']
const ProjectCommitOperation = 'velaros:project.commit'

// 与 Desktop 共用不限累计用量的公开合同；模型窗口、取消和子任务期限仍独立生效。
const ModelUsageBudget = Object.freeze({
  modelCalls: Number.MAX_SAFE_INTEGER,
  modelTokens: Number.MAX_SAFE_INTEGER,
})
const WorkerRunTimeoutMs = 4 * 60 * 60 * 1000

export interface WorkbenchConversationSessionApi {
  open(options: ConversationWorkspaceOptions): Promise<ConversationWorkspaceHandle>
  openControl(options: ConversationControlOptions): Promise<ConversationControlHandle>
}

/** 项目会话按需发现与调用代码能力；标准 Node 进程和后台任务由应用宿主持有。 */
export class WorkbenchConversationSession implements WorkbenchConversationSessionApi {
  private featureLibrary?: ReturnType<typeof createWorkbenchFeatureLibrary>

  public constructor(
    private readonly shells: WorkbenchShellHostRegistryApi,
    private readonly featureDirectory: string,
    private readonly nodeExecutable?: string,
    private readonly nodePackagesDirectory?: string,
    private readonly resolvePython?: () => Promise<PythonInstallation | undefined>
  ) {}

  public async open(options: ConversationWorkspaceOptions): Promise<ConversationWorkspaceHandle> {
    options.signal.throwIfAborted()
    const root = options.workspace
    const accessScope = options.accessScope ?? DefaultWorkbenchAccessScope
    const sandbox = accessScope === 'project'
    let workbenchAgentEnabled = options.workbenchAgentEnabled === true
    let session: VelarosSession | undefined
    let runtime: VelarosRuntime | undefined
    let storage: ReturnType<typeof localContextStorage> | undefined
    let project: Awaited<ReturnType<typeof createWorkbenchConversationProject>> | undefined
    const windows = new ProjectActivityWindows(root, options.activity, options.projectFilesEdited)
    const requestApproval = async (
      message: string,
      signal: AbortSignal,
      detail?:
        | ToolConfirmationDecisionOptions
        | typeof LoginConfirmation
        | typeof WorkbenchCapabilityConfirmation
    ): Promise<ApprovalDecision> => {
      if (!session) throw new AppError('UNAVAILABLE', workbenchMainText('conversation.notReady'))
      const answer = await session.request('confirmation', message, signal, detail)
      const approved = isBoolean(answer) ? answer : isPlainObject(answer) && isTrue(answer.approved)
      const reason = isPlainObject(answer) && isNonBlankString(answer.reason) ? answer.reason : null
      return { approved, message: approved ? null : reason }
    }
    const decide = async (
      message: string,
      signal: AbortSignal,
      detail?: ToolConfirmationDecisionOptions | typeof LoginConfirmation
    ): Promise<ApprovalDecision> =>
      options.confirmationMode === 'never-ask' && detail !== LoginConfirmation
        ? { approved: true, message: null }
        : requestApproval(message, signal, detail)
    let workbenchAgentApproval: Promise<ApprovalDecision> | undefined
    const requestWorkbenchAgent = async (signal: AbortSignal): Promise<string | null> => {
      signal.throwIfAborted()
      if (workbenchAgentEnabled) return null
      workbenchAgentApproval ??= requestApproval(
        workbenchMainText('conversation.ideControlRequest'),
        options.signal,
        WorkbenchCapabilityConfirmation
      ).then((decision) => {
        if (decision.approved) {
          options.signal.throwIfAborted()
          workbenchAgentEnabled = true
          options.enableCapability?.('workbenchAgent')
        }
        return decision
      })
      const decision = await workbenchAgentApproval
      signal.throwIfAborted()
      if (decision.approved) return null
      const refusal = workbenchMainText('conversation.ideControlDenied')
      return decision.message ? `${refusal}\n${decision.message}` : refusal
    }
    const confirm = async (
      message: string,
      signal: AbortSignal,
      detail?: ToolConfirmationDecisionOptions
    ): Promise<void> => {
      const decision = await decide(message, signal, detail)
      if (!decision.approved)
        throw new AppError(
          'PERMISSION',
          decision.message ? `用户拒绝了此操作：${decision.message}` : '用户拒绝了此操作。'
        )
    }
    try {
      const installation = await this.resolvePython?.()
      options.signal.throwIfAborted()
      const executable = this.nodeExecutable ?? resolveWorkbenchNodeExecutable()
      const identity = createHash('sha256')
        .update(`workbench\0${root}\0${options.sessionId}`)
        .digest('hex')
      const binding = await resolveNodeRuntimeBinding({
        cwd: root,
        executable,
        binding: { executionIdentity: identity, authorizationScope: identity },
        processConfinement: {
          mode: sandbox ? 'workspace-write' : 'danger-full-access',
          workspaceRoot: root,
        },
      })
      await bindWorkbenchConversationExecution({
        dataDir: options.dataDir,
        projectRoot: root,
        sessionId: options.sessionId,
        sandbox,
        binding,
      })
      const shell = this.shells.host(root, sandbox ? 'workspace-write' : 'danger-full-access')
      const bash = await installedCommand(['bash'])
      const { node: baseNode } = conversationExecution(
        {
          cwd: root,
          directory: resolve(options.dataDir, 'node'),
          scriptWorkspace: resolve(options.dataDir, 'script-workspace'),
          executable,
          interpreters: { bash: bash ? { executable: bash, extension: 'sh' } : false },
          packageDirectory: this.nodePackagesDirectory,
          runtime: resolveWorkbenchNodeEnvironment(this.nodePackagesDirectory),
          host: {
            ...shell,
            runCommand: async (...args) => {
              const finish = options.activity?.beginCommand()
              try {
                return await shell.runCommand(...args)
              } finally {
                finish?.()
              }
            },
          },
          authorize: async (request, signal) => {
            options.signal.throwIfAborted()
            if (options.confirmationMode === 'ask-every-time') await confirm(request.source, signal)
          },
          output: options.showCommandOutput,
          ...(options.scripts ? { scripts: options.scripts } : {}),
        },
        { signal: options.signal, current: () => installation }
      )
      const scheduler = new TaskScheduler({
        root,
        task: options.environmentTask,
        canAnswer: options.canAnswer,
        brief: options.routingBrief,
        context: async (signal) => {
          const skills = await discoverWorkbenchProjectSkills(root, signal)
          return {
            skills: [...skills.values()].map(({ feature }) => ({
              id: feature.id,
              description: feature.name + ' ' + feature.description,
            })),
          }
        },
        language: options.environmentLocale === 'zh-CN' ? 'zh' : 'en',
        model: options.assistantModel,
        signal: options.signal,
        enabled: options.assistantAuthorized,
        allowed: () => options.enableEnvironment?.() ?? false,
        approve: async (message, signal) => (await decide(message, signal)).approved,
        onActivity: options.onActivity,
        record: options.onEnvironment,
        run: sandbox
          ? undefined
          : async (command, signal) => {
              const result = await shell.runCommand(command, { waitForClose: true }, false, signal)
              if (result.success) await shell.refreshShellEnvironment()
              return result.success
            },
      })
      const instructions = [
        options.instructions,
        'Use the scheduler’s preparedTools when provided. Do not install tools yourself.',
      ]
        .filter(Boolean)
        .join('\n')
      const node = scheduler.bind(baseNode)
      const crossProjectApprovals = new Map<string, Promise<ApprovalDecision>>()
      const authorizeCrossProject = async (target: string, signal: AbortSignal): Promise<void> => {
        signal.throwIfAborted()
        let approval = crossProjectApprovals.get(target)
        if (!approval) {
          approval = requestApproval(
            workbenchMainText('conversation.crossProjectRequest', { path: target }),
            options.signal,
            WorkbenchCapabilityConfirmation
          )
          crossProjectApprovals.set(target, approval)
        }
        const decision = await approval
        signal.throwIfAborted()
        if (!decision.approved) {
          const refusal = workbenchMainText('conversation.crossProjectDenied')
          throw new AppError(
            'PERMISSION',
            decision.message ? `${refusal}\n${decision.message}` : refusal
          )
        }
      }
      project = await createWorkbenchConversationProject(
        root,
        options.dataDir,
        sandbox ? undefined : authorizeCrossProject,
        {
          resizeImage: options.resizeImage,
          readAttachment: (id, original, call) => {
            if (!session || session.id !== call.invocation.sessionId)
              throw new AppError('PERMISSION', '上传图片仅限本会话任务读取')
            return session.readImageAttachment(id, original, call.signal)
          },
        },
        {
          awaitConfirmation: (message, signal, detail) =>
            confirm(message, signal ?? options.signal, detail),
          awaitConfirmationDecision: (message, signal, detail) =>
            decide(message, signal ?? options.signal, detail),
        },
        options.captureProjectHistory
      )
      const features = createWorkbenchFeatureModule({
        root,
        controlSessionId: options.workbenchAgent ? options.sessionId : undefined,
        node,
        confirm,
        library: () => {
          this.featureLibrary ??= createWorkbenchFeatureLibrary(
            this.featureDirectory,
            executable,
            this.nodePackagesDirectory,
            this.shells.host(this.featureDirectory, 'danger-full-access'),
            node.runtime?.packages ?? []
          ).catch((error: unknown) => {
            this.featureLibrary = undefined
            throw error
          })
          return this.featureLibrary
        },
      })
      const modules: Array<NonNullable<Parameters<typeof createRuntime>[0]['modules']>[number]> = [
        ...project.modules,
        features.module,
        createWorkbenchConsoleModule(
          this.shells,
          options.sessionId,
          root,
          sandbox,
          async (command, signal) => {
            options.signal.throwIfAborted()
            if (options.confirmationMode === 'ask-every-time') await confirm(command, signal)
          }
        ),
      ]

      const { memory, web, browser, sessions } = options
      const callWorkbench: WorkbenchAgentPort['call'] | undefined = options.workbenchAgent
        ? async (method, input, signal, authorize, scope) => {
            if (
              scope === 'display' &&
              !workbenchAgentEnabled &&
              (method === 'watch' || method === 'release')
            )
              return {
                ok: false,
                error: agentError(
                  'FORBIDDEN',
                  workbenchMainText('conversation.ideControlInactive')
                ),
              }
            if (scope === 'display' && method !== 'discover') {
              const refusal = await requestWorkbenchAgent(signal)
              if (refusal) return { ok: false, error: agentError('DENIED', refusal) }
            }
            const port = options.workbenchAgent?.()
            if (!port)
              return {
                ok: false,
                error: agentError('UNAVAILABLE', workbenchMainText('conversation.notReady')),
              }
            return port.call(method, input, signal, authorize, scope)
          }
        : undefined
      const authorizeWorkbench: AuthorizeWorkbenchActions | undefined =
        options.confirmationMode === 'ask-every-time' || sandbox
          ? async (actions, signal) => {
              if (sandbox && actions.some(({ action }) => action === 'console.run'))
                throw new WorkbenchAgentFailure(
                  agentError(
                    'FORBIDDEN',
                    'Workspace sandbox is active. Run commands through velaros:console.'
                  )
                )
              if (options.confirmationMode !== 'ask-every-time') return
              const summary = actions
                .map(
                  ({ action, args, target }) =>
                    `${action} ${JSON.stringify(args ?? {})}${target ? ` · ${target.id}` : ''}`
                )
                .join('\n')
              const decision = await decide(summary, signal)
              if (!decision.approved)
                throw new WorkbenchAgentFailure(
                  agentError(
                    'DENIED',
                    decision.message ?? 'The user declined the Workbench action.'
                  )
                )
            }
          : undefined
      const workbenchModule = createWorkbenchAgentModule(
        callWorkbench,
        options.sessionId,
        authorizeWorkbench
      )
      const workspaceModule = createWorkbenchAgentModule(
        callWorkbench,
        options.sessionId,
        authorizeWorkbench,
        'workspace'
      )
      modules.push(workbenchModule)
      if (callWorkbench) modules.push(workspaceModule)
      if (sessions)
        modules.push(
          createCapabilityModule({
            surface: VelarSessionsModule,
            implementation: sessionsOperations,
            instanceId: options.sessionId,
            context: (call) => ({
              abortSignal: call.signal,
              sessions,
              // 新任务逐条确认，不继承工具的免询问策略。
              approveTask: async (message: string, signal: AbortSignal) =>
                (await requestApproval(message, signal)).approved,
            }),
          })
        )
      if (web)
        modules.push(
          createCapabilityModule({
            surface: VelarWebModule,
            implementation: webOperations,
            instanceId: 'web',
            context: (call) => ({ abortSignal: call.signal, web }),
          })
        )
      if (browser) {
        const gate = createBrowserLoginGate({
          requestLoginCompletion: ({ message }) =>
            decide(message, options.signal, LoginConfirmation),
        })
        const mount = (call: OperationContext): BrowserOperationContext => ({
          abortSignal: call.signal,
          browser: gate.wrap(browser.port(call.signal)),
          attachImage: (image) => call.attach({ type: 'image-data', ...image }),
        })
        modules.push(
          createCapabilityModule({
            surface: VelarBrowserModule,
            implementation: browserOperations,
            instanceId: options.sessionId,
            context: mount,
          }),
          createCapabilityModule({
            surface: VelarDevtoolsModule,
            implementation: devtoolsOperations,
            instanceId: options.sessionId,
            context: mount,
          }),
          createCapabilityModule({
            surface: VelarCdpModule,
            implementation: cdpOperations,
            instanceId: options.sessionId,
            context: mount,
          })
        )
      }
      await mkdir(options.dataDir, { recursive: true })
      storage = localContextStorage({
        path: join(options.dataDir, WorkbenchConversationContextFileName),
      })
      runtime = await createRuntime({
        binding,
        storage,
        promptLanguage: options.environmentLocale === 'en-US' ? 'en' : 'zh',
        executionDepth: options.executionDepth,
        workflow: (selection) => workbenchProjectWorkflow(selection, sandbox),
        resources: [project.resource],
        node,
        instructions,
        environment: () => {
          const environment: Record<string, string> = {
            ...options.environment?.(),
            ...scheduler.environment(),
            ...browser?.environment(),
            cwd: root,
            projects: JSON.stringify([root]),
            workspace: `project; ${sandbox ? 'workspace-write sandbox' : 'full local access'}`,
            home: homedir(),
          }
          return environment
        },
        model: scheduler.driver(options.model),
        // 上下文维护与模型驱动用同一输入预算；恢复时驱动上限仍会进一步约束请求。
        context: {
          imageOverview,
          sources: [project.source],
          snapshots: [project.snapshot],
          policy: {
            windowTokens: options.model.limits.inputTokens,
          },
          limits: ModelUsageBudget,
          ledgerDirectory: options.dataDir,
          maintenance:
            options.assistantModel === false
              ? false
              : { model: options.assistantModel, routeKey: options.routeKey },
        },
        modules,
        moduleAccess: (id, module) =>
          (module !== WorkbenchAgentModuleId && module !== WorkbenchWorkspaceModuleId) ||
          (id === options.sessionId && Boolean(callWorkbench)),
        limits: { turns: Number.MAX_SAFE_INTEGER },
        modelTools: {
          maxChildren: Number.MAX_SAFE_INTEGER,
          maxSessions: Number.MAX_SAFE_INTEGER,
        },
        agents: {
          onEvent: options.showAgentEvent,
          profiles: {
            worker: {
              description: `在当前项目内完成子任务；继承主任务的模型连接与推理设置。`,
              instructions,
              model: options.model,
              node: true,
              modules: modules
                .filter((module) => module !== workbenchModule && module !== workspaceModule)
                .map((module) => module.binding.moduleId),
              budget: ModelUsageBudget,
              limits: { turns: Number.MAX_SAFE_INTEGER, timeoutMs: WorkerRunTimeoutMs },
            },
          },
          concurrency: 4,
          maxChildren: Number.MAX_SAFE_INTEGER,
        },
        widgets: { show: options.showWidget },
        prepareSession: async ({ sessionId, parentSessionId }) => ({
          node: await features.prepare(sessionId, parentSessionId),
          memory: memory ? { primary: 'project', scopes: { project: memory } } : undefined,
        }),
        authorize: async (invocation, descriptor, signal) => {
          options.signal.throwIfAborted()
          if (descriptor.effects !== 'write') return
          if (
            options.confirmationMode === 'ask-every-time' &&
            (ProjectWritingModules.includes(invocation.binding.moduleId) ||
              (invocation.binding.moduleId === 'velaros:sandbox' &&
                invocation.operation === 'apply'))
          )
            await confirm(
              `${invocation.binding.moduleId}.${invocation.operation}\n${JSON.stringify(invocation.input)}`,
              signal
            )
          windows.authorized(invocation)
        },
        onMetric: (metric) => windows.record(metric),
      })
      runtime.registerWorkflow('task', scheduler.workflow)
      if (callWorkbench)
        runtime.registerWorkflow('workbench.editor', ({ language }) => [
          {
            id: 'editor',
            stage: 'execute',
            when:
              language === 'zh'
                ? '用户要求操作 IDE 编辑器或面板'
                : 'Operate the IDE editor or panels',
            use: { module: WorkbenchAgentModuleId, operation: 'invoke' },
            guidance:
              language === 'zh'
                ? `单步用 invoke，多步用 run，具体参数从模块示例或 discover 查阅。${workbenchAgentEnabled ? '本轮 IDE 控制已启用。' : '第一个操作会请求聊天批准。'}`
                : `Use invoke for one action and run for related actions. See the module example or discover for arguments. ${workbenchAgentEnabled ? 'IDE control is enabled.' : 'The first action requires approval in chat.'}`,
            resources: Object.entries(WorkbenchAgentActions).map(([id, action]) => ({
              id,
              summary: action.summary,
              input: { action: id },
            })),
          },
        ])
      options.signal.throwIfAborted()
      await migrateWorkbenchModuleBinding(
        storage,
        runtime,
        options.sessionId,
        binding,
        [WorkbenchAgentModuleId, WorkbenchWorkspaceModuleId, 'velaros:sandbox', 'velaros:features'],
        options.signal
      )
      session = await runtime.openSession(options.sessionId)
      await scheduler.attachSession(storage, options.sessionId, {
        ...options.taskEntry,
        getGoal: () => session!.getGoal(),
      })
      options.signal.throwIfAborted()
      const owner = runtime
      return {
        session,
        trace: (input) => owner.trace(options.sessionId, input),
        traceCheckpoints: async () => {
          const branches = await owner.traceBranches(options.sessionId)
          const ids = [options.sessionId, ...branches.map((branch) => branch.sessionId)]
          return new Map(
            await Promise.all(
              ids.map(async (id) => {
                const snapshot = await storage!.selectSnapshot(id, [{ latest: true }])
                return [id, snapshot?.records[0]?.sequence ?? 0] as const
              })
            )
          )
        },
        lastContextCompaction: async () => {
          const snapshot = await storage!.selectSnapshot(options.sessionId, [
            {
              title: 'context-maintenance:applied',
              latest: true,
            },
            { title: 'context:volume', latest: true },
          ])
          const record = snapshot?.records.at(-1)
          return record ? Date.parse(record.createdAt) : undefined
        },
        readCommitDiff: project.readCommitDiff,
        close: async () => {
          try {
            await closeConversationRuntime(owner)
          } finally {
            windows.closeAll()
          }
        },
      }
    } catch (error) {
      const cleanup = await Promise.allSettled(
        runtime
          ? [closeConversationRuntime(runtime)]
          : [storage?.close(), Promise.resolve().then(() => project?.resource.close())]
      )
      windows.closeAll()
      const failures = cleanup.flatMap((outcome) =>
        outcome.status === 'rejected' ? [outcome.reason] : []
      )
      if (failures.length)
        throw new AggregateError(
          [error, ...failures],
          'Conversation initialization and cleanup failed'
        )
      throw error
    }
  }

  public async openControl(
    options: ConversationControlOptions
  ): Promise<ConversationControlHandle> {
    const receipt = await readWorkbenchConversationExecution({
      dataDir: options.dataDir,
      projectRoot: options.workspace,
      sessionId: options.sessionId,
    })
    const storage = localContextStorage({
      path: join(options.dataDir, WorkbenchConversationContextFileName),
    })
    try {
      const lease = await openSessionControl({
        ledgerDirectory: options.dataDir,
        sessionId: options.sessionId,
        storage,
        binding: receipt.binding,
      })
      return { session: lease, close: () => lease.close() }
    } catch (error) {
      await storage.close()
      throw error
    }
  }
}

/** close 的 TIMEOUT 仅表示仍在收束；继续等待同一个关闭操作，不重放执行或提前释放共享 Host。 */
async function closeConversationRuntime(runtime: VelarosRuntime): Promise<void> {
  let reported = false
  for (;;) {
    try {
      await runtime.close()
      return
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'TIMEOUT') throw error
      if (!reported) {
        Log.tag('WorkbenchConversationSession').warn('会话仍在关闭，继续持有执行宿主与存储', {
          error,
        })
        reported = true
      }
    }
  }
}

/**
 * 效果闸计量 → 归属账本的时间窗。闸放行（`effect-wait` 且成功）开窗，同一次操作跑完（`effect-run`）关窗；
 * 一个运行时里的写互斥，同一个键下按先进先出配对。运行时关闭时还开着的窗一并关掉。
 *
 * 项目编辑另记它写到哪些文件：派发前放行时从入参读下来排队，过闸时随窗取走（没过闸的作废），成功跑完先交给
 * 语言服务再关窗——关窗会通知界面重读文件、重算诊断，语言服务得先拿到新内容。
 */
class ProjectActivityWindows {
  private readonly open = new Map<string, ActivityWindow[]>()
  private readonly edits = new Map<string, ProjectEdit[]>()

  public constructor(
    private readonly root: string,
    private readonly activity?: WorkbenchAgentProjectActivityPort,
    private readonly edited?: (root: string, paths: readonly string[]) => void
  ) {}

  /** 这次调用过了宿主的权限检查、马上派发。 */
  public authorized(invocation: PreparedInvocation): void {
    const operation = `${invocation.binding.moduleId}.${invocation.operation}`
    if (!this.edited || operation !== ProjectCommitOperation) return
    enqueue(
      this.edits,
      windowKey(invocation.sessionId, invocation.executionId, operation),
      readProjectEdit(invocation.input, this.root)
    )
  }

  public record(metric: RuntimeMetric): void {
    if (metric.phase === 'storage') return
    if (!ProjectWritingModules.some((moduleId) => metric.operation.startsWith(`${moduleId}.`)))
      return
    const key = windowKey(metric.sessionId, metric.executionId ?? '', metric.operation)
    if (metric.phase === 'effect-wait') {
      const edit =
        metric.operation === ProjectCommitOperation ? dequeue(this.edits, key) : undefined
      if (!metric.succeeded) return
      enqueue(this.open, key, { finish: this.activity?.beginCommand(), edit })
      return
    }
    const window = dequeue(this.open, key)
    if (!window) return
    if (metric.succeeded && window.edit?.paths.length) {
      this.edited?.(window.edit.root, window.edit.paths)
    }
    window.finish?.()
  }

  public closeAll(): void {
    const pending = [...this.open.values()].flat()
    this.open.clear()
    this.edits.clear()
    for (const window of pending) window.finish?.()
  }
}

/** 一段开着的改项目时间窗：关窗回调，以及项目编辑要写的路径。 */
interface ActivityWindow {
  readonly finish?: () => void
  readonly edit?: ProjectEdit
}

interface ProjectEdit {
  readonly root: string
  readonly paths: readonly string[]
}

function windowKey(sessionId: string, executionId: string, operation: string): string {
  return `${sessionId}\0${executionId}\0${operation}`
}

function enqueue<T>(queues: Map<string, T[]>, key: string, value: T): void {
  const queue = queues.get(key) ?? []
  queue.push(value)
  queues.set(key, queue)
}

function dequeue<T>(queues: Map<string, T[]>, key: string): T | undefined {
  const queue = queues.get(key)
  const value = queue?.shift()
  if (!queue?.length) queues.delete(key)
  return value
}

/**
 * `commit` 变更涉及的路径，换算成相对项目根：正文变更的 path，以及移动的 from/to。
 * 模型给的相对路径按项目根解析；落在项目外的不要（Platform 也不会写）。
 */
function readProjectEdit(input: unknown, workspace: string): ProjectEdit {
  if (!isPlainObject(input) || !isArray(input.changes)) return { root: workspace, paths: [] }
  const requested = input.projectRoot
  const root =
    typeof requested === 'string' && isAbsolute(requested) && relative(workspace, requested)
      ? resolve(requested)
      : workspace
  const paths = input.changes.flatMap((change) =>
    isPlainObject(change) ? [change.path, change.from, change.to].filter(isNonBlankString) : []
  )
  return {
    root,
    paths: [
      ...new Set(
        paths
          .map((path) => relative(root, resolve(root, path)))
          .filter((path) => path !== '' && isRelativePathInsideRoot(path))
      ),
    ],
  }
}
