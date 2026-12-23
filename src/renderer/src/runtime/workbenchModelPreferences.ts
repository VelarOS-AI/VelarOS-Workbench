import {
  WorkbenchProfileFields,
  type WorkbenchModelPreferences,
  type WorkbenchModelProfile,
} from '@shared/workbenchModelPreferences'

export const ModelConfigStorageKey = 'velaros-workbench-app:model-config'
let cached: WorkbenchModelPreferences | undefined

/** 旧版本把当前连接另存于顶层；首次启动时将它并入同一份 profiles。 */
function legacyPreferences(): WorkbenchModelPreferences {
  const defaults = { provider: 'openrouter', profiles: {}, commitMessageInstructions: '' }
  let value
  try {
    value = JSON.parse(window.localStorage?.getItem?.(ModelConfigStorageKey) ?? '{}')
  } catch {
    return defaults
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return defaults
  const provider = typeof value.provider === 'string' ? value.provider : 'openrouter'
  const profiles = { ...value.profiles }
  if (value.provider) {
    const active: WorkbenchModelProfile = { ...profiles[provider] }
    for (const field of WorkbenchProfileFields) {
      if (value[field] !== undefined) Object.assign(active, { [field]: value[field] })
    }
    profiles[provider] = active
  }
  return { provider, profiles, commitMessageInstructions: value.commitMessageInstructions ?? '' }
}

export function readModelPreferences(refresh = false): WorkbenchModelPreferences {
  const bridge = window.velarosWorkbenchModel
  if (!bridge?.readPreferences) return legacyPreferences()
  if (!cached || refresh) cached = bridge.readPreferences(cached ?? legacyPreferences())
  return cached
}

export function writeModelPreferences(
  before: WorkbenchModelPreferences,
  next: WorkbenchModelPreferences
): void {
  const bridge = window.velarosWorkbenchModel
  if (bridge?.updatePreferences) {
    cached = bridge.updatePreferences(before, next)
    return
  }
  window.localStorage.setItem(
    ModelConfigStorageKey,
    JSON.stringify({ ...next, ...next.profiles[next.provider] })
  )
}
