import assert from 'node:assert/strict'

import { describe, test } from 'bun:test'

import { type ChatMessage } from '@velaros-ai/ui/conversation/contracts'

import {
  buildWorkbenchAiChangeDiffView,
  buildWorkbenchAiChangeTree,
  listWorkbenchAiChangeRounds,
  listWorkbenchAiChangeTreeFiles,
  type WorkbenchAiChangeTreeNode,
} from '../src/renderer/src/models/chat/workbenchAiChangeRounds'
import { buildWorkbenchDiffPaneLayout } from '../src/renderer/src/models/git/workbenchDiffSideBySide'
import type { WorkbenchChatRunFileChange } from '../src/shared/workbenchGit'

function message(
  id: string,
  role: 'user' | 'assistant',
  text: string,
  timestamp: number
): ChatMessage {
  return { id, role, timestamp, blocks: [{ type: 'text', text }] } as ChatMessage
}

function change(
  path: string,
  status: WorkbenchChatRunFileChange['status'] = 'modified',
  patch = ''
): WorkbenchChatRunFileChange {
  return {
    path,
    status,
    additions: 1,
    deletions: 0,
    binary: false,
    patches: patch ? [patch] : [],
    patchOmitted: false,
    statsOmitted: false,
  }
}

function summary(
  recordId: string,
  capturedAt: number,
  fileCount: number,
  error: string | null = null
) {
  return { recordId, capturedAt, fileCount, additions: fileCount * 2, deletions: fileCount, error }
}

function summarizeTree(nodes: readonly WorkbenchAiChangeTreeNode[]): unknown[] {
  return nodes.map((node) =>
    node.kind === 'directory' ? { [node.name]: summarizeTree(node.children) } : node.name
  )
}

void describe('Workbench AI changes model', () => {
  void test("lists one session's runs that changed files, newest first, with prompt and run number", () => {
    const sessionA = {
      id: 'session-a',
      messages: [
        message('u1', 'user', '  把缓存改成\nLRU  ', 1),
        message('a1', 'assistant', '好的', 2),
        {
          ...message('n1', 'user', '已回溯到第 1 轮之前', 3),
          conversationKind: 'system-notice',
        } as ChatMessage,
        message('u2', 'user', '补测试', 4),
        {
          ...message('g2', 'user', '中途补充边界条件', 5),
          conversationKind: 'run-guidance',
        } as ChatMessage,
        {
          ...message('reply2', 'user', '确认运行测试', 6),
          conversationKind: 'interaction-reply',
        } as ChatMessage,
        message('a2', 'assistant', '补好了', 7),
        message('u3', 'user', '只回答，不改文件', 8),
        message('a3', 'assistant', '这是说明', 9),
      ],
      messageRunMarkers: [
        { messageId: 'a2', timestamp: 50, runChanges: summary('r2', 500, 3) },
        { messageId: 'a1', timestamp: 20, runChanges: summary('r1', 200, 1) },
        // 没改文件的一轮不进面板；采集失败的一轮要进，面板里说明读不出来。
        { messageId: 'a3', timestamp: 70, runChanges: summary('r3', 700, 0) },
      ],
    }
    const sessionB = {
      id: 'session-b',
      messages: [message('b1', 'user', '修样式', 1), message('b2', 'assistant', '改了', 2)],
      messageRunMarkers: [
        { messageId: 'b2', timestamp: 10, runChanges: summary('rb', 900, 0, 'git failed') },
      ],
    }

    // 面板只列当前会话：别的会话更晚的轮次不会混进来，轮次编号按各自会话数。
    assert.deepEqual(
      listWorkbenchAiChangeRounds(sessionA).map((round) => [
        round.key,
        round.runNumber,
        round.prompt,
        round.fileCount,
        round.error,
      ]),
      [
        ['session-a\0r2', 2, '补测试', 3, null],
        ['session-a\0r1', 1, '把缓存改成 LRU', 1, null],
      ]
    )
    assert.deepEqual(
      listWorkbenchAiChangeRounds(sessionB).map((round) => [
        round.key,
        round.runNumber,
        round.error,
      ]),
      [['session-b\0rb', 1, 'git failed']]
    )
  })

  void test('builds a compact file tree: folders first, single-child chains merged', () => {
    const tree = buildWorkbenchAiChangeTree([
      change('src/components/ui/Button.tsx'),
      change('src/components/ui/Input.tsx', 'added'),
      change('src/app.ts'),
      change('README.md', 'deleted'),
      change('docs/guide/intro.md'),
    ])
    assert.deepEqual(summarizeTree(tree), [
      { 'docs/guide': ['intro.md'] },
      { src: [{ 'components/ui': ['Button.tsx', 'Input.tsx'] }, 'app.ts'] },
      'README.md',
    ])
    assert.deepEqual(
      listWorkbenchAiChangeTreeFiles(tree).map((file) => file.path),
      [
        'docs/guide/intro.md',
        'src/components/ui/Button.tsx',
        'src/components/ui/Input.tsx',
        'src/app.ts',
        'README.md',
      ]
    )
  })

  void test('shows archived code in order without hunk headers and keeps each change navigable', () => {
    const first = '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-before\n+middle\n'
    const multiHunk = `${first}@@ -9 +9 @@\n-other\n+@@value\n`
    const second = first.replace('-before', '-middle').replace('+middle', '+after')
    const changed = { ...change('a.ts'), patches: [multiHunk, second] }
    const review = buildWorkbenchAiChangeDiffView(changed)
    assert.ok(review.kind === 'rows')
    assert.deepEqual(review.rows.map((row) => row.text), [
      'before',
      'middle',
      'other',
      '@@value',
      'middle',
      'after',
    ])
    assert.deepEqual(buildWorkbenchDiffPaneLayout(review.rows, 'unified').anchors, [1, 3, 5])
    assert.deepEqual(buildWorkbenchDiffPaneLayout(review.rows, 'split').anchors, [1, 2, 3])
    assert.deepEqual(
      buildWorkbenchAiChangeDiffView({ ...changed, patches: [], patchOmitted: true }),
      { kind: 'omitted' }
    )
  })
})
