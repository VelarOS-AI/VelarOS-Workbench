import { useLayoutEffect, useRef } from 'react'
import { WorkbenchFileTypeIcon } from '@renderer/components/files/WorkbenchFileTypeIcon'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'
import styles from '@renderer/styles/workbenchPageStyles'

import type { UseComposerMentionMenuReturn } from '@velaros-ai/ui/conversation/composer'

export function WorkbenchChatFileMentionMenu({ menu }: { menu: UseComposerMentionMenuReturn }) {
  const { t } = useWorkbenchI18n()
  const activeRow = useRef<HTMLDivElement>(null)
  const activeIndex = Math.min(menu.highlightedIndex, menu.items.length - 1)
  useLayoutEffect(() => {
    activeRow.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [menu.items, activeIndex, menu.open])

  if (!menu.open) return null
  const items = menu.items.map((option) => ({
    ...option,
    name: option.body.split(/[\\/]/u).at(-1) || option.label,
  }))
  const counts = new Map<string, number>()
  for (const { name } of items) counts.set(name, (counts.get(name) ?? 0) + 1)
  const heading = t('workbench.chatFileReferencesHeader')

  return (
    <div className={styles.workbenchFileMentionMenu} role="listbox" aria-label={heading}>
      <div className={styles.workbenchFileMentionHeading}>{heading}</div>
      <div className={styles.workbenchFileMentionList}>
        {items.map(({ id, name, body: path }, index) => (
          <div
            key={id}
            ref={index === activeIndex ? activeRow : undefined}
            role="option"
            aria-selected={index === activeIndex}
            data-referenced={menu.selectedIdSet.has(id)}
            className={styles.workbenchFileMentionRow}
            onMouseMove={() => menu.setHighlightedIndex(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => menu.selectItem(id)}
          >
            <WorkbenchFileTypeIcon size={14} fileName={name} aria-hidden="true" />
            <span className={styles.workbenchFileMentionText}>
              <span>{name}</span>
              {counts.get(name)! > 1 && <small title={path}>{path}</small>}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}
