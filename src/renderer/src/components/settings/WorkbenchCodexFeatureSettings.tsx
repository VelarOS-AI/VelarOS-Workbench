import { type ReactElement, useEffect, useState } from 'react'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'

import { Button } from '@velaros-ai/ui/primitives/buttons/Button'
import { Text } from '@velaros-ai/ui/primitives/display/Text'
import { Input } from '@velaros-ai/ui/primitives/forms/Input'
import { Select } from '@velaros-ai/ui/primitives/forms/Select'
import { Switch } from '@velaros-ai/ui/primitives/forms/Switch'
import { AppError } from '@velaros-ai/velaros/core/error'

import {
  WorkbenchCodexCustomProvider,
  type WorkbenchCodexFeatureAction,
  type WorkbenchCodexFeatureState,
  type WorkbenchCodexService,
} from '@shared/workbenchSettingsWindow'
import styles from '../../styles/workbenchPageStyles'
import { SettingRow, SettingsDisclosure } from './WorkbenchSettingsParts'

export function WorkbenchCodexFeatureSettings(): ReactElement {
  const { t } = useWorkbenchI18n()
  const bridge = window.velarosWorkbenchSettingsWindow
  const [state, setState] = useState<WorkbenchCodexFeatureState>()
  const [services, setServices] = useState<WorkbenchCodexService[]>([])
  const [busy, setBusy] = useState<WorkbenchCodexFeatureAction['action']>()
  const [error, setError] = useState('')
  const [draft, setDraft] = useState<{ baseURL: string; model: string; apiKey?: string }>()

  useEffect(() => {
    let active = true
    let revision = 0
    const load = async () => {
      const requested = ++revision
      try {
        const result = await bridge.getCodexFeature()
        if (!active || requested !== revision) return
        if (!result.ok) throw new Error(result.message)
        setState(result.value)
        setServices(result.value.services)
      } catch (error) {
        if (active && requested === revision) setError(AppError.getMessage(error))
      }
    }
    const off = bridge.onCodexFeatureChanged(() => void load())
    void load()
    return () => {
      active = false
      off()
    }
  }, [bridge])

  const update = async (action: WorkbenchCodexFeatureAction) => {
    if (busy) return
    setBusy(action.action)
    setError('')
    try {
      const result = await bridge.updateCodexFeature(action)
      if (!result.ok) throw new Error(result.message)
      setState(result.value)
      if (action.action === 'save-service') setDraft(undefined)
    } catch (error) {
      setError(AppError.getMessage(error))
    } finally {
      setBusy(undefined)
    }
  }

  const providerOptions = [
    { value: 'default', label: t('workbench.settingsCodexFollowConfig') },
    ...services
      .filter(({ id }) => id !== WorkbenchCodexCustomProvider)
      .map(({ id, name }) => ({ value: `provider:${id}`, label: name })),
  ]
  if (state?.custom)
    providerOptions.push({
      value: `provider:${WorkbenchCodexCustomProvider}`,
      label: t('workbench.settingsCodexCustomService'),
    })
  if (
    state?.provider &&
    !providerOptions.some(({ value }) => value === `provider:${state.provider}`)
  )
    providerOptions.push({ value: `provider:${state.provider}`, label: state.provider })

  return (
    <>
      <SettingRow
        title="Codex CLI"
        description={
          state?.version
            ? t('workbench.settingsCodexInstalledVersion', { version: state.version })
            : state && !state.supported
              ? t('workbench.settingsCodexUnsupported')
              : undefined
        }
      >
        <div className={styles.workbenchSettingsPluginActions}>
          <Button
            size="sm"
            variant="outline"
            disabled={!state?.supported || !!busy}
            onClick={() => void update({ action: 'install' })}
          >
            {busy === 'install'
              ? t('workbench.settingsCodexInstalling')
              : t(
                  state?.version
                    ? 'workbench.settingsCodexUpdate'
                    : 'workbench.settingsPythonFeatureInstall'
                )}
          </Button>
          {!!state?.version && (
            <Button
              size="sm"
              variant="ghost"
              disabled={!!busy}
              onClick={() => void update({ action: 'remove' })}
            >
              {t('workbench.settingsPythonFeatureRemove')}
            </Button>
          )}
        </div>
      </SettingRow>
      {!!state?.version && (
        <SettingRow title={t('workbench.settingsCodexActivate')}>
          <Switch
            size="sm"
            checked={state.active}
            disabled={!!busy}
            onCheckedChange={(active) => void update({ action: 'activate', active })}
          />
        </SettingRow>
      )}
      <SettingRow
        title={t('workbench.settingsCodexService')}
        description={t('workbench.settingsCodexServiceDescription')}
      >
        <Select
          size="sm"
          className={styles.workbenchSettingsSelectTrigger}
          value={state?.provider ? `provider:${state.provider}` : 'default'}
          options={providerOptions}
          disabled={!state || !!busy}
          onChange={(value) =>
            void update({
              action: 'select-provider',
              provider: value === 'default' ? null : value.slice('provider:'.length),
            })
          }
        />
      </SettingRow>
      {!!state && (
        <SettingsDisclosure title={t('workbench.settingsCodexCustomService')}>
          <SettingRow title={t('workbench.settingsCodexURL')}>
            <Input
              value={draft?.baseURL ?? state.custom?.baseURL ?? ''}
              placeholder="https://example.com/v1"
              disabled={!!busy}
              onChange={(event) =>
                setDraft({
                  baseURL: event.currentTarget.value,
                  model: draft?.model ?? state.custom?.model ?? '',
                  apiKey: draft?.apiKey,
                })
              }
            />
          </SettingRow>
          <SettingRow title={t('workbench.settingsCodexModelID')}>
            <Input
              value={draft?.model ?? state.custom?.model ?? ''}
              disabled={!!busy}
              onChange={(event) =>
                setDraft({
                  baseURL: draft?.baseURL ?? state.custom?.baseURL ?? '',
                  model: event.currentTarget.value,
                  apiKey: draft?.apiKey,
                })
              }
            />
          </SettingRow>
          <SettingRow title={t('workbench.settingsCodexAPIKey')}>
            <Input
              type="password"
              autoComplete="off"
              value={draft?.apiKey ?? ''}
              placeholder={
                state.custom?.hasApiKey && draft?.apiKey === undefined ? '••••••••' : undefined
              }
              disabled={!!busy}
              onChange={(event) =>
                setDraft({
                  baseURL: draft?.baseURL ?? state.custom?.baseURL ?? '',
                  model: draft?.model ?? state.custom?.model ?? '',
                  apiKey: event.currentTarget.value,
                })
              }
            />
          </SettingRow>
          <div className={styles.workbenchSettingsPluginActions}>
            {state.custom?.hasApiKey && (
              <Button
                size="sm"
                variant="ghost"
                disabled={!!busy || draft?.apiKey === ''}
                onClick={() =>
                  setDraft({
                    baseURL: draft?.baseURL ?? state.custom?.baseURL ?? '',
                    model: draft?.model ?? state.custom?.model ?? '',
                    apiKey: '',
                  })
                }
              >
                {t('workbench.settingsCodexClearKey')}
              </Button>
            )}
            <Button
              size="sm"
              disabled={
                !!busy ||
                !(draft?.baseURL ?? state.custom?.baseURL)?.trim() ||
                !(draft?.model ?? state.custom?.model)?.trim()
              }
              onClick={() =>
                void update({
                  action: 'save-service',
                  baseURL: draft?.baseURL ?? state.custom?.baseURL ?? '',
                  model: draft?.model ?? state.custom?.model ?? '',
                  apiKey: draft?.apiKey,
                })
              }
            >
              {t('workbench.settingsCodexSaveService')}
            </Button>
          </div>
        </SettingsDisclosure>
      )}
      {!!error && <Text role="alert">{error}</Text>}
    </>
  )
}
