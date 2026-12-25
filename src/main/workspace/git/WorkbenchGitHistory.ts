import { parseWorkbenchGitBlame } from '@shared/workbenchGitBlame'
import { optionalWhen } from '@velaros-ai/velaros/core'
import {
  type SystemWorkspaceGitBlameResult,
  type SystemWorkspaceGitFileAtCommitResult,
  type SystemWorkspaceGitLogResult,
  type WorkspaceGitLogEntry,
  type WorkspaceGitLogOptions,
} from '@shared/contracts/system'
import type { WorkbenchImagePreview } from '@shared/contracts/workbench'
import { type WorkspaceGitRef } from '@shared/contracts/workspaceGit'
import { type WorkbenchGitBlameRequest, type WorkbenchGitImageRequest } from '@shared/workbenchGit'
import { DefaultWorkbenchTextFormat, type WorkbenchTextFormat } from '@shared/workbenchTextFormat'
import { decodeWorkbenchTextContent, encodeWorkbenchText } from '../TextCodec'
import {
  createWorkbenchImagePreview,
  requireWorkbenchImageMediaType,
  WorkbenchImageReadMaxBytes,
} from '../WorkbenchImageFile'
import type { GitRepository, WorkbenchGitAccess } from './WorkbenchGitAccess'

const DefaultLogLimit = 60
/**
 * 一次最多读这么多个提交。提交图一页一页往下读（每页几百个），仓库有了新提交时要把已经读过的那一段
 * 整个重读一遍，所以上限给到整段的长度。
 */
const MaxLogLimit = 10_000
/** 日志的每个提交以 \x1e 开头，字段之间是 \x1f；最后两个字段是父提交（空格隔开）和指着它的引用。 */
const LogFormat = '--format=%x1e%H%x1f%h%x1f%s%x1f%an%x1f%ae%x1f%ct%x1f%P%x1f%D'

/** 历史查询只依赖读端口。仓库选择、路径校验与进程环境仍由服务统一管理。 */
interface HistoryAccess
  extends Pick<
    WorkbenchGitAccess,
    'assertRevision' | 'resolveRoot' | 'toProjectPath' | 'run' | 'readOutput' | 'fail'
  > {
  normalizePathspec(root: string, path: string): string
  toLiteralPathspec(path: string): string
  resolveFileRepository(
    root: string,
    paths: string[]
  ): Promise<{ repository: GitRepository; paths: string[]; scope: string }>
  readHeadCommit(root: string): Promise<Nullable<string>>
  showGitBlob(root: string, spec: string, imageLimit?: number): Promise<Buffer>
}
export class WorkbenchGitHistory {
  constructor(
    private readonly access: HistoryAccess,
    private readonly maxBytes: number
  ) {}
  public async getFileAtCommit(
    workspaceRoot: string,
    commitSha: string,
    path: string
  ): Promise<SystemWorkspaceGitFileAtCommitResult> {
    const rootPath = await this.access.resolveRoot(workspaceRoot)
    const revision = this.access.assertRevision(commitSha)
    const {
      repository,
      paths: [relativePath],
    } = await this.access.resolveFileRepository(rootPath, [
      this.access.normalizePathspec(rootPath, path),
    ])
    // `./`：路径相对 Git 命令的运行目录（项目可能是仓库里的一个子目录）。
    const blob = await this.access.showGitBlob(repository.rootPath, `${revision}:./${relativePath}`)
    // 按编辑器读盘的方式解码（认 GB18030 / UTF-16、去 BOM、换行统一为 LF）：拿它跟编辑器里的
    // 正文比时，编码与换行符的差别才不会被算成改动。
    return { rootPath, content: decodeWorkbenchTextContent(blob) }
  }

  public async getImage({
    workspaceRoot,
    path,
    source,
  }: WorkbenchGitImageRequest): Promise<WorkbenchImagePreview> {
    const rootPath = await this.access.resolveRoot(workspaceRoot)
    const {
      repository,
      paths: [relativePath],
    } = await this.access.resolveFileRepository(rootPath, [
      this.access.normalizePathspec(rootPath, path),
    ])
    const mediaType = requireWorkbenchImageMediaType(relativePath)
    const revision = source === 'head' ? 'HEAD' : ''
    const buffer = await this.access.showGitBlob(
      repository.rootPath,
      `${revision}:./${relativePath}`,
      WorkbenchImageReadMaxBytes
    )
    return createWorkbenchImagePreview(buffer, mediaType)
  }

  /**
   * 每一行最后是哪个提交改的（`git blame`）。给了 `content` 就按这份正文算（编辑器里还没保存的内容也对得上行），
   * 正文先按文件自己的编码与换行符编码再交给 git，CRLF、GBK 文件才不会整篇都算成改过；没给就按磁盘上的文件。
   * 文件还没纳入版本管理、仓库还没有提交时一行都没有。
   */
  public async getBlame(
    workspaceRoot: string,
    options: Omit<WorkbenchGitBlameRequest, 'workspaceRoot'>
  ): Promise<SystemWorkspaceGitBlameResult> {
    const rootPath = await this.access.resolveRoot(workspaceRoot)
    const {
      repository,
      scope,
      paths: [path],
    } = await this.access.resolveFileRepository(rootPath, [
      this.access.normalizePathspec(rootPath, options.path),
    ])
    const args = ['blame', '--incremental']
    if (options.ignoreWhitespace) args.push('-w')
    if (options.detectMoves) args.push('-M')
    if (options.detectCopies) args.push('-C')
    let input: Uint8Array | undefined
    if (options.commitSha) {
      args.push(this.access.assertRevision(options.commitSha))
    } else if (options.content !== undefined) {
      input = this.encodeBlameContents(options.content, {
        encoding: options.encoding ?? DefaultWorkbenchTextFormat.encoding,
        eol: options.eol ?? DefaultWorkbenchTextFormat.eol,
      })
      args.push('--contents', '-')
    }
    args.push('--', path)
    const result = await this.access.run(repository.rootPath, args, { allowFailure: true, input })
    if (result.failed) {
      const output = this.access.readOutput(result)
      if (/no such path|no such ref|does not have any commits|bad revision 'HEAD'/i.test(output))
        return { rootPath, commits: [], lines: [] }
      this.access.fail(args, result)
    }
    return { rootPath, ...parseWorkbenchGitBlame(result.stdout, repository.prefix, scope) }
  }

  /** 正文里有这种编码写不出的字符（保存时也会被拦下）时按 UTF-8 给 git：那些行本来也算没提交的改动。 */
  private encodeBlameContents(content: string, format: WorkbenchTextFormat): Uint8Array {
    try {
      return encodeWorkbenchText(content, format)
    } catch {
      // arch-guard:silent-catch-ok 见上：编码不了就退回 UTF-8，不让追溯整个失败。
      return encodeWorkbenchText(content, { encoding: 'utf-8', eol: format.eol })
    }
  }

  public async getLog(
    workspaceRoot: string,
    options: WorkspaceGitLogOptions = {}
  ): Promise<SystemWorkspaceGitLogResult> {
    const rootPath = await this.access.resolveRoot(workspaceRoot)
    const limit = Math.min(Math.max(Math.floor(options.limit ?? DefaultLogLimit), 1), MaxLogLimit)
    const skip = Math.max(Math.floor(options.skip ?? 0), 0)
    // 多要一个：要到了就是后面还有。`--date-order`：子提交一定排在父提交前面（提交图靠这个顺序），
    // 其余按时间。`--decorate=full`：引用写全名，分得清分支、远端分支和标签。
    const args = [
      'log',
      `--max-count=${limit + 1}`,
      `--skip=${skip}`,
      '--date-order',
      '--no-color',
      '--decorate=full',
      LogFormat,
    ]
    if (options.branch) args.push(this.access.assertRevision(options.branch))
    else if (!options.path) {
      // 全部本地分支和远端分支。不用 `--all`：它连贮藏、AI 改动的影子检查点这些内部引用也算上。
      args.push('--branches', '--remotes')
      // 分离的 HEAD 可能停在哪个分支都到不了的提交上；还没有提交时 HEAD 解析不出来，不能带。
      if (await this.access.readHeadCommit(rootPath)) args.push('HEAD')
    }
    const file = options.path
      ? await this.access.resolveFileRepository(rootPath, [
          this.access.normalizePathspec(rootPath, options.path),
        ])
      : null
    if (file) {
      // 跟着改名往回找，并列出每个提交里这个文件叫什么：改名之前的提交要按旧路径读内容。
      args.push(
        '--follow',
        '--name-status',
        '-z',
        '--',
        this.access.toLiteralPathspec(file.paths[0])
      )
    }

    const result = await this.access.run(file?.repository.rootPath ?? rootPath, args, {
      allowFailure: true,
      maxBuffer: this.maxBytes,
    })
    const output = `${result.stderr}\n${result.stdout}`.toLowerCase()
    if (
      result.failed &&
      !output.includes('does not have any commits') &&
      !output.includes('bad revision') &&
      !output.includes('unknown revision')
    ) {
      this.access.fail(args, result)
    }
    const commits = result.failed
      ? []
      : file
        ? this.parseFileLog(result.stdout, file.repository.prefix, file.paths[0], file.scope)
        : this.parseLog(result.stdout)
    return {
      rootPath,
      checkedAt: Date.now(),
      commits: commits.slice(0, limit),
      hasMore: commits.length > limit,
    }
  }

  private parseLog(raw: string): WorkspaceGitLogEntry[] {
    return raw
      .split('\x1e')
      .map((record) => record.trim())
      .filter(Boolean)
      .map((record) => this.parseLogCommit(record))
  }

  /**
   * `log --follow --name-status -z` 的输出：每个提交是 `\x1e<字段>\0\n<状态>\0<路径>\0`，改名是
   * `R<相似度>\0<旧路径>\0<新路径>\0`，路径相对仓库根。从新往旧读，记着文件在更早的提交里叫什么。
   */
  private parseFileLog(
    raw: string,
    prefix: string,
    currentPath: string,
    scope: string
  ): WorkspaceGitLogEntry[] {
    const commits: WorkspaceGitLogEntry[] = []
    let pathInCommit = prefix + currentPath
    for (const record of raw.split('\x1e')) {
      const headerEnd = record.indexOf('\0')
      const header = (headerEnd < 0 ? record : record.slice(0, headerEnd)).trim()
      if (!header) continue
      const fields = headerEnd < 0 ? [] : record.slice(headerEnd + 1).split('\0')
      let olderPath = pathInCommit
      for (let index = 0; index < fields.length; index += 1) {
        const status = fields[index]?.trim()
        if (!status) continue
        if (status.startsWith('R') || status.startsWith('C')) {
          olderPath = fields[index + 1] || olderPath
          pathInCommit = fields[index + 2] || pathInCommit
          index += 2
        } else {
          pathInCommit = fields[index + 1] || pathInCommit
          olderPath = pathInCommit
          index += 1
        }
      }
      // 从项目外面挪进来的文件：挪进来之前的提交不在项目里，不列。
      const path = this.access.toProjectPath(prefix, pathInCommit)
      if (path) commits.push({ ...this.parseLogCommit(header), path: scope + path })
      pathInCommit = olderPath
    }
    return commits
  }

  private parseLogCommit(header: string): WorkspaceGitLogEntry {
    const [
      sha = '',
      shortSha = '',
      subject = '',
      authorName = '',
      authorEmail = '',
      timestamp = '',
      parents = '',
      refs = '',
    ] = header.split('\x1f')
    return {
      sha,
      shortSha,
      subject,
      authorName,
      authorEmail: authorEmail || null,
      authoredAt: Number(timestamp) * 1000 || 0,
      parents: parents.split(' ').filter(Boolean),
      refs: this.parseLogRefs(refs),
    }
  }

  /**
   * `%D` 在 `--decorate=full` 下的样子：`HEAD -> refs/heads/main, tag: refs/tags/v1, refs/remotes/origin/main`。
   * 引用名里不能有空格，所以按「逗号加空格」拆不会拆错带逗号的名字。只认分支、远端分支、标签和 HEAD：
   * 贮藏、`origin/HEAD` 这种指向别的分支的符号引用、内部引用都不算。
   */
  private parseLogRefs(raw: string): WorkspaceGitRef[] {
    const refs: WorkspaceGitRef[] = []
    for (const token of raw.split(', ')) {
      const current = token.startsWith('HEAD -> ')
      const name = (current ? token.slice('HEAD -> '.length) : token).replace(/^tag: /u, '').trim()
      if (name === 'HEAD') refs.push({ kind: 'head', name })
      else if (name.startsWith('refs/heads/'))
        refs.push({
          kind: 'branch',
          name: name.slice('refs/heads/'.length),
          current: optionalWhen(current, true),
        })
      else if (name.startsWith('refs/remotes/') && !name.endsWith('/HEAD'))
        refs.push({ kind: 'remote', name: name.slice('refs/remotes/'.length) })
      else if (name.startsWith('refs/tags/'))
        refs.push({ kind: 'tag', name: name.slice('refs/tags/'.length) })
    }
    return refs
  }
}
