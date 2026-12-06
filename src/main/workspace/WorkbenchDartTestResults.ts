import { lstatSync, readFileSync } from 'node:fs'
import { mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isRecord } from '@velaros-ai/velaros/core/utils/unknownJsonRecord'

import type { WorkbenchTestRunSummary } from '@shared/contracts/workbench'

import { isWorkbenchBatchToolArgument } from '@shared/workbenchProjectTool'

import { isPathInsideRoot } from './PathContainmentHelper'
import { readWorkbenchProjectToolTestSummary } from './WorkbenchProjectTestResults'
import {
  resolveWorkbenchDartTool,
  type WorkbenchProcessContext,
  type WorkbenchResolvedProcess,
} from './WorkbenchProcessLaunch'

type Failure = NonNullable<WorkbenchTestRunSummary['failures']>[number]
type Outcome = 'passed' | 'failed' | 'skipped'

interface DartTest {
  suiteId: number
  location?: { path: string; line: number }
  error?: { message: string; trace: string }
  completed?: true
  outcome?: Outcome
}

const positiveLine = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

export function createWorkbenchDartTestResults(projectRoot: string, cwd: string) {
  const suites = new Map<number, string>()
  const tests = new Map<number, DartTest>()
  let success: boolean | undefined

  function sourcePath(value: unknown): string | undefined {
    if (typeof value !== 'string' || !/\.dart$/iu.test(value) || value.includes('\0')) return
    try {
      const path = value.startsWith('file:') ? fileURLToPath(value) : resolve(cwd, value)
      if (/^[\w+.-]+:/u.test(value) && !isAbsolute(value) && !value.startsWith('file:')) return
      return isPathInsideRoot(projectRoot, path) ? path : undefined
    } catch {
      return undefined
    }
  }

  function failureFor(test: DartTest): Failure | undefined {
    const message = test.error?.message.trim()
    if (!message) return
    const suite = suites.get(test.suiteId)
    // stack_trace can insert alignment spaces inside a filename containing spaces.
    // Match that spelling to the known suite before considering a different workspace file.
    const normalize = (path: string) => path.replaceAll('\\', '/').replace(/\s+/gu, ' ')
    for (const match of (test.error?.trace ?? '').matchAll(/^\s*(.+?\.dart)\s+(\d+):\d+\s+/gmu)) {
      const path = match[1]!
      const line = Number(match[2])
      if (!positiveLine(line)) continue
      const file =
        suite && [suite, relative(cwd, suite)].some((entry) => normalize(entry) === normalize(path))
          ? suite
          : sourcePath(path)
      if (file) return { path: file, line, message }
    }
    if (test.location) return { ...test.location, message }
    if (suite) return { path: suite, line: 1, message }
  }

  return {
    accept(event: Record<string, unknown>): void {
      if (event.type === 'suite' && isRecord(event.suite)) {
        const { id, path } = event.suite
        const source = sourcePath(path)
        if (typeof id === 'number' && source) suites.set(id, source)
        return
      }
      if (event.type === 'testStart' && isRecord(event.test)) {
        const { id, suiteID, url, line, root_url, root_line } = event.test
        if (typeof id !== 'number' || typeof suiteID !== 'number') return
        const test: DartTest = { suiteId: suiteID }
        const rootSource = sourcePath(root_url)
        const source = rootSource ?? sourcePath(url)
        const sourceLine = rootSource ? root_line : line
        if (source && positiveLine(sourceLine)) test.location = { path: source, line: sourceLine }
        tests.set(id, test)
        return
      }
      if (event.type === 'done') {
        success = typeof event.success === 'boolean' ? event.success : undefined
        return
      }
      const test = typeof event.testID === 'number' ? tests.get(event.testID) : undefined
      if (!test) return
      if (event.type === 'error' && typeof event.error === 'string') {
        test.error = {
          message: event.error.slice(0, 2048),
          trace: typeof event.stackTrace === 'string' ? event.stackTrace.slice(0, 16384) : '',
        }
        if (test.completed) test.outcome = 'failed'
      }
      if (event.type === 'testDone') {
        test.completed = true
        if (event.hidden !== true) {
          test.outcome =
            event.result === 'failure' || event.result === 'error'
              ? 'failed'
              : event.skipped === true
                ? 'skipped'
                : 'passed'
        }
      }
    },
    normalizeExitCode(code: number): number {
      return code === 0 && success === false ? 1 : code
    },
    summary(): WorkbenchTestRunSummary | undefined {
      if (success === undefined) return
      const result: WorkbenchTestRunSummary = { passed: 0, failed: 0, skipped: 0 }
      const failures: Failure[] = []
      for (const test of tests.values()) {
        if (test.outcome) result[test.outcome] += 1
        if (test.outcome !== 'failed' || failures.length >= 64) continue
        const failure = failureFor(test)
        if (failure) failures.push(failure)
      }
      if (failures.length) result.failures = failures
      return result
    },
  }
}

export async function prepareWorkbenchDartTestRun(
  program: 'dart' | 'flutter',
  argv: string[],
  context: WorkbenchProcessContext
): Promise<WorkbenchResolvedProcess> {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-dart-test-'))
  const report = join(directory, 'results.json')
  const argument = 'json:' + report.replaceAll('\\', '/')
  const cleanup = async () => {
    await unlink(report).catch(() => undefined)
    await rmdir(directory).catch(() => undefined)
  }
  if (process.platform === 'win32' && !isWorkbenchBatchToolArgument(argument)) {
    await cleanup()
    const launch = await resolveWorkbenchDartTool(program, argv, context)
    return {
      ...launch,
      readTestSummary: (output) =>
        readWorkbenchProjectToolTestSummary({ kind: 'project-tool', program, argv }, output),
    }
  }
  try {
    const [action, ...args] = argv
    const process = await resolveWorkbenchDartTool(
      program,
      [action!, '--file-reporter', argument, ...args],
      context
    )
    return {
      ...process,
      cleanup,
      readTestSummary: (output) =>
        readReporterFile(report, context) ??
        readWorkbenchProjectToolTestSummary({ kind: 'project-tool', program, argv }, output),
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}

function readReporterFile(path: string, context: WorkbenchProcessContext) {
  const results = createWorkbenchDartTestResults(context.projectRoot, context.cwd)
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.size > 4 * 1024 * 1024) return
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/u)) {
      if (!line.trim()) continue
      const event: unknown = JSON.parse(line)
      if (isRecord(event)) results.accept(event)
    }
  } catch {
    // The runner can exit before starting or finishing its JSON reporter.
    return undefined
  }
  return results.summary()
}
