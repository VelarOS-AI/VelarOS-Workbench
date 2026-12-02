import {
  ArrowCounterClockwiseIcon,
  DownloadSimpleIcon,
  PauseIcon,
  PlayIcon,
} from '@phosphor-icons/react'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'
import { type ReactElement, useState } from 'react'

import { Button } from '@velaros-ai/ui/primitives/buttons/Button'

import type { WorkbenchUpdateChannel, WorkbenchUpdateState } from '@shared/workbenchUpdate'

import styles from '../../styles/WorkbenchSettingsUpdateAction.module.css'

export function WorkbenchSettingsUpdateAction({
  state,
  onError,
}: {
  state: WorkbenchUpdateState
  onError: (error: unknown) => void
}): ReactElement {
  const { t } = useWorkbenchI18n()
  const [manualCheck, setManualCheck] = useState<
    { phase: 'checking' } | { phase: 'current'; channel: WorkbenchUpdateChannel } | null
  >(null)
  const run = (operation: Promise<unknown>): void => {
    void operation.catch(onError)
  }
  const checkForUpdates = (): void => {
    setManualCheck({ phase: 'checking' })
    void window.velarosWorkbenchUpdate
      .check()
      .then((result) => {
        // An unpackaged app returns its existing idle state without checking.
        setManualCheck(
          result.phase === 'idle' && result.revision > state.revision
            ? { phase: 'current', channel: result.channel }
            : null
        )
      })
      .catch((error: unknown) => {
        setManualCheck(null)
        onError(error)
      })
  }
  const phase = state.phase
  const checking = phase === 'checking' || manualCheck?.phase === 'checking'
  const upToDate =
    phase === 'idle' && manualCheck?.phase === 'current' && manualCheck.channel === state.channel
  const percent = Math.round(Math.max(0, Math.min(100, state.percent ?? 0)))
  const preparing = phase === 'verifying' || phase === 'preparing'
  const active = preparing || phase === 'downloading' || phase === 'retrying' || phase === 'paused'
  let label = `${percent}%`
  if (phase === 'paused') label = `${t('workbench.updateResume')} · ${percent}%`
  else if (phase === 'verifying') label = `${t('workbench.updateVerifyingShort')} · ${percent}%`
  else if (phase === 'preparing')
    label = `${t(state.preparationStep === 'checking-files' ? 'workbench.updateCheckingFilesShort' : 'workbench.updateExtractingShort')} · ${percent}%`
  else if (phase === 'retrying')
    label = t('workbench.updateRetrying', { attempt: state.retryAttempt ?? 1 })
  return (
    <div className={styles.host}>
      {active ? (
        <button
          type="button"
          className={styles.progress}
          disabled={preparing}
          aria-label={
            preparing
              ? label
              : phase === 'paused'
                ? t('workbench.updateResume')
                : t('workbench.updatePause')
          }
          onClick={() =>
            run(
              phase === 'paused'
                ? window.velarosWorkbenchUpdate.resume()
                : window.velarosWorkbenchUpdate.pause()
            )
          }
        >
          <span className={styles.fill} style={{ width: `${percent}%` }} aria-hidden="true" />
          <span className={styles.label} aria-live="polite">
            {!preparing &&
              (phase === 'paused' ? (
                <PlayIcon size={13} weight="fill" />
              ) : (
                <PauseIcon size={13} weight="fill" />
              ))}
            {label}
          </span>
        </button>
      ) : upToDate ? (
        <span className={styles.current} role="status">
          {t('workbench.settingsUpdateIdle')}
        </span>
      ) : (
        <Button
          size="sm"
          variant={phase === 'downloaded' ? 'default' : 'outline'}
          disabled={checking}
          onClick={() => {
            if (phase === 'downloaded') run(window.velarosWorkbenchUpdate.restart())
            else if (phase === 'available') run(window.velarosWorkbenchUpdate.download())
            else checkForUpdates()
          }}
        >
          {phase === 'available' ? (
            <DownloadSimpleIcon size={14} />
          ) : (
            phase !== 'downloaded' && <ArrowCounterClockwiseIcon size={14} />
          )}
          {t(
            phase === 'downloaded'
              ? 'workbench.settingsRestartToUpdate'
              : phase === 'available'
                ? 'workbench.settingsDownloadUpdate'
                : checking
                  ? 'workbench.settingsCheckingForUpdates'
                  : 'workbench.settingsCheckForUpdates'
          )}
        </Button>
      )}
      {phase === 'error' && (
        <span className={styles.error} role="alert">
          {state.error}
        </span>
      )}
    </div>
  )
}
