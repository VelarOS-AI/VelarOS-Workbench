import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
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

interface Confirmation {
  message: string
  resolve: (confirmed: boolean) => void
}

const ConfirmationContext = createContext<((message: string) => Promise<boolean>) | null>(null)

export function useWorkbenchConfirmation() {
  const confirm = useContext(ConfirmationContext)
  if (!confirm) throw new Error('Workbench confirmation requires a WorkbenchConfirmationProvider')
  return confirm
}

export function WorkbenchConfirmationProvider({ children }: { children: ReactNode }) {
  const { t } = useWorkbenchI18n()
  const current = useRef<Confirmation | null>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const confirm = useCallback((message: string): Promise<boolean> => {
    if (current.current) return Promise.resolve(false)
    const { promise, resolve } = Promise.withResolvers<boolean>()
    current.current = { message, resolve }
    setConfirmation(current.current)
    return promise
  }, [])

  useLayoutEffect(
    () => () => {
      current.current?.resolve(false)
      current.current = null
    },
    []
  )

  function settle(confirmed: boolean): void {
    const request = current.current
    if (!request) return
    current.current = null
    setConfirmation(null)
    request.resolve(confirmed)
  }

  return (
    <ConfirmationContext.Provider value={confirm}>
      {children}
      <Dialog open={!!confirmation} onOpenChange={(open) => !open && settle(false)}>
        <DialogContent
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            cancel.current?.focus()
          }}
        >
          <DialogHeader>
            <DialogTitle>VelarOS Workbench</DialogTitle>
            <DialogDescription style={{ whiteSpace: 'pre-line' }}>
              {confirmation?.message}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button ref={cancel} variant="ghost" onClick={() => settle(false)}>
              {t('common.cancel')}
            </Button>
            <Button onClick={() => settle(true)}>{t('workbench.confirmAction')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </ConfirmationContext.Provider>
  )
}
