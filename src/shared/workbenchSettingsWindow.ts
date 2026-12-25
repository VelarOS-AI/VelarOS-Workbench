import type { WorkbenchFsCallResult } from './workbenchFs'

/** The settings renderer shares the app origin and its preference stores. */
export const WorkbenchSettingsWindowQuery = 'settings'
export const WorkbenchSettingsTargetQuery = 'settingsTarget'
export type WorkbenchSettingsTarget = 'model'

export const WorkbenchSettingsWindowChannels = {
  open: 'workbench-app:settings-window:open',
  ready: 'workbench-app:settings-window:ready',
  navigate: 'workbench-app:settings-window:navigate',
  close: 'workbench-app:settings-window:close',
  exitProject: 'workbench-app:settings-window:exit-project',
  getWebSearch: 'workbench-app:settings-window:get-web-search',
  updateWebSearch: 'workbench-app:settings-window:update-web-search',
  getCodexFeature: 'workbench-app:settings-window:get-codex-feature',
  updateCodexFeature: 'workbench-app:settings-window:update-codex-feature',
  codexFeatureChanged: 'workbench-app:settings-window:codex-feature-changed',
  getExecutionEnvironment: 'workbench-app:settings-window:get-execution-environment',
  updateExecutionEnvironment: 'workbench-app:settings-window:update-execution-environment',
} as const

export type WorkbenchWebSearchProvider = 'browser' | 'tavily' | 'custom'

export interface WorkbenchWebSearchSettings {
  provider: WorkbenchWebSearchProvider
  tavilyConfigured: boolean
  custom: { endpoint: string } | null
}

export type WorkbenchWebSearchUpdate =
  | { action: 'select'; provider: WorkbenchWebSearchProvider }
  | { action: 'remove'; provider: 'tavily' | 'custom' }
  | { action: 'save'; provider: 'tavily'; apiKey: string }
  | { action: 'save'; provider: 'custom'; endpoint: string; apiKey: string }

export interface WorkbenchExecutionEnvironmentState {
  enabled: boolean
  skillCapture: boolean
  tools: readonly { tool: string; available: boolean }[]
}

export const WorkbenchCodexCustomProvider = 'velaros-ade-responses'

export interface WorkbenchCodexFeatureState {
  version: string | null
  active: boolean
  provider: string | null
  supported: boolean
  custom: { baseURL: string; model: string; hasApiKey: boolean } | null
}

export interface WorkbenchCodexService {
  id: string
  name: string
}

export type WorkbenchCodexFeatureAction =
  | { action: 'install' | 'remove' }
  | { action: 'activate'; active: boolean }
  | { action: 'select-provider'; provider: string | null }
  | { action: 'save-service'; baseURL: string; model: string; apiKey?: string }

export interface WorkbenchSettingsWindowBridge {
  getCodexFeature: () => Promise<
    WorkbenchFsCallResult<WorkbenchCodexFeatureState & { services: WorkbenchCodexService[] }>
  >
  updateCodexFeature: (
    action: WorkbenchCodexFeatureAction
  ) => Promise<WorkbenchFsCallResult<WorkbenchCodexFeatureState>>
  onCodexFeatureChanged: (listener: () => void) => () => void
  getExecutionEnvironment: () => Promise<WorkbenchFsCallResult<WorkbenchExecutionEnvironmentState>>
  updateExecutionEnvironment: (
    action: boolean | 'capture-on' | 'capture-off'
  ) => Promise<WorkbenchFsCallResult<WorkbenchExecutionEnvironmentState>>
  open: (target?: WorkbenchSettingsTarget) => Promise<void>
  ready: () => Promise<void>
  onNavigate: (listener: (target: WorkbenchSettingsTarget) => void) => () => void
  close: () => Promise<void>
  exitProject: () => Promise<void>
  getWebSearch: () => Promise<WorkbenchWebSearchSettings>
  updateWebSearch: (
    update: WorkbenchWebSearchUpdate
  ) => Promise<WorkbenchFsCallResult<WorkbenchWebSearchSettings>>
}
