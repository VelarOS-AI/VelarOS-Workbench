import { chromium, expect } from '@playwright/test'
import { afterAll, test } from 'bun:test'
import { build, stop } from 'esbuild'

afterAll(() => stop())

test('nested Codex commands keep details closed and respond to the workspace debug preference', async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createRoot } from 'react-dom/client'
        import {
          ConversationActionPortProvider, ConversationBlockHooksProvider, ConversationRenderSlotsProvider,
          emptyConversationActionPort, emptyConversationBlockHooks,
        } from '@velaros-ai/ui/conversation'
        import { ConversationLocalizationProvider } from '@velaros-ai/ui/conversation/i18n'
        import { WorkbenchLocalizationProvider } from '@renderer/i18n/WorkbenchLocalizationProvider'
        import { standaloneWorkbenchConversationRenderSlots as slots } from '@renderer/runtime/conversation/standaloneWorkbenchConversationRenderSlots'
        import { WorkbenchConversationEngineContext } from '@renderer/runtime/conversation/workbenchConversationEngineContext'
        import { WorkbenchWorkerThreadPanel } from '@renderer/runtime/conversation/WorkbenchWorkerThreadPanel'
        import { useWorkbenchExecutionDebug } from '@renderer/hooks/useWorkbenchPreferences'
        import { updateWorkbenchPreferences } from '@renderer/models/workbenchPreferences'

        const localization = { locale: 'en-US', t: key => key, setLocale: async () => {} }
        const command = {
          type: 'tool-call', toolCallId: 'run', toolName: 'project:run', title: 'echo demo',
          args: { command: 'echo demo' }, result: { output: 'command-output' }, error: 'command-failure', isRunning: false,
        }
        const thread = {
          threadId: 'agent', title: 'Inspect', status: 'failed', startedAt: 1, updatedAt: 2,
          messages: [{ id: 'answer', role: 'assistant', blocks: [command], timestamp: 2 }],
        }
        function Workspace() {
          const executionDebug = useWorkbenchExecutionDebug()
          return <WorkbenchLocalizationProvider value={localization}>
            <ConversationLocalizationProvider value={localization}>
              <ConversationRenderSlotsProvider slots={slots}>
                <ConversationBlockHooksProvider value={{ ...emptyConversationBlockHooks, executionDebug }}>
                  <ConversationActionPortProvider value={emptyConversationActionPort}>
                    <WorkbenchConversationEngineContext.Provider value="codex">
                      <button id="debug" onClick={() => updateWorkbenchPreferences({ executionDebug: !executionDebug })}>Debug</button>
                      <WorkbenchWorkerThreadPanel sessionId="main" threads={[thread]} />
                    </WorkbenchConversationEngineContext.Provider>
                  </ConversationActionPortProvider>
                </ConversationBlockHooksProvider>
              </ConversationRenderSlotsProvider>
            </ConversationLocalizationProvider>
          </WorkbenchLocalizationProvider>
        }
        createRoot(document.querySelector('#app')).render(<Workspace />)
      `,
      loader: 'tsx',
      resolveDir: process.cwd(),
    },
    bundle: true,
    tsconfig: 'tsconfig.json',
    jsx: 'automatic',
    write: false,
    platform: 'browser',
    format: 'iife',
    loader: { '.css': 'empty', '.module.css': 'empty', '.svg': 'dataurl' },
  })
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    await page.route('http://localhost/', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<div id="app"></div>' })
    )
    await page.goto('http://localhost/')
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    const agent = page.locator('details').first()
    await expect(agent).toHaveAttribute('data-tone', 'neutral')
    await agent.locator('summary').click()
    await page.locator('[data-slot="tool-activity-disclosure"] > button').first().click()
    const row = page.locator('[data-slot="tool-call-step"]')
    await expect(row).toBeVisible()
    await expect(row).not.toContainText(/command-output|command-failure|echo demo/)
    await page.locator('#debug').click()
    await expect(agent).toHaveAttribute('data-tone', 'error')
    await expect(row).toHaveAttribute('data-execution-debug', 'true')
    await expect(row).not.toContainText(/command-output|command-failure|echo demo/)
    await row.locator('button').first().click()
    for (const text of ['echo demo', 'command-output', 'command-failure'])
      await expect(row).toContainText(text)
    await page.locator('#debug').click()
    await expect(row).not.toHaveAttribute('data-execution-debug', 'true')
    await expect(row).toContainText('command-output')
    expect(errors).toEqual([])
  } finally {
    await browser.close()
  }
}, 30000)
