import { type ReactElement, useMemo } from 'react'

import {
  ChatTaskUsagePopover,
  type ChatTaskUsageTotals,
  summarizeChatCacheRates,
} from '@velaros-ai/ui/conversation'

import { useWorkbenchI18n } from '../../i18n/WorkbenchLocalizationProvider'
import {
  type StandaloneUsageTelemetry,
  summarizeStandaloneUsage,
} from '../standaloneUsageTelemetry'

function totals(entries: readonly StandaloneUsageTelemetry[]): ChatTaskUsageTotals {
  const value = summarizeStandaloneUsage(entries)
  return {
    requests: value.requests,
    inputTokens: value.input,
    outputTokens: value.output,
    cacheReadTokens: value.cacheRead,
    incompleteRequests: value.missing,
    cacheMissingRequests: value.cacheMissing,
    cacheKnownRequests: value.cacheKnownRequests,
    cacheKnownInputTokens: value.cacheKnownInputTokens,
    cacheKnownReadTokens: value.cacheKnownReadTokens,
  }
}

export function WorkbenchUsageSummary({
  entries,
  startedAt,
  lastCompactionAt,
}: {
  entries: readonly StandaloneUsageTelemetry[]
  startedAt: number | null
  lastCompactionAt?: number
}): ReactElement {
  const { locale } = useWorkbenchI18n()
  const zh = locale === 'zh-CN'
  const cacheRates = useMemo(
    () => summarizeChatCacheRates(entries, lastCompactionAt, startedAt),
    [entries, lastCompactionAt, startedAt]
  )
  const summary = useMemo(() => {
    const current = entries.filter(
      (entry) =>
        (startedAt === null || entry.timestamp >= startedAt) &&
        entry.scope !== 'auxiliary' &&
        !entry.requestId?.startsWith('context:')
    )
    return totals(current)
  }, [entries, startedAt])
  return (
    <ChatTaskUsagePopover
      locale={locale}
      total={summary}
      cacheRates={cacheRates}
      labels={{
        title: zh ? '本次任务用量' : 'Task usage',
        requests: zh ? '请求数' : 'Requests',
        input: zh ? '输入' : 'Input',
        output: zh ? '输出' : 'Output',
        cache: zh ? '缓存命中' : 'Cache hit',
        cacheKnown: zh ? '缓存·已知' : 'Cache · known',
        coverage: zh ? '数据覆盖' : 'Coverage',
      }}
    />
  )
}
