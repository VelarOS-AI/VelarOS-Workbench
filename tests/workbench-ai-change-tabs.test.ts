import { chromium, expect } from '@playwright/test'
import { afterAll, test } from 'bun:test'
import { build, stop } from 'esbuild'

afterAll(() => stop())

test('switching conversations only shows that conversation’s change tabs', async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createElement, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { useWorkbenchAiChanges } from './src/renderer/src/hooks/useWorkbenchAiChanges'

        const sessions = ['first', 'second', 'new'].map(id => ({
          id,
          messages: [],
          messageRunMarkers: (id === 'first' ? ['first', 'pending'] : id === 'second' ? ['second'] : [])
            .map((recordId, index) => ({
              messageId: recordId,
              timestamp: index,
              runChanges: { recordId, capturedAt: index + 1, fileCount: 1, additions: 1, deletions: 0, error: null },
            })),
        }))

        window.velarosWorkbenchGit = {
          readChatRunChanges: ({ recordId }) => new Promise(resolve => {
            window.finishRead = () => resolve({ ok: true, value: {
              recordId,
              capturedAt: 2,
              changes: [{ path: recordId + '.txt', status: 'modified', additions: 1, deletions: 0 }],
            } })
          }),
        }

        function App() {
          const [currentSessionId, setCurrentSessionId] = useState('first')
          const changes = useWorkbenchAiChanges({
            projectRoot: '/project', sessions, currentSessionId, autoOpen: true, onShow: () => {},
          })
          return createElement('main', null,
            sessions.map(({ id }) => createElement('button', { key: id, onClick: () => setCurrentSessionId(id) }, id)),
            changes.rounds.map(round => createElement('button', {
              key: round.key,
              onClick: () => round.recordId === 'pending'
                ? void changes.openRound(round)
                : changes.openFile(round, { path: round.recordId + '.txt', status: 'modified' }),
            }, 'open ' + round.recordId)),
            createElement('div', { role: 'tablist' }, changes.tabs.map(tab => createElement('button', {
              key: tab.id, role: 'tab', 'aria-selected': changes.active && changes.activeTab?.id === tab.id,
            }, tab.path))),
          )
        }

        createRoot(document.querySelector('#app')).render(createElement(App))
      `,
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
  })
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    await page.setContent('<div id="app"></div>')
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })

    const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
    const tabs = page.getByRole('tab')
    const first = page.getByRole('tab', { name: 'first.txt', exact: true })
    const second = page.getByRole('tab', { name: 'second.txt', exact: true })

    await click('open first')
    await expect(first).toHaveAttribute('aria-selected', 'true')

    await click('second')
    await expect(tabs).toHaveCount(0)
    await click('open second')
    await expect(tabs).toHaveCount(1)
    await expect(second).toHaveAttribute('aria-selected', 'true')

    await click('first')
    await expect(tabs).toHaveCount(1)
    await expect(first).toHaveAttribute('aria-selected', 'true')
    await click('open pending')
    await click('new')
    await page.evaluate(() => (window as Window & { finishRead(): void }).finishRead())
    await expect(tabs).toHaveCount(0)

    await click('first')
    await expect(tabs).toHaveCount(1)
    await expect(first).toHaveAttribute('aria-selected', 'true')
  } finally {
    await browser.close()
  }
}, 20_000)
