/**
 * `git blame --incremental` 的输出解析成「每一行属于哪个提交」。
 *
 * 输出是一块一块的：每块第一行是 `<40 或 64 位提交号> <原行号> <现行号> <行数>`，一个提交第一次出现时后面跟着它的
 * 信息（`author`、`author-time`、`summary` ……），以 `filename` 一行收尾；不带正文。还没提交的行挂在全零的
 * 提交号上。
 */
import { unquoteWorkbenchGitPath } from './workbenchGitPath'

export interface WorkbenchGitBlameCommit {
  sha: string
  author: string
  /** 作者时间，Unix 秒。 */
  authorTime: number
  summary: string
}

export interface WorkbenchGitBlame {
  /** 出现过的提交。 */
  commits: WorkbenchGitBlameCommit[]
  /** `lines[i]` 是第 i + 1 行所属提交在 `commits` 里的下标；还没提交的行是 -1。 */
  lines: number[]
  origins?: WorkbenchGitBlameOrigin[]
}

export interface WorkbenchGitBlameOrigin {
  /** 1-based line in the annotated document and in the source revision. */
  line: number
  sourceLine: number
  count: number
  path: string
  previous?: { sha: string; path: string }
}

const UncommittedShaPattern = /^0+$/u
const BlockHeaderPattern = /^([0-9a-f]{40}|[0-9a-f]{64}) (\d+) (\d+) (\d+)$/u

export function parseWorkbenchGitBlame(output: string, prefix = '', scope = ''): WorkbenchGitBlame {
  const commits: WorkbenchGitBlameCommit[] = []
  const indexBySha = new Map<string, number>()
  const lines: number[] = []
  const origins: WorkbenchGitBlameOrigin[] = []
  const previousByFile = new Map<string, WorkbenchGitBlameOrigin['previous']>()
  let current: Nullable<WorkbenchGitBlameCommit> = null
  let block: Nullable<Pick<WorkbenchGitBlameOrigin, 'line' | 'sourceLine' | 'count'>> = null
  let previous: WorkbenchGitBlameOrigin['previous']

  for (const row of output.split('\n')) {
    const header = BlockHeaderPattern.exec(row)
    if (header) {
      const sha = header[1]!
      let index = -1
      if (UncommittedShaPattern.test(sha)) {
        current = null
      } else {
        index = indexBySha.get(sha) ?? commits.length
        if (index === commits.length) {
          indexBySha.set(sha, index)
          commits.push({ sha, author: '', authorTime: 0, summary: '' })
        }
        current = commits[index]!
      }
      block = { sourceLine: Number(header[2]), line: Number(header[3]), count: Number(header[4]) }
      previous = undefined
      for (let offset = 0; offset < block.count; offset += 1) lines[block.line - 1 + offset] = index
      continue
    }
    if (!current) continue
    if (row.startsWith('author ')) current.author = row.slice('author '.length)
    else if (row.startsWith('author-time '))
      current.authorTime = Number(row.slice('author-time '.length))
    else if (row.startsWith('summary ')) current.summary = row.slice('summary '.length)
    else if (row.startsWith('previous ')) {
      const separator = row.indexOf(' ', 9)
      const path = unquoteWorkbenchGitPath(row.slice(separator + 1))
      if (separator > 9 && path.startsWith(prefix))
        previous = { sha: row.slice(9, separator), path: scope + path.slice(prefix.length) }
    } else if (row.startsWith('filename ') && block) {
      const path = unquoteWorkbenchGitPath(row.slice('filename '.length))
      const key = `${current.sha}\0${path}`
      if (previous) previousByFile.set(key, previous)
      if (path.startsWith(prefix))
        origins.push({
          ...block,
          path: scope + path.slice(prefix.length),
          previous: previousByFile.get(key),
        })
      block = null
    }
  }

  // 输出里没提到的行（不应该有）按还没提交算。
  for (let index = 0; index < lines.length; index += 1) lines[index] ??= -1
  return origins.length ? { commits, lines, origins } : { commits, lines }
}
