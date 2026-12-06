import { resolve } from 'node:path'

import type { WorkbenchProcessTarget, WorkbenchTestRunSummary } from '@shared/contracts/workbench'
import { readWorkbenchPythonTestSummary } from '@shared/workbenchTestOutput'
import { getRelativePathInsideRoot } from './PathContainmentHelper'

const Failure =
  /^(?:FAILED|ERROR) (?<file>.+?\.py)::(?<name>[\p{L}\p{N}_]+(?:::[\p{L}\p{N}_]+)*(?:\[[^\[\]\r\n]*\])?)(?: - .*)?$/u

export function readWorkbenchPytestSummary(
  output: string,
  projectRoot: string,
  cwd: string,
  argv: readonly string[]
): WorkbenchTestRunSummary | undefined {
  const summary = readWorkbenchPythonTestSummary('pytest', output)
  if (!summary?.failed || summary.failed > 64 || (argv.length && argv[0] !== '--')) return summary

  const lines = output.replaceAll('\r', '').split('\n')
  const start = lines.findLastIndex((line) => /^=+ short test summary info =+$/u.test(line))
  if (start < 0) return summary

  const targets = new Set<string>()
  for (const line of lines.slice(start + 1)) {
    const parts = Failure.exec(line)?.groups
    if (!parts || parts.file!.includes('\0')) continue
    const file = resolve(cwd, parts.file!)
    if (getRelativePathInsideRoot(projectRoot, file) === null) return summary
    targets.add(file + '::' + parts.name)
  }
  if (targets.size !== summary.failed || [...targets].join(' ').length > 16_384) return summary
  const retryProcess: WorkbenchProcessTarget = {
    kind: 'python-test',
    runner: 'pytest',
    argv: ['--', ...targets],
  }
  return { ...summary, retryProcess }
}
