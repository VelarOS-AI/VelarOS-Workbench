import { optionalWhen } from '@velaros-ai/velaros/core'
import type {
  ModelProviderOperationalManifest,
  ModelProviderValidationKind,
} from '@velaros-ai/velaros/model/catalog'
import {
  DefaultProviderModels,
  modelCatalog,
  ModelProviderOperationalManifests,
} from '@velaros-ai/velaros/model/catalog'
import type { ChatProviderId, ProviderModelCatalogEntry } from '@velaros-ai/velaros/model/contracts'

import type { WorkbenchManagedModelProvider } from '@shared/workbenchModel'
import { getWorkbenchManagedModelProviderLabel } from '@shared/workbenchModel'

export interface StandaloneWorkbenchModelProviderPreset {
  id: ChatProviderId
  label: string
  description: string
  defaultBaseURL: string
  defaultModel: string
  completionModel: string
  apiKeyOptional: boolean
  baseURLConfigurable: boolean
  managedByCloud: boolean
  validationKind: ModelProviderValidationKind
  apiKeyEnvironmentName?: string
  models: readonly string[]
}

const CompletionModelHint = /(?:coder|codestral|code|mini|flash|haiku|fast|lite|small)/iu
const MetaModelHint = /(?:\/auto$|\/free$|^auto$)/iu
const WorkbenchProviderLabels: Readonly<Partial<Record<ChatProviderId, string>>> = {
  velaros: getWorkbenchManagedModelProviderLabel('velaros'),
  'velar-dev': getWorkbenchManagedModelProviderLabel('velar-dev'),
  'openai-responses': 'Codex CLI',
}

function resolveCompletionModel(models: readonly string[], defaultModel: string): string {
  return (
    models.find((model) => !MetaModelHint.test(model) && CompletionModelHint.test(model)) ??
    models.find((model) => !MetaModelHint.test(model)) ??
    defaultModel
  )
}

const OperationalManifests: readonly ModelProviderOperationalManifest[] =
  ModelProviderOperationalManifests
const ProviderDefaultModels: Readonly<Partial<Record<ChatProviderId, string>>> =
  DefaultProviderModels

const AllStandaloneWorkbenchModelProviderPresets: readonly StandaloneWorkbenchModelProviderPreset[] =
  OperationalManifests.filter((manifest) => !manifest.debugOnly && manifest.id !== 'custom').map(
    (manifest) => {
      const models = modelCatalog.suggestedModels(manifest.id)
      const defaultModel = modelCatalog.resolveModel(
        manifest.id,
        ProviderDefaultModels[manifest.id] ?? models[0]
      )
      return {
        id: manifest.id,
        label: WorkbenchProviderLabels[manifest.id] ?? manifest.label,
        description: manifest.description,
        defaultBaseURL: manifest.defaultBaseURL,
        defaultModel,
        completionModel: resolveCompletionModel(models, defaultModel),
        apiKeyOptional: manifest.apiKeyOptional ?? false,
        baseURLConfigurable: manifest.baseURLConfigurable ?? false,
        managedByCloud: manifest.managedByCloud ?? false,
        validationKind: manifest.validationKind,
        apiKeyEnvironmentName: optionalWhen(!!manifest.defaultApiKeyEnv, manifest.defaultApiKeyEnv),
        models,
      }
    }
  )

/** 自带密钥或本地服务的 provider；Cloud 托管 provider 必须从在线授权快照加入。 */
export const StandaloneWorkbenchModelProviderPresets: readonly StandaloneWorkbenchModelProviderPreset[] =
  AllStandaloneWorkbenchModelProviderPresets.filter((provider) => !provider.managedByCloud)

// 每组连接使用独立标识。协议仅用于查找内置预设和创建出线请求。
const ConnectionPattern =
  /^(openai-compatible-gateway|openai-responses|anthropic-messages):[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u

export function workbenchProviderProtocol(provider: string): string {
  return ConnectionPattern.exec(provider)?.[1] ?? provider
}

export interface WorkbenchConnection {
  provider: ChatProviderId
  displayName: string
  baseURL: string
}

const DefaultProviderId: ChatProviderId = 'openrouter'

export function getStandaloneWorkbenchModelProviderPreset(
  provider: string
): StandaloneWorkbenchModelProviderPreset {
  const protocol = workbenchProviderProtocol(provider)
  if (protocol !== provider) {
    const preset = getStandaloneWorkbenchModelProviderPreset(protocol)
    return {
      ...preset,
      id: provider as ChatProviderId,
      defaultBaseURL: '',
      apiKeyEnvironmentName: undefined,
    }
  }
  return (
    AllStandaloneWorkbenchModelProviderPresets.find((preset) => preset.id === provider) ??
    StandaloneWorkbenchModelProviderPresets.find((preset) => preset.id === DefaultProviderId) ??
    StandaloneWorkbenchModelProviderPresets[0]!
  )
}

export function listStandaloneWorkbenchVisibleModelProviderPresets(
  managedModels: readonly WorkbenchManagedModelProvider[],
  connections: readonly WorkbenchConnection[] = []
): readonly StandaloneWorkbenchModelProviderPreset[] {
  const managed = managedModels.map((config) => {
    const preset = getStandaloneWorkbenchModelProviderPreset(config.providerId)
    const models = config.models
      .filter((model) => model.status === 'available')
      .map((model) => model.id)
    const defaultModel =
      (config.defaultModel && models.includes(config.defaultModel)
        ? config.defaultModel
        : undefined) ??
      models[0] ??
      preset.defaultModel
    return {
      ...preset,
      label: getWorkbenchManagedModelProviderLabel(config.providerId),
      defaultModel,
      completionModel: resolveCompletionModel(models, defaultModel),
      models,
    }
  })
  const presets = StandaloneWorkbenchModelProviderPresets.flatMap((preset) => {
    if (!preset.baseURLConfigurable) return [preset]
    const group = connections.filter((row) => workbenchProviderProtocol(row.provider) === preset.id)
    const ids = [
      preset.id,
      ...group.filter((row) => row.provider !== preset.id).map((row) => row.provider),
    ]
    const labels = ids.map(
      (id) => group.find((row) => row.provider === id)?.displayName.trim() || preset.label
    )
    return ids.map((id, index) => {
      const label = labels[index]!
      return {
        ...getStandaloneWorkbenchModelProviderPreset(id),
        label:
          labels.indexOf(label) === labels.lastIndexOf(label) ? label : label + ' · ' + (index + 1),
      }
    })
  })
  return [...managed, ...presets]
}

export function createStandaloneWorkbenchModelProviderOptions(
  managedModels: readonly WorkbenchManagedModelProvider[],
  disabledDescription: (providerLabel: string) => string,
  selectedProviderId?: string,
  connections: readonly WorkbenchConnection[] = []
): Array<{ value: ChatProviderId; label: string; description: string; disabled: boolean }> {
  const options = listStandaloneWorkbenchVisibleModelProviderPresets(
    managedModels,
    connections
  ).map((provider) => {
    const disabled =
      provider.managedByCloud &&
      !managedModels.find((entry) => entry.providerId === provider.id)?.enabled
    return {
      value: provider.id,
      label: provider.label,
      description: disabled ? disabledDescription(provider.label) : provider.description,
      disabled,
    }
  })
  // Keep a stored cloud selection legible while authorization is loading or unavailable.
  // This display-only entry never grants access or silently changes the user's provider.
  if (
    (selectedProviderId === 'velaros' || selectedProviderId === 'velar-dev') &&
    !options.some((option) => option.value === selectedProviderId)
  ) {
    const provider = getStandaloneWorkbenchModelProviderPreset(selectedProviderId)
    options.unshift({
      value: provider.id,
      label: provider.label,
      description: disabledDescription(provider.label),
      disabled: true,
    })
  }
  return options
}

export function resolveStandaloneWorkbenchProviderModel(
  provider: string,
  model: string | undefined,
  kind: 'agent' | 'completion'
): string {
  const preset = getStandaloneWorkbenchModelProviderPreset(provider)
  const candidate = model?.trim() ?? ''
  // 远端厂商目录是当前可用模型的权威；静态目录只提供首次配置默认值。
  // 因此持久化或动态选择得到的非空模型不能再被静态推荐表回退掉。
  if (candidate) return candidate
  return kind === 'completion' ? preset.completionModel : preset.defaultModel
}

export function createStandaloneWorkbenchModelSelectorProviders(
  providerId: string,
  modelId: string,
  remoteModels: readonly ProviderModelCatalogEntry[],
  managedProvider?: WorkbenchManagedModelProvider
): Array<{
  value: ChatProviderId
  label: string
  defaultModel: string
  models: Array<{ value: string; label: string; disabled?: boolean }>
}> {
  const provider = managedProvider
    ? listStandaloneWorkbenchVisibleModelProviderPresets([managedProvider])[0]!
    : getStandaloneWorkbenchModelProviderPreset(providerId)
  if (managedProvider && !managedProvider.enabled) return []
  const models: Array<{ value: string; label: string; disabled?: boolean }> =
    createStandaloneWorkbenchProviderModelOptions(
      remoteModels.filter((model) => model.available !== false),
      [],
      false
    )
  const preferred = modelId.trim() || provider.defaultModel
  if (modelId.trim() && !models.some((model) => model.value === preferred))
    models.push({ value: preferred, label: preferred, disabled: true })
  return [
    {
      value: provider.id,
      label: provider.label,
      defaultModel: models.some((model) => model.value === preferred && !model.disabled)
        ? preferred
        : (models[0]?.value ?? preferred),
      models,
    },
  ]
}

export function createStandaloneWorkbenchProviderModelOptions(
  remoteModels: readonly ProviderModelCatalogEntry[],
  configuredModels: readonly string[],
  retainConfiguredModels = true
): Array<{ value: string; label: string }> {
  const options: Array<{ value: string; label: string }> = []
  const seen = new Set<string>()
  for (const model of remoteModels) {
    const value = model.id.trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    options.push({ value, label: model.label.trim() || value })
  }
  if (retainConfiguredModels) {
    for (const configuredModel of configuredModels) {
      const value = configuredModel.trim()
      if (!value || seen.has(value)) continue
      seen.add(value)
      options.push({ value, label: value })
    }
  }
  return options
}
