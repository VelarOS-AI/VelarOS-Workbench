import { type ReactElement, useId, useState } from 'react'
import { PlusIcon, TrashIcon } from '@phosphor-icons/react'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'

import { Button } from '@velaros-ai/ui/primitives/buttons/Button'
import { IconButton } from '@velaros-ai/ui/primitives/buttons/IconButton'
import { Label } from '@velaros-ai/ui/primitives/display/Label'
import { Text } from '@velaros-ai/ui/primitives/display/Text'
import { Input } from '@velaros-ai/ui/primitives/forms/Input'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@velaros-ai/ui/primitives/overlays/Dialog'

import {
  normalizeWorkbenchToolchainDirectory,
  readWorkbenchRuntimeSelection,
  readWorkbenchToolchains,
  type WorkbenchToolchain,
  WorkbenchPackageManagers,
  WorkbenchToolchainLimit,
} from '@shared/workbenchToolchains'

import styles from '../styles/WorkbenchRunConfigurationsDialog.module.css'

export function WorkbenchToolchainsDialog({
  toolchains,
  initialDirectory,
  onOpenChange,
  onSave,
}: {
  toolchains: readonly WorkbenchToolchain[]
  initialDirectory: string
  onOpenChange: (open: boolean) => void
  onSave: (toolchains: WorkbenchToolchain[]) => boolean
}): ReactElement {
  const { t } = useWorkbenchI18n()
  const groupId = useId()
  const [drafts, setDrafts] = useState(() => {
    const existing = toolchains.map((toolchain) => ({ id: crypto.randomUUID(), ...toolchain }))
    if (!existing.some((draft) => draft.directory === initialDirectory)) {
      if (existing.length < WorkbenchToolchainLimit)
        existing.unshift({ id: crypto.randomUUID(), directory: initialDirectory })
    }
    return existing
  })
  const [showIssues, setShowIssues] = useState(false)
  const seen = new Set<string>()
  const issueIds = new Set<string>()
  for (const draft of drafts) {
    const directory = normalizeWorkbenchToolchainDirectory(draft.directory)
    if (
      directory === null ||
      seen.has(directory) ||
      !readWorkbenchRuntimeSelection({
        node: draft.node?.trim() || undefined,
        python: draft.python?.trim() || undefined,
      })
    ) {
      issueIds.add(draft.id)
    }
    if (directory !== null) seen.add(directory)
  }

  function update(id: string, patch: Partial<WorkbenchToolchain>): void {
    setDrafts((current) =>
      current.map((draft) => (draft.id === id ? { ...draft, ...patch } : draft))
    )
  }

  function save(): void {
    if (issueIds.size) {
      setShowIssues(true)
      return
    }
    const next = readWorkbenchToolchains(
      drafts.map(({ id: _id, node, python, ...draft }) => ({
        ...draft,
        node: node?.trim() || undefined,
        python: python?.trim() || undefined,
      }))
    )
    if (onSave(next)) onOpenChange(false)
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined} className={styles.dialog}>
        <DialogHeader>
          <DialogTitle>{t('workbench.runToolchains')}</DialogTitle>
        </DialogHeader>
        <div className={styles.form}>
          {drafts.map((draft) => {
            const rowId = `${groupId}-${draft.id}`
            const automatic = draft.directory.trim()
              ? t('workbench.runToolchainInherit')
              : t('workbench.runToolchainAuto')
            return (
              <div className={styles.toolchain} key={draft.id}>
                <div className={styles.toolchainFolder}>
                  <div className={styles.field}>
                    <Label htmlFor={`${rowId}-directory`}>
                      {t('workbench.runToolchainDirectory')}
                    </Label>
                    <Input
                      id={`${rowId}-directory`}
                      placeholder={t('workbench.runConfigurationCwdPlaceholder')}
                      value={draft.directory}
                      size="sm"
                      spellCheck={false}
                      aria-invalid={showIssues && issueIds.has(draft.id)}
                      onChange={(event) => update(draft.id, { directory: event.target.value })}
                    />
                  </div>
                  <IconButton
                    size="icon-sm"
                    label={t('workbench.runToolchainDelete')}
                    onClick={() =>
                      setDrafts((current) => current.filter(({ id }) => id !== draft.id))
                    }
                  >
                    <TrashIcon size={14} />
                  </IconButton>
                </div>
                <div className={styles.field}>
                  <Label htmlFor={`${rowId}-node`}>Node.js</Label>
                  <Input
                    id={`${rowId}-node`}
                    placeholder={automatic}
                    value={draft.node ?? ''}
                    size="sm"
                    maxLength={4096}
                    spellCheck={false}
                    onChange={(event) => update(draft.id, { node: event.target.value })}
                  />
                </div>
                <div className={styles.field}>
                  <Label htmlFor={`${rowId}-python`}>Python</Label>
                  <Input
                    id={`${rowId}-python`}
                    placeholder={automatic}
                    value={draft.python ?? ''}
                    size="sm"
                    maxLength={4096}
                    spellCheck={false}
                    onChange={(event) => update(draft.id, { python: event.target.value })}
                  />
                </div>
                <div className={styles.field}>
                  <Label htmlFor={`${rowId}-manager`}>
                    {t('workbench.runToolchainPackageManager')}
                  </Label>
                  <select
                    id={`${rowId}-manager`}
                    className={styles.toolchainSelect}
                    value={draft.packageManager ?? ''}
                    onChange={(event) =>
                      update(draft.id, {
                        packageManager: WorkbenchPackageManagers.find(
                          (manager) => manager === event.target.value
                        ),
                      })
                    }
                  >
                    <option value="">{automatic}</option>
                    {WorkbenchPackageManagers.map((manager) => (
                      <option key={manager} value={manager}>
                        {manager}
                      </option>
                    ))}
                  </select>
                </div>
                {showIssues && issueIds.has(draft.id) && (
                  <Text className={styles.issue} tone="caption">
                    {t('workbench.runToolchainInvalid')}
                  </Text>
                )}
              </div>
            )
          })}
        </div>
        <DialogFooter>
          <Button
            variant="ghost"
            disabled={drafts.length >= WorkbenchToolchainLimit}
            onClick={() =>
              setDrafts((current) => [...current, { id: crypto.randomUUID(), directory: '' }])
            }
          >
            <PlusIcon size={14} />
            {t('workbench.runToolchainAdd')}
          </Button>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button onClick={save}>{t('workbench.runConfigureSave')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
