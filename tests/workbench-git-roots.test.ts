import assert from 'node:assert/strict'

import { describe, test } from 'bun:test'

import type { SystemWorkspaceGitSummary, WorkspaceGitRoot } from '../src/shared/contracts/system'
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
  void test('a single root needs no selector', () => {
    const single = summary([root('a', '', 'main', ['a.ts'])])
    const options = buildWorkbenchGitRootOptions(single)
    assert.equal(options.length, 1)
    assert.equal(options[0]?.scope, '')
    assert.equal(hasWorkbenchGitMultipleRoots(single), false)
    // 只有一个根时选中它自己，不需要“所有根”那一档。
    assert.equal(resolveWorkbenchGitSelectedRootId(options, null), 'a')
  })

  void test('several roots get an all-roots entry followed by each root', () => {
    const options = buildWorkbenchGitRootOptions(threeRoots)
    assert.deepEqual(
      options.map((option) => option.id),
      [WorkbenchGitAllRootsId, 'a', 'b', 'c']
    )
    // 目录名去掉结尾斜杠，容器根自己显示为空。
    assert.deepEqual(
      options.map((option) => option.scope),
      ['', 'VelarOS-Platform', 'VelarOS-Desktop', '']
    )
    assert.equal(options[0]?.changedFiles, 2)
    assert.equal(hasWorkbenchGitMultipleRoots(threeRoots), true)
  })

  void test('selection survives refresh but falls back when the root disappears', () => {
    const options = buildWorkbenchGitRootOptions(threeRoots)
    assert.equal(resolveWorkbenchGitSelectedRootId(options, 'b'), 'b')
    // 记住的根这次不存在了：退回所有根，不停在已经不存在的根上。
    assert.equal(resolveWorkbenchGitSelectedRootId(options, 'gone'), WorkbenchGitAllRootsId)
  })

  void test('the entries list follows the selected root', () => {
    assert.deepEqual(
      filterWorkbenchGitEntries(threeRoots, 'a').map((entry) => entry.path),
      ['VelarOS-Platform/x.ts']
    )
    // 所有根：各根的条目合起来。
    assert.deepEqual(
      filterWorkbenchGitEntries(threeRoots, WorkbenchGitAllRootsId).map((entry) => entry.path),
      ['VelarOS-Platform/x.ts', 'VelarOS-Desktop/y.ts']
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
    // 所有根：不给某一个根的分支，由界面显示“多个根”。
    assert.equal(resolveWorkbenchGitDisplayBranch(threeRoots, WorkbenchGitAllRootsId), null)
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
    assert.equal(resolveWorkbenchGitSelectedRootPath(single, 'a', '/repo'), '/repo')
  })

  void test('narrowing a summary picks the selected root, or keeps the aggregate for all roots', () => {
    const narrowed = narrowWorkbenchGitSummary(threeRoots, 'b')
    assert.equal(narrowed?.status?.branch, 'feature')
    assert.equal(narrowed?.branches[0]?.name, 'feature')
    // 所有根：原样返回聚合快照，不冒充某一个根。
    const aggregate = narrowWorkbenchGitSummary(threeRoots, WorkbenchGitAllRootsId)
    assert.equal(aggregate, threeRoots)
    // 单根项目不受影响。
    const single = summary([root('a', '', 'main', ['a.ts'])])
    assert.equal(narrowWorkbenchGitSummary(single, 'a'), single)
  })

  void test('history always lands on one concrete root, never mixes repositories', () => {
    assert.equal(resolveWorkbenchGitHistoryRootId(threeRoots, 'b'), 'b')
    // 所有根：落到第一个根，不把几个仓库的提交图交织在一起。
    assert.equal(resolveWorkbenchGitHistoryRootId(threeRoots, WorkbenchGitAllRootsId), 'a')
    assert.equal(resolveWorkbenchGitHistoryRootId(summary([]), null), null)
  })
})
