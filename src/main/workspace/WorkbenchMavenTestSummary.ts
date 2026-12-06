import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

import type { WorkbenchTestRunSummary } from '@shared/contracts/workbench'

import { getRelativePathInsideRoot } from './PathContainmentHelper'

function findTestSource(projectRoot: string, reportDirectory: string, relative: string) {
  for (const sourceDirectory of ['src/test/java', 'src/test/kotlin']) {
    try {
      const file = realpathSync(resolve(reportDirectory, '../..', sourceDirectory, relative))
      if (getRelativePathInsideRoot(projectRoot, file) && statSync(file).isFile()) return file
    } catch {
      // arch-guard:silent-catch-ok The source may live in another source directory.
    }
  }
  return undefined
}

function readTestFailures(
  output: string,
  projectRoot: string
): NonNullable<WorkbenchTestRunSummary['failures']> {
  // The footer gives the module's real directory even when Maven ran from a reactor root.
  const reports = new Set(
    Array.from(
      output.matchAll(
        /^\[ERROR\] (?:See|Please refer to) (.+?[/\\]target[/\\]surefire-reports) for the individual test results\.[ \t\r]*$/gmu
      ),
      ([, directory]) => directory!
    )
  )
  if (reports.size !== 1) return []
  const reportDirectory = reports.values().next().value!
  if (!isAbsolute(reportDirectory) || !getRelativePathInsideRoot(projectRoot, reportDirectory))
    return []

  const failures: NonNullable<WorkbenchTestRunSummary['failures']> = []
  const blocks = output.split(
    /^\[ERROR\]\s+([\w.$]+)\.[^\r\n]+? -- Time elapsed: [^\r\n]+ <<< (?:FAILURE|ERROR)![ \t\r]*\n/gmu
  )
  for (let index = 1; index < Math.min(blocks.length, 81); index += 2) {
    const testClass = blocks[index]!
    const trace = blocks[index + 1]!.split(/^\[/mu, 1)[0]!
    const frame = Array.from(
      trace.matchAll(/^[ \t]+at (?:[^/\s]+\/)?([\w.$]+)\.\S+?\(([\w$]+\.(?:java|kt)):(\d+)\)/gmu)
    ).find(([, className]) => className === testClass)
    if (!frame) continue

    const line = Number(frame[3])
    if (!Number.isSafeInteger(line) || line < 1) continue
    const packagePath = testClass.split('.').slice(0, -1).join('/')
    const path = findTestSource(
      projectRoot,
      reportDirectory,
      [packagePath, frame[2]].join('/').replace(/^\//u, '')
    )
    if (!path) continue
    const message = trace.split('\n', 1)[0]!.trim().slice(0, 260)
    if (message) failures.push({ path, line, message })
  }
  return failures
}

/** Surefire writes individual suites as well as one aggregate per test goal. */
export function readWorkbenchMavenTestSummary(
  output: string,
  projectRoot?: string
): WorkbenchTestRunSummary | undefined {
  const totals = { passed: 0, failed: 0, skipped: 0 }
  let reported = false
  for (const match of output.matchAll(
    /^\[(?:INFO|WARNING|ERROR)\]\s+Tests run:\s*(\d+),\s*Failures:\s*(\d+),\s*Errors:\s*(\d+),\s*Skipped:\s*(\d+)[^\S\n]*$/gmu
  )) {
    const failed = Number(match[2]) + Number(match[3])
    const skipped = Number(match[4])
    totals.passed += Number(match[1]) - failed - skipped
    totals.failed += failed
    totals.skipped += skipped
    reported = true
  }
  if (!reported) return undefined
  const failures = totals.failed > 0 && projectRoot ? readTestFailures(output, projectRoot) : []
  return failures.length ? { ...totals, failures } : totals
}
