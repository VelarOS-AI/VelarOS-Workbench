import { type MouseEvent, type ReactElement } from 'react'

import styles from '../../styles/workbenchPageStyles'

interface HistoryTimelineItem {
  id: string
  title: string
  subtitle?: LooseOptional<string>
  meta?: LooseOptional<string>
  special?: boolean
  tooltip?: string
}

export function HistoryTimeline({
  items,
  selectedId,
  onSelect,
  onContextMenu,
}: {
  items: HistoryTimelineItem[]
  selectedId: Nullable<string>
  onSelect: (id: string) => void
  onContextMenu: (id: string, event: MouseEvent<HTMLButtonElement>) => void
}): ReactElement {
  return (
    <ol className={styles.historyTimeline}>
      {items.map((item) => {
        const active = selectedId === item.id
        return (
          <li key={item.id} className={styles.historyTimelineItem}>
            <button
              type="button"
              className={`${styles.gitGraphRow} ${styles.historyTimelineRow}`}
              title={[item.title, item.tooltip].filter(Boolean).join('\n')}
              data-active={active}
              aria-current={active ? 'true' : undefined}
              aria-haspopup="menu"
              onClick={() => onSelect(item.id)}
              onContextMenu={(event) => onContextMenu(item.id, event)}
            >
              <span className={styles.historyTimelineRail} aria-hidden>
                <span className={styles.historyTimelineDot} data-head={item.special || undefined} />
              </span>
              <span className={styles.gitGraphSubject}>{item.title}</span>
              {!!item.subtitle && (
                <span className={styles.gitGraphAuthor} title={item.subtitle}>
                  {item.subtitle}
                </span>
              )}
              {!!item.meta && (
                <span className={styles.gitGraphDate} title={item.meta}>
                  {item.meta}
                </span>
              )}
            </button>
          </li>
        )
      })}
    </ol>
  )
}
