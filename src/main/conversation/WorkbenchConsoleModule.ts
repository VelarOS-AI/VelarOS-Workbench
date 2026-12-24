import { createConsoleModule } from '@velaros-ai/host-runtime/ConsoleModule'
import type { OperationModuleDefinition } from '@velaros-ai/velaros/kernel'
import type { WorkbenchShellHostRegistryApi } from './WorkbenchShellHostRegistry'

export function createWorkbenchConsoleModule(
  shells: Pick<
    WorkbenchShellHostRegistryApi,
    'startConsoleCommand' | 'listBackgroundTasks' | 'readConsoleOutput' | 'terminateBackgroundTask'
  >,
  sessionId: string,
  cwd: string,
  sandbox: boolean,
  confirm: (command: string, signal: AbortSignal) => Promise<void>
): OperationModuleDefinition {
  return createConsoleModule({
    sessionId,
    owner: 'workspace',
    confirm,
    start: (sessionId, command, signal) =>
      shells.startConsoleCommand({ sessionId, cwd, command, sandbox }, signal),
    list: (sessionId) => shells.listBackgroundTasks({ sessionId }, cwd),
    read: (sessionId, taskId, cursor) =>
      shells.readConsoleOutput(
        { sessionId, taskId, ...(cursor === undefined ? {} : { cursor }) },
        cwd
      ),
    stop: (sessionId, taskId) =>
      shells.terminateBackgroundTask({ sessionId, taskId, force: true }, cwd),
  })
}
