import { z } from 'zod'

export const WorkbenchAgentChannels = {
  request: 'workbench-app:agent:request',
  reply: 'workbench-app:agent:reply',
  cancel: 'workbench-app:agent:cancel',
  control: 'workbench-app:agent:control',
  resume: 'workbench-app:agent:resume',
  editUndone: 'workbench-app:agent:edit-undone',
  workspaceReleased: 'workbench-app:agent:workspace-released',
} as const

const id = z.string().min(1).max(256)
const pageSize = z.number().int().min(1).max(200)
const offset = z.number().int().min(0).max(10_000_000)
const maxWait = z.number().int().min(0).max(30_000)

export const agentRef = z.strictObject({
  id: z.string().min(1).max(4096),
  kind: z.enum(['panel', 'control', 'group', 'tab', 'document', 'job']),
  revision: id,
})
export const agentJsonObject = z.record(z.string(), z.json())
export const agentMode = z.enum(['read', 'preview', 'apply'])
const agentView = z.strictObject({
  show: z
    .boolean()
    .optional()
    .describe(
      'Override whether to show the operation in the IDE. Searches and commands run in the background by default.'
    ),
  holdMs: z
    .number()
    .int()
    .min(0)
    .max(10_000)
    .optional()
    .describe('Pause after the operation. A visible action defaults to 1200 ms.'),
})
export type AgentView = z.infer<typeof agentView>
export const agentSections = z.enum([
  'layout',
  'editors',
  'focus',
  'settings',
  'jobs',
  'controls',
  'commands',
])

const invokeInput = z.strictObject({
  action: id.describe('Registered action ID from discover(), such as editor.open.'),
  target: agentRef
    .optional()
    .describe('Copy the full reference returned by Workbench when the action requires one.'),
  args: agentJsonObject
    .optional()
    .describe(
      'Action-specific arguments. See the action inputSchema in discover(). Omit for actions with no arguments.'
    ),
  mode: agentMode
    .optional()
    .describe(
      'Read or apply by default, based on the action. Set preview to review a supported change before applying it.'
    ),
  view: agentView
    .optional()
    .describe('Optional IDE presentation. For example, { show: true, holdMs: 1800 }.'),
})

export const WorkbenchAgentMethods = {
  discover: z.strictObject({}),
  acquire: z.strictObject({}),
  inspect: z.strictObject({
    sections: z
      .array(agentSections)
      .min(1)
      .max(7)
      .optional()
      .describe(
        'Snapshot sections. Defaults to editors, layout and focus. Use controls or commands for clickable controls and IDE commands.'
      ),
    after: id.optional().describe('Pass the previous snapshot’s next cursor to continue it.'),
    limit: pageSize.optional(),
  }),
  invoke: invokeInput,
  run: z.strictObject({
    steps: z
      .array(invokeInput)
      .min(1)
      .max(30)
      .describe(
        'Steps run in order. Consecutive edits or saves targeting different files may run together. A failed group stops the remaining steps.'
      ),
  }),
  watch: z.strictObject({
    after: id
      .optional()
      .describe('Pass next from the previous watch result. Omit to read the current event buffer.'),
    waitMs: maxWait
      .optional()
      .describe('Wait this many milliseconds if there are no newer events.'),
    limit: pageSize.optional(),
  }),
  release: z.strictObject({}),
}

export type AgentMethod = keyof typeof WorkbenchAgentMethods
export const WorkbenchAgentMethodDescriptions: Record<AgentMethod, string> = {
  discover: 'List action IDs, argument schemas, target types and results. No arguments.',
  acquire:
    'Open a control scope only for JavaScript workflows that need to use one action result in another. Call release() in finally.',
  inspect:
    'Read IDE state. Omit sections for editors, layout and focus. Use sections ["controls", "commands"] for UI controls and commands, or ["jobs"] for console jobs and recent failed project runs.',
  invoke:
    'Enter control, execute one action, and automatically exit. Example: { action: "editor.open", args: { path: "src/main.ts" } }.',
  run: 'Enter control for a batch of steps and automatically exit. Consecutive edits or saves on distinct files may run together. Results are in input order.',
  watch:
    'Read control and action events. Omit after on the first call, then pass the previous next cursor. Stop on USER_ESCAPE.',
  release: 'Return control to the user. No arguments.',
}
export type AgentInput<K extends AgentMethod> = z.infer<(typeof WorkbenchAgentMethods)[K]>
export type AgentJson = z.infer<ReturnType<typeof z.json>>
export type AgentObject = z.infer<typeof agentJsonObject>
export type AgentRef = z.infer<typeof agentRef>
export type AgentMode = z.infer<typeof agentMode>

export const WorkbenchAgentSettingKeys = [
  'theme',
  'density',
  'editorFontSize',
  'editorWordWrap',
  'editorShowTypeHints',
  'editorPreviewTabs',
  'agentReviewChanges',
  'agentFollowEditor',
] as const
export type AgentSettingKey = (typeof WorkbenchAgentSettingKeys)[number]
const settingKey = z.enum(WorkbenchAgentSettingKeys)
const jobStatus = z.enum(['running', 'completed', 'cancelled', 'failed'])
const settingValue = z.union([z.string().max(64), z.boolean(), z.number()])
const setting = z.strictObject({ key: settingKey, value: settingValue, revision: id })
const searchMatch = z.strictObject({
  path: z.string(),
  line: z.number().optional(),
  column: z.number().optional(),
  preview: z.string().optional(),
})
export type AgentSearchMatch = z.infer<typeof searchMatch>
const runConfiguration = z.strictObject({
  id,
  name: z.string(),
  command: z.string(),
  cwd: z.string(),
})
const explanation = z.strictObject({
  startLine: offset.min(1),
  endLine: offset.min(1),
  title: z.string().trim().max(120).optional(),
  body: z.string().trim().min(1).max(4000),
})
const annotation = explanation.extend({ id })
const editorPosition = z.strictObject({ line: offset.min(1), column: offset.min(1) })

function action<I extends z.ZodType, O extends z.ZodType>(
  summary: string,
  input: I,
  output: O,
  modes: AgentMode[],
  targets: Array<AgentRef['kind']>,
  effects: Array<'window' | 'workspace' | 'profile' | 'external'>
) {
  return { summary, input, output, modes, targets, effects }
}

export const WorkbenchAgentActions = {
  'editor.open': action(
    'Open a project file in the visible editor.',
    z.strictObject({
      path: z
        .string()
        .min(1)
        .max(4096)
        .describe('File path relative to the open project, e.g. src/main.ts.'),
      group: agentRef.optional(),
      location: editorPosition
        .optional()
        .describe('One-based line and column. Omit to open the tab without specifying a position.'),
      preview: z.boolean().optional(),
    }),
    z.strictObject({ tab: agentRef, document: agentRef, group: agentRef, selected: z.boolean() }),
    ['apply'],
    [],
    ['window']
  ),
  'editor.read': action(
    'Read the live editor buffer, including unsaved changes.',
    z.strictObject({
      from: offset.optional(),
      limit: z.number().int().min(1).max(64_000).optional(),
    }),
    z.strictObject({
      document: agentRef,
      text: z.string(),
      nextOffset: offset.nullable(),
      dirty: z.boolean(),
    }),
    ['read'],
    ['document'],
    []
  ),
  'editor.applyEdits': action(
    'Apply edits immediately to a live buffer. Each review block can be undone in the editor.',
    z.strictObject({
      edits: z
        .array(
          z.union([
            z.strictObject({ from: offset, to: offset, text: z.string().max(128_000) }),
            z.strictObject({
              oldText: z.string().min(1).max(128_000),
              newText: z.string().max(128_000),
            }),
          ])
        )
        .min(1)
        .max(100)
        .describe(
          'Ordered, non-overlapping edits. Pass { oldText, newText } for a unique buffer excerpt or { from, to, text } for UTF-16 offsets.'
        ),
      review: z
        .boolean()
        .optional()
        .describe(
          'Show a diff block with Undo for each change. Defaults to the IDE Control setting.'
        ),
    }),
    z.strictObject({
      document: agentRef,
      changed: z.boolean(),
      dirty: z.boolean(),
      diff: z.string(),
      diffTruncated: z.boolean(),
    }),
    ['preview', 'apply'],
    ['document'],
    ['window', 'workspace']
  ),
  'editor.save': action(
    'Save the specified editor buffer through the normal file save flow.',
    z.strictObject({}),
    z.strictObject({ document: agentRef, saved: z.boolean(), diskVersion: z.string() }),
    ['apply'],
    ['document'],
    ['workspace']
  ),
  'editor.demonstrate': action(
    'Play a scripted coding demonstration in the visible editor. Use only when the user wants to watch the writing process.',
    z.strictObject({
      steps: z
        .array(
          z.union([
            z.strictObject({
              text: z.string().max(4000).describe('Text to type, including comments and newlines.'),
              at: editorPosition
                .optional()
                .describe(
                  'One-based position in the buffer after previous steps. Defaults to the current caret.'
                ),
              replace: offset
                .optional()
                .describe(
                  'How many UTF-16 code units to replace after the insertion point. Defaults to zero.'
                ),
              intervalMs: z
                .number()
                .int()
                .min(16)
                .max(500)
                .optional()
                .describe('Milliseconds per character. Defaults to 55.'),
            }),
            z.strictObject({ pauseMs: z.number().int().min(1).max(10_000) }),
          ])
        )
        .min(1)
        .max(40),
    }),
    z.strictObject({ document: agentRef, completedSteps: z.number().int(), changed: z.boolean() }),
    ['apply'],
    ['document'],
    ['window', 'workspace']
  ),
  'editor.annotate': action(
    'Attach read-only code explanation bubbles and open the first one in the editor. Line ranges are 1-based and inclusive.',
    z.strictObject({ annotations: z.array(explanation).min(1).max(30) }),
    z.strictObject({ document: agentRef, annotations: z.array(annotation) }),
    ['apply'],
    ['document'],
    ['window']
  ),
  'search.start': action(
    'Search files or contents. Set view.show to use the global search popup. Use the returned job with search.results in the same control scope.',
    z.strictObject({
      kind: z.enum(['files', 'text']),
      query: z.string().trim().min(1).max(2000),
      include: z.array(id).max(20).optional(),
      exclude: z.array(id).max(20).optional(),
      regex: z.boolean().optional(),
      caseSensitive: z.boolean().optional(),
    }),
    z.strictObject({ job: agentRef, matches: z.array(searchMatch), truncated: z.boolean() }),
    ['apply'],
    [],
    ['window']
  ),
  'search.results': action(
    'Read a page of results from a project search.',
    z.strictObject({ after: id.optional(), limit: pageSize.optional() }),
    z.strictObject({
      status: jobStatus,
      matches: z.array(searchMatch),
      next: id.nullable(),
      truncated: z.boolean(),
    }),
    ['read'],
    ['job'],
    []
  ),
  'settings.read': action(
    'Read a supported Workbench profile setting.',
    z.strictObject({ key: settingKey }),
    setting,
    ['read'],
    [],
    []
  ),
  'settings.update': action(
    'Apply a Workbench profile setting in the background.',
    z.strictObject({
      key: settingKey,
      value: settingValue,
      expectedRevision: id
        .optional()
        .describe(
          'Use revision from settings.read if the setting must still have the value you read.'
        ),
    }),
    setting.extend({ before: settingValue, changed: z.boolean() }),
    ['preview', 'apply'],
    [],
    ['profile']
  ),
  'settings.reveal': action(
    'Show the location of a setting in the Settings window. Use when the user asks where to find it.',
    z.strictObject({ key: settingKey }),
    z.strictObject({ key: settingKey }),
    ['apply'],
    [],
    ['window']
  ),
  'layout.focusPanel': action(
    'Reveal an existing Workbench panel.',
    z.strictObject({
      panel: z.enum(['project', 'search', 'problems', 'git', 'terminal', 'run']),
    }),
    z.strictObject({ panel: z.string() }),
    ['apply'],
    [],
    ['window']
  ),
  'ui.perform': action(
    'Interact with an exposed UI control from inspect({sections:["controls"]}).',
    z.discriminatedUnion('verb', [
      z.strictObject({
        verb: z.literal('click'),
        count: z.union([z.literal(1), z.literal(2)]).optional(),
      }),
      z.strictObject({ verb: z.literal('focus') }),
      z.strictObject({ verb: z.literal('fill'), value: z.string().max(2000) }),
      z.strictObject({
        verb: z.literal('press'),
        key: z.enum([
          'Enter',
          'Space',
          'ArrowUp',
          'ArrowDown',
          'ArrowLeft',
          'ArrowRight',
          'Home',
          'End',
        ]),
      }),
      z.strictObject({ verb: z.literal('scroll'), top: z.number().int().min(-10_000).max(10_000) }),
    ]),
    z.strictObject({ performed: z.boolean() }),
    ['apply'],
    ['control'],
    ['window']
  ),
  'command.dispatch': action(
    'Dispatch an available IDE command from inspect({sections:["commands"]}).',
    z.strictObject({}),
    z.strictObject({ dispatched: z.literal(true), command: z.string() }),
    ['apply'],
    ['control'],
    ['window']
  ),
  'console.run': action(
    'Start a command or repeat a failed project run with its original target, working directory and environment. To verify a repair, save the edited files with editor.save first, pass the failed run reference from inspect({sections:["jobs"]}), then read console.output until running is false and check the exit code. Use view.show to open the Run console.',
    z.union([
      z.strictObject({ command: z.string().trim().min(1).max(4000) }),
      z.strictObject({ configurationId: id.describe('ID from runConfigurations.list.') }),
      z.strictObject({
        failedRun: agentRef.describe('Failed project run reference from inspect.'),
      }),
    ]),
    z.strictObject({ job: agentRef }),
    ['apply'],
    [],
    ['window', 'external']
  ),
  'console.output': action(
    'Read output, exit status, project-relative failure locations and any test counts for a console job or a failed project run from inspect.',
    z.strictObject({ limit: pageSize.optional() }),
    z.strictObject({
      running: z.boolean(),
      lines: z.array(z.string()),
      truncated: z.boolean(),
      exit: z
        .strictObject({
          code: z.number().int().nullable(),
          interrupted: z.boolean(),
          problems: z.array(
            z.strictObject({
              path: z.string(),
              line: z.number().int().positive(),
              column: z.number().int().positive(),
              severity: z.enum(['error', 'warning', 'hint']),
              message: z.string(),
            })
          ),
          tests: z
            .strictObject({ passed: z.number(), failed: z.number(), skipped: z.number() })
            .optional(),
        })
        .optional(),
    }),
    ['read'],
    ['job'],
    []
  ),
  'console.stop': action(
    'Stop an Agent-started Run console job.',
    z.strictObject({}),
    z.strictObject({ stopped: z.boolean() }),
    ['apply'],
    ['job'],
    ['external']
  ),
  'runConfigurations.list': action(
    'List named project run commands and their IDs.',
    z.strictObject({}),
    z.strictObject({ configurations: z.array(runConfiguration) }),
    ['read'],
    [],
    []
  ),
  'runConfigurations.configure': action(
    'Save a named project startup command in the background.',
    z.strictObject({
      id: id.optional().describe('Omit to create a configuration. Use an existing ID to edit it.'),
      name: z.string().trim().min(1).max(80),
      command: z.string().trim().min(1).max(4000),
      cwd: z.string().max(1000).optional(),
    }),
    z.strictObject({ configuration: runConfiguration }),
    ['apply'],
    [],
    ['workspace']
  ),
  'runConfigurations.reveal': action(
    'Show Run Configurations, optionally selecting a configuration by ID. Use when the user asks where to find it.',
    z.strictObject({ id: id.optional() }),
    z.strictObject({ id: id.optional() }),
    ['apply'],
    [],
    ['window']
  ),
  'debug.status': action(
    'Read the current debug session and pause state without opening the debug panel.',
    z.strictObject({}),
    z.record(z.string(), z.json()),
    ['read'],
    [],
    []
  ),
  'debug.start': action(
    'Start a background debug session for the current project.',
    z.strictObject({
      target: z.record(z.string(), z.json()),
      cwd: z.string().max(1000).optional(),
      env: z.record(z.string(), z.string()).optional(),
      runtime: z.record(z.string(), z.json()).optional(),
      cols: z.number().int().min(1).max(500).optional(),
    }),
    z.record(z.string(), z.json()),
    ['apply'],
    [],
    ['external']
  ),
  'debug.control': action(
    'Continue, pause or step through a background debug session.',
    z.strictObject({
      action: z.enum(['continue', 'pause', 'step-into', 'step-out', 'step-over']),
    }),
    z.record(z.string(), z.json()),
    ['apply'],
    [],
    ['external']
  ),
  'debug.stop': action(
    'Stop a background debug session and its process tree.',
    z.strictObject({}),
    z.record(z.string(), z.json()),
    ['apply'],
    [],
    ['external']
  ),
  'debug.variables': action(
    'Read variables from a paused debug scope.',
    z.strictObject({ objectId: z.string().min(1).max(512) }),
    z.record(z.string(), z.json()),
    ['read'],
    [],
    []
  ),
  'debug.evaluate': action(
    'Evaluate an expression in the selected debug frame.',
    z.strictObject({
      expression: z.string().trim().min(1).max(10_000),
      sideEffectFree: z.boolean().optional(),
    }),
    z.record(z.string(), z.json()),
    ['read'],
    [],
    []
  ),
}

export type AgentAction = keyof typeof WorkbenchAgentActions
export type AgentScope = 'display' | 'workspace'

const WorkspaceActions: ReadonlySet<AgentAction> = new Set([
  'editor.open',
  'editor.read',
  'editor.applyEdits',
  'editor.save',
  'search.start',
  'search.results',
  'settings.read',
  'settings.update',
  'console.run',
  'console.output',
  'console.stop',
  'runConfigurations.list',
  'runConfigurations.configure',
  'debug.status',
  'debug.start',
  'debug.control',
  'debug.stop',
  'debug.variables',
  'debug.evaluate',
])

const WorkspaceSections = new Set(['editors', 'jobs', 'settings'])
const DisplayActions: ReadonlySet<AgentAction> = new Set([
  'editor.open',
  'editor.annotate',
  'editor.demonstrate',
  'search.start',
  'console.run',
  'settings.reveal',
  'runConfigurations.reveal',
  'layout.focusPanel',
  'ui.perform',
  'command.dispatch',
  'search.results',
  'console.output',
  'console.stop',
])

export function workbenchAgentActionInScope(action: AgentAction, scope?: AgentScope): boolean {
  return scope === 'workspace'
    ? WorkspaceActions.has(action)
    : scope === 'display'
      ? DisplayActions.has(action)
      : true
}

export function workbenchAgentSectionInScope(
  section: z.infer<typeof agentSections>,
  scope?: AgentScope
): boolean {
  return scope !== 'workspace' || WorkspaceSections.has(section)
}
export type AgentErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UNSUPPORTED_ACTION'
  | 'UNAVAILABLE'
  | 'FORBIDDEN'
  | 'BUSY'
  | 'PAUSED'
  | 'LEASE_EXPIRED'
  | 'STALE_REFERENCE'
  | 'CONFLICT'
  | 'CURSOR_EXPIRED'
  | 'DENIED'
  | 'CANCELLED'
  | 'DEADLINE_EXCEEDED'
  | 'INTERNAL'

export interface AgentError {
  code: AgentErrorCode
  message: string
  recovery: 'none' | 'refresh' | 'lookup' | 'user_action'
  details?: AgentObject
}

export type AgentReply<T = AgentJson> =
  | { ok: true; value: T; effects?: AgentEffect[] }
  | { ok: false; error: AgentError }

export interface AgentEffect {
  kind: 'window' | 'buffer' | 'file' | 'setting' | 'process'
  target: string
  revision?: string
}

export interface AgentProgress {
  action: AgentAction
  mode: AgentMode
  target?: string
  args: AgentObject
  status: 'succeeded' | 'failed' | 'interrupted' | 'not_started'
  effects?: AgentEffect[]
  details?: AgentObject
}

export type AgentSettlement =
  | { id: string; status: 'succeeded'; value: AgentJson; effects: AgentEffect[] }
  | {
      id: string
      status: 'failed' | 'cancelled' | 'denied' | 'timed_out'
      outcome: 'none' | 'partial' | 'unknown'
      effects: AgentEffect[]
      error: AgentError
    }

export type AgentOperation = { id: string; status: 'queued' | 'running' } | AgentSettlement

export type AgentPause = { eventId: string; reason: 'USER_ESCAPE' }
export type AgentEvent =
  | {
      kind: 'control.acquired' | 'control.released' | 'control.revoked'
      reason?: string
    }
  | ({ kind: 'control.paused' | 'control.resumable' } & AgentPause)
  | { kind: 'operation.changed'; operation: AgentOperation }

export interface AgentStateItem {
  ref: AgentRef
  parent?: AgentRef
  label: string
  role: string
  enabled: boolean
  visible: boolean
  actions: AgentAction[]
  attributes: AgentObject
}

export type AgentRendererRequest = {
  token: string
  leaseId: string
  projectRoot: string
  background?: boolean
} & (
  | { kind: 'show'; clientName: string }
  | { kind: 'inspect'; sections: NonNullable<AgentInput<'inspect'>['sections']> }
  | {
      kind: 'invoke'
      action: AgentAction
      mode: AgentMode
      target?: AgentRef
      args: AgentObject
      conversationId?: string
      view?: AgentView
    }
  | { kind: 'settings'; key: AgentSettingKey }
)

export type AgentEditorSave = { path: string; before: string; after: string; savedAt: number }
export type AgentRendererReceipt = {
  value: AgentJson
  effects: AgentEffect[]
  editorSave?: AgentEditorSave
}
export const agentEditUndoNotice = z.strictObject({
  projectRoot: z.string().min(1).max(4096),
  sessionId: id,
  path: z.string().min(1).max(4096),
  line: offset.min(1),
  column: offset.min(1),
  rejected: z.string().max(1000),
  restored: z.string().max(1000),
  truncated: z.boolean(),
})
export type AgentEditUndoNotice = z.infer<typeof agentEditUndoNotice>
export type AgentControlState =
  | { kind: 'active'; leaseId: string; clientName: string }
  | { kind: 'paused'; leaseId: string; clientName: string; resumeInChat?: boolean }
  | { kind: 'closed'; leaseId: string }

export interface WorkbenchAgentBridge {
  onRequest(listener: (request: AgentRendererRequest) => void): () => void
  onCancel(listener: (token: string) => void): () => void
  onControl(listener: (state: AgentControlState) => void): () => void
  onWorkspaceReleased(listener: (leaseId: string) => void): () => void
  reply(token: string, reply: AgentReply<AgentRendererReceipt>): void
  resume(leaseId: string): void
  editUndone(notice: AgentEditUndoNotice): void
}

export function agentError(
  code: AgentErrorCode,
  message: string,
  recovery: AgentError['recovery'] = 'none',
  details?: AgentObject
): AgentError {
  const error: AgentError = { code, message, recovery }
  if (details) error.details = details
  return error
}

export function hasWorkbenchAgentControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0)!
    if (code < 32 || code === 127) return true
  }
  return false
}

export class WorkbenchAgentFailure extends Error {
  constructor(
    readonly error: AgentError,
    readonly outcome: 'none' | 'partial' | 'unknown' = 'none'
  ) {
    super(error.message)
  }
}
