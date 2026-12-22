import { useEffect, useMemo, useState } from 'react'

import type { ProviderModelCatalog } from '@velaros-ai/velaros/model/contracts'

import type {
  WorkbenchListProviderModelsRequest,
  WorkbenchManagedModelProvider,
} from '@shared/workbenchModel'

import {
  isStandaloneWorkbenchManagedProviderId,
  type StandaloneWorkbenchManagedModelState,
} from '../runtime/standaloneWorkbenchManagedModels'
import {
  getStandaloneWorkbenchModelProviderPreset,
  workbenchProviderProtocol,
} from '../runtime/standaloneWorkbenchModelCatalog'
import {
  listWorkbenchConnections,
  type StandaloneWorkbenchModelConfig,
} from '../runtime/standaloneWorkbenchModelConfig'

const EmptyCatalogs: ProviderModelCatalog[] = []
const CatalogRefreshMs = 60_000
const requests = new Map<string, Promise<ProviderModelCatalog>>()
const catalogs = new Map<string, { catalog: ProviderModelCatalog; loadedAt: number }>()

/** 设置和聊天共用远端目录；相同连接只发一次请求，连接变化后不展示旧目录。 */
export function loadWorkbenchProviderModelCatalog(
  request: WorkbenchListProviderModelsRequest,
  refresh = false
): Promise<ProviderModelCatalog> {
  const protocol = workbenchProviderProtocol(request.provider)
  if (protocol !== request.provider && (!request.apiKey.trim() || !request.baseURL.trim()))
    return Promise.reject(new Error('Incomplete model connection'))
  const target =
    protocol === request.provider
      ? request
      : { ...request, provider: getStandaloneWorkbenchModelProviderPreset(protocol).id }
  const key = JSON.stringify(request)
  const pending = requests.get(key)
  if (pending) return pending
  const cached = catalogs.get(key)
  if (!refresh && cached && Date.now() - cached.loadedAt < CatalogRefreshMs)
    return Promise.resolve(cached.catalog)
  const promise = window.velarosWorkbenchModel
    .listProviderModels(target)
    .then((remote) => {
      if (remote.provider !== target.provider) throw new Error('Unexpected model catalog provider')
      const catalog = target === request ? remote : { ...remote, provider: request.provider }
      if (!catalog.error) catalogs.set(key, { catalog, loadedAt: Date.now() })
      return catalog
    })
    .finally(() => requests.delete(key))
  requests.set(key, promise)
  return promise
}

export function useWorkbenchProviderModelCatalog(
  config: StandaloneWorkbenchModelConfig,
  managedProvider?: WorkbenchManagedModelProvider,
  enabled = true,
  managedState?: StandaloneWorkbenchManagedModelState
): { catalog: ProviderModelCatalog | null; loading: boolean; error: string | null } {
  const request = useMemo<WorkbenchListProviderModelsRequest>(
    () => ({
      provider: config.provider,
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      purpose: 'chat',
    }),
    [config.apiKey, config.baseURL, config.provider]
  )
  const [result, setResult] = useState<{
    request: WorkbenchListProviderModelsRequest
    catalog: ProviderModelCatalog | null
    loading: boolean
    error: string | null
  } | null>(null)
  const managed = isStandaloneWorkbenchManagedProviderId(config.provider)
  const incomplete =
    getStandaloneWorkbenchModelProviderPreset(config.provider).baseURLConfigurable &&
    (!config.apiKey.trim() || !config.baseURL.trim())

  useEffect(() => {
    if (!enabled || managed || incomplete) return
    let active = true
    const load = (refresh = false): void => {
      setResult((previous) => ({
        request,
        catalog: previous?.request === request ? previous.catalog : null,
        loading: true,
        error: null,
      }))
      void loadWorkbenchProviderModelCatalog(request, refresh).then(
        (catalog) => {
          if (active)
            setResult((previous) => ({
              request,
              catalog: catalog.error
                ? previous?.request === request
                  ? previous.catalog
                  : null
                : catalog,
              loading: false,
              error: catalog.error ?? null,
            }))
        },
        (error: unknown) => {
          if (active)
            setResult((previous) => ({
              request,
              catalog: previous?.request === request ? previous.catalog : null,
              loading: false,
              error: error instanceof Error ? error.message : String(error),
            }))
        }
      )
    }
    load()
    const refresh = (): void => load(true)
    window.addEventListener('focus', refresh)
    window.addEventListener('online', refresh)
    return () => {
      active = false
      window.removeEventListener('focus', refresh)
      window.removeEventListener('online', refresh)
    }
  }, [enabled, managed, request, incomplete])

  const managedCatalog = useMemo<ProviderModelCatalog | null>(
    () =>
      managedProvider?.enabled
        ? {
            provider: config.provider,
            source: 'remote',
            fetchedAt: 0,
            models: managedProvider.models
              .filter((model) => model.status === 'available')
              .map((model) => ({ id: model.id, label: model.label })),
          }
        : null,
    [config.provider, managedProvider]
  )
  if (managed)
    return {
      catalog: managedCatalog,
      loading: enabled && managedState?.status === 'loading',
      error: enabled && managedState?.status === 'error' ? managedState.error : null,
    }
  if (incomplete) return { catalog: null, loading: false, error: null }
  if (result?.request !== request) return { catalog: null, loading: enabled, error: null }
  return result
}

/** 聊天菜单同时列出同协议的其它连接，单个目录失败不影响其它连接。 */
export function useWorkbenchSiblingCatalogs(
  config: StandaloneWorkbenchModelConfig,
  enabled: boolean
): ProviderModelCatalog[] {
  const [result, setResult] = useState<{
    config: StandaloneWorkbenchModelConfig
    catalogs: ProviderModelCatalog[]
  }>()
  useEffect(() => {
    if (!enabled || !getStandaloneWorkbenchModelProviderPreset(config.provider).baseURLConfigurable)
      return
    const protocol = workbenchProviderProtocol(config.provider)
    const siblings = listWorkbenchConnections().filter(
      (row) =>
        row.provider !== config.provider &&
        row.baseURL.trim() &&
        workbenchProviderProtocol(row.provider) === protocol
    )
    if (!siblings.length) return
    let active = true
    const load = (refresh: boolean) => {
      void Promise.allSettled(
        siblings.map(async ({ provider, baseURL }) => {
          const apiKey = await window.velarosWorkbenchModel.getApiKey({ provider })
          if (!active || !apiKey.trim()) return
          return loadWorkbenchProviderModelCatalog(
            { provider, apiKey, baseURL, purpose: 'chat' },
            refresh
          )
        })
      ).then((results) => {
        if (active)
          setResult({
            config,
            catalogs: results.flatMap((entry) =>
              entry.status === 'fulfilled' &&
              entry.value &&
              !entry.value.error &&
              entry.value.models.length
                ? [entry.value]
                : []
            ),
          })
      })
    }
    load(false)
    const refresh = () => load(true)
    window.addEventListener('focus', refresh)
    return () => {
      active = false
      window.removeEventListener('focus', refresh)
    }
  }, [config, enabled])
  return enabled && result?.config === config ? result.catalogs : EmptyCatalogs
}
