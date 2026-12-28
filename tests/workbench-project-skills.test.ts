import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'bun:test'

import {
  discoverWorkbenchProjectSkills,
  loadWorkbenchProjectSkill,
} from '../src/main/conversation/WorkbenchProjectSkills'

test('discovers only project-local Skill documents and refuses changed links on load', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'workbench-project-skills-')))
  const root = join(directory, 'project')
  const outside = join(directory, 'outside')
  const valid = join(root, 'skills', 'verify')
  const document = join(valid, 'SKILL.md')
  const signal = new AbortController().signal
  try {
    await mkdir(valid, { recursive: true })
    await mkdir(outside)
    await writeFile(
      document,
      '---\nname: Verify spreadsheet\ndescription: >-\n  Compare the totals\n  and report discrepancies.\n---\nCheck column sums.'
    )
    await writeFile(join(outside, 'SKILL.md'), 'Outside the project.')
    if (process.platform !== 'win32') {
      await symlink(outside, join(root, 'skills', 'linked'))
    }
    const skills = await discoverWorkbenchProjectSkills(root, signal)
    expect(skills.size).toBe(1)
    const skill = [...skills.values()][0]!
    expect(skill.feature).toMatchObject({
      category: 'skill',
      name: 'Verify spreadsheet',
      description: 'Compare the totals and report discrepancies.',
      installed: false,
    })
    expect((await loadWorkbenchProjectSkill(skill, signal)).instructions).toContain(
      'Check column sums.'
    )
    await rm(document)
    if (process.platform !== 'win32') await symlink(join(outside, 'SKILL.md'), document)
    await expect(loadWorkbenchProjectSkill(skill, signal)).rejects.toThrow()
  } finally {
    await rm(directory, { recursive: true })
  }
})
