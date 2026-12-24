import assert from 'node:assert/strict'

import { chromium, expect } from '@playwright/test'
import { afterAll, test } from 'bun:test'
import { build, stop } from 'esbuild'

import {
  closeWorkbenchGitDiffTab,
  EmptyWorkbenchGitDiffTabs,
  openWorkbenchGitDiffTab,
  refreshWorkbenchGitDiffTabs,
} from '../src/renderer/src/models/git/workbenchGitDiffTabs'
import { buildWorkbenchGitChangeItems } from '../src/renderer/src/models/git/workbenchGitModel'

afterAll(() => stop())

test('staged and unstaged changes keep separate tabs until one side is resolved', () => {
  const edited = { path: 'edited.ts', indexStatus: 'M', workTreeStatus: 'M' }
  const other = { path: 'other.ts', indexStatus: ' ', workTreeStatus: 'M' }
  const [staged, unstaged, otherItem] = buildWorkbenchGitChangeItems([edited, other])
  const initial = openWorkbenchGitDiffTab(
    openWorkbenchGitDiffTab(openWorkbenchGitDiffTab(EmptyWorkbenchGitDiffTabs, staged), otherItem),
    unstaged
  )
  assert.equal(initial.tabs.length, 3)
  const nextItems = buildWorkbenchGitChangeItems([{ ...edited, workTreeStatus: ' ' }, other])
  const stagedOnly = refreshWorkbenchGitDiffTabs(initial, nextItems)
  assert.deepEqual(
    stagedOnly.tabs.map((tab) => tab.item.path),
    ['edited.ts', 'other.ts']
  )
  assert.equal(stagedOnly.activeId, stagedOnly.tabs[0].id)

  const reopened = openWorkbenchGitDiffTab(stagedOnly, nextItems[0])
  assert.equal(reopened.tabs.length, 2)
  assert.equal(reopened.tabs[0].focusFirstChangeRequestId, 2)
  assert.equal(
    closeWorkbenchGitDiffTab(reopened, reopened.tabs[0].id).activeId,
    reopened.tabs[1].id
  )

  const clean = refreshWorkbenchGitDiffTabs(reopened, buildWorkbenchGitChangeItems([other]))
  assert.deepEqual(
    clean.tabs.map((tab) => tab.item.path),
    ['other.ts']
  )
  assert.equal(clean.activeId, reopened.tabs[1].id)
})

test('diff tabs from different repositories stay selectable across Git refreshes', async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createElement, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { EditorTabBar } from './src/renderer/src/components/editor/EditorTabBar'
        import { WorkbenchCommitPanel } from './src/renderer/src/components/git/WorkbenchCommitPanel'
        import { WorkbenchChatProvider } from './src/renderer/src/composition/WorkbenchChatProvider'
        import { WorkbenchConfirmationProvider } from './src/renderer/src/composition/WorkbenchConfirmationProvider'
        import { useWorkbenchEditorNavigationState } from './src/renderer/src/hooks/useWorkbenchEditorNavigationState'
        import { WorkbenchLocalizationProvider } from './src/renderer/src/i18n/WorkbenchLocalizationProvider'
        import { buildWorkbenchGitChangeItems } from './src/renderer/src/models/git/workbenchGitModel'

        const items = buildWorkbenchGitChangeItems(['alpha/src/first.ts', 'beta/src/second.ts'].map(path => ({
          path, indexStatus: ' ', workTreeStatus: 'M',
        })))
        const roots = ['alpha', 'beta'].map(id => ({ id, scope: id + '/' }))
        const noop = () => {}
        const chatAdapter = { useProjectRuntime: () => ({}), SessionSurface: () => null }
        function App() {
          const [snapshot, setSnapshot] = useState(items)
          const navigation = useWorkbenchEditorNavigationState({
            gitChangeItems: snapshot, selectedFilePath: null, onSelectFile: async () => null,
          })
          const git = {
            workspaceRoot: '/project', summary: { repository: true, status: { branch: null }, roots },
            changeItems: items, hasUnsavedOpenTabs: false, isLoading: false, onRefresh: noop,
          }
          const auxiliaryTabItems = navigation.gitDiff.tabs.map(tab => ({
            id: tab.id, title: tab.item.path, label: tab.item.fileName, kind: 'diff',
            active: tab.id === navigation.gitDiff.activeId,
            onSelect: () => navigation.selectGitDiffTab(tab.id),
            onClose: () => navigation.closeGitDiffTab(tab.id),
          }))
          return createElement('main', null,
            createElement('aside', null, createElement(WorkbenchCommitPanel, {
              git, activeDiffItem: navigation.diffItem, onOpenDiff: navigation.openDiff,
              onOpenFile: noop, onOpenGitTool: noop,
            })),
            createElement('section', { 'aria-label': 'Editor' },
              createElement('button', { onClick: () => setSnapshot(null) }, 'Git status unavailable'),
              createElement('button', { onClick: () => setSnapshot(items.map(item => ({ ...item }))) }, 'Refresh Git status'),
              createElement('span', null, snapshot ? 'Status available' : 'Status unavailable'),
              createElement(EditorTabBar, {
                auxiliaryTabItems, openTabs: [], selectedFilePath: null, selectedFile: null,
                gitDecorations: new Map(), dirtyTabCount: 0,
              }),
              createElement('output', null, navigation.diffItem?.path),
            ),
          )
        }
        createRoot(document.querySelector('#app')).render(createElement(
          WorkbenchLocalizationProvider,
          { value: { locale: 'en-US', t: key => key, setLocale: async () => {} } },
          createElement(WorkbenchConfirmationProvider, null,
            createElement(WorkbenchChatProvider, { adapter: chatAdapter }, createElement(App)),
          ),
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
    page.on('pageerror', (error) => console.error(error))
    page.setDefaultTimeout(5000)
    await page.setContent(
      '<style>main { display: grid; grid-template-columns: 350px 1fr }</style><div id="app"></div>'
    )
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    const commit = page.getByRole('complementary')
    const editor = page.getByRole('region', { name: 'Editor' })
    const tabs = editor.getByRole('tab')
    const first = editor.getByRole('tab', { name: 'first.ts', exact: true })
    const second = editor.getByRole('tab', { name: 'second.ts', exact: true })
    const clickFile = (file: string) => commit.getByRole('button').filter({ hasText: file }).click()

    await clickFile('first.ts')
    await expect(first).toHaveAttribute('aria-selected', 'true')
    await expect(editor.locator('output')).toHaveText('alpha/src/first.ts')
    await clickFile('second.ts')
    await expect(tabs).toHaveCount(2)
    await expect(second).toHaveAttribute('aria-selected', 'true')
    await editor.getByRole('button', { name: 'Git status unavailable' }).click()
    await expect(editor.getByText('Status unavailable', { exact: true })).toBeVisible()
    await expect(second).toHaveAttribute('aria-selected', 'true')
    await editor.getByRole('button', { name: 'Refresh Git status' }).click()
    await expect(editor.getByText('Status available', { exact: true })).toBeVisible()
    await expect(tabs).toHaveCount(2)
    await expect(editor.locator('output')).toHaveText('beta/src/second.ts')
    await clickFile('first.ts')
    await expect(tabs).toHaveCount(2)
    await expect(first).toHaveAttribute('aria-selected', 'true')
    await second.click()
    await expect(editor.locator('output')).toHaveText('beta/src/second.ts')
    await second.locator('..').getByRole('button', { name: 'workbench.closeEditorTab' }).click()
    await expect(tabs).toHaveCount(1)
    await expect(first).toHaveAttribute('aria-selected', 'true')
  } finally {
    await browser.close()
  }
}, 20_000)
