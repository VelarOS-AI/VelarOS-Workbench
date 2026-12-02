import type {
  WorkbenchReadFileResult,
  WorkbenchSaveFileRequest,
  WorkbenchSaveFileResult,
} from './contracts/workbench'
import type { WorkbenchFsCallResult } from './workbenchFs'

export const WorkbenchLightWindowQuery = 'light'

export const WorkbenchLightWindowChannels = {
  read: 'workbench-app:light-window:read',
  save: 'workbench-app:light-window:save',
} as const

export type WorkbenchLightWindowSave = Pick<
  WorkbenchSaveFileRequest,
  'content' | 'encoding' | 'eol'
> & {
  expectedModifiedAt: number
  expectedSize: number
}

export interface WorkbenchLightWindowBridge {
  read: () => Promise<WorkbenchFsCallResult<WorkbenchReadFileResult>>
  save: (
    request: WorkbenchLightWindowSave
  ) => Promise<WorkbenchFsCallResult<WorkbenchSaveFileResult>>
}
