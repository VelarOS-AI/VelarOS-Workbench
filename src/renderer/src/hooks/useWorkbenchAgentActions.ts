import { useEffect, useRef } from 'react'
import { createTwoFilesPatch } from 'diff'

import {
  type AgentEffect,
  agentError,
  type AgentJson,
  type AgentRef,
  type AgentRendererReceipt,
  type AgentStateItem,
  WorkbenchAgentActions as Actions,
  WorkbenchAgentFailure,
  WorkbenchAgentSettingKeys,
  workbenchAgentActionInScope,
} from '@shared/workbenchAgent'

import type { WorkbenchTerminalSessionView } from '../models/commands/workbenchCommandLines'
import {
  buildWorkbenchRunConfigurationCommand,
  buildWorkbenchRunConfigurationLaunch,
  normalizeWorkbenchNamedRunConfiguration,
  normalizeWorkbenchRunConfigurationCwd,
  readWorkbenchNamedRunConfigurations,
  type WorkbenchNamedRunConfiguration,
} from '../models/commands/workbenchNamedRunConfigurations'
import { readWorkbenchRunSessionExit } from '../models/commands/workbenchRunSessionBridge'
import { readWorkbenchRunTestSummary } from '../models/commands/workbenchRunTestSummary'
import { buildWorkbenchProblemLocations } from '../models/editor/workbenchCodeInsightModel'
import { workbenchEditorFileStateKey } from '../models/editor/workbenchEditorFileStates'
import type { WorkbenchEditorGroup } from '../models/editor/workbenchEditorGroups'
import { isDirtyTab } from '../models/editor/workbenchEditorTabs'
import {
  isWorkbenchPaletteCommandAvailable,
  WORKBENCH_PALETTE_COMMANDS,
  type WorkbenchPaletteCommandId,
} from '../models/layout/workbenchCommandPalette'
import { useWorkbenchCommentStore } from '../models/workbenchCommentStore'
import { getWorkbenchDebugSession } from '../models/debug/workbenchDebugSession'
import type { WorkbenchDebugAction } from '../models/debug/workbenchDebugBridge'
import { readWorkbenchPreferences } from '../models/workbenchPreferences'
import { WorkbenchAgentControls } from '../runtime/workbenchAgentControls'
import { readAgentSetting, updateAgentSetting } from '../runtime/workbenchAgentSettings'
import { useLatest } from '../support/genericHooks'
import type { WorkbenchOpenEditorTab } from '../types/workbenchTypes'
import type { WorkbenchDebuggerLaunchTarget } from '@shared/workbenchDebugger'
import type { WorkbenchRuntimeSelection } from '@shared/workbenchToolchains'

import { useWorkbenchAgentBridge, workbenchAgentPaint } from './useWorkbenchAgentBridge'
import type { WorkbenchCommandPaletteController } from './useWorkbenchCommandPalette'
import type { useWorkbenchController } from './useWorkbenchController'
import type { useWorkbenchEditorNavigationState } from './useWorkbenchEditorNavigationState'
import type { useWorkbenchNamedRunConfigurations } from './useWorkbenchNamedRunConfigurations'
import type { useWorkbenchProjectSearchPanel } from './useWorkbenchProjectSearchPanel'
import type { useWorkbenchSurfaceState } from './useWorkbenchSurfaceState'

type SearchResult = ReturnType<(typeof Actions)['search.results']['output']['parse']>
type SearchJob = {
  leaseId: string
  ref: AgentRef
  kind: 'files' | 'text'
  query: string
  result: SearchResult
  timer: ReturnType<typeof setTimeout>
}
type RunJob = {
  leaseId: string
  ref: AgentRef
  output: string
  truncated: boolean
  running: boolean
}

interface AgentActionsOptions {
  workbench: ReturnType<typeof useWorkbenchController>
  navigation: ReturnType<typeof useWorkbenchEditorNavigationState>
  surface: ReturnType<typeof useWorkbenchSurfaceState>
  search: ReturnType<typeof useWorkbenchProjectSearchPanel>
  runConfigurations: ReturnType<typeof useWorkbenchNamedRunConfigurations>
  commandPalette: WorkbenchCommandPaletteController
  translate(key: string): string
  revealEditor(): void
  revealSearch(): Promise<void>
  showRunConfiguration(id?: string): () => void
}

const PreviewLimit = 12_000
const JobLimit = 32
const ExposedCommands = new Set<WorkbenchPaletteCommandId>([
  'go-to-file',
  'go-to-symbol',
  'find-in-files',
  'navigate-back',
  'navigate-forward',
  'reopen-closed-tab',
  'split-editor-right',
  'focus-left-editor-group',
  'focus-right-editor-group',
  'find-references',
  'call-hierarchy',
  'quick-fix',
  'refactor',
  'reveal-active-file',
  'toggle-project-panel',
  'toggle-problems',
  'toggle-git',
  'toggle-terminal',
  'toggle-git-blame',
  'open-settings',
])

function fail(
  code: Parameters<typeof agentError>[0],
  message: string,
  recovery?: Parameters<typeof agentError>[2]
): never {
  throw new WorkbenchAgentFailure(agentError(code, message, recovery))
}

function receipt(value: AgentJson, effects: AgentEffect[] = []): AgentRendererReceipt {
  return { value, effects }
}

function point(content: string, offset: number) {
  const lines = content.slice(0, offset).split('\n')
  return { line: lines.length, column: lines.at(-1)!.length + 1 }
}

async function waitForCodeEditor(path: string, signal: AbortSignal): Promise<HTMLElement> {
  const deadline = AbortSignal.timeout(2500)
  const wait = AbortSignal.any([signal, deadline])
  while (true) {
    await workbenchAgentPaint(wait).catch(() => {
      signal.throwIfAborted()
      fail('UNAVAILABLE', 'Workbench could not reveal the source editor.')
    })
    const element = visibleCodeEditor(path)
    if (element) return element
  }
}

function visibleCodeEditor(path: string): HTMLElement | undefined {
  const selector = `[data-workbench-code-path="${CSS.escape(path)}"] .cm-content`
  return [...document.querySelectorAll<HTMLElement>(selector)].find(
    (element) => element.getClientRects().length > 0
  )
}

function runConfigValue(configuration: WorkbenchNamedRunConfiguration) {
  return {
    id: configuration.id,
    name: configuration.name,
    command: buildWorkbenchRunConfigurationCommand(configuration),
    cwd: configuration.cwd,
  }
}

function failedRunReference(session: WorkbenchTerminalSessionView): AgentRef | undefined {
  const exit = session.exit
  if (
    session.background ||
    session.isRunning ||
    !session.command ||
    session.launch?.debug ||
    !exit?.runResult ||
    exit.interrupted ||
    exit.exitCode === null ||
    exit.exitCode === 0
  )
    return undefined

  return { kind: 'job', id: session.id, revision: String(exit.runResult.finishedAt) }
}

function findFailedRun(
  sessions: readonly WorkbenchTerminalSessionView[],
  target: AgentRef | undefined
): WorkbenchTerminalSessionView | undefined {
  if (target?.kind !== 'job') return undefined
  const session = sessions.find(({ id }) => id === target.id)
  if (session && failedRunReference(session)?.revision === target.revision) return session
  return undefined
}

export function useWorkbenchAgentActions({
  workbench,
  navigation,
  surface,
  search,
  runConfigurations,
  commandPalette,
  translate,
  revealEditor,
  revealSearch,
  showRunConfiguration,
}: AgentActionsOptions) {
  const project = workbench.activeProject
  const commentStore = useWorkbenchCommentStore()
  const workbenchLatest = useLatest(workbench)
  const editorNavigation = useRef(Promise.resolve())
  const surfaceLatest = useLatest(surface)
  const temporary = useRef<{ leaseId: string; kind: string; restore(): void } | null>(null)
  const documents = useRef(new WeakMap<WorkbenchOpenEditorTab, string>()).current
  const groups = useRef(new WeakMap<WorkbenchEditorGroup, string>()).current
  const searches = useRef(new Map<string, SearchJob>()).current
  const runs = useRef(new Map<string, RunJob>()).current
  const controls = useRef(new WorkbenchAgentControls()).current
  const commandRefs = useRef(new Map<string, WorkbenchPaletteCommandId>()).current
  const earlyOutput = useRef(new Map<string, { data: string; running: boolean }>()).current
  const starting = useRef(false)
  useEffect(
    () =>
      window.velarosWorkbenchTerminal.onOutput((event) => {
        const job = runs.get(event.sessionId)
        if (!job) {
          if (starting.current && earlyOutput.size < 32)
            earlyOutput.set(event.sessionId, {
              data: ((earlyOutput.get(event.sessionId)?.data ?? '') + event.chunk).slice(-32_000),
              running: !event.closed,
            })
          return
        }
        if (event.chunk) {
          const output = job.output + event.chunk
          job.truncated ||= output.length > 32_000
          job.output = output.slice(-32_000)
        }
        if (event.closed) job.running = false
      }),
    [earlyOutput, runs]
  )

  function documentRef(tab: WorkbenchOpenEditorTab): AgentRef {
    let revision = documents.get(tab)
    if (!revision) {
      revision = crypto.randomUUID()
      documents.set(tab, revision)
    }
    return { kind: 'document', id: tab.path, revision }
  }

  function requireDocument(target: AgentRef | undefined): WorkbenchOpenEditorTab {
    const tab = target && workbench.getOpenTab(target.id)
    if (!tab || documentRef(tab).revision !== target?.revision)
      fail('STALE_REFERENCE', 'Refresh the live editor document.', 'refresh')
    return tab
  }

  function groupRef(index: number): AgentRef {
    const group = workbenchLatest.current.editorLayout.groups[index]
    if (!group) fail('STALE_REFERENCE', 'The Workbench editor group closed.', 'refresh')
    let revision = groups.get(group)
    if (!revision) {
      revision = crypto.randomUUID()
      groups.set(group, revision)
    }
    return { kind: 'group', id: String(index), revision }
  }

  function stopLease(leaseId: string): void {
    if (temporary.current?.leaseId === leaseId) restoreSurface()
    for (const [id, job] of searches) {
      if (job.leaseId !== leaseId) continue
      clearTimeout(job.timer)
      searches.delete(id)
    }
    for (const [id, job] of runs) {
      if (job.leaseId === leaseId) runs.delete(id)
    }
  }

  function restoreSurface(): void {
    const current = temporary.current
    temporary.current = null
    current?.restore()
  }

  function showSearch(leaseId: string, job: SearchJob): void {
    if (!temporary.current) {
      const focus = document.activeElement
      temporary.current = {
        leaseId,
        kind: 'search',
        restore: () => {
          surface.setAgentQuickOpenSearch(null)
          if (
            !surfaceLatest.current.isQuickOpenOpen &&
            focus instanceof HTMLElement &&
            focus.isConnected
          )
            focus.focus()
        },
      }
    }
    surface.setAgentQuickOpenSearch({
      query: job.query,
      kind: job.kind,
      matches: job.result.matches,
      searching: job.result.status === 'running',
    })
  }

  function showConsole(leaseId: string): void {
    if (temporary.current) return
    const { activeBottomTool, isCommandPanelCollapsed } = surfaceLatest.current
    const previousRunId = workbenchLatest.current.activeRunSessionId
    const focus = document.activeElement
    temporary.current = {
      leaseId,
      kind: 'console',
      restore: () => {
        const current = surfaceLatest.current
        const active = workbenchLatest.current
        if (
          active.runSessions.some(({ id }) => id === previousRunId) &&
          (runs.has(active.activeRunSessionId ?? '') ||
            active.runSessions.some(
              (session) => session.id === active.activeRunSessionId && failedRunReference(session)
            ))
        )
          active.setActiveRunSessionId(previousRunId)
        if (current.activeBottomTool !== 'run' || current.isCommandPanelCollapsed) return
        current.openBottomTool(activeBottomTool)
        if (isCommandPanelCollapsed) current.collapseCommandPanel()
        if (focus instanceof HTMLElement && focus.isConnected) focus.focus()
      },
    }
    surface.openBottomTool('run')
  }

  async function editInVisibleView<T>(
    tab: WorkbenchOpenEditorTab,
    signal: AbortSignal,
    apply: (element: HTMLElement) => T | Promise<T>,
    position = { line: 1, column: 1 }
  ): Promise<T> {
    const visible = visibleCodeEditor(tab.path)
    if (visible) return apply(visible)
    // The shared editor view can only switch to one background tab at a time.
    const edit = editorNavigation.current.then(async () => {
      signal.throwIfAborted()
      revealEditor()
      await navigation.goToLocation(tab.path, position.line, position.column, {
        revealSource: true,
      })
      return apply(await waitForCodeEditor(tab.path, signal))
    })
    editorNavigation.current = edit.then(
      () => {},
      () => {}
    )
    return edit
  }

  return useWorkbenchAgentBridge(
    project?.rootPath,
    async (request, signal) => {
      signal.throwIfAborted()
      if (request.kind === 'inspect') {
        const items: AgentStateItem[] = []
        if (request.sections.includes('editors')) {
          workbench.editorLayout.groups.forEach((group, index) =>
            items.push({
              ref: groupRef(index),
              label: `Editor ${index + 1}`,
              role: 'editor-group',
              enabled: true,
              visible: true,
              actions: ['editor.open'],
              attributes: { selected: workbench.editorLayout.focusedGroup === index },
            })
          )
          for (const tab of workbench.openTabs)
            items.push({
              ref: documentRef(tab),
              label: tab.path,
              role: 'document',
              enabled: true,
              visible: true,
              actions: [
                'editor.read',
                'editor.applyEdits',
                'editor.demonstrate',
                'editor.save',
                'editor.annotate',
              ],
              attributes: {
                dirty: isDirtyTab(tab),
                selected: tab.path === workbench.selectedFilePath,
              },
            })
        }
        if (request.sections.includes('settings')) {
          for (const key of WorkbenchAgentSettingKeys) {
            const { value, revision } = readAgentSetting(key)
            items.push({
              ref: { kind: 'control', id: key, revision },
              label: key,
              role: 'setting',
              visible: false,
              enabled: true,
              actions: ['settings.read', 'settings.update'],
              attributes: { value },
            })
          }
        }
        if (request.sections.includes('layout')) {
          for (const panel of ['project', 'search', 'problems', 'git', 'terminal', 'run'] as const)
            items.push({
              ref: { kind: 'panel', id: panel, revision: '1' },
              label: panel,
              role: 'panel',
              enabled: true,
              visible:
                panel === surface.activeBottomTool
                  ? !surface.isCommandPanelCollapsed
                  : panel === 'search'
                    ? search.isOpen
                    : panel === 'project' && surface.isFilePanelOpen,
              actions: ['layout.focusPanel'],
              attributes: {},
            })
        }
        if (request.sections.includes('focus')) {
          const active = document.activeElement
          const focused = active?.closest('[data-workbench-agent-private]') ? null : active
          items.push({
            ref: { kind: 'control', id: 'focus', revision: '1' },
            label:
              focused?.getAttribute('aria-label') ?? focused?.tagName.toLowerCase() ?? 'window',
            role: 'focus',
            enabled: true,
            visible: true,
            actions: [],
            attributes: { path: workbench.selectedFilePath },
          })
        }
        if (request.sections.includes('controls')) items.push(...controls.inspect())
        if (request.sections.includes('commands')) {
          commandRefs.clear()
          for (const command of WORKBENCH_PALETTE_COMMANDS) {
            if (!ExposedCommands.has(command.id)) continue
            const enabled = isWorkbenchPaletteCommandAvailable(command.id, commandPalette.context)
            const id = crypto.randomUUID()
            commandRefs.set(id, command.id)
            items.push({
              ref: { kind: 'control', id, revision: enabled ? 'available' : 'unavailable' },
              label: translate(command.labelKey),
              role: 'command',
              enabled,
              visible: true,
              actions: enabled ? ['command.dispatch'] : [],
              attributes: { command: command.id },
            })
          }
        }
        if (request.sections.includes('jobs')) {
          for (const job of [...searches.values(), ...runs.values()]) {
            if (job.leaseId !== request.leaseId) continue
            items.push({
              ref: job.ref,
              label: job.ref.id,
              role: 'job',
              enabled: true,
              visible: true,
              actions: 'result' in job ? ['search.results'] : ['console.output', 'console.stop'],
              attributes: {
                status: 'result' in job ? job.result.status : job.running ? 'running' : 'completed',
              },
            })
          }
          const recentFailures = workbench.runSessions
            .flatMap((session) => {
              const ref = failedRunReference(session)
              return ref ? [{ session, ref }] : []
            })
            .sort((left, right) => Number(right.ref.revision) - Number(left.ref.revision))
            .slice(0, 8)
          for (const { session, ref } of recentFailures) {
            items.push({
              ref,
              label: session.title,
              role: 'job',
              enabled: true,
              visible: !surface.isCommandPanelCollapsed && surface.activeBottomTool === 'run',
              actions: ['console.output', 'console.run'],
              attributes: { status: 'failed', exitCode: session.exit!.exitCode },
            })
          }
        }
        return receipt(
          items.map((item) => ({
            ...item,
            actions: request.background
              ? item.actions.filter((action) => workbenchAgentActionInScope(action, 'workspace'))
              : item.actions,
          }))
        )
      }
      if (request.kind !== 'invoke' || !project)
        fail('UNAVAILABLE', 'The project window is unavailable.')
      const { action, args, target, mode, leaseId, view } = request
      const show = view?.show === true
      const kind = action.startsWith('search.')
        ? 'search'
        : action.startsWith('console.')
          ? 'console'
          : action === 'runConfigurations.reveal'
            ? 'run-configurations'
            : null
      if (
        !request.background &&
        temporary.current &&
        (temporary.current.kind !== kind ||
          view?.show === false ||
          ((action === 'search.start' || action === 'console.run') && !show))
      )
        restoreSurface()
      const windowEffect = (target: string): AgentEffect[] => [{ kind: 'window', target }]
      switch (action) {
        case 'debug.status': {
          const snapshot = getWorkbenchDebugSession().getSnapshot()
          return receipt({
            session: snapshot.session,
            pause: snapshot.pause,
            breakpoints: [...snapshot.breakpointStatuses.values()],
            lastEnd: snapshot.lastEnd,
          } as unknown as AgentJson)
        }
        case 'debug.start': {
          const input = Actions[action].input.parse(args)
          const result = await getWorkbenchDebugSession().start({
            projectRoot: project.rootPath,
            target: input.target as WorkbenchDebuggerLaunchTarget,
            cwd: input.cwd,
            env: input.env,
            runtime: input.runtime as WorkbenchRuntimeSelection | undefined,
            cols: input.cols,
            present: false,
          })
          return receipt(result as unknown as AgentJson, [
            { kind: 'process', target: result.sessionId },
          ])
        }
        case 'debug.control': {
          const input = Actions[action].input.parse(args)
          getWorkbenchDebugSession().runAction(input.action as WorkbenchDebugAction)
          return receipt({ action: input.action })
        }
        case 'debug.stop': {
          await getWorkbenchDebugSession().stop()
          return receipt({ stopped: true })
        }
        case 'debug.variables': {
          const input = Actions[action].input.parse(args)
          return receipt(
            ((await getWorkbenchDebugSession().getVariables(input.objectId)) ?? {
              variables: [],
              truncated: false,
            }) as unknown as AgentJson
          )
        }
        case 'debug.evaluate': {
          const input = Actions[action].input.parse(args)
          return receipt(
            (await getWorkbenchDebugSession().evaluate(input.expression, {
              sideEffectFree: input.sideEffectFree,
            })) as unknown as AgentJson
          )
        }
        case 'editor.open': {
          const input = Actions[action].input.parse(args)
          const groupIndex = input.group && Number(input.group.id)
          if (
            input.group &&
            (input.group.kind !== 'group' ||
              !workbench.editorLayout.groups[groupIndex!] ||
              groupRef(groupIndex!).revision !== input.group.revision)
          )
            fail('STALE_REFERENCE', 'Refresh the Workbench editor groups.', 'refresh')
          const background =
            request.background || !(view?.show ?? readWorkbenchPreferences().agentFollowEditor)
          if (!background) revealEditor()
          const options = { preview: input.preview, groupIndex }
          const opened = background
            ? await workbench.selectFile(input.path, {
                ...options,
                background,
                quiet: true,
                signal,
              })
            : input.location
              ? await navigation.goToLocation(
                  input.path,
                  input.location.line,
                  input.location.column,
                  options
                )
              : await navigation.selectFile(input.path, options)
          signal.throwIfAborted()
          const tab = opened && workbench.getOpenTab(opened)
          if (!tab) fail('UNAVAILABLE', 'The file did not open in Workbench.')
          // The latest group and selected file are published in the same render as the tab.
          await workbenchAgentPaint(AbortSignal.timeout(1000)).catch(() => {})
          const state = workbenchLatest.current
          const group = state.editorLayout.groups.findIndex((entry) =>
            entry.paths.includes(tab.path)
          )
          const ref = documentRef(tab)
          return receipt(
            {
              document: ref,
              tab: { ...ref, kind: 'tab' },
              group: groupRef(Math.max(0, group)),
              selected: state.selectedFilePath === tab.path,
            },
            background ? [] : windowEffect(tab.path)
          )
        }
        case 'editor.read': {
          const tab = requireDocument(target)
          if (tab.file.truncated || tab.file.imagePreview)
            fail('UNAVAILABLE', 'This tab has no complete text buffer.')
          const { from = 0, limit = 32_000 } = Actions[action].input.parse(args)
          const end = Math.min(from + limit, tab.content.length)
          if (from > end) fail('INVALID_ARGUMENT', 'The offset is past the end of the document.')
          return receipt({
            document: documentRef(tab),
            text: tab.content.slice(from, end),
            nextOffset: end < tab.content.length ? end : null,
            dirty: isDirtyTab(tab),
          })
        }
        case 'editor.annotate': {
          const tab = requireDocument(target)
          if (tab.file.truncated || tab.file.imagePreview)
            fail('UNAVAILABLE', 'This tab has no complete text buffer.')
          const { annotations } = Actions[action].input.parse(args)
          const lines = tab.content.split(/\r\n?|\n/u)
          if (
            annotations.some(
              ({ startLine, endLine }) => startLine > endLine || endLine > lines.length
            )
          )
            fail('INVALID_ARGUMENT', 'Explanations must refer to line ranges inside the document.')
          const { endLine } = annotations[0]!
          revealEditor()
          await navigation.goToLocation(tab.path, endLine, lines[endLine - 1]!.length + 1, {
            revealSource: true,
            focus: false,
          })
          await waitForCodeEditor(tab.path, signal)
          signal.throwIfAborted()
          requireDocument(target)
          const added = commentStore.addMany(
            annotations.map(({ startLine, endLine, title, body }, index) => ({
              projectRoot: project.rootPath,
              path: tab.path,
              startLine,
              endLine,
              snippet: lines.slice(startLine - 1, endLine).join('\n'),
              body,
              language: 'text',
              explanation: { title, open: index === 0 },
            }))
          )
          await workbenchAgentPaint(AbortSignal.timeout(1000)).catch(() => {})
          return receipt(
            {
              document: documentRef(tab),
              annotations: annotations.map((annotation, index) => ({
                ...annotation,
                id: added[index]!.id,
              })),
            },
            windowEffect(tab.path)
          )
        }
        case 'editor.applyEdits': {
          const tab = requireDocument(target)
          if (tab.file.truncated || tab.file.imagePreview)
            fail('FORBIDDEN', 'This editor buffer is read-only.')
          const input = Actions[action].input.parse(args)
          const edits = input.edits.map((edit) => {
            if ('from' in edit)
              return { from: edit.from, to: edit.to, insert: edit.text.replaceAll(/\r\n?/gu, '\n') }
            const oldText = edit.oldText.replaceAll(/\r\n?/gu, '\n')
            const from = tab.content.indexOf(oldText)
            if (from === -1 || from !== tab.content.lastIndexOf(oldText))
              fail(
                'CONFLICT',
                'The oldText must match exactly one place in the current buffer.',
                'refresh'
              )
            return {
              from,
              to: from + oldText.length,
              insert: edit.newText.replaceAll(/\r\n?/gu, '\n'),
            }
          })
          let previous = 0
          let next = ''
          for (const edit of edits) {
            if (edit.from < previous || edit.to < edit.from || edit.to > tab.content.length)
              fail('INVALID_ARGUMENT', 'Edits must be ordered, disjoint and inside the buffer.')
            next += tab.content.slice(previous, edit.from) + edit.insert
            previous = edit.to
          }
          next += tab.content.slice(previous)
          if (next.length > 2_000_000)
            fail('INVALID_ARGUMENT', 'The resulting editor buffer is too large.')
          const changed = next !== tab.content
          const diff =
            changed && tab.content.length + next.length <= 256_000
              ? createTwoFilesPatch(tab.path, tab.path, tab.content, next, undefined, undefined, {
                  timeout: 50,
                })
              : undefined
          let current = tab
          if (mode === 'apply' && changed) {
            const { applyWorkbenchAgentEdits, queueWorkbenchAgentReviews } = await import(
              '../models/editor/workbenchCodeMirrorAgentEdits'
            )
            const preferences = readWorkbenchPreferences()
            const undoLabel =
              !request.background && (input.review ?? preferences.agentReviewChanges)
                ? translate('workbench.agentEditUndo')
                : undefined
            const source = request.conversationId
              ? {
                  projectRoot: request.projectRoot,
                  sessionId: request.conversationId,
                  path: tab.path,
                }
              : undefined
            await workbench.captureHistoryDraft(tab, true)
            signal.throwIfAborted()
            requireDocument(target)
            const background = request.background || !(view?.show ?? preferences.agentFollowEditor)
            if (request.background || (background && !visibleCodeEditor(tab.path))) {
              signal.throwIfAborted()
              requireDocument(target)
              const result = workbench.replaceOpenTabContents([
                { path: tab.path, replace: () => next },
              ])
              if (!result.replacedPaths.includes(tab.path))
                fail('FORBIDDEN', 'This editor buffer is read-only.')
              queueWorkbenchAgentReviews(
                workbenchEditorFileStateKey(project.rootPath, tab.path),
                tab.content,
                next,
                edits,
                undoLabel,
                source
              )
            } else {
              await editInVisibleView(
                tab,
                signal,
                (element) => {
                  signal.throwIfAborted()
                  requireDocument(target)
                  applyWorkbenchAgentEdits(
                    element,
                    tab.content,
                    edits,
                    undoLabel,
                    source,
                    !background
                  )
                },
                point(tab.content, edits[0].from)
              )
            }
            current = workbench.getOpenTab(tab.path) ?? tab
          }
          const ref = documentRef(current)
          return receipt(
            {
              document: ref,
              changed,
              dirty: isDirtyTab(mode === 'preview' ? { ...tab, content: next } : current),
              diff: diff?.slice(0, PreviewLimit) ?? '',
              diffTruncated: changed && (diff === undefined || diff.length > PreviewLimit),
            },
            mode === 'apply' && changed
              ? [{ kind: 'buffer', target: tab.path, revision: ref.revision }]
              : []
          )
        }
        case 'editor.demonstrate': {
          const tab = requireDocument(target)
          const input = Actions[action].input.parse(args)
          const { playWorkbenchAgentDemonstration } = await import(
            '../models/editor/workbenchCodeMirrorAgentEdits'
          )
          await workbench.captureHistoryDraft(tab, true)
          signal.throwIfAborted()
          const result = await editInVisibleView(tab, signal, (element) => {
            signal.throwIfAborted()
            requireDocument(target)
            return playWorkbenchAgentDemonstration(element, tab.content, input, signal)
          })
          const ref = documentRef(workbench.getOpenTab(tab.path) ?? tab)
          return receipt(
            { document: ref, ...result },
            result.changed ? [{ kind: 'buffer', target: tab.path, revision: ref.revision }] : []
          )
        }
        case 'editor.save': {
          const tab = requireDocument(target)
          const result = await workbench.saveOpenTabForAgent(tab)
          if (result.status === 'stale' || result.status === 'conflict')
            fail('CONFLICT', 'The file or editor changed before save.', 'refresh')
          if (result.status === 'read-only') fail('FORBIDDEN', 'This editor buffer is read-only.')
          if (result.status === 'failed' || result.status === 'skipped')
            fail('UNAVAILABLE', 'Workbench could not save the requested buffer.', 'lookup')
          const saved = result.status === 'saved'
          const file = saved ? result.file : tab.file
          const ref = documentRef(workbench.getOpenTab(tab.path) ?? tab)
          const response = receipt(
            { document: ref, saved, diskVersion: `${file.modifiedAt}:${file.size}` },
            saved ? [{ kind: 'file', target: tab.path, revision: ref.revision }] : []
          )
          if (
            request.conversationId &&
            saved &&
            result.base &&
            result.base.content !== file.content
          ) {
            response.editorSave = {
              path: file.path,
              before: result.base.content,
              after: file.content,
              savedAt: Date.now(),
            }
          }
          return response
        }
        case 'search.start': {
          const input = Actions[action].input.parse(args)
          if (searches.size >= JobLimit) {
            const completed = [...searches].find(([, job]) => job.result.status !== 'running')
            if (completed) searches.delete(completed[0])
            else fail('BUSY', 'Too many pending Workbench searches.')
          }
          const ref: AgentRef = { kind: 'job', id: crypto.randomUUID(), revision: '1' }
          const job: SearchJob = {
            leaseId,
            ref,
            kind: input.kind,
            query: input.query,
            result: { status: 'running', matches: [], next: null, truncated: false },
            timer: setTimeout(() => {
              if (job.result.status === 'running') job.result.status = 'failed'
            }, 30_000),
          }
          searches.set(ref.id, job)
          if (show) showSearch(leaseId, job)
          try {
            const { searchWorkbenchForAgent } = await import('../runtime/workbenchAgentSearch')
            if (show) await workbenchAgentPaint(signal)
            const result = await searchWorkbenchForAgent(
              project.rootPath,
              input,
              workbenchLatest.current.openTabs,
              ref.id,
              signal
            )
            job.result = { status: 'completed', ...result, next: null }
            if (show) {
              showSearch(leaseId, job)
              await workbenchAgentPaint(signal)
            }
            return receipt({ job: ref, ...result }, show ? windowEffect('search') : [])
          } catch (error) {
            searches.delete(ref.id)
            if (temporary.current?.leaseId === leaseId && temporary.current.kind === 'search')
              restoreSurface()
            throw error
          } finally {
            clearTimeout(job.timer)
          }
        }
        case 'search.results': {
          const job = target && searches.get(target.id)
          if (!job || job.leaseId !== leaseId || job.ref.revision !== target?.revision)
            fail('STALE_REFERENCE', 'The Workbench search job is unavailable.', 'refresh')
          const { after, limit = 50 } = Actions[action].input.parse(args)
          const start = after ? Number(after.split(':').at(-1)) : 0
          if (
            !Number.isSafeInteger(start) ||
            start < 0 ||
            (after && after !== `${job.ref.id}:${start}`)
          )
            fail('CURSOR_EXPIRED', 'Refresh search pagination.', 'refresh')
          const matches = job.result.matches.slice(start, start + limit)
          if (show) {
            showSearch(leaseId, job)
            await workbenchAgentPaint(signal)
          }
          return receipt(
            {
              ...job.result,
              matches,
              next:
                start + matches.length < job.result.matches.length
                  ? `${job.ref.id}:${start + matches.length}`
                  : null,
            },
            show ? windowEffect('search') : []
          )
        }
        case 'settings.read':
          return receipt(readAgentSetting(Actions[action].input.parse(args).key))
        case 'settings.update':
          return updateAgentSetting(Actions[action].input.parse(args), mode === 'apply')
        case 'settings.reveal':
          return receipt(Actions[action].input.parse(args))
        case 'ui.perform': {
          controls.perform(target!, Actions[action].input.parse(args))
          return receipt({ performed: true }, windowEffect(target!.id))
        }
        case 'command.dispatch': {
          const command = target && commandRefs.get(target.id)
          if (!command) fail('STALE_REFERENCE', 'Refresh the Workbench command list.', 'refresh')
          if (
            target?.revision !== 'available' ||
            !isWorkbenchPaletteCommandAvailable(command, commandPalette.context)
          )
            fail('STALE_REFERENCE', 'The IDE command is no longer available.', 'refresh')
          if (command === 'go-to-file') surface.openQuickOpen()
          else if (command === 'go-to-line')
            fail('FORBIDDEN', 'Use an editor location to go to a line.')
          else if (command === 'go-to-symbol') surface.openSymbolOutline()
          else commandPalette.run(command)
          return receipt({ dispatched: true, command }, windowEffect(command))
        }
        case 'layout.focusPanel': {
          const { panel } = Actions[action].input.parse(args)
          if (panel === 'search') await revealSearch()
          else if (panel === 'project') {
            surface.setActiveLeftTool('project')
            if (!surface.isFilePanelOpen) surface.toggleFilePanel()
          } else surface.openBottomTool(panel)
          await workbenchAgentPaint(signal)
          return receipt({ panel }, windowEffect(panel))
        }
        case 'runConfigurations.list': {
          return receipt({
            configurations: runConfigurations.configurations
              .filter(({ storage }) => storage !== 'temporary')
              .map(runConfigValue),
          })
        }
        case 'runConfigurations.reveal': {
          const { id } = Actions[action].input.parse(args)
          if (id && !runConfigurations.configurations.some((entry) => entry.id === id))
            fail('UNAVAILABLE', 'The named configuration is unavailable.')
          if (view?.show === false) return receipt(id ? { id } : {})
          const restore = showRunConfiguration(id)
          temporary.current ??= { leaseId, kind: 'run-configurations', restore }
          await workbenchAgentPaint(signal)
          return receipt(id ? { id } : {}, windowEffect('run-configurations'))
        }
        case 'runConfigurations.configure': {
          const input = Actions[action].input.parse(args)
          const configurations = readWorkbenchNamedRunConfigurations(project.id)
          if (
            input.id &&
            !configurations.some(
              ({ id, type, storage }) => id === input.id && type === 'command' && !storage
            )
          )
            fail('UNAVAILABLE', 'The named command configuration is unavailable.')
          if (!input.id && configurations.length >= 50)
            fail('BUSY', 'The project has reached its run configuration limit.')
          const cwd = normalizeWorkbenchRunConfigurationCwd(input.cwd ?? '')
          const configuration =
            cwd !== null &&
            normalizeWorkbenchNamedRunConfiguration({
              ...input,
              id: input.id ?? crypto.randomUUID(),
              cwd,
              type: 'command',
              env: configurations.find(({ id }) => id === input.id)?.env ?? {},
            })
          if (!configuration)
            fail('INVALID_ARGUMENT', 'Invalid startup command or working directory.')
          signal.throwIfAborted()
          const next = input.id
            ? configurations.map((entry) => (entry.id === input.id ? configuration : entry))
            : [...configurations, configuration]
          signal.throwIfAborted()
          if (!runConfigurations.saveConfigurations(next))
            fail('INTERNAL', 'Workbench could not save the startup command.')
          return receipt({ configuration: runConfigValue(configuration) }, [
            { kind: 'setting', target: configuration.name },
          ])
        }
        case 'console.run': {
          if (runs.size >= JobLimit) fail('BUSY', 'Too many Workbench run jobs in this lease.')
          const input = Actions[action].input.parse(args)
          const configurations = 'configurationId' in input ? runConfigurations.configurations : []
          const configuration =
            'configurationId' in input
              ? configurations.find(({ id }) => id === input.configurationId)
              : undefined
          if ('configurationId' in input && !configuration)
            fail('CONFLICT', 'Refresh the Workbench run configuration.', 'refresh')
          if (show) showConsole(leaseId)
          if (show) await workbenchAgentPaint(signal)
          if (
            configuration &&
            JSON.stringify(readWorkbenchNamedRunConfigurations(project.id)) !==
              JSON.stringify(configurations)
          )
            fail('CONFLICT', 'Refresh the Workbench run configuration.', 'refresh')
          const failedRun =
            'failedRun' in input
              ? findFailedRun(workbenchLatest.current.runSessions, input.failedRun)
              : undefined
          const command =
            'command' in input
              ? input.command
              : configuration
                ? buildWorkbenchRunConfigurationCommand(configuration)
                : failedRun?.command
          if (!command) fail('STALE_REFERENCE', 'Refresh the failed Workbench run.', 'refresh')
          signal.throwIfAborted()
          starting.current = true
          try {
            const id = await workbench.launchRunSession(
              command,
              configuration?.name ?? failedRun?.title,
              configuration
                ? buildWorkbenchRunConfigurationLaunch(configuration)
                : failedRun?.launch,
              !show
            )
            if (!id) fail('UNAVAILABLE', 'Workbench could not start the command.')
            const ref: AgentRef = { kind: 'job', id, revision: '1' }
            const early = earlyOutput.get(id)
            if (!signal.aborted)
              runs.set(id, {
                leaseId,
                ref,
                output: early?.data ?? '',
                running: early?.running ?? true,
                truncated: (early?.data.length ?? 0) >= 32_000,
              })
            return receipt({ job: ref }, [{ kind: 'process', target: id }])
          } finally {
            starting.current = false
            earlyOutput.clear()
          }
        }
        case 'console.stop': {
          const job = target && runs.get(target.id)
          if (!job || job.leaseId !== leaseId || job.ref.revision !== target?.revision)
            fail('STALE_REFERENCE', 'The Workbench run job is unavailable.', 'refresh')
          const result = await window.velarosWorkbenchTerminal.stopSession({
            sessionId: job.ref.id,
          })
          if (!result.ok) fail('UNAVAILABLE', 'Workbench could not stop the command.', 'lookup')
          job.running = false
          return receipt({ stopped: true }, [{ kind: 'process', target: job.ref.id }])
        }
        case 'console.output': {
          const sessions = workbenchLatest.current.runSessions
          const storedJob = target && runs.get(target.id)
          const job =
            storedJob?.leaseId === leaseId && storedJob.ref.revision === target?.revision
              ? storedJob
              : undefined
          const session = job
            ? sessions.find(({ id }) => id === job.ref.id)
            : findFailedRun(sessions, target)
          const sessionId = job?.ref.id ?? session?.id
          if (!sessionId)
            fail('STALE_REFERENCE', 'The Workbench run job is unavailable.', 'refresh')
          const { limit = 50 } = Actions[action].input.parse(args)
          if (show) {
            showConsole(leaseId)
            workbench.setActiveRunSessionId(sessionId)
            await workbenchAgentPaint(signal)
          }
          const exit = session?.exit ?? readWorkbenchRunSessionExit(sessionId)
          const result = exit?.runResult
          const output = result?.output ?? job?.output ?? ''
          const lines = output.slice(-32_000).split(/\r?\n/u)
          const finishedSession = session && exit && { ...session, exit, isRunning: false }
          const problems = finishedSession
            ? buildWorkbenchProblemLocations({
                runSessions: [finishedSession],
                openTabs: [],
                selectedFilePath: null,
              })
                .slice(0, 20)
                .map(({ path, line, column, severity, excerpt }) => ({
                  path,
                  line,
                  column,
                  severity,
                  message: excerpt,
                }))
            : []
          const tests = finishedSession && readWorkbenchRunTestSummary(finishedSession)
          return receipt(
            {
              running: !exit && (job?.running ?? false),
              lines: lines.slice(-limit),
              truncated:
                (result?.truncated ?? job?.truncated ?? false) ||
                output.length > 32_000 ||
                lines.length > limit,
              ...(exit && {
                exit: {
                  code: exit.exitCode,
                  interrupted: exit.interrupted,
                  problems,
                  ...(tests && { tests: { ...tests } }),
                },
              }),
            },
            show ? windowEffect('run') : []
          )
        }
      }
    },
    false,
    stopLease
  )
}
