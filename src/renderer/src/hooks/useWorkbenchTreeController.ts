import { useMemo, useRef, useState } from 'react'
import { workbenchHost } from '@renderer/host/WorkbenchHost'
import {
  getWorkbenchPathAncestorDirectories,
  getWorkbenchPathParentDirectory,
} from '@renderer/models/files/workbenchPathModel'
import type { WorkbenchProject } from '@renderer/models/project/workbenchProjects'
import {
  findEntryByPath,
  isSameOrChildPath,
  isWorkbenchTreeRoot,
  ROOT_PATH,
} from '@renderer/models/shared/workbenchUtils'

import { isEmpty } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { Result } from '@velaros-ai/velaros/core/result'

import {
  type WorkbenchDirectoryEntry,
  type WorkbenchListDirectoryResult,
  type WorkbenchReadFileResult,
} from '@shared/contracts/workbench'

import { useStableWorkbenchMessageTranslate } from '../runtime/useStableWorkbenchMessaging'
import { useLatest, useMemoizedFn } from '../support/genericHooks'

const WORKBENCH_TREE_DIRECTORY_LIMIT = 5000
const WORKBENCH_TREE_DIRECTORY_BATCH_SIZE = 8
const EMPTY_ROOT_ENTRIES: WorkbenchDirectoryEntry[] = []

interface UseWorkbenchTreeControllerOptions {
  activeProject: Nullable<WorkbenchProject>
}

interface WorkbenchTreeDirectoryRead {
  result: WorkbenchListDirectoryResult
  isCurrent: () => boolean
}

export interface WorkbenchTreeLoadOptions {
  quiet?: boolean
  replace?: boolean
  signal?: AbortSignal
}

export function useWorkbenchTreeController({ activeProject }: UseWorkbenchTreeControllerOptions) {
  const { messageLatest, tLatest } = useStableWorkbenchMessageTranslate()
  const activeProjectRef = useLatest(activeProject)
  const directoryRequests = useMemo(() => new Map<string, object>(), [activeProject?.id])
  const directoryRequestsRef = useLatest(directoryRequests)
  const treeGeneration = useRef(0)
  const branchExpansion = useRef<{ path: string; controller: AbortController } | null>(null)

  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set([ROOT_PATH]))
  const [childrenByPath, setChildrenByPath] = useState<Map<string, WorkbenchDirectoryEntry[]>>(
    () => new Map()
  )
  const childrenByPathRef = useLatest(childrenByPath)
  const [selectedEntryPath, setSelectedEntryPath] = useState<Nullable<string>>(null)
  /** 每次定位（`revealEntryPath`）加一：文件树据此把选中项滚进视野，哪怕选中项本来就是它。 */
  const [revealRevision, setRevealRevision] = useState(0)
  const [isLoadingTree, setIsLoadingTree] = useState(false)

  const rootEntries = childrenByPath.get(ROOT_PATH) ?? EMPTY_ROOT_ENTRIES
  const selectedEntry = useMemo(
    () => findEntryByPath(childrenByPath, selectedEntryPath),
    [childrenByPath, selectedEntryPath]
  )

  const discardUnavailableDirectory = useMemoizedFn(
    (path: string, isCurrent: () => boolean): void => {
      if (isWorkbenchTreeRoot({ path }) || !isCurrent()) return

      setExpandedPaths((current) => {
        if (!isCurrent()) return current

        const next = new Set(current)
        for (const expandedPath of current) {
          if (isSameOrChildPath(expandedPath, path)) next.delete(expandedPath)
        }
        return next
      })
      setChildrenByPath((current) => {
        if (!isCurrent()) return current

        const next = new Map(current)
        for (const cachedPath of current.keys()) {
          if (isSameOrChildPath(cachedPath, path)) next.delete(cachedPath)
        }

        const parentPath = getWorkbenchPathParentDirectory(path)
        const parentEntries = next.get(parentPath)
        if (parentEntries) {
          next.set(
            parentPath,
            parentEntries.filter((entry) => entry.path !== path)
          )
        }
        return next
      })
      setSelectedEntryPath((current) =>
        isCurrent() && current && isSameOrChildPath(current, path) ? null : current
      )
    }
  )

  const requestDirectory = useMemoizedFn(
    async (
      project: WorkbenchProject,
      path: string,
      options: WorkbenchTreeLoadOptions = {}
    ): Promise<Nullable<WorkbenchTreeDirectoryRead>> => {
      const owningProjectId = project.id
      if (options.signal?.aborted || activeProjectRef.current?.id !== owningProjectId) return null

      const requests = directoryRequestsRef.current
      const request = {}
      requests.set(path, request)
      const isCurrent = (): boolean =>
        !options.signal?.aborted &&
        activeProjectRef.current?.id === owningProjectId &&
        directoryRequestsRef.current === requests &&
        requests.get(path) === request

      try {
        const result = Result.unwrap(
          await workbenchHost.kernel.project.listWorkbenchDirectory({
            projectRoot: project.rootPath,
            path,
            includeHidden: true,
            limit: WORKBENCH_TREE_DIRECTORY_LIMIT,
          })
        )

        if (!isCurrent()) return null

        return { result, isCurrent }
      } catch (error) {
        if (!isCurrent()) return null

        const appError = AppError.from(error)
        if (appError.code === 'NOT_FOUND') discardUnavailableDirectory(path, isCurrent)
        if (!options.quiet) {
          messageLatest.current.error({
            title: tLatest.current('workbench.loadDirectoryFailed'),
            description: appError.message,
          })
        }
        return null
      }
    }
  )

  const commitDirectoryResults = useMemoizedFn(
    (reads: readonly WorkbenchTreeDirectoryRead[], replace = false): void => {
      if (isEmpty(reads)) return

      setChildrenByPath((current) => {
        // 批量读取可能还在等别的目录，提交时再核一次，不能让旧结果覆盖 mutation 后的新读取。
        const currentReads = reads.filter((read) => read.isCurrent())
        if (isEmpty(currentReads)) return current

        const next = replace ? new Map<string, WorkbenchDirectoryEntry[]>() : new Map(current)
        currentReads.forEach(({ result }) => {
          next.set(result.path, result.entries)
          if (result.path === ROOT_PATH) return

          const parentPath = getWorkbenchPathParentDirectory(result.path)
          const parentEntries = next.get(parentPath)
          if (!parentEntries) return

          const hasChildren = !isEmpty(result.entries)
          const entryIndex = parentEntries.findIndex((entry) => entry.path === result.path)
          const entry = parentEntries[entryIndex]
          if (!entry || entry.hasChildren === hasChildren) return

          const nextParentEntries = [...parentEntries]
          nextParentEntries[entryIndex] = { ...entry, hasChildren }
          next.set(parentPath, nextParentEntries)
        })
        return next
      })
    }
  )

  const loadDirectory = useMemoizedFn(
    async (
      project: WorkbenchProject,
      path: string,
      options: WorkbenchTreeLoadOptions = {}
    ): Promise<Nullable<WorkbenchListDirectoryResult>> => {
      const read = await requestDirectory(project, path, options)
      if (!read?.isCurrent()) return null

      commitDirectoryResults([read], !!options.replace)
      return read.result
    }
  )

  const loadDirectoryBatch = useMemoizedFn(
    async (
      project: WorkbenchProject,
      paths: readonly string[],
      options: Pick<WorkbenchTreeLoadOptions, 'quiet' | 'signal'> & { skipCached?: boolean } = {}
    ): Promise<void> => {
      const generation = treeGeneration.current
      const uniquePaths = [...new Set(paths)].filter(
        (path) => !options.skipCached || !childrenByPathRef.current.has(path)
      )

      for (
        let offset = 0;
        offset < uniquePaths.length;
        offset += WORKBENCH_TREE_DIRECTORY_BATCH_SIZE
      ) {
        if (options.signal?.aborted) return
        const batch = uniquePaths.slice(offset, offset + WORKBENCH_TREE_DIRECTORY_BATCH_SIZE)
        const results = await Promise.all(
          batch.map((path) => requestDirectory(project, path, options))
        )
        if (
          options.signal?.aborted ||
          treeGeneration.current !== generation ||
          activeProjectRef.current?.id !== project.id
        )
          return

        commitDirectoryResults(
          results.filter((result): result is WorkbenchTreeDirectoryRead => !!result)
        )
      }
    }
  )

  const loadRootDirectory = useMemoizedFn(
    async (project: WorkbenchProject, signal?: AbortSignal): Promise<boolean> => {
      const owningProjectId = project.id
      const generation = treeGeneration.current

      try {
        setIsLoadingTree(true)
        return !!(await loadDirectory(project, ROOT_PATH, { replace: true, signal }))
      } finally {
        if (
          !signal?.aborted &&
          treeGeneration.current === generation &&
          activeProjectRef.current?.id === owningProjectId
        ) {
          setIsLoadingTree(false)
        }
      }
    }
  )

  const resetTree = useMemoizedFn((): void => {
    branchExpansion.current?.controller.abort()
    treeGeneration.current += 1
    directoryRequestsRef.current.clear()
    setExpandedPaths(new Set([ROOT_PATH]))
    setChildrenByPath(new Map())
    setSelectedEntryPath(null)
    setIsLoadingTree(false)
  })

  const refreshRootDirectory = useMemoizedFn(async (): Promise<void> => {
    if (!activeProject) return

    await loadRootDirectory(activeProject)
  })

  const refreshLoadedDirectories = useMemoizedFn(async (): Promise<void> => {
    if (!activeProject) return

    const loadedPaths = [...childrenByPathRef.current.keys()]
    if (isEmpty(loadedPaths)) {
      await loadDirectory(activeProject, ROOT_PATH)
      return
    }

    await loadDirectoryBatch(activeProject, loadedPaths, { quiet: true })
  })

  const restoreExpandedPaths = useMemoizedFn(
    async (
      paths: readonly string[],
      options: Pick<WorkbenchTreeLoadOptions, 'quiet' | 'signal'> = {}
    ): Promise<void> => {
      if (!activeProject || options.signal?.aborted) return

      const normalized = new Set<string>([ROOT_PATH])
      for (const path of paths) {
        const trimmed = path.trim()
        if (!trimmed) continue
        normalized.add(trimmed)
      }

      setExpandedPaths(normalized)

      const sortedPaths = [...normalized].sort(
        (left, right) => left.split('/').length - right.split('/').length
      )

      await loadDirectoryBatch(
        activeProject,
        sortedPaths.filter((path) => path !== ROOT_PATH),
        { ...options, skipCached: true }
      )
    }
  )

  const cancelBranchExpansion = (path: string): void => {
    const pending = branchExpansion.current
    if (pending && (isSameOrChildPath(path, pending.path) || isSameOrChildPath(pending.path, path)))
      pending.controller.abort()
  }

  const setDirectoryBranchOpen = useMemoizedFn(
    async (path: string, open: boolean): Promise<void> => {
      if (!activeProject) return
      if (!open) {
        cancelBranchExpansion(path)
        setExpandedPaths((current) => {
          const next = new Set(current)
          for (const expanded of current) {
            if (expanded !== ROOT_PATH && isSameOrChildPath(expanded, path)) next.delete(expanded)
          }
          return next.size === current.size ? current : next
        })
        const selected = selectedEntryPath
        if (selected && selected !== path && isSameOrChildPath(selected, path))
          setSelectedEntryPath(path)
        return
      }

      branchExpansion.current?.controller.abort()
      const controller = new AbortController()
      const { signal } = controller
      branchExpansion.current = { path, controller }
      const project = activeProject
      const generation = treeGeneration.current
      const isCurrent = () =>
        !signal.aborted &&
        treeGeneration.current === generation &&
        activeProjectRef.current?.id === project.id
      const queue = [path]

      try {
        let offset = 0
        while (offset < queue.length && isCurrent()) {
          const batch = queue.slice(offset, offset + WORKBENCH_TREE_DIRECTORY_BATCH_SIZE)
          offset += batch.length
          const reads = await Promise.all(
            batch.map((directory) =>
              childrenByPathRef.current.has(directory)
                ? null
                : requestDirectory(project, directory, { signal, quiet: directory !== path })
            )
          )
          if (!isCurrent()) return
          commitDirectoryResults(reads.filter((read): read is WorkbenchTreeDirectoryRead => !!read))
          const opened: string[] = []
          batch.forEach((directory, index) => {
            const read = reads[index]
            const entries = read?.isCurrent()
              ? read.result.entries
              : childrenByPathRef.current.get(directory)
            if (!entries?.length) return
            opened.push(directory)
            // 子目录链接可能指向祖先。保留手动展开入口，递归只沿真实子目录走。
            for (const entry of entries) {
              if (entry.type === 'directory' && entry.hasChildren && !entry.symlink)
                queue.push(entry.path)
            }
          })
          if (opened.length > 0) {
            setExpandedPaths((current) =>
              isCurrent() && opened.some((directory) => !current.has(directory))
                ? new Set([...current, ...opened])
                : current
            )
          }
          // 缓存命中的批次也留出一帧，让文件树更新并响应用户的收起操作。
          if (offset < queue.length) await new Promise<void>((resolve) => setTimeout(resolve, 0))
        }
      } finally {
        if (branchExpansion.current?.controller === controller) branchExpansion.current = null
      }
    }
  )

  const toggleDirectory = useMemoizedFn(async (path: string): Promise<void> => {
    if (!activeProject) return

    setSelectedEntryPath(path)
    const isExpanded = expandedPaths.has(path)
    if (isExpanded) {
      if (isWorkbenchTreeRoot({ path })) return
      cancelBranchExpansion(path)
      setExpandedPaths((current) => {
        const next = new Set(current)
        next.delete(path)
        return next
      })
      return
    }

    setExpandedPaths((current) => new Set(current).add(path))
    if (!childrenByPath.has(path)) {
      await loadDirectory(activeProject, path)
    }
  })

  const setDirectoryOpen = useMemoizedFn(async (path: string, open: boolean): Promise<void> => {
    if (!activeProject) return

    setSelectedEntryPath(path)
    if (!open) {
      cancelBranchExpansion(path)
      setExpandedPaths((current) => {
        const next = new Set(current)
        next.delete(path)
        return next
      })
      return
    }

    setExpandedPaths((current) => new Set(current).add(path))
    if (!childrenByPath.has(path)) {
      await loadDirectory(activeProject, path)
    }
  })

  const openDirectory = useMemoizedFn(async (path: string): Promise<void> => {
    setSelectedEntryPath(path)
    setExpandedPaths((current) => new Set(current).add(path))
    if (activeProject && !childrenByPath.has(path)) {
      await loadDirectory(activeProject, path)
    }
  })

  const revealEntryPath = useMemoizedFn(
    async (path: string, options: Pick<WorkbenchTreeLoadOptions, 'quiet'> = {}): Promise<void> => {
      if (!activeProject) return

      const ancestorDirectories = getWorkbenchPathAncestorDirectories(path)
      setSelectedEntryPath(path)
      setRevealRevision((revision) => revision + 1)
      setExpandedPaths((current) => {
        const next = new Set(current)
        ancestorDirectories.forEach((directoryPath) => next.add(directoryPath))
        return next
      })

      await loadDirectoryBatch(activeProject, ancestorDirectories, {
        ...options,
        skipCached: true,
      })
    }
  )

  const pruneTreeCache = useMemoizedFn((path: string, removeEntry = false): void => {
    cancelBranchExpansion(path)
    for (const requestedPath of directoryRequestsRef.current.keys()) {
      if (isSameOrChildPath(requestedPath, path)) directoryRequestsRef.current.delete(requestedPath)
    }
    setChildrenByPath((current) => {
      const next = new Map(current)
      for (const key of current.keys()) {
        if (isSameOrChildPath(key, path)) {
          next.delete(key)
        }
      }
      if (removeEntry) {
        const parentPath = getWorkbenchPathParentDirectory(path)
        const siblings = next.get(parentPath)
        if (siblings)
          next.set(
            parentPath,
            siblings.filter((entry) => entry.path !== path)
          )
      }
      return next
    })
  })

  const refreshMutationParent = useMemoizedFn(async (parentPath: string): Promise<void> => {
    if (!activeProject) return

    setExpandedPaths((current) => new Set(current).add(parentPath))
    await loadDirectory(activeProject, parentPath)
  })

  const refreshTreeFileMetadata = useMemoizedFn((file: WorkbenchReadFileResult): void => {
    setChildrenByPath((current) => {
      const next = new Map(current)

      for (const [directoryPath, entries] of current) {
        let changed = false
        const nextEntries = entries.map((entry) => {
          if (entry.path !== file.path) return entry

          changed = true
          return {
            ...entry,
            size: file.size,
            modifiedAt: file.modifiedAt,
          }
        })

        if (changed) {
          next.set(directoryPath, nextEntries)
        }
      }

      return next
    })
  })

  return {
    rootEntries,
    selectedEntry,
    selectedEntryPath,
    revealRevision,
    expandedPaths,
    childrenByPath,
    isLoadingTree,
    setSelectedEntryPath,
    resetTree,
    loadRootDirectory,
    refreshRootDirectory,
    refreshLoadedDirectories,
    restoreExpandedPaths,
    toggleDirectory,
    setDirectoryOpen,
    setDirectoryBranchOpen,
    openDirectory,
    revealEntryPath,
    pruneTreeCache,
    refreshMutationParent,
    refreshTreeFileMetadata,
  }
}
