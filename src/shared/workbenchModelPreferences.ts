/** 可在磁盘编辑的模型偏好。凭据通过独立的凭据端口读取。 */
export interface WorkbenchModelProfile {
  displayName?: string
  baseURL?: string
  model?: string
  assistantModel?: string
  completionModel?: string
  commitMessageModel?: string
  automaticMemory?: boolean
}

export interface WorkbenchModelPreferences {
  provider: string
  commitMessageInstructions: string
  profiles: Record<string, WorkbenchModelProfile>
}

export const WorkbenchProfileFields = [
  'displayName',
  'baseURL',
  'model',
  'assistantModel',
  'completionModel',
  'commitMessageModel',
  'automaticMemory',
] as const
