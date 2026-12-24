import type { ActiveContextArtifact, AppLocale } from '@velaros-ai/ui/conversation/contracts'
import type { WorkflowCustomization, WorkflowSelection } from '@velaros-ai/velaros'
import type { GoalState } from '@velaros-ai/velaros/contracts'
import { AppError } from '@velaros-ai/velaros/core/error'

import type {
  WorkbenchConversationContextUsage,
  WorkbenchConversationSendRequest,
  WorkbenchConversationState,
} from '../../shared/workbenchConversation'
import { workbenchMainText } from '../i18n/workbenchMainMessages'

import { AgentConsoleCapability as WorkbenchConsoleCapability } from '@velaros-ai/host-runtime/ConsoleCapability'
import type {
  ConversationHostInstructionOptions,
  ConversationInput,
  ConversationModelLimits,
  ConversationProjectRule,
} from './WorkbenchConversationTypes'

/** 只投递本次用户输入；图片保持真实多模态数据，历史由 Platform 持有。 */
export function toConversationInput(
  request: Pick<WorkbenchConversationSendRequest, 'text' | 'images' | 'inputId'> & {
    sourceSessionId?: string
  }
): ConversationInput {
  const images = request.images?.map((image, index) => ({
    type: 'image-data' as const,
    data: image.data,
    mediaType: image.mediaType,
    label: image.label?.trim() || `image-${index + 1}`,
    preview: image.preview,
  }))
  if (!request.text.trim() && !images?.length)
    throw new AppError('VALIDATION', workbenchMainText('conversation.emptyMessage'))
  // 传递会话间派发的实际来源，避免接收方把已分配的工作当成新用户任务再次拆分。
  return {
    text: request.text.trim() ? request.text : undefined,
    images,
    inputId: request.inputId,
    ...(request.sourceSessionId
      ? { origin: { kind: 'parent' as const, sessionId: request.sourceSessionId } }
      : {}),
  }
}

/**
 * 一次模型请求的上下文占用：分子是服务商报告的输入 token，分母是模型驱动的输入上限（已扣输出预留与
 * 安全余量）。
 */
export function contextUsageFromProvider(input: {
  turn: number
  model: string
  inputTokens: number
  limits: ConversationModelLimits
  timestamp: number
}): WorkbenchConversationContextUsage {
  const usableContextWindow = Math.max(1, input.limits.inputTokens)
  return {
    kind: 'context-usage-estimate',
    turn: input.turn,
    model: input.model,
    estimatedTokens: input.inputTokens,
    contextWindow: input.limits.contextTokens,
    usableContextWindow,
    reservedOutputTokens: input.limits.contextTokens - usableContextWindow,
    percent: (input.inputTokens / usableContextWindow) * 100,
    timestamp: input.timestamp,
    contextWindowEstimated: input.limits.contextWindowEstimated === true,
  }
}

/** 运行完成时的结果：目标在这次运行里改过（建立、完成、受阻、暂停）才带上它现在的状态。 */
export function conversationDone(input: {
  goal: Nullable<GoalState>
  startedAt: number
}): Extract<WorkbenchConversationState, { kind: 'done' }> {
  const done: Extract<WorkbenchConversationState, { kind: 'done' }> = { kind: 'done' }
  if (input.goal && input.goal.updatedAt >= input.startedAt) done.goalStatus = input.goal.status
  return done
}

/** 交给模型的项目规则最多这么多字符；超出的文件整份略去，并说明略去了哪些。 */
const ProjectRulesMaxChars = 32_000

/**
 * 按本次执行模式提供任务说明和回复语言（与 Desktop 同一套，身份换成 IDE 里的编程助手）；项目里有
 * AGENTS.md 之类的 AI 规则文件时原文附上（设置页「AI 规则」列的就是这一份）。
 */
export function buildHostInstructions(options: ConversationHostInstructionOptions): string {
  const language = options.locale === 'en-US' ? 'English' : '简体中文'
  return [
    '你是 VelarOS ADE（一个 IDE）里的编程助手，工作在用户打开的这个项目里。',
    '含内嵌 JavaScript 或正则的大段 HTML 使用当前执行协议的 blobs 原文绑定，经 velaros:program 读取后直接写出；展示前检查最终脚本语法，再在浏览器中验证交互。',
    `调用 velaros:agents 的 start 或 resume 时传 title，用${language}简短概括本次子任务的动作和对象。把目标、文件归属和检查要求写入 task 或 input。`,
    `面向用户的回复使用${language}；代码、命令、路径和专有名词保留必要的原文。`,
    // 界面把这行注释当作这一步脚本卡的标题；模型不一定在脚本前写说明文字。
    `每段执行代码的第一行写一句注释（Shell 和 Python 用 #，Node 用 //），用${language}说明这一步要做什么，不超过 30 个字。`,
    ...(options.executionModes.includes('goal')
      ? ['当前启用目标模式。结果和完成依据按当前协议提交。']
      : []),
    ...projectRulesSection(options.projectRules ?? []),
  ].join('\n')
}

/** 在平台默认深度上补项目核验与专项交付。项目操作只保留一条选路。 */
export function workbenchProjectWorkflow(
  { kind, depth, language }: WorkflowSelection,
  sandbox: boolean
): WorkflowCustomization {
  const zh = language === 'zh'
  if (kind === 'search')
    return {
      stages: {
        verify: zh
          ? '把取证结论定位到项目相对路径及符号或行范围，分别标明已读到的证据和待查项。'
          : 'Locate evidence by project-relative path and symbol or line range. Mark unresolved evidence separately.',
      },
    }
  if (kind === 'maintenance')
    return {
      stages: {
        finish: zh
          ? '保留已改路径、未完成的编辑、测试命令与真实结果。'
          : 'Preserve changed paths, unfinished edits, and the test commands with their observed results.',
      },
    }

  const verify =
    depth === 'medium'
      ? zh
        ? '修改后用最贴近改动入口的一项检查。定位任务给出文件与符号位置。'
        : 'After an edit, run the closest check to the changed entry point. For a lookup, give the file and symbol location.'
      : depth === 'high'
        ? zh
          ? '按项目已有命令核验受影响入口及直接调用方。定位任务给出文件与证据。'
          : "Use the project's existing checks for the affected entry point and its direct callers. For a lookup, give the file and evidence."
        : zh
          ? '先复查原失败路径，再核验调用方和跨包边界。覆盖本次改动涉及的失败或恢复条件。'
          : 'Verify the original failure path, then the callers and package boundaries affected by the change. Cover relevant failure or recovery conditions.'

  return {
    stages: depth === 'low' ? undefined : { verify },
    omitBranches: ['platform/project'],
    branches: [
      {
        id: 'workbench.features/custom',
        stage: 'investigate',
        when: zh
          ? '查找项目技能或已安装的 Feature。'
          : 'Find a project skill or installed Feature.',
        use: { module: 'velaros:features', operation: 'search' },
        guidance: zh
          ? '先 search，命中后 load。项目技能可直接读取；用户要求安装本地来源时先 validate。'
          : 'Search and load a match. Project skills can be read directly. Validate local sources before installing them.',
      },
      {
        id: 'workbench.sandbox/rehearse',
        stage: 'execute',
        when: zh
          ? '需要在项目的隔离副本里试运行命令并预览文件改动。'
          : 'Rehearse a command in an isolated project copy and preview file changes.',
        use: { module: 'velaros:sandbox', operation: 'create' },
        guidance: zh
          ? '有进程隔离后端时调用 create，再 run 和 diff；核对后按需 apply，用完 discard。'
          : 'With a process isolation backend, create a rehearsal, then run and diff. Review before applying, and discard when finished.',
      },
      {
        id: 'workbench.project/semantic-lookup',
        stage: 'investigate',
        when: zh
          ? '查找符号的定义、引用或调用关系'
          : 'Find a definition, reference, or call relationship',
        use: { module: 'velaros:code', operation: 'query' },
        guidance: zh
          ? '用绝对项目路径查询符号。已知原文或文件名时用文本定位。'
          : 'Query symbols against the absolute project root. Use text search for known literals or file names.',
      },
      {
        id: 'workbench.project/file-changes',
        stage: 'execute',
        when: zh ? '修改源码、配置或文档' : 'Change source, configuration, or documentation',
        use: { module: 'velaros:project', operation: 'commit' },
        guidance: zh
          ? sandbox
            ? '按提交模板写唯一片段或全文，读取现有原文后提交。范围为当前项目。'
            : '按提交模板写唯一片段或全文，读取现有原文后提交。访问其他仓库时使用绝对 projectRoot，并等待用户确认。'
          : sandbox
            ? 'Use the commit template with a unique fragment or a full file, based on the actual source. Stay inside the current project.'
            : 'Use the commit template with a unique fragment or a full file, based on the actual source. For approved cross-project edits, use the absolute projectRoot.',
      },
      {
        id: 'workbench.project/persistent-command',
        stage: 'execute',
        when: sandbox
          ? zh
            ? '在项目沙箱内运行命令。'
            : 'Run commands in the project sandbox.'
          : zh
            ? '启动交付后仍需运行的开发服务器。'
            : 'Start a development server that must stay running after handoff.',
        use: { module: WorkbenchConsoleCapability.specifier, operation: 'start' },
        guidance: zh
          ? '用 list 核对是否已启动，再用 read 确认就绪。'
          : 'List tasks before starting a server. Confirm readiness with read.',
      },
      {
        id: 'workbench.project/transaction-receipt',
        stage: 'verify',
        when: zh
          ? '核对项目事务实际写入的内容'
          : 'Verify the files actually changed by a project transaction',
        use: { module: 'velaros:project', operation: 'inspect' },
        guidance: zh
          ? '先看回执的 diff 和 changedFiles。截断时按 changeRef 查看，回执缺失时先查事务状态。'
          : 'Check diff and changedFiles on the receipt. Inspect by changeRef if truncated, or check transaction state when the receipt is missing.',
      },
    ],
  }
}

/** 项目规则段：按文件原文附上，子目录里的规则只管那个目录；放不下的整份略去并点名。 */
function projectRulesSection(rules: readonly ConversationProjectRule[]): string[] {
  const included: string[] = []
  const omitted: string[] = []
  let used = 0
  for (const rule of rules) {
    const content = rule.content.trim()
    if (!content) continue
    if (used + content.length > ProjectRulesMaxChars) {
      omitted.push(rule.relativePath)
      continue
    }
    used += content.length
    included.push(`<project-rules path="${rule.relativePath}">\n${content}\n</project-rules>`)
  }
  if (!included.length && !omitted.length) return []
  return [
    '',
    '项目里的 AI 规则文件如下，按它们行事；子目录里的规则只管那个目录，与用户这一轮的要求冲突时以用户为准。',
    ...included,
    ...(omitted.length ? [`以下规则文件太长没有附上，需要时自己读：${omitted.join('、')}`] : []),
  ]
}

/** 目标卡片的显示合同（与 Desktop 相同），状态只由 Platform 决定。 */
export function goalArtifact(
  sessionId: string,
  goal: Nullable<GoalState>
): Nullable<ActiveContextArtifact> {
  if (!goal) return null
  return {
    id: goal.id,
    kind: 'requirement',
    scope: 'session',
    sessionId,
    status:
      goal.status === 'removed'
        ? 'archived'
        : goal.status === 'active' || goal.status === 'paused'
          ? 'active'
          : 'completed',
    title: '目标',
    content: goal.objective,
    metadata: {
      goal: true,
      goalStatus: goal.status,
      goalRevision: goal.revision,
      reason: goal.reason,
    },
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
  }
}

/** 运行没给具体失败原因就收尾时，告诉用户发生了什么、接下来会怎样；按这一轮的界面语言给。 */
const TerminalStatusCopy = {
  'zh-CN': {
    failed: '这一轮运行失败了，没有拿到具体原因。',
    context_blocked: '这一轮需要的材料超出了上下文容量；请精简任务，或开一个新会话再试。',
    goal_active: '助手结束了这一轮，但目标还没有记成完成；可以让它继续核实并收尾，或关掉目标模式。',
    evidence_missing: '收尾需要的材料没有完整拿到，这一轮没能完成；可以让助手缩小范围再试。',
    stale: '收尾时依据的内容已经变化，结果没能确认；可以让助手重新检查。',
    pending: '还有脚本没有执行完，这一轮没能收尾。',
  },
  'en-US': {
    failed: 'This run failed without a specific reason.',
    context_blocked:
      'This run needs more material than the context can hold; narrow the task or start a new conversation.',
    goal_active:
      'The assistant ended this run without marking the goal complete; ask it to verify and finish, or turn goal mode off.',
    evidence_missing:
      'The material needed to finish was not fully available; ask the assistant to narrow the scope and retry.',
    stale:
      'What the result relied on changed before it could be confirmed; ask the assistant to check again.',
    pending: 'Some scripts were still running, so this run could not finish.',
  },
} as const satisfies Record<AppLocale, Record<string, string>>

/** 完成检查没通过时的原因码（`reason` 冒号前的部分）对应哪句话。 */
const VerificationCopyKeys: Readonly<Record<string, keyof (typeof TerminalStatusCopy)['zh-CN']>> = {
  GOAL_ACTIVE: 'goal_active',
  GOAL_CHANGED: 'stale',
  CONTEXT_REQUIRED: 'evidence_missing',
  REQUIRED_EVIDENCE_MISSING: 'evidence_missing',
  STALE_VIEW: 'stale',
  PENDING_EXECUTIONS: 'pending',
}

/**
 * 没有具体失败原因的终态文案：最后一次没通过的完成检查认得出原因码时说那个原因，否则按终态说。
 * 原因里跟在码后面的是写给模型的说明，不给用户看。
 */
export function terminalStatusMessage(
  status: 'failed' | 'context_blocked',
  locale: AppLocale = 'zh-CN',
  completionReason?: string
): string {
  const code = completionReason?.split(':')[0]?.trim() ?? ''
  return TerminalStatusCopy[locale][VerificationCopyKeys[code] ?? status]
}

/** 连续几步没有进展、运行暂停等下一条消息时的提示；任务保留，回一句话就换个办法接着做。 */
export function stalledMessage(repeatedSteps: number, locale: AppLocale = 'zh-CN'): string {
  return locale === 'en-US'
    ? `No progress for ${repeatedSteps} steps, so this run paused. Reply with anything and it will try another way.`
    : `连续 ${repeatedSteps} 步没有进展，已暂停；回复任意内容，它会换个办法继续。`
}
