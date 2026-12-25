import { type StandaloneAgentTerminalKind } from './standaloneWorkbenchChatRuntime'
import { type StandaloneConversationStreamRun } from './standaloneWorkbenchConversationRecovery'

/** 正在跑的一轮：从发出这一条消息，到主进程推来这一轮的终态。 */
export interface ActiveConversationRun extends StandaloneConversationStreamRun {
  /** 这一轮的界面身份（用户消息与运行消息同一组）。 */
  readonly scope: { readonly runId: string; readonly turnId: string }
  readonly goalMode: boolean
  readonly terminalSettlement: Promise<StandaloneAgentTerminalKind>
  terminalKind: StandaloneAgentTerminalKind | null
  readonly settleTerminal: (kind: StandaloneAgentTerminalKind) => void
}

export function runKey(projectRoot: string, sessionId: string): string {
  return `${projectRoot.trim()}\0${sessionId}`
}

function createActiveRun(
  input: Omit<ActiveConversationRun, 'settleTerminal' | 'terminalKind' | 'terminalSettlement'>
): ActiveConversationRun {
  let settleTerminalPromise!: (kind: StandaloneAgentTerminalKind) => void
  const terminalSettlement = new Promise<StandaloneAgentTerminalKind>((resolve) => {
    settleTerminalPromise = resolve
  })
  const run: ActiveConversationRun = {
    ...input,
    terminalKind: null,
    terminalSettlement,
    settleTerminal: (kind) => {
      if (run.terminalKind) return
      run.terminalKind = kind
      settleTerminalPromise(kind)
    },
  }
  return run
}

/** HMR 沿用正在结算的运行。旧通知只能收尾它所属的那轮。 */
export class StandaloneConversationRuns {
  constructor(readonly entries = new Map<string, ActiveConversationRun>()) {}
  has(key: string): boolean {
    return this.entries.has(key)
  }
  get(root: string, id: string): ActiveConversationRun | null {
    return this.entries.get(runKey(root, id)) ?? null
  }
  start(input: Parameters<typeof createActiveRun>[0]): ActiveConversationRun {
    const run = createActiveRun(input)
    this.entries.set(runKey(run.projectRoot, run.sessionId), run)
    return run
  }
  finish(run: ActiveConversationRun, kind: StandaloneAgentTerminalKind): void {
    const key = runKey(run.projectRoot, run.sessionId)
    if (this.entries.get(key) === run) this.entries.delete(key)
    run.settleTerminal(kind)
  }
}
