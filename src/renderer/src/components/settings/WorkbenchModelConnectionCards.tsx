import { CaretRightIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react'
import { useState, type ReactElement, type ReactNode } from 'react'
import { IconButton } from '@velaros-ai/ui/primitives/buttons/IconButton'
import type { WorkbenchConnection } from '@renderer/runtime/standaloneWorkbenchModelCatalog'
import type { WorkbenchTranslateParams } from '@renderer/i18n/WorkbenchLocalizationProvider'
import styles from '@renderer/styles/WorkbenchModelConnectionCards.module.css'

interface Props {
  rows: WorkbenchConnection[]
  selected: string
  t: (key: string, params?: WorkbenchTranslateParams) => string
  disabled: boolean
  onSelect: (id: WorkbenchConnection['provider']) => void
  onAdd: () => void
  onRemove: (id: WorkbenchConnection['provider']) => void
  children: ReactNode
}

export function WorkbenchModelConnectionCards({
  rows,
  selected,
  t,
  disabled,
  onSelect,
  onAdd,
  onRemove,
  children,
}: Props): ReactElement {
  const [collapsed, setCollapsed] = useState<string | null>(null)
  const title = t('workbench.settingsModelConnections')
  return (
    <section aria-label={title} className={styles.connections}>
      <div className={styles.toolbar}>
        <span>{title}</span>
        <IconButton
          label={t('workbench.settingsModelAddConnection')}
          size="icon-sm"
          disabled={disabled}
          onClick={() => {
            setCollapsed(null)
            onAdd()
          }}
        >
          <PlusIcon size={16} />
        </IconButton>
      </div>
      {rows.map((row, index) => {
        const expanded = row.provider === selected && collapsed !== row.provider
        const label =
          row.displayName.trim() ||
          t('workbench.settingsModelNumberedConnection', { number: index + 1 })
        return (
          <div className={styles.group} key={row.provider}>
            <div className={styles.heading}>
              <button
                type="button"
                className={styles.summary}
                aria-expanded={expanded}
                disabled={disabled}
                onClick={() => {
                  setCollapsed(expanded ? row.provider : null)
                  if (row.provider !== selected) onSelect(row.provider)
                }}
              >
                <CaretRightIcon size={14} aria-hidden="true" />
                <span className={styles.name}>{label}</span>
                <span className={styles.address}>{row.baseURL}</span>
              </button>
              <IconButton
                size="icon-sm"
                label={`${t('workbench.settingsModelRemoveConnection')} · ${label}`}
                disabled={disabled}
                onClick={() => onRemove(row.provider)}
              >
                <TrashIcon size={15} />
              </IconButton>
            </div>
            {expanded && <div className={styles.fields}>{children}</div>}
          </div>
        )
      })}
    </section>
  )
}
