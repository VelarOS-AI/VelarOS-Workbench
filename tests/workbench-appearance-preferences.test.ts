import { readFileSync } from 'node:fs'

import { describe, expect, test } from 'bun:test'

import {
  DEFAULT_WORKBENCH_PREFERENCES,
  getWorkbenchFileTreeRowHeight,
  isWorkbenchDarkTheme,
  normalizeWorkbenchPreferences,
  readWorkbenchPreferences,
  saveWorkbenchPreferences,
  updateWorkbenchPreferences,
  WORKBENCH_PREFERENCES_CHANGED_EVENT,
  type WorkbenchPreferences,
  type WorkbenchThemeId,
} from '../src/renderer/src/models/workbenchPreferences'
import type { StorageLike } from '../src/renderer/src/support/localStorageJsonStore'
import { getWorkbenchColorTokens, type WorkbenchAccent } from '../src/shared/workbenchAppearance'

function source(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
}

describe('Workbench appearance preferences', () => {
  test('matches the selected accent to primary controls and uses the theme for Vue file colors', () => {
    const accents: WorkbenchAccent[] = [
      'blue',
      'violet',
      'rose',
      'orange',
      'amber',
      'green',
      'teal',
      'slate',
    ]
    for (const accent of accents) {
      const light = getWorkbenchColorTokens('light-modern', accent)
      const dark = getWorkbenchColorTokens('dark-modern', accent)
      for (const palette of [light, dark, getWorkbenchColorTokens('warm-paper', accent)]) {
        expect(palette['--primary']).toBe(palette[`--workbench-accent-${accent}`])
        expect(palette['--workbench-accent-solid']).toBe(palette['--primary'])
      }
      expect(light['--workbench-file-vue']).toBe('#227b5c')
      expect(dark['--workbench-file-vue']).toBe(dark['--status-green'])
      expect(dark['--workbench-file-vue']).not.toBe(light['--workbench-file-vue'])
      expect(light['--workbench-file-jsx']).toBe('#815e46')
      expect(dark['--workbench-file-jsx']).toBe('#dbb594')
    }
  })
  test('offers two neutral themes and two visually distinct color themes', () => {
    expect(normalizeWorkbenchPreferences({ theme: 'light-modern' }).theme).toBe('light-modern')
    expect(normalizeWorkbenchPreferences({ theme: 'dark-modern' }).theme).toBe('dark-modern')
    expect(normalizeWorkbenchPreferences({ theme: 'warm-paper' }).theme).toBe('warm-paper')
    expect(normalizeWorkbenchPreferences({ theme: 'midnight-blue' }).theme).toBe('midnight-blue')
    expect(isWorkbenchDarkTheme('warm-paper')).toBe(false)
    expect(isWorkbenchDarkTheme('midnight-blue')).toBe(true)

    const shellStyles = source('src/renderer/src/styles/01-shell.module.css')
    expect(shellStyles).toMatch(/data-workbench-theme=["']warm-paper["']/u)
    expect(shellStyles).toMatch(/data-workbench-theme=["']midnight-blue["']/u)
  })

  test('uses the default theme for a retired theme ID', () => {
    expect(normalizeWorkbenchPreferences({ theme: 'dark-plus' as WorkbenchThemeId }).theme).toBe(
      DEFAULT_WORKBENCH_PREFERENCES.theme
    )
  })

  test('keeps inline type hints off until the user enables them', () => {
    expect(normalizeWorkbenchPreferences({}).editorShowTypeHints).toBe(false)
    expect(normalizeWorkbenchPreferences({ editorShowTypeHints: true }).editorShowTypeHints).toBe(
      true
    )
  })

  test('execution debug is opt-in and persists independently of other preferences', () => {
    let raw = JSON.stringify({ agentFollowEditor: false })
    const storage: StorageLike = {
      getItem: () => raw,
      setItem: (_key, value) => {
        raw = value
      },
      removeItem: () => undefined,
    }
    expect(readWorkbenchPreferences(storage).executionDebug).toBe(false)
    for (const executionDebug of [true, false]) {
      const target = new EventTarget() as Window
      expect(updateWorkbenchPreferences({ executionDebug }, storage, target).ok).toBe(true)
      expect(readWorkbenchPreferences(storage)).toMatchObject({
        executionDebug,
        agentFollowEditor: false,
      })
    }
  })

  test('follows agent edits by default and persists the opt-out', () => {
    let raw = JSON.stringify({ agentReviewChanges: false })
    const storage: StorageLike = {
      getItem: () => raw,
      setItem: (_key, value) => {
        raw = value
      },
      removeItem: () => undefined,
    }

    expect(readWorkbenchPreferences(storage).agentFollowEditor).toBe(true)
    expect(
      updateWorkbenchPreferences({ agentFollowEditor: false }, storage, new EventTarget() as Window)
        .ok
    ).toBe(true)
    expect(readWorkbenchPreferences(storage)).toMatchObject({
      agentReviewChanges: false,
      agentFollowEditor: false,
    })
  })

  test('density changes virtual rows and visible chrome geometry', () => {
    expect(getWorkbenchFileTreeRowHeight('compact')).toBe(20)
    expect(getWorkbenchFileTreeRowHeight('balanced')).toBe(23)
    expect(getWorkbenchFileTreeRowHeight('comfortable')).toBe(27)

    const shellStyles = source('src/renderer/src/styles/01-shell.module.css')
    const layoutStyles = source('src/renderer/src/styles/03-layout.module.css')
    const settingsStyles = source('src/renderer/src/styles/14-settings.module.css')
    const embeddedKernel = source(
      'src/renderer/src/components/embedded/WorkbenchEmbeddedKernel.tsx'
    )

    expect(shellStyles).toContain('--workbench-topbar-height: 32px')
    expect(shellStyles).toContain('--workbench-topbar-height: 42px')
    expect(layoutStyles).toContain('min-height: var(--workbench-topbar-height)')
    expect(settingsStyles).toContain('min-height: var(--workbench-settings-row-height)')
    expect(embeddedKernel).toContain('data-workbench-density={embeddedChrome.density}')
    expect(embeddedKernel).not.toContain('data-workbench-density="compact"')
  })

  test('merges preference patches with the latest durable values before notifying readers', () => {
    const key = 'velaros.workbench.preferences.v1'
    const values = new Map([
      [key, JSON.stringify({ ...DEFAULT_WORKBENCH_PREFERENCES, memoryEnabled: false })],
    ])
    const storage: StorageLike = {
      getItem: (name) => values.get(name) ?? null,
      setItem: (name, value) => {
        values.set(name, value)
      },
      removeItem: (name) => {
        values.delete(name)
      },
    }
    const target = new EventTarget()
    const observed: WorkbenchPreferences[] = []
    target.addEventListener(WORKBENCH_PREFERENCES_CHANGED_EVENT, () => {
      observed.push(readWorkbenchPreferences(storage))
    })

    expect(
      updateWorkbenchPreferences({ theme: 'dark-modern' }, storage, target as unknown as Window).ok
    ).toBe(true)
    expect(
      updateWorkbenchPreferences(
        { diffLayout: 'split', editorShowTypeHints: true },
        storage,
        target as unknown as Window
      ).ok
    ).toBe(true)
    expect(
      updateWorkbenchPreferences(
        (current) => ({ editorWordWrap: !current.editorWordWrap }),
        storage,
        target as unknown as Window
      ).ok
    ).toBe(true)

    const saved = readWorkbenchPreferences(storage)
    expect(saved.theme).toBe('dark-modern')
    expect(saved.diffLayout).toBe('split')
    expect(saved.editorWordWrap).toBe(true)
    expect(saved.editorShowTypeHints).toBe(true)
    expect(saved.memoryEnabled).toBe(false)
    expect(observed).toHaveLength(3)
    expect(observed[0]?.diffLayout).toBe('unified')
    expect(observed[1]?.theme).toBe('dark-modern')
    expect(observed[2]).toEqual(saved)
  })

  test('keeps durable preferences and emits no change when saving is rejected', () => {
    const key = 'velaros.workbench.preferences.v1'
    const original = JSON.stringify({ ...DEFAULT_WORKBENCH_PREFERENCES, theme: 'midnight-blue' })
    const values = new Map([[key, original]])
    const storage: StorageLike = {
      getItem: (name) => values.get(name) ?? null,
      setItem: () => {
        throw new Error('quota rejected')
      },
      removeItem: (name) => {
        values.delete(name)
      },
    }
    const target = new EventTarget()
    let changes = 0
    target.addEventListener(WORKBENCH_PREFERENCES_CHANGED_EVENT, () => {
      changes += 1
    })

    const result = updateWorkbenchPreferences(
      { diffLayout: 'split' },
      storage,
      target as unknown as Window
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.message).toContain('quota rejected')
    expect(
      saveWorkbenchPreferences(DEFAULT_WORKBENCH_PREFERENCES, storage, target as unknown as Window)
        .ok
    ).toBe(false)
    expect(changes).toBe(0)
    expect(values.get(key)).toBe(original)
    expect(readWorkbenchPreferences(storage).diffLayout).toBe('unified')
    expect(readWorkbenchPreferences(storage).theme).toBe('midnight-blue')
  })

  test('refuses unreadable preference patches while allowing an explicit reset', () => {
    const key = 'velaros.workbench.preferences.v1'
    for (const failure of ['read', 'parse', 'shape', 'empty'] as const) {
      let raw =
        failure === 'parse'
          ? '{"theme":'
          : failure === 'shape'
            ? '[]'
            : failure === 'empty'
              ? ''
              : JSON.stringify({ theme: 'midnight-blue' })
      const original = raw
      let writes = 0
      const storage: StorageLike = {
        getItem: () => {
          if (failure === 'read') throw new Error('read unavailable')
          return raw
        },
        setItem: (name, value) => {
          expect(name).toBe(key)
          writes += 1
          raw = value
        },
        removeItem: () => undefined,
      }
      const target = new EventTarget()
      let changes = 0
      target.addEventListener(WORKBENCH_PREFERENCES_CHANGED_EVENT, () => {
        changes += 1
      })

      expect(
        updateWorkbenchPreferences({ theme: 'warm-paper' }, storage, target as unknown as Window).ok
      ).toBe(false)
      expect(writes).toBe(0)
      expect(changes).toBe(0)
      expect(raw).toBe(original)

      expect(
        saveWorkbenchPreferences(
          DEFAULT_WORKBENCH_PREFERENCES,
          storage,
          target as unknown as Window
        ).ok
      ).toBe(true)
      expect(writes).toBe(1)
      expect(changes).toBe(1)
      expect(JSON.parse(raw)).toEqual(DEFAULT_WORKBENCH_PREFERENCES)
    }
  })
})
