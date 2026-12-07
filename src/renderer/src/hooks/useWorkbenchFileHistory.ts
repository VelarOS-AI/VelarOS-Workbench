import { useCallback, useEffect, useRef, useState } from 'react'

import { type AppLocale } from '@velaros-ai/ui/conversation/contracts'
import { AppError, toOptional } from '@velaros-ai/velaros/core'
import { Result } from '@velaros-ai/velaros/core/result'

import { type WorkbenchHostRuntime } from '../host/WorkbenchHost'
import { useWorkbenchHostRuntime } from '../host/WorkbenchHostProvider'
import { formatWorkbenchGitCommitDate } from '../models/git/changesPanel.model'
import { resolveWorkbenchGitHistoryFormerPath } from '../models/git/workbenchGitFileHistory'

export type WorkbenchFileHistoryMode = 'local' | 'git'

const GIT_HISTORY_COMMIT_LIMIT = 60

export interface WorkbenchFileHistoryRecord {
  id: string
  /** 主标题：本地=快照时间，git=提交主题。 */
  title: string
  /** 次要信息：git 作者。 */
  subtitle?: LooseOptional<string>
  /** 尾部元信息：git 相对时间。 */
  meta?: LooseOptional<string>
  /** 最新版本，使用空心节点。 */
  special?: boolean
  /** git：文件在这个提交里的路径，与现在的路径不同（改名、挪位置之前）才有。 */
  formerPath?: string
  /** 目录时间线里的条目指向各自的文件及版本。 */
  file?: { path: string; snapshotId: string }
}

export interface WorkbenchFileHistorySource {
  records: WorkbenchFileHistoryRecord[]
  isLoadingList: boolean
  listError: Nullable<string>
  isGitMissing: boolean
  /** 按 id 读取该版本文件的完整内容（本地=快照，git=`git show sha:path`，path 是文件在那个提交里的路径）。 */
  loadContent: (id: string) => Promise<string>
}

/**
 * 本地历史与 Git 历史的统一数据源：两种模式产出同一套 records + loadContent，
 * 让面板对「时间线 / 内容 / 差异 / 搜索」走同一条渲染路径。
 */
export function useWorkbenchFileHistory({
  mode,
  projectRoot,
  path,
  locale,
  enabled,
  directory = false,
}: {
  mode: WorkbenchFileHistoryMode
  projectRoot: string
  path: Nullable<string>
  locale: AppLocale
  enabled: boolean
  directory?: boolean
}): WorkbenchFileHistorySource {
  const hostRuntime = useWorkbenchHostRuntime()
  const [records, setRecords] = useState<WorkbenchFileHistoryRecord[]>([])
  const [isLoadingList, setIsLoadingList] = useState(false)
  const [listError, setListError] = useState<Nullable<AppError>>(null)
  const [reloadRevision, setReloadRevision] = useState(0)
  const generationRef = useRef(0)
  /** Git 历史里每个提交时文件的路径：改名之前的提交要按旧路径读。 */
  const gitPathsRef = useRef<ReadonlyMap<string, string>>(new Map())
  const directoryFiles = useRef(new Map<string, NonNullable<WorkbenchFileHistoryRecord['file']>>())

  useEffect(() => {
    if (!enabled || mode !== 'git') return
    return window.velarosWorkbenchGit.onEnvironmentReloaded(() => {
      setReloadRevision((revision) => revision + 1)
    })
  }, [enabled, mode])

  useEffect(() => {
    const generation = ++generationRef.current
    if (!enabled || !path) {
      setRecords([])
      setListError(null)
      setIsLoadingList(false)
      return
    }

    gitPathsRef.current = new Map()
    setIsLoadingList(true)
    setListError(null)

    void (async () => {
      try {
        if (mode === 'local') {
          const nextRecords = directory
            ? await loadDirectoryRecords(projectRoot, path, locale)
            : await loadLocalRecords(hostRuntime, projectRoot, path, locale)
          if (generation !== generationRef.current) return
          directoryFiles.current = new Map(
            nextRecords.flatMap(({ id, file }) => (file ? [[id, file]] : []))
          )
          setRecords(nextRecords)
          return
        }
        const git = await loadGitRecords(hostRuntime, projectRoot, path, locale)
        if (generation !== generationRef.current) return
        gitPathsRef.current = git.paths
        setRecords(git.records)
      } catch (error) {
        if (generation !== generationRef.current) return
        setRecords([])
        setListError(AppError.from(error))
      } finally {
        if (generation === generationRef.current) setIsLoadingList(false)
      }
    })()
    return () => {
      generationRef.current += 1
    }
  }, [directory, enabled, hostRuntime, locale, mode, path, projectRoot, reloadRevision])

  const loadContent = useCallback(
    async (id: string): Promise<string> => {
      if (!path) return ''
      if (mode === 'local') {
        const file = directory ? directoryFiles.current.get(id) : undefined
        if (directory && !file) return ''
        const result = Result.unwrap(
          await hostRuntime.kernel.project.readWorkbenchLocalHistorySnapshot({
            projectRoot,
            path: file?.path ?? path,
            id: file?.snapshotId ?? id,
          })
        )
        return result.content
      }
      const result = Result.unwrap(
        await hostRuntime.kernel.workspace.getWorkspaceGitFileAtCommit(projectRoot, {
          commitSha: id,
          path: gitPathsRef.current.get(id) ?? path,
        })
      )
      return result.content
    },
    [directory, hostRuntime, mode, path, projectRoot]
  )

  return {
    records,
    isLoadingList,
    listError: listError?.message ?? null,
    isGitMissing: mode === 'git' && listError?.code === 'NOT_FOUND',
    loadContent,
  }
}

async function loadDirectoryRecords(
  projectRoot: string,
  path: string,
  locale: AppLocale
): Promise<WorkbenchFileHistoryRecord[]> {
  const result = await window.velarosWorkbenchFs.listDirectoryLocalHistory({ projectRoot, path })
  if (!result.ok) throw new AppError(result.code ?? 'UNAVAILABLE', result.message)
  const format = new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'medium' })
  return result.value.map((entry, index) => ({
    id: entry.path + '\u0000' + entry.id,
    title: path === '.' ? entry.path : entry.path.slice(path.length + 1),
    meta: format.format(entry.savedAt),
    special: index === 0,
    file: { path: entry.path, snapshotId: entry.id },
  }))
}

async function loadLocalRecords(
  hostRuntime: WorkbenchHostRuntime,
  projectRoot: string,
  path: string,
  locale: AppLocale
): Promise<WorkbenchFileHistoryRecord[]> {
  const result = Result.unwrap(
    await hostRuntime.kernel.project.listWorkbenchLocalHistory({ projectRoot, path })
  )
  return result.entries.map((entry, index) => ({
    id: entry.id,
    title: new Date(entry.savedAt).toLocaleString(locale),
    special: index === 0,
  }))
}

async function loadGitRecords(
  hostRuntime: WorkbenchHostRuntime,
  projectRoot: string,
  path: string,
  locale: AppLocale
): Promise<{ records: WorkbenchFileHistoryRecord[]; paths: ReadonlyMap<string, string> }> {
  const result = Result.unwrap(
    await hostRuntime.kernel.workspace.getWorkspaceGitLog(projectRoot, {
      path,
      limit: GIT_HISTORY_COMMIT_LIMIT,
    })
  )
  return {
    records: result.commits.map((commit, index) => ({
      id: commit.sha,
      title: commit.subject,
      subtitle: commit.authorName,
      meta: formatWorkbenchGitCommitDate(locale, commit),
      special: index === 0,
      formerPath: toOptional(resolveWorkbenchGitHistoryFormerPath(commit, path)),
    })),
    paths: new Map(result.commits.map((commit) => [commit.sha, commit.path ?? path])),
  }
}
