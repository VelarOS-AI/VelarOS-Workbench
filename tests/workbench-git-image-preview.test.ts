import assert from 'node:assert/strict'

import { chromium, expect } from '@playwright/test'
import { afterAll, test } from 'bun:test'
import { build, stop } from 'esbuild'

afterAll(() => stop())

test('the commit diff panel previews image bytes from the selected Git version', async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createElement, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { GitDiffEditorPanel } from './src/renderer/src/components/git/GitDiffEditorPanel'
        import { installStandaloneWorkbenchHost } from './src/renderer/src/host/standaloneWorkbenchHost'
        import { WorkbenchLocalizationProvider } from './src/renderer/src/i18n/WorkbenchLocalizationProvider'

        const cases = [
          { path: 'untracked.png', group: 'untracked', indexStatus: '?', workTreeStatus: '?' },
          { path: 'modified.png', group: 'unstaged', indexStatus: ' ', workTreeStatus: 'M' },
          { path: 'staged.png', group: 'staged', indexStatus: 'M', workTreeStatus: 'M' },
          { path: 'deleted.png', group: 'staged', indexStatus: 'D', workTreeStatus: ' ' },
          { path: 'working-deletion.png', group: 'unstaged', indexStatus: ' ', workTreeStatus: 'D' },
        ]
        const image = {
          mediaType: 'image/png',
          data: Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), c => c.charCodeAt(0)),
        }
        const unsubscribe = () => {}
        window.velarosWorkbenchWatch = {
          onChanged: () => unsubscribe, onStatus: () => unsubscribe,
          start: async () => ({ ok: true, value: { subscriptionId: 'test', status: { state: 'watching' } } }),
          stop: async () => {},
        }
        window.imageReads = []
        window.velarosWorkbenchFs = {
          readImageFile: async ({ path }) => {
            window.imageReads.push([path, 'worktree'])
            return { ok: true, value: { imagePreview: image } }
          },
        }
        window.velarosWorkbenchGit = {
          getImage: async ({ path, source }) => {
            window.imageReads.push([path, source])
            return { ok: true, value: image }
          },
        }
        installStandaloneWorkbenchHost()
        function App() {
          const [selected, setSelected] = useState(null)
          return createElement('main', null,
            cases.map(item => createElement('button', { key: item.path, onClick: () => setSelected(item) }, item.path)),
            selected && createElement(GitDiffEditorPanel, {
              key: selected.path, projectRoot: '/project', workbenchTheme: 'light-modern', hasUnsavedOpenTabs: false,
              item: { ...selected, fileName: selected.path, statusCode: selected.workTreeStatus },
            }),
          )
        }
        createRoot(document.querySelector('#app')).render(createElement(
          WorkbenchLocalizationProvider,
          { value: { locale: 'en-US', t: key => key, setLocale: async () => {} } },
          createElement(App),
        ))
      `,
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    define: { 'import.meta.url': JSON.stringify('https://workbench.test/') },
    loader: { '.css': 'empty', '.module.css': 'empty', '.svg': 'dataurl' },
  })
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    await page.setContent('<div id="app"></div>')
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    const expected = [
      ['untracked.png', 'worktree'],
      ['modified.png', 'worktree'],
      ['staged.png', 'index'],
      ['deleted.png', 'head'],
      ['working-deletion.png', 'index'],
    ]
    for (const [name] of expected) {
      await page.getByRole('button', { name, exact: true }).click()
      const preview = page.getByRole('img', { name, exact: true })
      await expect(preview).toBeVisible()
      await expect
        .poll(() => preview.evaluate((image: HTMLImageElement) => image.naturalWidth))
        .toBe(1)
      await expect(page.getByRole('button', { name: 'workbench.gitDiffNext' })).toHaveCount(0)
    }
    assert.deepEqual(await page.evaluate(() => Reflect.get(window, 'imageReads')), expected)
  } finally {
    await browser.close()
  }
}, 20_000)
