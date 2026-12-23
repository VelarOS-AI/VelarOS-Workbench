import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'

import { WorkbenchProfileFields } from '@shared/workbenchModelPreferences'
import type { ChatProviderId } from '@velaros-ai/velaros/model/contracts'

import { isStandaloneWorkbenchModelProviderSelectable } from './standaloneWorkbenchManagedModels'
import {
  getStandaloneWorkbenchModelProviderPreset,
  resolveStandaloneWorkbenchProviderModel,
  type WorkbenchConnection,
  workbenchProviderProtocol,
} from './standaloneWorkbenchModelCatalog'

import {
  ModelConfigStorageKey,
  readModelPreferences,
  writeModelPreferences,
} from './workbenchModelPreferences'

export interface StandaloneWorkbenchModelConfig {
  provider: ChatProviderId
  displayName?: string
  model: string
  completionModel: string
  assistantModel: string
  automaticMemory: boolean
  commitMessageModel: string
  commitMessageInstructions: string
  baseURL: string
  /** 密钥由 main 进程在应用数据目录内加密持久化，不写 localStorage。 */
  apiKey: string
}

interface ModelConfigSnapshot extends StandaloneWorkbenchModelConfig {
  /** An empty key only means unconfigured after the credential store responds. */
  readonly apiKeyReady: boolean
}

type ModelProviderProfile = Pick<
  StandaloneWorkbenchModelConfig,
  | 'displayName'
  | 'model'
  | 'completionModel'
  | 'assistantModel'
  | 'automaticMemory'
  | 'commitMessageModel'
  | 'baseURL'
>
const modelProviderProfiles = new Map<string, ModelProviderProfile>()
const ModelCredentialRevisionKey = 'velaros-workbench-app:model-credential-revision'
const LegacyPreferencesStorageKey = 'velaros.workbench.preferences.v1'
export const StandaloneWorkbenchCompletionDisabledOptionValue = 'workbench:none'
export const StandaloneWorkbenchFollowChatOptionValue = 'workbench:follow-chat'
const DefaultProvider = getStandaloneWorkbenchModelProviderPreset('openrouter')
const DefaultModelConfig: ModelConfigSnapshot = {
  provider: DefaultProvider.id,
  model: DefaultProvider.defaultModel,
  completionModel: DefaultProvider.completionModel,
  assistantModel: '',
  automaticMemory: true,
  commitMessageModel: '',
  commitMessageInstructions: '',
  baseURL: DefaultProvider.defaultBaseURL,
  apiKey: '',
  apiKeyReady: false,
}

const listeners = new Set<() => void>()
let currentConfig: ModelConfigSnapshot = { ...readInitialModelConfig(), apiKeyReady: false }
let apiKeyMutationVersion = 0
let apiKeyHydrationRequest = 0
let initialApiKeyHydrationStarted = false

function readInitialModelConfig(): StandaloneWorkbenchModelConfig {
  if (typeof window === 'undefined') return DefaultModelConfig

  const legacyAiCompletionEnabled = consumeLegacyAiCompletionEnabled()
  try {
    const preferences = readModelPreferences()
    const protocol = workbenchProviderProtocol(preferences.provider)
    const selected =
      protocol !== preferences.provider && !preferences.profiles[preferences.provider]
        ? (Object.keys(preferences.profiles).find(
            (id) => workbenchProviderProtocol(id) === protocol
          ) ?? protocol)
        : preferences.provider
    const stored = {
      ...preferences.profiles[selected],
      provider: selected,
      commitMessageInstructions: preferences.commitMessageInstructions,
    }
    const provider = getStandaloneWorkbenchModelProviderPreset(
      typeof stored.provider === 'string' ? stored.provider : DefaultModelConfig.provider
    )
    // 存下的服务商已经不在目录里时退回默认服务商，它的模型也一并不认，用默认服务商自己的默认模型。
    const storedForProvider = stored.provider === provider.id
    const storedCompletionModel =
      storedForProvider && typeof stored.completionModel === 'string'
        ? stored.completionModel
        : undefined
    const config = {
      provider: provider.id,
      displayName:
        provider.baseURLConfigurable && typeof stored.displayName === 'string'
          ? stored.displayName
          : '',
      model: resolveStandaloneWorkbenchProviderModel(
        provider.id,
        storedForProvider && typeof stored.model === 'string' ? stored.model : undefined,
        'agent'
      ),
      completionModel:
        legacyAiCompletionEnabled === false || storedCompletionModel === ''
          ? ''
          : resolveStandaloneWorkbenchProviderModel(
              provider.id,
              storedCompletionModel,
              'completion'
            ),
      automaticMemory:
        storedForProvider && typeof stored.automaticMemory === 'boolean'
          ? stored.automaticMemory
          : DefaultModelConfig.automaticMemory,
      assistantModel:
        storedForProvider && typeof stored.assistantModel === 'string'
          ? stored.assistantModel.trim()
          : '',
      commitMessageModel:
        storedForProvider && typeof stored.commitMessageModel === 'string'
          ? stored.commitMessageModel
          : '',
      commitMessageInstructions:
        typeof stored.commitMessageInstructions === 'string'
          ? stored.commitMessageInstructions
          : '',
      baseURL:
        provider.baseURLConfigurable && typeof stored.baseURL === 'string'
          ? stored.baseURL
          : provider.defaultBaseURL,
      apiKey: '',
    }
    if (legacyAiCompletionEnabled !== undefined) persistNonSecretModelConfig(config)
    return config
  } catch {
    return {
      ...DefaultModelConfig,
      completionModel:
        legacyAiCompletionEnabled === false ? '' : DefaultModelConfig.completionModel,
    }
  }
}

function consumeLegacyAiCompletionEnabled(): boolean | undefined {
  try {
    const raw = window.localStorage.getItem(LegacyPreferencesStorageKey)
    if (!raw) return undefined
    const stored = JSON.parse(raw)
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return undefined

    const preferences = stored as Record<string, unknown>
    if (typeof preferences.aiCompletionEnabled !== 'boolean') return undefined

    const enabled = preferences.aiCompletionEnabled
    delete preferences.aiCompletionEnabled
    window.localStorage.setItem(LegacyPreferencesStorageKey, JSON.stringify(preferences))
    return enabled
  } catch {
    return undefined
  }
}

function persistNonSecretModelConfig(config: StandaloneWorkbenchModelConfig): void {
  const profile = {
    displayName: config.displayName,
    model: config.model,
    completionModel: config.completionModel,
    assistantModel: config.assistantModel,
    automaticMemory: config.automaticMemory,
    commitMessageModel: config.commitMessageModel,
    baseURL: config.baseURL,
  }
  if (typeof window === 'undefined') {
    modelProviderProfiles.set(config.provider, profile)
    return
  }

  const previous = readModelPreferences()
  if (
    previous.provider === config.provider &&
    previous.commitMessageInstructions === config.commitMessageInstructions &&
    WorkbenchProfileFields.every(
      (field) => previous.profiles[config.provider]?.[field] === profile[field]
    )
  )
    return
  writeModelPreferences(previous, {
    provider: config.provider,
    commitMessageInstructions: config.commitMessageInstructions,
    profiles: { ...previous.profiles, [config.provider]: profile },
  })
  modelProviderProfiles.set(config.provider, profile)
}

function readModelProviderProfile(provider: ChatProviderId): Partial<ModelProviderProfile> {
  if (currentConfig.provider === provider) return currentConfig
  if (typeof window === 'undefined') return modelProviderProfiles.get(provider) ?? {}
  try {
    const profile = readModelPreferences().profiles[provider]
    return {
      displayName: typeof profile?.displayName === 'string' ? profile.displayName : '',
      model: typeof profile?.model === 'string' ? profile.model : undefined,
      completionModel:
        typeof profile?.completionModel === 'string' ? profile.completionModel : undefined,
      automaticMemory:
        typeof profile?.automaticMemory === 'boolean' ? profile.automaticMemory : undefined,
      assistantModel:
        typeof profile?.assistantModel === 'string' ? profile.assistantModel.trim() : undefined,
      commitMessageModel:
        typeof profile?.commitMessageModel === 'string' ? profile.commitMessageModel : undefined,
      baseURL: typeof profile?.baseURL === 'string' ? profile.baseURL : undefined,
    }
  } catch {
    return modelProviderProfiles.get(provider) ?? {}
  }
}

/** 非敏感资料只参与展示。密钥经主进程按完整连接标识读取。 */
export function listWorkbenchConnections(): WorkbenchConnection[] {
  let profiles: Record<string, Partial<ModelProviderProfile>> = Object.fromEntries(
    modelProviderProfiles
  )
  if (typeof window !== 'undefined') {
    try {
      profiles = readModelPreferences().profiles
    } catch {
      // 当前窗口仍可使用内存中的配置。
    }
  }
  return Object.entries({ ...profiles, [currentConfig.provider]: currentConfig }).flatMap(
    ([id, profile]) => {
      const preset = getStandaloneWorkbenchModelProviderPreset(id)
      if (preset.id !== id || !preset.baseURLConfigurable) return []
      if (
        id === workbenchProviderProtocol(id) &&
        !profile.baseURL &&
        !profile.displayName &&
        !profile.model
      )
        return []
      return [
        {
          provider: preset.id,
          displayName: typeof profile?.displayName === 'string' ? profile.displayName : '',
          baseURL: typeof profile?.baseURL === 'string' ? profile.baseURL : '',
        },
      ]
    }
  )
}

export function addWorkbenchConnection(): void {
  const preset = getStandaloneWorkbenchModelProviderPreset(currentConfig.provider)
  if (!preset.baseURLConfigurable) return
  const id = workbenchProviderProtocol(preset.id) + ':' + crypto.randomUUID()
  selectStandaloneWorkbenchModelProvider(id)
}

export async function removeWorkbenchConnection(id = currentConfig.provider): Promise<void> {
  const protocol = workbenchProviderProtocol(id)
  if (!listWorkbenchConnections().some((row) => row.provider === id)) return
  await window.velarosWorkbenchModel.setApiKey({ provider: id, apiKey: '' })
  const previous = readModelPreferences()
  const profiles = { ...previous.profiles }
  if (id === protocol) profiles[id] = { baseURL: '', model: '', completionModel: '' }
  else delete profiles[id]
  const selected = currentConfig.provider === id
  const next = selected
    ? listWorkbenchConnections().find(
        (row) => row.provider !== id && workbenchProviderProtocol(row.provider) === protocol
      )
    : undefined
  if (selected && !next) profiles[protocol] = { baseURL: '', model: '', completionModel: '' }
  writeModelPreferences(previous, {
    ...previous,
    provider: selected ? (next?.provider ?? protocol) : previous.provider,
    profiles,
  })
  modelProviderProfiles.delete(id)
  if (selected) {
    apiKeyHydrationRequest += 1
    if (currentConfig.automaticMemory) void window.velarosWorkbenchConversation?.revokeAssistant()
    currentConfig = { ...readInitialModelConfig(), apiKeyReady: !next }
    if (next) void hydrateApiKeyForProvider(next.provider)
  } else {
    currentConfig = { ...currentConfig }
  }
  for (const listener of listeners) listener()
}

/** 只有协议、原始型号和该连接的一对地址密钥进入执行层。 */
export function workbenchModelSelection(config: StandaloneWorkbenchModelConfig, model: string) {
  const provider = workbenchProviderProtocol(config.provider) as ChatProviderId
  if (provider !== config.provider && (!config.apiKey.trim() || !config.baseURL.trim())) {
    throw new Error('Incomplete model connection')
  }
  return {
    provider,
    model: model.trim(),
    apiKey: config.apiKey.trim(),
    baseURL: config.baseURL.trim(),
  }
}

export function updateStandaloneWorkbenchModelConfig(
  patch: Partial<StandaloneWorkbenchModelConfig>
): void {
  applyStandaloneWorkbenchModelConfig(patch)
}

function applyStandaloneWorkbenchModelConfig(
  patch: Partial<ModelConfigSnapshot>,
  persistApiKey = Object.prototype.hasOwnProperty.call(patch, 'apiKey')
): void {
  const sameProvider = patch.provider === undefined || patch.provider === currentConfig.provider
  const next = {
    ...currentConfig,
    ...patch,
    apiKeyReady:
      patch.apiKeyReady ?? (persistApiKey || (sameProvider && currentConfig.apiKeyReady)),
  }
  if (Object.keys(patch).some((key) => key !== 'apiKey' && key !== 'apiKeyReady'))
    persistNonSecretModelConfig(next)
  if (
    typeof window !== 'undefined' &&
    currentConfig.automaticMemory &&
    Object.keys(patch).some((key) =>
      ['automaticMemory', 'assistantModel', 'apiKey', 'provider', 'baseURL', 'model'].includes(key)
    )
  )
    void window.velarosWorkbenchConversation?.revokeAssistant()
  currentConfig = next
  if (persistApiKey) {
    apiKeyMutationVersion += 1
    persistApiKeyForProvider(currentConfig.provider, currentConfig.apiKey)
  }
  for (const listener of listeners) listener()
}

function persistApiKeyForProvider(provider: string, apiKey: string): void {
  if (typeof window === 'undefined' || !window.velarosWorkbenchModel) return
  if (getStandaloneWorkbenchModelProviderPreset(provider).managedByCloud) return
  void window.velarosWorkbenchModel
    .setApiKey({ provider, apiKey })
    .then(() => {
      // 设置窗口写完加密凭据后，通知已打开的工作区重新读取；信号里不含密钥。
      window.localStorage.setItem(
        ModelCredentialRevisionKey,
        `${Date.now()}:${apiKeyMutationVersion}`
      )
    })
    .catch(() => undefined)
}

async function hydrateApiKeyForProvider(provider: string): Promise<void> {
  if (typeof window === 'undefined' || !window.velarosWorkbenchModel) return
  if (getStandaloneWorkbenchModelProviderPreset(provider).managedByCloud) {
    applyStandaloneWorkbenchModelConfig({ apiKey: '' }, false)
    return
  }
  const request = ++apiKeyHydrationRequest
  const mutationVersion = apiKeyMutationVersion
  const apiKey = await window.velarosWorkbenchModel.getApiKey({ provider }).catch(() => undefined)
  if (
    apiKey === undefined ||
    request !== apiKeyHydrationRequest ||
    mutationVersion !== apiKeyMutationVersion ||
    currentConfig.provider !== provider
  )
    return
  applyStandaloneWorkbenchModelConfig({ apiKey, apiKeyReady: true }, false)
}

export function hydrateStandaloneWorkbenchModelApiKey(): void {
  if (initialApiKeyHydrationStarted) return
  initialApiKeyHydrationStarted = true
  const refresh = (credentialsChanged = false) => {
    if (currentConfig.automaticMemory) void window.velarosWorkbenchConversation?.revokeAssistant()
    const next = readInitialModelConfig()
    const sameProvider =
      !credentialsChanged &&
      next.provider === currentConfig.provider &&
      next.baseURL === currentConfig.baseURL
    currentConfig = {
      ...next,
      apiKey: sameProvider ? currentConfig.apiKey : '',
      apiKeyReady: sameProvider && currentConfig.apiKeyReady,
    }
    for (const listener of listeners) listener()
    void hydrateApiKeyForProvider(next.provider)
  }
  window.velarosWorkbenchModel?.onPreferencesChanged?.(() => {
    readModelPreferences(true)
    refresh(true)
  })
  window.addEventListener('storage', (event) => {
    if (
      event.key === ModelCredentialRevisionKey ||
      (event.key === ModelConfigStorageKey && !window.velarosWorkbenchModel?.readPreferences)
    )
      refresh(
        !!window.velarosWorkbenchModel?.readPreferences && event.key === ModelCredentialRevisionKey
      )
  })
  void hydrateApiKeyForProvider(currentConfig.provider)
}

export function selectStandaloneWorkbenchModelProvider(
  providerId: string,
  defaults?: { readonly model: string; readonly completionModel?: string }
): void {
  if (!isStandaloneWorkbenchModelProviderSelectable(providerId)) return
  const provider = getStandaloneWorkbenchModelProviderPreset(providerId)
  if (currentConfig.provider === provider.id) return
  persistNonSecretModelConfig(currentConfig)
  const profile = readModelProviderProfile(provider.id)
  const model = profile.model ?? defaults?.model ?? provider.defaultModel
  apiKeyHydrationRequest += 1
  applyStandaloneWorkbenchModelConfig(
    {
      provider: provider.id,
      model,
      completionModel:
        profile.completionModel ?? defaults?.completionModel ?? (model || provider.completionModel),
      automaticMemory: profile.automaticMemory ?? DefaultModelConfig.automaticMemory,
      assistantModel: profile.assistantModel ?? '',
      commitMessageModel: profile.commitMessageModel ?? '',
      displayName: profile.displayName ?? '',
      baseURL: provider.baseURLConfigurable
        ? (profile.baseURL ?? provider.defaultBaseURL)
        : provider.defaultBaseURL,
      apiKey: '',
    },
    false
  )
  if (!provider.managedByCloud) void hydrateApiKeyForProvider(provider.id)
}

export function selectStandaloneWorkbenchModel(
  providerId: string,
  model: string,
  kind: 'agent' | 'completion'
): void {
  if (!isStandaloneWorkbenchModelProviderSelectable(providerId)) return
  const provider = getStandaloneWorkbenchModelProviderPreset(providerId)
  const selected =
    kind === 'completion' &&
    (model === StandaloneWorkbenchCompletionDisabledOptionValue || !model.trim())
      ? ''
      : resolveStandaloneWorkbenchProviderModel(provider.id, model, kind)
  updateStandaloneWorkbenchModelConfig(
    kind === 'completion' ? { completionModel: selected } : { model: selected }
  )
}

export function selectStandaloneWorkbenchAgentModel(providerId: string, model: string): void {
  if (!isStandaloneWorkbenchModelProviderSelectable(providerId)) return
  const provider = getStandaloneWorkbenchModelProviderPreset(providerId)
  const providerChanged = currentConfig.provider !== provider.id
  if (providerChanged) {
    persistNonSecretModelConfig(currentConfig)
    apiKeyHydrationRequest += 1
  }
  const profile = readModelProviderProfile(provider.id)
  applyStandaloneWorkbenchModelConfig(
    {
      provider: provider.id,
      model: resolveStandaloneWorkbenchProviderModel(provider.id, model, 'agent'),
      completionModel: profile.completionModel ?? provider.completionModel,
      automaticMemory: profile.automaticMemory ?? DefaultModelConfig.automaticMemory,
      assistantModel: profile.assistantModel ?? '',
      commitMessageModel: profile.commitMessageModel ?? '',
      displayName: profile.displayName ?? '',
      baseURL: provider.baseURLConfigurable
        ? (profile.baseURL ?? provider.defaultBaseURL)
        : provider.defaultBaseURL,
      apiKey: providerChanged ? '' : currentConfig.apiKey,
    },
    false
  )
  if (providerChanged && !provider.managedByCloud) void hydrateApiKeyForProvider(provider.id)
}

export function getStandaloneWorkbenchModelConfig(): ModelConfigSnapshot {
  return currentConfig
}

export function subscribeStandaloneWorkbenchModelConfig(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useStandaloneWorkbenchModelConfig(): ModelConfigSnapshot {
  useEffect(hydrateStandaloneWorkbenchModelApiKey, [])
  return useSyncExternalStore(
    subscribeStandaloneWorkbenchModelConfig,
    () => currentConfig,
    () => DefaultModelConfig
  )
}

/** 同一协议下不同会话可选同名模型。切换设置后，已选会话仍按自己的连接读取，删除后留空。 */
export function useWorkbenchSessionModelConfig(selection?: {
  provider: string
  model: string
}): ModelConfigSnapshot {
  const current = useStandaloneWorkbenchModelConfig()
  const id = selection?.provider
  const model = selection?.model
  const pinned = useMemo((): ModelConfigSnapshot | null => {
    if (
      !id ||
      !model ||
      id === current.provider ||
      workbenchProviderProtocol(id) !== workbenchProviderProtocol(current.provider)
    )
      return null
    const provider = getStandaloneWorkbenchModelProviderPreset(id).id
    const profile = readModelProviderProfile(provider)
    return {
      provider,
      model,
      displayName: profile.displayName,
      baseURL: profile.baseURL ?? '',
      apiKey: '',
      apiKeyReady: false,
      assistantModel: profile.assistantModel ?? '',
      automaticMemory: profile.automaticMemory ?? false,
      completionModel: profile.completionModel ?? '',
      commitMessageModel: profile.commitMessageModel ?? '',
      commitMessageInstructions: current.commitMessageInstructions,
    }
  }, [current, id, model])
  const [loaded, setLoaded] = useState<{ config: ModelConfigSnapshot; apiKey: string }>()
  useEffect(() => {
    if (!pinned) return
    let active = true
    const read = pinned.baseURL
      ? window.velarosWorkbenchModel.getApiKey({ provider: pinned.provider })
      : Promise.resolve('')
    void read
      .catch(() => '')
      .then((apiKey) => {
        if (active) setLoaded({ config: pinned, apiKey })
      })
    return () => {
      active = false
    }
  }, [pinned])
  return useMemo(() => {
    if (pinned)
      return loaded?.config === pinned
        ? { ...pinned, apiKey: loaded.apiKey, apiKeyReady: true }
        : pinned
    return id === current.provider && model ? { ...current, model } : current
  }, [current, id, model, pinned, loaded])
}
