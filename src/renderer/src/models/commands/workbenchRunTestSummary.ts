import type { WorkbenchTerminalSessionView } from './workbenchCommandLines'
import type { WorkbenchTestRunSummary } from '@shared/contracts/workbench'

type WorkbenchRunTestSummary = Pick<WorkbenchTestRunSummary, 'passed' | 'failed' | 'skipped'>

export function readWorkbenchRunTestSummary(
  session: WorkbenchTerminalSessionView
): WorkbenchRunTestSummary | null {
  const exit = session.exit
  if (!exit || exit.interrupted || exit.exitCode === null) return null
  return exit.runResult?.testSummary ?? null
}
