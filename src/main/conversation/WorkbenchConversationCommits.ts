import { isAbsolute, normalize, relative, sep } from 'node:path'

import { createTwoFilesPatch, formatPatch, parsePatch } from 'diff'

import { readProjectCommitReceipt, readTraceInvocations } from '@velaros-ai/velaros'
import type { ActTracePage, ActTraceQuery, TraceInvocationCursor } from '@velaros-ai/velaros'
import { isFiniteNumber, isPlainObject, Log } from '@velaros-ai/velaros/core'

import type { AgentEditorSave } from '../../shared/workbenchAgent'
import type { WorkbenchChatRunFileChange } from '../../shared/workbenchGit'

type TraceReader = (query: ActTraceQuery) => Promise<ActTracePage>
type Invocation = ActTracePage['turns'][number]['invocations'][number]

const Limits = {
  files: 1000,
  pathChars: 4096,
  patchFiles: 200,
  patchLinesPerFile: 4000,
  patchCharsPerFile: 256 * 1024,
  patchCharsTotal: 1024 * 1024,
}
const log = Log.tag('WorkbenchConversationCommits')

interface Commit {
  transactionKey: string
  transactionId: string
  root: string
  paths: string[]
  diff: string
  patchOmitted: boolean
  settledAt?: number
  oldRevisions: Record<string, unknown>
  newRevisions: Record<string, unknown>
  fileStats: Record<string, { additions: number; deletions: number }>
}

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
      const commit = readCommit(sessionId, invocation)
      if (!commit || !isAbsolute(commit.root) || seen.has(commit.transactionKey)) return []
      // 仅把工作区自身和内部已获准项目的提交映射成工作区相对路径。
      const suffix = relative(this.workspace, commit.root)
      if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith('..' + sep)) return []
      const prefix = suffix ? suffix.split(sep).join('/') + '/' : ''
      if (prefix && !safePath(prefix)) return []
      seen.add(commit.transactionKey)
      return [{ sessionId, commit, prefix, at: commit.settledAt ?? 0 }]
    })
    const sources = [
      ...operations,
      ...editorSaves
        .filter(({ path }) => safePath(path))
        .map((save) => ({ save, at: save.savedAt })),
    ]
    if (editorSaves.length) sources.sort((left, right) => left.at - right.at)
    const files = new Map<string, WorkbenchChatRunFileChange>()
    const patchedFiles = new Set<string>()
    const omitted = new Set<string>()
    let patchChars = 0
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
      const patches = splitPatches(diff ?? '', prefix)
      const paths = 'save' in source ? [source.save.path] : source.commit.paths
      for (const local of paths) {
        const path = prefix + local
        if (!safePath(local) || !safePath(path)) continue
        let file = files.get(path)
        if (!file) {
          if (files.size >= Limits.files) {
            omitted.add(path)
            continue
          }
          file = {
            path,
            status:
              commit?.newRevisions[local] === 'deleted'
                ? 'deleted'
                : commit && local in commit.newRevisions && !(local in commit.oldRevisions)
                  ? 'added'
                  : 'modified',
            additions: 0,
            deletions: 0,
            binary: false,
            patches: [],
            patchOmitted: false,
            statsOmitted: false,
          }
          files.set(path, file)
        } else file.status = 'modified'
        const stats = commit?.fileStats[local]
        const filePatches = patches.get(local) ?? []
        file.additions +=
          stats?.additions ?? filePatches.reduce((sum, patch) => sum + patch.additions, 0)
        file.deletions +=
          stats?.deletions ?? filePatches.reduce((sum, patch) => sum + patch.deletions, 0)
        file.statsOmitted ||= !stats && filePatches.length === 0
        file.patchOmitted ||=
          !diff || (!filePatches.length && (stats?.additions ?? 0) + (stats?.deletions ?? 0) > 0)
        let fileChars = file.patches.reduce((sum, patch) => sum + patch.length, 0)
        if (file.additions + file.deletions > Limits.patchLinesPerFile) {
          patchChars -= fileChars
          file.patches = []
          patchedFiles.delete(path)
          file.patchOmitted = true
          continue
        }
        for (const patch of filePatches) {
          if (
            fileChars + patch.text.length > Limits.patchCharsPerFile ||
            patchChars + patch.text.length > Limits.patchCharsTotal ||
            (!patchedFiles.has(path) && patchedFiles.size >= Limits.patchFiles)
          ) {
            file.patchOmitted = true
            continue
          }
          file.patches.push(patch.text)
          fileChars += patch.text.length
          patchChars += patch.text.length
          patchedFiles.add(path)
        }
      }
    }
    return { changes: [...files.values()], omittedFiles: omitted.size }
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
  const result = await readTraceInvocations({ read, rootSessionId, cursors, turnIds })
  return result.records
}

/** 优先用完整领域回执；正文被裁剪时只读 Runtime 从同一诊断提取的独立提交事实。 */
function readCommit(sessionId: string, invocation: Invocation): Nullable<Commit> {
  // 与桌面端共用同一份回执解析；工作台多出的 transactionId 由平台结果直接提供。
  return readProjectCommitReceipt(sessionId, invocation)
}

function rootKey(root: string): string {
  const value = normalize(root)
  return process.platform === 'win32' ? value.toLowerCase() : value
}

/** 行数独立于补丁正文保存；无完整统计的历史回执继续使用实际补丁。 */
function readFileStats(value: unknown): Commit['fileStats'] {
  if (!isPlainObject(value)) return {}
  return Object.fromEntries(
    Object.entries(value).flatMap(([path, stats]) => {
      if (
        !isPlainObject(stats) ||
        !isFiniteNumber(stats.additions) ||
        !Number.isSafeInteger(stats.additions) ||
        stats.additions < 0 ||
        !isFiniteNumber(stats.deletions) ||
        !Number.isSafeInteger(stats.deletions) ||
        stats.deletions < 0
      )
        return []
      return [[path, { additions: stats.additions, deletions: stats.deletions }]]
    })
  )
}
function safePath(path: string): boolean {
  return (
    Boolean(path) &&
    path.length <= Limits.pathChars &&
    !isAbsolute(path) &&
    !path.includes('\\') &&
    !path.split('/').includes('..') &&
    !path.includes('\0')
  )
}
function splitPatches(
  diff: string,
  prefix: string
): Map<string, Array<{ text: string; additions: number; deletions: number }>> {
  const result = new Map<string, Array<{ text: string; additions: number; deletions: number }>>()
  if (!diff) return result
  try {
    for (const patch of parsePatch(diff)) {
      const path = patch.newFileName?.replace(/^b\//u, '')
      if (!path || !safePath(path)) continue
      if (prefix) {
        if (patch.oldFileName === 'a/' + path) patch.oldFileName = 'a/' + prefix + path
        patch.newFileName = 'b/' + prefix + path
      }
      const lines = patch.hunks.flatMap((hunk) => hunk.lines)
      const parts = result.get(path) ?? []
      parts.push({
        text: formatPatch(patch),
        additions: lines.filter((line) => line.startsWith('+')).length,
        deletions: lines.filter((line) => line.startsWith('-')).length,
      })
      result.set(path, parts)
    }
  } catch (error) {
    log.caught('受控事务补丁无法解析，保留提交文件身份', error)
  }
  return result
}
