import { test, expect } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openWorkbenchEnvironment } from '../src/main/conversation/WorkbenchEnvironment'
test('execution environment is opt-out, persistent and exposes no paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ade-tools-'))
  try {
    const settings = await openWorkbenchEnvironment(root)
    expect(settings.enabled()).toBe(true)
    expect(settings.skillCapture()).toBe(true)
    await settings.updateSkillCapture(false)
    expect((await openWorkbenchEnvironment(root)).skillCapture()).toBe(false)
    expect(settings.enabled()).toBe(true)
    const state = await settings.update(false)
    expect(state.tools.map((item) => item.tool)).toContain('rg')
    expect(state.tools.map((item) => item.tool)).toContain('python3')
    expect(state.tools.every((item) => Object.keys(item).length === 2)).toBe(true)
    expect((await openWorkbenchEnvironment(root)).enabled()).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
