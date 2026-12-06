// 专项验证：node tests/workbench-title-tabs.electron.mjs --show-window（无需构建完整应用）
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

import { _electron as electron, expect } from '@playwright/test'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import ts from 'typescript'
import { createServer, transformWithEsbuild } from 'vite'

import { manualElectronTestArgs } from './helpers/manualElectronTest.mjs'

manualElectronTestArgs()

const root = process.cwd()
const require = createRequire(import.meta.url)
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-title-tabs-'))
const source = await fs.readFile('src/main/index.ts', 'utf8')
const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
const declaration = ast.statements.find(
  (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'getWorkbenchWindowTitle'
)
assert.ok(declaration)
const titleFunction = ts.transpile(declaration.getText(ast), {
  target: ts.ScriptTarget.ES2022,
})
const titleGuard = source.match(
  /window\.on\('page-title-updated', \(event\) => \{\s*event\.preventDefault\(\)\s*\}\)/u
)?.[0]
assert.ok(titleGuard)
const entry = `
import '/src/renderer/src/styles/globalStyles.ts';
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ImagePreviewDialog} from '@velaros-ai/ui/primitives/overlays/ImagePreviewDialog';
import {WorkbenchWindowChrome} from '/src/renderer/src/components/chrome/WorkbenchWindowChrome.tsx';
import {EditorTabBar} from '/src/renderer/src/components/editor/EditorTabBar.tsx';
import {WorkbenchLocalizationProvider} from '/src/renderer/src/i18n/WorkbenchLocalizationProvider.tsx';
import styles from '/src/renderer/src/styles/workbenchPageStyles.ts';
const noop = () => {};
window.velarosWorkbenchWindowState = {
 getState: async () => ({fullScreen:false}),
 onChanged: callback => { window.setFullScreen = fullScreen => callback({fullScreen}); return noop; }
};
const tab = (path, dirty = false) => ({path, content: dirty ? 'edited' : 'text', file: {projectRoot: '/fixture', path, content: 'text', size: 4, modifiedAt: 1, totalLines: 1, truncated: false, encoding: 'utf8', eol: 'lf'}});
window.closedTabs = []; window.unpinnedTabs = [];
const props = {
 openTabs: [tab('pinned.ts'),tab('inactive.ts',true),tab('active.ts')], pinnedTabCount:1,
 selectedFilePath:'active.ts',selectedFile:null,hasUnsavedChanges:false,canEditSelectedFile:true,isSavingFile:false,dirtyTabCount:1,gitDecorations:new Map(),tabContextMenu:null,
 onOpenTabContextMenu:noop,onRunTabContextAction:noop,onSelectOpenFile:noop,onKeepOpenFile:noop,onPinOpenFile:noop,onUnpinOpenFile:path=>window.unpinnedTabs.push(path),onMoveTabToGroup:noop,
 onCloseOpenFile:path=>window.closedTabs.push(path),onCloseOtherOpenFiles:noop,onCloseAllOpenFiles:noop,onCloseUnmodifiedOpenFiles:noop,onCloseOpenFilesToRight:noop,onRevertOpenFile:noop,onReorderOpenTabs:noop,onSaveAllOpenFiles:noop
};
const image = {id:'image', alt:'Fixture image', src:'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'};
function Fixture() {
 const [openIndex, setOpenIndex] = React.useState(null);
 const [titlebar, setTitlebar] = React.useState(undefined);
 window.setTitlebar = setTitlebar;
 const tabs = <EditorTabBar {...props} openTabs={titlebar ? [...props.openTabs, ...Array.from({ length: 8 }, (_, i) => tab('file-with-a-long-name-' + i + '.ts'))] : props.openTabs}/>;
 return <WorkbenchWindowChrome><WorkbenchLocalizationProvider value={{locale:'zh-CN',setLocale:async()=>{},t:key=>key}}>
   <div className={styles.root+' '+styles.workbenchShell} data-workbench-titlebar={titlebar} data-standalone={titlebar ? true : undefined} style={titlebar ? {width: 250} : undefined}>
     {titlebar === 'workspace' ? <>
       <div className={styles.filePanelProjectHeader+' '+styles.workspaceProjectToolbar}>
         <div className={styles.filePanelHeaderControls}/><span className={styles.workspaceProjectDragArea}/>
         <button className={styles.filePanelProjectAction}>Search</button>
       </div>
       <div className={styles.workspaceEditorTabs}><div className={styles.workspaceEditorTabGroup}>{tabs}</div></div>
       <div className={styles.leftToolRailColumn}><button className={styles.leftToolButton}>Files</button></div>
       <div className={styles.rightToolStrip}><button className={styles.rightToolButton}>Run</button></div>
       <footer className={styles.statusBar}><button>Position</button><span className={styles.statusBarSpacer}/></footer>
     </> : tabs}
     <button onClick={()=>setOpenIndex(0)}>Preview image</button>
   </div>
   <ImagePreviewDialog items={[image]} openIndex={openIndex} onOpenIndexChange={setOpenIndex}/>
 </WorkbenchLocalizationProvider></WorkbenchWindowChrome>;
}
createRoot(document.getElementById('root')).render(<Fixture/>);
`
let app
let server
let passed = 0
async function check(name, action) {
  await action()
  passed++
  console.info('PASS', name)
}
try {
  server = await createServer({
    configFile: false,
    root,
    logLevel: 'error',
    plugins: [
      {
        name: 'title-tabs-fixture',
        resolveId(id) {
          if (id === '/__title_tabs.tsx') return '\0title-tabs.tsx'
        },
        async load(id) {
          if (id === '\0title-tabs.tsx')
            return (
              await transformWithEsbuild(entry, 'fixture.tsx', {
                loader: 'tsx',
                jsx: 'automatic',
              })
            ).code
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url !== '/__title_tabs') return next()
            res.setHeader('Content-Type', 'text/html')
            res.end(
              await server.transformIndexHtml(
                '/__title_tabs',
                '<html><head><title>initial-project</title></head><body><div id="root"></div><script type="module" src="/__title_tabs.tsx"></script></body></html>'
              )
            )
          })
        },
      },
      react(),
      tailwindcss(),
    ],
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: {
        '@renderer': path.join(root, 'src/renderer/src'),
        '@shared': path.join(root, 'src/shared'),
      },
    },
    css: { modules: { generateScopedName: 'wb_[local]' } },
    server: { host: '127.0.0.1', port: 0, watch: null },
  })
  await server.listen()
  const url = `${server.resolvedUrls.local[0]}__title_tabs`
  const main = path.join(temporary, 'main.cjs')
  await fs.writeFile(
    main,
    `const {app,BrowserWindow}=require('electron');\nconst WorkbenchApplicationName='Fallback';\n${titleFunction}\napp.setPath('userData',${JSON.stringify(path.join(temporary, 'profile'))});\napp.whenReady().then(async()=>{const window=new BrowserWindow({show:false,width:1000,height:700,title:getWorkbenchWindowTitle('initial-project')}); ${titleGuard}; global.setProjectTitle=name=>window.setTitle(getWorkbenchWindowTitle(name)); await window.loadURL(${JSON.stringify(url)});});`
  )
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  app = await electron.launch({
    executablePath: require('electron'),
    args: [main],
    env,
    timeout: 30000,
  })
  const page = await app.firstWindow()
  page.on('pageerror', (error) => console.error('PAGE ERROR', error.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.error('CONSOLE', msg.text())
  })
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 })
  const tabs = page.locator('.wb_editorTab[data-preview]')
  await expect(tabs).toHaveCount(3, { timeout: 60000 })
  const inactive = tabs.nth(1)
  const close = inactive.locator('.wb_editorTabClose')
  const pin = tabs.nth(0).locator('.wb_editorTabPin')
  await page.mouse.move(950, 650)
  const rect = () => inactive.boundingBox()
  const before = await rect()
  await check('inactive close is hidden, non-pointer-interactive, 18px and circular', async () => {
    await expect(close).toHaveCSS('opacity', '0')
    await expect(close).toHaveCSS('pointer-events', 'none')
    await expect(close).toHaveCSS('width', '18px')
    await expect(close).toHaveCSS('height', '18px')
    await expect(close).toHaveCSS('border-radius', '50%')
  })
  await check('active close and inactive pin remain visible', async () => {
    await expect(tabs.nth(2).locator('.wb_editorTabClose')).toHaveCSS('opacity', '1')
    await expect(pin).toHaveCSS('opacity', '1')
    await expect(pin).toHaveCSS('pointer-events', 'auto')
    await expect(pin).toHaveCSS('width', '18px')
    await expect(pin.locator('svg')).toHaveCSS('width', '10px')
    await expect(pin.locator('svg')).toHaveCSS('height', '10px')
  })
  await check('hover reveals close without shifting tab layout', async () => {
    await inactive.hover()
    await expect(close).toHaveCSS('opacity', '1')
    await expect(close).toHaveCSS('pointer-events', 'auto')
    assert.deepEqual(await rect(), before)
    await page.mouse.move(950, 650)
    await expect(close).toHaveCSS('opacity', '0')
  })
  await check('keyboard Tab reaches hidden close and Enter invokes correct callback', async () => {
    await inactive.getByRole('tab').focus()
    await expect(close).toHaveCSS('opacity', '1')
    await page.keyboard.press('Tab')
    await expect(close).toBeFocused()
    await expect(close).toHaveCSS('opacity', '1')
    await page.keyboard.press('Enter')
    assert.deepEqual(await page.evaluate(() => window.closedTabs), ['inactive.ts'])
    assert.deepEqual(await rect(), before)
  })
  await check('pin click unpins rather than closes', async () => {
    await pin.click()
    assert.deepEqual(await page.evaluate(() => window.unpinnedTabs), ['pinned.ts'])
    assert.deepEqual(await page.evaluate(() => window.closedTabs), ['inactive.ts'])
  })
  await check('dirty state remains independent of hidden close', async () => {
    await page.evaluate(() => document.activeElement.blur())
    await page.mouse.move(950, 650)
    await expect(inactive).toHaveAttribute('data-dirty', 'true')
    await expect(close).toHaveCSS('opacity', '0')
    await expect(inactive.getByRole('tab')).toBeVisible()
    assert.deepEqual(await page.evaluate(() => window.closedTabs), ['inactive.ts'])
  })
  await check('native window title and Windows caption follow the project', async () => {
    if (process.platform !== 'win32') throw new Error('This native title probe requires Windows')
    assert.equal(
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle()),
      'initial-project'
    )
    const caption = page.locator('.workbench-native-caption')
    await expect(caption).toHaveAttribute('aria-label', 'initial-project')
    for (const name of ['项目 B', null]) {
      const expected = name ?? 'Fallback'
      await app.evaluate((_electron, name) => global.setProjectTitle(name), name)
      assert.equal(
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle()),
        expected
      )
      await page.evaluate((title) => (document.title = title), expected)
      await expect(caption).toHaveAttribute('aria-label', expected)
    }
    await page.evaluate(() => (document.title = 'renderer-project-title'))
    await expect
      .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle()))
      .toBe('Fallback')
  })
  await check('image preview covers window content and keeps the caption clear', async () => {
    await page.getByRole('button', { name: 'Preview image' }).click()
    const caption = page.locator('.workbench-native-caption')
    const overlay = page.locator('.velar-image-preview-dialog-overlay')
    const dialog = page.getByRole('dialog', { name: 'Fixture image' })
    const { y, height } = await caption.boundingBox()
    await expect(overlay).toHaveCSS('top', `${y + height}px`)
    await expect(dialog).toHaveCSS('top', `${y + height}px`)
    await expect(dialog).toHaveCSS('bottom', '0px')
    await page.evaluate(() => window.setFullScreen(true))
    await expect(caption).toHaveCount(0)
    await expect(overlay).toHaveCSS('top', '0px')
    await expect(dialog).toHaveCSS('top', '0px')
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(dialog).toBeHidden()
    await page.evaluate(() => window.setFullScreen(false))
  })
  await check(
    'overflowing title tabs use the available title row beside fixed actions',
    async () => {
      for (const titlebar of ['workspace', 'light']) {
        await page.evaluate((mode) => window.setTitlebar(mode), titlebar)
        const tabBar = page.locator(`[data-workbench-titlebar="${titlebar}"] .wb_editorTabBar`)
        await expect(
          tabBar.getByRole('button', { name: 'workbench.showOpenEditorTabs' })
        ).toBeVisible()
        const layout = await tabBar.evaluate((bar) => {
          const scroller = bar.querySelector('.wb_editorTabScroller')
          const actions = bar.querySelector('.wb_editorTabActions')
          const style = getComputedStyle(bar)
          return {
            gap: actions.getBoundingClientRect().left - scroller.getBoundingClientRect().right,
            actionsFit:
              actions.getBoundingClientRect().right ===
              bar.getBoundingClientRect().right - parseFloat(style.paddingRight),
            drag: style.getPropertyValue('-webkit-app-region'),
            tabsDrag: getComputedStyle(scroller).getPropertyValue('-webkit-app-region'),
          }
        })
        assert.deepEqual(layout, {
          gap: 4,
          actionsFit: true,
          drag: 'drag',
          tabsDrag: 'no-drag',
        })
      }
    }
  )
  await check(
    'keeps window drag areas beside search and on chrome with clickable controls',
    async () => {
      await page.evaluate(() => window.setTitlebar('workspace'))
      const dragArea = page.locator('.wb_workspaceProjectDragArea')
      await expect(dragArea).toHaveCSS('width', '48px')
      await expect(dragArea).toHaveCSS('-webkit-app-region', 'drag')
      await expect(page.getByRole('button', { name: 'Search', exact: true })).toHaveCSS(
        '-webkit-app-region',
        'no-drag'
      )
      for (const selector of ['.wb_leftToolRailColumn', '.wb_rightToolStrip', '.wb_statusBar']) {
        await expect(page.locator(selector)).toHaveCSS('-webkit-app-region', 'drag')
        await expect(page.locator(`${selector} > button`)).toHaveCSS(
          '-webkit-app-region',
          'no-drag'
        )
      }
    }
  )
  console.info(
    `${passed} Electron checks passed (real component/styles; isolated title function, not full app).`
  )
} finally {
  if (app) await app.close()
  if (server) await server.close()
  await fs.rm(temporary, { recursive: true, force: true })
}
