import type {
  WorkbenchReadFileResult,
  WorkbenchSaveFileRequest,
  WorkbenchSaveFileResult,
} from './contracts/workbench'
import type { WorkbenchFsCallResult } from './workbenchFs'

export const WorkbenchLightWindowQuery = 'light'

export const WorkbenchLightWindowChannels = {
  getState: 'workbench-app:light-window:get-state',
  stateChanged: 'workbench-app:light-window:state-changed',
  pickFiles: 'workbench-app:light-window:pick-files',
  closeFiles: 'workbench-app:light-window:close-files',
  read: 'workbench-app:light-window:read',
  save: 'workbench-app:light-window:save',
} as const

export interface WorkbenchLightWindowFile {
  id: number
  path: string
}

export interface WorkbenchLightWindowState {
  revision: number
  files: WorkbenchLightWindowFile[]
  reveal: { id: number; revision: number } | null
}

export type WorkbenchLightWindowSave = Pick<
  WorkbenchSaveFileRequest,
  'content' | 'encoding' | 'eol'
> & {
  id: number
  expectedModifiedAt: number
  expectedSize: number
}

export interface WorkbenchLightWindowBridge {
  getState: () => Promise<WorkbenchFsCallResult<WorkbenchLightWindowState>>
  onStateChanged: (listener: (state: WorkbenchLightWindowState) => void) => () => void
  pickFiles: () => Promise<WorkbenchFsCallResult<void>>
  closeFiles: (ids: number[]) => Promise<WorkbenchFsCallResult<void>>
  read: (id: number) => Promise<WorkbenchFsCallResult<WorkbenchReadFileResult>>
  save: (
    request: WorkbenchLightWindowSave
  ) => Promise<WorkbenchFsCallResult<WorkbenchSaveFileResult>>
}
