import { type ReactElement, useEffect, useState } from 'react'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'

import { Button } from '@velaros-ai/ui/primitives/buttons/Button'
import { Text } from '@velaros-ai/ui/primitives/display/Text'

import type { WorkbenchPythonFeatureState } from '@shared/workbenchSettingsWindow'

import { SettingRow } from './WorkbenchSettingsParts'

export function WorkbenchPythonFeatureSettings(): ReactElement {
  const { t } = useWorkbenchI18n()
  const bridge = window.velarosWorkbenchSettingsWindow
  const [state, setState] = useState<WorkbenchPythonFeatureState>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let active = true
    void bridge.getPythonFeature().then(
      (result) => {
        if (!active) return
        if (result.ok) setState(result.value)
        else setFailed(true)
      },
      () => {
        if (active) setFailed(true)
      }
    )
    return () => {
      active = false
    }
  }, [bridge])

  async function update(): Promise<void> {
    if (!state || busy) return
    setBusy(true)
    setFailed(false)
    try {
      const result = await bridge.updatePythonFeature(state.version ? 'remove' : 'install')
      if (result.ok) setState(result.value)
      else setFailed(true)
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <SettingRow title="Python" description={t('workbench.settingsPythonFeatureDescription')}>
        <Button size="sm" variant="outline" disabled={!state || busy} onClick={() => void update()}>
          {state?.version
            ? t('workbench.settingsPythonFeatureRemove')
            : t('workbench.settingsPythonFeatureInstall')}
        </Button>
      </SettingRow>
      {failed && <Text role="alert">{t('workbench.settingsPythonFeatureError')}</Text>}
    </>
  )
}
