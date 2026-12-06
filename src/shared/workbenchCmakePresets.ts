import { isRecord } from '@velaros-ai/velaros/core/utils/unknownJsonRecord'

export interface WorkbenchCmakePresetFile {
  path: string
  document: Record<string, unknown>
}

const PresetFileLimit = 64

function includePath(from: string, path: string): string | null {
  if (/^[\\/]|^[A-Za-z]:|[$\0]/u.test(path)) return null
  const segments = from.split('/').slice(0, -1)
  for (const part of path.replaceAll('\\', '/').split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!segments.length) return null
      segments.pop()
    } else segments.push(part)
  }
  return segments.join('/') || null
}

export async function readWorkbenchCmakePresets(
  paths: readonly string[],
  readFile: (path: string) => Promise<string | null>
): Promise<WorkbenchCmakePresetFile[]> {
  const seen = new Set<string>()
  const output: WorkbenchCmakePresetFile[] = []
  async function visit(path: string): Promise<void> {
    if (seen.has(path) || seen.size >= PresetFileLimit) return
    seen.add(path)
    try {
      const content = await readFile(path)
      const document: unknown = content === null ? null : JSON.parse(content)
      if (!isRecord(document)) return
      if (Array.isArray(document.include)) {
        for (const entry of document.include) {
          const nested = typeof entry === 'string' ? includePath(path, entry) : null
          if (nested) await visit(nested)
        }
      }
      output.push({ path, document })
    } catch {
      // CMake reports invalid presets when it loads them. Discovery can still use the other files.
    }
  }
  for (const path of paths) await visit(path)
  return output
}

export function readWorkbenchCmakeBuildPreset(
  files: readonly WorkbenchCmakePresetFile[],
  name: string
): { configurePreset: string; configuration?: string; targets: string[] } | null {
  const presets = new Map<string, Record<string, unknown>>()
  for (const { document } of files) {
    if (!Array.isArray(document.buildPresets)) continue
    for (const preset of document.buildPresets) {
      if (isRecord(preset) && typeof preset.name === 'string') presets.set(preset.name, preset)
    }
  }
  const selected = presets.get(name)
  if (!selected || selected.hidden === true) return null

  function inherited(field: string): unknown {
    const visited = new Set<string>()
    function lookup(presetName: string): unknown {
      if (visited.has(presetName) || visited.size >= PresetFileLimit) return undefined
      visited.add(presetName)
      const preset = presets.get(presetName)
      if (!preset) return undefined
      if (Object.hasOwn(preset, field)) return preset[field]
      const parents = Array.isArray(preset.inherits) ? preset.inherits : [preset.inherits]
      for (const parent of parents) {
        if (typeof parent !== 'string') continue
        const value = lookup(parent)
        if (value !== undefined) return value
      }
      return undefined
    }
    return lookup(name)
  }

  const configurePreset = inherited('configurePreset')
  if (typeof configurePreset !== 'string' || !configurePreset) return null
  const configuration = inherited('configuration')
  const targets = inherited('targets')
  return {
    configurePreset,
    ...(typeof configuration === 'string' && configuration && { configuration }),
    targets: (Array.isArray(targets) ? targets : [targets]).filter(
      (value): value is string => typeof value === 'string' && !!value
    ),
  }
}
