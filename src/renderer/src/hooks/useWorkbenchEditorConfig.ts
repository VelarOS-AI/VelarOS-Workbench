import { useEffect, useState } from 'react'

import { Log } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { Result } from '@velaros-ai/velaros/core/result'

import type { WorkbenchHostRuntime } from '../host/WorkbenchHost'
import { useWorkbenchHostRuntime } from '../host/WorkbenchHostProvider'
import {
  listWorkbenchEditorConfigPaths,
  parseWorkbenchEditorConfig,
  resolveWorkbenchEditorConfig,
  type WorkbenchEditorConfigFile,
  type WorkbenchEditorConfigLocation,
  type WorkbenchEditorConfigProperties,
} from '../models/editor/workbenchEditorConfig'
import type { WorkbenchOpenEditorTab } from '../types/workbenchTypes'

/** `.editorconfig` 一般只有几行；再大的只读前面这些。 */
const MaxEditorConfigChars = 64 * 1024
const log = Log.tag('workbench-editor-config')

interface EditorConfigCache {
  projectRoot: string
  revision: number
  files: Map<string, Promise<Nullable<WorkbenchEditorConfigFile>>>
}

interface EditorConfigState {
  projectRoot: string
  path: string
  properties: WorkbenchEditorConfigProperties
}

const caches = new WeakMap<WorkbenchHostRuntime, EditorConfigCache>()

export async function loadWorkbenchEditorConfig(
  host: WorkbenchHostRuntime,
  projectRoot: string,
  path: string,
  revision: number,
  getOpenConfig: (path: string) => WorkbenchOpenEditorTab | undefined
): Promise<Nullable<WorkbenchEditorConfigProperties>> {
  let cache = caches.get(host)
  if (cache?.projectRoot !== projectRoot || cache.revision !== revision) {
    cache = { projectRoot, revision, files: new Map() }
    caches.set(host, cache)
  }
  const { files } = cache
  const read = (configPath: string): Promise<Nullable<WorkbenchEditorConfigFile>> => {
    const open = getOpenConfig(configPath)
    if (open) {
      files.delete(configPath)
      return Promise.resolve(open.file.truncated ? null : parseWorkbenchEditorConfig(open.content))
    }
    let file = files.get(configPath)
    if (!file) {
      file = host.kernel.project
        .readWorkbenchFile({ projectRoot, path: configPath, maxChars: MaxEditorConfigChars })
        .then((result) => {
          const snapshot = Result.unwrap(result)
          return snapshot.truncated ? null : parseWorkbenchEditorConfig(snapshot.content)
        })
        .catch((error: unknown) => {
          const appError = AppError.from(error)
          if (appError.code === 'NOT_FOUND') return null

          if (files.get(configPath) === file) files.delete(configPath)
          throw appError
        })
      files.set(configPath, file)
    }
    return file
  }

  try {
    const locations: WorkbenchEditorConfigLocation[] = []
    for (const configPath of listWorkbenchEditorConfigPaths(path)) {
      const file = await read(configPath)
      if (!file) continue
      locations.push({
        directory: configPath.slice(0, Math.max(0, configPath.lastIndexOf('/'))),
        file,
      })
      if (file.root) break
    }
    return resolveWorkbenchEditorConfig(locations, path)
  } catch (error) {
    const appError = AppError.from(error)
    log.warn('读取 .editorconfig 失败', { projectRoot, path, code: appError.code, error: appError })
    return null
  }
}

/**
 * 当前文件生效的 `.editorconfig` 设置：从文件所在目录一路往上读到项目根，遇到 `root = true` 为止。
 *
 * 打开着的 `.editorconfig` 直接用编辑器里的正文（改了没存也生效）；其余从磁盘读，同一个 `revision`（工作区在编辑器
 * 之外的改动次数）内缓存正文与真实缺失；读取失败不缓存，后续自然请求可以重试。
 * 还没读回来，或者读的不是这个文件时为 null。
 */
export function useWorkbenchEditorConfig({
  projectRoot,
  path,
  openTabs,
  revision,
}: {
  projectRoot: string
  path: Nullable<string>
  openTabs: readonly WorkbenchOpenEditorTab[]
  revision: number
}): Nullable<WorkbenchEditorConfigProperties> {
  const hostRuntime = useWorkbenchHostRuntime()
  const [state, setState] = useState<Nullable<EditorConfigState>>(null)
  const openConfigs = openTabs.filter((tab) => isEditorConfigPath(tab.path))
  const openConfigKey = openConfigs.map((tab) => `${tab.path}\0${tab.content}`).join('\0\0')

  useEffect(() => {
    if (!path) return undefined

    let cancelled = false
    void loadWorkbenchEditorConfig(hostRuntime, projectRoot, path, revision, (configPath) =>
      openConfigs.find((tab) => tab.path === configPath)
    ).then((properties) => {
      if (cancelled) return
      setState(properties ? { projectRoot, path, properties } : null)
    })
    return () => {
      cancelled = true
    }
    // openConfigs 的内容已经体现在 openConfigKey 里。
  }, [hostRuntime, openConfigKey, path, projectRoot, revision])

  return state && state.projectRoot === projectRoot && state.path === path ? state.properties : null
}

function isEditorConfigPath(path: string): boolean {
  return path === '.editorconfig' || path.endsWith('/.editorconfig')
}
