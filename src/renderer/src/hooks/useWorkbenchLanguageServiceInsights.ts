import { useEffect, useMemo, useRef, useState } from 'react'
import { useWorkbenchHostRuntime } from '@renderer/host/WorkbenchHostProvider'
import {
  buildWorkbenchLanguageServiceOpenFiles,
  buildWorkbenchLanguageServiceRequestBase,
  usesWorkbenchBuiltinLanguageService,
  usesWorkbenchTypeScriptLanguageService,
} from '@renderer/models/editor/workbenchCodeMirrorLanguageService'
import {
  applyWorkbenchProjectDiagnosticsBatch,
  mergeWorkbenchDiagnosticsByPath,
  omitWorkbenchPendingDiagnostics,
  retainWorkbenchProjectDiagnostics,
} from '@renderer/models/editor/workbenchLanguageServiceInsightsModel'
import {
  getWorkbenchLanguageServiceDiagnostics,
  getWorkbenchLanguageServiceProjectDiagnostics,
} from '@renderer/models/editor/workbenchLanguageServiceIpc'
import { fileLanguage } from '@renderer/models/shared/workbenchUtils'
import { useStableWorkbenchMessageTranslate } from '@renderer/runtime/useStableWorkbenchMessaging'
import type { WorkbenchOpenEditorTab } from '@renderer/types/workbenchTypes'

import { isEmpty, Log } from '@velaros-ai/velaros/core'

import type { WorkbenchLanguageServiceDiagnostic } from '@shared/contracts/workbench'
import {
  getWorkbenchPathExtension,
  resolveBuiltinWorkbenchLanguageService,
} from '@shared/workbenchLanguageServices'

import { useLatest } from '../support/genericHooks'

/** 内容变了的文件（正在编辑的那个）多久后重算。 */
const DIAGNOSTIC_EDIT_DEBOUNCE_MS = 250
/** 别的打开文件多久后跟着复核：它们的内容没变，只是当前文件的改动或磁盘上的改动可能影响它们。 */
const SIBLING_DIAGNOSTIC_DEBOUNCE_MS = 1_800
/** 整项目检查：打开的 TypeScript 文件变了、工作区在外面变了（保存、Agent 写文件）之后等这么久再查一轮。 */
const PROJECT_DIAGNOSTIC_DEBOUNCE_MS = 1_500
const log = Log.tag('workbench-language-service-insights')

export interface WorkbenchLanguageServiceInsights {
  diagnosticsByPath: ReadonlyMap<string, readonly WorkbenchLanguageServiceDiagnostic[]>
  diagnosticsPendingPaths: ReadonlySet<string>
}

export function useWorkbenchLanguageServiceInsights({
  projectRoot,
  openTabs,
  selectedFilePath,
  editorContent,
  externalRevision,
}: {
  projectRoot: Nullable<string>
  openTabs: readonly WorkbenchOpenEditorTab[]
  selectedFilePath: Nullable<string>
  editorContent: string
  /** 工作区在编辑器之外被改动的次数：变了就重算所有打开文件的诊断，即使它们的内容没变。 */
  externalRevision: number
}): WorkbenchLanguageServiceInsights {
  const hostRuntime = useWorkbenchHostRuntime()
  const { messageLatest, tLatest } = useStableWorkbenchMessageTranslate()
  const [diagnosticsByPath, setDiagnosticsByPath] = useState<
    ReadonlyMap<string, readonly WorkbenchLanguageServiceDiagnostic[]>
  >(() => new Map())
  const [diagnosticsPendingPaths, setDiagnosticsPendingPaths] = useState<ReadonlySet<string>>(
    () => new Set()
  )
  const [projectDiagnosticsByPath, setProjectDiagnosticsByPath] = useState<
    ReadonlyMap<string, readonly WorkbenchLanguageServiceDiagnostic[]>
  >(() => new Map())
  const announcedServicesRef = useRef(new Set<string>())
  const contextRef = useLatest({ projectRoot, openTabs, selectedFilePath, editorContent })

  // 内容键按值比较：标签对象因保存、外部刷新换了身份但文本没变时，不重新排诊断。
  const diagnosticContentKey = useMemo(
    () =>
      openTabs
        .filter((tab) => usesWorkbenchBuiltinLanguageService(tab.path))
        .map((tab) => {
          const content = tab.path === selectedFilePath ? editorContent : tab.content

          return `${tab.path}\u001f${content}`
        })
        .join('\u001e'),
    [editorContent, openTabs, selectedFilePath]
  )
  const scheduledDiagnosticsRef = useRef({
    root: null as Nullable<string>,
    revision: 0,
    contentByPath: new Map<string, string>(),
  })
  const pendingPathsRef = useRef(new Set<string>())

  // 新打开的当前文件直接开始分析。输入时合并短时间内的修改，其他标签等当前文件完成后再复核。
  useEffect(() => {
    const root = contextRef.current.projectRoot
    const {
      openTabs: currentTabs,
      selectedFilePath: activePath,
      editorContent: activeContent,
    } = contextRef.current
    const targets = currentTabs.filter(
      (tab) =>
        tab.externalChange?.status !== 'deleted' && usesWorkbenchBuiltinLanguageService(tab.path)
    )
    const rootChanged = scheduledDiagnosticsRef.current.root !== root
    const revisionChanged = scheduledDiagnosticsRef.current.revision !== externalRevision
    if (rootChanged) announcedServicesRef.current.clear()
    if (!root || isEmpty(targets)) {
      scheduledDiagnosticsRef.current = {
        root,
        revision: externalRevision,
        contentByPath: new Map(),
      }
      pendingPathsRef.current = new Set()
      setDiagnosticsByPath(new Map())
      setDiagnosticsPendingPaths(new Set())
      return undefined
    }

    let disposed = false
    const contentByPath = new Map(
      targets.map(
        (tab) => [tab.path, tab.path === activePath ? activeContent : tab.content] as const
      )
    )
    const previousContentByPath = rootChanged
      ? new Map<string, string>()
      : scheduledDiagnosticsRef.current.contentByPath
    scheduledDiagnosticsRef.current = { root, revision: externalRevision, contentByPath }
    const changedPaths = new Set(
      [...contentByPath]
        .filter(([path, content]) => previousContentByPath.get(path) !== content)
        .map(([path]) => path)
    )
    const pendingPaths = new Set(
      rootChanged ? [] : [...pendingPathsRef.current].filter((path) => contentByPath.has(path))
    )
    for (const path of revisionChanged ? contentByPath.keys() : changedPaths) pendingPaths.add(path)
    const previousPendingPaths = pendingPathsRef.current
    if (
      pendingPaths.size !== previousPendingPaths.size ||
      [...pendingPaths].some((path) => !previousPendingPaths.has(path))
    ) {
      pendingPathsRef.current = pendingPaths
      setDiagnosticsPendingPaths(pendingPaths)
    }
    if (rootChanged || revisionChanged) setDiagnosticsByPath(new Map())
    else if (changedPaths.size > 0)
      setDiagnosticsByPath((current) => omitWorkbenchPendingDiagnostics(current, changedPaths))

    const activeNeedsDiagnostics = activePath !== null && pendingPaths.has(activePath)
    // 关闭或切回检查过的标签时保留现有分析，只重试上一轮未完成的文件。
    const otherPaths = [...contentByPath.keys()].filter(
      (path) =>
        path !== activePath && (pendingPaths.has(path) || revisionChanged || changedPaths.size > 0)
    )

    const request = async (paths: readonly string[]): Promise<void> => {
      if (disposed || contextRef.current.projectRoot !== root || isEmpty(paths)) return
      // 只在诊断实际发出时构造快照，同时让其它标签看到当前文件的最新编辑。
      const openTabsWithLiveContent = currentTabs.map((tab) =>
        tab.path === activePath ? { ...tab, content: activeContent } : tab
      )
      // Submit one file at a time. A large set of restored tabs must not spend
      // every request's timeout budget waiting for earlier ESLint workers.
      for (const path of paths) {
        if (disposed || contextRef.current.projectRoot !== root) return
        const language = fileLanguage(path)
        const result = await getWorkbenchLanguageServiceDiagnostics(
          {
            ...buildWorkbenchLanguageServiceRequestBase({
              projectRoot: root,
              path,
              language,
              content: contentByPath.get(path) ?? '',
              openTabs: openTabsWithLiveContent,
            }),
          },
          hostRuntime
        )

        if (disposed || contextRef.current.projectRoot !== root) return
        if (result.ok) {
          const diagnostics = result.data.diagnostics.filter(
            (diagnostic) => diagnostic.path === path
          )
          setDiagnosticsByPath((current) => {
            const next = new Map([...current].filter(([file]) => contentByPath.has(file)))
            next.set(path, diagnostics)
            return next
          })
        } else if (result.error.code === 'UNAVAILABLE') {
          // A healthy file can coexist with a missing server elsewhere in the workspace.
          const serviceId =
            resolveBuiltinWorkbenchLanguageService(getWorkbenchPathExtension(path))?.id ?? language
          if (!announcedServicesRef.current.has(serviceId)) {
            announcedServicesRef.current.add(serviceId)
            messageLatest.current.error({
              title: tLatest.current('workbench.languageServiceDiagnosticsFailed'),
              description: result.error.message,
            })
          }
        }
        if (pendingPathsRef.current.has(path)) {
          const remaining = new Set(pendingPathsRef.current)
          remaining.delete(path)
          pendingPathsRef.current = remaining
          setDiagnosticsPendingPaths(remaining)
        }
      }
    }

    let activeCheck: Promise<void> | undefined
    const startActive = () => {
      if (activeNeedsDiagnostics) activeCheck = request([activePath])
    }
    const isActiveEdit =
      activeNeedsDiagnostics &&
      previousContentByPath.has(activePath) &&
      changedPaths.has(activePath)
    const promptTimer = isActiveEdit
      ? setTimeout(startActive, DIAGNOSTIC_EDIT_DEBOUNCE_MS)
      : undefined
    if (!promptTimer) startActive()

    const siblingTimer = isEmpty(otherPaths)
      ? undefined
      : setTimeout(() => {
          void (activeCheck ? activeCheck.then(() => request(otherPaths)) : request(otherPaths))
        }, SIBLING_DIAGNOSTIC_DEBOUNCE_MS)

    return () => {
      disposed = true
      if (promptTimer) clearTimeout(promptTimer)
      if (siblingTimer) clearTimeout(siblingTimer)
    }
  }, [
    contextRef,
    diagnosticContentKey,
    externalRevision,
    hostRuntime,
    messageLatest,
    projectRoot,
    selectedFilePath,
    tLatest,
  ])

  // 标签焦点只决定检查顺序，文件集合和磁盘版本才决定是否重新检查。
  const projectAnchorKey = useMemo(
    () =>
      openTabs
        .map((tab) => tab.path)
        .filter((path) => usesWorkbenchTypeScriptLanguageService(path))
        .sort()
        .join('\n'),
    [openTabs]
  )
  const projectPassRef = useRef({
    root: null as Nullable<string>,
    revision: 0,
    anchors: [] as string[],
    completion: null as Nullable<Promise<void>>,
  })

  // 整项目检查：像 `tsc --noEmit` 一样把项目里没打开的文件也查一遍，问题面板才看得到它们。在 worker 里分批查，
  // 新一轮等待上一轮已发请求收束后再开始，不并发；只在打开的 TS 文件、项目或磁盘内容变了时才查，
  // 打字不触发（打开的文件由上面的实时诊断负责）。
  useEffect(() => {
    const pass = projectPassRef.current
    const root = contextRef.current.projectRoot
    const anchors = projectAnchorKey ? projectAnchorKey.split('\n') : []
    if (pass.root !== root) {
      pass.root = root
      pass.anchors = []
      setProjectDiagnosticsByPath(new Map())
    }
    if (pass.revision !== externalRevision) {
      pass.revision = externalRevision
      setProjectDiagnosticsByPath(new Map())
    }
    // 关掉所有 TypeScript 标签后仍按上次的锚点查，问题面板里已经发现的问题不因此消失。
    if (!isEmpty(anchors)) pass.anchors = anchors
    const anchorPaths = pass.anchors
    if (!root || isEmpty(anchorPaths)) return undefined

    let disposed = false
    const runPass = async (previous: Nullable<Promise<void>>): Promise<void> => {
      const checked = new Set<string>()
      let cursor: string | undefined
      try {
        // 按真实完成串行衔接；已失效的 effect 不再派发后续批次。
        await previous
        if (disposed || contextRef.current.projectRoot !== root) return
        const activePath = contextRef.current.selectedFilePath
        const orderedAnchors = [...anchorPaths].sort(
          (left, right) => Number(right === activePath) - Number(left === activePath)
        )
        do {
          const result = await getWorkbenchLanguageServiceProjectDiagnostics(
            {
              projectRoot: root,
              anchorPaths: orderedAnchors,
              cursor,
              openFiles: buildWorkbenchLanguageServiceOpenFiles(contextRef.current.openTabs),
            },
            hostRuntime
          )
          if (disposed || contextRef.current.projectRoot !== root) return
          if (!result.ok) {
            log.debug('project diagnostics pass failed', { root, error: result.error })
            return
          }
          for (const path of result.data.checkedPaths) checked.add(path)
          setProjectDiagnosticsByPath((current) =>
            applyWorkbenchProjectDiagnosticsBatch(current, result.data)
          )
          cursor = result.data.cursor ?? undefined
        } while (cursor)
        setProjectDiagnosticsByPath((current) =>
          retainWorkbenchProjectDiagnostics(current, checked)
        )
      } catch (error) {
        if (!disposed && contextRef.current.projectRoot === root)
          log.debug('project diagnostics pass failed', { root, error })
      }
    }

    const timer = setTimeout(() => {
      pass.completion = runPass(pass.completion)
    }, PROJECT_DIAGNOSTIC_DEBOUNCE_MS)
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [contextRef, externalRevision, hostRuntime, projectAnchorKey, projectRoot])

  const openLanguageServicePaths = useMemo(
    () =>
      new Set(
        openTabs.map((tab) => tab.path).filter((path) => usesWorkbenchBuiltinLanguageService(path))
      ),
    [openTabs]
  )
  const mergedDiagnosticsByPath = useMemo(
    () =>
      mergeWorkbenchDiagnosticsByPath({
        openDiagnosticsByPath: diagnosticsByPath,
        projectDiagnosticsByPath,
        openPaths: openLanguageServicePaths,
      }),
    [diagnosticsByPath, openLanguageServicePaths, projectDiagnosticsByPath]
  )

  return { diagnosticsByPath: mergedDiagnosticsByPath, diagnosticsPendingPaths }
}
