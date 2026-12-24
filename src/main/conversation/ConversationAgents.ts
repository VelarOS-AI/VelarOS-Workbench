import { ConversationAgentBoard as HostAgentBoard } from '@velaros-ai/host-runtime/ConversationAgents'
import type { ActTurnTrace } from '@velaros-ai/velaros/contracts'
import type {
  ConversationAgentProjection,
  WorkbenchConversationState,
} from '../../shared/workbenchConversation'
import { scriptPresentation } from './ConversationPresentation'

/** ADE 将父子会话的用量转换为工作台遥测。发布失败的事实留给下一次追踪重试。 */
export class ConversationAgentBoard extends HostAgentBoard {
  public constructor(
    emit: (projection: ConversationAgentProjection) => void,
    model: () => string | undefined = () => undefined,
    emitUsage: (
      usage: Extract<WorkbenchConversationState, { kind: 'usage-telemetry' }>
    ) => void = () => {},
    provider: () => string | undefined = () => undefined
  ) {
    const usageFacts = new Map<string, string>()
    super(emit, model, undefined, { ...scriptPresentation, rejection: 'withdraw', recordUsage })
    function recordUsage(trace: ActTurnTrace, agentRole: 'parent' | 'child'): void {
      const requestId = `${trace.sessionId}:${trace.turnId}`
      const accounting = trace.modelAccounting
      if (!accounting) return
      const usage = accounting.usage
      const fact = JSON.stringify(usage)
      if (usageFacts.get(requestId) === fact) return
      const timestamp = Date.parse(trace.request.createdAt ?? '')
      emitUsage({
        kind: 'usage-telemetry',
        requestId,
        agentRole,
        agentSessionId: trace.sessionId,
        coverage: usage.coverage,
        turn: trace.turn,
        provider: provider(),
        model: trace.requestSummary?.model ?? model() ?? '',
        timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        totalTokens:
          usage.inputTokens !== null && usage.outputTokens !== null
            ? usage.inputTokens + usage.outputTokens
            : null,
        reasoningTokens: null,
        cacheReadInputTokens: usage.cacheReadTokens ?? undefined,
        cacheWriteInputTokens: usage.cacheWriteTokens ?? undefined,
        source: 'provider',
        confidence: 'high',
      })
      usageFacts.set(requestId, fact)
    }
  }
}
