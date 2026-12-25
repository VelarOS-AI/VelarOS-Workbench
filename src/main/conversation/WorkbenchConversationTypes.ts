import type { ConversationActivity } from '@velaros-ai/host-runtime/ConversationContracts'
import type { TaskObservation } from '@velaros-ai/host-runtime/TaskScheduler'
import type { ActRunEvent, AgentJob } from '@velaros-ai/velaros/agent'
import type { SessionBriefRunApi } from '@velaros-ai/velaros'
import type { ImageSpacePort } from '@velaros-ai/capabilities/images'
import type { SessionsSpacePort } from '@velaros-ai/capabilities/sessions'
import type { SessionAnswer } from '@velaros-ai/capabilities/sessions/contracts'
import type { WebSpacePort } from '@velaros-ai/capabilities/web'
import type { VelarosRuntime, VelarosSession, WorkspaceScript } from '@velaros-ai/velaros'
import type { WidgetView } from '@velaros-ai/velaros/act/agents'
import type { MemoryScopeApi } from '@velaros-ai/velaros/memory'
import type { ModelDriver } from '@velaros-ai/velaros/model'
import type { NodeExecutionOutput } from '@velaros-ai/velaros/node'
import type { ActEventProjectorApi, ActPresentation } from '@velaros-ai/velaros/renderer'

import type {
  WorkbenchAccessScope,
  WorkbenchConversationCapability,
  WorkbenchConversationSendRequest,
  WorkbenchPermissionConfirmationMode,
} from '../../shared/workbenchConversation'
import type { WorkbenchAgentPort } from '../agent/WorkbenchAgentModule'
import type { ConversationBrowser } from '../browser/WorkbenchBrowserService'

export interface WorkbenchAgentProjectActivityPort {
  beginCommand(): () => void
}

/** 当前模型驱动。 */
export type ConversationModel = ModelDriver

/** 模型驱动声明的窗口上限。 */
export type ConversationModelLimits = ModelDriver['limits'] & {
  /** 未经服务商确认的试探容量。 */
  readonly contextWindowEstimated?: boolean
}

/** Platform 实时事件。 */
export type ConversationSessionEvent = Awaited<
  ReturnType<VelarosSession['events']>
>[number]['event']

/** Platform 用户输入。 */
export type ConversationInput = Exclude<Parameters<VelarosSession['submit']>[0], string>

/** 一轮提交的回复语言与执行模式，外加项目里的 AI 规则：宿主说明按它写。 */
export type ConversationHostInstructionOptions = Pick<
  WorkbenchConversationSendRequest,
  'locale' | 'executionModes'
> & {
  projectRules?: readonly ConversationProjectRule[]
}

/** 项目里的一份 AI 规则文件（AGENTS.md、CLAUDE.md……）。 */
export interface ConversationProjectRule {
  relativePath: string
  content: string
}

/** 这一轮用的模型驱动，外加解析出的服务商（用量记录按它计价）与模型收不收图。 */
export interface ConversationRunConfiguration {
  model: ConversationModel
  routeKey?: string
  assistantModel?: false | ((signal: AbortSignal) => Promise<ConversationModel>)
  provider: string
  /** 模型收图片输入；目录里查不到的模型按收图算。 */
  imageInput: boolean
}

/** 执行会话的模型、权限与取消边界。 */
export interface ConversationWorkspaceOptions {
  onActivity?: (activity: ConversationActivity) => void
  environmentTask?: string
  canAnswer?: boolean
  recentTasks?: () => Promise<readonly string[]>
  environmentLocale?: string
  assistantAuthorized?: () => boolean
  enableEnvironment?: () => boolean
  onEnvironment?: (event: TaskObservation) => void
  /** 宿主注册到会话工作区 ./scripts 的脚本；绑定项目时按 preload 进入上下文。 */
  readonly scripts?: readonly WorkspaceScript[]
  resizeImage?: ImageSpacePort['resizeImage']
  sessionId: string
  /** 这个会话在 Platform 数据区里的目录：上下文与运行状态都在这里。 */
  dataDir: string
  /** 项目根：项目模块、代码查询与 shell 都在它里面跑。 */
  workspace: string
  accessScope?: WorkbenchAccessScope
  executionDepth?: WorkbenchConversationSendRequest['reasoningLevel']
  instructions?: string
  /** 每帧随当地时间交给模型的宿主环境条目。 */
  environment?: () => Readonly<Record<string, string>>
  /** 把模型用 `velaros:widget` 交来的小部件显示到对话里。 */
  showAgentEvent?(job: Readonly<AgentJob>, event: ActRunEvent): void
  showWidget(widget: WidgetView): void
  /** 把 Node 执行进程跑着时吐出的输出画到它所在的脚本卡上。 */
  showCommandOutput(output: NodeExecutionOutput): void
  /** 项目写操作与命令执行的生命周期通知。 */
  activity?: WorkbenchAgentProjectActivityPort
  /**
   * 一次项目编辑成功写完，带上它写到的路径（相对项目根）：语言服务据此当场刷新，不等文件监听。在那段改项目的
   * 时间窗关闭之前调用。
   */
  projectFilesEdited?(root: string, paths: readonly string[]): void
  captureProjectHistory?(root: string, paths: readonly string[]): Promise<void>
  /** 这一轮接的长期记忆作用域；没有就不挂记忆。 */
  memory?: MemoryScopeApi
  /** 网上查资料（`velaros:web`）的无头页面与搜索引擎；没有就不挂这个模块。 */
  web?: WebSpacePort
  /** 这个会话的 Agent 浏览器（velaros:browser / devtools / cdp 操作编辑区里的受控页面）；没有就不挂。 */
  browser?: ConversationBrowser
  workbenchAgentEnabled?: boolean
  workbenchAgent?: () => WorkbenchAgentPort | undefined
  enableCapability?(capability: WorkbenchConversationCapability): void
  sessions?: SessionsSpacePort
  model: ConversationModel
  routeKey?: string
  assistantModel?: false | ((signal: AbortSignal) => Promise<ConversationModel>)
  confirmationMode: WorkbenchPermissionConfirmationMode
  signal: AbortSignal
}

/** 无执行链的状态控制：产品先核对当前项目，再打开同一执行身份的存储。 */
export interface ConversationControlOptions {
  sessionId: string
  dataDir: string
  workspace: string
}

/** 会话与其资源释放入口。 */
export interface ConversationWorkspaceHandle {
  session: VelarosSession
  traceCheckpoints?(): Promise<ReadonlyMap<string, number>>
  lastContextCompaction?(): Promise<number | undefined>
  trace?(input?: Parameters<VelarosRuntime['trace']>[1]): ReturnType<VelarosRuntime['trace']>
  /** 已确认项目事务的完整补丁，用于归档。 */
  readCommitDiff?(
    sessionId: string,
    transactionId: string,
    root: string
  ): Promise<string | undefined>
  close(): Promise<void>
}

export interface ConversationControlHandle {
  session: Pick<VelarosSession, 'getGoal' | 'getPlan' | 'controlGoal'>
  close(): Promise<void>
}

/** 单次运行的资源及当前展示快照。 */
export interface ActiveConversationRun {
  brief?: SessionBriefRunApi
  outcome?: SessionAnswer
  controller: AbortController
  completed: Promise<void>
  handle?: ConversationWorkspaceHandle
  projector?: ActEventProjectorApi
  presentation?: ActPresentation['runs'][string]
  retryingModel?: boolean
  modelId?: string
  /** 这一轮解析出的服务商；用量记录带上它，按服务商计价。 */
  provider?: string
  /** 模型驱动的输入、输出与总窗口上限；上下文用量按它换算。 */
  modelLimits?: ConversationModelLimits
  imageInput?: boolean
  /** 这一轮的界面语言。 */
  locale?: WorkbenchConversationSendRequest['locale']
}
