import { ipcMain, shell, type IpcMainEvent, type WebContents } from 'electron'

import type { ProviderModelCatalogApi } from '@velaros-ai/velaros/model'
import type { ChatProviderId, ListProviderModelsRequest } from '@velaros-ai/velaros/model/contracts'

import {
  type WorkbenchListProviderModelsRequest,
  type WorkbenchManagedModelProviderId,
  type WorkbenchModelApiKeyRequest,
  type WorkbenchModelApiKeyUpdate,
  WorkbenchModelChannels,
} from '../../shared/workbenchModel'
import type { WorkbenchAccountService } from '../account/WorkbenchAccountService'

import { WorkbenchModelCredentialStore } from './WorkbenchModelCredentialStore'
import { WorkbenchModelPreferencesFile } from './WorkbenchModelPreferencesFile'

export function registerWorkbenchModelIpc(
  getService: () => Promise<ProviderModelCatalogApi>,
  dataRootDir: string,
  accountService: WorkbenchAccountService
): () => void {
  const credentialStore = new WorkbenchModelCredentialStore(dataRootDir)
  const subscribers = new Set<WebContents>()
  const publish = (except?: WebContents) => {
    for (const web of subscribers)
      if (web !== except && !web.isDestroyed()) web.send(WorkbenchModelChannels.preferencesChanged)
  }
  const file = new WorkbenchModelPreferencesFile(dataRootDir, publish)
  const readPreferences = (event: IpcMainEvent, seed: unknown) => {
    const web = event.sender
    if (!subscribers.has(web)) {
      subscribers.add(web)
      web.once('destroyed', () => subscribers.delete(web))
    }
    try {
      event.returnValue = { value: file.read(seed) }
    } catch (error) {
      event.returnValue = { error: String(error) }
    }
  }
  const updatePreferences = (event: IpcMainEvent, before: unknown, after: unknown) => {
    try {
      event.returnValue = { value: file.update(before, after) }
      publish(event.sender)
    } catch (error) {
      event.returnValue = { error: String(error) }
    }
  }
  ipcMain.on(WorkbenchModelChannels.readPreferences, readPreferences)
  ipcMain.on(WorkbenchModelChannels.updatePreferences, updatePreferences)
  ipcMain.handle(WorkbenchModelChannels.revealPreferences, () => shell.showItemInFolder(file.path))
  ipcMain.handle(WorkbenchModelChannels.listProviderModels, async (_event, request: unknown) => {
    const parsed = readListProviderModelsRequest(request)
    const providerId = readManagedProviderId(parsed.provider)
    return providerId
      ? accountService.listManagedProviderModels(providerId)
      : (await getService()).listProviderModels(parsed)
  })
  ipcMain.handle(WorkbenchModelChannels.listManagedProviders, () =>
    accountService.getManagedModelAccess()
  )
  ipcMain.handle(WorkbenchModelChannels.getApiKey, (_event, request: unknown) => {
    const { provider } = readApiKeyRequest(request)
    return file.apiKey(provider) ?? credentialStore.getApiKey(provider)
  })
  ipcMain.handle(WorkbenchModelChannels.setApiKey, async (_event, request: unknown) => {
    const update = readApiKeyUpdate(request)
    await credentialStore.setApiKey(update.provider, update.apiKey)
    if (
      file.apiKey(update.provider) !== undefined &&
      file.apiKey(update.provider) !== update.apiKey
    )
      file.clearKeyOverride(update.provider)
  })

  return () => {
    file.close()
    ipcMain.off(WorkbenchModelChannels.readPreferences, readPreferences)
    ipcMain.off(WorkbenchModelChannels.updatePreferences, updatePreferences)
    ipcMain.removeHandler(WorkbenchModelChannels.revealPreferences)
    ipcMain.removeHandler(WorkbenchModelChannels.listProviderModels)
    ipcMain.removeHandler(WorkbenchModelChannels.listManagedProviders)
    ipcMain.removeHandler(WorkbenchModelChannels.getApiKey)
    ipcMain.removeHandler(WorkbenchModelChannels.setApiKey)
  }
}

function readManagedProviderId(provider: string): WorkbenchManagedModelProviderId | null {
  if (provider === 'velaros' || provider === 'velar-dev') return provider
  return null
}

function readApiKeyRequest(request: unknown): WorkbenchModelApiKeyRequest {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('Model credential request must be an object.')
  }
  const provider = (request as Partial<WorkbenchModelApiKeyRequest>).provider
  if (typeof provider !== 'string' || !provider.trim()) {
    throw new Error('Model credential provider is invalid.')
  }
  return { provider }
}

function readApiKeyUpdate(request: unknown): WorkbenchModelApiKeyUpdate {
  const parsed = readApiKeyRequest(request)
  const apiKey = (request as Partial<WorkbenchModelApiKeyUpdate>).apiKey
  if (typeof apiKey !== 'string') throw new Error('Model credential API key is invalid.')
  return { ...parsed, apiKey }
}

function readListProviderModelsRequest(request: unknown): ListProviderModelsRequest {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('Model catalog request must be an object.')
  }
  const value = request as Partial<Record<keyof WorkbenchListProviderModelsRequest, unknown>>
  if (
    typeof value.provider !== 'string' ||
    typeof value.apiKey !== 'string' ||
    typeof value.baseURL !== 'string'
  ) {
    throw new Error('Model catalog request has invalid provider configuration.')
  }
  if (value.defaultModel !== undefined && typeof value.defaultModel !== 'string') {
    throw new Error('Model catalog default model must be a string.')
  }
  if (value.purpose !== undefined && value.purpose !== 'chat' && value.purpose !== 'embedding') {
    throw new Error('Model catalog purpose is invalid.')
  }

  return {
    provider: value.provider as ChatProviderId,
    apiKey: value.apiKey,
    baseURL: value.baseURL,
    defaultModel: value.defaultModel,
    purpose: value.purpose,
  }
}
