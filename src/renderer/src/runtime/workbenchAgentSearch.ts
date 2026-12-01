import { Result } from '@velaros-ai/velaros/core/result'

import {
  agentError,
  type AgentSearchMatch,
  type WorkbenchAgentActions,
  WorkbenchAgentFailure,
} from '@shared/workbenchAgent'
import {
  compileWorkbenchSearchPathFilter,
  isWorkbenchSearchPathIncluded,
} from '@shared/workbenchSearchGlob'
import {
  buildWorkbenchTextSearchPreview,
  compileWorkbenchTextSearch,
  scanWorkbenchTextSearch,
} from '@shared/workbenchTextSearch'

import { workbenchHost } from '../host/WorkbenchHost'
import type { WorkbenchOpenEditorTab } from '../types/workbenchTypes'

type SearchInput = ReturnType<(typeof WorkbenchAgentActions)['search.start']['input']['parse']>

export interface WorkbenchAgentQuickOpenSearch {
  query: string
  kind: SearchInput['kind']
  matches: AgentSearchMatch[]
  searching: boolean
}

const ResultLimit = 200

export async function searchWorkbenchForAgent(
  projectRoot: string,
  input: SearchInput,
  tabs: readonly WorkbenchOpenEditorTab[],
  searchId: string,
  signal: AbortSignal
): Promise<{ matches: AgentSearchMatch[]; truncated: boolean }> {
  const { query } = input
  const include = input.include?.join(',') ?? ''
  const exclude = input.exclude?.join(',') ?? ''
  const project = workbenchHost.kernel.project
  if (input.kind === 'files') {
    const result = Result.unwrap(
      await project.searchWorkbenchEntries({ projectRoot, query, limit: ResultLimit })
    )
    signal.throwIfAborted()
    const filter = compileWorkbenchSearchPathFilter(include, exclude)
    return {
      matches: result.entries
        .filter(({ type, path }) => type === 'file' && isWorkbenchSearchPathIncluded(filter, path))
        .map(({ path }) => ({ path })),
      truncated: result.truncated,
    }
  }
  const options = {
    query,
    matchCase: input.caseSensitive ?? false,
    regex: input.regex ?? false,
    wholeWord: false,
  }
  const compiled = compileWorkbenchTextSearch(options)
  if (compiled.status !== 'ready')
    throw new WorkbenchAgentFailure(agentError('INVALID_ARGUMENT', 'Invalid text search pattern.'))
  const openTabs = tabs.filter(({ file }) => !file.truncated && !file.imagePreview)
  const matches: AgentSearchMatch[] = []
  const openPaths = new Set<string>()
  const append = (file: {
    path: string
    matches: Array<{ line: number; column: number; excerpt: string }>
  }): void => {
    for (const { line, column, excerpt } of file.matches) {
      if (matches.length >= ResultLimit) break
      matches.push({ path: file.path, line, column, preview: excerpt })
    }
  }
  const take = (batch: {
    files: Array<Parameters<typeof append>[0]>
    openPathsInScope: string[]
  }): void => {
    for (const file of batch.files) append(file)
    for (const path of batch.openPathsInScope) openPaths.add(path)
  }
  const unsubscribe = project.onWorkbenchContentSearchProgress((batch) => {
    if (batch.searchId === searchId) take(batch)
  })
  const cancel = (): void => {
    void project.cancelWorkbenchContentSearch({ searchId })
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const result = Result.unwrap(
      await project.searchWorkbenchContent({
        projectRoot,
        ...options,
        include,
        exclude,
        searchId,
        openPaths: openTabs.map(({ path }) => path),
        limit: ResultLimit,
      })
    )
    signal.throwIfAborted()
    take(result)
    let truncated = result.truncated
    for (const tab of openTabs) {
      if (!openPaths.has(tab.path)) continue
      if (matches.length >= ResultLimit) {
        truncated = true
        break
      }
      scanWorkbenchTextSearch(tab.content, compiled.matcher, (hit) => {
        if (matches.length >= ResultLimit) {
          truncated = true
          return false
        }
        const { line, column } = hit
        matches.push({
          path: tab.path,
          line,
          column,
          preview: buildWorkbenchTextSearchPreview(tab.content, hit).text,
        })
      })
    }
    return { matches, truncated }
  } finally {
    unsubscribe()
    signal.removeEventListener('abort', cancel)
  }
}
