import { type ReactElement, useId, useRef, useState } from 'react'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'

import { Button } from '@velaros-ai/ui/primitives/buttons/Button'
import { Checkbox } from '@velaros-ai/ui/primitives/forms/Checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@velaros-ai/ui/primitives/overlays/Dialog'

import styles from '../../styles/workbenchPageStyles'

export function WorkbenchFileReferenceDialog({
  count,
  operation,
  onResolve,
}: {
  count: number
  operation: 'move' | 'delete'
  onResolve: (apply: boolean, remember?: boolean) => void
}): ReactElement {
  const { t } = useWorkbenchI18n()
  const [remember, setRemember] = useState(false)
  const rememberId = useId()
  const skipRef = useRef<HTMLButtonElement>(null)
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onResolve(false)
      }}
    >
      <DialogContent
        onOpenAutoFocus={(event) => {
          if (!skipRef.current) return
          event.preventDefault()
          skipRef.current.focus()
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('workbench.fileReferenceUpdateTitle')}</DialogTitle>
          <DialogDescription>
            {t(
              operation === 'move'
                ? 'workbench.fileReferenceMovePrompt'
                : 'workbench.fileReferenceDeletePrompt',
              { count }
            )}
          </DialogDescription>
        </DialogHeader>
        <div className={styles.fileReferenceRemember}>
          <Checkbox id={rememberId} size="sm" checked={remember} onCheckedChange={setRemember} />
          <label htmlFor={rememberId}>{t('workbench.fileReferenceRemember')}</label>
        </div>
        <DialogFooter>
          <Button ref={skipRef} variant="ghost" onClick={() => onResolve(false, remember)}>
            {t('workbench.fileReferenceSkip')}
          </Button>
          <Button onClick={() => onResolve(true, remember)}>
            {t('workbench.fileReferenceApply')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
