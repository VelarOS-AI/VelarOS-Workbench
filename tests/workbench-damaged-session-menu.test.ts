import { chromium, expect } from '@playwright/test'
import { test } from 'bun:test'
import { build } from 'esbuild'

test('an unreadable session keeps its context menu and archives only the chosen row', async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createElement as h } from 'react'
        import { createRoot } from 'react-dom/client'
        import { WorkbenchChatPanel } from './src/renderer/src/components/WorkbenchChatPanel'
        import { WorkbenchChatProvider } from './src/renderer/src/composition/WorkbenchChatProvider'
        import { WorkbenchProductRuntimeProvider } from './src/renderer/src/composition/WorkbenchProductRuntimeProvider'
        import { WorkbenchLocalizationProvider } from './src/renderer/src/i18n/WorkbenchLocalizationProvider'
        import { projectStandaloneSessionGroups } from './src/renderer/src/runtime/standaloneChatSessionList'
        const root = '/project', folderId = 'project-folder', active = 'healthy'
        const entries = ['healthy','broken'].map(id => ({sessionId:id,title:id,projectRoot:root,updatedAt:1,isEmpty:id==='broken',isStreaming:false,damaged:id==='broken'}))
        const group = projectStandaloneSessionGroups({folderId, projectRoot:root, activeSessionId:active,title:active,entries})
        const sessions = entries.map(({sessionId:id})=>({id,kind:'chat',folderId,rootPath:root,messages:[]}))
        const runtime = {sessions,currentSession:sessions[0],sessionList:{activeMemberSessionId:active,activeSessionId:folderId,diskSessionHydrated:true,groups:group}, actions:{
          selectSession: (_, id) => { document.body.dataset.selected=id },
          archiveSession: id => {document.body.dataset.archived=id}
        }}
        const panel = h(WorkbenchChatPanel,{projectRoot:root,currentFilePath:null,openFilePaths:[]})
        const chat = h(WorkbenchChatProvider,{adapter:{useProjectRuntime:()=>runtime,SessionSurface:()=>null}},panel)
        const product = h(WorkbenchProductRuntimeProvider,{value:{ui:{chatPanel:{}}}},chat)
        createRoot(document.querySelector('#app')).render(h(WorkbenchLocalizationProvider,{value:{locale:'en-US',t:(key,params)=>params?.title ?? key}},product))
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
    page.setDefaultTimeout(3500)
    await page.setContent('<div id="app"></div>')
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    await page.getByRole('button', { name: 'workbench.chatSessionSelect' }).click()
    const broken = page.getByRole('menuitem', { name: 'broken' })
    await expect(broken).toHaveAttribute('data-damaged', 'true')
    await expect(broken.locator('svg')).toHaveCount(1)
    await broken.click({ force: true })
    await expect(broken).toBeVisible()
    await expect(page.locator('body')).not.toHaveAttribute('data-selected', 'broken')
    await broken.click({ button: 'right', force: true })
    await page.getByRole('menuitem', { name: 'sidebar.archiveConfirmAction' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('broken')
    await dialog.getByRole('button', { name: 'sidebar.archiveConfirmAction' }).click()
    await expect(page.locator('body')).toHaveAttribute('data-archived', 'broken')
  } finally {
    await browser.close()
  }
}, 20_000)
