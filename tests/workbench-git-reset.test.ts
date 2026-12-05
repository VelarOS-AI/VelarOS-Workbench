import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, test } from 'bun:test'

import { commitAll, createGitService, git, withRepository } from './helpers/gitRepository'

async function commitFile(root: string, content: string, subject: string): Promise<string> {
  await writeFile(join(root, 'file.txt'), content)
  await commitAll(root, subject)
  return (await git(root, ['rev-parse', 'HEAD'])).trim()
}

void describe('Workbench Git reset', () => {
  void test('supports soft, mixed and hard reset modes through the service', async () => {
    await withRepository(async (root) => {
      const first = await commitFile(root, 'first\n', 'first')
      const second = await commitFile(root, 'second\n', 'second')
      const service = createGitService()

      const soft = await service.reset(root, first, 'soft')
      assert.equal(soft.reset.mode, 'soft')
      assert.equal((await git(root, ['rev-parse', 'HEAD'])).trim(), first)
      assert.equal((await git(root, ['diff', '--cached', '--name-only'])).trim(), 'file.txt')
      assert.equal(await readFile(join(root, 'file.txt'), 'utf8'), 'second\n')

      await git(root, ['reset', '-q', '--hard', second])
      const mixed = await service.reset(root, first, 'mixed')
      assert.equal(mixed.reset.mode, 'mixed')
      assert.equal((await git(root, ['rev-parse', 'HEAD'])).trim(), first)
      assert.equal((await git(root, ['diff', '--cached', '--name-only'])).trim(), '')
      assert.equal((await git(root, ['diff', '--name-only'])).trim(), 'file.txt')

      await git(root, ['reset', '-q', '--hard', second])
      const hard = await service.reset(root, first, 'hard')
      assert.equal(hard.reset.mode, 'hard')
      assert.equal((await git(root, ['rev-parse', 'HEAD'])).trim(), first)
      assert.equal(await readFile(join(root, 'file.txt'), 'utf8'), 'first\n')
      assert.equal(hard.summary.status?.isClean, true)
    })
  })
})
