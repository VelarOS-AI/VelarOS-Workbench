import { type FSWatcher, mkdirSync, readFileSync, watch } from 'node:fs'
import { join } from 'node:path'
import { Log } from '@velaros-ai/velaros/core'
import { writeTextFileAtomicallySync } from '@velaros-ai/velaros/core/utils/FilePersistence'
import {
  WorkbenchProfileFields,
  type WorkbenchModelPreferences,
  type WorkbenchModelProfile,
} from '../../shared/workbenchModelPreferences'

type DiskProfile = WorkbenchModelProfile & { apiKey?: string }
type Document = WorkbenchModelPreferences & { profiles: Record<string, DiskProfile> }

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function parse(value: unknown): Document {
  if (
    !record(value) ||
    !record(value.profiles) ||
    typeof value.provider !== 'string' ||
    !value.provider.trim() ||
    (value.commitMessageInstructions !== undefined &&
      typeof value.commitMessageInstructions !== 'string')
  )
    throw new Error('Invalid model-settings.json')
  const profiles: Record<string, DiskProfile> = Object.create(null)
  for (const [id, row] of Object.entries(value.profiles)) {
    if (!record(row) || !id.trim() || Object.hasOwn(Object.prototype, id))
      throw new Error('Invalid model profile')
    for (const [key, field] of Object.entries(row)) {
      if (
        key === 'apiKey'
          ? typeof field !== 'string'
          : !WorkbenchProfileFields.some((name) => name === key) ||
            typeof field !== (key === 'automaticMemory' ? 'boolean' : 'string')
      )
        throw new Error(`Invalid model profile field: ${key}`)
    }
    profiles[id] = { ...row }
  }
  return {
    provider: value.provider,
    commitMessageInstructions: value.commitMessageInstructions ?? '',
    profiles,
  }
}

function preferences(doc: Document): WorkbenchModelPreferences {
  return {
    ...doc,
    profiles: Object.fromEntries(
      Object.entries(doc.profiles).map(([id, { apiKey: _, ...fields }]) => [id, fields])
    ),
  }
}

/** 同步入口复用 renderer 既有的即时选择语义。只在首次读取、编辑或文件变更时访问磁盘。 */
export class WorkbenchModelPreferencesFile {
  readonly path: string
  private readonly watcher: FSWatcher
  private document?: Document
  private text?: string
  constructor(
    root: string,
    private readonly notify: () => void
  ) {
    const name = 'model-settings.json'
    this.path = join(root, name)
    mkdirSync(root, { recursive: true, mode: 0o700 })
    // Watch the directory so a replacement by rename is observed even if timestamps match.
    this.watcher = watch(root, { persistent: false }, (_event, fileName) => {
      if (fileName === name || fileName === null) this.reload()
    })
    this.watcher.on('error', (error) =>
      Log.tag('WorkbenchModelPreferencesFile').caught('Failed to watch model settings', error)
    )
  }
  private reload = (): void => {
    try {
      this.readDisk()
    } catch {
      /* 编辑器临时写出不完整的 JSON 时保留上一份配置。 */
    }
  }
  private readDisk(): Document {
    const text = readFileSync(this.path, 'utf8')
    if (text !== this.text) {
      let value: unknown
      try {
        value = JSON.parse(text)
      } catch {
        throw new Error('Invalid JSON in model-settings.json')
      }
      const doc = parse(value)
      this.document = doc
      this.text = text
      this.notify()
    }
    return this.document!
  }
  read(seed: unknown): WorkbenchModelPreferences {
    if (!this.document) {
      try {
        this.readDisk()
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        this.write(preferences(parse(seed)))
      }
    }
    return preferences(this.document!)
  }
  private write(doc: Document): void {
    const text = JSON.stringify(doc, null, 2) + '\n'
    writeTextFileAtomicallySync(this.path, text, { mode: 0o600 })
    this.text = text
    this.document = doc
  }
  update(before: unknown, after: unknown): WorkbenchModelPreferences {
    const prev = preferences(parse(before))
    const next = preferences(parse(after))
    const doc = structuredClone(this.readDisk())
    if (prev.provider !== next.provider) doc.provider = next.provider
    if (prev.commitMessageInstructions !== next.commitMessageInstructions)
      doc.commitMessageInstructions = next.commitMessageInstructions
    for (const id of new Set([...Object.keys(prev.profiles), ...Object.keys(next.profiles)])) {
      const old = prev.profiles[id]
      const row = next.profiles[id]
      if (!row) {
        delete doc.profiles[id]
        continue
      }
      if (old && !doc.profiles[id]) continue
      const target = (doc.profiles[id] ??= {})
      for (const field of WorkbenchProfileFields) {
        if (old?.[field] === row[field]) continue
        if (row[field] === undefined) delete target[field]
        else Object.assign(target, { [field]: row[field] })
      }
    }
    this.write(doc)
    return preferences(doc)
  }
  apiKey(id: string): string | undefined {
    return this.document?.profiles[id]?.apiKey
  }
  clearKeyOverride(id: string): void {
    const doc = this.readDisk()
    if (doc.profiles[id]?.apiKey === undefined) return
    const next = structuredClone(doc)
    delete next.profiles[id]!.apiKey
    this.write(next)
    this.notify()
  }
  close(): void {
    this.watcher.close()
  }
}
