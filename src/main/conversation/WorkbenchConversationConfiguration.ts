import { createHash } from 'node:crypto'
import { createModelPool, type ModelPoolApi } from '@velaros-ai/velaros'

import { AppError } from '@velaros-ai/velaros/core/error'
import type { AgentModelResolverApi, ModelDriver } from '@velaros-ai/velaros/model'

import type { WorkbenchConversationSendRequest } from '../../shared/workbenchConversation'

import { ConversationContextCapacity } from './ConversationContextCapacity'
import { ConversationModelDriver } from './ConversationModelDriver'
import type { ConversationRunConfiguration } from './WorkbenchConversationTypes'

const CapacityCacheEntries = 128

/**
 * 按这一轮请求里的模型选择建模型驱动（与 Desktop 的会话配置同一算法）。Workbench 是自带密钥：服务商的
 * 密钥与地址随选择一起来，托管服务商（VelarOS Cloud）由模型组合里登记的云运行时代为鉴权。
 */
export function createWorkbenchConversationConfiguration(
  resolver: Pick<AgentModelResolverApi, 'resolve'>
): (
  request: WorkbenchConversationSendRequest,
  signal: AbortSignal
) => Promise<ConversationRunConfiguration> {
  const pools = new Map<string, ModelPoolApi>()
  const capacities = new Map<string, ConversationContextCapacity>()
  return async (request, signal) => {
    signal.throwIfAborted()
    const { createAiSdkModelDriver } = await import('@velaros-ai/velaros/model')
    signal.throwIfAborted()
    const resolve = async (
      model: string,
      reasoningLevel: WorkbenchConversationSendRequest['reasoningLevel'],
      current: AbortSignal
    ) => {
      const selection = { ...request.model, model, reasoningLevel }
      const resolved = await resolver.resolve(
        selection,
        {
          providerRuntimeConfigs: [
            {
              provider: selection.provider,
              enabled: true,
              apiKey: selection.apiKey ?? '',
              baseURL: selection.baseURL ?? '',
              defaultModel: model,
            },
          ],
          openRouter: { useFreeModelsForDebug: false },
        },
        current
      )
      current.throwIfAborted()
      if (resolved.mediaGenerator) throw new AppError('VALIDATION', '会话需要文本模型')
      // 端点、凭据或模型元数据变化后重新试探；缓存只保存摘要，不能跨会话或路由串用容量。
      const key = createHash('sha256')
        .update(
          JSON.stringify([
            request.sessionId,
            selection,
            resolved.providerId,
            resolved.model,
            resolved.providerModel,
            resolved.contextWindow,
            resolved.modelRequestOptions,
          ])
        )
        .digest('hex')
      const capacity =
        capacities.get(key) ?? new ConversationContextCapacity(resolved.contextWindow)
      capacities.delete(key)
      capacities.set(key, capacity)
      if (capacities.size > CapacityCacheEntries) capacities.delete(capacities.keys().next().value!)
      const driver = createAiSdkModelDriver({
        id: resolved.model.startsWith(`${resolved.providerId}/`)
          ? resolved.model
          : `${resolved.providerId}/${resolved.model}`,
        model: resolved.provider(resolved.model, {
          ...resolved.modelRequestOptions,
          runtimeContext: {
            ...resolved.modelRequestOptions?.runtimeContext,
            sessionId: request.sessionId,
          },
        }),
        limits: {
          contextTokens: capacity.contextTokens,
          outputTokens: capacity.outputTokens,
          inputTokens: capacity.inputTokens,
        },
      })
      const pool =
        pools.get(resolved.providerId) ??
        createModelPool(resolved.providerId === 'velar-dev' ? 2 : 4)
      pools.set(resolved.providerId, pool)
      return {
        model: pool.bind(new ConversationModelDriver(driver, capacity)),
        provider: resolved.providerId,
        imageInput: resolved.supportedInputModalities.includes('image'),
      }
    }
    const main = await resolve(request.model.model, request.reasoningLevel, signal)
    const assistantModel = request.assistantModel
    return {
      ...main,
      assistantModel:
        assistantModel === false
          ? false
          : assistantModel && assistantModel !== request.model.model
            ? async (backgroundSignal): Promise<ModelDriver> =>
                (await resolve(assistantModel, 'low', backgroundSignal)).model
            : undefined,
    }
  }
}
