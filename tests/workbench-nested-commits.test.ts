import { expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import type { ActTracePage } from '@velaros-ai/velaros'
import { WorkbenchConversationCommits } from '../src/main/conversation/WorkbenchConversationCommits'

test('nested repositories recover patches by root and never leak siblings or double count retries', async () => {
  const workspace = resolve('workspace')
  const child = join(workspace, 'child')
  const receipts = [workspace, child, child, workspace + '-external'].map((root, i) => ({
    id: 'i' + i,
    executionId: 'e',
    truncated: true,
    summary: {
      moduleId: 'velaros:project',
      operation: 'commit',
      effect: 'committed',
      projectChange: {
        root,
        transactionId: 'same',
        lifecycle: 'applied',
        changedFiles: ['a.ts', '../escape.ts'],
        fileStats: { 'a.ts': { additions: 2, deletions: 1 } },
        patchOmitted: true,
        diff: '',
      },
    },
  }))
  const page = {
    sessionId: 's',
    rootSessionId: 's',
    branches: [],
    nextAfter: null,
    sessionActivity: { entries: [], nextAfter: null },
    turns: [
      { turnId: 't', request: { sequence: 1 }, invocations: receipts, executions: [], agents: [] },
    ],
  } as unknown as ActTracePage
  const reads: string[] = []
  const collector = new WorkbenchConversationCommits(
    's',
    workspace,
    async () => page,
    async (session, id, root) => {
      expect(session).toBe('s')
      expect(id).toBe('same')
      reads.push(root)
      return root === child ? '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-before\n+after\n' : undefined
    },
    new Map()
  )
  const result = await collector.collect(['t'])
  expect(reads).toEqual([workspace, child])
  expect(result.changes.map((item) => item.path)).toEqual(['a.ts', 'child/a.ts'])
  expect(result.changes[0].patchOmitted).toBe(true)
  expect(result.changes[1].additions).toBe(2)
  expect(result.changes[1].patches[0]).toContain('+++ b/child/a.ts')
})
