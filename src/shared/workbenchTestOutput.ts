import type { WorkbenchTestRunSummary } from './contracts/workbench'

export function readWorkbenchReportedTestCounts(line: string): WorkbenchTestRunSummary | undefined {
  const summary = { passed: 0, failed: 0, skipped: 0 }
  let reported = false
  for (const match of line.matchAll(
    /\b(\d+) (passed|failed|errors?|skipped|todo|pending|xfailed|xpassed)\b/g
  )) {
    reported = true
    const count = Number(match[1])
    const status = match[2]
    if (status === 'passed' || status === 'xpassed') summary.passed += count
    else if (status === 'failed' || status === 'error' || status === 'errors')
      summary.failed += count
    else summary.skipped += count
  }
  return reported ? summary : undefined
}

export function readWorkbenchPythonTestSummary(
  runner: 'pytest' | 'unittest',
  output: string
): WorkbenchTestRunSummary | undefined {
  const text = output.replaceAll('\r', '')
  if (runner === 'pytest') {
    const line = text
      .split('\n')
      .findLast((entry) => /^(?:=+ )?\d+ \w+.* in [\d.]+s(?: =+)?$/u.test(entry))
    return line ? readWorkbenchReportedTestCounts(line) : undefined
  }
  const result = /^Ran (\d+) tests? in [\d.]+s\n\n?(?:OK|FAILED)(?: \(([^\n]*)\))?$/mu.exec(text)
  if (!result) return undefined
  let failed = 0
  let skipped = 0
  for (const match of (result[2] ?? '').matchAll(/([a-z ]+)=(\d+)/g)) {
    const count = Number(match[2])
    switch (match[1]?.trim()) {
      case 'failures':
      case 'errors':
      case 'unexpected successes':
        failed += count
        break
      case 'skipped':
      case 'expected failures':
        skipped += count
    }
  }
  const passed = Number(result[1]) - failed - skipped
  return passed >= 0 ? { passed, failed, skipped } : undefined
}

export function readWorkbenchGoTestSummary(output: string): WorkbenchTestRunSummary | undefined {
  const summary = { passed: 0, failed: 0, skipped: 0 }
  for (const [, outcome] of output.matchAll(/^--- (PASS|FAIL|SKIP):\s+\S+/gmu)) {
    const status = outcome === 'PASS' ? 'passed' : outcome === 'FAIL' ? 'failed' : 'skipped'
    summary[status] += 1
  }
  return summary.passed + summary.failed + summary.skipped ? summary : undefined
}
