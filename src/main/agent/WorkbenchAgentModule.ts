import { z } from 'zod'

import { createCapabilityModule } from '@velaros-ai/velaros'
import type {
  OperationContext,
  OperationSchema,
  OperationSurface,
} from '@velaros-ai/velaros/kernel'

import {
  type AgentEditorSave,
  agentError,
  type AgentMethod,
  type AgentProgress,
  type AgentReply,
  type AgentScope,
  WorkbenchAgentMethodDescriptions,
  WorkbenchAgentMethods,
} from '../../shared/workbenchAgent'

import type { AuthorizeWorkbenchActions } from './WorkbenchAgentHost'

export interface WorkbenchAgentPort {
  call(
    method: AgentMethod,
    input: unknown,
    signal: AbortSignal,
    authorize?: AuthorizeWorkbenchActions,
    scope?: AgentScope
  ): Promise<AgentReply<unknown>>
  close(): void
  checkpoint?(): Promise<readonly AgentProgress[]>
  editorSaves?(): Promise<readonly AgentEditorSave[]>
}

const methods = Object.keys(WorkbenchAgentMethods) as AgentMethod[]
export const WorkbenchAgentModuleId = 'velaros:workbench'
export const WorkbenchWorkspaceModuleId = 'velaros:workbench-workspace'
const mutating = new Set<AgentMethod>(['acquire', 'invoke', 'run', 'release'])
const withoutInput = new Set<AgentMethod>(['discover', 'acquire', 'release'])
const declarations: Record<AgentMethod, string> = {
  discover: 'discover(): Promise<Reply<{ actions: Action[] }>>',
  acquire: 'acquire(): Promise<Reply<{ active: true }>>',
  inspect:
    'inspect(input?: { sections?: Section[]; limit?: number; after?: string }): Promise<Reply<{ items: StateItem[]; next: string | null }>>',
  invoke: 'invoke(input: Step): Promise<Reply<any>>',
  run: 'run(input: { steps: Step[] }): Promise<Reply<any[]>>',
  watch:
    'watch(input?: { after?: string; waitMs?: number; limit?: number }): Promise<Reply<{ events: Array<{ cursor: string; at: string; event: { kind: string; reason?: string } }>; next: string }>>',
  release: 'release(): Promise<Reply<{ released: true }>>',
}

const WorkbenchAgentUsage = [
  '从当前工作树选择动作。需要完整动作入参或结果形状时，读取 discover() 的对应条目。',
  '单步用 invoke({ action, args })，多步用 run({ steps })。两者自动进入控制，结束后自动退出。批量修改不同文件时把各文件的 editor.applyEdits 放进同一批次；依赖同一文件的动作按顺序执行。inspect() 只用于确实需要读取实时界面状态的任务。',
  '需要用上一步的返回值决定后续操作时，在同一段 JavaScript 脚本中 await acquire()，执行多步，并在 finally 中 await release()。',
  '搜索与运行命令返回的 job 只在同一次 acquire() 到 release() 之间有效。手动 acquire() 时，同一块临时界面可供连续操作，直到切换操作、显式用 view: { show: false } 收起或 release() 恢复。',
  '把 IDE 返回的 document、control 或 job 引用原样传为 target。读取和执行模式由动作自动选择。只有需要预览时才传 mode: "preview"。',
  'IDE 中可见的源码修改用 editor.applyEdits，可直接复用项目 commit 的 { oldText, newText } 片段。需要落盘时把新的 document 交给 editor.save，批量处理其他文件时可在同一脚本中使用项目工具。',
  '普通修改立即完成。用户要求观看编写过程时，使用 editor.demonstrate，例如 args: { steps: [{ text: "// 初始化\\n", at: { line: 1, column: 1 } }, { pauseMs: 800 }, { text: "let total = 0\\n" }] }。每段写完才提交，按 Esc 只会撤回正在播放的片段。',
  '编辑器打开文件和应用改动时，默认按用户的「自动跟随 Agent 编辑」偏好展示。搜索和命令默认后台执行。用户要看过程或你正在验证 UI 时，给动作传 view: { show: true, holdMs: 1800 }，界面会显示并留出观看时间。需要只改后台时可传 view: { show: false }。修改设置和运行配置默认后台生效，说明入口位置时使用对应的 reveal 动作。聊天侧栏不参与控制。',
  '用户按 Esc 后停止操作，等待用户明确继续。',
]

function operationSchema(method: AgentMethod): OperationSchema {
  const {
    $schema: _dialect,
    definitions: _definitions,
    ...schema
  } = z.toJSONSchema(WorkbenchAgentMethods[method], { target: 'draft-7' }) as OperationSchema & {
    $schema?: string
  }
  // The host validates dynamic action arguments against their registered schema.
  if (method === 'invoke')
    return {
      ...schema,
      properties: {
        ...schema.properties,
        args: {
          type: 'object',
          description:
            'Action-specific arguments from discover(). Omit for an action with no arguments.',
          additionalProperties: true,
        },
      },
    }
  if (method === 'run')
    return {
      ...schema,
      properties: {
        steps: { ...schema.properties?.steps, items: operationSchema('invoke') },
      },
    }
  return schema
}

/** Thin Platform adapter. All dispatch, permissions and effects belong to the same host as MCP. */
export function createWorkbenchAgentModule(
  callWorkbench: WorkbenchAgentPort['call'] | undefined,
  sessionId: string,
  authorize: AuthorizeWorkbenchActions | undefined,
  scope: AgentScope = 'display'
) {
  const background = scope === 'workspace'
  const specifier = background ? WorkbenchWorkspaceModuleId : WorkbenchAgentModuleId
  const namespace = background ? 'workspace' : 'workbench'
  const surface: OperationSurface = {
    specifier,
    namespace,
    revision: '1',
    methods,
    declarations: [
      background
        ? '/** Use discover() for background editor buffers, search and project jobs. Use invoke() for one action or run() for a batch. */'
        : '/** Present and control the Workbench window with user approval. */',
      'declare module "' + specifier + '" {',
      '  type ErrorInfo = { code: string; message: string; recovery: string; details?: object }',
      '  type Reply<T> = { ok: true; value: T; effects?: object[] } | { ok: false; error: ErrorInfo }',
      '  type Ref = { id: string; kind: "panel" | "control" | "group" | "tab" | "document" | "job"; revision: string }',
      '  type Step = { action: string; args?: Record<string, unknown>; target?: Ref; mode?: "read" | "preview" | "apply"; view?: { show?: boolean; holdMs?: number } }',
      '  type Section = "editors" | "layout" | "focus" | "settings" | "jobs" | "controls" | "commands"',
      '  type StateItem = { ref: Ref; parent?: Ref; label: string; role: string; enabled: boolean; visible: boolean; actions: string[]; attributes: Record<string, unknown> }',
      '  type Action = { id: string; summary: string; inputSchema: object; outputSchema: object; targets: Ref["kind"][]; modes: string[] }',
      ...methods.flatMap((method) => [
        `  /** ${WorkbenchAgentMethodDescriptions[method]} */`,
        `  export function ${declarations[method]}`,
      ]),
      '}',
    ].join('\n'),
    template: [
      ...(background
        ? [
            '// Available by default. Use discover() for editor buffers, search, run jobs and configuration actions.',
            '// Use invoke for one action. Use acquire and release in a finally block when job references must survive several calls.',
            "import * as workspace from 'velaros:workbench-workspace'",
            'console.log(await workspace.inspect({ sections: ["editors"] }))',
          ]
        : WorkbenchAgentUsage),
    ].join('\n'),
    operations: Object.fromEntries(
      methods.map((method) => {
        const objectSchema = operationSchema(method)
        const hasInput = !withoutInput.has(method)
        const schema = !hasInput
          ? { type: 'null' }
          : method === 'inspect' || method === 'watch'
            ? { anyOf: [objectSchema, { type: 'null' }] }
            : objectSchema
        return [
          method,
          {
            summary: WorkbenchAgentMethodDescriptions[method],
            input: schema as OperationSchema,
            output: { type: 'object' },
            effects: mutating.has(method) ? 'write' : 'none',
            allowedModes: ['execute'],
            hasInput,
          },
        ]
      })
    ),
  }
  async function execute(method: AgentMethod, input: unknown, call: OperationContext) {
    if (!callWorkbench) {
      call.recordEffect('none')
      return {
        ok: false,
        error: agentError('UNAVAILABLE', 'The Workbench project capability is unavailable.'),
      }
    }
    call.recordEffect(mutating.has(method) ? 'unknown' : 'none')
    const result = await callWorkbench(method, input, call.signal, authorize, scope)
    if (result.ok)
      call.recordEffect(
        method === 'invoke' || method === 'run'
          ? result.effects?.length
            ? 'committed'
            : 'none'
          : mutating.has(method)
            ? 'committed'
            : 'none'
      )
    else if (!result.error.details?.outcome) call.recordEffect('none')
    return result
  }
  return createCapabilityModule({
    surface,
    instanceId: sessionId,
    context: (call) => call,
    implementation: Object.fromEntries(
      methods.map((method) => [
        method,
        withoutInput.has(method)
          ? (call: OperationContext) => execute(method, {}, call)
          : (input: unknown, call: OperationContext) => execute(method, input, call),
      ])
    ),
  })
}
