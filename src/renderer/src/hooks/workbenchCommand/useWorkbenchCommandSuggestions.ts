import { useEffect, useRef, useState } from 'react'
import type { Dispatch, MutableRefObject, SetStateAction } from 'react'

import { Log } from '@velaros-ai/velaros/core'

import { type WorkbenchDirectoryEntry } from '@shared/contracts/workbench'
import { isWorkbenchProjectManifest } from '@shared/workbenchProjectManifests'
import { WorkbenchWatchWholeRootPath } from '@shared/workbenchWatch'

import { useWorkbenchHostRuntime } from '../../host/WorkbenchHostProvider'
import { useWorkbenchI18n } from '../../i18n/WorkbenchLocalizationProvider'
import {
  buildPackageScriptCommandSuggestions,
  inferPackageManagerCommand,
  type WorkbenchCommandSuggestion,
} from '../../models/commands/workbenchCommandSuggestions'
import { buildWorkbenchProjectToolSuggestions } from '../../models/commands/workbenchProjectToolSuggestions'
import { inferWorkbenchPackageManagerForPackageJsonPath } from '../../models/commands/workbenchPackageScriptCommand'
import type { WorkbenchProject } from '../../models/project/workbenchProjects'
import { useMemoizedFn } from '../../support/genericHooks'
import { useWorkspaceFilesChangedRefresh } from '../../support/useWorkspaceFilesChangedRefresh'

const log = Log.tag('workbench-command-suggestions')

interface UseWorkbenchCommandSuggestionsOptions {
  activeProject: Nullable<WorkbenchProject>
  rootEntries: WorkbenchDirectoryEntry[]
  directories: ReadonlyMap<string, readonly WorkbenchDirectoryEntry[]>
  rootEntrySignature: string
  activeProjectRef: MutableRefObject<Nullable<WorkbenchProject>>
  setCommandSuggestions: Dispatch<SetStateAction<WorkbenchCommandSuggestion[]>>
  setCommandInput: Dispatch<SetStateAction<string>>
}

export function useWorkbenchCommandSuggestions({
  activeProject,
  rootEntries,
  directories,
  rootEntrySignature,
  activeProjectRef,
  setCommandSuggestions,
  setCommandInput,
}: UseWorkbenchCommandSuggestionsOptions): () => void {
  const hostRuntime = useWorkbenchHostRuntime()
  const { t } = useWorkbenchI18n()
  const discovered = useRef<{
    projectId: string
    packages: WorkbenchCommandSuggestion[]
    tools: WorkbenchCommandSuggestion[]
  } | null>(null)
  const manifestScan = useRef<{
    projectId: string
    entries: Promise<WorkbenchDirectoryEntry[]>
    folders: Set<string>
  } | null>(null)
  const [revision, setRevision] = useState(0)
  const refreshSuggestions = useMemoizedFn((): void => {
    manifestScan.current = null
    setRevision((value) => value + 1)
  })
  useWorkspaceFilesChangedRefresh({
    rootPath: activeProject?.rootPath,
    enabled: Boolean(window.velarosWorkbenchWatch),
    onChanged: ({ paths }) => {
      const folders = manifestScan.current?.folders
      if (
        paths.some(
          (path) =>
            path === WorkbenchWatchWholeRootPath ||
            folders?.has(path) ||
            isWorkbenchProjectManifest(path.slice(path.lastIndexOf('/') + 1))
        )
      )
        refreshSuggestions()
    },
  })
  useEffect(() => {
    let permitted = true
    async function loadCommandSuggestions(): Promise<void> {
      if (!activeProject) {
        discovered.current = null
        manifestScan.current = null
        setCommandSuggestions((current) => (current.length === 0 ? current : []))
        return
      }

      const { id: owningProjectId, rootPath } = activeProject
      const ownsProject = (): boolean =>
        permitted && activeProjectRef.current?.id === owningProjectId
      if (discovered.current?.projectId !== owningProjectId)
        discovered.current = { projectId: owningProjectId, packages: [], tools: [] }
      const snapshot = discovered.current
      const discoverProjectManifests = (): Promise<WorkbenchDirectoryEntry[]> => {
        if (manifestScan.current?.projectId === owningProjectId) return manifestScan.current.entries
        const folders = new Set<string>()
        const entries = hostRuntime.kernel.project
          .searchWorkbenchEntries({
            projectRoot: rootPath,
            query: '',
            projectManifests: true,
            limit: 128,
            maxDepth: 12,
          })
          .then((result) => {
            if (!result.ok) return []
            for (const { path } of result.data.entries) {
              for (
                let slash = path.lastIndexOf('/');
                slash > 0;
                slash = path.lastIndexOf('/', slash - 1)
              )
                folders.add(path.slice(0, slash))
            }
            return result.data.entries
          })
          .catch(() => [])
        manifestScan.current = { projectId: owningProjectId, entries, folders }
        return entries
      }
      const publishTools = (suggestions: WorkbenchCommandSuggestion[]): void => {
        if (!ownsProject()) return
        snapshot.tools = suggestions
        setCommandSuggestions([...snapshot.packages, ...snapshot.tools])
      }
      async function readManifest(path: string): Promise<string | null> {
        if (!ownsProject()) return null
        const result = await hostRuntime.kernel.project.readWorkbenchFile({
          projectRoot: rootPath,
          path,
          maxChars: 100_000,
        })
        return result.ok ? result.data.content : null
      }
      async function loadPackageSuggestions(): Promise<void> {
        const files = [
          ...rootEntries,
          ...Array.from(directories.values()).flat(),
          ...(await discoverProjectManifests()),
        ].filter((entry) => entry.type === 'file' && !entry.symlink)
        const paths = new Set(
          files.filter(({ name }) => name === 'package.json').map(({ path }) => path)
        )
        const manifests = new Map<string, string>()
        await Promise.all(
          [...paths].map(async (path) => {
            const content = await readManifest(path)
            if (content !== null) manifests.set(path, content)
          })
        )
        if (!ownsProject()) return
        const fallback = inferPackageManagerCommand(rootEntries)
        snapshot.packages = [...paths].flatMap((path) => {
          const content = manifests.get(path)
          if (content === undefined) return []
          const packageManager = inferWorkbenchPackageManagerForPackageJsonPath(
            path,
            files,
            fallback,
            manifests
          )
          return buildPackageScriptCommandSuggestions(content, packageManager, undefined, path)
        })
        setCommandSuggestions([...snapshot.packages, ...snapshot.tools])
        const rootCommand = snapshot.packages.find(({ source }) => source === 'package.json')
        setCommandInput((current) => current || rootCommand?.command || '')
      }

      try {
        await Promise.all([
          loadPackageSuggestions(),
          buildWorkbenchProjectToolSuggestions(
            [...rootEntries, ...Array.from(directories.values()).flat()],
            readManifest,
            (kind, name) => {
              const messages = {
                build: 'workbench.projectToolBuild',
                check: 'workbench.projectToolCheck',
                lint: 'workbench.projectToolCheck',
                configure: 'workbench.projectToolConfigure',
                dev: 'workbench.projectToolStart',
                test: 'workbench.projectToolTest',
              } as const
              return kind === 'task' ? name : t(messages[kind], { name })
            },
            publishTools,
            async (path) => {
              if (!ownsProject()) return []
              const result = await hostRuntime.kernel.project.listWorkbenchDirectory({
                projectRoot: rootPath,
                path,
                limit: 200,
              })
              return result.ok ? result.data.entries : []
            },
            discoverProjectManifests
          ).then(publishTools),
        ])
      } catch (error) {
        if (!ownsProject()) return
        log.debug('读取项目命令建议失败', {
          projectId: owningProjectId,
          rootPath: activeProject.rootPath,
          error: String(error),
        })
      }
    }

    void loadCommandSuggestions()
    return () => {
      permitted = false
    }
  }, [
    activeProject?.id,
    activeProject?.rootPath,
    activeProjectRef,
    directories,
    hostRuntime,
    revision,
    rootEntrySignature,
    setCommandInput,
    setCommandSuggestions,
    t,
  ])
  return refreshSuggestions
}
