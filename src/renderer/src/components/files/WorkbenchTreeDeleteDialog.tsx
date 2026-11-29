import { type ReactElement, useRef } from 'react'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'

import { Button } from '@velaros-ai/ui/primitives/buttons/Button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@velaros-ai/ui/primitives/overlays/Dialog'

interface WorkbenchTreeDeleteDialogProps {
  message: Nullable<string>
  onResolve: (confirmed: boolean) => void
}

export function WorkbenchTreeDeleteDialog({
  message,
  onResolve,
}: WorkbenchTreeDeleteDialogProps): ReactElement {
  const { t } = useWorkbenchI18n()
  const cancelRef = useRef<HTMLButtonElement>(null)

  return (
    <Dialog
      open={message !== null}
      onOpenChange={(open) => {
        if (!open) onResolve(false)
      }}
    >
      <DialogContent
        onOpenAutoFocus={(event) => {
          if (!cancelRef.current) return
          event.preventDefault()
          cancelRef.current.focus()
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('workbench.deleteConfirmationTitle')}</DialogTitle>
          <DialogDescription>{message}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button ref={cancelRef} variant="ghost" onClick={() => onResolve(false)}>
            {t('common.cancel')}
          </Button>
          <Button variant="destructive" onClick={() => onResolve(true)}>
            {t('workbench.deleteEntry')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
