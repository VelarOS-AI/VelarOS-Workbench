import { type ReactElement, useEffect, useState } from 'react'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'

import { Switch } from '@velaros-ai/ui/primitives/forms/Switch'
import { Text } from '@velaros-ai/ui/primitives/display/Text'

import type { WorkbenchExecutionEnvironmentState } from '@shared/workbenchSettingsWindow'

import { SettingRow } from './WorkbenchSettingsParts'

export function WorkbenchExecutionEnvironmentSettings(): ReactElement {
  const { t } = useWorkbenchI18n()
  const bridge = window.velarosWorkbenchSettingsWindow
  const [state, setState] = useState<WorkbenchExecutionEnvironmentState>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let active = true
    void bridge.getExecutionEnvironment().then(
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

  async function update(capture = false): Promise<void> {
    if (!state || busy) return
    setBusy(true)
    setFailed(false)
    try {
      const result = await bridge.updateExecutionEnvironment(
        capture ? (state.skillCapture ? 'capture-off' : 'capture-on') : !state.enabled
      )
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
      <SettingRow
        title={t('workbench.environmentAuto')}
        description={t('workbench.environmentApproval')}
      >
        <Switch
          aria-label={t('workbench.environmentAuto')}
          disabled={!state || busy}
          checked={!!state?.enabled}
          onCheckedChange={() => void update()}
        />
      </SettingRow>
      <SettingRow title={t('workbench.captureSkill')} description={t('workbench.captureSkillHint')}>
        <Switch
          aria-label={t('workbench.captureSkill')}
          disabled={!state || busy}
          checked={!!state?.skillCapture}
          onCheckedChange={() => void update(true)}
        />
      </SettingRow>
      {state?.tools.map(({ tool, available }) => (
        <SettingRow
          key={tool}
          title={
            tool === 'python3'
              ? 'Python'
              : tool === 'brew'
                ? 'Homebrew'
                : tool === 'rg'
                  ? 'ripgrep'
                  : tool
          }
        >
          <Text>
            {t(
              available
                ? 'workbench.environmentReady'
                : tool === 'brew'
                  ? 'workbench.environmentMissing'
                  : 'workbench.environmentDemand'
            )}
          </Text>
        </SettingRow>
      ))}
      {failed && <Text role="alert">{t('workbench.settingsPythonFeatureError')}</Text>}
    </>
  )
}
