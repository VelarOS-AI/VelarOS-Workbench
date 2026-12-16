import { chromium, expect } from '@playwright/test'
import { afterAll, test } from 'bun:test'
import { build, stop } from 'esbuild'

afterAll(() => stop())

/**
 * 变更面板在“一个目录下并排多个仓库”时的真实渲染：根选择器、按根过滤、按根分组、逐根提交说明。
 * 走的是真组件 + 真浏览器，不是纯函数推测。
 */
test('the changes panel selects, groups and messages several VCS roots', async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createElement, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { WorkbenchCommitPanel } from './src/renderer/src/components/git/WorkbenchCommitPanel'
        import { WorkbenchChatProvider } from './src/renderer/src/composition/WorkbenchChatProvider'
        import { WorkbenchConfirmationProvider } from './src/renderer/src/composition/WorkbenchConfirmationProvider'
        import { WorkbenchLocalizationProvider } from './src/renderer/src/i18n/WorkbenchLocalizationProvider'
        import { buildWorkbenchGitChangeItems } from './src/renderer/src/models/git/workbenchGitModel'
        import {
          buildWorkbenchGitRootOptions,
          filterWorkbenchGitEntries,
          resolveWorkbenchGitSelectedRootId,
        } from './src/renderer/src/models/git/workbenchGitRoots'

        const roots = [
          { id: 'r-platform', scope: 'Platform/', branch: 'main', files: ['Platform/a.ts', 'Platform/b.ts'] },
          { id: 'r-desktop', scope: 'Desktop/', branch: 'feature', files: ['Desktop/c.ts'] },
        ].map((root) => ({
          id: root.id,
          scope: root.scope,
          branches: [{ name: root.branch, current: true, upstream: null }],
          lineStats: { additions: 1, deletions: 0, changedFiles: root.files.length, binaryFiles: 0 },
          operation: null,
          status: {
            branch: root.branch, detachedHead: null, upstream: null, ahead: 0, behind: 0,
            isClean: false, changedFiles: root.files.length, stagedFiles: 0,
            unstagedFiles: root.files.length, untrackedFiles: 0, conflictedFiles: 0,
            entries: root.files.map((path) => ({ path, indexStatus: ' ', workTreeStatus: 'M' })),
          },
        }))

        const summary = {
          rootPath: '/project', repository: true, checkedAt: 1, roots,
          status: {
            branch: null, detachedHead: null, upstream: null, ahead: 0, behind: 0, isClean: false,
            changedFiles: 3, stagedFiles: 0, unstagedFiles: 3, untrackedFiles: 0, conflictedFiles: 0,
            entries: roots.flatMap((root) => root.status.entries),
          },
          branches: [],
          lineStats: { additions: 3, deletions: 0, changedFiles: 3, binaryFiles: 0 },
          operation: null,
        }

        const noop = () => {}
        const chatAdapter = { useProjectRuntime: () => ({}), SessionSurface: () => null }

        function App() {
          const options = buildWorkbenchGitRootOptions(summary)
          const [selectedId, setSelectedId] = useState(options[0].id)
          const effectiveId = resolveWorkbenchGitSelectedRootId(options, selectedId)
          const changeItems = buildWorkbenchGitChangeItems(filterWorkbenchGitEntries(summary, effectiveId))
          return createElement('main', null,
            createElement('aside', null, createElement(WorkbenchCommitPanel, {
              git: {
                workspaceRoot: '/project', summary,
                changeItems, hasUnsavedOpenTabs: false, isLoading: false,
                error: null, isGitMissing: false, selectedFilePath: null,
                rootOptions: options, selectedRootId: effectiveId,
                onSelectRoot: setSelectedId, onRefresh: noop,
              },
              activeDiffItem: null, onOpenDiff: noop, onOpenFile: noop, onOpenGitTool: noop,
            })),
          )
        }

        createRoot(document.querySelector('#app')).render(createElement(
          WorkbenchLocalizationProvider,
          { value: { locale: 'en-US', t: (key) => key, setLocale: async () => {} } },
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
    await page.setContent('<div id="app"></div>')
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })

    const panel = page.getByRole('complementary')
    const selector = panel.getByRole('combobox', { name: 'workbench.git.rootSelector' })

    // 1. 多个仓库时出现根选择器，默认停在“所有仓库”。
    await expect(selector).toBeVisible()
    await expect(selector).toHaveValue('all')
    await expect(selector.locator('option')).toHaveCount(3)
    await expect(selector.locator('option').nth(1)).toHaveText('Platform · main (2)')
    await expect(selector.locator('option').nth(2)).toHaveText('Desktop · feature (1)')

    // 2. “所有仓库”：列表按根分组，组标题带目录名，三个文件都在。
    await expect(panel.getByText('Platform · workbench.commitGroupChanged')).toBeVisible()
    await expect(panel.getByText('Desktop · workbench.commitGroupChanged')).toBeVisible()
    await expect(panel.getByText('a.ts', { exact: true })).toBeVisible()
    await expect(panel.getByText('c.ts', { exact: true })).toBeVisible()

    // 3. 逐根提交说明：每个仓库一行，提示文字在。
    await expect(panel.getByText('workbench.git.perRootMessages')).toBeVisible()
    const messageInputs = panel.locator('input[placeholder]')
    await expect(messageInputs).toHaveCount(2)

    // 4. 选中某个仓库：只剩它的文件，分组回到普通分组（不再带目录前缀）。
    await selector.selectOption('r-platform')
    await expect(panel.getByText('a.ts', { exact: true })).toBeVisible()
    await expect(panel.getByText('b.ts', { exact: true })).toBeVisible()
    await expect(panel.getByText('c.ts', { exact: true })).toHaveCount(0)
    await expect(panel.getByText('Platform · workbench.commitGroupChanged')).toHaveCount(0)
    // 单根视图不再需要逐根说明。
    await expect(panel.getByText('workbench.git.perRootMessages')).toHaveCount(0)

    // 5. 切回“所有仓库”：分组与逐根说明都回来。
    await selector.selectOption('all')
    await expect(panel.getByText('Desktop · workbench.commitGroupChanged')).toBeVisible()
    await expect(panel.getByText('workbench.git.perRootMessages')).toBeVisible()

    // 6. 逐根说明可输入，且互不干扰。
    await messageInputs.nth(0).fill('platform only')
    await messageInputs.nth(1).fill('desktop only')
    await expect(messageInputs.nth(0)).toHaveValue('platform only')
    await expect(messageInputs.nth(1)).toHaveValue('desktop only')
  } finally {
    await browser.close()
  }
}, 30_000)

/** 单个仓库的项目：没有“选哪个仓库”的问题，界面不该多出选择器和逐根说明。 */
test('a single repository project shows no root selector and no per-root messages', async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createElement } from 'react'
        import { createRoot } from 'react-dom/client'
        import { WorkbenchCommitPanel } from './src/renderer/src/components/git/WorkbenchCommitPanel'
        import { WorkbenchChatProvider } from './src/renderer/src/composition/WorkbenchChatProvider'
        import { WorkbenchConfirmationProvider } from './src/renderer/src/composition/WorkbenchConfirmationProvider'
        import { WorkbenchLocalizationProvider } from './src/renderer/src/i18n/WorkbenchLocalizationProvider'
        import { buildWorkbenchGitChangeItems } from './src/renderer/src/models/git/workbenchGitModel'
        import { buildWorkbenchGitRootOptions } from './src/renderer/src/models/git/workbenchGitRoots'

        const root = {
          id: 'only', scope: '', branches: [{ name: 'main', current: true, upstream: null }],
          lineStats: { additions: 1, deletions: 0, changedFiles: 1, binaryFiles: 0 }, operation: null,
          status: {
            branch: 'main', detachedHead: null, upstream: null, ahead: 0, behind: 0, isClean: false,
            changedFiles: 1, stagedFiles: 0, unstagedFiles: 1, untrackedFiles: 0, conflictedFiles: 0,
            entries: [{ path: 'solo.ts', indexStatus: ' ', workTreeStatus: 'M' }],
          },
        }
        const summary = {
          rootPath: '/project', repository: true, checkedAt: 1, roots: [root], status: root.status,
          branches: root.branches, lineStats: root.lineStats, operation: null,
        }
        const noop = () => {}
        const chatAdapter = { useProjectRuntime: () => ({}), SessionSurface: () => null }
        const options = buildWorkbenchGitRootOptions(summary)

        createRoot(document.querySelector('#app')).render(createElement(
          WorkbenchLocalizationProvider,
          { value: { locale: 'en-US', t: (key) => key, setLocale: async () => {} } },
          createElement(WorkbenchConfirmationProvider, null,
            createElement(WorkbenchChatProvider, { adapter: chatAdapter },
              createElement('main', null, createElement('aside', null, createElement(WorkbenchCommitPanel, {
                git: {
                  workspaceRoot: '/project', summary,
                  changeItems: buildWorkbenchGitChangeItems(summary.status.entries),
                  hasUnsavedOpenTabs: false, isLoading: false, error: null, isGitMissing: false,
                  selectedFilePath: null, rootOptions: options, selectedRootId: options[0].id,
                  onSelectRoot: noop, onRefresh: noop,
                },
                activeDiffItem: null, onOpenDiff: noop, onOpenFile: noop, onOpenGitTool: noop,
              }))),
            ),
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
    await page.setContent('<div id="app"></div>')
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })

    const panel = page.getByRole('complementary')
    await expect(panel.getByRole('combobox')).toHaveCount(0)
    await expect(panel.getByText('workbench.git.perRootMessages')).toHaveCount(0)
    // 普通的单根分组，标题不带目录前缀，文件默认可见。
    await expect(panel.getByText('workbench.commitGroupChanged')).toBeVisible()
    // 单根时文件名与相对路径都是 solo.ts，两条都该在。
    await expect(panel.getByText('solo.ts', { exact: true })).toHaveCount(2)
  } finally {
    await browser.close()
  }
}, 30_000)
