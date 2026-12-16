import { chromium, expect } from '@playwright/test'
import { afterAll, test } from 'bun:test'
import { build, stop } from 'esbuild'

afterAll(() => stop())

/** 两个仓库并排时的变更面板：一个仓库一个标签，没有“所有仓库”那一档。 */
test('the changes panel shows one tab per repository', async () => {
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
          id: root.id, scope: root.scope,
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
          branches: [], lineStats: { additions: 3, deletions: 0, changedFiles: 3, binaryFiles: 0 },
          operation: null,
        }

        const noop = () => {}
        const chatAdapter = { useProjectRuntime: () => ({}), SessionSurface: () => null }
        const i18nValue = {
          locale: 'zh-CN',
          t: (key, params) => {
            const table = {
              'workbench.gitRootTabs': '切换仓库',
              'workbench.gitRootProjectRoot': '项目根',
              'workbench.commitGroupChanged': '更改',
              'workbench.gitStageAll': '全部暂存',
              'workbench.gitClean': '没有改动',
              'workbench.gitLoading': '正在读取',
              'workbench.gitNoRepository': '不是仓库',
              'workbench.commitToolWindow': '提交',
              'workbench.commitGroupFileCount': '{count} 个文件',
              'workbench.gitUnstageAll': '全部取消暂存',
              'workbench.gitMarkResolved': '标记为已解决',
              'workbench.gitResolveAll': '全部标记为已解决',
              'workbench.gitRollback': '回滚',
              'workbench.commitMessagePlaceholder': '提交说明',
              'workbench.gitCommit': '提交',
              'workbench.gitPush': '推送',
              'workbench.commitGroupConflicted': '合并冲突',
              'workbench.gitGroupStaged': '已暂存',
              'workbench.commitGroupUnversioned': '未跟踪',
            }
            const text = table[key] ?? key
            return text.replace(/\\{(\\w+)\\}/g, (_m, name) => String(params?.[name] ?? ''))
          },
          setLocale: async () => {},
        }

        function App() {
          const options = buildWorkbenchGitRootOptions(summary)
          const [picked, setPicked] = useState(null)
          const selectedId = resolveWorkbenchGitSelectedRootId(options, picked)
          const changeItems = buildWorkbenchGitChangeItems(filterWorkbenchGitEntries(summary, selectedId))
          return createElement('main', null,
            createElement('aside', null, createElement(WorkbenchCommitPanel, {
              git: {
                workspaceRoot: '/project', summary,
                changeItems, hasUnsavedOpenTabs: false, isLoading: false,
                error: null, isGitMissing: false, selectedFilePath: null,
                rootOptions: options, selectedRootId: selectedId,
                onSelectRoot: setPicked, onRefresh: noop,
              },
              activeDiffItem: null, onOpenDiff: noop, onOpenFile: noop, onOpenGitTool: noop,
            })),
          )
        }

        createRoot(document.querySelector('#app')).render(createElement(
          WorkbenchLocalizationProvider, { value: i18nValue },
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

    // 1. 一个仓库一个标签，共两个；没有“所有仓库”这一档。
    const tabs = panel.getByRole('tab')
    await expect(tabs).toHaveCount(2)
    await expect(tabs.nth(0)).toHaveText(/Platform/)
    await expect(tabs.nth(1)).toHaveText(/Desktop/)
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true')

    // 2. 界面上不出现未翻译的文案键（之前就是这样露出 workbench.git.rootAll 的）。
    const body = await panel.innerText()
    expect(body).not.toContain('workbench.git')
    expect(body).not.toContain('workbench.commitGroup')

    // 3. 默认看第一个仓库，只显示它的文件。
    await expect(panel.getByText('a.ts', { exact: true }).first()).toBeVisible()
    await expect(panel.getByText('c.ts', { exact: true })).toHaveCount(0)

    // 4. 点第二个标签：换成它的文件，选中态跟着走。
    await tabs.nth(1).click()
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true')
    await expect(panel.getByText('c.ts', { exact: true }).first()).toBeVisible()
    await expect(panel.getByText('a.ts', { exact: true })).toHaveCount(0)
  } finally {
    await browser.close()
  }
}, 30_000)
