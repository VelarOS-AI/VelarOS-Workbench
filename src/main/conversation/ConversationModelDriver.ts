import type {
  ModelDriver,
  ModelInputEstimate,
  ModelTurnDelta,
  ModelTurnRequest,
} from '@velaros-ai/velaros/model'
import { modelRequestDispatcher } from '@velaros-ai/velaros/model'

import type { ConversationContextCapacity } from './ConversationContextCapacity'

/** Workbench 的容量试探策略；请求编码和超限后的上下文重组由 Platform 负责。 */
export class ConversationModelDriver implements ModelDriver {
  public readonly dispatchAware = true
  public readonly nativeTools: boolean

  public constructor(
    private readonly driver: ModelDriver,
    public readonly limits: ConversationContextCapacity,
    private readonly mode: 'work' | 'maintenance' = 'work'
  ) {
    this.nativeTools = Boolean(driver.nativeTools)
  }

  public get id(): string {
    return this.driver.id
  }

  public estimate(request: ModelTurnRequest): Promise<ModelInputEstimate> {
    return this.driver.estimate(request)
  }

  public async *stream(
    request: ModelTurnRequest,
    signal: AbortSignal,
    beforeDispatch?: () => Promise<void>
  ): AsyncIterable<ModelTurnDelta> {
    // 超限会让底层估算器清空校准，提前保留这次请求实际使用的估算。
    const estimate = await this.driver.estimate(request)
    signal.throwIfAborted()
    for await (const delta of modelRequestDispatcher.stream(
      this.driver,
      request,
      signal,
      beforeDispatch
    )) {
      // 取消阻止后续内容进入任务，已收到的供应商用量仍交回原请求账本。
      if (delta.type !== 'usage') signal.throwIfAborted()
      if (
        delta.type === 'error' &&
        request.mode === this.mode &&
        this.limits.reject(delta, estimate.tokens)
      )
        // 带明确输入上限的超长提示也进入同一恢复路径。
        yield { type: 'error', code: 'context-limit', message: delta.message }
      else yield delta
    }
  }
}
