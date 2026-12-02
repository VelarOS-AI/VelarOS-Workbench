import { chromium, expect } from '@playwright/test'
import { afterAll, test } from 'bun:test'
import { build, stop } from 'esbuild'

afterAll(() => stop())

test('a completed manual check replaces the Workbench update button with status text', async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createElement } from 'react'
        import { createRoot } from 'react-dom/client'
        import { WorkbenchSettingsUpdateAction } from './src/renderer/src/components/settings/WorkbenchSettingsUpdateAction'
        import { useWorkbenchUpdate } from './src/renderer/src/hooks/useWorkbenchUpdate'
        import { WorkbenchLocalizationProvider } from './src/renderer/src/i18n/WorkbenchLocalizationProvider'

        const initial = { revision: 0, phase: 'idle', channel: 'stable', currentVersion: '1.0.0' }
        window.velarosWorkbenchUpdate = {
          getState: async () => initial,
          onChanged: listener => {
            const publish = event => listener({ ...initial, ...event.detail })
            window.addEventListener('update-state', publish)
            return () => window.removeEventListener('update-state', publish)
          },
          check: () => new Promise(resolve => {
            window.addEventListener('check-result', event => resolve({ ...initial, ...event.detail }), { once: true })
          }),
        }

        function Settings() {
          const result = useWorkbenchUpdate()
          return result?.ok && createElement(WorkbenchSettingsUpdateAction, { state: result.data })
        }
        createRoot(document.querySelector('#app')).render(createElement(
          WorkbenchLocalizationProvider,
          { value: { locale: 'en-US', t: key => key, setLocale: async () => {} } },
          createElement(Settings),
        ))
      `,
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    loader: { '.css': 'empty', '.module.css': 'empty', '.svg': 'dataurl' },
  })
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    await page.setContent('<div id="app"></div>')
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    const check = page.getByRole('button', { name: 'workbench.settingsCheckForUpdates' })
    const checking = page.getByRole('button', { name: 'workbench.settingsCheckingForUpdates' })
    const current = page.getByRole('status')

    await check.click()
    await expect(checking).toBeDisabled()
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('check-result')))
    await expect(check).toBeEnabled()
    await expect(current).toHaveCount(0)

    await check.click()
    await expect(checking).toBeDisabled()
    await page.evaluate(() => {
      const detail = { revision: 2, phase: 'idle' }
      window.dispatchEvent(new CustomEvent('update-state', { detail }))
      window.dispatchEvent(new CustomEvent('check-result', { detail }))
    })
    await expect(current).toHaveText('workbench.settingsUpdateIdle')
    await expect(check).toHaveCount(0)

    await page.evaluate(() => {
      const detail = { revision: 3, phase: 'idle', channel: 'beta' }
      window.dispatchEvent(new CustomEvent('update-state', { detail }))
    })
    await expect(check).toBeEnabled()
    await expect(current).toHaveCount(0)
  } finally {
    await browser.close()
  }
}, 20_000)
