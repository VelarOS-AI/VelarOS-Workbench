import { expect, test } from 'bun:test'
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkbenchModelPreferencesFile } from '../src/main/model/WorkbenchModelPreferencesFile'

test('connection edits merge with disk and keep file credentials out of preferences', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ade-model-file-'))
  const change = Promise.withResolvers<void>()
  const file = new WorkbenchModelPreferencesFile(root, change.resolve)
  const id = 'anthropic-messages:team'
  const seed = {
    provider: id,
    commitMessageInstructions: '',
    profiles: { [id]: { displayName: 'Original', model: 'first' } },
  }
  try {
    const before = file.read(seed)
    expect(before).toEqual(seed)
    if (process.platform !== 'win32') expect(statSync(file.path).mode & 0o777).toBe(0o600)
    writeFileSync(file.path, '{')
    expect(file.read(seed)).toEqual(before)
    expect(() => file.update(before, before)).toThrow()
    expect(readFileSync(file.path, 'utf8')).toBe('{')
    const edited = {
      ...seed,
      profiles: {
        [id]: { displayName: 'External', model: 'first', apiKey: 'local-test-key' },
        'openai-responses:backup': { model: 'backup' },
      },
    }
    const previousTimes = statSync(file.path)
    writeFileSync(file.path + '.new', JSON.stringify(edited))
    utimesSync(file.path + '.new', previousTimes.atime, previousTimes.mtime)
    renameSync(file.path + '.new', file.path)
    await change.promise
    expect(file.apiKey(id)).toBe('local-test-key')
    const after = file.update(before, {
      ...before,
      profiles: { [id]: { ...before.profiles[id], model: 'second' } },
    })
    expect(after.profiles[id]).toEqual({ displayName: 'External', model: 'second' })
    expect(after.profiles['openai-responses:backup']).toEqual({ model: 'backup' })
    expect(JSON.stringify(after)).not.toContain('local-test-key')
    const reopened = new WorkbenchModelPreferencesFile(root, () => undefined)
    try {
      expect(reopened.read(seed)).toEqual(after)
      expect(reopened.apiKey(id)).toBe('local-test-key')
      reopened.clearKeyOverride(id)
      expect(JSON.parse(readFileSync(file.path, 'utf8')).profiles[id].apiKey).toBeUndefined()
    } finally {
      reopened.close()
    }
  } finally {
    file.close()
    rmSync(root, { recursive: true, force: true })
  }
})
