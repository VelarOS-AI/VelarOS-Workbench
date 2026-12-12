import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createProjectKernel } from '@velaros-ai/capabilities/project'
import { test } from 'bun:test'

import { projectLocalHistoryPlugin } from '../src/main/conversation/WorkbenchConversationProject'
import { WorkbenchLocalHistoryStore } from '../src/main/workspace/LocalHistoryStore'
import { createWorkbenchAppParts } from '../src/main/workspace/Parts'
import { WorkbenchAppStoragePaths } from '../src/main/workspace/StoragePaths'

function withHistory(action: (projectRoot: string, dataRoot: string) => Promise<void>) {
  return async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), 'workbench-history-')))
    const projectRoot = join(scratch, 'project')
    try {
      await mkdir(projectRoot)
      await action(projectRoot, join(scratch, 'data'))
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }
}

void test(
  'local history rotates draft checkpoints and retains older days under heavy editing',
  withHistory(async (root, data) => {
    const day = 86_400_000
    let now = Date.UTC(2026, 10, 1)
    const paths = new WorkbenchAppStoragePaths(data)
    const store = new WorkbenchLocalHistoryStore(paths, () => now)
    store.capture(root, 'main.ts', 'last month')
    now += 20 * day
    store.capture(root, 'main.ts', 'last week')
    now += 7 * day
    for (let index = 0; index < 112; index++) {
      now += 1000
      store.capture(root, 'main.ts', String(index))
    }
    store.capture(root, 'main.ts', 'draft old', { draft: true })
    now += 1000
    store.capture(root, 'main.ts', 'draft new', { draft: true })
    const reopened = new WorkbenchLocalHistoryStore(paths, () => now)
    const { entries } = reopened.list(root, 'main.ts')
    const contents = await Promise.all(
      entries.map(async ({ id }) => (await reopened.read(root, 'main.ts', id)).content)
    )
    assert.equal(contents[0], 'draft new')
    assert.ok(!contents.includes('draft old'))
    assert.ok(contents.includes('last month') && contents.includes('last week'))
    assert.ok(contents.length < 108)
  })
)

void test(
  'Agent project edits archive real disk versions and deleted-file recovery will not overwrite',
  withHistory(async (projectRoot, dataRoot) => {
    const parts = createWorkbenchAppParts(dataRoot, { moveToTrash: async () => {} })
    const path = 'src/example.txt'
    const absolutePath = join(projectRoot, path)
    await mkdir(join(projectRoot, 'src'))
    await writeFile(absolutePath, 'before agent\n')
    const kernel = await createProjectKernel({
      root: projectRoot,
      plugins: [
        projectLocalHistoryPlugin(projectRoot, (root, paths) =>
          parts.files.captureProjectHistory(root, paths)
        ),
      ],
    })
    const changed = await kernel.prepareEdit({
      operations: [
        {
          operation: {
            type: 'replace_content',
            path,
            content: 'after agent\n',
            expectedContent: 'before agent\n',
            mode: 'edit',
          },
        },
      ],
    })
    await kernel.applyEdit({ transactionId: changed.transactionId })
    assert.equal(await readFile(absolutePath, 'utf8'), 'after agent\n')
    const deleted = await kernel.prepareEdit({
      operations: [{ operation: { type: 'delete_file', path } }],
    })
    await kernel.applyEdit({ transactionId: deleted.transactionId })
    await assert.rejects(stat(absolutePath), { code: 'ENOENT' })

    assert.deepEqual(
      (await parts.files.listDirectoryLocalHistory({ projectRoot, path: '.' })).map(
        (entry) => entry.path
      ),
      [path, path]
    )
    const { entries } = parts.files.listLocalHistory({ projectRoot, path })
    const contents = await Promise.all(
      entries.map(
        async ({ id }) =>
          (await parts.files.readLocalHistorySnapshot({ projectRoot, path, id })).content
      )
    )
    assert.deepEqual(contents, ['after agent\n', 'before agent\n'])
    await rm(join(projectRoot, 'src'), { recursive: true })
    const request = { projectRoot, path, content: contents[1]!, createParents: true }
    await parts.files.restoreMissingFile(request)
    assert.equal(await readFile(absolutePath, 'utf8'), 'before agent\n')
    await assert.rejects(parts.files.restoreMissingFile(request))
  })
)

void test(
  'recovering a deleted text file uses the selected snapshot and its original text format',
  withHistory(async (projectRoot, dataRoot) => {
    const parts = createWorkbenchAppParts(dataRoot, { moveToTrash: async () => {} })
    const path = 'windows.txt'
    const absolutePath = join(projectRoot, path)
    const original = Buffer.from('\uFEFFline one\r\nline two\r\n')
    await writeFile(absolutePath, original)
    await parts.files.captureProjectHistory(projectRoot, [path])
    const { entries } = parts.files.listLocalHistory({ projectRoot, path })
    await rm(absolutePath)

    await parts.files.restoreMissingFile({
      projectRoot,
      path,
      content: 'ignore this stale preview',
      localHistorySnapshotId: entries[0]!.id,
    })
    assert.deepEqual(await readFile(absolutePath), original)
  })
)

void test(
  'directory history combines existing and deleted descendants newest first and excludes siblings',
  withHistory(async (projectRoot, dataRoot) => {
    const parts = createWorkbenchAppParts(dataRoot, { moveToTrash: async () => {} })
    const store = new WorkbenchLocalHistoryStore(new WorkbenchAppStoragePaths(dataRoot), () => now)
    let now = Date.now()
    await mkdir(join(projectRoot, 'src'))
    await writeFile(join(projectRoot, 'src', 'present.ts'), 'current')
    store.capture(projectRoot, 'src/present.ts', 'first')
    now += 1000
    store.capture(projectRoot, 'src-other/exclude.ts', 'sibling')
    now += 1000
    store.capture(projectRoot, 'src/deep/gone.ts', 'deleted')
    now += 1000
    store.capture(projectRoot, 'src/present.ts', 'latest')
    store.capture(join(projectRoot, 'other'), 'src/foreign.ts', 'foreign project')

    const entries = await parts.files.listDirectoryLocalHistory({ projectRoot, path: 'src' })
    assert.deepEqual(
      entries.map((entry) => entry.path),
      ['src/present.ts', 'src/deep/gone.ts', 'src/present.ts']
    )
    assert.ok(entries[0]!.savedAt > entries[1]!.savedAt)
    assert.equal(
      (await parts.files.readLocalHistorySnapshot({ projectRoot, ...entries[1]! })).content,
      'deleted'
    )
  })
)
