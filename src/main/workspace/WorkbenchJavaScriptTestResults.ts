import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type {
  WorkbenchNodeScriptTarget,
  WorkbenchPackageManagerTarget,
  WorkbenchTestRunSummary,
} from '@shared/contracts/workbench'
import { readWorkbenchReportedTestCounts } from '@shared/workbenchTestOutput'

import { getRelativePathInsideRoot } from './PathContainmentHelper'

const VitestFrame = /^❯\s+(?<path>.+?):(?<line>\d+):\d+$/u
const JestFrame = /^at .*?\((?<path>.+?):(?<line>\d+):\d+\)$/u
const TestFrame = /^.*?\((?<path>.+?):(?<line>\d+):(?<column>\d+)\)$/u
const BareTestFrame =
  /^(?:at\s+)?(?<path>(?:file:|\.{1,2}[/\\]|[/\\]|[a-z]:[/\\]).+?):(?<line>\d+):(?<column>\d+)\)?$/iu
const NodeFooter =
  /^(?<prefix>ℹ|#) tests \d+\n(?:\k<prefix> suites \d+\n)?\k<prefix> pass (?<passed>\d+)\n\k<prefix> fail (?<failed>\d+)\n\k<prefix> cancelled (?<cancelled>\d+)\n\k<prefix> skipped (?<skipped>\d+)\n\k<prefix> todo (?<todo>\d+)\n\k<prefix> duration_ms [\d.]+$/mu
const BunFooter =
  /^(?<counts>(?:[ \t]+\d+ (?:pass|fail|skip|todo|filtered out)\n)+)(?:[ \t]+\d+ expect\(\) calls?\n)?Ran \d+ tests? across \d+ files?\./mu
const NodeTapStart = /^TAP version \d+\r?$/mu
const BunStart = /^bun test v\d/mu
const PlaywrightStart = /^Running \d+ tests? using \d+ workers?\r?$/mu
const PlaywrightCount = /^[ \t]+(\d+) (passed|failed|flaky|skipped|did not run)(?: \([^)]+\))?$/u
const PlaywrightFailure =
  /^\s+\d+\) (?:\[(?<project>[^\]]+)\] › )?(?<path>.+?):(?<line>\d+):(?<column>\d+) › (?<title>.+?) *(?:─+)?$/u

type TestFailure = NonNullable<WorkbenchTestRunSummary['failures']>[number]
type RetryTarget = WorkbenchPackageManagerTarget | WorkbenchNodeScriptTarget

export function readWorkbenchVelarTestSummary(output: string): WorkbenchTestRunSummary | undefined {
  const counts = output
    .replaceAll('\r', '')
    .split('\n')
    .findLast((line) => /^\s*\d+ passed(?:, \d+ (?:failed|skipped))*\s*$/u.test(line))
  return counts ? readWorkbenchReportedTestCounts(counts) : undefined
}

export function readWorkbenchJavaScriptTestSummary(
  output: string,
  projectRoot: string,
  cwd: string,
  fromPackageScript = false,
  outputStart = '',
  retryTarget?: RetryTarget
): WorkbenchTestRunSummary | undefined {
  const normalizedOutput = output.replaceAll('\r', '')
  const lines = normalizedOutput.split('\n')
  const node = readNodeTestSummary(
    normalizedOutput,
    lines,
    projectRoot,
    cwd,
    NodeTapStart.test(outputStart) || NodeTapStart.test(normalizedOutput),
    retryTarget?.kind === 'node-script' ? retryTarget : undefined
  )
  if (node) return node
  const packageTarget = retryTarget?.kind === 'package-manager' ? retryTarget : undefined
  if (BunStart.test(outputStart) || BunStart.test(normalizedOutput)) {
    const bun = readBunTestSummary(normalizedOutput, lines, projectRoot, cwd, packageTarget)
    if (bun) return bun
  }
  if (PlaywrightStart.test(outputStart) || PlaywrightStart.test(normalizedOutput)) {
    const playwright = readPlaywrightTestSummary(lines, projectRoot, cwd, packageTarget)
    if (playwright) return playwright
  }

  const summaryLine = lines.findLast(
    (entry, index) =>
      /^\s*Tests(?::|\s)/u.test(entry) &&
      (!fromPackageScript || /^\s*Test (?:Files\s|Suites:)/u.test(lines[index - 1] ?? ''))
  )
  const summary = summaryLine && readWorkbenchReportedTestCounts(summaryLine)
  if (!summary) return
  if (!summary.failed) return summary

  const failures: NonNullable<WorkbenchTestRunSummary['failures']> = []
  let heading = ''
  let message = ''
  for (const entry of lines) {
    const text = entry.trim()
    const title = /^(?:FAIL\s+|●\s+)(.+)$/u.exec(text)?.[1]
    if (title) {
      heading = title
      message = ''
      continue
    }
    if (!heading) continue
    const frame = (VitestFrame.exec(text) ?? JestFrame.exec(text))?.groups
    if (!frame) {
      if (!message && /^(?:\w*Error:|expect\(|Expected\b)/u.test(text)) message = text
      continue
    }
    const failure = resolveTestFailure(frame, message || heading, projectRoot, cwd)
    if (!failure) continue
    failures.push(failure)
    heading = ''
    if (failures.length === 64) break
  }
  return failures.length ? { ...summary, failures } : summary
}

function readNodeTestSummary(
  output: string,
  lines: string[],
  root: string,
  cwd: string,
  hasTapHeader: boolean,
  target?: WorkbenchNodeScriptTarget
): WorkbenchTestRunSummary | undefined {
  const footerMatch = NodeFooter.exec(output)
  const footer = footerMatch?.groups
  if (!footer) return
  const tap = footer.prefix === '#'
  if (tap && !hasTapHeader) return

  const summary = {
    passed: Number(footer.passed),
    failed: Number(footer.failed) + Number(footer.cancelled),
    skipped: Number(footer.skipped) + Number(footer.todo),
  }
  const result = addTestFailures(
    summary,
    lines,
    tap
      ? /^\s*not ok \d+ - (?!.* # (?:TODO|SKIP)\b)(?<title>.+)$/u
      : /^test at (?<path>.+?):(?<line>\d+):(?<column>\d+)$/u,
    root,
    cwd
  )
  const retryProcess =
    !tap && target && buildNodeRetry(target, output.slice(0, footerMatch.index), summary.failed)
  return retryProcess ? { ...result, retryProcess } : result
}

function buildNodeRetry(
  target: WorkbenchNodeScriptTarget,
  report: string,
  failed: number
): WorkbenchNodeScriptTarget | undefined {
  if (!failed || failed > 64) return
  const suites: { depth: number; title: string }[] = []
  const failures = new Set<string>()
  const other = new Set<string>()
  for (const match of report.matchAll(
    /^([ \t]*)(▶|✖|✔|﹣) (.+?)(?: \([\d.]+ms\))?(?: # (?:TODO|SKIP).*)?$/gmu
  )) {
    const [, indent, mark, title] = match
    const depth = indent!.length
    while (suites.at(-1) && suites.at(-1)!.depth > depth) suites.pop()
    if (suites.at(-1)?.depth === depth) {
      const finished = suites.pop()!
      if (mark !== '▶' && finished.title === title) continue
    }
    if (mark === '▶') {
      suites.push({ depth, title: title! })
      continue
    }
    const name = [...suites.map((suite) => suite.title), title].join(' ')
    const names = mark === '✖' ? failures : other
    names.add(name)
  }
  if (failures.size !== failed || [...failures].some((name) => other.has(name))) return
  const testPattern = '^(?:' + [...failures].map(escapeTestFilter).join('|') + ')$'
  return testPattern.length <= 8_192 ? { ...target, testPattern } : undefined
}

function readBunTestSummary(
  output: string,
  lines: string[],
  root: string,
  cwd: string,
  target?: WorkbenchPackageManagerTarget
): WorkbenchTestRunSummary | undefined {
  const footer = BunFooter.exec(output)?.groups
  if (!footer) return

  const summary = { passed: 0, failed: 0, skipped: 0 }
  for (const [, count, status] of footer.counts!.matchAll(/(\d+) (pass|fail|skip|todo)/gu)) {
    summary[status === 'pass' ? 'passed' : status === 'fail' ? 'failed' : 'skipped'] +=
      Number(count)
  }
  const result = addTestFailures(
    summary,
    lines,
    /^(?:error:\s*(?<title>.+)|(?<message>\w*Error(?: \[[^\]]+\])?:\s*.+))$/u,
    root,
    cwd
  )
  const retryProcess = target?.program === 'bun' && buildBunRetry(target, lines, summary.failed)
  return retryProcess ? { ...result, retryProcess } : result
}

function buildBunRetry(
  target: WorkbenchPackageManagerTarget,
  lines: string[],
  failed: number
): WorkbenchPackageManagerTarget | undefined {
  if (!failed || failed > 64) return
  const names = new Set<string>()
  const otherNames = new Set<string>()
  for (const line of lines) {
    const match = /^\((pass|fail|skip|todo)\) (.+?)(?: \[[\d.]+m?s\])?$/u.exec(line)
    if (match) (match[1] === 'fail' ? names : otherNames).add(match[2]!)
  }
  if (names.size !== failed) return
  // Bun prints suite names with " > " but uses spaces in its name filter.
  const choices = [...names].map((name) => name.split(' > ').map(escapeTestFilter).join(' (?:> )?'))
  const pattern = '^(?:' + choices.join('|') + ')$'
  if (pattern.length > 8_192) return
  const filter = new RegExp(pattern, 'u')
  if ([...otherNames].some((name) => filter.test(name) || filter.test(name.replaceAll(' > ', ' '))))
    return
  return {
    ...target,
    argv: ['test', '--test-name-pattern=' + pattern, target.argv.at(-1)!],
  }
}

function readPlaywrightTestSummary(
  lines: string[],
  root: string,
  cwd: string,
  target?: WorkbenchPackageManagerTarget
): WorkbenchTestRunSummary | undefined {
  const start = lines.findLastIndex((line) => PlaywrightStart.test(line))
  const report = lines.slice(start + 1)

  const summary = { passed: 0, failed: 0, skipped: 0 }
  for (const line of report) {
    const match = PlaywrightCount.exec(line)
    if (!match) continue
    const [, count, status] = match
    if (status === 'passed' || status === 'flaky') summary.passed += Number(count)
    else if (status === 'failed') summary.failed += Number(count)
    else summary.skipped += Number(count)
  }
  if (!summary.passed && !summary.failed && !summary.skipped) return
  const result = addTestFailures(summary, report, PlaywrightFailure, root, cwd)
  const retryProcess =
    target?.argv[1] === 'playwright' &&
    summary.failed &&
    buildPlaywrightRetry(target, report, summary.failed, root, cwd)
  return retryProcess ? { ...result, retryProcess } : result
}

function buildPlaywrightRetry(
  target: WorkbenchPackageManagerTarget,
  lines: string[],
  failed: number,
  root: string,
  cwd: string
): WorkbenchPackageManagerTarget | undefined {
  if (failed > 64) return
  const projects = new Set<string>()
  const filters = new Set<string>()
  for (const line of lines) {
    const entry = PlaywrightFailure.exec(line)?.groups
    if (!entry) continue
    const failure = resolveTestFailure(entry, undefined, root, cwd)
    if (!failure) return
    const project = entry.project ?? ''
    if (/[*?[\]\\]/u.test(project)) return
    projects.add(project)
    const path = failure.path.split(/[\\/]/u).map(escapeTestFilter).join('[/\\\\]')
    filters.add(path + '$:' + failure.line)
  }
  // A single command applies the file selectors to all selected projects.
  if (filters.size !== failed || projects.size !== 1 || [...filters].join(' ').length > 16_384)
    return
  const [project] = projects
  return {
    ...target,
    argv: [...target.argv.slice(0, 4), ...(project ? ['--project=' + project] : []), ...filters],
  }
}

function escapeTestFilter(text: string): string {
  return text.replace(/[.*+?^$(){}|[\]\\]/gu, '\\$&')
}

function addTestFailures(
  summary: WorkbenchTestRunSummary,
  lines: string[],
  headingPattern: RegExp,
  root: string,
  cwd: string
): WorkbenchTestRunSummary {
  if (!summary.failed) return summary

  const failures: TestFailure[] = []
  let heading: Record<string, string> | undefined
  let message = ''
  let readMessage = false
  for (const line of lines) {
    const nextHeading = headingPattern.exec(line)?.groups
    if (nextHeading) {
      if (heading) {
        const fallback = resolveTestFailure(heading, message || heading.title, root, cwd)
        if (fallback) failures.push(fallback)
      }
      heading = nextHeading
      message = nextHeading.message ?? ''
      readMessage = false
    } else if (heading) {
      const text = line.trim()
      if (readMessage || (!message && /^(?:\w*Error\b|Expected\b)/u.test(text))) message = text
      readMessage = !message && text === 'error: |-'
      const frame = (BareTestFrame.exec(text) ?? TestFrame.exec(text))?.groups
      if (frame) {
        const failure = resolveTestFailure(frame, message || heading.title, root, cwd)
        if (failure) {
          failures.push(failure)
          heading = undefined
        }
      }
    }
    if (failures.length === 64) break
  }
  if (heading && failures.length < 64) {
    const fallback = resolveTestFailure(heading, message || heading.title, root, cwd)
    if (fallback) failures.push(fallback)
  }
  return failures.length ? { ...summary, failures } : summary
}

function resolveTestFailure(
  frame: Record<string, string>,
  message: string | undefined,
  root: string,
  cwd: string
): TestFailure | undefined {
  const rawPath = frame.path
  if (!rawPath || rawPath.startsWith('node:') || rawPath.includes('\0')) return
  let path: string
  try {
    path = rawPath.startsWith('file:') ? fileURLToPath(rawPath) : resolve(cwd, rawPath)
  } catch {
    return
  }
  const within = getRelativePathInsideRoot(root, path)
  if (!within || within.split(/[\\/]/u).includes('node_modules')) return
  return {
    path,
    line: Number(frame.line),
    ...(frame.column && { column: Number(frame.column) }),
    message: (message || rawPath).slice(0, 300),
  }
}
