import { createHash } from 'node:crypto'
import { createModelPool, type ModelPoolApi } from '@velaros-ai/velaros'

import { AppError } from '@velaros-ai/velaros/core/error'
import type { AgentModelResolverApi, ModelDriver } from '@velaros-ai/velaros/model'

import { workbenchMainText } from '../i18n/workbenchMainMessages'
import type { WorkbenchConversationSendRequest } from '../../shared/workbenchConversation'

import { ConversationContextCapacity } from '@velaros-ai/host-runtime/ConversationContextCapacity'
import { ConversationModelDriver } from '@velaros-ai/host-runtime/ConversationModelDriver'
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
    const modelSelection = request.model
    if (!modelSelection || request.engine)
      throw new AppError('VALIDATION', workbenchMainText('conversation.invalidRequest'))
    const { createAiSdkModelDriver } = await import('@velaros-ai/velaros/model')
    signal.throwIfAborted()
    const resolve = async (
      model: string,
      reasoningLevel: WorkbenchConversationSendRequest['reasoningLevel'],
      current: AbortSignal
    ) => {
      const selection = { ...modelSelection, model, reasoningLevel }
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
      return resolved
    }
    const main = await resolve(modelSelection.model, request.reasoningLevel, signal)
    const assistantModel = request.assistantModel
    const override =
      assistantModel && assistantModel !== modelSelection.model ? assistantModel : undefined
    // 只有工作请求跨提交复用容量，跟随同一模型的维护请求也要另建驱动。
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          request.sessionId,
          modelSelection,
          request.reasoningLevel,
          main.providerId,
          main.model,
          main.providerModel,
          main.contextWindow,
          main.modelRequestOptions,
        ])
      )
      .digest('hex')
    const capacity = capacities.get(key) ?? new ConversationContextCapacity(main.contextWindow)
    capacities.delete(key)
    capacities.set(key, capacity)
    if (capacities.size > CapacityCacheEntries) capacities.delete(capacities.keys().next().value!)
    const bind = (
      resolved: typeof main,
      capacity: ConversationContextCapacity,
      mode: 'work' | 'maintenance'
    ) => {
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
        createModelPool({ capacity: resolved.providerId === 'velar-dev' ? 2 : 4 })
      pools.set(resolved.providerId, pool)
      return pool.bind(new ConversationModelDriver(driver, capacity, mode))
    }
    return {
      model: bind(main, capacity, 'work'),
      provider: main.providerId,
      imageInput: main.supportedInputModalities.includes('image'),
      routeKey: createHash('sha256')
        .update(JSON.stringify([key, override]))
        .digest('hex'),
      assistantModel:
        assistantModel === false
          ? false
          : async (backgroundSignal): Promise<ModelDriver> => {
              backgroundSignal.throwIfAborted()
              const target = override ? await resolve(override, 'low', backgroundSignal) : main
              return bind(
                target,
                new ConversationContextCapacity(target.contextWindow),
                'maintenance'
              )
            },
    }
  }
}
