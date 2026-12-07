import { useEffect, useRef, useState } from 'react'

import { Log } from '@velaros-ai/velaros/core'

const log = Log.tag('workbench-history-search')
const SearchDelayMs = 180
const ReadBatchSize = 3

interface HistorySearchResult {
  query: string
  source: (id: string) => Promise<string>
  records: ReadonlyArray<{ id: string }>
  matches: ReadonlySet<string>
}

/** Keep only the ids that match. Read snapshot text in small batches after the search pauses. */
export function useWorkbenchHistorySearchIndex({
  records,
  loadContent,
  query,
}: {
  records: ReadonlyArray<{ id: string }>
  loadContent: (id: string) => Promise<string>
  query: string
}): { matches: ReadonlySet<string>; isIndexing: boolean } {
  const [result, setResult] = useState<HistorySearchResult | null>(null)
  const pending = useRef(Promise.resolve())
  const needle = query.toLowerCase()

  useEffect(() => {
    if (!needle || !records.length) return

    let active = true
    const timer = setTimeout(() => {
      pending.current = pending.current.then(async () => {
        const matches = new Set<string>()
        for (let start = 0; active && start < records.length; start += ReadBatchSize) {
          await Promise.all(
            records.slice(start, start + ReadBatchSize).map(async ({ id }) => {
              try {
                const content = await loadContent(id)
                if (active && content.toLowerCase().includes(needle)) matches.add(id)
              } catch (error) {
                if (active) log.debug('读取历史版本内容用于搜索失败', { id, error })
              }
            })
          )
        }
        if (active) setResult({ query: needle, source: loadContent, records, matches })
      })
    }, SearchDelayMs)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [loadContent, needle, records])

  const matches =
    result?.query === needle && result.source === loadContent && result.records === records
      ? result.matches
      : EmptyMatches
  return { matches, isIndexing: !!needle && records.length > 0 && matches === EmptyMatches }
}

const EmptyMatches: ReadonlySet<string> = new Set()
