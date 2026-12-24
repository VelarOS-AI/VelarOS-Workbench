import { chromium, expect } from '@playwright/test'
import { afterAll, test } from 'bun:test'
import { build, stop } from 'esbuild'

import { workbenchAppZhCNMessages } from '../src/renderer/src/i18n/messages/zh-CN'

afterAll(() => stop())

/** 两个仓库并排时的变更面板：一个仓库一个标签，没有“所有仓库”那一档。 */
test('the changes panel scopes push, commit, and conflict actions to the correct repository', async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createElement, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { WorkbenchCommitPanel } from './src/renderer/src/components/git/WorkbenchCommitPanel'
        import { WorkbenchChatProvider } from './src/renderer/src/composition/WorkbenchChatProvider'
        import { WorkbenchConfirmationProvider } from './src/renderer/src/composition/WorkbenchConfirmationProvider'
        import { WorkbenchLocalizationProvider } from './src/renderer/src/i18n/WorkbenchLocalizationProvider'
        import { installWorkbenchHost } from './src/renderer/src/host/WorkbenchHost'
        import { useWorkbenchMergeResolutionOffer } from './src/renderer/src/hooks/useWorkbenchMergeResolutionOffer'
        import { Result } from '@velaros-ai/velaros/core/result'
        import { buildWorkbenchGitChangeItems } from './src/renderer/src/models/git/workbenchGitModel'
        import {
          buildWorkbenchGitRootOptions,
        } from './src/renderer/src/models/git/workbenchGitRoots'

        const roots = [
          { id: 'r-platform', scope: 'Platform/', branch: 'main', files: ['Platform/a.ts', 'Platform/b.ts'] },
          { id: 'r-desktop', scope: 'Desktop/', branch: 'feature', files: ['Desktop/c.ts'], conflict: true },
        ].map((root) => ({
          id: root.id, scope: root.scope,
          branches: [{ name: root.branch, current: true, upstream: null }],
          lineStats: { additions: 1, deletions: 0, changedFiles: root.files.length, binaryFiles: 0 },
          operation: root.conflict ? { kind: 'merge', detail: 'main' } : null,
          status: {
            branch: root.branch, detachedHead: null, upstream: null, ahead: 0, behind: 0,
            isClean: false, changedFiles: root.files.length, stagedFiles: 0,
            unstagedFiles: root.conflict ? 0 : root.files.length, untrackedFiles: 0,
            conflictedFiles: root.conflict ? 1 : 0,
            entries: root.files.map((path) => ({ path, indexStatus: root.conflict ? 'U' : ' ', workTreeStatus: root.conflict ? 'U' : 'M' })),
          },
        }))

        const summary = {
          rootPath: '/project', repository: true, checkedAt: 1, roots,
          status: {
            branch: null, detachedHead: null, upstream: null, ahead: 0, behind: 0, isClean: false,
            changedFiles: 3, stagedFiles: 0, unstagedFiles: 2, untrackedFiles: 0, conflictedFiles: 1,
            entries: roots.flatMap((root) => root.status.entries),
          },
          branches: [], lineStats: { additions: 3, deletions: 0, changedFiles: 3, binaryFiles: 0 },
          operation: null,
        }

        const noop = () => {}
        window.gitCalls = []
        function record(call, value) {
          window.gitCalls.push(call)
          return Promise.resolve(Result.ok(value))
        }
        installWorkbenchHost({ kernel: { workspace: {
          performWorkspaceGitAction: (root, action, options) =>
            record([action, root, options.branch], { action: { action, branch: options.branch } }),
          performWorkspaceGitFileAction: (root, paths, action) =>
            record([action, root, paths], {}),
          generateWorkspaceGitCommitMessage: (root, _locale, paths) =>
            record(['generate', root, paths], { message: 'Update Platform' }),
          commitWorkspaceGitChanges: (root, _locale, _message, paths) =>
            record(['commit', root, paths], { commit: { commitSha: '1234567', changedFiles: paths.length } }),
        } } })
        const chatAdapter = { useProjectRuntime: () => ({}), SessionSurface: () => null }
        const messages = ${JSON.stringify(workbenchAppZhCNMessages)}
        const i18nValue = {
          locale: 'zh-CN',
          t: (key, params) => {
            const text = key.split('.').reduce((current, part) => current?.[part], messages) ?? key
            return text.replace(/\\{(\\w+)\\}/g, (_m, name) => String(params?.[name] ?? ''))
          },
          setLocale: async () => {},
        }
        const mergeTranslate = {
          tLatest: { current: i18nValue.t },
          messageLatest: { current: {
            info: ({ action }) => { window.markConflictResolved = action.onClick },
            success: noop,
            open: noop,
          } },
        }

        function App() {
          const [saved, setSaved] = useState(false)
          const options = buildWorkbenchGitRootOptions(summary)
          const changeItems = buildWorkbenchGitChangeItems(summary.status.entries)
          useWorkbenchMergeResolutionOffer({
            workspaceRoot: '/project',
            summary,
            changeItems,
            openTabs: [{ path: 'Desktop/c.ts', file: {
              content: saved ? 'resolved' : ['<<<<<<< HEAD', 'ours', '=======', 'theirs', '>>>>>>> main'].join('\\n'),
            } }],
            onResolved: noop,
            translate: mergeTranslate,
          })
          return createElement('main', null,
            createElement('aside', null, createElement(WorkbenchCommitPanel, {
              git: {
                workspaceRoot: '/project', summary,
                changeItems, hasUnsavedOpenTabs: false, isLoading: false,
                error: null, isGitMissing: false, selectedFilePath: null,
                rootOptions: options, selectedRootId: options[0]?.id ?? null,
                pushRootId: 'r-desktop',
                onSelectRoot: noop, onRefresh: noop,
              },
              activeDiffItem: null, onOpenDiff: noop, onOpenFile: noop, onOpenGitTool: noop,
            })),
            createElement('button', { onClick: () => setSaved(true) }, 'Save conflict without markers'),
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
    await page.route('https://workbench.test/', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<div id="app"></div>' })
    )
    await page.goto('https://workbench.test/')
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })

    const panel = page.getByRole('complementary')

    // 1. 不再有顶部的仓库标签，改成仓库文件夹节点。
    await expect(panel.getByRole('tab')).toHaveCount(0)

    // 2. 界面上不出现未翻译的文案键（之前就是这样露出 workbench.git.rootAll 的）。
    const body = await panel.innerText()
    expect(body).not.toContain('workbench.git')
    expect(body).not.toContain('workbench.commitGroup')

    // 3. 所有仓库都作为文件夹节点陈列出来，各自的文件同时在列表里。
    await expect(panel.getByText('Platform', { exact: true }).first()).toBeVisible()
    await expect(panel.getByText('Desktop', { exact: true }).first()).toBeVisible()
    await expect(panel.getByText('a.ts', { exact: true }).first()).toBeVisible()
    await expect(panel.getByText('c.ts', { exact: true }).first()).toBeVisible()
    // 不再按状态分组出“更改 / 未进行版本管理的文件”标题。
    expect(body).not.toContain('未进行版本管理的文件')

    const calls = () => page.evaluate(() => Reflect.get(window, 'gitCalls'))
    await panel.getByRole('button', { name: '推送', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('Desktop')
    await expect(dialog).toContainText('feature')
    await dialog.getByRole('button', { name: '确定', exact: true }).click()
    await expect.poll(calls).toEqual([['upload', '/project/Desktop', 'feature']])

    await panel.getByRole('button', { name: '生成提交信息', exact: true }).click()
    await expect(panel.getByRole('textbox')).toHaveValue('Update Platform')
    await panel.getByRole('button', { name: '提交', exact: true }).click()
    await expect(dialog).toContainText('2 个改动')
    await dialog.getByRole('button', { name: '提交全部', exact: true }).click()
    await panel.getByRole('button', { name: '标记为已解决', exact: true }).click()
    await page.getByRole('button', { name: 'Save conflict without markers' }).click()
    await expect
      .poll(() => page.evaluate(() => typeof Reflect.get(window, 'markConflictResolved')))
      .toBe('function')
    await page.evaluate(() => Reflect.get(window, 'markConflictResolved')())
    await expect.poll(calls).toEqual([
      ['upload', '/project/Desktop', 'feature'],
      ['generate', '/project', ['Platform/a.ts', 'Platform/b.ts']],
      ['commit', '/project/Platform', ['a.ts', 'b.ts']],
      ['resolve', '/project/Desktop', ['c.ts']],
      ['resolve', '/project/Desktop', ['c.ts']],
    ])
  } finally {
    await browser.close()
  }
}, 30_000)
