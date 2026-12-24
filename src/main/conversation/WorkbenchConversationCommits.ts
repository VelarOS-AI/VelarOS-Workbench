import { isAbsolute, relative, sep } from 'node:path'

import { createTwoFilesPatch } from 'diff'

import { runtimeReports } from '@velaros-ai/velaros'
import type { ActTracePage, ActTraceQuery, TraceInvocationCursor } from '@velaros-ai/velaros'
import {
  ProjectChanges,
  safePath,
  projectCommitTime,
} from '@velaros-ai/host-runtime/ProjectChanges'

import type { AgentEditorSave } from '../../shared/workbenchAgent'
import type { WorkbenchChatRunFileChange } from '../../shared/workbenchGit'

type TraceReader = (query: ActTraceQuery) => Promise<ActTracePage>
type Invocation = ActTracePage['turns'][number]['invocations'][number]

interface CommitChanges {
  changes: WorkbenchChatRunFileChange[]
  omittedFiles: number
}

/** 复用项目提交的权威回执，按运行边界排除旧事务与其他会话。 */
export class WorkbenchConversationCommits {
  public constructor(
    private readonly sessionId: string,
    private readonly workspace: string,
    private readonly read: TraceReader,
    private readonly readCommitDiff:
      | ((sessionId: string, transactionId: string, root: string) => Promise<string | undefined>)
      | undefined,
    private readonly checkpoints: ReadonlyMap<string, number>
  ) {}

  public async collect(
    turnIds: readonly string[],
    editorSaves: readonly AgentEditorSave[] = []
  ): Promise<CommitChanges> {
    const invocations = await readInvocations(this.read, this.sessionId, this.checkpoints, turnIds)
    const seen = new Set<string>()
    const operations = invocations.flatMap(({ sessionId, invocation }) => {
      const commit = runtimeReports.readProjectCommitReceipt(sessionId, invocation)
      if (!commit || !isAbsolute(commit.root) || seen.has(commit.transactionKey)) return []
      // 仅把工作区自身和内部已获准项目的提交映射成工作区相对路径。
      const suffix = relative(this.workspace, commit.root)
      if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith('..' + sep)) return []
      const prefix = suffix ? suffix.split(sep).join('/') + '/' : ''
      if (prefix && !safePath(prefix)) return []
      seen.add(commit.transactionKey)
      return [
        { sessionId, commit, prefix, at: editorSaves.length ? projectCommitTime(invocation) : 0 },
      ]
    })
    const sources = [
      ...operations,
      ...editorSaves
        .filter(({ path }) => safePath(path))
        .map((save) => ({ save, at: save.savedAt })),
    ]
    if (editorSaves.length) sources.sort((left, right) => left.at - right.at)
    const changes = new ProjectChanges()
    for (const source of sources) {
      const commit = 'commit' in source ? source.commit : undefined
      // 项目事务的回执只有预览，从事务读取完整差异。编辑器保存已有实际磁盘前后版本。
      const diff =
        'save' in source
          ? createTwoFilesPatch(
              `a/${source.save.path}`,
              `b/${source.save.path}`,
              source.save.before,
              source.save.after,
              undefined,
              undefined,
              { timeout: 150 }
            )
          : source.commit.patchOmitted
            ? await this.readCommitDiff?.(
                source.sessionId,
                source.commit.transactionId,
                source.commit.root
              )
            : source.commit.diff
      const prefix = 'save' in source ? '' : source.prefix
      changes.add(
        '',
        prefix,
        'save' in source ? [source.save.path] : source.commit.paths,
        diff ?? '',
        commit
      )
    }
    return {
      changes: [...changes.files.values()].map(({ root: _, ...change }) => change),
      omittedFiles: changes.omittedFiles.size,
    }
  }
}

/** 两套游标独立推进；同一调用在回合与活动中重复出现时只留一份。 */
async function readInvocations(
  read: TraceReader,
  rootSessionId: string,
  checkpoints: ReadonlyMap<string, number>,
  turnIds: readonly string[]
): Promise<Array<{ sessionId: string; invocation: Invocation }>> {
  // 与桌面端共用同一份分页与去重实现；这里的检查点是单个序列号，映射成两个游标。
  const cursors = new Map<string, TraceInvocationCursor>()
  for (const [sessionId, checkpoint] of checkpoints)
    cursors.set(sessionId, { after: checkpoint, activityAfter: checkpoint })
  const result = await runtimeReports.readTraceInvocations({
    read,
    rootSessionId,
    cursors,
    turnIds,
  })
  return result.records
}
