/**
 * 工作台本地历史：每次保存把文件内容存一份带时间戳的快照，独立于 Git。
 *
 * 布局：`<workbench-local-history>/<bucket>/{index.json, <id>.snap}`，bucket 由
 * 项目根+文件相对路径哈希得到；index 里 entries 按新→旧排列，超过上限自动裁剪。
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { isFiniteNumber, isPlainObject, isString, Log } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { writeJsonFileAtomicallySync } from '@velaros-ai/velaros/core/utils/FilePersistence'

import {
  type WorkbenchDirectoryHistoryEntry,
  type WorkbenchListLocalHistoryResult,
  type WorkbenchLocalHistoryEntry,
  type WorkbenchReadLocalHistorySnapshotResult,
} from '@shared/contracts/workbench'
import {
  isWorkbenchTextEncoding,
  isWorkbenchTextEol,
  type WorkbenchTextFormat,
} from '@shared/workbenchTextFormat'

import { workbenchMainText } from '../i18n/workbenchMainMessages'

import type { WorkbenchAppStoragePaths } from './StoragePaths'

const MAX_RECENT_SNAPSHOTS = 100
const DAILY_RETENTION_DAYS = 30
const MAX_BYTES_PER_FILE = 32 * 1024 * 1024
const DAY_MS = 86_400_000
/** 超过该大小的文件不进入本地历史，避免快照区膨胀。 */
const MAX_SNAPSHOT_CHARS = 2_000_000
const INDEX_FILE_NAME = 'index.json'
const SNAPSHOT_ID_PATTERN = /^[a-z0-9-]+$/
/** 找目录下各文件的历史时，一次并发读这么多个索引。 */
const INDEX_SCAN_BATCH = 64

interface StoredLocalHistoryEntry extends WorkbenchLocalHistoryEntry {
  hash: string
  draft?: boolean
  bytes?: number
  format?: WorkbenchTextFormat
}

interface LocalHistoryIndex {
  path: string
  entries: StoredLocalHistoryEntry[]
}

class WorkbenchLocalHistoryStore {
  private readonly log = Log.tag('WorkbenchLocalHistoryStore')

  constructor(
    private readonly storagePaths: WorkbenchAppStoragePaths,
    private readonly now: () => number = Date.now
  ) {}

  /**
   * 保存成功后调用：为文件追加一份快照（与上一份相同则跳过）。绝不因失败影响保存。
   *
   * minIntervalMs：节流窗口（毫秒）。距上一份快照不足该间隔则跳过——用户手打的高频自动保存
   * 用它来省内存；AI/工具改动传 0（默认）表示每次都存。
   */
  public capture(
    projectRoot: string,
    path: string,
    content: string,
    options: {
      minIntervalMs?: number
      draft?: boolean
      onlyIfEmpty?: boolean
      format?: WorkbenchTextFormat
    } = {}
  ): void {
    if (content.length > MAX_SNAPSHOT_CHARS) return

    try {
      const bucketDir = this.bucketDir(projectRoot, path)
      const index = this.readIndex(bucketDir, path)
      const previous = index.entries.find((entry) => !entry.draft)
      if (options.onlyIfEmpty && previous) return
      const hash = this.hashContent(content)
      const draft = index.entries.find((entry) => entry.draft)
      const latest = options.draft ? (draft ?? previous) : previous
      if (latest?.hash === hash) {
        if (
          options.format &&
          (latest.format?.encoding !== options.format.encoding ||
            latest.format?.eol !== options.format.eol)
        ) {
          latest.format = options.format
          this.commitIndex(bucketDir, path, index.entries)
        }
        return
      }

      const minIntervalMs = options.minIntervalMs ?? 0
      const now = this.now()
      if (!options.draft && previous && now - previous.savedAt < minIntervalMs) return

      mkdirSync(bucketDir, { recursive: true })
      const promoteDraft = !options.draft && draft?.hash === hash
      const id = promoteDraft ? draft.id : this.createSnapshotId(now)
      if (!promoteDraft)
        writeFileSync(join(bucketDir, `${id}.snap`), content, { encoding: 'utf8', flag: 'wx' })
      const entry = {
        id,
        savedAt: now,
        size: content.length,
        bytes: Buffer.byteLength(content),
        hash,
        draft: options.draft || undefined,
        format: options.format,
      }
      const entries = index.entries.filter(
        (item) => item !== draft || (!promoteDraft && !options.draft)
      )
      this.commitIndex(bucketDir, path, [entry, ...entries])
      if (options.draft && draft) this.removeSnapshots(bucketDir, [draft])
    } catch (error) {
      this.log.warn('写入本地历史快照失败', { projectRoot, path, error })
    }
  }

  /**
   * 文件或目录在工作台里改名、移动之后，把本地历史跟过去：`fromPath` 自己的历史，以及（目录、目录链接）它下面
   * 每个文件的历史，挪到 `toPath` 下对应的路径。新路径上本来就有历史的（先删掉、又把别的文件改成这个名字）两边
   * 合并，按时间排。与 capture 一样，失败只记日志，不影响改名本身。
   */
  public async relocate(
    projectRoot: string,
    fromPath: string,
    toPath: string,
    options: { includeDescendants: boolean }
  ): Promise<void> {
    if (fromPath === toPath) return
    try {
      const moves: Array<[string, string]> = [[fromPath, toPath]]
      if (options.includeDescendants) {
        for (const path of await this.findDescendantPaths(projectRoot, fromPath))
          moves.push([path, `${toPath}${path.slice(fromPath.length)}`])
      }
      for (const [from, to] of moves) await this.relocateBucket(projectRoot, from, to)
    } catch (error) {
      this.log.warn('本地历史跟随改名失败', { projectRoot, fromPath, toPath, error })
    }
  }

  public list(projectRoot: string, path: string): WorkbenchListLocalHistoryResult {
    const bucketDir = this.bucketDir(projectRoot, path)
    const index = this.readIndex(bucketDir, path)
    const entries: WorkbenchLocalHistoryEntry[] = index.entries.map((entry) => ({
      id: entry.id,
      savedAt: entry.savedAt,
      size: entry.size,
    }))
    return { path, entries }
  }

  public async listDirectory(
    projectRoot: string,
    directory: string
  ): Promise<WorkbenchDirectoryHistoryEntry[]> {
    const records: WorkbenchDirectoryHistoryEntry[] = []
    for await (const { path, entries } of this.scanDirectoryIndexes(projectRoot, directory)) {
      for (const { id, savedAt, size } of entries) records.push({ path, id, savedAt, size })
    }
    return records.sort(
      (left, right) =>
        right.savedAt - left.savedAt ||
        left.path.localeCompare(right.path) ||
        right.id.localeCompare(left.id)
    )
  }

  public async read(
    projectRoot: string,
    path: string,
    id: string,
    includeFormat = false
  ): Promise<WorkbenchReadLocalHistorySnapshotResult> {
    if (!SNAPSHOT_ID_PATTERN.test(id)) {
      throw new AppError('VALIDATION', workbenchMainText('history.snapshotIdInvalid'))
    }

    const snapshotPath = join(this.bucketDir(projectRoot, path), `${id}.snap`)
    const content = await readFile(snapshotPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT')
        throw new AppError('NOT_FOUND', workbenchMainText('history.snapshotGone'))
      throw error
    })
    if (!includeFormat) return { path, id, content }
    const format = this.readIndex(this.bucketDir(projectRoot, path), path).entries.find(
      (entry) => entry.id === id
    )?.format
    return {
      path,
      id,
      content,
      ...(isWorkbenchTextEncoding(format?.encoding) && isWorkbenchTextEol(format?.eol)
        ? format
        : {}),
    }
  }

  /**
   * 这个项目里 `directory/` 下有历史的文件。快照区按哈希分桶，只能逐个读索引里记的路径；桶名要与「项目根 + 路径」
   * 的哈希对得上，别的项目里同名的相对路径不算。
   */
  private async findDescendantPaths(projectRoot: string, directory: string): Promise<string[]> {
    const found: string[] = []
    for await (const { path } of this.scanDirectoryIndexes(projectRoot, directory)) found.push(path)
    return found
  }

  private async *scanDirectoryIndexes(
    projectRoot: string,
    directory: string
  ): AsyncGenerator<LocalHistoryIndex> {
    const root = this.storagePaths.getWorkbenchLocalHistoryDir()
    const prefix = directory === '.' ? '' : `${directory}/`
    const names = await readdir(root).catch(() => [])
    for (let start = 0; start < names.length; start += INDEX_SCAN_BATCH) {
      const indexes = await Promise.all(
        names.slice(start, start + INDEX_SCAN_BATCH).map(async (name) => {
          try {
            const text = await readFile(join(root, name, INDEX_FILE_NAME), 'utf8')
            const index = JSON.parse(text) as Partial<LocalHistoryIndex>
            const path = index?.path
            if (
              !isString(path) ||
              !path.startsWith(prefix) ||
              this.bucketKey(projectRoot, path) !== name
            )
              return null
            const entries = this.validEntries(index.entries)
            return entries.length ? { path, entries } : null
          } catch {
            return null
          }
        })
      )
      for (const index of indexes) if (index) yield index
    }
  }

  /** 把一个文件的快照桶挪到新路径的桶里；新桶里已有的快照留着，两边按时间合并。 */
  private async relocateBucket(projectRoot: string, from: string, to: string): Promise<void> {
    const sourceDir = this.bucketDir(projectRoot, from)
    const source = this.readIndex(sourceDir, from)
    if (source.entries.length === 0) return

    const targetDir = this.bucketDir(projectRoot, to)
    const target = this.readIndex(targetDir, to)
    const known = new Set(target.entries.map((entry) => entry.id))
    const incoming = source.entries.filter((entry) => !known.has(entry.id))
    await mkdir(targetDir, { recursive: true })
    // 先复制，目标快照与索引全部写成后才删源；途中失败仍能从源桶恢复整份历史。
    for (const entry of incoming) {
      await copyFile(join(sourceDir, `${entry.id}.snap`), join(targetDir, `${entry.id}.snap`))
    }
    const latestTarget = this.readIndex(targetDir, to)
    const latestSource = this.readIndex(sourceDir, from)
    const fromIds = new Set(source.entries.map((entry) => entry.id))
    const toIds = new Set(latestTarget.entries.map((entry) => entry.id))
    const movable = latestSource.entries.filter((entry) => fromIds.has(entry.id))
    this.commitIndex(
      targetDir,
      to,
      [...movable.filter((entry) => !toIds.has(entry.id)), ...latestTarget.entries].sort(
        (a, b) => b.savedAt - a.savedAt
      )
    )
    const remaining = latestSource.entries.filter((entry) => !fromIds.has(entry.id))
    if (remaining.length) {
      this.commitIndex(sourceDir, from, remaining)
      this.removeSnapshots(sourceDir, movable)
    } else {
      const retired = `${sourceDir}.retired-${randomBytes(8).toString('hex')}`
      renameSync(sourceDir, retired)
      await rm(retired, { recursive: true, force: true })
    }
  }

  private commitIndex(bucketDir: string, path: string, entries: StoredLocalHistoryEntry[]): void {
    const keep: StoredLocalHistoryEntry[] = []
    const expired: StoredLocalHistoryEntry[] = []
    const days = new Set<number>()
    const cutoff = this.now() - DAILY_RETENTION_DAYS * DAY_MS
    let bytes = 0
    let hasDraft = false
    for (const entry of entries) {
      const day = Math.floor(entry.savedAt / DAY_MS)
      const size = entry.bytes ?? entry.size * 3
      const withinRetention = entry.draft
        ? !hasDraft
        : keep.length < MAX_RECENT_SNAPSHOTS || (entry.savedAt > cutoff && !days.has(day))
      if (withinRetention && bytes + size <= MAX_BYTES_PER_FILE) {
        keep.push(entry)
        bytes += size
        if (entry.draft) hasDraft = true
        else days.add(day)
      } else expired.push(entry)
    }
    writeJsonFileAtomicallySync(join(bucketDir, INDEX_FILE_NAME), { path, entries: keep })
    this.removeSnapshots(bucketDir, expired)
  }

  private removeSnapshots(bucketDir: string, entries: readonly StoredLocalHistoryEntry[]): void {
    for (const entry of entries) {
      try {
        rmSync(join(bucketDir, `${entry.id}.snap`), { force: true })
      } catch (error) {
        this.log.warn('清理过期本地历史快照失败', { id: entry.id, error })
      }
    }
  }

  private readIndex(bucketDir: string, path: string): LocalHistoryIndex {
    const indexPath = join(bucketDir, INDEX_FILE_NAME)
    if (!existsSync(indexPath)) return { path, entries: [] }

    try {
      const parsed = JSON.parse(readFileSync(indexPath, 'utf8')) as Partial<LocalHistoryIndex>
      return { path, entries: this.validEntries(parsed.entries) }
    } catch (error) {
      this.log.warn('读取本地历史索引失败，按空历史处理', { path, error })
      return { path, entries: [] }
    }
  }

  private validEntries(input: unknown): StoredLocalHistoryEntry[] {
    return Array.isArray(input)
      ? input.filter(
          (entry): entry is StoredLocalHistoryEntry =>
            isPlainObject(entry) &&
            isString(entry.id) &&
            SNAPSHOT_ID_PATTERN.test(entry.id) &&
            isFiniteNumber(entry.savedAt) &&
            isFiniteNumber(entry.size) &&
            Number.isSafeInteger(entry.size) &&
            entry.size >= 0 &&
            isString(entry.hash)
        )
      : []
  }

  private bucketDir(projectRoot: string, path: string): string {
    return join(this.storagePaths.getWorkbenchLocalHistoryDir(), this.bucketKey(projectRoot, path))
  }

  private bucketKey(projectRoot: string, path: string): string {
    return createHash('sha1').update(`${projectRoot}\u0000${path}`).digest('hex')
  }

  private hashContent(content: string): string {
    return createHash('sha1').update(content).digest('hex')
  }

  private createSnapshotId(now: number): string {
    return `${now.toString(36)}-${randomBytes(4).toString('hex')}`
  }
}

export { WorkbenchLocalHistoryStore }
