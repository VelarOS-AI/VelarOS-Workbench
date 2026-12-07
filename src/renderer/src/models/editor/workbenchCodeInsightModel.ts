import { isPresent } from '@velaros-ai/velaros/core'

import {
  type WorkbenchLanguageServiceDiagnostic,
  type WorkbenchRunCommandResult,
} from '@shared/contracts/workbench'

import type { WorkbenchOpenEditorTab } from '../../types/workbenchTypes'
import type { WorkbenchTerminalSessionView } from '../commands/workbenchCommandLines'
import { workbenchVelarCliArguments } from '../commands/workbenchVelarFileCommand'
import {
  parseWorkbenchTerminalCwdReport,
  resolveWorkbenchTerminalLinkPath,
  toWorkbenchProjectRelativePath,
} from '../commands/workbenchTerminalFileLinks'

import { isWorkbenchUnusedVariableDiagnosticCode } from './workbenchCodeMirrorDiagnostics'
import {
  buildWorkbenchEditorProblems,
  type WorkbenchEditorProblemKind,
} from './workbenchEditorModel'

export type WorkbenchProblemLocationKind = WorkbenchEditorProblemKind | 'command' | 'diagnostic'
export type WorkbenchProblemLocationSeverity = 'error' | 'hint' | 'warning'
export type WorkbenchProblemLocationSource = 'command' | 'editor'

export interface WorkbenchProblemLocation {
  id: string
  kind: WorkbenchProblemLocationKind
  severity: WorkbenchProblemLocationSeverity
  path: string
  fileName: string
  isActiveFile: boolean
  line: number
  column: number
  excerpt: string
  source: WorkbenchProblemLocationSource
  /** Language-native diagnostic code when available (e.g. 2552 or VEL5016). */
  code?: number | string
  diagnosticSource?: string
  isUnused?: boolean
}

export interface WorkbenchProblemFileGroup {
  path: string
  fileName: string
  directoryPath: string
  isActiveFile: boolean
  problems: WorkbenchProblemLocation[]
}

const MAX_PROBLEM_LOCATIONS = 200
const MAX_COMMAND_PROBLEM_LOCATIONS = 80
const MAX_COMMAND_PROBLEM_RUNS = 8
const COMMAND_MESSAGE_LIMIT = 220

export interface WorkbenchFileDiagnosticCounts {
  errorCount: number
  warningCount: number
}

export function countWorkbenchFileDiagnostics(
  diagnostics: LooseOptional<readonly WorkbenchLanguageServiceDiagnostic[]>
): WorkbenchFileDiagnosticCounts {
  let errorCount = 0
  let warningCount = 0

  for (const diagnostic of diagnostics ?? []) {
    if (diagnostic.severity === 'error') {
      errorCount++
      continue
    }

    if (diagnostic.severity === 'warning') {
      warningCount++
    }
  }

  return { errorCount, warningCount }
}

export function diagnosticCoversPosition(
  diagnostic: WorkbenchLanguageServiceDiagnostic,
  line: number,
  column: number
): boolean {
  const { startLine, startColumn, endLine, endColumn } = diagnostic.range
  if (line < startLine || line > endLine) return false
  if (line === startLine && column < startColumn) return false
  if (line === endLine && column >= endColumn) return false

  return true
}

export function countWorkbenchDiagnosticsAtPosition(
  diagnostics: LooseOptional<readonly WorkbenchLanguageServiceDiagnostic[]>,
  line: number,
  column: number
): WorkbenchFileDiagnosticCounts {
  let errorCount = 0
  let warningCount = 0

  for (const diagnostic of diagnostics ?? []) {
    if (!diagnosticCoversPosition(diagnostic, line, column)) continue

    if (diagnostic.severity === 'error') {
      errorCount++
      continue
    }

    if (diagnostic.severity === 'warning') {
      warningCount++
    }
  }

  return { errorCount, warningCount }
}

function compareWorkbenchDiagnosticPosition(
  left: WorkbenchLanguageServiceDiagnostic,
  right: WorkbenchLanguageServiceDiagnostic
): number {
  const leftRange = left.range
  const rightRange = right.range

  return (
    leftRange.startLine - rightRange.startLine ||
    leftRange.startColumn - rightRange.startColumn ||
    leftRange.endLine - rightRange.endLine ||
    leftRange.endColumn - rightRange.endColumn
  )
}

export function sortWorkbenchFileDiagnostics(
  diagnostics: LooseOptional<readonly WorkbenchLanguageServiceDiagnostic[]>
): WorkbenchLanguageServiceDiagnostic[] {
  return (diagnostics ?? [])
    .filter((diagnostic) => diagnostic.severity === 'error' || diagnostic.severity === 'warning')
    .sort(compareWorkbenchDiagnosticPosition)
}

export function findWorkbenchDiagnosticIndexAtPosition(
  diagnostics: readonly WorkbenchLanguageServiceDiagnostic[],
  line: number,
  column: number
): number {
  for (let index = 0; index < diagnostics.length; index++) {
    if (diagnosticCoversPosition(diagnostics[index], line, column)) return index
  }

  return -1
}

export function resolveWorkbenchDiagnosticNavigationIndex({
  diagnostics,
  activeIndex,
  line,
  column,
  direction,
}: {
  diagnostics: readonly WorkbenchLanguageServiceDiagnostic[]
  activeIndex: number
  line: number
  column: number
  direction: 'next' | 'previous'
}): number {
  if (!diagnostics.length) return -1

  if (activeIndex >= 0) {
    const delta = direction === 'next' ? 1 : -1
    return (activeIndex + delta + diagnostics.length) % diagnostics.length
  }

  if (direction === 'next') {
    const nextIndex = diagnostics.findIndex(
      (diagnostic) =>
        diagnostic.range.startLine > line ||
        (diagnostic.range.startLine === line && diagnostic.range.startColumn > column)
    )

    return nextIndex >= 0 ? nextIndex : 0
  }

  let previousIndex = -1

  for (let index = 0; index < diagnostics.length; index++) {
    const diagnostic = diagnostics[index]
    if (
      diagnostic.range.startLine < line ||
      (diagnostic.range.startLine === line && diagnostic.range.startColumn < column)
    ) {
      previousIndex = index
    }
  }

  return previousIndex >= 0 ? previousIndex : diagnostics.length - 1
}

const COMMAND_LOCATION_PATTERNS = [
  /^(?<path>(?:[A-Za-z]:)?[^:\n]+?\.[A-Za-z0-9_.-]+)\((?<line>\d+)(?:,\s*(?<column>\d+))?\):\s*(?<message>.+)$/,
  /^\[ERROR\]\s+(?<path>(?:[A-Za-z]:)?[^:\n]+?\.[A-Za-z0-9_.-]+):\[(?<line>\d+),(?<column>\d+)\]\s+(?<message>.+)$/,
  /^(?<path>(?:[A-Za-z]:)?[^:\n]+?\.[A-Za-z0-9_.-]+):(?<line>\d+):(?<column>\d+):\s*(?<message>.+)$/,
  /^(?<path>(?:[A-Za-z]:)?[^:\n]+?\.[A-Za-z0-9_.-]+):(?<line>\d+):\s*(?<message>.+)$/,
]
const KOTLIN_LOCATION_PATTERNS = [
  /^(?<severity>[ew]):\s+(?<path>file:\/\/.*?\.kts?):(?<line>\d+):(?<column>\d+)\s+(?<message>.+)$/u,
  /^(?<severity>[ew]):\s+(?<path>file:\/\/.*?\.kts?):\s*\((?<line>\d+),\s*(?<column>\d+)\):\s*(?<message>.+)$/u,
]
const PYTHON_FRAME_PATTERN = /^File "(?<path>[^"]+)", line (?<line>\d+)\b/
const PYTHON_EXCEPTION_PATTERN =
  /^(?:[\w.]+(?:Error|Exception)|KeyboardInterrupt|SystemExit)(?::.*)?$/
const RUST_DIAGNOSTIC_PATTERN = /^(?:error|warning)(?:\[[\w-]+\])?:\s+.+$/
const RUST_LOCATION_PATTERN = /^(?:-->|:::)\s+(?<path>.+):(?<line>\d+):(?<column>\d+)$/
const RUST_PANIC_PATTERN =
  /^thread .+? panicked at (?<path>.+):(?<line>\d+):(?<column>\d+):(?<message>.*)$/u
const GO_TEST_RESULT_PATTERN = /^--- (PASS|FAIL|SKIP):\s+\S+/u
const SHELL_SYNTAX_PATTERN =
  /^(?<path>.+?):\s*(?:line )?(?<line>\d+):\s*(?<message>(?:syntax error|unexpected EOF|unterminated).*)$/iu
const CMAKE_DIAGNOSTIC_PATTERN =
  /^CMake (?<severity>Error|Warning)(?: \(dev\))? at (?<path>.+):(?<line>\d+)(?: \([^)]*\))?:\s*(?<message>.*)$/u
const DART_ANALYZER_PATTERN =
  /^(?<severity>error|warning|info)\s*[-•]\s*(?<path>.+?\.dart):(?<line>\d+):(?<column>\d+)\s*[-•]\s*(?<message>.+)$/iu
const DART_MACHINE_DIAGNOSTIC_PATTERN =
  /^(?<severity>ERROR|WARNING|INFO)\|[^|]+\|(?<code>[^|]+)\|(?<path>(?:\\.|[^|])+)\|(?<line>\d+)\|(?<column>\d+)\|\d+\|(?<message>.+)$/u
const DART_TEST_PROGRESS = /^(?:\d+:)?\d+:\d+\s+\+\d+[^:]*:\s+(.+)$/u
const DART_TEST_FRAME = /^(?!package:)(?<path>.+\.dart)\s+(?<line>\d+):(?<column>\d+)\s+/u
const VELAR_DIAGNOSTIC_PATTERN =
  /^(?<path>.+\.(?:vel|json)):(?<line>\d+):(?<column>\d+) (?<severity>error|warning|advisory) (?<message>VEL\d+: .+)$/u
const VELAR_RUNTIME_FRAME = /^at .+? \((?<path>.+\.vel):(?<line>\d+):(?<column>\d+)\)$/u

function fileNameFromPath(path: string): string {
  return path.split('/').findLast((value) => !!value) ?? path
}

function normalizeWorkbenchPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\/+/, '')
}

export function buildWorkbenchDiagnosticProblemId(
  path: string,
  diagnostic: WorkbenchLanguageServiceDiagnostic
): string {
  return `diagnostic:${path}:${diagnostic.range.startLine}:${diagnostic.range.startColumn}:${diagnostic.message}`
}

export function formatWorkbenchProblemDisplayMessage(problem: WorkbenchProblemLocation): string {
  const message = problem.excerpt.trim()
  if (!isPresent(problem.code)) return message

  const code =
    problem.diagnosticSource === 'typescript' && typeof problem.code === 'number'
      ? `TS${problem.code}`
      : problem.code
  const codePrefix = `${code}:`
  if (message.startsWith(codePrefix)) return message

  return `${codePrefix} ${message}`
}

export function buildWorkbenchProblemDirectoryPath(
  path: string,
  projectRoot: LooseOptional<string>
): string {
  const normalizedPath = normalizeWorkbenchPath(path)
  const normalizedRoot = projectRoot ? normalizeWorkbenchPath(projectRoot).replace(/\/+$/g, '') : ''

  let relativePath = normalizedPath
  if (normalizedRoot && normalizedPath.startsWith(`${normalizedRoot}/`)) {
    relativePath = normalizedPath.slice(normalizedRoot.length + 1)
  }

  const slashIndex = relativePath.lastIndexOf('/')
  if (slashIndex <= 0) return ''

  return relativePath.slice(0, slashIndex)
}

export function groupWorkbenchProblemsByFile(
  problems: readonly WorkbenchProblemLocation[],
  projectRoot: LooseOptional<string>
): WorkbenchProblemFileGroup[] {
  const groups = new Map<string, WorkbenchProblemFileGroup>()

  for (const problem of problems) {
    const existing = groups.get(problem.path)
    if (existing) {
      existing.problems.push(problem)
      continue
    }

    groups.set(problem.path, {
      path: problem.path,
      fileName: problem.fileName,
      directoryPath: buildWorkbenchProblemDirectoryPath(problem.path, projectRoot),
      isActiveFile: problem.isActiveFile,
      problems: [problem],
    })
  }

  return [...groups.values()].sort((left, right) => {
    if (left.isActiveFile !== right.isActiveFile) return left.isActiveFile ? -1 : 1

    return left.path.localeCompare(right.path)
  })
}

function truncate(value: string, limit: number): string {
  const trimmed = value.trim()
  if (trimmed.length <= limit) return trimmed

  return `${trimmed.slice(0, limit)}...`
}

function normalizeCommandLocationPath(
  rawPath: string,
  projectRoot: string,
  cwd: string
): Nullable<string> {
  const trimmed = rawPath.trim()
  const path = trimmed.startsWith('file://') ? parseWorkbenchTerminalCwdReport(trimmed) : trimmed
  if (!path || path.startsWith('<')) return null
  const absolute = resolveWorkbenchTerminalLinkPath(cwd, path)
  const relative = absolute ? toWorkbenchProjectRelativePath(projectRoot, absolute) : null
  return relative?.split('/').includes('node_modules') ? null : relative
}

function parseCommandPosition(value?: string | number): number {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 1
}

function firstCommandMatch(patterns: readonly RegExp[], line: string) {
  for (const pattern of patterns) {
    const groups = pattern.exec(line)?.groups
    if (groups) return groups
  }
}

interface CommandProblemOutput {
  projectRoot: string
  cwd: string
  diagnosticCwd?: string
  output: string
  success: boolean
  truncated?: boolean
  tool?: string
  testSummary?: import('@shared/contracts/workbench').WorkbenchTestRunSummary
}

function addCommandProblemLocations(
  result: CommandProblemOutput,
  selectedFilePath: Nullable<string>,
  locations: Map<string, WorkbenchProblemLocation>
): void {
  const addLocation = (
    groups: { path?: string; line?: string | number; column?: string | number },
    message: string,
    severity: WorkbenchProblemLocationSeverity,
    cwd = result.cwd
  ): void => {
    if (result.success && severity !== 'warning') return
    const path = normalizeCommandLocationPath(groups.path ?? '', result.projectRoot, cwd)
    if (!path) return
    const line = parseCommandPosition(groups.line)
    const column = parseCommandPosition(groups.column)
    const excerpt = truncate(message, COMMAND_MESSAGE_LIMIT)
    const id = `command:${path}:${line}:${column}:${excerpt}`
    if (!locations.has(id))
      locations.set(id, {
        id,
        kind: 'command',
        severity,
        path,
        fileName: fileNameFromPath(path),
        isActiveFile: path === selectedFilePath,
        line,
        column,
        excerpt,
        source: 'command',
      })
  }

  for (const failure of result.testSummary?.failures ?? [])
    addLocation(failure, failure.message, 'error')

  const lines = result.output.split(/[\r\n]+/)
  // The retained tail may start in the middle of a terminal line.
  if (result.truncated) lines.shift()
  let pythonFrame: RegExpExecArray['groups']
  let rustDiagnostic = ''
  let rustPanic: RegExpExecArray['groups']
  let dartFailure = ''
  let velarFailure = ''
  const goLocations: Array<{ location: Record<string, string>; message: string }> = []
  for (const [index, line] of lines.entries()) {
    if (locations.size >= MAX_COMMAND_PROBLEM_LOCATIONS) break
    const trimmed = line.trim()
    if (!trimmed) continue
    if (result.tool === 'velar') {
      const diagnostic = VELAR_DIAGNOSTIC_PATTERN.exec(trimmed)?.groups
      if (diagnostic) {
        addLocation(
          diagnostic,
          diagnostic.message ?? trimmed,
          diagnostic.severity === 'error' ? 'error' : 'warning'
        )
        continue
      }
      if (/^✗\s/u.test(trimmed)) {
        velarFailure = trimmed.slice(2)
        continue
      }
      if (/^(?:\w*Error|\w*Exception):/u.test(trimmed)) {
        velarFailure = trimmed
        continue
      }
      const frame = velarFailure ? VELAR_RUNTIME_FRAME.exec(trimmed)?.groups : undefined
      if (frame) {
        addLocation(frame, velarFailure, 'error')
        velarFailure = ''
        continue
      }
    }
    if (result.tool === 'flutter' || result.tool === 'dart') {
      const machine = DART_MACHINE_DIAGNOSTIC_PATTERN.exec(trimmed)?.groups
      if (machine) {
        const unescape = (value: string) => value.replace(/\\([\\|])/gu, '$1')
        addLocation(
          { ...machine, path: unescape(machine.path!) },
          `${unescape(machine.message!)} · ${machine.code!.toLowerCase()}`,
          machine.severity === 'ERROR' ? 'error' : 'warning'
        )
        continue
      }
      const match = DART_ANALYZER_PATTERN.exec(trimmed)?.groups
      if (match) {
        const next = lines[index + 1]?.trim() ?? ''
        const message = match.message ?? trimmed
        addLocation(
          match,
          message.endsWith('•') && /^[\w-]+$/u.test(next) ? `${message} ${next}` : message,
          match.severity === 'error' ? 'error' : 'warning'
        )
        continue
      }
      const progress =
        !result.testSummary?.failures?.length && DART_TEST_PROGRESS.exec(trimmed)?.[1]
      if (progress) {
        dartFailure = progress.endsWith(' [E]') ? progress.slice(0, -4) : ''
        continue
      }
      const frame = dartFailure ? DART_TEST_FRAME.exec(trimmed)?.groups : undefined
      if (frame) {
        addLocation(frame, dartFailure, 'error')
        dartFailure = ''
        continue
      }
    }
    if (result.tool === 'cmake') {
      const location = CMAKE_DIAGNOSTIC_PATTERN.exec(trimmed)?.groups
      if (location) {
        const description = lines[index + 1]?.trim()
        addLocation(
          location,
          location.message || description || trimmed,
          location.severity === 'Warning' ? 'warning' : 'error'
        )
        continue
      }
    }
    if (result.tool === 'shell-script') {
      const location = SHELL_SYNTAX_PATTERN.exec(trimmed)?.groups
      if (location) {
        addLocation(location, location.message ?? trimmed, 'error')
        continue
      }
    }
    if (rustPanic && !trimmed.startsWith('thread ')) {
      addLocation(rustPanic, trimmed, 'error', result.diagnosticCwd)
      rustPanic = undefined
      continue
    }
    const panic = RUST_PANIC_PATTERN.exec(trimmed)?.groups
    if (panic && result.tool === 'cargo') {
      if (panic.message?.trim())
        addLocation(panic, panic.message.trim(), 'error', result.diagnosticCwd)
      else rustPanic = panic
      continue
    }
    if (result.tool === 'go') {
      const testOutcome = GO_TEST_RESULT_PATTERN.exec(trimmed)?.[1]
      if (trimmed.startsWith('=== RUN ') && !trimmed.trimStart().slice(8).includes('/'))
        goLocations.length = 0
      if (testOutcome) {
        if (testOutcome === 'FAIL')
          for (const { location, message } of goLocations) addLocation(location, message, 'error')
        goLocations.length = 0
        continue
      }
    }
    const kotlin = firstCommandMatch(KOTLIN_LOCATION_PATTERNS, trimmed)
    if (kotlin) {
      addLocation(kotlin, kotlin.message ?? trimmed, kotlin.severity === 'e' ? 'error' : 'warning')
      continue
    }
    if (RUST_DIAGNOSTIC_PATTERN.test(trimmed)) {
      rustDiagnostic = trimmed
      continue
    }
    const rustLocation = RUST_LOCATION_PATTERN.exec(trimmed)?.groups
    if (rustLocation) {
      if (rustDiagnostic) {
        const severity = rustDiagnostic.startsWith('error') ? 'error' : 'warning'
        addLocation(rustLocation, rustDiagnostic, severity, result.diagnosticCwd)
        rustDiagnostic = ''
      }
      continue
    }
    const direct = firstCommandMatch(COMMAND_LOCATION_PATTERNS, trimmed)
    if (direct) {
      const message = direct.message ?? trimmed
      if (result.tool === 'go' && /^\s/u.test(line) && direct.path?.endsWith('_test.go')) {
        if (goLocations.length < MAX_COMMAND_PROBLEM_LOCATIONS)
          goLocations.push({ location: direct, message })
        continue
      }
      const warning = /^(?:warning\b|warn:)/i.test(message)
      if (warning || !result.success) {
        const severity =
          warning ||
          !/\b(error|failed|failure|exception|fatal|\w+(?:error|exception))\b/i.test(message)
            ? 'warning'
            : 'error'
        addLocation(direct, message, severity)
      }
      continue
    }
    const frame = PYTHON_FRAME_PATTERN.exec(trimmed)?.groups
    if (frame && normalizeCommandLocationPath(frame.path ?? '', result.projectRoot, result.cwd)) {
      pythonFrame = frame
    } else if (trimmed.startsWith('Traceback (most recent call last):')) {
      pythonFrame = undefined
    } else if (pythonFrame && PYTHON_EXCEPTION_PATTERN.test(trimmed)) {
      addLocation(pythonFrame, trimmed, 'error')
      pythonFrame = undefined
    }
  }
}

function severityRank(severity: WorkbenchProblemLocationSeverity): number {
  switch (severity) {
    case 'error': {
      return 0
    }
    case 'warning': {
      return 1
    }
    default: {
      return 2
    }
  }
}

function mapLanguageServiceDiagnosticSeverity(
  diagnostic: Pick<WorkbenchLanguageServiceDiagnostic, 'severity' | 'code'>
): WorkbenchProblemLocationSeverity {
  if (isWorkbenchUnusedVariableDiagnosticCode(diagnostic.code)) return 'warning'

  switch (diagnostic.severity) {
    case 'error': {
      return 'error'
    }
    case 'warning': {
      return 'warning'
    }
    default: {
      return 'hint'
    }
  }
}

function buildLanguageServiceProblemLocations({
  diagnosticsByPath,
  selectedFilePath,
}: {
  diagnosticsByPath: ReadonlyMap<string, readonly WorkbenchLanguageServiceDiagnostic[]>
  selectedFilePath: Nullable<string>
}): WorkbenchProblemLocation[] {
  const locations: WorkbenchProblemLocation[] = []

  for (const [path, diagnostics] of diagnosticsByPath) {
    for (const diagnostic of diagnostics) {
      locations.push({
        id: buildWorkbenchDiagnosticProblemId(path, diagnostic),
        kind: 'diagnostic',
        severity: mapLanguageServiceDiagnosticSeverity(diagnostic),
        path,
        fileName: fileNameFromPath(path),
        isActiveFile: path === selectedFilePath,
        line: diagnostic.range.startLine,
        column: diagnostic.range.startColumn,
        excerpt: truncate(diagnostic.message, COMMAND_MESSAGE_LIMIT),
        source: 'editor',
        code: diagnostic.code,
        diagnosticSource: diagnostic.source,
        isUnused: isWorkbenchUnusedVariableDiagnosticCode(diagnostic.code),
      })
    }
  }

  return locations
}

export function buildWorkbenchProblemLocations({
  commandResult = null,
  runSessions = [],
  openTabs,
  selectedFilePath,
  diagnosticsByPath = new Map(),
}: {
  commandResult?: LooseOptional<WorkbenchRunCommandResult>
  runSessions?: readonly WorkbenchTerminalSessionView[]
  openTabs: WorkbenchOpenEditorTab[]
  selectedFilePath: Nullable<string>
  diagnosticsByPath?: ReadonlyMap<string, readonly WorkbenchLanguageServiceDiagnostic[]>
}): WorkbenchProblemLocation[] {
  const languageServiceProblems = buildLanguageServiceProblemLocations({
    diagnosticsByPath,
    selectedFilePath,
  })
  const editorProblems = openTabs.flatMap((tab) =>
    buildWorkbenchEditorProblems(tab.content).map((problem) => ({
      ...problem,
      id: `${tab.path}:${problem.id}`,
      path: tab.path,
      fileName: fileNameFromPath(tab.path),
      isActiveFile: tab.path === selectedFilePath,
      source: 'editor' as const,
    }))
  )
  const commandProblems = new Map<string, WorkbenchProblemLocation>()
  const finishedRuns = runSessions
    .flatMap(({ exit, launch }) =>
      exit?.runResult && !exit.interrupted && exit.exitCode !== null
        ? [
            {
              ...exit.runResult,
              success: exit.exitCode === 0 && !exit.runResult.testSummary?.failed,
              tool: workbenchVelarCliArguments(launch?.process)
                ? 'velar'
                : launch?.process?.kind === 'project-tool'
                  ? launch.process.program
                  : launch?.debug?.target.kind === 'go-package'
                    ? 'go'
                    : launch?.process?.kind,
            },
          ]
        : []
    )
    .sort((left, right) => right.finishedAt - left.finishedAt)
    .slice(0, MAX_COMMAND_PROBLEM_RUNS)
  for (const run of finishedRuns) addCommandProblemLocations(run, selectedFilePath, commandProblems)
  if (commandResult && !commandResult.success)
    addCommandProblemLocations(
      { ...commandResult, output: `${commandResult.stderr}\n${commandResult.stdout}` },
      selectedFilePath,
      commandProblems
    )

  return [...commandProblems.values(), ...languageServiceProblems, ...editorProblems]
    .sort((left, right) => {
      if (left.isActiveFile !== right.isActiveFile) return left.isActiveFile ? -1 : 1

      const severityDelta = severityRank(left.severity) - severityRank(right.severity)
      if (severityDelta) return severityDelta

      if (left.source !== right.source) return left.source === 'command' ? -1 : 1

      return (
        left.path.localeCompare(right.path) || left.line - right.line || left.column - right.column
      )
    })
    .slice(0, MAX_PROBLEM_LOCATIONS)
}
