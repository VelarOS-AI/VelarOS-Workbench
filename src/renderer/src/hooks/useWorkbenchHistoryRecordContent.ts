import { useEffect, useRef, useState } from 'react'

import { AppError } from '@velaros-ai/velaros/core/error'

export interface WorkbenchHistoryRecordContent<T> {
  content: Nullable<T>
  isLoading: boolean
  error: Nullable<string>
}

/** 读取当前选中历史记录（本地快照 / git 提交）的文件内容。 */
export function useWorkbenchHistoryRecordContent<T>({
  loadContent,
  selectedId,
}: {
  loadContent: (id: string) => Promise<T>
  selectedId: Nullable<string>
}): WorkbenchHistoryRecordContent<T> {
  const [loaded, setLoaded] = useState<{
    id: string
    source: typeof loadContent
    content: Nullable<T>
    error: Nullable<string>
  } | null>(null)
  const generationRef = useRef(0)

  useEffect(() => {
    const generation = ++generationRef.current
    if (!selectedId) return

    void (async () => {
      try {
        const next = await loadContent(selectedId)
        if (generation !== generationRef.current) return
        setLoaded({ id: selectedId, source: loadContent, content: next, error: null })
      } catch (loadError) {
        if (generation !== generationRef.current) return
        setLoaded({
          id: selectedId,
          source: loadContent,
          content: null,
          error: AppError.getMessage(loadError),
        })
      }
    })()

    return () => {
      generationRef.current += 1
    }
  }, [loadContent, selectedId])

  if (loaded && loaded.id === selectedId && loaded.source === loadContent) {
    return { content: loaded.content, error: loaded.error, isLoading: false }
  }
  return { content: null, error: null, isLoading: !!selectedId }
}
