import assert from 'node:assert/strict'

import { describe, test } from 'bun:test'

import type { SystemWorkspaceGitSummary, WorkspaceGitRoot } from '../src/shared/contracts/system'
import { buildWorkbenchGitTopBarSummary } from '../src/renderer/src/models/git/workbenchGitTopBarModel'
import { resolveWorkbenchGitWorkspaceSessionKey } from '../src/renderer/src/models/project/workbenchProjectSessionModel'
import {
  buildWorkbenchGitRootOptions,
  filterWorkbenchGitEntries,
  hasWorkbenchGitMultipleRoots,
  resolveWorkbenchGitDisplayBranch,
  resolveWorkbenchGitSelectedRootId,
  resolveWorkbenchGitSelectedRootPath,
  narrowWorkbenchGitSummary,
  resolveWorkbenchGitHistoryRootId,
  WorkbenchGitAllRootsId,
} from '../src/renderer/src/models/git/workbenchGitRoots'

function root(id: string, scope: string, branch: string | null, paths: string[]): WorkspaceGitRoot {
  return {
    id,
    scope,
    branches: branch ? [{ name: branch, current: true, upstream: null }] : [],
    lineStats: { additions: 1, deletions: 0, changedFiles: paths.length, binaryFiles: 0 },
    operation: null,
    status: {
      branch,
      detachedHead: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      isClean: paths.length === 0,
      changedFiles: paths.length,
      stagedFiles: 0,
      unstagedFiles: paths.length,
      untrackedFiles: 0,
      conflictedFiles: 0,
      entries: paths.map((path) => ({
        path,
        indexStatus: ' ',
        workTreeStatus: 'M',
      })),
    },
  }
}

function summary(roots: WorkspaceGitRoot[]): SystemWorkspaceGitSummary {
  return {
    rootPath: '/repo',
    repository: true,
    checkedAt: 1,
    roots,
    status: roots[0]?.status ?? null,
    branches: roots.length === 1 ? roots[0]!.branches : [],
    lineStats: { additions: 0, deletions: 0, changedFiles: 0, binaryFiles: 0 },
    operation: null,
  }
}

const threeRoots = summary([
  root('a', 'VelarOS-Platform/', 'main', ['VelarOS-Platform/x.ts']),
  root('b', 'VelarOS-Desktop/', 'feature', ['VelarOS-Desktop/y.ts']),
  root('c', '', null, []),
])

void describe('Workbench Git VCS roots', () => {
  void test('switching Git views keeps the editor session and the top bar shows only the chosen repository', () => {
    const cleanRoot = root('alpha', 'alpha/', 'main', [])
    cleanRoot.lineStats = { additions: 0, deletions: 0, changedFiles: 0, binaryFiles: 0 }
    const container = summary([cleanRoot, root('beta', 'beta/', 'feature', ['beta/a.ts'])])
    const alpha = narrowWorkbenchGitSummary(container, 'alpha')
    const beta = narrowWorkbenchGitSummary(container, 'beta')
    assert.equal(resolveWorkbenchGitWorkspaceSessionKey('project', alpha), 'project')
    assert.equal(resolveWorkbenchGitWorkspaceSessionKey('project', beta), 'project')
    assert.equal(
      resolveWorkbenchGitWorkspaceSessionKey('project', summary([root('a', '', 'main', [])])),
      'project\0refs/heads/main'
    )
    const aggregate = {
      rootPath: '/repo',
      repository: true,
      checkedAt: 2,
      branch: null,
      detachedHead: null,
      lineStats: { additions: 3, deletions: 1, changedFiles: 1, binaryFiles: 0 },
    }
    const toolbar = buildWorkbenchGitTopBarSummary(alpha, aggregate)
    assert.equal(toolbar?.status?.branch, 'main')
    assert.equal(toolbar?.status?.isClean, true)
    assert.deepEqual(toolbar?.lineStats, cleanRoot.lineStats)
    assert.equal(buildWorkbenchGitTopBarSummary(beta, aggregate)?.lineStats.changedFiles, 1)
  })

  void test('a single root needs no selector', () => {
    const single = summary([root('a', '', 'main', ['a.ts'])])
    const options = buildWorkbenchGitRootOptions(single)
    assert.equal(options.length, 1)
    assert.equal(options[0]?.scope, '')
    assert.equal(hasWorkbenchGitMultipleRoots(single), false)
    // 只有一个根时选中它自己，不需要“所有根”那一档。
    assert.equal(resolveWorkbenchGitSelectedRootId(options, null), 'a')
  })

  void test('each repository gets one entry; the aggregate is not selectable', () => {
    const options = buildWorkbenchGitRootOptions(threeRoots)
    assert.deepEqual(
      options.map((option) => option.id),
      ['a', 'b', 'c']
    )
    assert.deepEqual(
      options.map((option) => option.scope),
      ['VelarOS-Platform', 'VelarOS-Desktop', '']
    )
    assert.deepEqual(
      options.map((option) => option.changedFiles),
      [1, 1, 0]
    )
    assert.equal(hasWorkbenchGitMultipleRoots(threeRoots), true)
  })

  void test('selection survives refresh but falls back when the root disappears', () => {
    const options = buildWorkbenchGitRootOptions(threeRoots)
    assert.equal(resolveWorkbenchGitSelectedRootId(options, 'b'), 'b')
    assert.equal(resolveWorkbenchGitSelectedRootId(options, 'gone'), 'a')
  })

  void test('the entries list follows the selected root', () => {
    assert.deepEqual(
      filterWorkbenchGitEntries(threeRoots, 'a').map((entry) => entry.path),
      ['VelarOS-Platform/x.ts']
    )
    // 过时的全选标记与无选择相同：显示第一个实际仓库。
    assert.deepEqual(
      filterWorkbenchGitEntries(threeRoots, WorkbenchGitAllRootsId).map((entry) => entry.path),
      ['VelarOS-Platform/x.ts']
    )
    // 单个根不受选择影响。
    const single = summary([root('a', '', 'main', ['a.ts'])])
    assert.deepEqual(
      filterWorkbenchGitEntries(single, WorkbenchGitAllRootsId).map((entry) => entry.path),
      ['a.ts']
    )
  })

  void test('the displayed branch belongs to the selected root, never to an arbitrary one', () => {
    assert.equal(resolveWorkbenchGitDisplayBranch(threeRoots, 'a'), 'main')
    assert.equal(resolveWorkbenchGitDisplayBranch(threeRoots, 'b'), 'feature')
    assert.equal(resolveWorkbenchGitDisplayBranch(threeRoots, null), 'main')
  })

  void test('the selected root path is the sub-repository directory, not the container', () => {
    assert.equal(
      resolveWorkbenchGitSelectedRootPath(threeRoots, 'a', '/repo'),
      '/repo/VelarOS-Platform'
    )
    assert.equal(resolveWorkbenchGitSelectedRootPath(threeRoots, 'c', '/repo'), '/repo')
    // 所有根或单根项目：用项目根本身（单根项目那边项目根就是仓库根）。
    assert.equal(
      resolveWorkbenchGitSelectedRootPath(threeRoots, WorkbenchGitAllRootsId, '/repo'),
      '/repo'
    )
    const single = summary([root('a', '', 'main', ['a.ts'])])
    const nested = summary([root('child', 'child/', 'main', ['child/a.ts'])])
    assert.equal(resolveWorkbenchGitSelectedRootPath(nested, 'child', '/repo'), '/repo/child')
    assert.equal(resolveWorkbenchGitSelectedRootPath(single, 'a', '/repo'), '/repo')
  })

  void test('narrowed summaries use the selected repository, including single-root projects', () => {
    const narrowed = narrowWorkbenchGitSummary(threeRoots, 'b')
    assert.equal(narrowed?.status?.branch, 'feature')
    assert.equal(narrowed?.branches[0]?.name, 'feature')
    assert.equal(narrowWorkbenchGitSummary(threeRoots, null)?.status, threeRoots.roots?.[0]?.status)
    const single = summary([root('a', '', 'main', ['a.ts'])])
    assert.equal(narrowWorkbenchGitSummary(single, 'a')?.status, single.status)
  })

  void test('history always lands on one concrete root, never mixes repositories', () => {
    assert.equal(resolveWorkbenchGitHistoryRootId(threeRoots, 'b'), 'b')
    // 所有根：落到第一个根，不把几个仓库的提交图交织在一起。
    assert.equal(resolveWorkbenchGitHistoryRootId(threeRoots, WorkbenchGitAllRootsId), 'a')
    assert.equal(resolveWorkbenchGitHistoryRootId(summary([]), null), null)
  })
})
